# dsh-remote · DSH 远程访问

把 dsh 桌面端**暴露到 ip:端口**，并且**必须先输密码**才能用 —— 手机上、另一台电脑上打开那个地址，就是同一套 DSH。

本机的 DSH web 仍然只监听 `127.0.0.1`；插件在 `0.0.0.0`（或你指定的网卡）上另起一个网关，登录、会话、限流、转发全在这一层做。

## 仓库结构

本仓库根目录**就是插件包本身**（没有构建步骤，`lib/*.js` 即运行时源码）。安装时只打包 `files` 里列的运行时文件（`lib/ locale/ cordis.patch.yml icon.svg README.md`，LICENSE 由 npm 自动带上）；测试、脚本与 docs 留在仓库里，不进 profile：

| 文件 | 角色 |
|---|---|
| `lib/index.js` | 装配：配置状态、监听生命周期、模块接线 |
| `lib/config.js` | 落盘路径、配置形状与校验、宿主日志 |
| `lib/password.js` | scrypt 哈希/校验、免密密钥 |
| `lib/upstream.js` | 上游入口令牌与「代取上游 cookie」 |
| `lib/admin.js` | 挂在 DSH web 上的设置端点 + 产物下载端点 |
| `lib/download.js` | 产物坐标或绝对路径 → 工作区文件，分块流式回传 |
| `lib/gateway/` | 登录门 + 反向代理：`index.js`（网关本体）、`shared.js`（常量/工具/登录页） |
| `lib/client.js` | 浏览器半区：设置面板 + 产物卡片与右侧边栏的「下载」 |
| `test/*.mjs` | 三套自检，纯 node 跑，不依赖 DSH |
| `cordis.patch.yml` | 组合包补丁：插入 `remote-access-gateway` 一行 |
| `locale/{zh,en}.json` | 插件页标题与描述 |
| `scripts/install-dsh-remote.ps1` | 把本仓库链接进某个 profile |
| `docs/IMPLEMENTATION.md` | 实现梳理：结构、职责、数据流、不变量与问题修复记录 |
| `.gitignore` / `.gitattributes` | 忽略本地产物；统一 LF 换行 |
| `LICENSE` | MIT |

## 装

### 从 git 安装（发布后，推荐）

把仓库推到 GitHub（或任意 git 主机）后，在 DSH「插件」页的输入框里填仓库地址即可，下面几种写法都认：

```text
github:<owner>/<repo>                                        # 默认分支最新提交
https://github.com/<owner>/<repo>                            # 同上
git+https://github.com/<owner>/<repo>.git#<完整 commit 或 tag>   # 固定版本
```

- 仓库**根目录就是插件包**（`package.json` 的 `dsh.bundle.patch` 指向 `cordis.patch.yml`），不是 monorepo 子目录；
- **无需构建**：`lib/*.js` 即运行时文件，没有 `prepare` 脚本，安装不会触发构建审批；
- 公开仓库直接装；私有仓库需要本机 git 凭据（安装走 pnpm 的 git fetch）；
- 装完在「设置 → 插件 → 组合包 `dsh-remote`」里开关。宿主半区改动要重启应用，纯浏览器半区刷新页面即可；
- 升级：用新的 tag/commit 重新安装。Git 安装按提交锁定，`listBundles` 只把「固定到 40 位 commit」的 Git 依赖标成可更新。

### 本地开发（把工作区链接进 profile）

```powershell
# 在仓库根目录
pwsh -File scripts\install-dsh-remote.ps1 -DryRun   # 先看计划
pwsh -File scripts\install-dsh-remote.ps1           # 真装进 desktop profile
```

> 没装 PowerShell 7 就把 `pwsh` 换成 `powershell`：脚本是 UTF-8 **带 BOM**，Windows PowerShell 5.1 也能正确解析中文。

装完**完全退出桌面应用再打开**（Electron 由应用独占，改 profile 清单要重启才重新组装）。

手工等价操作：把**本仓库根目录**（它就是插件包本身）junction 进 `%USERPROFILE%\.dsh\profiles\desktop\node_modules\dsh-remote`，在 profile 的 `package.json` 里加依赖 `"dsh-remote": "link:<本仓库根目录>"`，并在 `dsh.profile.bundles` 里加 `dsh-remote`。

## 用

### 密码在哪配（两个入口，同一个面板）

**设置 → 插件 → 组合包 `dsh-remote`**：

