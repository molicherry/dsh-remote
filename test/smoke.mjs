/**
 * dsh-remote 自检 —— 纯 node 跑，不需要 DSH：
 *
 *   node test/smoke.mjs
 *
 * 覆盖三块：
 *   1. 纯函数（密码哈希、配置规整、Cookie/URL 小工具）；
 *   2. 网关对上游的转发事实（Host/Origin 归一、上游 cookie 注入、标记头、
 *      免密链接、跨站拒绝、限流锁定、会话吊销、503 兜底）；
 *   3. upgrade 透传与保留路径。
 *
 * 上游是本地假 DSH：只认「Host 是 loopback 权威 + 带 dsh-auth-test cookie」
 * 的请求，这样一旦网关忘了归一 Host 或忘了注入 cookie，测试会直接红。
 */
import crypto from "node:crypto";
import http from "node:http";
import net from "node:net";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  defaultState,
  hashPassword,
  localAddresses,
  pickEntryUrl,
  resolveUpstreamUrl,
  sanitizeState,
  statePath,
  verifyPassword,
} from "../lib/index.js";
import {
  COOKIE_NAME,
  HEALTH_PATH,
  LOGIN_PATH,
  LOGOUT_PATH,
  REMOTE_MARKER,
  clientIp,
  createGateway,
  readCookie,
  renderLoginPage,
  safeNext,
  stripSensitiveQuery,
} from "../lib/gateway/index.js";

/* ------------------------------------------------------------------ *
 * 测试台
 * ------------------------------------------------------------------ */

let passed = 0;
const failures = [];

/** 记一条断言。 */
function ok(name, condition, detail) {
  if (condition === true) {
    passed += 1;
    console.log("  ok   " + name);
    return;
  }
  failures.push(detail === undefined ? name : name + " :: " + String(detail));
  console.log(" FAIL  " + name + (detail === undefined ? "" : "  → " + String(detail)));
}

/** 记一条「应当抛错」的断言。 */
function okThrows(name, fn) {
  try {
    fn();
    ok(name, false, "没有抛错");
  } catch (error) {
    ok(name, true, String(error?.message ?? error));
  }
}

/** 起一个服务器并拿到端口。 */
function listen(server, host = "127.0.0.1") {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => {
      server.off("error", reject);
      resolve(server.address().port);
    });
  });
}

/** 一个手工 HTTP 请求：不跟随重定向，方便看清 303 与 Set-Cookie。 */
function request(port, path, options = {}) {
  const headers = { host: "127.0.0.1:" + String(port), ...(options.headers ?? {}) };
  if (options.cookie !== undefined) headers.cookie = options.cookie;
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method: options.method ?? "GET", headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const buffer = Buffer.concat(chunks);
        resolve({ status: res.statusCode, headers: res.headers, buffer, text: buffer.toString("utf8") });
      });
    });
    req.on("error", reject);
    req.setTimeout(5000, () => {
      req.destroy(new Error("timeout"));
    });
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

/** 从 Set-Cookie 里取会话 cookie 的值。 */
function sessionOf(response) {
  const raw = response.headers["set-cookie"];
  const list = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
  for (const cookie of list) {
    const pair = String(cookie).split(";")[0];
    if (pair.startsWith(COOKIE_NAME + "=")) return pair;
  }
  return undefined;
}

/** 裸 socket 发一个 upgrade 请求，收前若干字节。 */
function upgrade(port, path, cookie) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: "127.0.0.1", port }, () => {
      const lines = [
        "GET " + path + " HTTP/1.1",
        "Host: 127.0.0.1:" + String(port),
        "Upgrade: websocket",
        "Connection: Upgrade",
        ...(cookie === undefined ? [] : ["Cookie: " + cookie]),
        "",
        "",
      ];
      socket.write(lines.join("\r\n"));
    });
    let buffer = "";
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(buffer);
    }, 1500);
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      if (buffer.length > 0) {
        clearTimeout(timer);
        socket.destroy();
        resolve(buffer);
      }
    });
    socket.on("error", reject);
  });
}

