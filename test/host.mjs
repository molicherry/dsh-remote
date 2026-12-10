/**
 * dsh-remote 宿主半区自检 —— 不需要 DSH，但把 index.js 真跑起来：
 *
 *   node test/host.mjs
 *
 * 做法是搭一个「假 DSH」：
 *   · 假 webServer：一个真 http 服务器，带引擎那份 register({kind,path,handler})
 *     接口（exact / prefix / fallback），首页只认 dsh-auth-fake cookie —— 与
 *     引擎 BrowserAuth「按权威签名 cookie」的行为对齐；
 *   · 假 connection：只有围栏 + 浏览器会话校验，**没有 authenticatedUrl**
 *     —— 与 DSH 0.2.2-rc.4 一致；上游令牌改由 emit 型事件 webserver/entry-url
 *     发放（下面 ctx.emit 扮演 dsh-host-authentication-token 那个监听器）。
 *
 * 于是这里验证的是真插件：路由挂载、配置落盘、开关起停、上游 cookie 代取与
 * 复用、远端只读、以及「重载后按落盘配置自己恢复」。
 */
import http from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

import { apply, ADMIN_PREFIX, DEFAULT_PORT, statePath } from "../lib/index.js";
import { COOKIE_NAME, LOGIN_PATH } from "../lib/gateway/index.js";

let passed = 0;
const failures = [];
function ok(name, condition, detail) {
  if (condition === true) {
    passed += 1;
    console.log("  ok   " + name);
    return;
  }
  failures.push(detail === undefined ? name : name + " :: " + String(detail));
  console.log(" FAIL  " + name + (detail === undefined ? "" : "  → " + String(detail)));
}

/** 简易 HTTP 调用。 */
function fetchLike(port, path, options = {}) {
  const headers = { host: "127.0.0.1:" + String(port), ...(options.headers ?? {}) };
  if (options.cookie !== undefined) headers.cookie = options.cookie;
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method: options.method ?? "GET", headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.setTimeout(4000, () => req.destroy(new Error("timeout")));
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

function cookieOf(response) {
  const raw = response.headers["set-cookie"];
  const list = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
  return list.map((item) => String(item).split(";")[0]);
}

/* ------------------------------------------------------------------ *
 * 假 DSH
 * ------------------------------------------------------------------ */

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), "dsh-ra-host-"));
console.log("[host] 临时 DSH_HOME = " + process.env.DSH_HOME);

const exact = new Map();
const prefixes = [];
let fallback;
let upgraded = 0;

const upstream = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://dsh.invalid");
  const authenticated = String(req.headers.cookie ?? "").includes("dsh-auth-fake=1");
  // 引擎的进程令牌交换：/?token=... → 303 + 按权威签名 cookie
  if (url.pathname === "/" && url.searchParams.get("token") === "FAKE-PROCESS-TOKEN") {
    res.writeHead(303, { "cache-control": "no-store", location: "/", "set-cookie": "dsh-auth-fake=1; Path=/; HttpOnly; SameSite=Strict" });
    res.end();
    return;
  }
  const route = exact.get(url.pathname);
  if (route !== undefined) {
    Promise.resolve(route(req, res)).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
    return;
  }
  const prefix = prefixes.find((item) => url.pathname.startsWith(item.path));
  if (prefix !== undefined) {
    prefix.handler(req, res);
    return;
  }
  if (url.pathname === "/" || url.pathname === "/index.html") {
    if (!authenticated) {
      res.writeHead(401, { "content-type": "text/plain; charset=utf-8" });
      res.end("dsh web authentication required");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<html>DSH-INDEX</html>");
    return;
  }
  if (url.pathname.startsWith("/api/")) {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ host: req.headers.host, marker: req.headers["x-dsh-remote"], cookie: req.headers.cookie }));
    return;
  }
  if (fallback !== undefined) {
    fallback(req, res);
    return;
  }
  res.writeHead(404);
  res.end();
});
upstream.on("upgrade", (req, socket) => {
  upgraded += 1;
  socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
  socket.on("error", () => {});
  socket.on("end", () => socket.destroy());
});

