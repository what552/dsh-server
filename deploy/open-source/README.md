# 单机 Linux 部署

平台运行于 Linux Docker Engine 主机。为服务创建专用用户 harness 和 0700 的数据目录，以 0600 保存该用户拥有的配置。平台本身不持有 Docker 权限：账号容器由以 root 运行的 harness-worker-helper 启动（见下文「Docker 权限拆分」）。使用专用服务器。安装 Node.js 24.9 或更新版本，检出仓库到 /opt/harness-sync，运行 npm ci、npm run build 和 npm pack。按根 README 构建固定版本的账号镜像。按实际可执行文件位置调整 systemd 的 ExecStart。

设置 host 为 127.0.0.1，port 为 4319，internalPort 为 4320，publicUrl 为实际 HTTPS 地址，trustedProxies 默认为仅信任 127.0.0.1。Linux 每个账号独立创建 IPv4 网桥，平台只绑定该账号的网桥网关。Docker Desktop 在回环地址监听独立端口，仅供本机开发。账号停用后由平台收回实例及其网络。

## Docker 权限拆分

能访问 Docker 就等于宿主机 root，所以平台不再加入 docker 组。安装 `harness-worker-helper.service`：它以 root 运行，是宿主机上唯一调用 Docker 的进程，只在 `/run/harness-worker-helper/socket` 上接受平台用户组的连接，而且只接受固定的几种请求：

- 创建或删除某个账号的网桥
- 启动或停止某个账号的标准容器（含配额挂载和实例目录准备）
- 在 Chromium 沙箱里导出 PDF

镜像、挂载、UID、安全参数和资源上限都来自助手自己的配置 `/etc/harness-worker-helper/config.json`（root 所有，0600；示例见 `harness-worker-helper.json.example`），请求里只有账号标识和该账号的设置文件。镜像建议写成 `docker image inspect --format '{{.Id}}'` 得到的镜像 ID，避免标签被替换。`socketGid` 填平台服务用户组的 GID。

助手把实例目录、配额镜像和账号 UID 表放在自己的 `dataDir`（例如 `/var/lib/harness-worker`，root 0700），平台无法改写或用符号链接把它们指到别处。平台关闭与助手的连接时，对应账号容器随之停止。

助手配置的 `seccompProfile` 指向随附的 `worker-seccomp.json`：它就是 Docker 默认的 seccomp 配置，只多了 `SECCOMP_FILTER_FLAG_LOG`，被拒绝的系统调用会写入内核审计日志（type=SECCOMP），主机监控据此对账号容器里的 mount、unshare、setns、加载内核模块等逃逸手法实时报警。

平台的 `platform.json` 设置 `"workerHelper": "/run/harness-worker-helper/socket"`，此时 `image`、`plugin`、`profile`、`limits`、`separateWorkerUsers` 和 `instanceQuotaMiB` 不再生效；设置 `chromiumSeccompProfile` 只表示开启 PDF 导出，实际渲染用助手配置里的路径。`platform.json` 仍由平台用户以 0600 持有：其中已不再有能扩大宿主机权限的字段。

平台被攻破时，攻击者仍能读取平台数据库、主密钥和各账号经平台转发的数据，但拿不到宿主机 root，也无法启动其他镜像、特权容器或挂载宿主机目录。

## HTTPS 入口