/* ------------------------------------------------------------------ *
 * 1. 纯函数
 * ------------------------------------------------------------------ */

console.log("\n[1] 纯函数");

// 临时 DSH_HOME：自检不碰真实家目录。
const sandbox = join(tmpdir(), "dsh-remote-smoke-" + String(process.pid));
mkdirSync(sandbox, { recursive: true });
process.env.DSH_HOME = sandbox;

ok("statePath 落在 $DSH_HOME/plugins/dsh-remote/config.json", statePath() === join(sandbox, "plugins", "dsh-remote", "config.json"), statePath());

{
  const record = await hashPassword("correct horse battery staple");
  ok("哈希记录形状：scrypt + salt + hash", record.algo === "scrypt" && record.salt.length > 0 && record.hash.length > 0);
  ok("正确密码通过", (await verifyPassword("correct horse battery staple", record)) === true);
  ok("错误密码不通过", (await verifyPassword("wrong", record)) === false);
  ok("空密码不通过", (await verifyPassword("", record)) === false);
  const second = await hashPassword("correct horse battery staple");
  ok("同一密码两次哈希不同（随机 salt）", second.hash !== record.hash);
  ok("坏记录不通过（不抛）", (await verifyPassword("x", { algo: "plain", hash: "zz" })) === false);
  ok("undefined 记录不通过", (await verifyPassword("x", undefined)) === false);
}

ok("默认配置：关闭、0.0.0.0、19388", defaultState().enabled === false && defaultState().bindHost === "0.0.0.0" && defaultState().port === 19388);
{
  const merged = sanitizeState({ port: 20000 }, { password: { algo: "scrypt", salt: "a", hash: "b" }, bindHost: "127.0.0.1" });
  ok("规整保留基准里的密码与绑定", merged.port === 20000 && merged.bindHost === "127.0.0.1" && merged.password !== undefined);
  ok("规整把 password 记录原样带过", sanitizeState({ enabled: true }, { password: { algo: "scrypt", salt: "s", hash: "h" } }).password?.hash === "h");
  ok("规整不会把明文当成密码记录", sanitizeState({ password: "plaintext" }, {}).password === undefined);
  ok("会话时长与锁定可改", sanitizeState({ sessionTtlHours: 72, maxFailures: 9, lockoutMinutes: 30 }).sessionTtlHours === 72);
  ok("坏绑定地址被忽略（保留默认）", sanitizeState({ bindHost: "不是IP" }).bindHost === "0.0.0.0");
  okThrows("端口越界抛错", () => sanitizeState({ port: 70000 }));
  okThrows("端口非整数抛错", () => sanitizeState({ port: 1.5 }));
  okThrows("访问密钥太短抛错", () => sanitizeState({ accessKey: "short" }));
  okThrows("密钥带非法字符抛错", () => sanitizeState({ accessKey: "abcdefgh!!!" }));
  okThrows("锁定分钟越界抛错", () => sanitizeState({ lockoutMinutes: 0 }));
}
ok("localAddresses 返回数组", Array.isArray(localAddresses()));

ok("safeNext 拒绝协议相对地址", safeNext("//evil.example/x") === "/");
ok("safeNext 拒绝绝对地址", safeNext("http://evil.example") === "/");
ok("safeNext 保留站内路径（含查询）", safeNext("/api/x?y=1") === "/api/x?y=1");
ok("safeNext 拒绝对登录页自身的回跳", safeNext(LOGIN_PATH) === "/");
ok("stripSensitiveQuery 去掉 k 与 token", stripSensitiveQuery("/?k=abc&x=1") === "/?x=1");
ok("stripSensitiveQuery 原样保留无关查询", stripSensitiveQuery("/a?b=1") === "/a?b=1");
ok("readCookie 取值", readCookie("a=1; " + COOKIE_NAME + "=xyz; b=2", COOKIE_NAME) === "xyz");
ok("readCookie 缺失返回 undefined", readCookie("a=1", COOKIE_NAME) === undefined);
ok("登录页含密码框与表单目标", renderLoginPage({}).includes(LOGIN_PATH) && renderLoginPage({}).includes("访问密码"));
ok("登录页转义错误文案", renderLoginPage({ error: "<script>x</script>" }).includes("&lt;script&gt;"));
ok("登录页移动端打磨：16px 输入框 + 安全区", renderLoginPage({}).includes("font-size:16px") && renderLoginPage({}).includes("env(safe-area-inset-right)"));