const upstreamPort = await new Promise((resolve) => upstream.listen(0, "127.0.0.1", () => resolve(upstream.address().port)));
console.log("[host] 假 DSH web 在 127.0.0.1:" + String(upstreamPort));

/** 假 webServer 服务：接口形状照抄 dsh-host-webserver。 */
const webServerService = {
  host: "127.0.0.1",
  port: upstreamPort,
  register(route) {
    if (route.kind === "exact") {
      if (exact.has(route.path)) throw new Error("duplicate exact route " + route.path);
      exact.set(route.path, route.handler);
      return () => exact.delete(route.path);
    }
    if (route.kind === "prefix") {
      prefixes.push(route);
      return () => {
        const at = prefixes.indexOf(route);
        if (at >= 0) prefixes.splice(at, 1);
      };
    }
    throw new Error("unsupported kind " + String(route.kind));
  },
  registerFallback(handler) {
    fallback = handler;
    return () => {
      fallback = undefined;
    };
  },
};

/** 假 connection 服务：新版 DSH 的形状（围栏 + 浏览器会话，没有 authenticatedUrl）。 */
const connectionService = {
  requestRejection(req) {
    const authenticated = String(req.headers.cookie ?? "").includes("dsh-auth-fake=1");
    if (!authenticated) return 401;
    return undefined;
  },
};

/* 假会话与文件服务：只实现「产物下载」用到的那几个方法。 */
const workspaceRoot = join(process.env.DSH_HOME, "workspace");
mkdirSync(workspaceRoot, { recursive: true });
writeFileSync(join(workspaceRoot, "report.md"), "# 产物\nhello\n", "utf8");
// 1.5 MiB：超过一个 1 MiB 读取窗口，用来验证分块循环。
const BIG_BYTES = 1536 * 1024;
writeFileSync(join(workspaceRoot, "big.log"), "A".repeat(BIG_BYTES), "utf8");
writeFileSync(join(workspaceRoot, "设计稿.apk"), Buffer.from("APK-BYTES"));

const presentedFiles = [{ path: "report.md", description: "示例产物" }, { path: "big.log" }, { path: "设计稿.apk" }];
const DOWNLOAD_SESSION = "sess-host-test";

const sessionQueryService = {
  /** 管理面/下载用：只读 header 拿工作区根。 */
  async inspectSession(sessionId, read) {
    if (sessionId !== DOWNLOAD_SESSION) {
      throw Object.assign(new Error("session/not-found"), { code: "SESSION_QUERY_SESSION_NOT_FOUND" });
    }
    return read({ header: { cwd: workspaceRoot } });
  },
  async readEvent(request) {
    if (request.sessionId !== DOWNLOAD_SESSION) {
      throw Object.assign(new Error("session/not-found"), { code: "SESSION_QUERY_SESSION_NOT_FOUND" });
    }
    return {
      session: { cwd: workspaceRoot },
      target: { type: "deliverables/presented", data: { turn: 1, callId: "call-1", files: presentedFiles } },
    };
  },
};