- 打开这个组合包的页面 → 描述下方、行列表上方**直接就是面板**（绑定地址、端口、访问密码…）；
- 或者点进那一行（`remote-access-gateway`）→ 行详情页里也有**配置**。

> 注意别走错页面：侧栏那个「**插件控制**」面板是另一个插件（dsh-plugin-control）的界面，只负责逐行开关，本插件的配置不在那儿。
> 另外，刚装完（或刚更新）时**刷新一下页面**（Ctrl+R）—— 客户端模块是随页面加载的，安装前就打开的页面看不到新面板。

1. 填**访问密码**（至少 4 位）→ 点**保存**；
2. 点右上角**开启**；
4. 页面会列出可用的**访问地址**（形如 `http://192.168.1.5:19388`）—— 复制到另一台设备打开，输密码即可。

密码框的占位文案会告诉你当前状态：没设过是「还没设置 —— 必须先设置才能开启」，设过是「已设置（留空表示不改）」。没设密码就点开启会被直接拒绝并给出原因（不会静默失败）。密码只存 scrypt 哈希，落在 `$DSH_HOME\plugins\dsh-remote\config.json`。

### 没有界面也能配（备用）

那一行的「配置」没出现时（浏览器半区没加载），两条文件路径等效：

```yaml
# $DSH_HOME/profiles/desktop/cordis.patch.yml —— patch 层覆盖插件行
- id: remote-access-gateway
  config:
    password: 你的密码
    enabled: true
```

```jsonc
// $DSH_HOME/plugins/dsh-remote/config.json —— 直接写明文，装载时哈希掉
{ "version": 1, "enabled": true, "bindHost": "0.0.0.0", "port": 19388, "password": "你的密码" }
```

两者都在装载时被哈希后落盘（文件里不会再留明文），优先级：config.json 里的哈希 > config.json 里的明文 > 插件行 config 里的明文 > 未设置。

### 进去之后

想省掉输密码：在设置页**生成免密密钥**，之后用 `http://192.168.1.5:19388/?k=<密钥>` 直接进（适合手机书签；密钥等同于密码，别外传）。

| 设置项 | 默认 | 说明 |
|---|---|---|
| 绑定地址 | `0.0.0.0` | 所有网卡。想只给隧道用就改成 `127.0.0.1` |
| 端口 | `19388` | 与本机 web 的 19387 错开一位；`0` = 系统分配 |
| 访问密码 | 未设置 | 只存 scrypt 哈希；密码没设好之前「开启」会被拒绝 |
| 免密密钥 | 关闭 | 带 `?k=` 的链接直接登录 |
| 登录有效期 | 12 小时 | 会话绝对有效期，过期重新输密码 |
| 失败次数 / 锁定时长 | 5 次 / 5 分钟 | 按来源 IP 计数，超了直接 429 |

### 手机浏览器

网关**不改写页面**：远端手机浏览器拿到的是上游原样的 DSH 桌面布局。

> 2.0.0 移除了旧的「移动端适配」：`mobileAdaptation` 设置项、注入的 `<style>`/`<script>`、`x-dsh-ra-no-mobile` 旁路头，以及网关的 HTML 缓冲改写路径，全部删除。网关现在只做认证、转发与产物下载。


设置页还会列出**在线会话**（设备、来源 IP、最近活动、到期时间），可以单条**下线**或**全部下线**。改密码/关开关都是立刻生效，不用重启 DSH。

### 远端下载产物

会话完成时列出的产物（每张文件卡片右边的动作区）在**远端访问时**会多一个「下载」：点了直接把该文件取回当前设备。本机访问时不出现这个按钮 —— 本机本来就有「打开位置 / 在应用里打开」，不需要下载。

**右侧边栏**打开的文件预览（含「不可预览」状态）的标题栏也有同一颗「下载」：坐标换成面板给的 Host 绝对路径（`?path=`），宿主解析后走同一条分块回传；本机同样不显示。

实现上不碰引擎的产物组件：浏览器半区往 `deliverables.file.actions` 这个 slot 里注册自己的条目，条目拿到的 `actionUrl` 里就是产物坐标（`sessionId` / `seq` / `index`）；宿主侧的 `GET /dsh-remote/download` 用 `sessionQuery.readEvent` 读回那条 `deliverables/presented` 事件、用 `workspaceFiles.stat` 解析绝对路径、再按 1 MiB 窗口 `readBytes` 分块回传（大文件不进内存），响应带 `Content-Disposition: attachment` 让浏览器直接落盘。