/* ------------------------------------------------------------------ *
 * 1b. 上游入口令牌（DSH 0.2.2-rc.4 换了发放方式）
 * ------------------------------------------------------------------ */

console.log("\n[1b] 上游入口令牌");

const BASE = "http://127.0.0.1:19387/";

ok("pickEntryUrl 取带令牌的那条",
  pickEntryUrl([{ label: "dsh web", url: BASE + "?token=abc", open: true }], BASE) === BASE + "?token=abc");
ok("pickEntryUrl 忽略原样返回的裸地址",
  pickEntryUrl([{ label: "x", url: BASE, open: true }], BASE) === undefined);
ok("pickEntryUrl 忽略别的主机",
  pickEntryUrl([{ label: "x", url: "http://10.0.0.2:19387/?token=abc" }], BASE) === undefined);
ok("pickEntryUrl 容忍垃圾条目", pickEntryUrl([null, 42, {}, { url: 7 }], BASE) === undefined);
ok("pickEntryUrl 非数组返回 undefined", pickEntryUrl(undefined, BASE) === undefined);

{
  // 新版 DSH：令牌只从 emit 型事件 webserver/entry-url 里发放，connection 无 authenticatedUrl。
  const ctxNew = {
    emit(event, baseUrl, entries) {
      if (event !== "webserver/entry-url") return;
      entries.push({ label: "dsh web", url: baseUrl + "?token=NEW", open: true });
    },
    get() {
      return { requestRejection() {} };
    },
  };
  ok("新版：从 webserver/entry-url 收到带令牌的地址",
    resolveUpstreamUrl(ctxNew, 19387) === BASE + "?token=NEW", String(resolveUpstreamUrl(ctxNew, 19387)));
}
{
  // 老版本 DSH：没有这个事件，只有 connection.authenticatedUrl。
  const ctxOld = {
    get(name) {
      return name === "connection" ? { authenticatedUrl: (base) => base + "?token=OLD" } : undefined;
    },
  };
  ok("老版：退回 connection.authenticatedUrl",
    resolveUpstreamUrl(ctxOld, 19387) === BASE + "?token=OLD", String(resolveUpstreamUrl(ctxOld, 19387)));
}
{
  const ctxNone = {
    emit() {
      throw new Error("no listener");
    },
    get() {
      return undefined;
    },
  };
  ok("两路都没有 → undefined 且不抛", resolveUpstreamUrl(ctxNone, 19387) === undefined);
  ok("端口非法 → undefined", resolveUpstreamUrl({ emit() {} }, 0) === undefined);
}

/* ------------------------------------------------------------------ *
 * 2. 转发事实
 * ------------------------------------------------------------------ */

console.log("\n[2] 转发事实");

/** 假前端：首页（带 boot 载荷）与一个"打包产物"，用它们验证网关只转发不重写。 */
const FRONTEND_INDEX =
  '<!doctype html><html><head><title>DSH</title></head><body><div id="root"></div>' +
  '<script>globalThis.__DSH_BOOT__ = {"mount":"/","connection":{"recovery":{}}};</script>' +
  '<script type="module" src="/assets/app.js"></script></body></html>';
const FRONTEND_BUNDLE = Buffer.concat([Buffer.from("/* dsh frontend bundle */\n"), Buffer.alloc(64 * 1024, 0x41)]);

/** 上游看到的最后一次请求。 */
const seen = [];
let mintCalls = 0;
let upstreamNow = { host: "127.0.0.1", port: 0 };
let requireAuthHeader = true;