const workspaceFilesService = {
  async stat(scope, path) {
    // 与引擎一致：绝对路径按原样，相对路径按会话工作区根解析。
    const absolutePath = isAbsolute(path) ? path : join(scope.workspaceRoot, path);
    if (!existsSync(absolutePath)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
    return { absolutePath, version: "v1", bytes: statSync(absolutePath).size };
  },
  async readBytes(scope, path, options) {
    // 与引擎一致：这里收到的可能是 stat 给的绝对路径。
    const absolutePath = path.includes(":") || path.startsWith("/") || path.startsWith("\\") ? path : join(scope.workspaceRoot, path);
    const data = readFileSync(absolutePath);
    const offset = Number(options?.range?.offset ?? 0);
    const length = Number(options?.range?.length ?? data.byteLength);
    const slice = data.subarray(offset, Math.min(data.byteLength, offset + length));
    return {
      data: new Uint8Array(slice),
      offset,
      bytes: data.byteLength,
      eof: offset + slice.byteLength >= data.byteLength,
    };
  },
};

/** 收集 effect 的清理函数，测卸载。 */const disposers = [];
const ctx = {
  // 扮演 dsh-host-authentication-token：把「带进程令牌的入口地址」追加进 entries。
  emit(name, baseUrl, entries) {
    if (name !== "webserver/entry-url") return;
    entries.push({ label: "dsh web", url: baseUrl + "?token=FAKE-PROCESS-TOKEN", open: true });
  },
  get(name) {
    if (name === "connection") return connectionService;
    if (name === "sessionQuery") return sessionQueryService;
    if (name === "workspaceFiles") return workspaceFilesService;
    if (name === "sandboxPolicy") return { workspaceRoot };
    return undefined;
  },
  inject(deps, callback) {
    if (deps.includes("webServer")) callback({ webServer: webServerService, effect: (fn) => { disposers.push(fn()); return () => {}; } });
  },
  effect(fn) {
    disposers.push(fn());
    return () => {};
  },
};

/* ------------------------------------------------------------------ *
 * 用例
 * ------------------------------------------------------------------ */

console.log("\n[host] 装载与状态");

apply(ctx, { port: DEFAULT_PORT, bindHost: "0.0.0.0", enabled: false });
await new Promise((r) => setTimeout(r, 150));

const LOCAL = { cookie: "dsh-auth-fake=1" };
ok("状态路由已挂到 DSH web 上", exact.has(ADMIN_PREFIX + "/status") && exact.has(ADMIN_PREFIX + "/config") && exact.has(ADMIN_PREFIX + "/sessions") && exact.has(ADMIN_PREFIX + "/download"));

{
  const res = await fetchLike(upstreamPort, ADMIN_PREFIX + "/status", LOCAL);
  const body = JSON.parse(res.text);
  ok("本机读状态 200", res.status === 200 && body.ok === true, String(res.status));
  ok("初始未开启、未设密码", body.running === false && body.passwordSet === false, JSON.stringify({ running: body.running, passwordSet: body.passwordSet }));
  ok("上游端口已识别", body.upstream === "127.0.0.1:" + String(upstreamPort), String(body.upstream));
}
{
  const res = await fetchLike(upstreamPort, ADMIN_PREFIX + "/status", {});
  ok("未认证（没带浏览器会话）读状态被拒 401", res.status === 401, String(res.status));
}
{
  const res = await fetchLike(upstreamPort, ADMIN_PREFIX + "/config", { ...LOCAL, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: true }) });
  const body = JSON.parse(res.text);
  ok("没密码就开启 → 被拒并说明原因", res.status === 400 && String(body.message).includes("密码"), res.status + " " + String(body.message));
}
{
  const res = await fetchLike(upstreamPort, ADMIN_PREFIX + "/config", { ...LOCAL, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ port: 70000 }) });
  ok("非法端口 → 400", res.status === 400, String(res.status));
}
{
  const res = await fetchLike(upstreamPort, ADMIN_PREFIX + "/config", { ...LOCAL, method: "GET" });
  ok("GET 配置端点 → 405", res.status === 405, String(res.status));
}

console.log("\n[host] 开起来");

let gatewayPort;
{
  const res = await fetchLike(upstreamPort, ADMIN_PREFIX + "/config", {
    ...LOCAL,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "hunter2x", enabled: true, port: 0, accessKey: "key12345" }),
  });
  const body = JSON.parse(res.text);
  gatewayPort = body.listenPort;
  ok("设置密码 + 开启 → 200 且已监听", res.status === 200 && body.running === true && Number.isInteger(gatewayPort), JSON.stringify({ status: res.status, running: body.running, listenPort: body.listenPort }));
  ok("端口 0 时回报真实端口", gatewayPort > 0, String(gatewayPort));
  ok("免密密钥写进去了", body.accessKey === "key12345", String(body.accessKey));
  ok("访问地址里带上密钥链接", (body.urls ?? []).every((entry) => entry.url.includes("?k=key12345")), JSON.stringify(body.urls));
}

