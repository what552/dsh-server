# dsh-server

**中文** | [English](README.en.md)

基于 DeepSeek Harness 的自建网盘与对话接力服务：多账号平台、每账号隔离的云端工作区，以及 DSH 插件。对话可以在 Mac、云端和手机之间接力执行，网盘、技能和会话保持同步。本项目是社区作品，不是 DeepSeek Harness 官方项目。

## 两个版本，同一套客户端

| | 开源版（自建） | 托管版（Harness Cloud） |
| --- | --- | --- |
| 服务端 | 本仓库的 `dsh-server`，部署在你自己的 Linux 服务器上 | 我们运营的 [harness.chatreg.online](https://harness.chatreg.online) |
| 代码 | 全部公开，MIT 协议 | 功能代码与开源版相同；运维、安全监控和备份配置不公开 |
| 账号与数据 | 由你管理 | 由我们管理，账号由管理员开通 |
| 运维 | 自己负责部署、升级和备份 | 我们负责升级、安全监控和备份 |

**插件和 App 只有一套**：Mac 桌面端插件 [`dsh-server-plugin`](https://www.npmjs.com/package/dsh-server-plugin) 和安卓 App 同时支持两个版本，不需要分别安装。在插件的「网盘设置」或 App 登录页选择「托管服务」或「自建服务」，填写服务器地址即可切换。自建服务需要 HTTPS 地址和正规签发的证书。

```sh
dsh plugin add dsh-server-plugin
```

## 仓库结构

仓库包含两个包，共用 `src/` 下的源码和同一个版本号：

| 包 | 目录 | 用途 |
| --- | --- | --- |
| `dsh-server-plugin` | `packages/plugin` | 装进 Mac 桌面端和云端 Harness 的插件：网盘、执行位置切换、设备配对。发布在 npm |
| `dsh-server` | `packages/server` | 服务端平台：账号、网盘存储、每账号云端容器、对话接力。用于部署，不发布到 npm |

`npm run build` 同时构建两个包；`npm run pack:plugin` 和 `npm run pack:server` 分别生成安装包。

`dsh-server-plugin` 为 DeepSeek Harness 提供双向同步工作区。Mac 桌面端和 Linux 云端复用 Harness 自带的工作区、对话和 Web 界面。独立后端管理账号、网盘、云端 Harness 实例和对话接力。手机和电脑使用同一个 Web 地址，每个账号有自己的网盘、工作区和会话。

手机 App 可通过公开接口登录、接收实时事件、审批并切换执行位置。参见[移动端 API v1](docs/mobile-api.md)。

## 构建与运行版本

Mac 桌面端和 Docker 端均使用 DeepSeek Harness `0.2.2-rc.5`。Mac 端可用应用内附的 CLI 运行 `dsh --version` 核对；Dockerfile 固定安装同一版本。升级 Harness 时需同时更新插件清单、镜像和两端会话回归。

使用 Node.js 24.9 或更高版本，在单独检出本仓库后运行：

```sh
npm ci
npm run build
```

同步引擎位于 `src/sync/`，构建脚本位于 `build.mjs`。重命名插件也随仓库提供，构建所需的 npm 工具按锁文件安装。

## 在 Harness 中使用

- 左侧「网盘」可以浏览、搜索、上传和下载文件。点击文件会在 Harness 右栏预览，可拖动分隔线调宽，窄屏时展开为全宽视图。通过「网盘设置」管理同步目录、服务地址、账号配对和连接测试。Mac 和云端的工作区映射到同一个网盘空间，网盘独立于对话同步。
- 右栏可预览 PDF、Word（`.doc`、`.docx`）、Excel（`.xls`、`.xlsx`）、PowerPoint（`.ppt`、`.pptx`）和 HTML。Office 以打印版式预览，保留原文件供下载。Mac 需要安装 LibreOffice，云端镜像已包含它。HTML 支持静态内容和内嵌样式。
- 在同步工作区里打开对话，从输入框旁选择「本机」「云端」或「云+端」。Mac 上新建的对话默认本机执行，云端 Web 上新建的默认云端执行。
- 选「本机」时，云端 Web 可以打开该对话并发话，由在线的 Mac 执行。选「云端」时，从 Mac 发出的内容由 Linux Harness 执行。已经同步的历史会追加到同一段对话，两个界面在各自的工作区列表显示它。
- 选「云+端」时，在哪一端发送消息就在哪一端执行。关机或切换执行位置时，另一端从已经保存的历史和文件继续。突然断线时，另一端在租约到期后重试中断的输入。两边离线期间都有进展，恢复连接后会保留其中一份为「离线分支」。
- 同一段对话打开在两端时，执行位置决定任务在哪一端运行。另一端会实时显示当前消息、正在生成的回复、工具和本轮后台任务。可以收起实时进度，保留当前消息和运行状态。正式对话同步后接替实时进度。需要审批时，两端都能答复，以服务记录的首次答复为准。
- 执行位置菜单里的「从这里新开分支」会复制已有历史。可以给分支单独选执行位置，并附上第一句。同步目录外的本机对话留在本机。

## 安装与配对

1. Mac 桌面端在「插件 → 添加插件」输入 `npm run pack:plugin` 生成的插件包（`dsh-server-plugin-<版本>.tgz`）的绝对路径，安装后选择「立即启用」。
2. 在 Mac 的「网盘 → 网盘设置」选择「Harness 托管服务」或「自建服务」。前者可直接打开 [harness.chatreg.online 登录页](https://harness.chatreg.online/account/login)，后者填写自己的服务地址。要绑定这台设备，选择本地同步目录并点「网页登录并授权」。可在同步选项里填写需要共享的技能目录。
3. 在浏览器用管理员分配的账号登录。账号已开启二次验证时输入 TOTP，再输入 Harness 显示的配对码并授权。返回 Harness 后会自动连接。旧服务器仍按其支持的方式提供 `local.json` 配对。
4. 配对成功后可在网盘设置点「测试连接」，核对已保存的设备凭证和网盘权限。要同步工作区对话，请将同步目录添加为 Harness 工作区。

配对后会显示「已配对」，连接测试使用保存的设备凭证。需要迁移账号或同步目录时点「更换配对」。本机设备凭证有效期为 30 天，到期可以在这里重新配对。替换已有配对后重启 Harness。设备配置保存设备凭证，对应的网页登录密码只用于配对。

在网页登录后点「打开云端工作区」。服务为该账号启动 Linux Harness，并使用该账号自己的实例目录。Mac 切换执行位置到云端时也能启动实例。云端启动期间收到的消息会排队，后台就绪后继续执行。通过云端「网盘设置 → 账号与配对」可以返回账号页管理登录、设备及二次验证。

平台管理的 Web 工作区使用平台账号。在云端首次进入时，已配置的模型可直接使用；缺少模型时，从输入栏的「配置模型」进入当前账号的模型设置。侧栏底部「更多 → 平台账号」用于管理设备、登录与二次验证。

## 部署独立后端

在安装了 Docker 与 Node.js 24.9 或更新版本的主机上构建。项目依赖安装在自己的目录中，服务使用 SQLite、文件目录和 Docker，不需要 Company OS、PostgreSQL 或 Nextcloud。

```bash
npm ci
npm run pack:plugin
docker build -t harness-runtime:0.2.2-rc.5-tools .
```

创建权限为 `0600` 的 JSON 配置。下例让 Docker 容器可通过宿主机访问后端，正式部署用 HTTPS 反向代理发布该入口，并通过防火墙把 HTTP 端口限制在代理与 Docker 内部网络。代理须保留原始域名和 WebSocket 升级请求，并允许流式响应。

```json
{
  "dataDir": "/srv/harness/data",
  "publicUrl": "https://harness.example.com",
  "host": "127.0.0.1",
  "limits": { "memoryMiB": 2048, "cpus": 1.5, "pids": 512 },
  "internalPort": 4320,
  "port": 4319,
  "image": "harness-runtime:0.2.2-rc.5-tools",
  "plugin": "/srv/harness/dsh-server-plugin-0.12.0.tgz"
}
```

用同一配置创建账号并启动服务。用 Bash 的隐藏输入给账号设置初始密码，至少 12 个字符。每个数据目录由一个后端进程管理。

```bash
export HARNESS_PLATFORM_CONFIG=/srv/harness/platform.json
read -rs -p '初始密码 ' platform_password
printf '\n'
printf '%s\n' "$platform_password" | node packages/server/dist/platform.js add-user user@example.com
unset platform_password
node packages/server/dist/platform.js
```

开源平台使用 HTTPS 公网地址。已有部署默认使用多账号模式，由平台按账号启动独立的 Harness 容器。Caddy、Tailscale Serve 和 systemd 配置见 [多账号部署说明](deploy/open-source/README.md)。

个人部署可选单账号 Compose 模式。平台连接固定的 Harness 容器，账号、文件和对话保存在命名卷中。首次启动通过一次性链接设置密码。 [单账号部署说明](deploy/single/README.md)

平台提供公开的 `GET /api/v1/capabilities`。插件在连接时读取服务版本、最低插件版本、功能和登录方式，并按能力展示入口。声明 `browserPairing` 的服务器优先使用浏览器授权。原有设备凭证可继续使用，较早的服务器兼容其已有配对方式。

每个账号在自己的云端 Harness 中配置模型和 API 凭证。Mac 使用自己的模型配置。管理员也可以在服务配置中指定可选的 `profile` 目录，通过其中的 `cordis.patch.yml` 为实例提供共用的模型配置。该目录以只读方式挂到每个实例，仅放允许所有账号访问的内容。停止平台进程会停止其云端实例，对话、文件与实例配置保存在 `dataDir`。平台恢复后会自动启动已经启用的实例。

云端 Web 默认提供 `/rename 新标题`，也可以直接让 Agent 修改当前对话名。两种入口使用 Harness 的标题服务，手动设置后会固定标题。平台会在每个账号的 `web` profile 中自动安装随部署打包的重命名插件，已有安装会沿用。

### 云端联网搜索

使用北京地区的 Qwen Token Plan 时，可在该账号的 `home/cloud.patch.yml` 启用 Qwen 搜索提供商。它从当前账号的 Harness 凭证服务读取现有的 `QWEN_TOKEN_PLAN_API_KEY`，以 `qwen3.8-flash` 调用阿里云 Responses API 的 `web_search`，消耗 Token Plan 额度。聊天模型与已有凭证照常使用。

```yaml
- id: web
  config:
    searchProvider: qwen-token-plan-search
- insert:
    - id: qwen-token-plan-search
      name: dsh-server-plugin/qwen-search
```

### 云端镜像预装工具

每次创建实例时，工具从 Docker 镜像提供。账号数据和工作区挂载到宿主机。临时安装到容器可写层或 `/tmp` 的软件会随容器移除。

| 工作 | 镜像工具 |
| --- | --- |
| 编写和运行脚本 | `python3`、`python`、`python3 -m venv`，以及 Node.js 24、npm、pnpm |
| 生成和检查 PDF | WeasyPrint 将 HTML/CSS 排成 PDF，ReportLab 支持 Python 生成，Poppler 提取文字、检查字体、合并和转图；提供 Noto CJK 字体 |
| 生成及预览 PPT | Pandoc 将 Markdown 生成可编辑的 PPTX，LibreOffice 打开和转换 PPT/PPTX，兼顾 Word 和 Excel 预览 |
| 浏览器与通用命令 | Chromium 及其系统依赖，curl、jq、ripgrep、zip、unzip 和 Git |

项目用 `package-lock.json` 或 Python 依赖文件记录 pdf-lib、python-pptx 等专用库的版本，在使用的那一端重建依赖目录。账号绑定的飞书、腾讯会议工具和凭据由各部署单独管理。

静态报告可直接运行 `weasyprint report.html report.pdf`。如果 Docker 默认规则拦截 Chromium 沙箱创建命名空间，可在以非 root 用户运行的平台上启用 `chromiumSeccompProfile`。它指定 Docker 主机上的 JSON 配置绝对路径，并为云端容器启用 `no-new-privileges`。

用部署版本对应的 [Moby 默认 seccomp 配置](https://github.com/moby/profiles/tree/seccomp/v0.3.0/seccomp) 生成浏览器配置。在 arm64 和 amd64 上，生成脚本只追加 Chromium 所需的用户、进程和网络命名空间规则，保留其余规则。当前已在 Docker Engine 29.8.2 arm64 测试。

```bash
node scripts/chromium-seccomp.mjs docker-default.json > chromium-seccomp.json
bash test/chromium-sandbox.sh "$PWD/chromium-seccomp.json"
```

通过测试后，把生成文件的绝对路径写入平台配置的 `chromiumSeccompProfile`，重启平台以重建云端容器，并启用云端对话的 `web_to_pdf` 工具。可以在共享工作区对话中输入「把 https://example.com/ 导出为 网页.pdf」。成品写入共享目录，随后通过网盘同步。文件名应以 `.pdf` 结尾，已存在的文件会保留。只读会话不能导出。

工具用独立的非 root 容器运行 Chromium。该容器使用沙箱和只读根文件系统，浏览器不挂载共享目录或账号凭据。它通过公网 IPv4 DNS 和代理访问使用标准端口的 HTTP 或 HTTPS 页面，拦截内网地址及跳转到内网的资源请求。单个 PDF 上限为 16 MiB。Harness 对话的 Bash 继续使用现有的文件沙箱。

## 数据与升级

- Mac 与云端使用同一版 Harness。旧版无法读取新版写入的必需会话事件，例如 `team/mode`。升级时先备份 `dataDir`，再更新镜像配置并重启服务，已有会话会从原实例目录加载。
- 独立服务会为每个账号分配新的网盘与会话数据库。既有 Company OS 接入仍可使用原配对。迁移到独立服务时，先备份原工作区并保留原数据目录，再把所需文件复制到准备重新配对的工作区。旧服务的对话同步库和配对凭证需要单独迁移。
- 插件包名已从 `dsh-company-os-sync` 改为 `dsh-server-plugin`。云端账号启动时会自动卸载旧插件并安装新插件；Mac 上请在插件页卸载旧插件后安装新插件。设备配置文件名与目录状态格式保留，已有配对继续有效。首次切换服务请使用新的本地同步目录，已有目录的同步状态会校验原账号和空间。
- 文件通过分片上传，单文件上限 4 GiB。文件发生并发修改时现有同步引擎会保留冲突副本。指定技能目录的内容随对话接力同步，技能和附件各有 8 MiB 的单次传输上限，对话同步请求总上限 24 MiB。
- 接力恢复已保存的 Harness 会话、工具结果和工作区文件。运行中的本地 GUI 或 shell 进程留在原机器。

## 开发与验证

开发里程碑、测试结果和未覆盖范围见[开发测试进展](docs/development-testing.md)。

```bash
npm test
npm run pack:plugin
node test/native-smoke.mjs
node test/web-smoke.mjs
bash test/runtime-tools.sh harness-runtime:0.2.2-rc.5-tools
SYNC_TEAM_HISTORY=1 SYNC_STANDALONE_DRIVE=1 SYNC_CLOUD_IMAGE=harness-runtime:0.2.2-rc.5-tools node test/sync-e2e.mjs
SYNC_CLOUD_IMAGE=harness-runtime:0.2.2-rc.5-tools node test/platform-e2e.mjs
```

`sync-e2e.mjs` 使用两个真实 Harness 进程和确定性模型，覆盖文件与技能同步、执行位置切换、离线分支、断线重试、接力和双端审批。可用 `DSH_CLI` 指定本机 Harness CLI。两端均为 0.2.2-rc.5 时，可用 `SYNC_TEAM_HISTORY=1` 验证云端能从磁盘重新读取含团队模式事件的副本。用 `SYNC_UI=1` 验证网盘右栏预览和双端界面，增加 `SYNC_OFFICE_PREVIEW=1` 测试新旧 Office 格式。在 Mac 上可用 `SYNC_DESKTOP` 指定桌面 App 的可执行文件。

`platform-e2e.mjs` 从同一个 Web 地址登录两个账号，启动各自的 Docker 实例，验证任务执行与数据隔离。Mac 上加 `SYNC_PLATFORM_MAC=1` 可继续验收配对、双向文件同步、对话接力和服务重启后的任务恢复。运行浏览器测试前用 `npx playwright install chromium` 安装浏览器，或用 `SYNC_BROWSER` 指定本机 Chromium 系浏览器的可执行文件。测试使用临时数据目录和模型，无需真实账号和模型凭证。

## 许可证

[MIT](LICENSE)。内附的 PDF 渲染等第三方组件保留各自的许可证文件。
