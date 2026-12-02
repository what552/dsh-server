# 平台与 Docker 权限拆分方案

日期：2026-12-01　状态：代码已完成，未部署（计划与生产清空重建一起上线）

## 1. 问题

生产 ECS 上，`harness-platform.service` 以普通用户 `harness` 运行，但带了 `SupplementaryGroups=docker`。能访问 `/var/run/docker.sock` 就等于 root：

```
docker run --rm --privileged --pid host -v /:/host <任意镜像> chroot /host
```

所以平台进程只要出现一个远程代码执行漏洞（依赖库、请求解析、PDF 导出链路等），攻击者就能拿到整台机器的 root：改 Caddy、读所有账号数据、植入后门、关掉审计、清日志。

代码里自己也写明了这一点：`src/platform/workers.ts` 的 `quota()` 注释写着 “Docker access already amounts to root on this host”，并且确实用了 `--privileged --pid host nsenter` 在宿主机上挂 loop 镜像。

## 2. 目标

拆分后，平台被攻破时：

| | 拆分前 | 拆分后 |
|---|---|---|
| 拿到宿主机 root | 能 | 不能 |
| 改 Caddy、SSH、防火墙、systemd | 能 | 不能 |
| 启动任意镜像或特权容器、挂载宿主机目录 | 能 | 不能 |
| 读平台数据库、master.key、账号会话 | 能 | 仍然能（平台本来就要用这些） |
| 启动或停止某个账号的标准容器 | 能 | 能（只能用固定参数） |

注意：拆分的作用是把「平台漏洞」和「整台机器失守」隔开，不能让平台被攻破变得无害。账号数据的保护还要靠平台代码本身和 master.key 的管理。

## 3. 平台现在调用 Docker 的地方（全部）

| 位置 | 操作 | 需要的权限 |
|---|---|---|
| `worker-network.ts` `ensureWorkerNetwork` / `removeWorkerNetwork` | `docker network inspect/create/rm`，每个账号一个专用网桥 | Docker |
| `workers.ts` `quota()` | `docker run --privileged --pid host nsenter`，在宿主机上创建并挂载 ext4 配额镜像 | 宿主机 root |
| `workers.ts` `prepare()` | 以 root 运行一次性容器，把实例目录 chown 给账号 UID，安装 settings | Docker + CHOWN |
| `workers.ts` `start()` | `docker run` 启动账号容器，读 stdout 拿 `dsh web` token；`docker port` 拿端口 | Docker |
| `workers.ts` `stop()` / `restart()` / `disable()` / `close()` | `docker stop` | Docker |
| `web-pdf.ts` `dockerPdfRenderer` | `docker run` 启动 Chromium 沙箱导出 PDF；超时后 `docker rm -f` | Docker |

另外还有：
- `worker-users.json`（账号到 UID 的映射）由平台自己写。
- 镜像名、配额大小等配置来自 `/etc/harness-sync/platform.json`，这个文件的属主是 `harness`，平台自己就能改。

## 4. 设计：root 辅助进程 `harness-worker-helper`

### 4.1 进程和通信

- 新增 `harness-worker-helper.service`，以 root 运行，只监听 Unix socket `/run/harness-worker-helper.sock`。
  - socket 属主 `root:harness`，权限 `0660`。
  - 每个连接用 `SO_PEERCRED` 再校验一次对端 UID 必须是 `harness`。
  - 不开任何 TCP 端口。
- 协议：每行一个 JSON 请求，一个 JSON 响应。请求大小上限 64 KiB；PDF 的输出单独走流。
- `harness-platform.service` 删掉 `SupplementaryGroups=docker`，同时加上：
  - `ProtectSystem=strict`
  - `ReadWritePaths=/var/lib/harness-sync`
  - `PrivateDevices=yes`
  - `CapabilityBoundingSet=`（清空）
- 辅助进程自己的加固：
  - `NoNewPrivileges=yes`
  - `ProtectHome=yes`
  - `PrivateTmp=yes`
  - `RestrictAddressFamilies=AF_UNIX`。它要通过 docker.sock 调 Docker，所以只放开 AF_UNIX。

### 4.2 关键原则

