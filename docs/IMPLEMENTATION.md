# dsh-remote 实现梳理（v2.1.0）

> 目的：把当前实现的结构、职责、数据流、不变量和问题点讲清楚。
> **v1.5.0 按 §10 拆分模块、修掉 §9.1 的全部问题；v2.0.0 移除移动端适配注入（§5）；v2.1.0 让下载覆盖右侧边栏文件预览（§12）**；
> §1–§8 描述的行为契约不变，读的时候把 `lib/index.js` 当作装配入口即可。
> 文中残留的行号指向 1.4.0 的单文件版本，拆分后请按函数名检索。

## 1. 它是什么

一个 DSH bundle（`package.json` 的 `dsh.bundle.patch` + `dsh.client.platform: web`），装进 profile 后做两件事：

- **宿主半区**（`lib/index.js`）：一个 cordis 插件。它读落盘配置、起一个**独立的明文 HTTP 网关**（默认 `0.0.0.0:19388`），并在 DSH 自己的 web 上挂 3 个管理端点给设置页用。
- **浏览器半区**（`lib/client.js`）：注册进「设置 → 插件」的配置面板，只跟那 3 个管理端点通信。

网关**不改动上游**：本机 DSH web 仍然是 `127.0.0.1:19387`（只认进程启动令牌 + 按权威签名的 cookie）。远端浏览器先过密码门，之后由宿主侧代取一次上游 cookie 复用，上游永远只看见 loopback 权威。

```
远端浏览器 ──HTTP/WS──▶ 网关 0.0.0.0:19388 ──HTTP/WS──▶ 127.0.0.1:19387（DSH web）
  密码登录 → dsh_ra_session cookie        Host/Origin 归一到 loopback 权威
                                            + 注入上游 dsh-auth-* cookie
本机浏览器 ──同源──▶ DSH web /dsh-remote/{status,config,sessions}（改配置只在这里）
```

## 2. 文件与职责

v1.5.0 按职责拆成 13 个模块（无构建步骤，`lib/` 即运行时源码）：

| 文件 | 行数 | 角色 |
|---|---|---|
| `lib/index.js` | ~400 | 装配：状态、监听生命周期、模块接线、host.log 诊断 |
| `lib/config.js` | ~170 | 路径、配置默认值与校验、`gatewaySettings`、宿主日志 |
| `lib/password.js` | ~90 | scrypt 哈希/校验（含装载期用的同步版）、免密密钥 |
| `lib/upstream.js` | ~125 | 上游入口令牌与「代取上游 cookie」 |
| `lib/admin.js` | ~235 | 管理面 4 条端点、准入、状态快照出口 |
| `lib/download.js` | ~290 | 产物坐标或绝对路径 → 工作区文件 → 分块流式回传 |
| `lib/gateway/index.js` | ~610 | 网关本体：认证、代理、upgrade、监听生命周期 |
| `lib/gateway/shared.js` | ~230 | 网关常量/小工具/登录页（零状态、零引擎依赖） |
| `lib/client.js` | ~1000 | 浏览器半区：设置面板 + 产物卡片与右侧边栏的下载按钮 |

依赖方向：`index → {config, password, upstream, admin → download, gateway}`；`client.js` 完全独立（只 `require("react")`）。
`gateway/` 仍然**不 import 任何 `@deepseek-ai/*` 包**：profile 用 junction 安装时 Node 按真实路径解析，仓库里没有引擎包，一个顶层 import 就会让插件加载失败。

## 3. 宿主半区：装配与配置

### 3.1 装载时序

`apply(ctx, config)`（365）套一层 try/catch 记日志后进 `applyInner`（374），顺序是：

1. 从 `ctx.get("logger")` 拿 logger，包装成 `log(level, message)`（同时把 error/warn 追加到 `$DSH_HOME/logs/dsh-remote/host.log`）；
2. `loadState()`：读 `$DSH_HOME/plugins/dsh-remote/config.json`，用**该行的 config 当种子**，规整成完整配置；
3. `createGateway({ log, settings, getUpstream, verifyPassword, mintCookie })`；
4. `installAdminRoutes()`：`ctx.inject(["webServer"], …)`——拿到服务后记下 `upstream = { port, host }`，并注册 3 条 `kind: "exact"` 路由，每条都包在 `webCtx.effect(...)` 里；
5. `syncListener()`：按 `enabled && password` 决定 listen / close；
6. `ctx.effect(...)` 注册卸载清理（关网关）；
7. 往 host.log 写「插件已装载」和 `describeComposition(ctx)` 诊断（loader 里的行 id + 客户端模块表里有没有本包）。

