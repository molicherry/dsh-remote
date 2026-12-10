/**
 * 管理面：挂在 DSH 自己的 web 上的设置页后端。
 *
 * 四条精确路由（都注册在 webServer 服务上，拿不到该服务就整段跳过）：
 *
 *   GET  /dsh-remote/status     状态快照（远端只读，且不含免密密钥）
 *   POST /dsh-remote/config     改配置（只允许本机）
 *   POST /dsh-remote/sessions   下线一条 / 全部（只允许本机）
 *   GET  /dsh-remote/download   按产物坐标下载文件（远端/本机都可）
 *
 * 准入分三种：远端（带网关标记头）只能读状态与下载；本机走 connection 服务的
 * Host/Origin 围栏 + 浏览器会话校验；没有 connection 的部署回退到「Host 必须是
 * loopback 且同源」。
 */
import { messageOf } from "./config.js";

/**
 * 造管理面。
 * @param options - 宿主上下文、路由前缀、日志、状态快照与写配置入口。
 * @returns `{ install }`：`install()` 把路由挂到 webServer 上。
 */
export function createAdmin(options) {
  const ctxLike = options.ctxLike;
  const prefix = options.prefix;
  const log = typeof options.log === "function" ? options.log : () => {};
  const remoteMarker = options.remoteMarker;
  const sessionHeader = options.sessionHeader;
  const cookieName = options.cookieName;
  const readCookie = options.readCookie;
  const status = options.status;
  const applyState = options.applyState;
  const gateway = options.gateway;
  const downloader = options.downloader;
  const onWebServer = options.onWebServer;

  /**
   * 管理面准入：
   *  · 从网关进来的请求（带标记头）只能读，不能改 —— 远端会话不该改本机配置；
   *  · 本机浏览器走 connection 服务的 Host/Origin 围栏 + 浏览器会话校验；
   *  · 没有 connection 服务的部署回退到「Host 必须是 loopback 且同源」。
   */
  function admitAdmin(req) {
    if (req.headers[remoteMarker] !== undefined) {
      return { ok: false, status: 403, message: "远端会话不能修改远程访问配置，请在本机操作" };
    }
    const connection = typeof ctxLike?.get === "function" ? ctxLike.get("connection") : undefined;
    if (connection !== undefined && typeof connection.requestRejection === "function") {
      const rejection = connection.requestRejection(req);
      if (rejection !== undefined) {
        return { ok: false, status: rejection, message: rejection === 401 ? "需要先在本机打开 DSH" : "来源不被信任" };
      }
      return { ok: true };
    }
    const host = String(req.headers.host ?? "");
    const hostname = host.startsWith("[") ? host.slice(1, host.indexOf("]")) : host.split(":")[0];
    const isLoopback = hostname === "localhost" || hostname === "::1" || hostname.startsWith("127.");
    if (!isLoopback) return { ok: false, status: 403, message: "只允许本机浏览器访问这个接口" };
    const origin = req.headers.origin;
    if (typeof origin === "string" && origin !== "null") {
      let originHost;
      try {
        originHost = new URL(origin).host;
      } catch {
        return { ok: false, status: 403, message: "跨站请求被拒绝" };
      }
      if (originHost !== host) return { ok: false, status: 403, message: "跨站请求被拒绝" };
    }
    return { ok: true };
  }

  /** 读一个小 JSON 请求体。 */
  async function readJsonBody(req, limit = 64 * 1024) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.byteLength;
      if (size > limit) throw new Error("请求体过大");
      chunks.push(chunk);
    }
    if (size === 0) return {};
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  }

  /** 统一的 JSON 回包。 */
  function reply(res, statusCode, value) {
    const body = Buffer.from(JSON.stringify(value), "utf8");
    res.writeHead(statusCode, {
      "content-type": "application/json; charset=utf-8",
      "content-length": String(body.byteLength),
      "cache-control": "no-store",
    });
    res.end(body);
  }

  /**
   * 这次请求属于哪个网关会话：远端由网关打在头里，本机直接读自己的会话 cookie。
   * 用来在在线会话列表里标出「当前这条」。
   */
  function snapshot(req, options) {
    const fromHeader = req.headers[sessionHeader];
    return status({
      ...options,
      currentSessionId: typeof fromHeader === "string" ? fromHeader : readCookie(req.headers.cookie, cookieName),
    });
  }

  /** 拒绝并回包；准入通过时返回 undefined。 */
  function reject(req, res) {
    const admission = admitAdmin(req);
    if (admission.ok === true) return undefined;
    reply(res, admission.status ?? 403, { ok: false, code: "rejected", message: admission.message });
    return admission;
  }

  /** 把路由挂到 webServer 上（拿不到服务时什么也不做）。 */
  function install() {
    if (typeof ctxLike?.inject !== "function") return;
    ctxLike.inject(["webServer"], (webCtx) => {
      const service = webCtx.webServer;
      if (typeof onWebServer === "function") onWebServer(service);
      log("info", "管理面挂在 " + prefix);

      const routes = [
        {
          path: prefix + "/status",
          handler: (req, res) => {
            // 远端会话只读看一眼状态，改配置必须在本机。
            if (req.headers[remoteMarker] !== undefined) {
              reply(res, 200, snapshot(req, { includeSecrets: false, remote: true }));
              return;
            }
            if (reject(req, res) !== undefined) return;
            reply(res, 200, snapshot(req, { includeSecrets: true, remote: false }));
          },
        },
        {
          path: prefix + "/config",
          handler: async (req, res) => {
            if (reject(req, res) !== undefined) return;
            if (req.method !== "POST") {
              reply(res, 405, { ok: false, code: "method", message: "用 POST" });
              return;
            }
            let body;
            try {
              body = await readJsonBody(req);
            } catch (error) {
              reply(res, 400, { ok: false, code: "bad-body", message: messageOf(error) });
              return;
            }
            try {
              await applyState(body);
            } catch (error) {
              reply(res, 400, { ok: false, code: "rejected", message: messageOf(error) });
              return;
            }
            log(
              "info",
              "配置已更新：" +
                JSON.stringify({
                  enabled: body.enabled,
                  bindHost: body.bindHost,
                  port: body.port,
                  passwordSet: body.password !== undefined,
                  accessKeySet: body.accessKey !== undefined && body.accessKey !== "",
                }),
            );
            reply(res, 200, snapshot(req, { includeSecrets: true, remote: false }));
          },
        },
        {
          path: prefix + "/sessions",
          handler: async (req, res) => {
            if (reject(req, res) !== undefined) return;
            if (req.method !== "POST") {
              reply(res, 405, { ok: false, code: "method", message: "用 POST" });
              return;
            }
            let body;
            try {
              body = await readJsonBody(req);
            } catch (error) {
              reply(res, 400, { ok: false, code: "bad-body", message: messageOf(error) });
              return;
            }
            if (body.all === true) {
              const count = gateway.revokeAllSessions();
              reply(res, 200, { ok: true, revoked: count, status: snapshot(req, { includeSecrets: true, remote: false }) });
              return;
            }
            if (typeof body.id === "string") {
              const revoked = gateway.revokeSession(body.id);
              reply(res, 200, { ok: true, revoked: revoked ? 1 : 0, status: snapshot(req, { includeSecrets: true, remote: false }) });
              return;
            }
            reply(res, 400, { ok: false, code: "bad-body", message: "要 { id } 或 { all: true }" });
          },
        },
        {
          path: prefix + "/download",
          handler: async (req, res) => {
            if (req.method !== "GET" && req.method !== "HEAD") {
              reply(res, 405, { ok: false, code: "method", message: "用 GET" });
              return;
            }
            // 远端（带网关标记头）已经过了密码门；本机请求仍走管理面准入。
            if (req.headers[remoteMarker] === undefined && reject(req, res) !== undefined) return;
            await downloader.handle(req, res);
          },
        },
      ];

      for (const route of routes) {
        webCtx.effect(
          () =>
            service.register({
              kind: "exact",
              path: route.path,
              handler: (req, res) => {
                Promise.resolve(route.handler(req, res)).catch((error) => {
                  log("warn", route.path + " 处理失败：" + messageOf(error));
                  if (!res.headersSent) reply(res, 500, { ok: false, code: "internal", message: messageOf(error) });
                  else res.destroy();
                });
              },
            }),
          "dsh-remote: " + route.path,
        );
      }
    });
  }

  return { install, admitAdmin, reply, readJsonBody };
}
