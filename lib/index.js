/**
 * DSH 远程访问 · Remote Access —— 宿主半区（cordis 插件入口）。
 *
 * 装上之后，「设置 → 插件 → 组合包 dsh-remote → 该行的『配置』」里
 * 有一个开关：打开就把本机的 DSH 网页暴露到 ip:端口，并且必须先输对密码
 * 才能用 —— 于是别的电脑/手机上打开这个地址，就是同一套 DSH。
 *
 * ── 组成 ─────────────────────────────────────────────────────────────
 *
 *   config.js     落盘路径、配置形状与校验、宿主日志
 *   password.js   scrypt 哈希/校验、免密密钥
 *   upstream.js   上游入口令牌与「代取上游 cookie」
 *   gateway/      纯 node 的登录门 + 反向代理（零外部依赖、可单测）
 *   admin.js      挂在 DSH web 上的管理端点（设置页后端）
 *   本文件         装配：状态、监听生命周期、模块接线
 *
 * ── 为什么不直接给 webServer 换个 0.0.0.0 绑定 ───────────────────────
 *
 * 因为那样等于「没有门」：DSH 自己的 web 面只认进程启动令牌与按权威签名的
 * cookie，它明说自己不是认证层；而 /api 的 Host/Origin 围栏又要求非 loopback
 * 权威必须写进 trustedHosts。走网关则两边都不用改：上游永远只看见
 * 127.0.0.1:<port>，多出来的那一层密码门在网关这边，可关可配、可随时下线。
 *
 * @module dsh-remote
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { createGateway, COOKIE_NAME, REMOTE_MARKER, SESSION_HEADER, readCookie } from "./gateway/index.js";
import {
  appendHostLog,
  gatewaySettings,
  localAddresses,
  messageOf,
  readJson,
  sanitizeState,
  stateDir,
  statePath,
} from "./config.js";
import { generateAccessKey, hashPassword, hashPasswordSync, verifyPassword } from "./password.js";
import { createCookieMinter } from "./upstream.js";
import { createDeliverableDownloader } from "./download.js";
import { createAdmin } from "./admin.js";

/** 插件名：与 package.json 的 name、cordis.patch.yml 里的 name 一致。 */
export const name = "dsh-remote";

/** 管理面路径前缀（挂在 DSH 自己的 web 上，只给本机浏览器用）。 */
export const ADMIN_PREFIX = "/dsh-remote";

// 供自检与未来的内部拆分使用：这些是插件内部的稳定工具，不是对外 API。
export { DEFAULT_PORT, defaultState, localAddresses, sanitizeState, stateDir, statePath } from "./config.js";
export { hashPassword, verifyPassword } from "./password.js";
export { pickEntryUrl, resolveUpstreamUrl } from "./upstream.js";

/**
 * 一行 patch 即可挂载：
 *
 *   - insert:
 *       - id: remote-access-gateway
 *         name: 'dsh-remote'
 *         config:
 *           port: 19388
 *
 * 行 id 用 remote-access-gateway，不用 remote-access：官方 dsh-base 自带同 id 的
 * remoteAccess 策略行，撞 id 会把它顶掉、整个 API 层停在 pending（详见 cordis.patch.yml）。
 *
 * config 只是**首次**写入配置文件的种子；之后一切以设置页写的那份为准
 * （行 config 里写 password 时，明文只用来初始化一次哈希）。
 *
 * @param ctx - 宿主插件上下文。
 * @param config - 该行的 config。
 */
export function apply(ctx, config = {}) {
  try {
    return applyInner(ctx, config);
  } catch (error) {
    appendHostLog("装载失败：" + messageOf(error) + "\n" + String(error?.stack ?? "").split("\n").slice(0, 12).join("\n"));
    throw error;
  }
}