const upstream = http.createServer((req, res) => {
  seen.push({ url: req.url, headers: req.headers });
  const authenticated = String(req.headers.cookie ?? "").includes("dsh-auth-test=1");
  if (req.url === "/" || req.url === "/index.html") {
    if (requireAuthHeader && !authenticated) {
      res.writeHead(401, { "content-type": "text/plain; charset=utf-8" });
      res.end("dsh web authentication required");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "set-cookie": "dsh-auth-test=1; Path=/; HttpOnly" });
    // 真实首页长这样：静态壳 + 宿主注入的 __DSH_BOOT__ 载荷。原样转发意味着
    // 这一段必须一个字节都不变地到达远端 —— 网关不许往里塞任何东西。
    res.end(FRONTEND_INDEX);
    return;
  }
  if (req.url === "/assets/app.js") {
    res.writeHead(200, {
      "content-type": "application/javascript; charset=utf-8",
      "content-length": String(FRONTEND_BUNDLE.byteLength),
      etag: '"frontend-rev-1"',
      "cache-control": "public, max-age=31536000, immutable",
    });
    res.end(FRONTEND_BUNDLE);
    return;
  }
  if (req.url === "/stream") {
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
    res.write("data: first\n\n");
    setTimeout(() => {
      res.write("data: second\n\n");
      res.end();
    }, 250);
    return;
  }
  if (req.url.startsWith("/api/")) {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(
      JSON.stringify({
        host: req.headers.host,
        origin: req.headers.origin,
        marker: req.headers[REMOTE_MARKER],
        cookie: req.headers.cookie,
      }),
    );
    return;
  }
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end("ECHO:" + Buffer.concat(chunks).toString("utf8"));
  });
});
upstream.on("upgrade", (req, socket) => {
  socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nPONG");
  socket.on("data", (chunk) => socket.write(chunk));
  socket.on("error", () => {});
  // http 服务器交出来的 socket 是半开允许的：对端 FIN 只会给 'end'，
  // 假上游自己把这一半收干净，server.close() 才会回调。
  const drop = () => socket.destroy();
  socket.on("end", drop);
  socket.on("close", drop);
});
const upstreamPort = await listen(upstream);
upstreamNow = { host: "127.0.0.1", port: upstreamPort };

const gateway = createGateway({
  log: () => {},
  settings: { maxFailures: 3, lockoutMs: 2000, sessionTtlMs: 60 * 60 * 1000, accessKey: "" },
  verifyPassword: async (plain) => plain === "s3cret-pass",
  getUpstream: () => upstreamNow,
  mintCookie: async () => {
    mintCalls += 1;
    return "dsh-auth-test=1";
  },
});
const gw = await listen(gateway.server);
const HOST = "127.0.0.1:" + String(gw);
const HTML = { accept: "text/html,application/xhtml+xml" };

// 2.1 未认证：页面导航去登录页，接口回 401
{
  const res = await request(gw, "/", { headers: HTML });
  ok("未认证页面导航 → 303 登录页", res.status === 303 && res.headers.location === LOGIN_PATH, res.status + " " + String(res.headers.location));
  const api = await request(gw, "/api/session/x", {});
  ok("未认证接口 → 401", api.status === 401, String(api.status));
  const login = await request(gw, LOGIN_PATH, { headers: HTML });
  ok("登录页 200 且含密码框", login.status === 200 && login.text.includes("访问密码"), String(login.status));
}
ok("健康探针免认证", (await request(gw, HEALTH_PATH, {})).status === 200);
ok("保留前缀下的未知路径 404", (await request(gw, "/__dsh-ra/nope", {})).status === 404);
{
  const res = await request(gw, "/", { method: "GET", headers: { ...HTML, "sec-fetch-site": "cross-site" } });
  ok("跨站标记被拒 403", res.status === 403, String(res.status));
  const res2 = await request(gw, "/", { headers: { ...HTML, origin: "http://evil.example" } });
  ok("异源 Origin 被拒 403", res2.status === 403, String(res2.status));
}

