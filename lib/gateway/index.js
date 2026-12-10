/**
 * dsh-remote / gateway —— 纯 node 的「登录门 + 反向代理」，零外部依赖。
 *
 * 这个文件只做三件事：
 *   1. 认证：密码 → 会话 cookie（scrypt 校验在宿主侧、常量时间比较、按 IP 失败锁定）；
 *   2. 代理：把已认证请求转给本机 DSH web（127.0.0.1:<webServer.port>），归一
 *      Host / Origin 并注入上游会话 cookie；
 *   3. 透传：upgrade（WebSocket 一类）用裸 socket 对接。
 *
 * 上游本身是带认证的：DSH 的 web 面用「进程启动令牌 + 按权威签名 cookie」认人。
 * 远端浏览器不该也不能拿到那个令牌，所以认证成功后由宿主侧代取一次上游 cookie，
 * 之后所有转发请求都带上它 —— 远端只认这一道密码门。
 */
import http from "node:http";
import net from "node:net";
import {
  COOKIE_NAME, DEFAULT_SETTINGS, FORWARD_HEADERS, HEALTH_PATH, HOP_BY_HOP, LOGIN_PATH, LOGOUT_PATH,
  MAX_LOGIN_BODY_BYTES, REMOTE_MARKER, RESERVED_PREFIX, SESSION_HEADER, clientIp, newToken, readCookie,
  renderLoginPage, safeEqualString, sameAuthority, safeNext, sendJson, sendText, stripSensitiveQuery,
} from "./shared.js";

export * from "./shared.js";
/**
 * 造一个网关。它自己就是一个 node:http 服务器，listen 之前不发车。
 *
 * @param options - 宿主提供的回调与初始设置。
 * @param options.verifyPassword - 收明文密码，返回是否通过（可 async）。
 * @param options.getUpstream - 返回上游 {host, port}；拿不到时转发返回 503。
 * @param options.mintCookie - 代取上游会话 cookie（宿主侧用进程令牌换），失败返回 undefined。
 * @param options.settings - 初始设置（部分字段即可）。
 * @param options.log - (level, message) => void。
 * @returns 网关句柄。
 */