ok("配置落盘了", existsSync(statePath()), statePath());
{
  const raw = readFileSync(statePath(), "utf8");
  ok("落盘的是 scrypt 哈希、不是明文密码", raw.includes("scrypt") && !raw.includes("hunter2x"), raw.slice(0, 160));
}

console.log("\n[host] 远端走一遍");

let remoteCookie;
let remoteId;
{
  const anon = await fetchLike(gatewayPort, "/", { headers: { accept: "text/html" } });
  ok("远端未认证 → 303 登录页", anon.status === 303 && anon.headers.location === LOGIN_PATH, String(anon.status));
  const login = await fetchLike(gatewayPort, LOGIN_PATH, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "password=hunter2x",
  });
  remoteCookie = cookieOf(login).find((item) => item.startsWith(COOKIE_NAME + "="));
  remoteId = remoteCookie === undefined ? "" : remoteCookie.slice(remoteCookie.indexOf("=") + 1);
  ok("远端登录成功并拿到会话", login.status === 303 && remoteCookie !== undefined, String(login.status));
  const index = await fetchLike(gatewayPort, "/", { headers: { accept: "text/html" }, cookie: remoteCookie });
  ok("远端拿到 DSH 首页（上游 cookie 由宿主代取）", index.status === 200 && index.text.includes("DSH-INDEX"), String(index.status) + " " + index.text.slice(0, 40));
  const api = await fetchLike(gatewayPort, "/api/session/x", { cookie: remoteCookie });
  const payload = JSON.parse(api.text);
  ok("远端接口走通且上游看到 loopback Host", payload.host === "127.0.0.1:" + String(upstreamPort), String(payload.host));
  ok("远端的请求带上网关标记头", payload.marker === "gateway", String(payload.marker));
  ok("上游 cookie 没有泄给远端浏览器", cookieOf(index).every((item) => !item.startsWith("dsh-auth-")), JSON.stringify(cookieOf(index)));
}
{
  const res = await fetchLike(gatewayPort, ADMIN_PREFIX + "/config", {
    method: "POST",
    headers: { "content-type": "application/json" },
    cookie: remoteCookie,
    body: JSON.stringify({ enabled: false }),
  });
  ok("远端改配置被拒 403（只能本机改）", res.status === 403, String(res.status));
  const status = await fetchLike(gatewayPort, ADMIN_PREFIX + "/status", { cookie: remoteCookie });
  const body = JSON.parse(status.text);
  ok("远端只读状态仍可看", status.status === 200 && body.ok === true, String(status.status));
  ok("远端看到的状态里密钥被打码", body.accessKey !== "key12345", String(body.accessKey));
  ok("远端状态标记为只读", body.remote === true && body.readonly === true, JSON.stringify({ remote: body.remote, readonly: body.readonly }));
  ok("远端的访问地址里不带免密密钥", (body.urls ?? []).every((entry) => !String(entry.url).includes("?k=")), JSON.stringify(body.urls));
  ok("在线会话里标出当前这条", (body.sessions ?? []).some((item) => item.id === remoteId && item.current === true), JSON.stringify(body.sessions));
}

console.log("\n[host] 远端下载产物");