function applyInner(ctx, config = {}) {
  const logger = typeof ctx.get === "function" ? ctx.get("logger") : undefined;
  const log = (level, message) => {
    const text = "dsh-remote: " + message;
    const fn = logger?.[level];
    if (typeof fn === "function") fn.call(logger, text);
    if (level === "error" || level === "warn") appendHostLog(level + " " + message);
  };

  /**
   * 当前生效的配置。装载时先把配置文件里可能残留的明文密码同步迁移成哈希，
   * 再进入后面的装配 —— 这样首次 syncListener 就一定能看见密码，不会出现
   * 「配置显示已开、实际还没监听」的启动窗口。
   */
  const loaded = loadState();
  let state = loaded.state;
  if (loaded.plain !== "") {
    try {
      state = { ...state, password: hashPasswordSync(loaded.plain) };
      persist();
      appendHostLog("已从明文初始化访问密码（落盘只留 scrypt 哈希）");
    } catch (error) {
      appendHostLog("初始化访问密码失败：" + messageOf(error));
    }
  }

  /** webServer 服务里的上游信息；webServer 还没上来时是 undefined。 */
  let upstream;

  /**
   * 每次读最新值，所以 web 服务重载换了端口也不用重启网关。
   * @returns {{host: string, port: number} | undefined}
   */
  const getUpstream = () => {
    if (upstream === undefined) return undefined;
    const port = Number(upstream.port);
    if (!Number.isInteger(port) || port <= 0) return undefined;
    return { host: "127.0.0.1", port };
  };

  const mintUpstreamCookie = createCookieMinter({ ctxLike: ctx, getUpstream, log });

  /** 远端把它当「下载该产物」用：坐标 → 字节，走宿主自己的会话/文件服务。 */
  const downloader = createDeliverableDownloader({ ctxLike: ctx, log });

  const gateway = createGateway({
    log,
    settings: gatewaySettings(state),
    getUpstream,
    verifyPassword: async (plain) => {
      const record = state.password;
      if (record === undefined) return false;
      return verifyPassword(plain, record);
    },
    mintCookie: async () => mintUpstreamCookie(),
  });

  /* -------------------------------------------------------------- 配置读写 */

  /**
   * 读落盘配置；文件不存在时用该行的 config 当种子。
   * @returns {{state: object, plain: string}} 规整后的配置，以及待迁移的明文密码（没有时是空串）。
   */
  function loadState() {
    const saved = readJson(statePath());
    const seedSource = typeof config === "object" && config !== null ? config : {};
    const seeded = sanitizeState({ ...seedSource, password: undefined, clearPassword: undefined, generateAccessKey: undefined }, undefined);
    const merged = sanitizeState(saved ?? {}, seeded);
    // 明文入口（二选一，落盘一律是哈希）：
    //   · 配置文件 config.json 里直接写 "password": "明文"（保存后会被覆盖成哈希）；
    //   · 插件行 config 里写 password（patch 层覆盖）。
    // 有了它，就算设置页那一行没出来，也能纯靠文件把密码配起来。
    const plain =
      typeof saved?.password === "string"
        ? saved.password
        : typeof seedSource.password === "string"
          ? seedSource.password
          : "";
    return { state: merged, plain };
  }

  /** 把当前配置写回磁盘。 */
  function persist() {
    const file = statePath();
    try {
      mkdirSync(stateDir(), { recursive: true });
      writeFileSync(file, JSON.stringify(state, null, 2) + "\n", "utf8");
      return true;
    } catch (error) {
      log("error", "写配置失败 " + file + "：" + messageOf(error));
      return false;
    }
  }

  /* -------------------------------------------------------------- 监听生命周期 */

  /** 网关真正在听的地址；未开启时是 undefined。 */
  let listening;

  /** 按当前配置把网关拉起来 / 停下来。 */
  async function syncListener() {
    const want = state.enabled === true && state.password !== undefined;
    if (want !== true) {
      if (listening !== undefined) {
        await gateway.close();
        listening = undefined;
        log("info", "网关已停止");
      }
      return;
    }
    // 端口写 0 表示「系统挑一个」：这时绑哪儿由系统定，不能拿 0 跟实际端口比，
    // 否则改一次密码就会换一个端口（地址跟着变，远端书签全废）。
    const wantedPort = Number(state.port);
    const sameBinding =
      listening !== undefined && listening.host === state.bindHost && (wantedPort === 0 || listening.port === wantedPort);
    if (sameBinding) {
      gateway.setSettings(gatewaySettings(state));
      return;
    }
    if (listening !== undefined) {
      await gateway.close();
      listening = undefined;
    }
    gateway.setSettings(gatewaySettings(state));
    const bound = await gateway.listen({ host: state.bindHost, port: Number(state.port) });
    listening = bound;
    if (Number(state.port) === 0 && bound.port > 0) {
      // 「自动」只自动一次：系统挑到哪个端口就记住哪个，重载/重启后还绑同一个 ——
      // 否则每次开机地址都变，远端书签全废。想要重新挑，把端口再填 0 即可。
      state = { ...state, port: bound.port };
      persist();
      log("info", "自动分配端口 " + String(bound.port) + " 并记住它");
    }
    log("info", "网关监听 " + bound.host + ":" + String(bound.port));
  }

  /** 改配置：规整 → 落盘 → 应用。监听起不来时原样回滚。 */
  async function applyState(patch) {
    const previous = state;
    const candidate = sanitizeState(patch, previous);
    if (typeof patch?.password === "string" && patch.password !== "") {
      if (patch.password.length < 4) throw new Error("密码至少 4 位（建议 8 位以上）");
      candidate.password = await hashPassword(patch.password);
    }
    if (patch?.clearPassword === true) candidate.password = undefined;
    if (patch?.generateAccessKey === true) candidate.accessKey = generateAccessKey();
    if (patch?.enabled === true && candidate.password === undefined) throw new Error("请先设置访问密码，再开启远程访问");
    state = candidate;
    // 先落盘：写失败就原样退回，避免「内存/监听已改、磁盘没改」的不一致。
    if (persist() !== true) {
      state = previous;
      throw new Error("配置写入失败，请看宿主日志");
    }
    try {
      await syncListener();
    } catch (error) {
      // 监听起不来：回滚配置，并把回滚后的状态也落盘，内存与磁盘保持一致。
      state = previous;
      persist();
      await syncListener().catch(() => {});
      throw new Error("监听 " + candidate.bindHost + ":" + String(candidate.port) + " 失败：" + messageOf(error));
    }
    return state;
  }

  /* -------------------------------------------------------------- 状态 */

  /**
   * 对外（设置页）的状态快照。
   * @param options - includeSecrets：允许返回明文免密密钥；remote：经网关进来的请求；
   *   currentSessionId：发起这次查询的网关会话，用于在列表里标出「当前这条」。
   */
  function status(options = {}) {
    const includeSecrets = options.includeSecrets === true;
    const remote = options.remote === true;
    const settings = gateway.currentSettings();
    const stats = gateway.stats();
    const port = listening?.port ?? Number(state.port);
    const key = typeof state.accessKey === "string" ? state.accessKey : "";
    // 免密密钥等价于密码：只在非远端、且允许给密钥时才拼进地址里。
    const suffix = key === "" || remote || !includeSecrets ? "" : "/?k=" + encodeURIComponent(key);
    const urls = [];
    if (state.bindHost === "0.0.0.0" || state.bindHost === "::") {
      for (const address of localAddresses()) urls.push({ label: "局域网", url: "http://" + address + ":" + String(port) + suffix });
    } else if (state.bindHost === "127.0.0.1" || state.bindHost === "localhost") {
      urls.push({ label: "本机/隧道", url: "http://127.0.0.1:" + String(port) + suffix });
    } else {
      urls.push({ label: "指定网卡", url: "http://" + state.bindHost + ":" + String(port) + suffix });
    }
    return {
      ok: true,
      /** 这次请求是否从网关（远端）进来：远端只读配置。 */
      remote,
      readonly: remote,
      enabled: state.enabled === true,
      running: listening !== undefined,
      bindHost: state.bindHost,
      port: Number(state.port),
      listenPort: listening?.port,
      urls,
      passwordSet: state.password !== undefined,
      accessKey: includeSecrets && !remote ? key : key === "" ? "" : "已设置",
      accessKeySet: key !== "",
      sessionTtlHours: Number(state.sessionTtlHours),
      maxFailures: Number(state.maxFailures),
      lockoutMinutes: Number(state.lockoutMinutes),
      debug: state.debug === true,
      sessions: gateway.listSessions(options.currentSessionId),
      upstream: getUpstream() === undefined ? "未就绪" : "127.0.0.1:" + String(getUpstream().port),
      settings: {
        sessionTtlMs: settings.sessionTtlMs,
        maxFailures: settings.maxFailures,
        lockoutMs: settings.lockoutMs,
      },
      stats,
      configPath: statePath(),
      lastError: stats.lastError ?? "",
    };
  }

  /* -------------------------------------------------------------- 管理面 */

  const admin = createAdmin({
    ctxLike: ctx,
    prefix: ADMIN_PREFIX,
    log,
    remoteMarker: REMOTE_MARKER,
    sessionHeader: SESSION_HEADER,
    cookieName: COOKIE_NAME,
    readCookie,
    status,
    applyState,
    gateway,
    downloader,
    onWebServer: (service) => {
      upstream = { port: service.port, host: service.host };
      log("info", "上游 DSH web 在 " + service.host + ":" + String(service.port));
    },
  });
  /* -------------------------------------------------------------- 启动 */

  admin.install();

  // 开关立刻生效：装载时按落盘配置决定是否监听，卸载时把监听停干净。
  syncListener()
    .then(() => {
      if (listening !== undefined) {
        log("info", "远程访问已开启：" + listening.host + ":" + String(listening.port));
      }
    })
    .catch((error) => log("error", "启动网关失败：" + messageOf(error)));

  if (typeof ctx.effect === "function") {
    ctx.effect(
      () => () => {
        const stop = gateway.close();
        listening = undefined;
        stop.catch(() => {});
      },
      "dsh-remote: gateway listener",
    );
  }

  appendHostLog("插件已装载；enabled=" + String(state.enabled) + " port=" + String(state.port) + " bindHost=" + state.bindHost);
  appendHostLog("组合事实：" + describeComposition(ctx));
}