`getUpstream()` 每次读 `upstream` 的实时端口，所以上游 web 重载换端口不用重启网关。

### 3.2 配置模型

默认值在 `defaultState()`（236），写入前一律过 `sanitizeState()`（274）：

| 字段 | 默认 | 校验 / 说明 |
|---|---|---|
| `version` | 1 | 恒写回 1 |
| `enabled` | `false` | 布尔 |
| `bindHost` | `0.0.0.0` | 白名单：`0.0.0.0` / `::` / `127.0.0.1` / `localhost` / 字面 IP |
| `port` | 19388 | 整数 0–65535；`0` = 系统分配 |
| `password` | 无 | scrypt 记录 `{algo,salt,hash,N,r,p,keylen}`；明文永不落盘 |
| `accessKey` | `""` | 8–128 位 `[A-Za-z0-9_-]`；空串 = 关闭 |
| `sessionTtlHours` | 12 | 1–720 |
| `maxFailures` | 5 | 1–100 |
| `lockoutMinutes` | 5 | 1–1440 |
| `debug` | `false` | 网关把上游状态码回写在响应头 |

**优先级**（`loadState`，459）：`config.json` 里的哈希 > `config.json` 里的明文 > 插件行 config 里的明文 > 未设置。明文只用来初始化一次，哈希完成后立刻 `persist()` 覆盖。
行 config 只是**首次**写文件的种子；之后一切以文件为准。

`gatewaySettings(state)`（317）把小时/分钟换算成毫秒，再交给网关。

### 3.3 状态机

只有两个内存状态：`state`（配置）和 `listening`（`{host, port}` 或 `undefined`）。

`syncListener()`（507）的判定：`enabled && password 存在` → 需要监听。

- 不需要：`gateway.close()`，清 `listening`；
- 需要且绑定相同（host 一致，端口一致或配置是 0）：只 `setSettings()`，不重开；
- 需要但绑定不同：先 close 再 `gateway.listen()`。

`port: 0` 有个「只自动一次」的约定：系统分配后把实际端口写回配置并落盘，否则每次重启地址都变。`sameBinding` 里对 `wantedPort === 0` 特判，正是为了「改个密码不换端口」。

`applyState(patch)`（544）是唯一的写入口：`sanitizeState` → 明文密码 `hashPassword` → `enabled` 时强制要求有密码 → 改 `state` → `syncListener` → 失败回滚到 `previous` 并重试 → `persist()`。

### 3.4 管理面（`lib/admin.js`，挂在 DSH web 上）

三条精确路由（`installAdminRoutes`，677）：

| 方法 / 路径 | 作用 | 远端（带标记头） |
|---|---|---|
| `GET /dsh-remote/status` | 状态快照 | **200 + `status(false)`**（只打码 `accessKey` 字段） |
| `POST /dsh-remote/config` | 写配置（`applyState`） | 403 |
| `POST /dsh-remote/sessions` | `{id}` 下线一条 / `{all:true}` 全部 | 403 |

准入 `admitAdmin(req)`（620）三道闸：

1. 请求头里有网关标记 `x-dsh-remote` → 403（远端只读）；
2. 有 `connection.requestRejection(req)` → 交给引擎的 Host/Origin 围栏 + 浏览器会话校验（401/403）；
3. 没有 `connection` 服务的部署：Host 必须是 loopback，且 `Origin`（若有）与其同源。

`status(includeSecrets)`（569）把四类东西拼在一起：配置快照、`gateway` 的运行时状态（`currentSettings` / `stats` / `listSessions`）、由 `bindHost` 推导的访问地址、诊断（`configPath` / `lastError`）。

