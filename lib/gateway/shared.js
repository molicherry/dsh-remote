/**
 * dsh-remote / gateway/shared —— 网关的纯工具层：常量、Cookie/路径小工具、登录页。
 *
 * 这里不持有任何状态，也不 import 引擎包：网关运行在宿主进程里，但插件是
 * junction 装进 profile 的，Node 按真实路径解析 import，任何 @deepseek-ai/*
 * 顶层 import 都会让整个插件加载失败。
 */
import { randomBytes } from "node:crypto";
/** 登录页（GET 显示表单，POST 提交密码）。 */
export const LOGIN_PATH = "/__dsh-ra/login";
/** 退出登录：清 cookie 后回到登录页。 */
export const LOGOUT_PATH = "/__dsh-ra/logout";
/** 未认证也能访问的存活探针，给隧道/监控用。 */
export const HEALTH_PATH = "/__dsh-ra/health";
/** 本网关保留的路径前缀，绝不转发给上游。 */
export const RESERVED_PREFIX = "/__dsh-ra/";
/** 会话 cookie 名。 */
export const COOKIE_NAME = "dsh_ra_session";

/** 转发时给上游打的标记头：上游据此知道"这请求是从网关进来的，不是本机"。 */
export const REMOTE_MARKER = "x-dsh-remote";

/** 逐跳头：只对单条连接有意义，不能原样转发。 */
export const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** 浏览器/客户端自己声明的转发链头：一律不信、一律重写。 */
export const FORWARD_HEADERS = new Set(["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-forwarded-port", "x-real-ip"]);

/** 一次登录请求体上限：表单就这么大，超了直接掐。 */
export const MAX_LOGIN_BODY_BYTES = 4096;

/** 网关把「当前是哪个远端会话」告诉上游用的头（客户端自带的会被剥掉）。 */
export const SESSION_HEADER = "x-dsh-ra-session";

/** 默认设置；宿主会用落盘的配置覆盖它。 */
export const DEFAULT_SETTINGS = {
  /** 会话绝对有效期（毫秒）。 */
  sessionTtlMs: 12 * 60 * 60 * 1000,
  /** 同一 IP 连续失败多少次后锁定。 */
  maxFailures: 5,
  /** 锁定时长（毫秒）。 */
  lockoutMs: 5 * 60 * 1000,
  /** 可选免密访问密钥：带 ?k=<key> 直接登录，方便手机/书签。 */
  accessKey: "",
  /** 是否把远端请求的上游标记头写回响应（排障用，默认关）。 */
  debug: false,
};

/* ------------------------------------------------------------------ *
 * 小工具
 * ------------------------------------------------------------------ */

/** 常量时间比较两个字符串（长度不同也算，长度差异不早退）。 */
export function safeEqualString(actual, expected) {
  const a = Buffer.from(String(actual), "utf8");
  const b = Buffer.from(String(expected), "utf8");
  if (a.byteLength !== b.byteLength) {
    // 仍走一遍比较，避免长度差直接返回造成的时序差异。
    const filler = Buffer.alloc(a.byteLength);
    return bufferEqual(a, filler) && false;
  }
  return bufferEqual(a, b);
}

/** 常量时间比较两个 Buffer。 */
function bufferEqual(a, b) {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** 取裸 IP：IPv4-mapped IPv6 归一成 IPv4，便于按 IP 统计。 */
export function clientIp(req) {
  const raw = req.socket?.remoteAddress ?? "";
  return raw.startsWith("::ffff:") ? raw.slice(7) : raw;
}

/** 解析 Cookie 头里关心的那一个值。 */
export function readCookie(headerValue, name) {
  if (typeof headerValue !== "string") return undefined;
  for (const segment of headerValue.split(";")) {
    const at = segment.indexOf("=");
    if (at === -1) continue;
    if (segment.slice(0, at).trim() !== name) continue;
    return segment.slice(at + 1).trim();
  }
  return undefined;
}

/** 令牌：24 字节随机数，base64url，不带填充。 */
export function newToken() {
  return randomBytes(24).toString("base64url");
}

/** 把 Host 头（host 或 host:port）与一个绝对 URL 的 host 比较，忽略大小写。 */
export function sameAuthority(urlText, hostHeader) {
  try {
    const parsed = new URL(urlText);
    const host = String(hostHeader ?? "").toLowerCase();
    return parsed.host.toLowerCase() === host || parsed.hostname.toLowerCase() === host;
  } catch {
    return false;
  }
}

/** 只接受站内相对路径，防开放重定向。 */
export function safeNext(value) {
  if (typeof value !== "string" || value === "") return "/";
  if (!value.startsWith("/") || value.startsWith("//")) return "/";
  if (value.startsWith(RESERVED_PREFIX)) return "/";
  return value;
}

/** 去掉转发 URL 里的令牌参数与免密密钥参数。 */
export function stripSensitiveQuery(rawUrl) {
  try {
    const url = new URL(rawUrl ?? "/", "http://gateway.invalid");
    let touched = false;
    for (const key of ["token", "k"]) {
      if (url.searchParams.has(key)) {
        url.searchParams.delete(key);
        touched = true;
      }
    }
    if (!touched) return rawUrl ?? "/";
    const search = url.searchParams.toString();
    return url.pathname + (search === "" ? "" : "?" + search);
  } catch {
    return rawUrl ?? "/";
  }
}

/** 发送一个纯文本响应。 */
export function sendText(res, status, text, extraHeaders) {
  const body = Buffer.from(text, "utf8");
  res.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "content-length": String(body.byteLength),
    "cache-control": "no-store",
    ...(extraHeaders ?? {}),
  });
  res.end(body);
}