{
  const res = await fetchLike(gatewayPort, ADMIN_PREFIX + "/download?sessionId=" + DOWNLOAD_SESSION + "&seq=7&index=0", { cookie: remoteCookie });
  ok("远端下载 200 且内容是产物原文", res.status === 200 && res.text === "# 产物\nhello\n", String(res.status) + " " + res.text.slice(0, 40));
  ok("响应是附件且带文件名", String(res.headers["content-disposition"] ?? "").includes("attachment") && String(res.headers["content-disposition"]).includes("report.md"), String(res.headers["content-disposition"]));
  ok("按扩展名给了文本类型", String(res.headers["content-type"] ?? "").startsWith("text/markdown"), String(res.headers["content-type"]));
  ok("内容长度与落盘大小一致", Number(res.headers["content-length"]) === Buffer.byteLength("# 产物\nhello\n"), String(res.headers["content-length"]));

  const big = await fetchLike(gatewayPort, ADMIN_PREFIX + "/download?sessionId=" + DOWNLOAD_SESSION + "&seq=7&index=1", { cookie: remoteCookie });
  ok("大文件按 1MiB 窗口分块读完（1.5 MiB）", big.status === 200 && big.text.length === BIG_BYTES, String(big.status) + " len=" + String(big.text.length));

  const head = await fetchLike(gatewayPort, ADMIN_PREFIX + "/download?sessionId=" + DOWNLOAD_SESSION + "&seq=7&index=0", { method: "HEAD", cookie: remoteCookie });
  ok("HEAD 只回头且照样带附件文件名", head.status === 200 && head.text === "" && String(head.headers["content-disposition"]).includes("report.md"), String(head.status) + " " + String(head.headers["content-disposition"]));

  const binary = await fetchLike(gatewayPort, ADMIN_PREFIX + "/download?sessionId=" + DOWNLOAD_SESSION + "&seq=7&index=2", { cookie: remoteCookie });
  ok("中文名 + APK 按扩展名给类型", binary.status === 200 && binary.headers["content-type"] === "application/vnd.android.package-archive", String(binary.headers["content-type"]));
  ok(
    "中文名用 RFC 5987 的 filename* 下发",
    String(binary.headers["content-disposition"]).includes("filename*=UTF-8''%E8%AE%BE%E8%AE%A1%E7%A8%BF.apk"),
    String(binary.headers["content-disposition"]),
  );

  const over = await fetchLike(gatewayPort, ADMIN_PREFIX + "/download?sessionId=" + DOWNLOAD_SESSION + "&seq=7&index=9", { cookie: remoteCookie });
  ok("越界下标 → 404", over.status === 404, String(over.status));

  const missing = await fetchLike(gatewayPort, ADMIN_PREFIX + "/download", { cookie: remoteCookie });
  ok("缺坐标 → 400", missing.status === 400, String(missing.status));

  const unknown = await fetchLike(gatewayPort, ADMIN_PREFIX + "/download?sessionId=nope&seq=7&index=0", { cookie: remoteCookie });
  ok("不存在的会话 → 404", unknown.status === 404, String(unknown.status));

  const local = await fetchLike(upstreamPort, ADMIN_PREFIX + "/download?sessionId=" + DOWNLOAD_SESSION + "&seq=7&index=0", { ...LOCAL });
  ok("本机浏览器也能下载（走 connection 围栏）", local.status === 200 && local.text === "# 产物\nhello\n", String(local.status));

  const anon = await fetchLike(upstreamPort, ADMIN_PREFIX + "/download?sessionId=" + DOWNLOAD_SESSION + "&seq=7&index=0");
  ok("本机未认证下载被 connection 围栏拒绝", anon.status === 401, String(anon.status));
}

console.log("\n[host] 右侧边栏按路径下载");