### 3.5 上游入口令牌 → 上游 cookie（`lib/upstream.js`）

`resolveUpstreamUrl(ctx, port)`（146）试两条路，因为 DSH 换过提供方：

- 新版：同步 `ctx.emit("webserver/entry-url", base, entries)`，由 `dsh-host-authentication-token` 把带 token 的地址推进数组，`pickEntryUrl` 挑出**以 base 开头且不等于 base** 的那条；
- 老版：`ctx.get("connection").authenticatedUrl(base)`。

拿不到就返回 `undefined`，只警告一次（`mintWarned`），绝不抛错。

`mintUpstreamCookie()`（421）：用那个带 token 的地址 GET 一次，收 `set-cookie` 里所有 `dsh-auth-*` 的第一段，拼成 `Cookie` 头；5 秒超时。结果由网关缓存 12 小时；上游对 `/` 或 `/api/*` 回 401 时网关丢掉缓存，下次请求重换。

### 3.6 错误与可观测

- `appendHostLog()`（81）：`$DSH_HOME/logs/dsh-remote/host.log`，装载/卸载/明文初始化/组合诊断都记一行；
- `describeComposition()`（832）：查 loader 里本包的**行 id**、查 `clientModules.table` 里有没有本包 —— 设置页不出面板时，日志直接告诉你是哪一半缺了；
- `/status` 里的 `upstream` / `stats` / `lastError` 是运行期唯一的在线观测点。

## 4. 网关：`lib/gateway/`

`createGateway(options)`（261）返回一个句柄：`{ server, listen, close, handle, handleUpgrade, setSettings, currentSettings, listSessions, revokeSession, revokeAllSessions, invalidateUpstreamCookie, stats }`。
它自己就是 `node:http` 服务器，`listen()` 之前不发车；`sweep` 定时器（60s，`unref`）清过期会话与失败计数。

### 4.1 路径分区

| 路径 | 处理 | 认证 |
|---|---|---|
| `/__dsh-ra/health` | JSON 存活探针 | 不需要 |
| `/__dsh-ra/login` | GET/HEAD 登录页，POST 提交 | 不需要 |
| `/__dsh-ra/logout` | 303 回登录页并清 cookie | 不需要 |
| `/__dsh-ra/*` 其余 | 404（保留前缀，绝不转发） | — |
| 其他一切 | `authorize` 通过后代理 | 需要 |

### 4.2 认证（`authorize`）

按顺序：

1. `sec-fetch-site: cross-site` → 403；
2. `Origin` 存在且与 `Host` 不同权威（忽略大小写，`sameAuthority`）→ 403；
3. 配了 `accessKey` 且 URL 带 `?k=` 且常量时间相等 → 直接开会话，303 到去掉 `k`/`token` 的同一路径并下发 cookie；
4. 有 `dsh_ra_session` cookie 且会话未过期 → 通过并刷新 `lastSeenAt` / `requests`；
5. 否则：页面导航（`sec-fetch-mode: navigate` 或 `Accept` 含 `text/html`）303 到 `/__dsh-ra/login?next=…`，接口调用回 401。

配套件：`safeNext`（只接受站内相对路径，挡开放重定向）、`stripSensitiveQuery`（转发前去掉 `token`/`k`）、`loginRedirectFor`（区分导航与 XHR）。

登录流程（`handleLoginPost`，467）：

- 先 `attemptGate(ip)`：锁定期内直接 429 + `retry-after`；
- 读 body（上限 4096 字节，超了 413）；
- `verifyPassword(明文)`（宿主注入的闭包，内部是 scrypt + `timingSafeEqual`）；
- 失败 `noteFailure(ip)`：同 IP 连续 `maxFailures` 次后 `bannedUntil = now + lockoutMs`、计数清零，回 401/429；
- 成功 `noteSuccess` + `openSession`：24 字节随机 id，cookie `dsh_ra_session=…; Path=/; HttpOnly; SameSite=Lax`（SameSite=Lax 是为了手机点链接进来能带上），303 到 `next`。

会话**只在内存**：重启即全部失效，cookie 不签名、不落盘。

### 4.3 反向代理（`proxyHttp`）

