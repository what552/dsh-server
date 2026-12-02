# 单账号部署

用带版本的发布包在 Linux Docker 主机上部署。将随附的 `.env.example` 复制为 `.env`，填写已指向这台主机的域名和管理员邮箱。入站放行 TCP 443，Caddy 通过 TLS-ALPN 验证域名并自动续签证书。平台和 Harness 用 Docker 内部网络通信。两者都不挂载 Docker socket。

```sh
cp .env.example .env
docker compose up -d
docker compose logs platform
```

平台第一次启动时输出 60 分钟内有效的初始化链接。打开链接设置至少 12 个字符的密码。完成后在 Mac 的网盘设置中填写同一 HTTPS 地址和同步目录，选择浏览器授权。账号开启 TOTP 后，在网页输入验证码，再用 Harness 显示的配对码确认绑定。模型凭证仍由 Harness 云端的账号配置管理。

也可通过 Compose 覆盖配置首次密码。给 UID 1000 读权限，以只读方式挂载文件，并设定环境变量：

```yaml
services:
  platform:
    environment:
      ADMIN_PASSWORD_FILE: /run/secrets/harness_admin
    volumes:
      - ./admin-password:/run/secrets/harness_admin:ro
```

密码文件只在账号库为空时读取。正常启动后可去掉挂载配置，按下次计划维护窗口生效。管理命令可通过 `docker compose exec platform node platform.js` 调用，例如 `audit --since 7d`。默认多账号配置遵循上级目录的部署说明，单账号部署尝试创建第二个账号时会返回错误。

## Tailscale Serve

如只在 tailnet 内提供服务，设 `HARNESS_DOMAIN` 为完整的 `ts.net` 域名，用 Compose 覆盖 Caddy 的端口与配置文件。以下覆盖文件使用 Docker Compose 2.24.4 或更新版。

```yaml
services:
  caddy:
    ports: !override ["127.0.0.1:8443:80"]
    volumes:
      - ./Caddyfile.tailscale:/etc/caddy/Caddyfile:ro
```

```caddyfile
http://{$HARNESS_DOMAIN} {
  reverse_proxy platform-front:14443
}
```

启动带覆盖配置的 Compose，再运行 `tailscale serve --bg --https=443 http://127.0.0.1:8443`。外部 HTTPS 由 Tailscale 终止。这个例子未把 Tailscale 的转发地址用于登录限流，平台按代理看到的来源限流。 [Tailscale Serve](https://tailscale.com/kb/1242/tailscale-serve)

## 宿主机和容器网络

Harness 以 UID 1000 运行，删除全部 Linux capabilities，禁止提权，并限制 CPU、内存、交换和进程数量。Harness 的 `egress` 网络用于访问模型。Linux 主机先准备 Docker 的 iptables 后端、IPv4 转发及以下过滤规则，再配置模型凭证和启用公网流量。将 `harness` 换成实际传给 `docker compose -p` 的项目名。首次添加或重建网桥时重新执行规则。命令针对该项目 `egress` 网桥，内部平台网络上的同步继续工作。

```sh
project=harness
egress_id=$(docker network inspect "${project}_egress" --format '{{.Id}}')
bridge="br-$(printf %.12s "$egress_id")"
sudo iptables -I INPUT 1 -i "$bridge" -j DROP
sudo iptables -I INPUT 1 -i "$bridge" -m conntrack --ctdir REPLY --ctstate ESTABLISHED -j ACCEPT
sudo iptables -I DOCKER-USER 1 -i "$bridge" -d 169.254.0.0/16 -j DROP
sudo iptables -I DOCKER-USER 1 -i "$bridge" -d 100.64.0.0/10 -j DROP
sudo iptables -t nat -I PREROUTING 1 -i "$bridge" -m addrtype --dst-type LOCAL -j ACCEPT
for addr in $(ip -4 -o addr show | awk '{split($4,a,"/"); print a[1]}'); do
  sudo iptables -I DOCKER-USER 1 -i "$bridge" -m conntrack --ctorigdst "$addr" -j DROP
done
```

Compose 网桥使用 IPv4。如自行开启 IPv6，应同时在 `ip6tables` 的 INPUT 和 FORWARD 链拒绝来自该 egress 网桥的 IPv6，或者补齐等效的 IPv6 策略。公网只保留 Caddy 的 443，平台的 14443、14444 和 Harness 的 3081 均在 Docker 内部。

## 版本、升级及恢复

同一版本的 `-platform` 和 `-harness` 镜像一起发布。Harness 固定为 0.2.2-rc.5，和 Mac 插件当前验证的版本一致。从发布包使用新的镜像版本或更新 `HARNESS_VERSION`，并在升级前做一致性备份：

```sh
docker compose pull
docker compose up -d
```

`platform_data` 包含 SQLite、网盘和同步记录，`platform_security` 保管二次验证主密钥，`instance` 包含 Harness 会话文件、挂载和工作区。备份须覆盖这三个卷。采用同一文件系统的一致性快照或在两个应用容器都停机后归档，参照 [加密备份与恢复](../open-source/README.md#每日加密备份与恢复) 将归档加密并异机保存。回退版本时选择升级前的发布包和三个卷的对应快照，先在临时目录验证再恢复。

## 迁移到多账号

保持相同的 HTTPS 地址。备份并停止单账号服务，将 `platform_data` 和 `instance` 两个命名卷作为只读源挂进旧版本平台镜像，再把一个空目录挂作 `/migration`。也可使用停机后的卷快照。目标的父目录须允许平台 UID 写入：

```sh
docker run --rm --user 1000:1000 \
  --mount type=volume,src=<项目名>_platform_data,dst=/data,readonly \
  --mount type=volume,src=<项目名>_instance,dst=/instance,readonly \
  --mount type=bind,src=/srv/harness,dst=/migration \
  -e HARNESS_DEPLOYMENT_MODE=single \
  <平台镜像:版本> node platform.js migrate single-to-multi /migration/data
```

命令创建新数据目录并保留原始卷。取出 `platform_security` 中的主密钥，按多账号说明独立存放，指定同一 `masterKeyFile`。使用多账号配置和生成的 `dataDir`，首次启动会按现有账号重新创建动态实例。原账号、设备密钥摘要、同步记录和会话沿用。若验收失败，停用该测试目标后恢复原单账号 Compose 和卷。

## 从源码本地验证

仓库标签发布工作流用同一个版本创建两张镜像，并生成写好镜像地址和版本的 Compose 发布包。本地开发可先构建镜像，指定 `HARNESS_IMAGE_PREFIX` 为自己的镜像前缀，两张镜像都使用 `package.json` 中的版本标签。

```sh
version=$(node -p "require('./package.json').version")
docker build -t harness-local-runtime .
docker build -f deploy/single/Dockerfile --target platform -t harness-local-platform:"$version" .
docker build -f deploy/single/Dockerfile --target harness --build-arg RUNTIME_IMAGE=harness-local-runtime -t harness-local-harness:"$version" .
npm ci
npm run pack:plugin
SINGLE_COMPOSE_IMAGE_PREFIX=harness-local node test/single-compose-e2e.mjs
```

同时提供下一版本的一对本地镜像时，设置 `SINGLE_COMPOSE_UPGRADE_VERSION` 可测试换版本。该验收会创建独立容器和命名卷，检查初始化、Mac 配对、文件同步、执行位置切换、数据升级和单账号迁移。