公网使用随附 Caddyfile。设置 HARNESS_DOMAIN，确保域名解析正确，允许公网访问 TCP 443 以完成 TLS-ALPN 证书验证。Caddy 默认保留 Host 并处理 WebSocket，流式响应立即刷新，单次上传请求最大 32 MiB。[Caddy 反向代理](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy) · [请求大小限制](https://caddyserver.com/docs/caddyfile/directives/request_body)

### 账号容器使用独立的系统用户

Linux 上默认开启（`platform.json` 的 `separateWorkerUsers`，默认为 true）。每个账号的容器以独立的 UID 运行（从 200001 起，记录在数据目录的 `worker-users.json`），不再与平台服务用户相同。即使有人从某个账号的容器逃逸出来，得到的也只是一个只拥有该账号实例目录的陌生用户，读不到主密钥、账号数据库和其他账号的数据。

每次启动账号容器前，平台会用工作镜像运行一个无网络、只保留 CHOWN、DAC_OVERRIDE、FOWNER 权限的一次性 root 容器，把实例目录交给该账号的 UID，并装入平台准备的设置文件。平台自己保留一份设置副本，位于数据目录的 `worker-settings/`。从旧版本升级时，首次启动会把现有实例目录整体改为新 UID，目录越大耗时越长。之后平台无法再直接读取实例目录，需要检查时请用 root。

### 账号磁盘配额

在 `platform.json` 设置 `"instanceQuotaMiB": 5120` 后，每个账号的实例目录改为挂载一个 5 GiB 的 ext4 镜像（`instance-images/<账号>.img`，按实际写入占用磁盘），写满后只有该账号写入失败，不会占满整台服务器。需要同时开启独立 UID。

每次启动账号容器前，执行固定脚本挂载配额镜像：已挂载则跳过；首次启用时创建镜像，把原有实例目录复制进去，原目录移到 `instance-backups/<账号>-before-quota`。使用 worker helper 时由助手直接进入宿主机挂载命名空间执行；平台直连 Docker 的旧模式则用一个特权、无网络的一次性容器执行。

挂载不写入 fstab。服务器重启后，账号下次启动时会自动重新挂载；在此之前实例目录是空的底层目录，不要手动往里写东西。扩容时停掉该账号容器，以 root 执行 `umount`、`truncate -s` 和 `resize2fs`。

### 云端工作区使用独立子域名（推荐）

默认情况下，云端工作区和账号页面共用同一个域名。工作区里运行着 Agent，一旦被提示词注入攻破，它返回的网页就会带着账号登录状态运行。设置 `workspaceDomain` 后，每个账号的工作区改由 `w-<随机标识>.<域名>` 提供：工作区页面拿不到账号 Cookie，平台也拒绝从工作区地址调用设备、配对、凭据、网盘和同步接口。

1. 在 DNS 中添加泛解析：主机记录 `*.<HARNESS_DOMAIN 去掉主域后的部分>`，类型 A，指向本机公网 IP。例如 `HARNESS_DOMAIN=harness.example.com` 时添加 `*.harness`。
2. 在 `platform.json` 中设置 `"workspaceDomain"` 为与 `HARNESS_DOMAIN` 相同的值，重启平台。平台首次启动会在数据目录生成 `workspace-host.key`，用于计算各账号的工作区标识，请随数据目录一起备份。
3. 用随附的 `Caddyfile.workspaces` 替换 `Caddyfile`，重载 Caddy。证书按需为每个工作区单独签发，签发前 Caddy 会向平台确认该地址确实已分配，无需泛域名证书和 DNS 密钥。
4. 用户从账号地址打开工作区时，会通过一次性票据跳转到工作区地址；退出账号或被吊销时，工作区地址同时失效。

工作区标识是密钥计算出的随机字符串，不包含账号信息；它们会出现在公开的证书透明日志中，只能看出有多少个工作区。账号登录 Cookie 使用 `__Host-` 前缀，工作区地址无法改写它。

仅在 tailnet 内访问时，可在已登录并允许 HTTPS 的 Tailscale 主机上使用以下命令。publicUrl 设置为 serve status 给出的 HTTPS 地址。[Tailscale Serve](https://tailscale.com/kb/1242/tailscale-serve)

```sh
tailscale serve --bg --https=443 http://127.0.0.1:4319
tailscale serve status
```

## 升级

1. 构建：`npm ci`、`npm test`、`npm run pack:plugin`。
2. 备份 `/opt/harness-sync/dist/`、`harness-plugin.tgz` 和两份配置，以便回滚。
3. 把 `packages/server/dist/*.js` 放进 `/opt/harness-sync/dist/`，插件包覆盖 `/opt/harness-sync/harness-plugin.tgz`，文件名和路径都不变。
4. **只执行一条重启命令**：
   - 换了 `worker-helper.js`（通常每次发版都会）：`systemctl restart harness-worker-helper`。平台依赖助手（`Requires=`、`After=`），systemd 会自动按“停平台 → 停助手 → 启助手 → 启平台”的顺序处理。
   - 只换了平台文件：`systemctl restart harness-platform`。

   不要在重启助手后再手动重启平台：平台刚起来时正在拉起各账号容器，再重启一次会打断这些请求，助手日志会出现 `worker startup timed out`。
5. 平台启动后会重新拉起各账号容器。插件版本变了的账号会在启动时自动重装插件，约需一分钟，日志出现 `对话同步已启动` 即完成。不要直接 `docker restart` 账号容器：平台不认识绕过它重启的容器，该账号的工作区会返回 502，需要重启平台恢复。

## 首页与客户端下载

- **客户端下载**：在 `platform.json` 设置 `"downloadsDir": "/opt/harness-sync/downloads"`，把安卓 App（`.apk`）和插件包（`.tgz`）放进该目录（root 所有、其他用户只读）。`/downloads`（中文）和 `/en/downloads`（英文）不登录也能访问，并列出每个文件的 SHA-256。只有文件名为普通字母、数字、点、横线、下划线的普通文件会被列出。
- **首页**：默认没有首页，未登录访问 `/` 会跳到登录页。要放自己的首页，设置 `"siteDir"` 指向一个目录，放入 `index.html`（中文，对应 `/`）和可选的 `en.html`（英文，对应 `/en`）。只读取这两个文件名，单个文件上限 1 MiB，返回时带与其他页面相同的安全头：不允许外部脚本、样式和图片，只能用内联样式和 `data:` 图片。

## 入站防火墙

公网入口只放行 TCP 443。SSH 仅从 tailscale0 放行，并通过 tailnet 的授权策略限制管理员。4319 仅供本地代理，4320 仅供账号网桥，两个端口均不开放公网。保留已建立连接和本地回环通信；修改远程管理规则之前，从独立的 Tailscale SSH 会话确认仍能登录。IPv6 公网入口也执行相同的入站策略。

## 账号容器与网桥

同时安装 harness-worker-firewall.service。Linux 主机需安装 iproute2、iptables（Docker 使用 iptables 后端）和 Python 3。平台依赖防火墙单元成功启动。worker-firewall.sh 只管理专用网桥的入站规则和转发规则。内部端口允许账号容器访问，其他宿主机服务、元数据和 Tailscale 目的地址均受限。修改内部端口后需重新应用防火墙规则。IPv4-only 网桥不提供 IPv6 转发。

账号容器以服务账号 UID 运行，丢弃全部 Linux capabilities，启用 no-new-privileges。limits.memoryMiB、limits.cpus、limits.pids 控制内存、CPU 和进程上限，默认值分别为 2048、1.5 和 512。交换内存与物理内存合计上限等于配置的内存上限。


## 账号安全

设置 masterKeyFile 为 dataDir 以外的 0600 文件，由平台用户读取。首次部署可用 `umask 077; openssl rand -out /etc/harness-sync/master.key 32` 生成 32 字节二进制密钥。另行备份密钥并限制访问。账号在网页「安全」区选择开启二次验证，并保存一次性恢复码。已经绑定的 Mac 继续使用现有设备凭证。新设备默认用浏览器授权。已开启 TOTP 的账号在浏览器完成二次验证，再用 Harness 显示的配对码确认设备。

管理命令从持有平台配置及 dataDir 权限的本机终端运行。例如 `node packages/server/dist/platform.js audit --account user@example.com --since 7d`。密码重置使用 `node packages/server/dist/platform.js reset-password user@example.com`，新密码经标准输入传入。管理员也可按邮箱运行 disable-user、reset-2fa、revoke-sessions 和 revoke-devices。

## 每日加密备份与恢复

安装 age、OpenSSH、tar 和 btrfs-progs。在备份接收机或离线设备生成 age 密钥。平台主机只保存 age 公钥列表和用于上传的 SSH 身份，私钥留在备份接收机或离线。预先核对并登记 SSH 主机密钥。请另行保管平台配置与 TOTP 主密钥。

启用随附的 harness-backup.timer，每日运行加密备份。backup.env 权限设为 0600。用 Btrfs 时将 dataDir 建成子卷。快照目录在同一 Btrfs 文件系统内、dataDir 以外，保持 0700。备份读原子快照，SQLite 的数据库和 WAL、网盘文件及 Harness 会话会进入同一个归档。使用其他存储时，将 HARNESS_BACKUP_SNAPSHOT 指向独立挂载的只读块级快照，备份脚本会检查挂载属性。

```ini
HARNESS_BACKUP_DATA_DIR=/srv/harness/data
HARNESS_BACKUP_SNAPSHOT_DIR=/srv/harness/snapshots
HARNESS_BACKUP_RECIPIENTS=/etc/harness-sync/backup-recipients.txt
HARNESS_BACKUP_HOST=backup@backup.example.com
HARNESS_BACKUP_REMOTE_DIR=/srv/backup/harness
```

恢复时先在持有私钥的机器用 `age --decrypt -i identity.txt -o restore.tar harness-日期.tar.age` 解密，检查归档内容后解包到新目录。确认账号库和同步库的 SQLite integrity_check 均返回 ok，核对挂载和 UID，再停止旧服务并交换 dataDir。备份中如有旧账号凭证应限制归档访问，恢复后按当时运行环境归位匹配版本的配置、平台主密钥和插件。先用临时恢复目录演练，再操作日常目录。