请求头重写（`upstreamHeaders`，537）：

- 剥掉逐跳头（`HOP_BY_HOP`）和浏览器自报的转发链头（`FORWARD_HEADERS`，一律不信）；
- 剥掉 `host` / `origin` / `referer` / `cookie` 和客户端的 `x-dsh-remote`（防伪造）；
- 重写 `Host: 127.0.0.1:<port>`；客户端带了 `Origin` 就改写成 `http://127.0.0.1:<port>`；
- 注入上游 cookie；打标记头 `x-dsh-remote: gateway`；补 `x-forwarded-for`。

响应头（`forwardHeaders`，559）：剥逐跳头，**丢掉全部 `set-cookie`**（上游认证 cookie 不下发远端），`debug` 时加 `x-dsh-ra-upstream`。

上游 401 且路径是 `/`、`/index.html` 或 `/api/*` → 清空上游 cookie 缓存（下次重换）。

网关对响应**零改写**：`res.writeHead(...); upstreamRes.pipe(res)`，首页/静态产物/接口/流式一律原样回传，上游的 `etag` 与缓存头因此正常生效。

### 4.4 upgrade 隧道（`handleUpgrade`）

认证同 `authorize`；通过后**不用 http 客户端**，直接 `net.connect` 到上游，把重写过的握手头用文本写过去，再双向 `pipe`。逐跳头在这里恰恰是握手本体，所以 `Upgrade` / `Connection: Upgrade` 必须留着。
`http.Server` 交出的 socket 是 `allowHalfOpen` 的：浏览器关标签页只触发 `end`，所以 `end` 和 `close` 都要收摊，并登记到 `upgradedSockets`（`server.closeAllConnections()` 不认识 upgrade 摘走的连接）。

`close()` 会清 sweep 定时器、销毁 upgrade socket、`closeAllConnections()`、再 `agent.destroy()`。

## 5. 移动端适配：已移除（2.0.0）

1.4.0–1.5.0 在网关里做过一层注入式手机适配（`lib/mobile/`：CSS + 脚本 + HTML 改写，配套 `mobileAdaptation` 设置、`x-dsh-ra-no-mobile` 旁路头）。2.0.0 整块删除：

- 网关不再缓冲或改写 HTML，`proxyHttp` 变为纯 `pipe` 透传；
- 配置里不再有 `mobileAdaptation`（旧配置文件里的这个键会被 `sanitizeState` 忽略，下次保存即消失）；
- 设置页不再有该开关，`/status` 不再返回该字段；
- 远端手机浏览器拿到的是上游原样的桌面布局，需要窄屏体验请依赖 DSH 自身前端。

## 6. 浏览器半区：`lib/client.js`

### 6.1 装载协议

`window.__ModuleLoader__.load({ id: "dsh-remote", factory: (require) => { … } })`，工厂里只 `require("react")`，最后 `return module.exports`。
必要导出：`inject = ["slots", "locale"]`（703）和 `apply(ctx)`（709）。

### 6.2 两个入口，同一个组件

| 常量 | 值 | 用途 |
|---|---|---|
| `SLOT` | `plugins.row.config` | 行详情页的「配置」 |
| `BUNDLE_SLOT` | `plugins.bundle.config` | 组合包页面里、描述与行列表之间 |
| `BUNDLE` | `dsh-remote` | bundle 页的 `key` |
| `ROW_ID` | `remote-access-gateway` | 必须与 `cordis.patch.yml` 的行 id 一致 |
| `KEY` | `dsh-remote#remote-access-gateway` | 行配置页的 `key` |

注册时都带 `order: 5`、`locale: NS`，组件是 `RemoteAccessPage`。样式由 `injectStyles()` 一次性插 `<style data-plugin-css="dsh-remote/settings.css">`，重复装载只注一次。

### 6.3 页面数据流

