# dsh-server

[中文](README.md) | **English**

A self-hosted drive and conversation-handoff service for DeepSeek Harness: a multi-account platform, an isolated cloud workspace per account, and a DSH plugin. Conversations hand off between your Mac, the cloud and your phone, while drive, skills and sessions stay in sync. This is a community project, not an official DeepSeek Harness project.

## Two editions, one set of clients

| | Open source (self-hosted) | Hosted (Harness Cloud) |
| --- | --- | --- |
| Server | `dsh-server` from this repository, on your own Linux server | [harness.chatreg.online](https://harness.chatreg.online), operated by us |
| Code | Fully public, MIT licensed | Same feature code as the open-source edition; our operations, security monitoring and backup setup are not published |
| Accounts and data | Managed by you | Managed by us; accounts are issued by an administrator |
| Operations | You deploy, upgrade and back up | We handle upgrades, security monitoring and backups |

**One plugin, one app.** The Mac desktop plugin [`dsh-server-plugin`](https://www.npmjs.com/package/dsh-server-plugin) and the Android app work with both editions; there is nothing separate to install. In the plugin's drive settings (网盘设置) or on the app's sign-in screen, choose Hosted or Self-hosted and enter the server address. A self-hosted server needs an HTTPS address with a certificate from a public CA.

```sh
dsh plugin add dsh-server-plugin
```

## Repository layout

The repository holds two packages that share the sources under `src/` and one version number:

| Package | Directory | Purpose |
| --- | --- | --- |
| `dsh-server-plugin` | `packages/plugin` | Plugin for Harness on the Mac and in the cloud: drive, execution location switching, device pairing. Published on npm |
| `dsh-server` | `packages/server` | Server platform: accounts, drive storage, per-account cloud containers, conversation handoff. For deployment; not published to npm |

`npm run build` builds both packages; `npm run pack:plugin` and `npm run pack:server` produce their archives.

`dsh-server-plugin` gives DeepSeek Harness a two-way synced workspace. Harness on the Mac and on a Linux cloud host reuse Harness's own workspaces, conversations and web UI. A standalone backend manages accounts, the drive, cloud Harness instances and conversation handoff. Phone and computer use the same web address, and each account has its own drive, workspaces and sessions.

The mobile app signs in, receives live events, approves actions and switches execution location through a public API. See [Mobile API v1](docs/mobile-api.md) (Chinese).

## Build and runtime versions

The Mac desktop app and the Docker image both use DeepSeek Harness `0.2.2-rc.5`. On the Mac, check with `dsh --version` from the CLI bundled with the app; the Dockerfile pins the same version. When upgrading Harness, update the plugin manifest, the image and the two-sided session regression tests together.

With Node.js 24.9 or later, in a fresh checkout of this repository:

```sh
npm ci
npm run build
```

The sync engine lives in `src/sync/` and the build script is `build.mjs`. The session-rename plugin ships with the repository; build tools install from the lockfile.

## Using it in Harness

- The 网盘 (Drive) sidebar browses, searches, uploads and downloads files. Clicking a file previews it in Harness's right pane; drag the divider to resize, and on narrow screens it opens full width. 网盘设置 (Drive settings) manages the sync folder, server address, account pairing and connection test. Workspaces on the Mac and in the cloud map to the same drive space; the drive is independent of conversation sync.
- The right pane previews PDF, Word (`.doc`, `.docx`), Excel (`.xls`, `.xlsx`), PowerPoint (`.ppt`, `.pptx`) and HTML. Office files preview in print layout, and the original stays available for download. The Mac needs LibreOffice installed; the cloud image includes it. HTML previews support static content and inline styles.
- Open a conversation in a synced workspace and choose Local (本机), Cloud (云端) or Cloud + local (云+端) next to the input box. New conversations on the Mac run locally by default; new ones in the cloud web UI run in the cloud.
- With Local, the cloud web UI can open the conversation and send messages, which the online Mac executes. With Cloud, what you send from the Mac runs on the Linux Harness. Synced history is appended to the same conversation, and both sides list it in their workspace.
- With Cloud + local, a message runs on whichever side sent it. On shutdown or when switching location, the other side continues from saved history and files. After a sudden disconnect, the other side retries the interrupted input once the lease expires. If both sides progressed while offline, one copy is kept as an "offline branch" after reconnecting.
- When the same conversation is open on both sides, the execution location decides where tasks run. The other side shows the current message, the reply being generated, tools and this turn's background tasks live. Live progress can be collapsed to just the current message and run state, and the synced conversation replaces it when it arrives. When approval is needed, either side can answer; the first answer the server records wins.
- "Branch from here" (从这里新开分支) in the location menu copies the existing history. A branch can have its own execution location and an opening message. Local conversations outside the sync folder stay on the Mac.

## Install and pair

1. In the desktop app, open Plugins → Add plugin, enter the absolute path of the archive from `npm run pack:plugin` (`dsh-server-plugin-<version>.tgz`), or run `dsh plugin add dsh-server-plugin`, then enable it.
2. On the Mac, open 网盘 → 网盘设置 and choose the hosted service (Harness 托管服务) or your own server (自建服务). The hosted option links straight to the [harness.chatreg.online sign-in page](https://harness.chatreg.online/account/login); for your own server, enter its address. To bind this device, choose a local sync folder and click 网页登录并授权 (sign in on the web and authorize). You can list skill folders to share in the sync options.
3. Sign in in the browser with the account an administrator gave you. If two-factor sign-in is on, enter the TOTP code, then the pairing code Harness shows, and authorize. Harness connects when you return. Older servers still pair through `local.json` as they support.
4. After pairing, click 测试连接 (Test connection) in drive settings to check the saved device credential and drive permissions. To sync workspace conversations, add the sync folder as a Harness workspace.

Once paired, settings show 已配对 (Paired), and the connection test uses the saved device credential. Use 更换配对 (Change pairing) to move to another account or sync folder. The device credential is valid for 30 days and can be renewed here. Restart Harness after replacing a pairing. The device settings keep the device credential; the web password is used only for pairing.

After signing in on the web, click 打开云端工作区 (Open cloud workspace). The server starts a Linux Harness for that account using the account's own instance directory. Switching a Mac conversation to the cloud also starts the instance. Messages that arrive while the cloud instance starts are queued and run once it is ready. In the cloud, 网盘设置 → 账号与配对 leads back to the account page for sign-ins, devices and two-factor settings.

Platform-managed web workspaces use the platform account. On first entry in the cloud, configured models work directly; if none is configured, open the account's model settings from 配置模型 in the input bar. 更多 → 平台账号 at the bottom of the sidebar manages devices, sign-ins and two-factor settings.

## Deploy the backend

Build on a host with Docker and Node.js 24.9 or later. Dependencies install inside the project directory. The service uses SQLite, a file directory and Docker; it does not need Company OS, PostgreSQL or Nextcloud.

```bash
npm ci
npm run pack:plugin
docker build -t harness-runtime:0.2.2-rc.5-tools .
```

Create a JSON config with mode `0600`. The example below lets Docker containers reach the backend through the host. In production, publish it behind an HTTPS reverse proxy and firewall the HTTP port so only the proxy and the internal Docker networks reach it. The proxy must keep the original host name and WebSocket upgrades, and allow streaming responses.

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

Create an account and start the service with the same config. Set the initial password through Bash's hidden input; it needs at least 12 characters. Each data directory is managed by one backend process.

```bash
export HARNESS_PLATFORM_CONFIG=/srv/harness/platform.json
read -rs -p 'Initial password ' platform_password
printf '\n'
printf '%s\n' "$platform_password" | node packages/server/dist/platform.js add-user user@example.com
unset platform_password
node packages/server/dist/platform.js
```

The open-source platform runs on a public HTTPS address. Deployments use multi-account mode by default, where the platform starts a separate Harness container per account. For Caddy, Tailscale Serve and systemd setup, see the [multi-account deployment guide](deploy/open-source/README.md) (Chinese).

For personal use there is a single-account Compose mode: the platform connects to a fixed Harness container, and the account, files and conversations live in named volumes. The first start sets the password through a one-time link. See the [single-account deployment guide](deploy/single/README.md) (Chinese).

The platform serves a public `GET /api/v1/capabilities`. On connect, the plugin reads the server version, the minimum plugin version, features and sign-in methods, and shows entries accordingly. Servers that declare `browserPairing` prefer browser authorization. Existing device credentials keep working, and older servers keep their pairing methods.

Each account configures models and API credentials in its own cloud Harness; the Mac uses its own model configuration. Administrators can also set an optional `profile` directory in the server config whose `cordis.patch.yml` supplies shared model configuration to instances. That directory is mounted read-only into every instance, so put only content every account may see there. Stopping the platform stops its cloud instances; conversations, files and instance configuration stay in `dataDir`, and the platform restarts enabled instances when it comes back.

The cloud web UI offers `/rename <new title>`, and you can also ask the agent to rename the current conversation. Both use Harness's title service, and a manually set title stays fixed. The platform installs the bundled rename plugin into each account's `web` profile automatically and keeps existing installs.

### Web search in the cloud

With Qwen Token Plan in the Beijing region, enable the Qwen search provider in the account's `home/cloud.patch.yml`. It reads the existing `QWEN_TOKEN_PLAN_API_KEY` from the account's Harness credential service and calls `web_search` on the Alibaba Cloud Responses API with `qwen3.8-flash`, using Token Plan quota. Chat models and existing credentials work as before.

```yaml
- id: web
  config:
    searchProvider: qwen-token-plan-search
- insert:
    - id: qwen-token-plan-search
      name: dsh-server-plugin/qwen-search
```

### Tools in the cloud image

Tools come from the Docker image each time an instance is created; account data and workspaces are mounted from the host. Software installed into the container's writable layer or `/tmp` disappears with the container.

| Work | Image tools |
| --- | --- |
| Writing and running scripts | `python3`, `python`, `python3 -m venv`, plus Node.js 24, npm and pnpm |
| Producing and checking PDFs | WeasyPrint lays out HTML/CSS as PDF, ReportLab generates from Python, Poppler extracts text, checks fonts, merges and renders pages; Noto CJK fonts included |
| Producing and previewing slides | Pandoc turns Markdown into editable PPTX; LibreOffice opens and converts PPT/PPTX and also previews Word and Excel |
| Browser and general commands | Chromium and its system dependencies, curl, jq, ripgrep, zip, unzip and Git |

Projects record versions of specialised libraries such as pdf-lib or python-pptx in `package-lock.json` or a Python requirements file and rebuild them on whichever side uses them. Account-bound tools and credentials (Feishu, Tencent Meeting and so on) are managed by each deployment.

Static reports can run `weasyprint report.html report.pdf` directly. If Docker's default rules stop Chromium's sandbox from creating namespaces, enable `chromiumSeccompProfile` on a platform that runs as a non-root user. It names the absolute path of a JSON profile on the Docker host and turns on `no-new-privileges` for cloud containers.

Generate the browser profile from the [Moby default seccomp profile](https://github.com/moby/profiles/tree/seccomp/v0.3.0/seccomp) matching your Docker version. On arm64 and amd64 the script only appends the user, process and network namespace rules Chromium needs and keeps everything else. It has been tested on Docker Engine 29.8.2 arm64.

```bash
node scripts/chromium-seccomp.mjs docker-default.json > chromium-seccomp.json
bash test/chromium-sandbox.sh "$PWD/chromium-seccomp.json"
```

Once the test passes, put the generated file's absolute path in `chromiumSeccompProfile` in the platform config and restart the platform to recreate cloud containers; this enables the `web_to_pdf` tool in cloud conversations. In a shared-workspace conversation you can say, for example, "export https://example.com/ as page.pdf". The result is written to the shared folder and syncs through the drive. File names must end in `.pdf`, and existing files are kept. Read-only sessions cannot export.

The tool runs Chromium in a separate non-root container with a sandbox and a read-only root file system; the browser mounts neither shared folders nor account credentials. It reaches HTTP or HTTPS pages on standard ports through public IPv4 DNS and a proxy, and blocks private addresses and redirects to them. Each PDF is capped at 16 MiB. Bash in Harness conversations keeps using the existing file sandbox.

## Data and upgrades

- Mac and cloud use the same Harness version. Older versions cannot read required session events written by newer ones, such as `team/mode`. To upgrade, back up `dataDir` first, then update the image config and restart; existing sessions load from their instance directories.
- The standalone server gives each account a new drive and session database. Existing Company OS integrations keep their pairing. To move to the standalone server, back up the original workspace and keep the original data directory, then copy the files you need into the workspace you will re-pair. The old service's conversation sync database and pairing credentials migrate separately.
- The plugin package was renamed from `dsh-company-os-sync` to `dsh-server-plugin`. Cloud accounts remove the old plugin and install the new one automatically when they start; on the Mac, uninstall the old plugin from the plugins page and install the new one. Device settings file names and folder state formats are unchanged, so existing pairings keep working. When switching servers for the first time, use a new local sync folder; an existing folder's sync state is checked against its original account and space.
- Files upload in chunks, up to 4 GiB each. On concurrent edits the sync engine keeps a conflict copy. Content of the listed skill folders syncs with conversation handoff; skills and attachments each have an 8 MiB per-transfer limit, and a conversation sync request is capped at 24 MiB in total.
- Handoff restores the saved Harness session, tool results and workspace files. Running local GUI or shell processes stay on the original machine.

## Development and testing

Milestones, test results and known gaps are in [development and testing notes](docs/development-testing.md) (Chinese).

```bash
npm test
npm run pack:plugin
node test/native-smoke.mjs
node test/web-smoke.mjs
bash test/runtime-tools.sh harness-runtime:0.2.2-rc.5-tools
SYNC_TEAM_HISTORY=1 SYNC_STANDALONE_DRIVE=1 SYNC_CLOUD_IMAGE=harness-runtime:0.2.2-rc.5-tools node test/sync-e2e.mjs
SYNC_CLOUD_IMAGE=harness-runtime:0.2.2-rc.5-tools node test/platform-e2e.mjs
```

`sync-e2e.mjs` runs two real Harness processes with a deterministic model and covers file and skill sync, execution location switching, offline branches, disconnect retries, handoff and approvals from both sides. Point `DSH_CLI` at a local Harness CLI if needed. With both sides on 0.2.2-rc.5, `SYNC_TEAM_HISTORY=1` checks that the cloud re-reads a copy containing team-mode events from disk. `SYNC_UI=1` checks the drive preview pane and both UIs, and adding `SYNC_OFFICE_PREVIEW=1` tests old and new Office formats. On a Mac, `SYNC_DESKTOP` names the desktop app's executable.

`platform-e2e.mjs` signs two accounts in from one web address, starts a Docker instance for each, and checks task execution and data isolation. On a Mac, add `SYNC_PLATFORM_MAC=1` to also accept pairing, two-way file sync, conversation handoff and task recovery after a server restart. Before browser tests, install a browser with `npx playwright install chromium`, or point `SYNC_BROWSER` at a local Chromium-based browser. Tests use temporary data directories and models, so no real accounts or model credentials are needed.

## License

[MIT](LICENSE). Bundled third-party components such as the PDF renderer keep their own license files.
