/**
 * 上游（本机 DSH web）入口令牌与上游会话 cookie 的代取。
 *
 * 上游是带认证的：DSH web 只认「进程启动令牌 + 按权威签名的 cookie」。
 * 远端浏览器不该、也不能拿到那个令牌，所以由宿主侧用令牌换一次 cookie，
 * 之后网关转发时统一带上 —— 远端只认密码门，上游永远只看见回环地址。
 */
import http from "node:http";

/** 换 cookie 的超时：本机回环，5 秒足够；取不到就当没有。 */
const MINT_TIMEOUT_MS = 5000;

/**
 * 从 `webserver/entry-url` 收集到的入口列表里挑本机那条带令牌的地址。
 *
 * @param entries - 监听器同步追加进列表的入口。
 * @param baseUrl - 不带任何凭证的上游根地址。
 * @returns 带令牌的地址；列表里没有、或只有原样返回的裸地址时是 undefined。
 */
export function pickEntryUrl(entries, baseUrl) {
  if (!Array.isArray(entries)) return undefined;
  for (const entry of entries) {
    if (entry === null || typeof entry !== "object") continue;
    const url = entry.url;
    if (typeof url !== "string" || url === "" || url === baseUrl) continue;
    if (!url.startsWith(baseUrl)) continue;
    return url;
  }
  return undefined;
}

/**
 * 取上游「带进程启动令牌」的入口地址。
 *
 * 两条接口都得试，因为 DSH 换过提供方：
 *   · 0.2.2-rc.4 起：`connection` 服务不再有 authenticatedUrl，令牌只在 emit 型事件
 *     `webserver/entry-url` 里发放 —— dsh-host-authentication-token 把自己的带 token
 *     地址追加进 entries，这里同步广播一次就能收到；
 *   · 更早的版本：connection.authenticatedUrl(baseUrl) 直接给带 token 的地址。
 *
 * 两条路都不可用时返回 undefined（网关会不带上游凭证，远端页面停在上游 401），
 * 绝不抛错 —— 取不到令牌不该拖垮宿主。
 *
 * @param ctxLike - 带 emit / get 的宿主上下文（测试里可以是假对象）。
 * @param port - 上游 DSH web 的端口。
 * @returns 形如 http://127.0.0.1:<port>/?token=… 的地址，或 undefined。
 */
export function resolveUpstreamUrl(ctxLike, port) {
  const targetPort = Number(port);
  if (!Number.isInteger(targetPort) || targetPort <= 0) return undefined;
  const base = "http://127.0.0.1:" + String(targetPort) + "/";
  if (typeof ctxLike?.emit === "function") {
    try {
      const entries = [];
      ctxLike.emit("webserver/entry-url", base, entries);
      const picked = pickEntryUrl(entries, base);
      if (picked !== undefined) return picked;
    } catch {
      /* 没人接这个事件 / 某个监听器抛错：退回老接口 */
    }
  }
  try {
    const connection = typeof ctxLike?.get === "function" ? ctxLike.get("connection") : undefined;
    if (connection !== undefined && connection !== null && typeof connection.authenticatedUrl === "function") {
      return connection.authenticatedUrl(base);
    }
  } catch {
    /* 服务不可见就当没有这条路 */
  }
  return undefined;
}

/**
 * 造一个「代取上游会话 cookie」的函数。
 *
 * 拿上游的进程启动令牌向本机 DSH 要一次会话（返回 303 + Set-Cookie），
 * 把 dsh-auth-* 那一段留给网关复用。令牌由 resolveUpstreamUrl 取，
 * 远端浏览器全程看不到它，也无法伪造。
 *
 * @param options - 宿主上下文、上游地址读取器、日志。
 * @returns 幂等的 async 取 cookie 函数；失败返回 undefined，绝不抛错。
 */
export function createCookieMinter(options) {
  const ctxLike = options.ctxLike;
  const getUpstream = options.getUpstream;
  const log = typeof options.log === "function" ? options.log : () => {};
  /** 取不到上游令牌的告警只记一次，免得每个请求都刷一行。 */
  let warned = false;

  return async function mintUpstreamCookie() {
    const target = getUpstream();
    if (target === undefined) return undefined;
    const url = resolveUpstreamUrl(ctxLike, target.port);
    if (url === undefined) {
      if (warned !== true) {
        warned = true;
        log(
          "warn",
          "取不到上游入口令牌（webserver/entry-url 与 connection.authenticatedUrl 都不可用），远端页面会停在上游 401",
        );
      }
      return undefined;
    }
    return new Promise((resolve) => {
      const req = http.get(url, { headers: { accept: "text/html" } }, (res) => {
        const raw = res.headers["set-cookie"];
        res.resume();
        const list = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
        const picked = list
          .map((cookie) => String(cookie).split(";")[0])
          .filter((cookie) => cookie.startsWith("dsh-auth-"));
        resolve(picked.length > 0 ? picked.join("; ") : undefined);
      });
      req.on("error", (error) => {
        log("warn", "换取上游会话 cookie 失败：" + String(error?.message ?? error));
        resolve(undefined);
      });
      req.setTimeout(MINT_TIMEOUT_MS, () => {
        req.destroy();
        resolve(undefined);
      });
    });
  };
}