- 进页面：`GET /status` → `applyStatus` 同时填 `status` 和草稿 `draft`（`toDraft`，306）；`view === "summary"` 时只回一行摘要字符串；
- 保存：`onSave` 把草稿（含 `accessKey` 原值、非空密码）POST 到 `/config`；
- 开关：`onToggle` 发 `{enabled:true/false}`，没设过密码且草稿也没填时本地直接拒绝并提示；
- 密钥：`{generateAccessKey:true}` 生成，`{accessKey:""}` 清除；
- 在线会话：`POST /sessions` `{id}` / `{all:true}` 下线，返回值里带新 `status`；
- 所有写操作失败都落到 `error` 文案。

`editable` 的判定是 `status.ok === true`（348）—— 这一条和「远端只读」的设计有出入，见 §9.1。

### 6.4 字典与文案

`NS = "dshRemote"`，`zh` / `en` 两份字典在模块内（43 / 106），通过 `ctx.locale.register(NS, { zh, en })` 注册。

## 7. 关键数据流（时序）

```
首次开启
 client ──POST /dsh-remote/config {enabled,password}──▶ index.applyState
        ──hashPassword(scrypt)──▶ state ──syncListener──▶ gateway.listen(0.0.0.0:19388)
        ──persist config.json──▶ 200 status

手机首次访问
 browser ──GET /──▶ gateway.handle ──authorize 无 cookie──▶ 303 /__dsh-ra/login?next=/
         ──POST /__dsh-ra/login (password)──▶ verifyPassword(宿主闭包)
         ──303 + Set-Cookie dsh_ra_session──▶ GET / ──proxyHttp
                    ──ensureUpstreamCookie: GET http://127.0.0.1:19387/?token=… ──▶ dsh-auth-*
                    ──改写 Host/Origin + cookie + 标记头──▶ 上游 200 HTML

之后每个请求
 cookie → authorize → proxyHttp（401 时丢上游 cookie 缓存，下次重换）
 WS     → upgrade → authorize → 裸 socket 双向 pipe

改配置（本机）
 client ──POST /config──▶ admitAdmin（connection.requestRejection）──▶ applyState ──▶ status
```

## 8. 必须保持不变的不变量

重构时这些是外部契约，动了就会断：

1. **行 id `remote-access-gateway`**（`cordis.patch.yml` ↔ `client.js` 的 `ROW_ID` ↔ slot 键 `dsh-remote#remote-access-gateway`）。换成 `remote-access` 会顶掉引擎自带的策略行，整个 API 层停在 pending。
2. **包名 `dsh-remote`**：profile 依赖名、`clientModules` 表键、`$DSH_HOME/plugins/dsh-remote/` 路径都绑它。
3. **配置文件**：路径 `$DSH_HOME/plugins/dsh-remote/config.json`，字段名与 scrypt 记录结构（`{algo:"scrypt",salt,hash,N,r,p,keylen}`）。
4. **管理端点**：3 条路径 + 响应形状（`status` 字段被 `client.js` 逐项读取）。
5. **网关常量**：保留前缀 `/__dsh-ra/`、cookie 名 `dsh_ra_session`、标记头 `x-dsh-remote`。
6. **不得 import 引擎包**：`gateway/` 只能依赖 node 内置模块和仓库内的纯 node 模块。
7. **上游标记头必须剥掉**（防客户端伪造「我是本机」）。
8. **`package.json` 的 `exports`**：只导出 `"."`、`"./client"`、`"./cordis.patch.yml"`、`"./package.json"`、`"./locale/*.json"`。

## 9. 1.4.0 的问题与修复状态

### 9.1 已在 1.5.0 修复

| # | 问题 | 修法 |
|---|---|---|
| 1 | 远端 `/status` 返回 `ok: true`，面板仍显示可编辑表单 | 状态增加 `remote` / `readonly`；`client.js` 用 `readonly` 判断可写，远端收起表单 |
| 2 | `/status` 的 `urls` 无条件拼 `?k=<key>`，远端能读到免密密钥 | `urls` 只在本机且允许给密钥时带 `?k=`；`accessKey` 字段对远端一律「已设置」 |
| 3 | `applyState` 先改监听、最后落盘，写盘失败会内存/磁盘不一致 | 先 `persist()`（失败原样退回）再 `syncListener()`；监听失败时回滚并把回滚后的状态也落盘 |
| 4 | 明文密码迁移是 fire-and-forget，启动期有「显示已开、尚未监听」窗口 | 装载时用 `hashPasswordSync` 同步迁移再装配，首次监听判断一定能看见密码 |
| 5 | upgrade 直接用缓存的上游 cookie，冷启动可能缺凭证 | `handleUpgrade` 改为 async，先 `ensureUpstreamCookie()` 再建隧道 |
| 6 | `listSessions()` 恒 `current: false` | 网关把会话 id 打在 `x-dsh-ra-session` 头里给上游，状态列表据此标出当前会话 |
| 7 | `sweep` 里两个等价分支 | 合并成一条 |