远端与否由 `/status` 的 `remote` 字段判断（宿主按请求有没有网关标记头回答），同一页面只问一次。下载端点只接受 GET/HEAD，本机请求仍走 connection 围栏，且只能取「这条会话确实声明过的产物」。

## 它到底怎么工作的

```
远端浏览器 ──HTTP/WS──▶ 网关 0.0.0.0:19388 ──HTTP/WS──▶ 127.0.0.1:19387（DSH web）
   密码登录 → dsh_ra_session cookie         Host/Origin 归一到 loopback 权威
                                            + 注入上游会话 cookie
```

- 上游是**带认证**的：DSH web 只认「进程启动令牌 + 按权威签名的 cookie」。远端不该拿到那个令牌，所以密码过了之后由宿主侧**代取一次**上游 cookie 并缓存复用 —— 远端只认这一道密码门，上游永远只看见回环地址。
- `/api` 的 Host/Origin 围栏因此天然满足：转发时把 `Host` 改成 `127.0.0.1:<端口>`、`Origin` 改成对应的上游权威；客户端自己带的 `Origin` 与 `Sec-Fetch-Site` 先在网关这边校验（跨站/异源一律 403），不信任何 `x-forwarded-*`。
- WebSocket 一类 upgrade 走裸 socket 对接，握手头原样带过去，任何一半收摊另一半立刻跟着收。
- 上游下发的 `set-cookie`（属于宿主机的认证 cookie）不会转发给远端。
- 网关给转发请求打 `x-dsh-remote: gateway` 标记；管理端点据此**拒绝远端改配置** —— 密码、端口、开关只能在本机的 DSH 里改。客户端伪造这个头会被剥掉。
- 网关对响应**零改写**：首页、静态产物、接口、流式响应都是原样 `pipe` 回远端（这也让上游的 `etag`/缓存头能正常生效）。

## 安全边界（请读）

- **网关本身是明文 HTTP**，密码是明文过网线的。**不要直接把端口丢到公网**。要在外面用：Tailscale 组网，或 Cloudflare Tunnel / frp 把 `http://127.0.0.1:19388` 转出去（TLS 在隧道那头，密码门在这头）；也可以把绑定地址改成 `127.0.0.1`，只让隧道能连。
- 认证不落盘：会话在内存里，DSH 一重启全部失效，需要重新输密码。
- 配置文件 `$DSH_HOME/plugins/dsh-remote/config.json` 里有 scrypt 哈希与免密密钥（**密钥是明文**，因为要能拼出链接），注意本机文件权限。
- 远端拿到的是**完整的 DSH**：能开终端、跑命令、读写工作区。这是「在别的地方也能用」的必然代价 —— 密码就是唯一那道门，请用够长的密码。

## 自检

```powershell
node test\smoke.mjs      # 99 项：密码哈希、配置规整、转发事实、限流、upgrade、零改写透传
node test\host.mjs       # 58 项：宿主半区（假 webServer/connection/sessionQuery/workspaceFiles，起真网关跑全流程 + 产物/路径下载）
node test\client.mjs     # 25 项：浏览器半区（五处 slot 注册、字典、summary 视图、产物/侧栏下载地址与远端门控）
```

（或 `npm test`：三套串着跑，任一红即非零退出。`pnpm test` 会先给 peerDependency 建本地 `node_modules/`，已忽略。）

自检自带一个假 DSH 上游（只认 loopback 权威 + 上游 cookie），网关一旦忘了归一 Host、忘了注入会话 cookie或漏了标记头，测试直接红 —— 这些正是这套转发最容易悄悄写错的地方。适配层那份自检自带一个最小 DOM 替身：引导脚本会被**真执行一遍**（给 `<html>` 打了什么标记、悬浮按钮挂哪儿、切模式有没有写进 localStorage、点侧栏开关有没有联动抽屉），而不是只对着源码做字符串断言。

## 故障排查

- **设置页看不到「配置」**：组合包没进 `dsh.profile.bundles`，或应用没重启。
- **开启后连不上**：先在本机 `curl http://127.0.0.1:19388/` 看是不是 303 到登录页 —— 是的话网关没错，检查防火墙是否放行该端口、手机是否在同一网段。
- **登录后页面白屏**：看宿主日志 `$DSH_HOME/logs/dsh-remote/host.log`；若是上游 401，网关会自动重换上游 cookie，刷新一次即可。
- **端口被占**：换个端口再保存；`0` 让系统挑一个，实际端口显示在状态里。