export function createGateway(options) {
  const log = typeof options.log === "function" ? options.log : () => {};
  const verifyPassword = options.verifyPassword;
  const getUpstream = typeof options.getUpstream === "function" ? options.getUpstream : () => undefined;
  const mintCookie = typeof options.mintCookie === "function" ? options.mintCookie : async () => undefined;

  let settings = { ...DEFAULT_SETTINGS, ...(options.settings ?? {}) };

  /** 活着的会话：id → 记录。重启即失效（cookie 只是随机 id，不签名也不落盘）。 */
  const sessions = new Map();
  /** 失败计数：ip → {count, bannedUntil, lastAttempt}。 */
  const failures = new Map();
  /** 上游会话 cookie 缓存：整台机器共用一份（上游权威固定是 loopback）。 */
  let upstreamCookie;
  let upstreamCookieAt = 0;
  const agent = new http.Agent({ keepAlive: true, maxSockets: 64, keepAliveMsecs: 5000 });
  /**
   * upgrade 出去的 socket。node 的 server.closeAllConnections() 不认这些已经被
   * 'upgrade' 事件摘走的连接，不自己记一笔的话关网关会留下悬挂的 TCP。
   */
  const upgradedSockets = new Set();
  const stats = { started: Date.now(), requests: 0, proxied: 0, denied: 0, logins: 0, failures: 0, upgrades: 0, lastError: "" };

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [id, session] of sessions) if (session.expiresAt <= now) sessions.delete(id);
    for (const [ip, record] of failures) {
      if (record.bannedUntil !== undefined && record.bannedUntil <= now) failures.delete(ip);
      else if (record.bannedUntil === undefined && now - record.lastAttempt > settings.lockoutMs * 4) failures.delete(ip);
    }
  }, 60_000);
  sweep.unref?.();

  /** 当前设置（只读快照）。 */
  const currentSettings = () => ({ ...settings });

  /** 改设置（宿主热改配置时调用）。 */
  function setSettings(patch) {
    settings = { ...settings, ...(patch ?? {}) };
    return currentSettings();
  }

  /** 上游权威文本（Host 头用它，cookie 也按它签名）。 */
  function upstreamAuthority() {
    const upstream = getUpstream();
    if (upstream === undefined || upstream === null) return undefined;
    return upstream.host + ":" + String(upstream.port);
  }

  /**
   * 取上游会话 cookie：宿主用进程启动令牌向本机 DSH 换一次，缓存 12 小时。
   * 远端浏览器全程看不到这个 cookie 的来源。
   */
  async function ensureUpstreamCookie(force) {
    const authority = upstreamAuthority();
    if (authority === undefined) return undefined;
    const fresh = upstreamCookie !== undefined && Date.now() - upstreamCookieAt < 12 * 60 * 60 * 1000;
    if (fresh && force !== true) return upstreamCookie;
    try {
      const cookie = await mintCookie();
      if (typeof cookie === "string" && cookie !== "") {
        upstreamCookie = cookie;
        upstreamCookieAt = Date.now();
        return upstreamCookie;
      }
      stats.lastError = "上游未返回会话 cookie（DSH web 可能已换过启动令牌）";
    } catch (error) {
      stats.lastError = "换取上游会话 cookie 失败：" + String(error?.message ?? error);
      log("warn", stats.lastError);
    }
    return upstreamCookie;
  }

  /* -------------------------------------------------------------- 认证 */

  /**
   * 判断请求能不能过门。
   * @returns {{ok: true, session?: object} | {ok: false, redirect?: string, status?: number, message?: string}}
   */
  function authorize(req, url) {
    const host = req.headers.host;
    const origin = req.headers.origin;
    const fetchSite = req.headers["sec-fetch-site"];
    if (fetchSite === "cross-site") {
      stats.denied += 1;
      return { ok: false, status: 403, message: "cross-site request rejected" };
    }
    if (typeof origin === "string" && origin !== "null" && !sameAuthority(origin, host)) {
      stats.denied += 1;
      return { ok: false, status: 403, message: "origin does not match this host" };
    }
    if (typeof settings.accessKey === "string" && settings.accessKey !== "") {
      const key = url.searchParams.get("k");
      if (key !== null && safeEqualString(key, settings.accessKey)) {
        const session = openSession(req);
        return { ok: true, session, redirect: stripSensitiveQuery(req.url) };
      }
    }
    const id = readCookie(req.headers.cookie, COOKIE_NAME);
    if (id !== undefined) {
      const session = sessions.get(id);
      if (session !== undefined && session.expiresAt > Date.now()) {
        session.lastSeenAt = Date.now();
        session.requests += 1;
        return { ok: true, session };
      }
      if (session !== undefined) sessions.delete(id);
    }
    stats.denied += 1;
    return { ok: false, redirect: loginRedirectFor(req) };
  }

  /** 未认证时：页面导航送去登录页，接口调用回 401。 */
  function loginRedirectFor(req) {
    const accepts = String(req.headers.accept ?? "");
    const navigate = req.headers["sec-fetch-mode"] === "navigate" || accepts.includes("text/html");
    if (!navigate) return undefined;
    const next = safeNext(req.url ?? "/");
    return LOGIN_PATH + (next === "/" ? "" : "?next=" + encodeURIComponent(next));
  }

  /** 建一个会话并返回记录。 */
  function openSession(req, ttlMs) {
    const id = newToken();
    const now = Date.now();
    const ttl = Number.isFinite(ttlMs) ? ttlMs : settings.sessionTtlMs;
    const session = {
      id,
      ip: clientIp(req),
      userAgent: String(req.headers["user-agent"] ?? "").slice(0, 160),
      createdAt: now,
      lastSeenAt: now,
      expiresAt: now + ttl,
      requests: 0,
    };
    sessions.set(id, session);
    return session;
  }

  /** 会话 cookie 头（SameSite=Lax：手机点链接进来也带得上）。 */
  function sessionCookieHeader(session, ttlMs) {
    const maxAge = Math.max(1, Math.floor((Number.isFinite(ttlMs) ? ttlMs : settings.sessionTtlMs) / 1000));
    return COOKIE_NAME + "=" + session.id + "; Path=/; Max-Age=" + String(maxAge) + "; HttpOnly; SameSite=Lax";
  }

  /** 该 IP 现在能不能尝试登录。 */
  function attemptGate(ip) {
    const record = failures.get(ip);
    if (record === undefined) return { ok: true };
    const now = Date.now();
    if (record.bannedUntil !== undefined && record.bannedUntil > now) {
      return { ok: false, retryAfter: Math.ceil((record.bannedUntil - now) / 1000) };
    }
    return { ok: true };
  }

  /** 记一次失败；超阈值就锁定。 */
  function noteFailure(ip) {
    const now = Date.now();
    const record = failures.get(ip) ?? { count: 0, lastAttempt: now, bannedUntil: undefined };
    record.count += 1;
    record.lastAttempt = now;
    if (record.count >= settings.maxFailures) {
      record.bannedUntil = now + settings.lockoutMs;
      record.count = 0;
    }
    failures.set(ip, record);
    stats.failures += 1;
    return record.bannedUntil;
  }

  /** 登录成功：清掉失败计数。 */
  function noteSuccess(ip) {
    failures.delete(ip);
    stats.logins += 1;
  }

  async function readBody(req, limit) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.byteLength;
      if (size > limit) {
        const error = new Error("body too large");
        error.tooLarge = true;
        throw error;
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  /* -------------------------------------------------------------- 处理 */

  async function handleLoginGet(req, res, url) {
    const next = safeNext(url.searchParams.get("next"));
    const html = renderLoginPage({
      next,
      target: "http://" + String(req.headers.host ?? "") + next,
      keySet: typeof settings.accessKey === "string" && settings.accessKey !== "",
    });
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" });
    res.end(req.method === "HEAD" ? undefined : html);
  }

  async function handleLoginPost(req, res) {
    const ip = clientIp(req);
    const gate = attemptGate(ip);
    if (!gate.ok) {
      res.writeHead(429, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "retry-after": String(gate.retryAfter),
      });
      res.end(renderLoginPage({ error: "尝试次数过多，请 " + String(gate.retryAfter) + " 秒后再试。", next: "/" }));
      return;
    }
    let form;
    try {
      form = new URLSearchParams(await readBody(req, MAX_LOGIN_BODY_BYTES));
    } catch (error) {
      const status = error?.tooLarge === true ? 413 : 400;
      sendText(res, status, status === 413 ? "body too large" : "bad request");
      return;
    }
    const password = form.get("password") ?? "";
    const next = safeNext(form.get("next"));
    let accepted = false;
    try {
      accepted = password !== "" && (await verifyPassword(password)) === true;
    } catch (error) {
      log("warn", "密码校验抛错：" + String(error?.message ?? error));
      accepted = false;
    }
    if (!accepted) {
      const bannedUntil = noteFailure(ip);
      const message = bannedUntil === undefined
        ? "密码不对，再试一次。"
        : "密码连续输错，已锁定 " + String(Math.round(settings.lockoutMs / 1000)) + " 秒。";
      log("warn", "登录失败 ip=" + ip);
      res.writeHead(bannedUntil === undefined ? 401 : 429, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        ...(bannedUntil === undefined ? {} : { "retry-after": String(Math.max(1, Math.ceil((bannedUntil - Date.now()) / 1000))) }),
      });
      res.end(renderLoginPage({ error: message, next }));
      return;
    }
    noteSuccess(ip);
    const session = openSession(req);
    log("info", "登录成功 ip=" + ip);
    res.writeHead(303, {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "location": next,
      "set-cookie": sessionCookieHeader(session),
      "referrer-policy": "no-referrer",
    });
    res.end();
  }

  function handleLogout(req, res) {
    const id = readCookie(req.headers.cookie, COOKIE_NAME);
    if (id !== undefined) sessions.delete(id);
    res.writeHead(303, {
      "cache-control": "no-store",
      "location": LOGIN_PATH,
      "set-cookie": COOKIE_NAME + "=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax",
      "referrer-policy": "no-referrer",
    });
    res.end();
  }

  /** 组装转发头：归一 Host/Origin、换上游 cookie、打标记头。 */
  function upstreamHeaders(req, cookie, session) {
    const out = {};
    for (const [rawKey, rawValue] of Object.entries(req.headers)) {
      if (rawValue === undefined) continue;
      const key = rawKey.toLowerCase();
      if (HOP_BY_HOP.has(key)) continue;
      if (FORWARD_HEADERS.has(key)) continue;
      if (key === "host" || key === "origin" || key === "referer" || key === "cookie") continue;
      // 这两个是网关自己打的：客户端带来的同名头一律不信。
      if (key === REMOTE_MARKER || key === SESSION_HEADER) continue;
      out[key] = rawValue;
    }
    const authority = upstreamAuthority();
    out.host = authority ?? "127.0.0.1";
    if (req.headers.origin !== undefined && authority !== undefined) out.origin = "http://" + authority;
    if (cookie !== undefined) out.cookie = cookie;
    out[REMOTE_MARKER] = "gateway";
    // 让上游（管理面）知道这条请求属于哪个远端会话：设置页据此标出「当前这条」。
    if (session !== undefined && session !== null && typeof session.id === "string") out[SESSION_HEADER] = session.id;
    const ip = clientIp(req);
    if (ip !== "") out["x-forwarded-for"] = ip;
    return out;
  }

  /** 上游响应头 → 转发给远端的响应头（剥逐跳头，扣下上游的认证 cookie）。 */
  function forwardHeaders(upstreamRes) {
    const out = {};
    for (const [key, value] of Object.entries(upstreamRes.headers)) {
      const name = key.toLowerCase();
      if (HOP_BY_HOP.has(name)) continue;
      // 上游的认证 cookie 属于宿主机，不下发给远端浏览器。
      if (name === "set-cookie") continue;
      out[key] = value;
    }
    if (settings.debug === true) out["x-dsh-ra-upstream"] = String(upstreamRes.statusCode ?? "");
    return out;
  }



  /** 反向代理：认证后把请求原样转给上游，响应原样管道回传（不做任何改写）。 */
  async function proxyHttp(req, res, session) {
    const upstream = getUpstream();
    if (upstream === undefined || upstream === null) {
      stats.lastError = "没有可用的上游（DSH web 服务尚未就绪）";
      sendText(res, 503, "dsh-remote: upstream web server is not available\n");
      return;
    }
    const cookie = await ensureUpstreamCookie();
    const headers = upstreamHeaders(req, cookie, session);
    const path = stripSensitiveQuery(req.url);
    const isIndex = req.method === "GET" && (path === "/" || path === "/index.html");
    const upstreamReq = http.request(
      { host: upstream.host, port: upstream.port, method: req.method, path, headers, agent },
      (upstreamRes) => {
        if (upstreamRes.statusCode === 401 && (isIndex || path.startsWith("/api"))) {
          // 上游换了启动令牌 / cookie 过期：丢掉缓存，下次请求重新换。
          upstreamCookie = undefined;
          upstreamCookieAt = 0;
        }
        res.writeHead(upstreamRes.statusCode ?? 502, forwardHeaders(upstreamRes));
        upstreamRes.pipe(res);
      },
    );
    upstreamReq.on("error", (error) => {
      stats.lastError = "转发失败：" + String(error?.message ?? error);
      log("warn", stats.lastError);
      if (!res.headersSent) sendText(res, 502, "dsh-remote: upstream error\n");
      else res.destroy();
    });
    res.on("close", () => {
      if (!res.writableEnded) upstreamReq.destroy();
    });
    req.pipe(upstreamReq);
    stats.proxied += 1;
  }

  /** upgrade（WebSocket 一类）：认证后裸 socket 对接上游。 */
  async function handleUpgrade(req, socket, head) {
    const url = new URL(req.url ?? "/", "http://gateway.invalid");
    if (url.pathname.startsWith(RESERVED_PREFIX)) {
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      return;
    }
    const gate = authorize(req, url);
    if (!gate.ok || gate.redirect !== undefined) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      return;
    }
    const upstream = getUpstream();
    if (upstream === undefined || upstream === null) {
      socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      return;
    }
    // 冷启动后首个请求就可能是 WS 升级：和普通转发一样先确保上游 cookie，
    // 否则握手被上游当匿名连接拒掉、而页面看上去「刚打开就连不上」。
    const cookie = await ensureUpstreamCookie();
    if (socket.destroyed) return;
    // 逐跳头在普通转发里要剥掉，在 upgrade 里恰恰是握手的本体：
    // Connection/Upgrade 必须留着，否则上游只会当成一个普通 GET 答 200。
    const headers = upstreamHeaders(req, cookie, gate.session);
    if (req.headers.upgrade !== undefined) headers.upgrade = req.headers.upgrade;
    headers.connection = "Upgrade";
    const lines = [req.method + " " + String(req.url ?? "/") + " HTTP/1.1"];
    for (const [key, value] of Object.entries(headers)) {
      if (Array.isArray(value)) for (const item of value) lines.push(key + ": " + item);
      else lines.push(key + ": " + String(value));
    }
    upgradedSockets.add(socket);
    socket.once("close", () => upgradedSockets.delete(socket));
    const upstreamSocket = net.connect({ host: upstream.host, port: upstream.port }, () => {
      upstreamSocket.write(lines.join("\r\n") + "\r\n\r\n");
      if (head !== undefined && head.length > 0) upstreamSocket.write(head);
      upstreamSocket.pipe(socket);
      socket.pipe(upstreamSocket);
      stats.upgrades += 1;
    });
    /** 一条隧道两半：任何一半收摊，另一半立刻跟着收。 */
    const shutdown = () => {
      if (upstreamSocket.destroyed !== true) upstreamSocket.destroy();
      if (socket.destroyed !== true) socket.destroy();
    };
    upstreamSocket.on("error", (error) => {
      stats.lastError = "upgrade 转发失败：" + String(error?.message ?? error);
      shutdown();
    });
    // http.Server 交出来的 socket 是 allowHalfOpen 的：对端半关（浏览器关标签页）
    // 只会触发 'end'，不会自己 close —— 只听 'close' 会把两边都挂成半开。
    socket.on("error", shutdown);
    socket.on("end", shutdown);
    socket.on("close", shutdown);
    upstreamSocket.on("close", shutdown);
  }

  async function handle(req, res) {
    stats.requests += 1;
    let url;
    try {
      url = new URL(req.url ?? "/", "http://gateway.invalid");
    } catch {
      sendText(res, 400, "bad request");
      return;
    }
    const path = url.pathname;
    if (path === HEALTH_PATH) {
      sendJson(res, 200, { ok: true, service: "dsh-remote", running: true, sessions: sessions.size });
      return;
    }
    if (path === LOGIN_PATH) {
      if (req.method === "POST") return handleLoginPost(req, res);
      if (req.method === "GET" || req.method === "HEAD") return handleLoginGet(req, res, url);
      sendText(res, 405, "method not allowed");
      return;
    }
    if (path === LOGOUT_PATH) {
      handleLogout(req, res);
      return;
    }
    if (path.startsWith(RESERVED_PREFIX)) {
      sendText(res, 404, "not found");
      return;
    }
    const gate = authorize(req, url);
    if (gate.ok !== true) {
      if (gate.redirect !== undefined) {
        res.writeHead(303, { location: gate.redirect, "cache-control": "no-store", "referrer-policy": "no-referrer" });
        res.end();
        return;
      }
      sendText(res, gate.status ?? 401, (gate.message ?? "authentication required") + "\n", {
        ...(gate.status === 403 ? {} : { "www-authenticate": 'FormBased realm="dsh-remote"' }),
      });
      return;
    }
    if (gate.redirect !== undefined) {
      const ttl = settings.sessionTtlMs;
      res.writeHead(303, {
        location: gate.redirect,
        "cache-control": "no-store",
        "set-cookie": sessionCookieHeader(gate.session, ttl),
        "referrer-policy": "no-referrer",
      });
      res.end();
      return;
    }
    try {
      await proxyHttp(req, res, gate.session);
    } catch (error) {
      stats.lastError = String(error?.message ?? error);
      if (!res.headersSent) sendText(res, 500, "gateway error\n");
    }
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      log("warn", "网关处理异常：" + String(error?.message ?? error));
      if (!res.headersSent) sendText(res, 500, "gateway error\n");
      else res.destroy();
    });
  });
  server.on("upgrade", (req, socket, head) => {
    handleUpgrade(req, socket, head).catch((error) => {
      log("warn", "upgrade 处理异常：" + String(error?.message ?? error));
      if (socket.destroyed !== true) socket.destroy();
    });
  });
  server.on("clientError", (error, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  });

  /** 起监听；端口写 0 时由系统分配。 */
  function listen(listenOptions) {
    const host = listenOptions?.host ?? "0.0.0.0";
    const port = Number(listenOptions?.port ?? 0);
    return new Promise((resolve, reject) => {
      const onError = (error) => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        server.off("error", onError);
        const address = server.address();
        resolve({ host, port: typeof address === "object" && address !== null ? address.port : port });
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, host);
    });
  }

  /** 停监听并断开所有连接。 */
  function close() {
    clearInterval(sweep);
    return new Promise((resolve) => {
      for (const socket of upgradedSockets) {
        socket.destroy();
        upgradedSockets.delete(socket);
      }
      try {
        server.closeAllConnections?.();
      } catch {
        /* 老 node：忽略 */
      }
      if (!server.listening) {
        agent.destroy();
        resolve();
        return;
      }
      server.close(() => {
        agent.destroy();
        resolve();
      });
    });
  }

  /**
   * 在线会话（不含内部字段之外的东西）。
   * @param currentId - 发起这次查询的会话 id；有了它，列表就能标出「当前这条」。
   */
  function listSessions(currentId) {
    const now = Date.now();
    return [...sessions.values()]
      .filter((session) => session.expiresAt > now)
      .map((session) => ({
        id: session.id,
        ip: session.ip,
        userAgent: session.userAgent,
        createdAt: session.createdAt,
        lastSeenAt: session.lastSeenAt,
        expiresAt: session.expiresAt,
        requests: session.requests,
        current: currentId !== undefined && session.id === currentId,
      }))
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  }

  return {
    server,
    listen,
    close,
    handle,
    handleUpgrade,
    setSettings,
    currentSettings,
    listSessions,
    revokeSession(id) {
      return sessions.delete(id);
    },
    revokeAllSessions() {
      const count = sessions.size;
      sessions.clear();
      return count;
    },
    invalidateUpstreamCookie() {
      upstreamCookie = undefined;
      upstreamCookieAt = 0;
    },
    stats() {
      return { ...stats, sessions: sessions.size, upstreamCookie: upstreamCookie !== undefined, listenPort: server.address()?.port };
    },
  };
}
