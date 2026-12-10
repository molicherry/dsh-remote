/**
 * dsh-remote 浏览器半区自检 —— 不用浏览器：
 *
 *   node test/client.mjs
 *
 * 做法：桩掉 window.__ModuleLoader__ 接住注册，再给一个假 require（react 用最小替身），
 * 最后用假 ctx 跑 apply()，检查它到底往哪些 slot 注册了什么键 —— 设置页里
 * 「配置」出不出现，就看这一步对不对。
 */
let captured;
globalThis.window = {
  __ModuleLoader__: {
    load(registration) {
      captured = registration;
    },
  },
};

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

const React = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState: (initial) => [initial, () => {}],
  useEffect: () => {},
  useCallback: (fn) => fn,
  Component: class {},
};

await import("../lib/client.js");
ok("模块已向 __ModuleLoader__ 注册", captured !== undefined && typeof captured.factory === "function", typeof captured);
ok("注册 id 等于包名（客户端模块系统按说明符匹配）", captured?.id === "dsh-remote", String(captured?.id));

const mod = captured.factory((specifier) => {
  if (specifier === "react") return React;
  throw new Error("未预期的模块请求：" + specifier);
});

ok("导出 apply / inject", typeof mod.apply === "function" && Array.isArray(mod.inject), JSON.stringify(mod.inject));
ok("依赖 slots + locale", mod.inject.includes("slots") && mod.inject.includes("locale"), JSON.stringify(mod.inject));

const registrations = [];
const dictionaries = [];
const ctx = {
  effect: (fn) => {
    fn();
  },
  locale: {
    register: (namespace, dicts) => {
      dictionaries.push({ namespace, dicts });
    },
  },
  slots: {
    inject: (name, callback) => {
      callback();
      return () => {};
    },
    register: (options, component) => {
      registrations.push({ options, component });
      return () => {};
    },
  },
};

mod.apply(ctx);

const byName = new Map(registrations.map((entry) => [entry.options.name, entry.options]));
ok("注册了五处入口（两个配置入口 + 产物下载 + 侧栏两个预览状态）", registrations.length === 5, JSON.stringify(registrations.map((r) => r.options.name)));
ok("组合包页面入口：plugins.bundle.config，键 = 包名", byName.get("plugins.bundle.config")?.key === "dsh-remote", String(byName.get("plugins.bundle.config")?.key));
// 行 id 必须与 cordis.patch.yml 里那一行的 id 一致（1.4.0 起从 remote-access 改成
// remote-access-gateway：官方 dsh-base 有同 id 的 remoteAccess 策略行，不能撞车）。
ok("行详情页入口：plugins.row.config，键 = 包名#行 id", byName.get("plugins.row.config")?.key === "dsh-remote#remote-access-gateway", String(byName.get("plugins.row.config")?.key));
ok("五处入口都带字典命名空间", registrations.every((entry) => typeof entry.options.locale === "string" && entry.options.locale !== ""), JSON.stringify(registrations.map((r) => r.options.locale)));
ok("两个配置入口指向同一个组件", registrations[0].component === registrations[1].component && typeof registrations[0].component === "function");

const deliverables = registrations.find((entry) => entry.options.name === "deliverables.file.actions");
ok("产物动作入口：deliverables.file.actions，id = remote-download", deliverables?.options.id === "remote-download", JSON.stringify(deliverables?.options));
ok("产物下载组件就是导出的 DownloadAction", deliverables?.component === mod.DownloadAction);

const docActions = registrations.filter((entry) => entry.options.name === "sidebar.right.tab.document.actions");
const docEmpty = registrations.filter((entry) => entry.options.name === "sidebar.right.tab.document.unpreviewable");
ok(
  "右侧边栏两个动作入口都注册了下载（id = remote-download）",
  docActions.length === 1 && docEmpty.length === 1 && docActions[0].options.id === "remote-download" && docEmpty[0].options.id === "remote-download",
  JSON.stringify([...docActions, ...docEmpty].map((entry) => entry.options)),
);
ok("右侧边栏下载组件就是导出的 DocumentDownloadAction", docActions[0]?.component === mod.DocumentDownloadAction);
ok(
  "绝对路径 → 下载地址",
  mod.pathDownloadUrlOf("sess-1", "C:\\work\\报告.md") ===
    "/dsh-remote/download?" + new URLSearchParams({ sessionId: "sess-1", path: "C:\\work\\报告.md" }).toString(),
  String(mod.pathDownloadUrlOf("sess-1", "C:\\work\\报告.md")),
);
ok("参数不全时不生成侧栏下载地址", mod.pathDownloadUrlOf("", "C:\\a.md") === undefined && mod.pathDownloadUrlOf("s", "") === undefined);
ok("路径末段取名（/ 与 \\ 都认）", mod.baseNameOf("C:\\work\\报告.md") === "报告.md" && mod.baseNameOf("/a/b.txt") === "b.txt", String(mod.baseNameOf("C:\\work\\报告.md")));
ok(
  "产物坐标 → 下载地址",
  mod.downloadUrlOf("api/present.open?sessionId=sess-1&seq=42&index=1") ===
    "/dsh-remote/download?sessionId=sess-1&seq=42&index=1",
  String(mod.downloadUrlOf("api/present.open?sessionId=sess-1&seq=42&index=1")),
);
ok("拿不到坐标时不生成下载地址", mod.downloadUrlOf("api/present.open?foo=1") === undefined, String(mod.downloadUrlOf("api/present.open?foo=1")));
ok(
  "从 filename* 解析下载文件名",
  mod.filenameFromDisposition("attachment; filename=\"____.md\"; filename*=UTF-8''%E6%8A%A5%E5%91%8A.md") === "报告.md",
  String(mod.filenameFromDisposition("attachment; filename=\"____.md\"; filename*=UTF-8''%E6%8A%A5%E5%91%8A.md")),
);
ok("从 filename 解析下载文件名", mod.filenameFromDisposition('attachment; filename="androidLocal-107.apk"') === "androidLocal-107.apk", String(mod.filenameFromDisposition('attachment; filename="androidLocal-107.apk"')));
ok("没有 Content-Disposition 时返回 undefined", mod.filenameFromDisposition(undefined) === undefined && mod.filenameFromDisposition("") === undefined);
ok(
  "非远端不渲染下载按钮",
  mod.DownloadAction({ actionUrl: "api/present.open?sessionId=s&seq=1&index=0", t: (key) => key }) === null,
);

ok("中英文字典都注册了", dictionaries.length === 1 && dictionaries[0].dicts.zh !== undefined && dictionaries[0].dicts.en !== undefined, JSON.stringify(dictionaries.map((d) => d.namespace)));

// 摘要视图必须是短字符串（插件页拿它当一行说明）
const component = registrations[0].component;
const summaryZh = component({ t: (key) => (key === "loading" ? "读取中…" : key), view: "summary" });
ok("summary 视图返回字符串而不是元素", typeof summaryZh === "string", typeof summaryZh);

// 页面组件内部先异步取状态：替身里的 React 只有 useState 的首值（null），
// 所以这里只能验到"首帧是 loading 元素"。
const pageTree = component({ t: (key) => key, view: "page" });
ok("页面首帧返回元素", typeof pageTree === "object" && pageTree !== null, typeof pageTree);

console.log("\n" + String(passed) + " 项通过，" + String(failures.length) + " 项失败");
for (const failure of failures) console.log("  ✗ " + failure);
process.exit(failures.length > 0 ? 1 : 0);