/**
 * 把「浏览器半区能不能找到自己」这条线索写进宿主日志。
 *
 * 设置页那一行要出现「配置」，需要两件事同时成立：客户端模块表里有本包，
 * 且注册用的 slot 键与组合里真实的行 id 对得上。两者都在宿主侧可查，所以
 * 装载时就把它们记下来 —— 页面不出东西时，日志里能直接看出是缺哪一半。
 *
 * @param ctx - 宿主插件上下文。
 * @returns 一行人能读的诊断文本。
 */
function describeComposition(ctx) {
  const parts = [];
  // 只走 ctx.get：新版 cordis 里没有 inject 就读 ctx.root 会抛
  // 「cannot get property "root" without inject」，诊断行不该因此变成报错。
  const serviceOf = (key) => {
    try {
      return typeof ctx.get === "function" ? ctx.get(key) : undefined;
    } catch {
      return undefined;
    }
  };
  try {
    const loader = serviceOf("loader");
    const rows = [];
    for (const entry of loader?.entries?.() ?? []) {
      if (entry?.options?.name !== name) continue;
      rows.push(String(entry.options.id ?? "(无 id)"));
    }
    parts.push("行 id = " + (rows.length === 0 ? "未找到（loader 里没有本包的行）" : JSON.stringify(rows)));
  } catch (error) {
    parts.push("行 id 查询失败：" + messageOf(error));
  }
  try {
    const clientModules = serviceOf("clientModules");
    if (clientModules === undefined) {
      parts.push("clientModules 服务不可见");
    } else {
      const table = clientModules.table;
      const known = typeof table?.has === "function" ? table.has(name) : undefined;
      const path = typeof clientModules.clientPath === "function" ? clientModules.clientPath(name) : undefined;
      parts.push("客户端模块表里有本包 = " + String(known) + (path === undefined ? "" : "，产物 = " + String(path)));
    }
  } catch (error) {
    parts.push("客户端模块表查询失败：" + messageOf(error));
  }
  return parts.join("；");
}