// 2.2 登录
let sessionCookie;
{
  const bad = await request(gw, LOGIN_PATH, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "password=nope" });
  ok("错密码 → 401 且提示", bad.status === 401 && bad.text.includes("密码不对"), String(bad.status));
  const big = await request(gw, LOGIN_PATH, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "password=" + "a".repeat(5000) });
  ok("登录体超限 → 413", big.status === 413, String(big.status));
  const good = await request(gw, LOGIN_PATH, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "password=s3cret-pass&next=%2Fapi%2Fx" });
  sessionCookie = sessionOf(good);
  ok("对密码 → 303 + 会话 cookie", good.status === 303 && sessionCookie !== undefined, String(good.status));
  ok("登录后回到原路径", good.headers.location === "/api/x", String(good.headers.location));
  const raw = String(good.headers["set-cookie"] ?? "");
  ok("会话 cookie 是 HttpOnly + SameSite=Lax", raw.includes("HttpOnly") && raw.includes("SameSite=Lax"), raw);
}

// 2.3 已认证转发：Host/Origin 归一、上游 cookie 注入、标记头
{
  const res = await request(gw, "/", { headers: HTML, cookie: sessionCookie });
  ok("认证后拿到上游首页", res.status === 200 && res.text.includes("__DSH_BOOT__"), String(res.status));
  ok("上游认证 cookie 只换一次（缓存复用）", mintCalls === 1, String(mintCalls));
  ok("上游下发的是 dsh-auth cookie，网关不再转给远端", res.headers["set-cookie"] === undefined || !String(res.headers["set-cookie"]).includes("dsh-auth"), String(res.headers["set-cookie"]));
  const last = seen[seen.length - 1];
  ok("上游看到 loopback Host", last.headers.host === "127.0.0.1:" + String(upstreamPort), String(last.headers.host));
  ok("上游看到注入的会话 cookie", String(last.headers.cookie).includes("dsh-auth-test=1"), String(last.headers.cookie));
  ok("上游看到网关标记头", last.headers[REMOTE_MARKER] === "gateway", String(last.headers[REMOTE_MARKER]));
}
{
  const res = await request(gw, "/api/session/x", {
    headers: { origin: "http://" + HOST, "x-dsh-remote": "spoofed" },
    cookie: sessionCookie,
  });
  const payload = JSON.parse(res.text);
  ok("接口转发成功", res.status === 200, String(res.status));
  ok("Origin 被改写成上游权威", payload.origin === "http://127.0.0.1:" + String(upstreamPort), String(payload.origin));
  ok("客户端伪造的标记头被剥掉", payload.marker === "gateway", String(payload.marker));
  ok("上游 Host 仍是 loopback", payload.host === "127.0.0.1:" + String(upstreamPort), String(payload.host));
}
{
  const res = await request(gw, "/echo", { method: "POST", headers: { "content-type": "text/plain" }, body: "hello-remote", cookie: sessionCookie });
  ok("POST 请求体透传", res.status === 200 && res.text === "ECHO:hello-remote", res.text);
}
{
  const res = await request(gw, "/api/session/x", { headers: { origin: "http://evil.example" }, cookie: sessionCookie });
  ok("即使带着有效 cookie，异源也被拒", res.status === 403, String(res.status));
  const res2 = await request(gw, "/api/session/x", { headers: { "sec-fetch-site": "cross-site" }, cookie: sessionCookie });
  ok("即使带着有效 cookie，跨站标记也被拒", res2.status === 403, String(res2.status));
}
{
  const res = await request(gw, "/", { headers: HTML, cookie: COOKIE_NAME + "=forged-value" });
  ok("伪造的会话 cookie 不认", res.status === 303 && res.headers.location === LOGIN_PATH, String(res.status));
}