1. **参数全部由辅助进程自己拼。** 平台只能传「账号 ID」和少量白名单字段。镜像、挂载路径、安全参数、资源上限、seccomp 配置一律从辅助进程自己的配置文件读取。
2. **辅助进程配置归 root 所有。** 新建 `/etc/harness-worker-helper/config.json`，属主 `root:root`、权限 `0600`，内容包括：
   - 镜像（按 digest 锁定，不用 tag）
   - 数据目录、配额大小、资源上限
   - seccomp 配置路径、plugin 和 worker.js 的路径
   - UID 范围

   平台的 `platform.json` 不再决定这些值。
3. **账号 ID 严格校验**：必须是 UUID 正则，并且在平台数据库的 `accounts` 表里存在。辅助进程以只读方式打开 `platform.sqlite` 来核对。
4. **UID 由辅助进程分配。**
   - `worker-users.json` 迁移到 `/var/lib/harness-worker-helper/users.json`，root 所有。
   - UID 固定落在 `200001` 到 `299999` 之间。
   - 平台不能把某个账号指到别的 UID 上，比如 0 或者另一个账号的 UID。
5. **只认带标签的容器。** 辅助进程启动的每个容器都打上 `io.harness-sync.account=<id>` 标签。stop 和 rm 只对带这个标签、名字匹配的容器生效，平台无法借它停掉别的容器。
6. **审计。** 每个请求都记一行 journald 日志（操作、账号 ID、结果），平台没有权限修改。

### 4.3 接口

| 请求 | 参数 | 辅助进程做什么 | 返回 |
|---|---|---|---|
| `network.ensure` | `account` | 创建或校验专用网桥；参数与现在 `ensureWorkerNetwork` 相同 | `{name, gateway}` |
| `network.remove` | `account` | 只删除带本账号标签的网桥 | `ok` |
| `instance.prepare` | `account` | ① 分配或读取 UID；② 创建并挂载配额镜像（原 `quota()`，改成宿主机上直接执行，不再需要特权容器）；③ chown 实例目录；④ 从 `/var/lib/harness-sync/worker-settings/<account>.json` 读取设置并安装进实例。读取时校验大小 ≤ 64 KiB、是合法 JSON、是普通文件且不是符号链接 | `{uid}` |
| `worker.start` | `account`、`env`（只允许现有白名单键：`HARNESS_PUBLIC_URL`、`HARNESS_INTERNAL_PORT` 等，值只做长度和字符校验） | 用固定参数 `docker run`；从 stdout 里取 `dsh web` token；`docker port` 取端口 | `{port, token}` |
| `worker.stop` | `account` | `docker stop` 本账号的容器 | `ok` |
| `pdf.render` | `url`（只允许 http/https，长度 ≤ 4096） | 用固定参数启动 Chromium 沙箱，把 PDF 流式返回给平台；超时自动 `rm -f` | PDF 字节流 |

接口里**不存在**「任意 docker 参数」「任意镜像」「任意挂载路径」，也不存在 exec 进容器。

### 4.4 平台端代码改动

- 新增 `src/platform/worker-helper-client.ts`：连接 socket，提供上表 6 个方法。
- `worker-network.ts`、`workers.ts`、`web-pdf.ts` 里的 `run('docker', …)` 和 `spawn('docker', …)` 全部改为调用这个 client。
- 删除平台里的 `QUOTA_SCRIPT`、`prepare()` 脚本和 UID 分配逻辑，挪到辅助进程。
- 本地开发（macOS / Docker Desktop）继续支持直接调 Docker：用配置项 `workerBackend: "docker" | "helper"` 切换，生产固定为 `helper`。

### 4.5 新增文件

- `src/worker-helper.ts`：辅助进程本体，用 Node，不引入额外依赖，打包成 `packages/server/dist/worker-helper.js`。
- `deploy/open-source/harness-worker-helper.service`
- `deploy/open-source/harness-worker-helper.json.example`
- 测试文件：`test/worker-helper.test.ts`

## 5. 迁移步骤（生产）

需要停一次服务，大约 5 分钟。

1. 建 ECS 快照。
2. 部署新版服务端 `packages/server/dist/`（包含 `worker-helper.js`），写好 `/etc/harness-worker-helper/config.json`，镜像按 digest 锁定。
3. `systemctl stop harness-platform`。辅助进程启动前，要先确认所有账号容器都已经干净停止。上次 alpha.24 迁移时容器被强杀，留下过一个死锁文件，这次不能重演。
4. 把 `worker-users.json` 迁移到辅助进程的目录，属主改为 root。
5. 安装并启动 `harness-worker-helper.service`。
6. 修改 `harness-platform.service`：删掉 `SupplementaryGroups=docker`，加上 4.1 里的加固项，然后 `daemon-reload`。
7. `platform.json` 加上 `"workerHelper": "/run/harness-worker-helper/socket"`。它仍由 harness 以 0600 持有（平台读取时要求 0600）；拆分后镜像等字段不再生效，平台改它也扩大不了权限。
8. 启动平台，验证：
   - 平台进程的 groups 里没有 docker：`grep Groups /proc/<pid>/status`
   - 以 harness 用户执行 `docker ps` 被拒绝
   - 账号容器能正常启动