/** 发送一个 JSON 响应。 */
export function sendJson(res, status, value, extraHeaders) {
  const body = Buffer.from(JSON.stringify(value), "utf8");
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(body.byteLength),
    "cache-control": "no-store",
    ...(extraHeaders ?? {}),
  });
  res.end(body);
}

/** HTML 转义。 */
function esc(value) {
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

/* ------------------------------------------------------------------ *
 * 登录页
 * ------------------------------------------------------------------ */

/**
 * 渲染登录页：单文件、内联样式、跟随系统深浅色，不引任何外部资源。
 * @param options - 文案、错误、目标地址与表单隐藏字段。
 * @returns 完整 HTML 文本。
 */
export function renderLoginPage(options = {}) {
  const { error = "", next = "/", target = "", keySet = false } = options;
  const errorBlock = error === "" ? "" : '<div class="err">' + esc(error) + "</div>";
  const keyHint = keySet ? '<div class="hint">也可以用带密钥的链接直接进入（设置里生成）。</div>' : "";
  return [
    "<!doctype html>",
    '<html lang="zh-CN"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">',
    '<meta name="robots" content="noindex,nofollow">',
    "<title>DSH 远程访问</title>",
    "<style>",
    ":root{color-scheme:light dark;--bg:#f5f6f8;--card:#fff;--fg:#1b1c1f;--dim:#6b6f76;--line:#e3e5e9;--brand:#4d6bfe;--brand-hover:#3f5ae6;--err:#d92d20;--errbg:#fef3f2}",
    "@media (prefers-color-scheme:dark){:root{--bg:#16171a;--card:#1f2024;--fg:#eceef2;--dim:#9aa0aa;--line:#2c2e33;--err:#ff8078;--errbg:#2a1a19}}",
    "*{box-sizing:border-box}",
    "html,body{height:100%}",
    "body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI','Noto Sans SC',sans-serif;display:flex;align-items:center;justify-content:center;padding:24px;padding:24px max(24px,env(safe-area-inset-right)) max(24px,env(safe-area-inset-bottom)) max(24px,env(safe-area-inset-left))}",
    ".card{width:100%;max-width:380px;background:var(--card);border:1px solid var(--line);border-radius:16px;padding:28px;box-shadow:0 8px 30px rgba(0,0,0,.06)}",
    ".brand{display:flex;align-items:center;gap:10px;margin-bottom:18px}",
    ".mark{width:32px;height:32px;border-radius:9px;background:var(--brand);color:#fff;display:flex;align-items:center;justify-content:center;flex:none}",
    "h1{margin:0;font-size:16px;font-weight:600}",
    ".sub{margin:2px 0 0;font-size:12px;color:var(--dim)}",
    "label{display:block;margin:18px 0 6px;font-size:13px;color:var(--dim)}",
    "input[type=password]{width:100%;height:44px;padding:0 12px;border:1px solid var(--line);border-radius:10px;background:transparent;color:inherit;font:inherit;font-size:16px;outline:none}",
    "input[type=password]:focus{border-color:var(--brand);box-shadow:0 0 0 3px color-mix(in srgb,var(--brand) 18%,transparent)}",
    "button{width:100%;height:44px;margin-top:16px;border:0;border-radius:10px;background:var(--brand);color:#fff;font:600 15px/1 inherit;cursor:pointer;touch-action:manipulation}",
    "button:hover{background:var(--brand-hover)}",
    ".err{margin-top:14px;padding:9px 11px;border-radius:9px;background:var(--errbg);color:var(--err);font-size:13px}",
    ".hint{margin-top:14px;font-size:12px;color:var(--dim)}",
    ".foot{margin-top:20px;padding-top:14px;border-top:1px solid var(--line);font-size:12px;color:var(--dim);word-break:break-all}",
    "</style></head><body>",
    '<form class="card" method="post" action="' + LOGIN_PATH + '">',
    '<div class="brand"><span class="mark"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="10" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg></span>',
    "<div><h1>DSH 远程访问</h1><p class=\"sub\">Remote Access — 需要访问密码</p></div></div>",
    errorBlock,
    '<label for="pw">访问密码 / Password</label>',
    '<input id="pw" name="password" type="password" autocomplete="current-password" autofocus required>',
    '<input type="hidden" name="next" value="' + esc(next) + '">',
    "<button type=\"submit\">进入 / Sign in</button>",
    keyHint,
    target === "" ? "" : '<div class="foot">' + esc(target) + "</div>",
    "</form></body></html>",
  ].join("\n");
}

/* ------------------------------------------------------------------ *
 * 网关
 * ------------------------------------------------------------------ */