// 2.4 转发：首页与静态产物一律原样透传（网关不做任何改写）
{
  const index = await request(gw, "/", { headers: HTML, cookie: sessionCookie });
  ok("首页带宿主注入的 __DSH_BOOT__", index.text.includes("__DSH_BOOT__"), index.text.slice(0, 120));
  ok("首页字节原样到达（网关零改写）", index.buffer.toString("utf8") === FRONTEND_INDEX, String(index.buffer.byteLength) + " vs " + String(Buffer.byteLength(FRONTEND_INDEX)));
  ok("首页不被注入任何适配标记", index.text.includes("dsh-ra-mobile") === false);
  ok("首页响应头仍是 text/html", index.headers["content-type"] === "text/html; charset=utf-8", String(index.headers["content-type"]));

  // 客户端带 gzip 协商头时，网关不许把它改成 identity（说明确实没有 HTML 改写路径）。
  const zipped = await request(gw, "/", { headers: { ...HTML, "accept-encoding": "gzip, deflate, br", "sec-fetch-dest": "document" }, cookie: sessionCookie });
  const last = seen[seen.length - 1];
  ok("导航请求的 accept-encoding 原样到上游", String(last.headers["accept-encoding"]).includes("gzip"), String(last.headers["accept-encoding"]));
  ok("响应仍是完整首页", zipped.buffer.toString("utf8") === FRONTEND_INDEX, String(zipped.buffer.byteLength));

  const bundle = await request(gw, "/assets/app.js", { cookie: sessionCookie });
  ok(
    "静态产物字节完全一致（sha256 相等）",
    crypto.createHash("sha256").update(bundle.buffer).digest("hex") === crypto.createHash("sha256").update(FRONTEND_BUNDLE).digest("hex"),
    String(bundle.buffer.byteLength) + " vs " + String(FRONTEND_BUNDLE.byteLength),
  );
  ok("产物大小 64KiB 未被截断或改写", bundle.buffer.byteLength === FRONTEND_BUNDLE.byteLength);
  ok("缓存/校验头原样透传", bundle.headers.etag === '"frontend-rev-1"' && String(bundle.headers["cache-control"]).includes("immutable"), JSON.stringify({ etag: bundle.headers.etag, cc: bundle.headers["cache-control"] }));
  ok("内容长度一致", bundle.headers["content-length"] === String(FRONTEND_BUNDLE.byteLength), String(bundle.headers["content-length"]));
}
{
  // 流式（/api 的长响应就是这种形状）：首块必须立刻到，不能等上游写完再吐。
  const started = Date.now();
  let firstAt = 0;
  const text = await new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: gw, path: "/stream", headers: { host: HOST, cookie: sessionCookie } }, (res) => {
      let body = "";
      res.on("data", (chunk) => {
        if (firstAt === 0) firstAt = Date.now();
        body += chunk.toString("utf8");
      });
      res.on("end", () => resolve(body));
    });
    req.on("error", reject);
    req.end();
  });
  ok("流式响应完整到达", text.includes("first") && text.includes("second"), text);
  ok("首块没有被缓冲到最后一刻", firstAt !== 0 && firstAt - started < 200, String(firstAt - started) + "ms");
}

// 2.5 免密链接
{
  gateway.setSettings({ accessKey: "key12345" });
  const res = await request(gw, "/?k=key12345", { headers: HTML });
  ok("带密钥链接 → 303 并种下会话", res.status === 303 && sessionOf(res) !== undefined, String(res.status));
  ok("带密钥链接跳转后清掉密钥", res.headers.location === "/", String(res.headers.location));
  const res2 = await request(gw, "/api/x?k=wrongkey9", {});
  ok("错密钥不算登录", res2.status === 401, String(res2.status));
  gateway.setSettings({ accessKey: "" });
}