## 6. 测试

**单元和集成测试**
- 6 个接口各自的正常路径。
- 拒绝场景：
  - 非 UUID 账号、数据库里不存在的账号
  - 非白名单 env 键、带换行或超长的值
  - settings 文件是符号链接或超出大小
  - `pdf.render` 传 `file://` 地址
  - 非 harness UID 连接 socket
  - stop 一个没有账号标签的容器
- 回归测试：容器的安全参数（`--user`、`--cap-drop=ALL`、`no-new-privileges`、seccomp、资源上限、网桥 `enable_icc=false`）与拆分前完全一致。

**攻击验证（在测试机或快照克隆机上做）**
- 以 `harness` 用户身份尝试 `docker run --privileged`，预期被拒绝。
- 直接往 socket 发构造请求，尝试挂载 `/`、换镜像、拿 UID 0，预期全部被拒绝。

**全端验收**

这一项影响所有云端工作区的启动，每个端都要实测：
- 云端：新账号首次启动工作区，已有账号重启工作区，停用账号。
- Web：登录 → 进入工作区 → 新建会话 → PDF 导出。
- 本地 Mac App 和 Windows App：配对后同步与远程会话正常。
- iOS、Android：登录、查看工作区状态、远程会话、推送。

## 7. 风险与回退

- **风险：辅助进程本身有漏洞。** 它以 root 运行，所以必须保持很小（目标 < 400 行），不依赖任何第三方包，只走 Unix socket。
- **风险：PDF 输出流比较大。** 流式传输时要设上限（沿用 `MAX_PDF_BYTES`），超过就断开。
- **回退**：恢复旧的 `harness-platform.service`（带 docker 组）和旧版 `dist/`，`systemctl restart`；数据目录不变。最坏情况回滚快照。

## 8. 工作量估计

- 辅助进程、client 和测试：约 1.5–2 天。
- 生产迁移加全端验收：约半天。

## 9. 同时可以顺带处理的小项

- `platform.json` 现在归 `harness` 所有，平台可以自己改镜像名。拆分后改由辅助进程的配置决定，这个问题随之消失。
- 宿主机 SSH 现在是 `PermitRootLogin yes`（只允许密钥登录）。可以改成 `prohibit-password`，或者新建一个运维用户再用 sudo。这个和本方案无关，可以单独做。

## 10. 实施记录（2026-12-01）

- 新增 `src/worker-helper.ts`（辅助进程）、`src/platform/helper-workers.ts`（平台端）、`src/platform/worker-helper-protocol.ts`（协议）。
- `src/platform/workers.ts` 抽出 `workerRunArgs`、`webToken`、`validWorkspacePath`，两种模式共用同一套容器参数。
- 与方案的差异：
  - 设置文件不走文件路径，而是放在请求里经 stdin 写入实例，避免平台用符号链接让 root 读任意文件。
  - 实例目录、配额镜像和 UID 表都挪到辅助进程自己的 `dataDir`（root 0700），平台无法用符号链接重定向。
  - 不在辅助进程里核对账号数据库：被攻破的平台本来就能伪造数据库，核对没有意义；只校验账号 ID 格式，UID 上限为 299999。
  - 容器生命周期绑定在平台的连接上：平台断开，辅助进程就停掉对应容器，与原来 systemd 连带停止容器的行为一致。
- 测试：`test/worker-helper.test.mjs`，用假 docker 验证参数固定、UID 分配、拒绝越界请求、断开即停，以及平台端完整走通。全量 `npm test` 通过。
- 未验证：真实 Linux + Docker 上的端到端运行（配额挂载、systemd 加固项与 nsenter 的配合），需要在部署前于测试机或生产停机窗口内验证。
- 已知遗留：PDF 导出容器使用默认 `bridge` 网络，不受账号网桥防火墙约束，开启 PDF 前需补上元数据等地址的限制。生产目前未开启 PDF。