{
  const absolute = join(workspaceRoot, "report.md");
  const byPath = ADMIN_PREFIX + "/download?" + new URLSearchParams({ sessionId: DOWNLOAD_SESSION, path: absolute }).toString();
  const direct = await fetchLike(gatewayPort, byPath, { cookie: remoteCookie });
  ok("按绝对路径下载预览文件（远端）", direct.status === 200 && direct.text === "# 产物\nhello\n", String(direct.status) + " " + direct.text.slice(0, 40));
  ok("按路径下载照样带文件名", String(direct.headers["content-disposition"] ?? "").includes("report.md"), String(direct.headers["content-disposition"]));

  const relativeUrl = ADMIN_PREFIX + "/download?" + new URLSearchParams({ sessionId: DOWNLOAD_SESSION, path: "report.md" }).toString();
  const relative = await fetchLike(upstreamPort, relativeUrl, { ...LOCAL });
  ok("本机按相对路径也能下载", relative.status === 200 && relative.text === "# 产物\nhello\n", String(relative.status));

  const missing = await fetchLike(gatewayPort, ADMIN_PREFIX + "/download?" + new URLSearchParams({ sessionId: DOWNLOAD_SESSION, path: join(workspaceRoot, "nope.md") }).toString(), { cookie: remoteCookie });
  ok("路径不存在 → 404", missing.status === 404, String(missing.status));

  const noSession = await fetchLike(gatewayPort, ADMIN_PREFIX + "/download?" + new URLSearchParams({ sessionId: "nope", path: absolute }).toString(), { cookie: remoteCookie });
  ok("会话不存在 → 404", noSession.status === 404, String(noSession.status));
}
{
  const res = await fetchLike(upstreamPort, ADMIN_PREFIX + "/sessions", { ...LOCAL, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: remoteId }) });
  const body = JSON.parse(res.text);
  ok("本机可以把远端会话踢下线", res.status === 200 && body.revoked === 1 && body.status.sessions.length === 0, JSON.stringify({ status: res.status, revoked: body.revoked }));
  const after = await fetchLike(gatewayPort, "/", { headers: { accept: "text/html" }, cookie: remoteCookie });
  ok("被踢的会话立即失效", after.status === 303, String(after.status));
}

console.log("\n[host] 改密码与关闭");

{
  const res = await fetchLike(upstreamPort, ADMIN_PREFIX + "/config", {
    ...LOCAL,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "second-pass", accessKey: "" }),
  });
  ok("改密码 → 200", res.status === 200, String(res.status));
  const old = await fetchLike(gatewayPort, LOGIN_PATH, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "password=hunter2x" });
  const fresh = await fetchLike(gatewayPort, LOGIN_PATH, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "password=second-pass" });
  ok("旧密码失效、新密码可用", old.status === 401 && fresh.status === 303, old.status + "/" + fresh.status);
}
ok("网关监听还在（改密码不需要重启监听）", (await fetchLike(gatewayPort, "/", { headers: { accept: "text/html" } })).status === 303);

console.log("\n[host] 重载恢复");

{
  // 卸载：跑掉所有 effect 的清理函数，再重新 apply —— 等价于插件重载。
  for (const dispose of disposers.splice(0)) {
    if (typeof dispose === "function") dispose();
  }
  await new Promise((r) => setTimeout(r, 200));
  exact.clear();
  const closed = await fetchLike(gatewayPort, "/", { headers: { accept: "text/html" } }).then(() => false).catch(() => true);
  ok("卸载后网关端口已释放", closed === true);

  apply(ctx, { port: DEFAULT_PORT, enabled: false });
  await new Promise((r) => setTimeout(r, 250));
  const res = await fetchLike(upstreamPort, ADMIN_PREFIX + "/status", LOCAL);
  const body = JSON.parse(res.text);
  ok("重载后按落盘配置自己开回来", body.running === true && body.passwordSet === true, JSON.stringify({ running: body.running, passwordSet: body.passwordSet }));
  ok("重载后端口沿用落盘的那份", body.listenPort === gatewayPort, String(body.listenPort) + " vs " + String(gatewayPort));
  const login = await fetchLike(body.listenPort, LOGIN_PATH, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "password=second-pass" });
  ok("重载后新密码仍可用", login.status === 303, String(login.status));
}
{
  const res = await fetchLike(upstreamPort, ADMIN_PREFIX + "/config", {
    ...LOCAL,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabled: false }),
  });
  const body = JSON.parse(res.text);
  ok("关闭开关 → 200 且不再监听", res.status === 200 && body.running === false, JSON.stringify({ status: res.status, running: body.running }));
  const closed = await fetchLike(body.listenPort ?? gatewayPort, "/", { headers: { accept: "text/html" } }).then(() => false).catch(() => true);
  ok("关闭后端口连不上", closed === true);
}