// 2.5 会话吊销与登出
{
  const before = gateway.listSessions().length;
  ok("会话可见", before >= 1, String(before));
  const out = await request(gw, LOGOUT_PATH, { headers: HTML, cookie: sessionCookie });
  ok("登出 → 303 登录页并清 cookie", out.status === 303 && out.headers.location === LOGIN_PATH && String(out.headers["set-cookie"]).includes("Max-Age=0"));
  const after = await request(gw, "/", { headers: HTML, cookie: sessionCookie });
  ok("登出后旧 cookie 失效", after.status === 303, String(after.status));
}
{
  const good = await request(gw, LOGIN_PATH, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "password=s3cret-pass" });
  const cookie = sessionOf(good);
  const id = cookie === undefined ? "" : cookie.slice(cookie.indexOf("=") + 1);
  ok("重新登录可用", cookie !== undefined);
  ok("会话列表里点名得到它", gateway.listSessions().some((item) => item.id === id), JSON.stringify({ id, list: gateway.listSessions().map((item) => item.id) }));
  ok("单独下线一条", gateway.revokeSession(id) === true);
  const res = await request(gw, "/", { headers: HTML, cookie });
  ok("强制下线后立刻失效", res.status === 303, String(res.status));
  ok("只下线条目本身", gateway.listSessions().every((item) => item.id !== id));
  ok("全部下线返回条数", gateway.revokeAllSessions() >= 0);
}

// 2.6 upgrade 透传
{
  const good = await request(gw, LOGIN_PATH, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "password=s3cret-pass" });
  const cookie = sessionOf(good);
  const text = await upgrade(gw, "/ws", cookie);
  ok("已认证 upgrade 透到上游（101 + 载荷）", text.includes("101") && text.includes("PONG"), text.slice(0, 60));
  const denied = await upgrade(gw, "/ws", undefined);
  ok("未认证 upgrade 被拒 401", denied.includes("401"), denied.slice(0, 60));
}

// 2.7 上游没就绪
{
  const good = await request(gw, LOGIN_PATH, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "password=s3cret-pass" });
  const cookie = sessionOf(good);
  upstreamNow = undefined;
  const res = await request(gw, "/", { headers: HTML, cookie });
  ok("上游缺失 → 503", res.status === 503, String(res.status));
  upstreamNow = { host: "127.0.0.1", port: upstreamPort };
}

/* ------------------------------------------------------------------ *
 * 3. 限流（独立实例，免得把上一段的 IP 关进小黑屋）
 * ------------------------------------------------------------------ */

console.log("\n[3] 限流与锁定");
{
  const limited = createGateway({
    log: () => {},
    settings: { maxFailures: 3, lockoutMs: 30_000, sessionTtlMs: 1000, accessKey: "" },
    verifyPassword: async (plain) => plain === "pw",
    getUpstream: () => upstreamNow,
    mintCookie: async () => "dsh-auth-test=1",
  });
  const port = await listen(limited.server);
  const post = (body) => request(port, LOGIN_PATH, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body });
  const first = await post("password=a");
  const second = await post("password=b");
  const third = await post("password=c");
  ok("前两次失败 401", first.status === 401 && second.status === 401, first.status + "/" + second.status);
  ok("第三次失败触发锁定 429", third.status === 429, String(third.status));
  const blocked = await post("password=pw");
  ok("锁定期内正确密码也进不来", blocked.status === 429, String(blocked.status));
  ok("429 带 retry-after", Number(third.headers["retry-after"]) > 0, String(third.headers["retry-after"]));
  const health = await request(port, HEALTH_PATH, {});
  ok("锁定期不影响健康探针", health.status === 200, String(health.status));
  await limited.close();
}

/* ------------------------------------------------------------------ *
 * 收尾
 * ------------------------------------------------------------------ */

await gateway.close();
await new Promise((resolve) => upstream.close(resolve));

ok("clientIp 归一 IPv4-mapped 形式", clientIp({ socket: { remoteAddress: "::ffff:10.0.0.7" } }) === "10.0.0.7" && clientIp({ socket: { remoteAddress: "10.0.0.8" } }) === "10.0.0.8");

console.log("\n" + String(passed) + " 项通过，" + String(failures.length) + " 项失败");
for (const failure of failures) console.log("  ✗ " + failure);
// 自检自己的句柄全部关在上面了；这里兜底强制退出，别让任何残留句柄把 CI 挂住。
process.exit(failures.length > 0 ? 1 : 0);
