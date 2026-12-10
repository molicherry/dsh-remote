/**
 * 落盘路径、宿主日志与配置形状。
 *
 * 配置只有一份：`$DSH_HOME/plugins/dsh-remote/config.json`。
 * 行 config 只是首次写入的种子；这里负责把它规整成可落盘、可校验的完整状态。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isIPv4, isIPv6 } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { ACCESS_KEY_PATTERN } from "./password.js";

/** 默认端口：与本机 DSH web 的 19387 错开一位，方便记忆。 */
export const DEFAULT_PORT = 19388;

/** 配置版本，将来迁移用。 */
export const STATE_VERSION = 1;

/** DSH home：宿主进程里优先读环境变量。 */
export function dshHome() {
  const fromEnv = process.env.DSH_HOME;
  if (typeof fromEnv === "string" && fromEnv !== "") return fromEnv;
  const profileDir = process.env.DSH_PROFILE_DIR;
  if (typeof profileDir === "string" && profileDir !== "") return join(profileDir, "..", "..");
  return join(process.env.USERPROFILE ?? process.env.HOME ?? ".", ".dsh");
}

/** 本插件的落盘目录。 */
export function stateDir() {
  return join(dshHome(), "plugins", "dsh-remote");
}

/** 配置文件路径。 */
export function statePath() {
  return join(stateDir(), "config.json");
}

/** 追加一行宿主日志（重载/重启之后还能回看）。 */
export function appendHostLog(line) {
  try {
    const dir = join(dshHome(), "logs", "dsh-remote");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "host.log"), "[" + new Date().toISOString() + "] " + line + "\n", { flag: "a" });
  } catch {
    /* 记不上就算了，绝不影响插件本身 */
  }
}

/** 报文里的错误文本。 */
export function messageOf(error) {
  return String(error?.message ?? error);
}

/** 安全同步读 JSON。 */
export function readJson(file) {
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    appendHostLog("配置解析失败（按默认值继续）：" + messageOf(error));
    return undefined;
  }
}

/** 一份完整配置的默认值。 */
export function defaultState(patch = {}) {
  return {
    version: STATE_VERSION,
    /** 开关：开启后网关才监听。 */
    enabled: false,
    /** 绑定地址：0.0.0.0 = 所有网卡；127.0.0.1 = 只给隧道/本机。 */
    bindHost: "0.0.0.0",
    /** 监听端口；0 = 系统分配。 */
    port: DEFAULT_PORT,
    /** scrypt 密码记录；undefined 表示还没设密码（这时网关不放行任何人）。 */
    password: undefined,
    /** 可选免密密钥；空串表示关闭。 */
    accessKey: "",
    /** 会话有效期（小时）。 */
    sessionTtlHours: 12,
    /** 同一 IP 连续失败几次后锁定。 */
    maxFailures: 5,
    /** 锁定时长（分钟）。 */
    lockoutMinutes: 5,
    /** 排障开关。 */
    debug: false,
    ...patch,
  };
}

/** 主机地址是否可绑定：通配、loopback，或一个字面 IP。 */
function normalizeBindHost(value) {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (text === "") return undefined;
  if (text === "0.0.0.0" || text === "::" || text === "127.0.0.1" || text === "localhost") return text;
  if (isIPv4(text) || isIPv6(text)) return text;
  return undefined;
}

/** 把一份（可能来自文件、也可能来自请求体的）配置规整成合法值。 */
export function sanitizeState(raw, base) {
  const source = raw !== null && typeof raw === "object" ? raw : {};
  const next = { ...defaultState(), ...(base ?? {}) };
  if (typeof source.enabled === "boolean") next.enabled = source.enabled;
  // 密码记录原样带过去：它只能由 hashPassword 产出（明文走 patch.password，
  // 由 applyState 显式哈希）。漏掉这一步的后果是「重启/重载后密码没了」。
  if (source.password !== undefined && source.password !== null && typeof source.password === "object") {
    next.password = source.password;
  }
  const host = normalizeBindHost(source.bindHost);
  if (host !== undefined) next.bindHost = host;
  if (source.port !== undefined) {
    const port = Number(source.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("端口必须是 0-65535 的整数（0 表示自动分配）");
    next.port = port;
  }
  if (typeof source.accessKey === "string") {
    const key = source.accessKey.trim();
    if (key !== "" && ACCESS_KEY_PATTERN.test(key) !== true) throw new Error("访问密钥只能用 8-128 位字母、数字、- 和 _");
    next.accessKey = key;
  }
  if (source.sessionTtlHours !== undefined) {
    const hours = Number(source.sessionTtlHours);
    if (!Number.isFinite(hours) || hours < 1 || hours > 24 * 30) throw new Error("会话有效期取 1-720 小时");
    next.sessionTtlHours = hours;
  }
  if (source.maxFailures !== undefined) {
    const count = Number(source.maxFailures);
    if (!Number.isInteger(count) || count < 1 || count > 100) throw new Error("失败次数取 1-100");
    next.maxFailures = count;
  }
  if (source.lockoutMinutes !== undefined) {
    const minutes = Number(source.lockoutMinutes);
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > 1440) throw new Error("锁定时长取 1-1440 分钟");
    next.lockoutMinutes = minutes;
  }
  if (typeof source.debug === "boolean") next.debug = source.debug;
  next.version = STATE_VERSION;
  return next;
}

/** 配置 → 网关设置。 */
export function gatewaySettings(state) {
  return {
    sessionTtlMs: Math.round(Number(state.sessionTtlHours) * 3600 * 1000),
    maxFailures: Number(state.maxFailures),
    lockoutMs: Math.round(Number(state.lockoutMinutes) * 60 * 1000),
    accessKey: String(state.accessKey ?? ""),
    debug: state.debug === true,
  };
}

/** 本机可用的局域网 IPv4 地址。 */
export function localAddresses() {
  const out = [];
  const interfaces = networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family !== "IPv4") continue;
      if (entry.internal === true) continue;
      if (entry.address.startsWith("169.254.")) continue;
      out.push(entry.address);
    }
  }
  return out;
}
