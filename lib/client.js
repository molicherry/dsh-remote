/**
 * DSH 远程访问 · Remote Access —— 浏览器半区。
 *
 * 注册进「设置 → 插件」里本组合包那一行的『配置』页（插件页的
 * plugins.row.config slot，键是 <包名>#<行 id>）：开关、绑定地址、端口、
 * 访问密码、免密密钥、会话时长与失败锁定都在这一页，另加在线会话列表
 * 与强制下线。
 *
 * 页面只跟宿主半区自己的三个端点说话（同源 fetch，不碰引擎内部 API）：
 *   GET  /dsh-remote/status
 *   POST /dsh-remote/config
 *   POST /dsh-remote/sessions
 * 远端（经网关进来的）浏览器拿到的是只读状态，写操作会被宿主拒绝 ——
 * 这里据此把表单收起来，只留提示。
 *
 * 表单是暂存的：改了不写，点「保存」才写。
 */
window.__ModuleLoader__.load({
  id: "dsh-remote",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    const React = require("react");
    const h = React.createElement;

    /** 本插件拥有的字典命名空间。 */
    const NS = "dshRemote";
    /** 行详情页的配置 slot（键 = <组合包名>#<行 id>）。 */
    const SLOT = "plugins.row.config";
    /** 组合包页面自己的配置 slot（键 = 组合包名），显示在描述与行列表之间。 */
    const BUNDLE_SLOT = "plugins.bundle.config";
    /** 组合包名：既是 package name，也是 bundle 页配置的键。 */
    const BUNDLE = "dsh-remote";
    /** 产物卡片的动作 slot（会话完成时列出的文件，每个文件一条动作区）。 */
    const DELIVERABLES_SLOT = "deliverables.file.actions";
    /** 右侧边栏文件预览的标题栏动作（只在拿到 Host 绝对路径后出现）。 */
    const DOC_ACTIONS_SLOT = "sidebar.right.tab.document.actions";
    /** 右侧边栏「不可预览」状态下的动作（同一份文件输入）。 */
    const DOC_EMPTY_SLOT = "sidebar.right.tab.document.unpreviewable";
    /** 行 id：与 cordis.patch.yml 里那一行的 id 一致（避开 0.2 内置的 remote-access 行）。 */
    const ROW_ID = "remote-access-gateway";
    /** 行配置页的键。 */
    const KEY = BUNDLE + "#" + ROW_ID;
    /** 管理端点前缀（宿主半区注册）。 */
    const API = "/dsh-remote";

    const zh = {
      title: "远程访问",
      summaryOff: "已关闭：只有本机能打开 DSH。",
      summaryOn: "已开启：同一网络里的设备打开下面的地址，输密码就能用。",
      summaryReadonly: "已开启（本机可改配置）。",
      enable: "开启",
      disable: "关闭",
      running: "运行中",
      stopped: "已停止",
      url: "访问地址",
      copy: "复制",
      copied: "已复制",
      open: "打开",
      save: "保存",
      saving: "保存中…",
      saved: "已保存",
      reload: "刷新",
      settings: "设置",
      bindHost: "绑定地址",
      bindAll: "所有网卡（局域网可达）",
      bindLoopback: "仅本机（配隧道用）",
      port: "端口",
      portHint: "0 表示自动分配；改完保存即生效。",
      password: "访问密码",
      passwordSet: "已设置（留空表示不改）",
      passwordUnset: "还没设置 —— 必须先设置才能开启",
      passwordHint: "至少 4 位；服务端只存哈希，不存明文。",
      accessKey: "免密密钥",
      accessKeyHint: "开启后，带 ?k=密钥 的链接可以直接进入，适合手机书签。",
      generateKey: "生成",
      clearKey: "清除",

      sessionTtl: "登录有效期（小时）",
      maxFailures: "允许失败次数",
      lockout: "锁定时长（分钟）",
      sessions: "在线会话",
      noSessions: "当前没有远端在登录状态。",
      revoke: "下线",
      revokeAll: "全部下线",
      device: "设备",
      ip: "来源 IP",
      lastSeen: "最近活动",
      expires: "到期",
      requests: "请求数",
      readonly: "这部分只能在宿主机本地的 DSH 里修改，远端会话是只读的。",
      upstream: "上游 DSH web",
      configPath: "配置文件",
      stats: "网关计数",
      requestsLabel: "请求",
      proxiedLabel: "转发",
      deniedLabel: "拦截",
      loginsLabel: "登录",
      failuresLabel: "失败",
      needPassword: "请先设置访问密码，再开启远程访问。",
      download: "下载",
      downloadHint: "下载该文件到本机（远端访问）",
      loading: "读取中…",
      error: "出错了",
      tunnelTitle: "想在公网用？",
      tunnelBody: "网关本身不带 TLS，公网直接暴露等于明文传密码。推荐用 Tailscale 组网，或用 Cloudflare Tunnel / frp 把 http://127.0.0.1:端口 转出去 —— 隧道那头有 HTTPS，这头只认密码。",
    };

    const en = {
      title: "Remote access",
      summaryOff: "Off: DSH is reachable from this machine only.",
      summaryOn: "On: any device on the network can use the address below after signing in.",
      summaryReadonly: "On (configuration is editable on the host).",
      enable: "Turn on",
      disable: "Turn off",
      running: "Listening",
      stopped: "Stopped",
      url: "Address",
      copy: "Copy",
      copied: "Copied",
      open: "Open",
      save: "Save",
      saving: "Saving…",
      saved: "Saved",
      reload: "Refresh",
      settings: "Settings",
      bindHost: "Bind address",
      bindAll: "All interfaces (LAN reachable)",
      bindLoopback: "Loopback only (for tunnels)",
      port: "Port",
      portHint: "0 lets the OS pick; saving applies immediately.",
      password: "Access password",
      passwordSet: "Set (leave empty to keep)",
      passwordUnset: "Not set yet — required before turning on",
      passwordHint: "At least 4 characters; only a hash is stored server-side.",
      accessKey: "Keyless link key",
      accessKeyHint: "With a key, a link carrying ?k=key signs in directly — handy on a phone.",
      generateKey: "Generate",
      clearKey: "Clear",

      sessionTtl: "Session lifetime (hours)",
      maxFailures: "Failures allowed",
      lockout: "Lockout (minutes)",
      sessions: "Active sessions",
      noSessions: "No remote session is signed in right now.",
      revoke: "Sign out",
      revokeAll: "Sign out all",
      device: "Device",
      ip: "From",
      lastSeen: "Last seen",
      expires: "Expires",
      requests: "Requests",
      readonly: "This is read-only here; edit it on the host machine.",
      upstream: "Upstream DSH web",
      configPath: "Config file",
      stats: "Gateway counters",
      requestsLabel: "requests",
      proxiedLabel: "proxied",
      deniedLabel: "denied",
      loginsLabel: "logins",
      failuresLabel: "failures",
      needPassword: "Set an access password first, then turn remote access on.",
      download: "Download",
      downloadHint: "Download this file to this device (remote access)",
      loading: "Loading…",
      error: "Failed",
      tunnelTitle: "Need it over the internet?",
      tunnelBody: "The gateway speaks plain HTTP, so exposing it directly would send the password in the clear. Use Tailscale, or put Cloudflare Tunnel / frp in front of http://127.0.0.1:PORT — TLS terminates there, and the password gate stays here.",
    };

    const CSS = [
      ".dra-root{display:flex;flex-direction:column;gap:16px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px}",
      ".dra-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}",
      ".dra-title{font-size:14px;font-weight:600}",
      ".dra-dim{color:var(--dsw-alias-label-tertiary)}",
      ".dra-card{border:1px solid var(--dsw-alias-border-l2);border-radius:12px;padding:14px;display:flex;flex-direction:column;gap:12px;background:var(--dsw-alias-bg-layer-1)}",
      ".dra-dot{width:8px;height:8px;border-radius:50%;flex:none}",
      ".dra-on{background:var(--dsw-alias-state-success-primary)}",
      ".dra-off{background:var(--dsw-alias-state-idle-primary,var(--dsw-alias-label-tertiary))}",
      ".dra-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px}",
      ".dra-field{display:flex;flex-direction:column;gap:4px;min-width:0}",
      ".dra-label{color:var(--dsw-alias-label-secondary);font-size:12px}",
      ".dra-hint{color:var(--dsw-alias-label-tertiary);font-size:12px}",
      ".dra-input,.dra-select{height:32px;padding:0 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:transparent;color:inherit;font:inherit;outline:none;width:100%;box-sizing:border-box}",
      ".dra-input:focus,.dra-select:focus{border-color:var(--dsw-alias-brand-primary)}",
      ".dra-select option{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}",
      ".dra-btn{height:28px;padding:0 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:transparent;color:inherit;font:inherit;cursor:pointer;white-space:nowrap}",
      ".dra-btn:hover{background:var(--dsw-alias-interactive-bg-hover)}",
      ".dra-btn:disabled{opacity:.5;cursor:default}",
      ".dra-primary{background:var(--dsw-alias-button-primary-fill);border-color:transparent;color:var(--dsw-alias-label-primary-foreground)}",
      ".dra-primary:hover{background:var(--dsw-alias-button-primary-hover)}",
      ".dra-danger{color:var(--dsw-alias-state-error-primary)}",
      ".dra-url{display:flex;align-items:center;gap:8px;flex-wrap:wrap}",
      ".dra-code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;background:var(--dsw-alias-markdown-code-block);border-radius:6px;padding:3px 6px;word-break:break-all}",
      ".dra-tag{font-size:11px;padding:1px 6px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary)}",
      ".dra-msg{padding:8px 10px;border-radius:8px;font-size:12px}",
      ".dra-err{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-error-primary)}",
      ".dra-ok{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-success-primary)}",
      ".dra-table{width:100%;border-collapse:collapse;font-size:12px}",
      ".dra-table th{text-align:left;font-weight:500;color:var(--dsw-alias-label-tertiary);padding:4px 8px 4px 0;white-space:nowrap}",
      ".dra-table td{padding:4px 8px 4px 0;border-top:1px solid var(--dsw-alias-border-l1,var(--dsw-alias-border-l2));vertical-align:middle}",
      ".dra-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}",
      ".dra-dl{display:inline-flex;align-items:center;justify-content:center;gap:4px;box-sizing:border-box;flex:none;align-self:center;height:24px;padding:3px 5px;margin-left:4px;border:0.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-sm);background:none;color:var(--dsw-alias-label-primary);font-family:var(--dsw-font-family);font-size:11px;line-height:16px;white-space:nowrap;cursor:pointer}",
      ".dra-dl svg{flex:none}",
      "@media (hover:hover){.dra-dl:hover{background:var(--dsw-alias-interactive-bg-hover)}}",
      ".dra-dl:focus-visible{background:var(--dsw-alias-interactive-bg-hover)}",
      ".dra-dl:disabled{cursor:default}",
    ].join("\n");

    const STYLE_TAG = "dsh-remote/settings.css";

    /** 注入本页样式（重复装载时只注一次）。 */
    const injectStyles = () => {
      try {
        if (typeof document === "undefined") return;
        if (document.querySelector("style[data-plugin-css=\"" + STYLE_TAG + "\"]") !== null) return;
        const tag = document.createElement("style");
        tag.dataset.plugin = "dsh-remote";
        tag.dataset.pluginCss = STYLE_TAG;
        tag.textContent = CSS;
        document.head.appendChild(tag);
      } catch {
        // 样式是装饰：失败也不能挡住页面。
      }
    };

    /** 同源调用宿主半区。 */
    async function call(path, options) {
      const init = { credentials: "same-origin", headers: { "content-type": "application/json" }, ...(options ?? {}) };
      const res = await fetch(API + path, init);
      let body;
      try {
        body = await res.json();
      } catch {
        body = undefined;
      }
      if (body === undefined) throw new Error("HTTP " + String(res.status));
      return body;
    }

    /** 时间戳 → 本地短时间。 */
    function clock(value) {
      if (typeof value !== "number" || !Number.isFinite(value)) return "-";
      const date = new Date(value);
      const pad = (n) => String(n).padStart(2, "0");
      return pad(date.getHours()) + ":" + pad(date.getMinutes()) + ":" + pad(date.getSeconds());
    }

    /** 从 UA 里挑一个像样的设备名。 */
    function deviceName(ua) {
      const text = String(ua ?? "");
      if (text === "") return "未知设备";
      const pairs = [
        ["iPhone", "iPhone"], ["iPad", "iPad"], ["Android", "Android"],
        ["Windows", "Windows"], ["Macintosh", "macOS"], ["Linux", "Linux"],
        ["Edg/", "Edge"], ["Chrome/", "Chrome"], ["Firefox/", "Firefox"], ["Safari/", "Safari"],
      ];
      const found = pairs.filter(([needle]) => text.includes(needle)).map(([, label]) => label);
      return found.length === 0 ? "未知设备" : found.slice(0, 2).join(" · ");
    }

    /** 复制到剪贴板（含老浏览器回退）。 */
    async function copyText(text) {
      try {
        if (navigator.clipboard !== undefined) {
          await navigator.clipboard.writeText(text);
          return true;
        }
      } catch {
        // 掉到下面的回退路径
      }
      try {
        const area = document.createElement("textarea");
        area.value = text;
        area.style.position = "fixed";
        area.style.opacity = "0";
        document.body.appendChild(area);
        area.select();
        const ok = document.execCommand("copy");
        document.body.removeChild(area);
        return ok;
      } catch {
        return false;
      }
    }

    /** 一个带标签的输入框。 */
    function Field(props) {
      return h(
        "div",
        { className: "dra-field" },
        h("span", { className: "dra-label" }, props.label),
        props.children,
        props.hint === undefined ? null : h("span", { className: "dra-hint" }, props.hint),
      );
    }

    /**
     * 本插件的配置页。
     * @param props - 插件页给的 { t, view }。
     * @returns 摘要行，或完整页面。
     */
    function RemoteAccessPage(props) {
      const t = props.t;
      const [status, setStatus] = React.useState(null);
      const [draft, setDraft] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState("");
      const [notice, setNotice] = React.useState("");
      const [copied, setCopied] = React.useState("");

      /** 把服务端状态里的设置字段抄进草稿。 */
      const toDraft = (value) => ({
        bindHost: value?.bindHost ?? "0.0.0.0",
        port: String(value?.port ?? 19388),
        password: "",
        accessKey: value?.accessKeySet === true && value.accessKey !== "已设置" ? value.accessKey : "",
        sessionTtlHours: String(value?.sessionTtlHours ?? 12),
        maxFailures: String(value?.maxFailures ?? 5),
        lockoutMinutes: String(value?.lockoutMinutes ?? 5),
      });

      const applyStatus = (value) => {
        setStatus(value);
        setDraft(toDraft(value));
      };

      const reload = React.useCallback(async () => {
        try {
          const value = await call("/status", { method: "GET" });
          applyStatus(value);
          setError(value?.ok === true ? "" : String(value?.message ?? ""));
        } catch (failure) {
          setError(String(failure?.message ?? failure));
        }
      }, []);

      React.useEffect(() => {
        let alive = true;
        (async () => {
          try {
            const value = await call("/status", { method: "GET" });
            if (alive) applyStatus(value);
          } catch (failure) {
            if (alive) setError(String(failure?.message ?? failure));
          }
        })();
        return () => {
          alive = false;
        };
      }, []);

      /** 只有宿主本机拿到的是可写状态；远端（网关进来）是只读的。 */
      const editable = status !== null && status.ok === true && status.readonly !== true;

      const patch = async (body, okMessage) => {
        setBusy(true);
        setError("");
        setNotice("");
        try {
          const value = await call("/config", { method: "POST", body: JSON.stringify(body) });
          if (value?.ok !== true) throw new Error(String(value?.message ?? "被拒绝"));
          applyStatus(value);
          setNotice(okMessage);
          setCopied("");
        } catch (failure) {
          setError(String(failure?.message ?? failure));
        } finally {
          setBusy(false);
        }
      };

      const onSave = async () => {
        const body = {
          bindHost: draft.bindHost,
          port: Number(draft.port),
          sessionTtlHours: Number(draft.sessionTtlHours),
          maxFailures: Number(draft.maxFailures),
          lockoutMinutes: Number(draft.lockoutMinutes),
          accessKey: draft.accessKey,
        };
        if (typeof draft.password === "string" && draft.password !== "") body.password = draft.password;
        await patch(body, t("saved"));
      };

      const onToggle = async () => {
        if (status.running === true) {
          await patch({ enabled: false }, t("saved"));
          return;
        }
        const body = { enabled: true };
        if (draft.password !== "") body.password = draft.password;
        if (status.passwordSet !== true && draft.password === "") {
          setError(t("needPassword"));
          return;
        }
        await patch(body, t("saved"));
      };

      const revoke = async (id) => {
        setBusy(true);
        try {
          const value = await call("/sessions", { method: "POST", body: JSON.stringify(id === undefined ? { all: true } : { id }) });
          if (value?.ok !== true) throw new Error(String(value?.message ?? "被拒绝"));
          if (value.status !== undefined) applyStatus(value.status);
        } catch (failure) {
          setError(String(failure?.message ?? failure));
        } finally {
          setBusy(false);
        }
      };

      if (props.view === "summary") {
        if (status === null) return t("loading");
        if (status.ok !== true) return String(status.message ?? t("summaryReadonly"));
        if (status.running === true) {
          const first = status.urls?.[0]?.url;
          return t("summaryOn") + (first === undefined ? "" : "  " + first);
        }
        return t("summaryOff");
      }

      if (status === null) {
        return h("div", { className: "dra-root" }, h("span", { className: "dra-dim" }, error === "" ? t("loading") : t("error") + "：" + error));
      }

      const head = h(
        "div",
        { className: "dra-row" },
        h("span", { className: "dra-title" }, t("title")),
        h("span", { className: "dra-dot " + (status.running === true ? "dra-on" : "dra-off") }),
        h("span", { className: "dra-dim" }, status.running === true ? t("running") : t("stopped")),
        h("span", { style: { flex: 1 } }),
        h("button", { className: "dra-btn", onClick: reload, disabled: busy, type: "button" }, t("reload")),
        editable
          ? h(
              "button",
              { className: "dra-btn " + (status.running === true ? "" : "dra-primary"), onClick: onToggle, disabled: busy, type: "button" },
              status.running === true ? t("disable") : t("enable"),
            )
          : null,
      );

      const notices = [
        error === "" ? null : h("div", { className: "dra-msg dra-err" }, error),
        notice === "" ? null : h("div", { className: "dra-msg dra-ok" }, notice),
        editable ? null : h("div", { className: "dra-msg dra-err" }, t("readonly")),
      ];

      const addresses =
        status.urls === undefined || status.urls.length === 0
          ? null
          : h(
              "div",
              { className: "dra-card" },
              h("span", { className: "dra-title" }, t("url")),
              ...status.urls.map((entry, index) =>
                h(
                  "div",
                  { className: "dra-url", key: "url-" + String(index) },
                  h("span", { className: "dra-tag" }, entry.label),
                  h("span", { className: "dra-code" }, entry.url),
                  h(
                    "button",
                    {
                      className: "dra-btn",
                      type: "button",
                      onClick: async () => {
                        const ok = await copyText(entry.url);
                        setCopied(ok ? entry.url : "");
                        if (ok) setNotice(t("copied"));
                      },
                    },
                    copied === entry.url ? t("copied") : t("copy"),
                  ),
                  h("a", { className: "dra-btn", href: entry.url, target: "_blank", rel: "noreferrer" }, t("open")),
                ),
              ),
            );

      const fields = h(
        "div",
        { className: "dra-card" },
        h("span", { className: "dra-title" }, t("settings")),
        h(
          "div",
          { className: "dra-grid" },
          h(
            Field,
            { label: t("bindHost") },
            h(
              "select",
              {
                className: "dra-select",
                value: draft.bindHost,
                disabled: busy || !editable,
                onChange: (event) => setDraft({ ...draft, bindHost: event.target.value }),
              },
              h("option", { value: "0.0.0.0" }, t("bindAll")),
              h("option", { value: "127.0.0.1" }, t("bindLoopback")),
              ...(status.bindHost !== "0.0.0.0" && status.bindHost !== "127.0.0.1" && status.bindHost !== "localhost"
                ? [h("option", { value: status.bindHost, key: "current" }, status.bindHost)]
                : []),
            ),
          ),
          h(
            Field,
            { label: t("port"), hint: t("portHint") },
            h("input", {
              className: "dra-input dra-mono",
              value: draft.port,
              inputMode: "numeric",
              disabled: busy || !editable,
              onChange: (event) => setDraft({ ...draft, port: event.target.value.replace(/[^0-9]/g, "") }),
            }),
          ),
          h(
            Field,
            { label: t("password"), hint: t("passwordHint") },
            h("input", {
              className: "dra-input",
              type: "password",
              autoComplete: "new-password",
              placeholder: status.passwordSet === true ? t("passwordSet") : t("passwordUnset"),
              value: draft.password,
              disabled: busy || !editable,
              onChange: (event) => setDraft({ ...draft, password: event.target.value }),
            }),
          ),
          h(
            Field,
            { label: t("accessKey"), hint: t("accessKeyHint") },
            h(
              "div",
              { className: "dra-row" },
              h("input", {
                className: "dra-input dra-mono",
                value: draft.accessKey,
                disabled: busy || !editable,
                onChange: (event) => setDraft({ ...draft, accessKey: event.target.value }),
              }),
              h(
                "button",
                {
                  className: "dra-btn",
                  type: "button",
                  disabled: busy || !editable,
                  onClick: async () => {
                    await patch({ generateAccessKey: true }, t("saved"));
                  },
                },
                t("generateKey"),
              ),
              h(
                "button",
                {
                  className: "dra-btn",
                  type: "button",
                  disabled: busy || !editable,
                  onClick: async () => {
                    await patch({ accessKey: "" }, t("saved"));
                  },
                },
                t("clearKey"),
              ),
            ),
          ),
          h(
            Field,
            { label: t("sessionTtl") },
            h("input", {
              className: "dra-input dra-mono",
              value: draft.sessionTtlHours,
              inputMode: "numeric",
              disabled: busy || !editable,
              onChange: (event) => setDraft({ ...draft, sessionTtlHours: event.target.value.replace(/[^0-9]/g, "") }),
            }),
          ),
          h(
            Field,
            { label: t("maxFailures") },
            h("input", {
              className: "dra-input dra-mono",
              value: draft.maxFailures,
              inputMode: "numeric",
              disabled: busy || !editable,
              onChange: (event) => setDraft({ ...draft, maxFailures: event.target.value.replace(/[^0-9]/g, "") }),
            }),
          ),
          h(
            Field,
            { label: t("lockout") },
            h("input", {
              className: "dra-input dra-mono",
              value: draft.lockoutMinutes,
              inputMode: "numeric",
              disabled: busy || !editable,
              onChange: (event) => setDraft({ ...draft, lockoutMinutes: event.target.value.replace(/[^0-9]/g, "") }),
            }),
          ),

        ),
        h(
          "div",
          { className: "dra-row" },
          editable
            ? h("button", { className: "dra-btn dra-primary", type: "button", onClick: onSave, disabled: busy }, busy ? t("saving") : t("save"))
            : null,
          h("span", { style: { flex: 1 } }),
          h("span", { className: "dra-hint" }, t("upstream") + " " + String(status.upstream ?? "-")),
        ),
      );

      // 在线会话列表。
      const sessions =
        status.sessions === undefined
          ? null
          : h(
              "div",
              { className: "dra-card" },
              h(
                "div",
                { className: "dra-row" },
                h("span", { className: "dra-title" }, t("sessions") + " (" + String(status.sessions.length) + ")"),
                h("span", { style: { flex: 1 } }),
                editable && status.sessions.length > 0
                  ? h("button", { className: "dra-btn dra-danger", type: "button", disabled: busy, onClick: () => revoke(undefined) }, t("revokeAll"))
                  : null,
              ),
              status.sessions.length === 0
                ? h("span", { className: "dra-hint" }, t("noSessions"))
                : h(
                    "table",
                    { className: "dra-table" },
                    h(
                      "thead",
                      null,
                      h(
                        "tr",
                        null,
                        h("th", null, t("device")),
                        h("th", null, t("ip")),
                        h("th", null, t("lastSeen")),
                        h("th", null, t("expires")),
                        h("th", null, t("requests")),
                        h("th", null, ""),
                      ),
                    ),
                    h(
                      "tbody",
                      null,
                      ...status.sessions.map((session) =>
                        h(
                          "tr",
                          { key: session.id },
                          h("td", null, deviceName(session.userAgent)),
                          h("td", { className: "dra-mono" }, session.ip),
                          h("td", { className: "dra-mono" }, clock(session.lastSeenAt)),
                          h("td", { className: "dra-mono" }, clock(session.expiresAt)),
                          h("td", { className: "dra-mono" }, String(session.requests)),
                          h(
                            "td",
                            null,
                            editable ? h("button", { className: "dra-btn dra-danger", type: "button", disabled: busy, onClick: () => revoke(session.id) }, t("revoke")) : null,
                          ),
                        ),
                      ),
                    ),
                  ),
            );

      const footer = h(
        "div",
        { className: "dra-card" },
        h("span", { className: "dra-title" }, t("tunnelTitle")),
        h("span", { className: "dra-hint" }, t("tunnelBody")),
        h(
          "span",
          { className: "dra-hint" },
          t("configPath") + "：" + String(status.configPath ?? "-") + "　·　" +
            t("requestsLabel") + " " + String(status.stats?.requests ?? 0) + "　" +
            t("proxiedLabel") + " " + String(status.stats?.proxied ?? 0) + "　" +
            t("deniedLabel") + " " + String(status.stats?.denied ?? 0) + "　" +
            t("loginsLabel") + " " + String(status.stats?.logins ?? 0) + "　" +
            t("failuresLabel") + " " + String(status.stats?.failures ?? 0),
        ),
        status.lastError === undefined || status.lastError === "" ? null : h("span", { className: "dra-hint" }, status.lastError),
      );

      return h("div", { className: "dra-root" }, head, ...notices, addresses, fields, sessions, footer);
    }

    /**
     * 这个页面是不是从网关（远端）打开的。
     *
     * 远端页面与宿主同源（网关地址），所以问一次我们自己的 status：宿主按
     * 请求有没有网关标记头回答 remote。同一页面只问一次。
     * @returns 解析为 true/false 的缓存 Promise。
     */
    let remoteProbe;
    function probeRemoteSession() {
      if (remoteProbe === undefined) {
        remoteProbe = fetch(API + "/status", { credentials: "same-origin", headers: { accept: "application/json" } })
          .then((response) => (response.ok ? response.json() : undefined))
          .then((value) => value?.remote === true)
          .catch(() => false);
      }
      return remoteProbe;
    }

    /**
     * 把产物卡片的授权坐标路由（api/present.open?sessionId&seq&index）翻译成
     * 我们的下载地址：坐标相同，只是换一条宿主路由。
     * @param actionUrl - 引擎传给动作条目的 document-relative 地址。
     * @returns 下载 URL，或拿不到坐标时的 undefined。
     */
    function downloadUrlOf(actionUrl) {
      if (typeof actionUrl !== "string" || actionUrl === "") return undefined;
      let url;
      try {
        // 测试环境可能没有 document；只用于解析相对坐标，兜底 base 不影响结果。
        const base =
          typeof document !== "undefined" && typeof document.baseURI === "string" && document.baseURI !== ""
            ? document.baseURI
            : "http://localhost/";
        url = new URL(actionUrl, base);
      } catch {
        return undefined;
      }
      const sessionId = url.searchParams.get("sessionId");
      const seq = url.searchParams.get("seq");
      const index = url.searchParams.get("index");
      if (sessionId === null || sessionId === "" || seq === null || index === null) return undefined;
      return API + "/download?" + new URLSearchParams({ sessionId, seq, index }).toString();
    }

    /**
     * 从 Content-Disposition 里取文件名（RFC 6266：`filename*` 优先，其次 `filename`）。
     * @param value - 响应头原文。
     * @returns 解码后的文件名，或 undefined。
     */
    function filenameFromDisposition(value) {
      if (typeof value !== "string" || value === "") return undefined;
      const extended = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(value);
      if (extended !== null) {
        try {
          return decodeURIComponent(extended[1].trim());
        } catch {
          // 编码坏了就落到下面的 filename
        }
      }
      const plain = /filename\s*=\s*"([^"]*)"/i.exec(value) ?? /filename\s*=\s*([^;]+)/i.exec(value);
      return plain === null ? undefined : plain[1].trim();
    }

    /** 文件名查询缓存：同一个下载地址只 HEAD 一次。 */
    const downloadNames = new Map();

    /**
     * 预取下载文件名：HEAD 一次宿主的下载路由，读 Content-Disposition。
     *
     * 为什么不能只靠响应头：部分 WebView/WebKit 在 `<a download>` 为空值时
     * 会忽略 Content-Disposition，退回 URL 末段（我们的路由末段是 `download`，
     * 于是存成 download.bin）。把真实文件名显式写进 download 属性可以覆盖这条回退。
     * @param url - 宿主下载路由。
     * @returns 文件名，或取不到时的 undefined。
     */
    function fetchDownloadName(url) {
      const cached = downloadNames.get(url);
      if (cached !== undefined) return cached;
      const pending = fetch(url, { method: "HEAD", credentials: "same-origin" })
        .then((response) => (response.ok === true ? filenameFromDisposition(response.headers.get("content-disposition")) : undefined))
        .catch(() => undefined);
      downloadNames.set(url, pending);
      return pending;
    }

    /**
     * 触发下载：拿到文件名就显式写进 download 属性；拿不到就不带属性，
     * 让 Content-Disposition 决定（比空的 download 属性更可靠）。
     * @param url - 宿主下载路由。
     * @param name - 预先解析好的文件名（可为空）。
     */
    function startDownload(url, name) {
      const anchor = document.createElement("a");
      anchor.href = url;
      if (typeof name === "string" && name !== "") anchor.download = name;
      anchor.rel = "noopener";
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
    }

    /**
     * 路径末段：下载文件名（绝对路径里既有 `/` 也有 `\`）。
     * @param value - 文件路径。
     * @returns 最后一段，或空串。
     */
    function baseNameOf(value) {
      const text = String(value ?? "");
      const at = Math.max(text.lastIndexOf("/"), text.lastIndexOf("\\"));
      return at === -1 ? text : text.slice(at + 1);
    }

    /**
     * 右侧边栏预览的下载地址：用 Host 给的绝对路径，走同一个下载路由。
     * @param sessionId - 会话 id（宿主用它解析工作区根）。
     * @param absolutePath - 预览面板拿到的 Host 绝对路径。
     * @returns 下载 URL，或参数不全时的 undefined。
     */
    function pathDownloadUrlOf(sessionId, absolutePath) {
      if (typeof sessionId !== "string" || sessionId === "") return undefined;
      if (typeof absolutePath !== "string" || absolutePath === "") return undefined;
      return API + "/download?" + new URLSearchParams({ sessionId, path: absolutePath }).toString();
    }

    /** 下载箭头图标（13px，和产物卡片的下载按钮同一枚）。 */
    function downloadGlyph() {
      return h(
        "svg",
        { width: 13, height: 13, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true" },
        h("path", { d: "M12 3v12" }),
        h("path", { d: "m7 10 5 5 5-5" }),
        h("path", { d: "M5 21h14" }),
      );
    }

    /**
     * 右侧边栏文件预览里的「下载」：只在远端访问时出现。
     *
     * 面板把文件的 Host 绝对路径作为 owner prop 传下来（`absolutePath`），
     * 会话 id 是 slot 的标准 props，两者拼成下载坐标即可。
     * @param props - { absolutePath, sessionId, t }。
     * @returns 下载按钮，或 null。
     */
    function DocumentDownloadAction(props) {
      const t = props.t;
      const [remote, setRemote] = React.useState(false);
      React.useEffect(() => {
        let alive = true;
        probeRemoteSession().then((value) => {
          if (alive) setRemote(value === true);
        });
        return () => {
          alive = false;
        };
      }, []);
      const url = pathDownloadUrlOf(props.sessionId, props.absolutePath);
      if (remote !== true || url === undefined) return null;
      return h(
        "button",
        {
          type: "button",
          className: "dra-dl",
          title: t("downloadHint"),
          "aria-label": t("downloadHint"),
          onClick: () => startDownload(url, baseNameOf(props.absolutePath)),
        },
        downloadGlyph(),
        h("span", null, t("download")),
      );
    }

    /**
     * 「下载」动作：只对远端访问出现。
     *
     * 远端浏览器没有「打开文件位置 / 在桌面应用里打开」这些能力，需要的正是
     * 把产物取回本机；本机访问时不出现，交给引擎自带的本机动作。
     * @param props - 引擎给 deliverables.file.actions 的 owner props（含 actionUrl）与字典。
     * @returns 下载按钮，或 null。
     */
    function DownloadAction(props) {
      const t = props.t;
      const [remote, setRemote] = React.useState(false);
      const [name, setName] = React.useState("");
      const url = downloadUrlOf(props.actionUrl);
      React.useEffect(() => {
        let alive = true;
        probeRemoteSession().then((value) => {
          if (alive) setRemote(value === true);
        });
        return () => {
          alive = false;
        };
      }, []);
      React.useEffect(() => {
        if (url === undefined) return undefined;
        let alive = true;
        fetchDownloadName(url).then((value) => {
          if (alive) setName(typeof value === "string" ? value : "");
        });
        return () => {
          alive = false;
        };
      }, [url]);
      if (remote !== true || url === undefined) return null;
      return h(
        "button",
        {
          type: "button",
          className: "dra-dl",
          title: t("downloadHint"),
          "aria-label": t("downloadHint"),
          onClick: () => startDownload(url, name),
        },
        downloadGlyph(),
        h("span", null, t("download")),
      );
    }

    /** 这个浏览器半区需要的服务。 */
    const inject = ["slots", "locale"];

    /**
     * 注册字典与本组合包那一行的配置页。
     * @param ctx - 浏览器插件上下文。
     */
    function apply(ctx) {
      try {
        injectStyles();
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), "dsh-remote: dictionaries");
        // 两处入口，指向同一个组件：组合包页面在描述与行之间直接渲染配置，
        // 行详情页则多出一个「配置」控件。页面同时挂哪个由用户点去哪儿决定。
        ctx.slots.inject(BUNDLE_SLOT, () =>
          ctx.slots.register(
            {
              name: BUNDLE_SLOT,
              key: BUNDLE,
              order: 5,
              locale: NS,
            },
            RemoteAccessPage,
          ),
        );
        ctx.slots.inject(SLOT, () =>
          ctx.slots.register(
            {
              name: SLOT,
              key: KEY,
              order: 5,
              locale: NS,
            },
            RemoteAccessPage,
          ),
        );
        // 会话完成时列出的产物：远端访问时多一个「下载」，坐标沿用引擎给的授权路由。
        ctx.slots.inject(DELIVERABLES_SLOT, () =>
          ctx.slots.register(
            {
              name: DELIVERABLES_SLOT,
              id: "remote-download",
              order: 20,
              locale: NS,
            },
            DownloadAction,
          ),
        );
        // 右侧边栏文件预览（可预览 / 不可预览两种状态）：同一颗「下载」，坐标是绝对路径。
        for (const slot of [DOC_ACTIONS_SLOT, DOC_EMPTY_SLOT]) {
          ctx.slots.inject(slot, () =>
            ctx.slots.register(
              {
                name: slot,
                id: "remote-download",
                order: 20,
                locale: NS,
              },
              DocumentDownloadAction,
            ),
          );
        }
      } catch (error) {
        try {
          console.error("dsh-remote: apply failed", error);
        } catch {
          // 控制台都没有就算了。
        }
      }
    }

    exports.NS = NS;
    exports.SLOT = SLOT;
    exports.BUNDLE_SLOT = BUNDLE_SLOT;
    exports.DELIVERABLES_SLOT = DELIVERABLES_SLOT;
    exports.BUNDLE = BUNDLE;
    exports.ROW_ID = ROW_ID;
    exports.KEY = KEY;
    exports.RemoteAccessPage = RemoteAccessPage;
    exports.DownloadAction = DownloadAction;
    exports.filenameFromDisposition = filenameFromDisposition;
    exports.fetchDownloadName = fetchDownloadName;
    exports.startDownload = startDownload;
    exports.baseNameOf = baseNameOf;
    exports.pathDownloadUrlOf = pathDownloadUrlOf;
    exports.DocumentDownloadAction = DocumentDownloadAction;
    exports.downloadUrlOf = downloadUrlOf;
    exports.probeRemoteSession = probeRemoteSession;
    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});