/* ------------------------------------------------------------------ *
 * 纯文件配置：不碰设置页，只写 config.json / 插件行 config 也能配起密码
 * ------------------------------------------------------------------ */

console.log("\n[host] 纯文件配置");

{
  const home2 = mkdtempSync(join(tmpdir(), "dsh-ra-file-"));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home2;

  const exact2 = new Map();
  const upstream2 = http.createServer((req, res) => {
    const handler = exact2.get(new URL(req.url ?? "/", "http://x").pathname);
    if (handler !== undefined) {
      Promise.resolve(handler(req, res)).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<html>FILE-CONFIG-INDEX</html>");
  });
  const port2 = await new Promise((resolve) => upstream2.listen(0, "127.0.0.1", () => resolve(upstream2.address().port)));

  const service2 = {
    host: "127.0.0.1",
    port: port2,
    register(route) {
      exact2.set(route.path, route.handler);
      return () => exact2.delete(route.path);
    },
  };
  const disposers2 = [];
  const ctx2 = {
    get: (n) => (n === "connection" ? { authenticatedUrl: (b) => b, requestRejection: () => undefined } : undefined),
    inject: (deps, cb) => {
      if (deps.includes("webServer")) cb({ webServer: service2, effect: (fn) => { disposers2.push(fn()); return () => {}; } });
    },
    effect: (fn) => { disposers2.push(fn()); return () => {}; },
  };
  const ask = (path) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: port2, path, headers: { host: "127.0.0.1:" + port2 } }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      });
      req.on("error", reject);
      req.end();
    });

  // 直接往配置文件里写明文（还没装任何东西，目录得自己建）
  mkdirSync(join(home2, "plugins", "dsh-remote"), { recursive: true });
  writeFileSync(
    join(home2, "plugins", "dsh-remote", "config.json"),
    JSON.stringify({ version: 1, enabled: true, bindHost: "127.0.0.1", port: 0, password: "file-config-pass" }, null, 2),
    "utf8",
  );

  apply(ctx2, {});
  await new Promise((r) => setTimeout(r, 400));
  const status = JSON.parse(await ask("/dsh-remote/status"));
  ok("config.json 里的明文密码被采纳并自动开启", status.passwordSet === true && status.running === true, JSON.stringify({ passwordSet: status.passwordSet, running: status.running }));

  const raw = readFileSync(join(home2, "plugins", "dsh-remote", "config.json"), "utf8");
  ok("明文已被哈希替换（文件里不再有明文）", raw.includes("scrypt") && !raw.includes("file-config-pass"), raw.slice(0, 120));

  const login = await new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: status.listenPort, path: LOGIN_PATH, method: "POST", headers: { host: "127.0.0.1:" + status.listenPort, "content-type": "application/x-www-form-urlencoded" } }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.write("password=file-config-pass");
    req.end();
  });
  ok("用文件里那串明文能登录", login === 303, String(login));

  for (const dispose of disposers2.splice(0)) if (typeof dispose === "function") dispose();
  await new Promise((resolve) => upstream2.close(resolve));
  process.env.DSH_HOME = previousHome;
}

for (const dispose of disposers.splice(0)) {
  if (typeof dispose === "function") dispose();
}
await new Promise((resolve) => upstream.close(resolve));

console.log("\n" + String(passed) + " 项通过，" + String(failures.length) + " 项失败");
for (const failure of failures) console.log("  ✗ " + failure);
process.exit(failures.length > 0 ? 1 : 0);