### 9.2 仍存在的取舍（不是 bug）

- **会话与限流只在内存**：重启后远端要重新登录（有意为之）。
- **上游 cookie 缓存 12 小时**写死在网关；`sessionTtlHours` 只管远端会话，两者语义不同。
- **明文 HTTP**：网关不做 TLS，公网必须靠 Tailscale / Cloudflare Tunnel 之类在前面兜。
- **远端下载等价于完整文件读权限**：远端本来就能开终端，下载端点不引入新权限，但它确实能把会话声明过的产物原样取走。

## 10. 当前结构（v1.5.0）

```
lib/
  index.js            装配：state / listening / applyState / status
  config.js  password.js  upstream.js
  admin.js            status | config | sessions | download 四条端点
  download.js         产物坐标 → 字节
  gateway/
    index.js          createGateway
    shared.js         常量、Cookie/路径工具、登录页
  client.js           设置面板 + 产物下载
```

拆分靠既有自检做护栏：每一步都先跑 `npm test` 再动下一块。

## 11. 自检地图

| 文件 | 断言 | 覆盖 |
|---|---|---|
| `test/smoke.mjs` | 99 | 纯函数、上游令牌、转发事实、限流锁定、upgrade、零改写透传 |
| `test/host.mjs` | 58 | 真插件 + 假 DSH 服务：路由挂载、开/关/重载、远端只读、产物下载（坐标解析、1 MiB 分块、附件头、越界/缺参/认证）与按路径下载 |
| `test/client.mjs` | 25 | 五处 slot 注册与键、字典、summary、产物/侧栏下载地址与远端门控、文件名解析 |

## 12. 远端下载：产物卡片与右侧边栏（1.5.0 / 2.1.0）

- **入口**：`deliverables.file.actions` slot（会话完成产物卡片，每张文件一格）。浏览器半区注册 `id: remote-download`，组件先问一次 `/status`，只有 `remote === true` 才渲染「下载」按钮。
- **坐标**：引擎传给条目的 `actionUrl` 形如 `api/present.open?sessionId=…&seq=…&index=…`；客户端把同一组参数拼到 `/dsh-remote/download`。
- **解析**（`lib/download.js`）：`sessionQuery.readEvent({sessionId, seq})` 取回 `deliverables/presented` 事件 → `data.files[index].path` → `workspaceFiles.stat({sessionId, workspaceRoot: session.cwd ?? sandboxPolicy.workspaceRoot})` 得到绝对路径与字节数。
- **回传**：`workspaceFiles.readBytes` 按 1 MiB 窗口循环读，`res.write` 带背压；`Content-Disposition: attachment`（ASCII 回退 + RFC 5987 文件名）、按扩展名给 `content-type`、`nosniff`；HEAD 只回头。
- **授权**：远端（带网关标记头）已经过密码门；本机走 connection 围栏；只接受 GET/HEAD，只解析「该会话确实声明过的 `files[index]`」。
- **右侧边栏**：另外注册 `sidebar.right.tab.document.actions` 与 `sidebar.right.tab.document.unpreviewable`（id `remote-download`）；owner prop 只有 `absolutePath`（标准 props 里带 `sessionId`），下载地址用 `?path=<绝对路径>`。宿主用 `sessionQuery.inspectSession` 读会话 header 取工作区根、`workspaceFiles.stat` 解析后走同一条分块回传；这与预览自身读文件的能力一致，没有放大权限。
- **降级**：宿主没有 `sessionQuery` / `workspaceFiles` 服务时返回 501；坐标缺参 400，事件/下标/路径文件不存在 404。
