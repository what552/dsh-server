import type { ServerResponse } from 'node:http';
import { escapeHtml } from './http.js';
import type { Download } from './downloads.js';

const style = `
:root {
  color-scheme:light dark;
  font:15px/1.6 -apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
  --bg:#f4f5f8; --panel:#fff; --ink:#14161c; --muted:#5f6675; --faint:#8a909c; --line:#e3e6ec; --inset:#f3f4f8;
  --blue:#3b5bdb; --blue-hover:#2f4ac0; --blue-soft:#edf1ff; --focus:#8aa4ff; --bad:#b4232f; --bad-bg:#fff1f2;
  --ok:#14804a; --shadow:0 1px 2px #14161c0a,0 8px 28px #14161c0d;
  color:var(--ink); background:var(--bg);
}
@media(prefers-color-scheme:dark) {
  :root {--bg:#111318;--panel:#1b1e25;--ink:#f2f3f6;--muted:#a9afbb;--faint:#7d8390;--line:#2e323b;--inset:#242831;
    --blue:#5c7cfa;--blue-hover:#728ffc;--blue-soft:#232b45;--focus:#9fb4ff;--bad:#ffb3bb;--bad-bg:#3a2329;--ok:#5fd39a;
    --shadow:0 1px 2px #0006,0 10px 30px #0005}
}
* {box-sizing:border-box}
body {margin:0;min-height:100dvh;
  background:radial-gradient(1100px 520px at 85% -10%,color-mix(in srgb,var(--blue) 9%,transparent),transparent 70%),var(--bg)}
a {color:var(--blue)}
header {position:sticky;top:0;z-index:2;border-bottom:1px solid var(--line);background:color-mix(in srgb,var(--panel) 86%,transparent);backdrop-filter:blur(12px)}
.bar {max-width:1040px;margin:auto;padding:0 28px;min-height:60px;display:flex;align-items:center;gap:12px}
.brand {display:flex;align-items:center;gap:10px;font-size:18px;font-weight:700;letter-spacing:-.03em;color:var(--ink);text-decoration:none}
.logo {width:30px;height:30px;flex:none}
.context {padding-inline-start:12px;border-inline-start:1px solid var(--line);color:var(--muted);font-size:13px}
main {width:min(440px,calc(100% - 32px));margin:clamp(32px,8vh,84px) auto 56px;background:var(--panel);
  border:1px solid var(--line);border-radius:18px;padding:34px;box-shadow:var(--shadow);overflow-wrap:anywhere}
main.wide {width:min(780px,calc(100% - 32px));margin-top:40px}
h1,h2,h3,p,form {margin:0}
h1 {font-size:26px;line-height:1.3;letter-spacing:-.03em;font-weight:680;margin-bottom:8px}
h2 {font-size:16px;line-height:1.4;margin-bottom:12px;font-weight:640}
h3 {font-size:17px;line-height:1.35;font-weight:650;letter-spacing:-.01em}
p,small {color:var(--muted)}
p {margin-bottom:18px}
label {display:grid;gap:7px;font-size:14px;font-weight:560;margin-bottom:16px}
input,select,button,.action {font:inherit;min-height:44px;border:1px solid var(--line);border-radius:10px;color:var(--ink);background:var(--panel)}
input,select {width:100%;min-width:0;font-size:16px;padding:10px 13px;transition:border-color .15s,box-shadow .15s}
input:hover,select:hover {border-color:color-mix(in srgb,var(--muted) 45%,var(--line))}
input:focus {outline:none;border-color:var(--blue);box-shadow:0 0 0 4px color-mix(in srgb,var(--blue) 18%,transparent)}
input[inputmode=numeric],input[autocomplete=one-time-code] {font-variant-numeric:tabular-nums;letter-spacing:.16em}
input::placeholder {color:var(--faint);letter-spacing:normal;font-size:15px}
button,.action {display:inline-flex;align-items:center;justify-content:center;gap:8px;padding:9px 18px;
  font-size:14px;font-weight:600;text-decoration:none;cursor:pointer;transition:background .15s,border-color .15s,transform .05s}
button:active,.action:active {transform:translateY(1px)}
button:hover,.action:hover,summary:hover {background:var(--inset)}
main:not(.wide) form button,.primary {background:var(--blue);border-color:var(--blue);color:white;box-shadow:0 1px 2px #14161c1f,inset 0 1px 0 #ffffff26}
main:not(.wide) form button:hover,.primary:hover {background:var(--blue-hover);border-color:var(--blue-hover)}
main:not(.wide) form button,main:not(.wide)>.action {width:100%}
main:not(.wide)>.action {margin-top:12px}
[role=alert] {background:var(--bad-bg);color:var(--bad);border-radius:10px;padding:10px 13px;font-size:14px}
:focus-visible {outline:3px solid var(--focus);outline-offset:2px}
.intro,.row {display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}
.intro p,.row p {margin:0}
.group {margin-top:24px;padding-top:20px;border-top:1px solid var(--line)}
details {border-top:1px solid var(--line)}
details:first-of-type {margin-top:14px}
summary {cursor:pointer;padding:12px 4px;font-weight:540;border-radius:8px}
details form,details>.action {margin-bottom:14px}
details form {max-width:360px}
small {display:block;font-size:13px;margin:6px 0 10px}
img {display:block;max-width:100%;height:auto;margin:18px auto;padding:8px;background:white;border-radius:10px}
code {font-family:ui-monospace,"SF Mono",Menlo,monospace;font-size:.92em;overflow-wrap:anywhere}
.codes {display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;padding:0;list-style:none}
.codes li,.manual {background:var(--inset);border-radius:8px;padding:8px 10px;text-align:center}
.device {padding:14px 0;border-top:1px solid var(--line)}
.subtle {background:transparent;color:var(--muted)}
a.back {display:inline-flex;align-items:center;gap:4px;margin-bottom:18px;color:var(--muted);text-decoration:none;font-size:13px}
a.back:hover {color:var(--ink)}
.options {margin:26px 0 14px;display:grid;gap:10px}
.option {display:grid;grid-template-columns:auto minmax(0,1fr) auto;align-items:center;gap:16px;padding:16px 18px;
  color:inherit;text-decoration:none;border:1px solid var(--line);border-radius:14px;transition:border-color .15s,background .15s,box-shadow .15s}
.option:hover {background:var(--inset);border-color:color-mix(in srgb,var(--blue) 35%,var(--line))}
.option small {margin:2px 0 0;font-size:13.5px}
.tile {width:42px;height:42px;border-radius:12px;display:grid;place-items:center;background:var(--blue-soft);color:var(--blue)}
.tile svg {width:22px;height:22px}
.page-nav {display:flex;justify-content:space-between;align-items:center}
.page-nav .lang {color:var(--blue);font-weight:600}
.chevron {font-size:22px;color:var(--faint)}
.releases {display:grid;grid-template-columns:repeat(auto-fit,minmax(290px,1fr));gap:16px;margin-top:22px}
.release {display:flex;flex-direction:column;border:1px solid var(--line);border-radius:16px;padding:22px;background:var(--panel)}
.release-head {display:flex;align-items:center;gap:14px;margin-bottom:14px}
.release-head h3 {margin-bottom:4px}
.release p {font-size:14px;margin-bottom:16px}
.chip {display:inline-block;font-size:12px;font-weight:600;padding:2px 9px;border-radius:999px;background:var(--blue-soft);color:var(--blue);font-variant-numeric:tabular-nums}
.chip.muted {background:var(--inset);color:var(--muted)}
.wide-button {width:100%}
.wide-button svg {width:18px;height:18px}
.meta {text-align:center;margin:8px 0 6px;color:var(--faint)}
.release .steps {border-top:1px solid var(--line);padding-top:14px;margin-top:10px}
.release details {margin-top:auto;padding-top:6px;border-top:0}
.release details small {word-break:break-all}
footer {display:flex;justify-content:flex-end}
footer button {border:0;background:transparent;color:var(--muted)}
.steps {padding-left:1.4em;margin:10px 0 0;color:var(--muted);font-size:14px}
.steps li {margin:6px 0;padding-left:2px}
.steps li::marker {color:var(--faint);font-variant-numeric:tabular-nums}
/* Sign-in: a brand panel beside the form on wide screens, a compact banner above it on phones. */
body.auth {display:grid;grid-template-columns:minmax(0,1.05fr) minmax(0,1fr);background:var(--panel)}
.hero {position:relative;overflow:hidden;min-height:100dvh;padding:48px clamp(32px,5vw,72px);display:flex;flex-direction:column;justify-content:space-between;
  color:#eef1ff;background:radial-gradient(700px 420px at 15% 10%,#4c6ef5 0,transparent 60%),radial-gradient(600px 500px at 100% 100%,#7048e8 0,transparent 55%),#11152b}
.hero::after {content:"";position:absolute;inset:0;background-image:linear-gradient(#ffffff0d 1px,transparent 1px),linear-gradient(90deg,#ffffff0d 1px,transparent 1px);
  background-size:44px 44px;mask-image:linear-gradient(160deg,#000 10%,transparent 75%);pointer-events:none}
.hero>* {position:relative;z-index:1}
.hero .brand {color:white;font-size:20px}
.hero h2 {font-size:clamp(28px,3.2vw,40px);line-height:1.22;letter-spacing:-.035em;font-weight:700;margin:0 0 16px;color:white}
.hero p {color:#c5cbe8;font-size:16px;max-width:30em}
.features {list-style:none;padding:0;margin:28px 0 0;display:grid;gap:14px}
.features li {display:flex;gap:12px;align-items:flex-start;color:#dfe3f7;font-size:15px}
.features svg {flex:none;width:20px;height:20px;margin-top:2px;color:#9fb4ff}
.hero small {color:#8f97bd;margin:0}
.auth main {align-self:center;justify-self:center;width:min(400px,calc(100% - 40px));margin:48px 0;padding:0;background:none;border:0;box-shadow:none}
.auth main h1 {font-size:28px}
.auth main>p:first-of-type {margin-bottom:26px}
.auth .note {margin:22px 0 0;font-size:13px;color:var(--faint);text-align:center}
.auth details {margin-top:18px}
@media(max-width:860px) {
  body.auth {grid-template-columns:1fr;align-content:start;background:var(--bg)}
  .hero {min-height:0;padding:22px 22px 26px}
  .hero h2 {font-size:22px;margin:22px 0 0}
  .hero p,.features,.hero small {display:none}
  .auth main {width:min(440px,calc(100% - 32px));margin:-14px auto 40px;padding:26px 22px;background:var(--panel);border:1px solid var(--line);border-radius:18px;box-shadow:var(--shadow)}
}
@media(max-width:520px) {
  .bar {min-height:54px;padding:0 18px}
  main,main.wide {padding:24px 18px;margin-top:20px}
  .intro {align-items:flex-start;flex-direction:column}
  .intro .primary {width:100%}
}
`;

const logo = `<svg class="logo" viewBox="0 0 32 32" aria-hidden="true"><defs><linearGradient id="hg" x1="0" y1="0" x2="1" y2="1">
  <stop offset="0" stop-color="#5c7cfa"/><stop offset="1" stop-color="#7950f2"/></linearGradient></defs>
  <rect width="32" height="32" rx="9" fill="url(#hg)"/><path d="M10 9v14M22 9v14M10 16h12" stroke="white" stroke-width="3" stroke-linecap="round"/></svg>`;

const icon = (path: string) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
export const icons = {
  relay: icon('<path d="M4 7h11l-3-3M20 17H9l3 3"/>'),
  sync: icon('<path d="M4 12a8 8 0 0 1 14-5.3L20 9M20 4v5h-5M20 12a8 8 0 0 1-14 5.3L4 15M4 20v-5h5"/>'),
  shield: icon('<path d="M12 3l7 3v6c0 4.5-3 7.7-7 9-4-1.3-7-4.5-7-9V6z"/><path d="M9 12l2 2 4-4"/>'),
  devices: icon('<rect x="3" y="4" width="14" height="10" rx="1.5"/><path d="M1.5 17h17"/><rect x="17" y="9" width="5.5" height="11" rx="1.2"/>'),
  lock: icon('<rect x="4.5" y="10.5" width="15" height="10" rx="2"/><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"/>'),
  download: icon('<path d="M12 4v11M7 11l5 5 5-5M5 20h14"/>'),
  phone: icon('<rect x="6.5" y="2.5" width="11" height="19" rx="2.5"/><path d="M10.5 18.5h3"/>'),
  laptop: icon('<rect x="4" y="5" width="16" height="10.5" rx="1.5"/><path d="M2 19h20"/>'),
};

type Layout = 'card' | 'wide' | 'auth';

function page(response: ServerResponse, html: string, status = 200, layout: Layout | boolean = 'card', lang: Lang = 'zh') {
  const kind: Layout = layout === true ? 'wide' : layout === false ? 'card' : layout;
  const en = lang === 'en';
  response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; img-src data:; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
  const head = `<!doctype html><html lang="${en ? 'en' : 'zh-CN'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${en ? 'Account' : '平台账号'} · Harness</title><style>${style}</style></head>`;
  if (kind === 'auth') {
    response.end(`${head}<body class="auth"><aside class="hero"><span class="brand" lang="en">${logo}Harness</span>
      <div><h2>Mac 与云端接力的<br>AI 工作区</h2><p>在本机开始的对话，可以交给云端继续执行；网盘、技能和会话在设备之间保持同步。</p>
      <ul class="features"><li>${icons.relay}<span>本机和云端随时切换执行位置，断线后从已保存的进度继续</span></li>
      <li>${icons.sync}<span>对话、网盘文件与技能在 Mac、网页和手机之间同步</span></li>
      <li>${icons.shield}<span>每个账号独立的云端环境，支持二次验证和设备管理</span></li></ul></div>
      <small>© Harness Cloud</small></aside><main>${html}</main></body></html>`);
    return;
  }
  response.end(`${head}<body><header><div class="bar"><a class="brand" href="/account" lang="en">${logo}Harness</a><span class="context">${en ? 'Account' : '平台账号'}</span></div></header><main class="${kind === 'wide' ? 'wide' : ''}">${html}</main></body></html>`);
}

export type Lang = 'zh' | 'en';

/** An operator-supplied static page, such as a public home page, served with the same strict headers as every other page. */
export function sitePage(response: ServerResponse, html: string, lang: Lang) {
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Language': lang === 'en' ? 'en' : 'zh-CN',
    'Content-Security-Policy': "default-src 'none'; img-src data:; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
  response.end(html);
}

export function loginPage(response: ServerResponse, error?: string, status?: number, pair?: string) {
  page(response, `<h1>登录</h1><p>${pair ? '登录后可授权正在配对的电脑。' : '欢迎回来，请使用你的 Harness 账号登录。'}</p>${error ? '<p role="alert">' + escapeHtml(error) + '</p>' : ''}
  <form method="post" action="/account/login">
    ${pairField(pair)}
    <label>邮箱<input name="email" type="email" autocomplete="username" maxlength="254" placeholder="name@example.com" required autofocus></label>
    <label>密码<input name="password" type="password" autocomplete="current-password" maxlength="1024" placeholder="输入密码" required></label>
    <button class="primary">登录</button>
  </form>
  <p class="note">暂不开放注册，账号由管理员开通。</p>`, status, 'auth');
}

const password = '<label>密码<input name="password" type="password" autocomplete="current-password" maxlength="1024" required></label>';
const currentPassword = '<label>当前密码<input name="current_password" type="password" autocomplete="current-password" maxlength="1024" required></label>';
const code = '<label>验证码<input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" placeholder="6 位数字" required></label>';
const action = (path: string, content: string, label: string) =>
  `<form method="post" action="${path}">${content}<button>${label}</button></form>`;
const alert = (message?: string) => message ? '<p role="alert">' + escapeHtml(message) + '</p>' : '';

export function challengePage(response: ServerResponse, challenge: string, error?: string, status?: number, pair?: string) {
  const fields = pairField(pair) + '<input type="hidden" name="challenge" value="' + escapeHtml(challenge) + '">';
  page(response,`<h1>二次验证</h1><p>输入验证器中当前显示的 6 位验证码。</p>${alert(error)}
    ${action('/account/login/totp',fields+code.replace('required>','required autofocus>'),'登录')}
    <details><summary>使用恢复码</summary>
      ${action('/account/login/totp',fields+'<label>恢复码<input name="code" autocapitalize="none" spellcheck="false" maxlength="24" required></label>','使用恢复码登录')}
    </details>
    <p class="note"><a href="/account/login${pair ? '?pair=' + escapeHtml(pair) : ''}">返回登录</a></p>`,status,'auth');
}

export function totpSetupPage(response: ServerResponse, secret: string, png: string) {
  page(response,`<h1>开启二次验证</h1><p>用验证器扫描二维码，或手动输入密钥。</p>
    <img width="240" height="240" alt="二次验证二维码" src="${escapeHtml(png)}"><p class="manual"><code>${escapeHtml(secret)}</code></p>
    ${action('/account/security/confirm',code,'确认开启')}<a class="action" href="/account">取消</a>`);
}

export function recoveryPage(response: ServerResponse, codes: string[]) {
  page(response,`<h1>保存恢复码</h1><p>每个恢复码只能使用一次。请存放在安全的位置。</p>
    <ol class="codes">${codes.map(c => '<li><code>' + escapeHtml(c) + '</code></li>').join('')}</ol><a class="action" href="/account">完成</a>`);
}

const backToAccount = '<a class="back" href="/account">← 我的账号</a>';

function option(href: string, svg: string, title: string, detail: string) {
  return `<a class="option" href="${href}"><span class="tile">${svg}</span><span><strong>${title}</strong><small>${detail}</small></span><span class="chevron" aria-hidden="true">›</span></a>`;
}

export function accountPage(response: ServerResponse, email: string, totp: boolean) {
  page(response,`<div class="intro"><div><h1>我的账号</h1><p>${escapeHtml(email)}</p></div>
    <a class="action primary" href="/">打开云端工作区</a></div>
    <nav class="options" aria-label="账号设置">
      ${option('/account/connections',icons.devices,'设备与登录','连接新电脑，查看或移除已登录的设备')}
      ${option('/account/security',icons.lock,'账号安全','修改密码 · 二次验证' + (totp ? '已开启' : '未开启'))}
      ${option('/downloads',icons.download,'下载客户端','安卓 App · Mac 桌面端插件')}
    </nav><footer>${action('/account/logout','','退出登录')}</footer>`,200,true);
}

const downloadText = {
  zh: {
    android: { title: '安卓 App', icon: icons.phone, summary: '随时查看对话、网盘文件，在手机上审批和继续任务。',
      steps: ['在安卓手机的浏览器里打开本页，点「下载安装包」。', '打开下载的文件安装。首次安装需在系统设置里允许「安装未知来源应用」。', '打开 App，选择要连接的服务器，用你在本站的账号登录。'] },
    plugin: { title: 'Mac 桌面端插件', icon: icons.laptop, summary: '让本机 Harness 与云端同步对话和网盘，并支持云端接力。',
      steps: ['下载插件包（.tgz）放在不会被删除的位置；或者在终端运行 <code>dsh plugin add dsh-server-plugin</code> 从 npm 安装，跳过下一步。', '在 Harness 桌面端打开「插件 → 添加插件」，填入插件包的完整路径，安装后选择「立即启用」。', '在「网盘 → 网盘设置」选择本站对应的服务器，点「网页登录并授权」完成配对。'] },
    back: ['← 我的账号', '← 首页'], title: '下载客户端', latest: '最新版', none: '暂未发布', button: '下载安装包', updated: '更新于', verify: '校验文件',
    intro: '下载 Mac 插件和安卓 App，用本站的账号登录。', other: ['/en/downloads', 'English'],
  },
  en: {
    android: { title: 'Android app', icon: icons.phone, summary: 'Check conversations and drive files, and approve or continue tasks from your phone.',
      steps: ['Open this page in your Android phone’s browser and tap Download.', 'Open the downloaded file to install it. The first time, allow installing apps from unknown sources in system settings.', 'Open the app, choose the server to connect to, and sign in with your account on this site.'] },
    plugin: { title: 'Mac desktop plugin', icon: icons.laptop, summary: 'Syncs conversations and drive between Harness on your Mac and the cloud, with cloud handoff.',
      steps: ['Download the plugin package (.tgz) and keep it somewhere permanent; or run <code>dsh plugin add dsh-server-plugin</code> to install from npm and skip the next step.', 'In the Harness desktop app, open Plugins → Add plugin, enter the package’s full path, and enable it after installing.', 'In Drive → Drive settings, choose the server for this site, then sign in on the web to pair.'] },
    back: ['← My account', '← Home'], title: 'Download clients', latest: 'Latest', none: 'Not released yet', button: 'Download', updated: 'Updated', verify: 'Verify file',
    intro: 'Download the Mac plugin and the Android app, then sign in with your account on this site.', other: ['/downloads', '中文'],
  },
};

function size(bytes: number) {
  return bytes >= 1024 * 1024 ? (bytes / 1024 / 1024).toFixed(1) + ' MB' : Math.max(1, Math.round(bytes / 1024)) + ' KB';
}

const releaseVersion = (name: string) => /(\d+(?:\.\d+)+(?:-[\w.]+?)?)\.(?:apk|tgz)$/i.exec(name)?.[1];

export function downloadsPage(response: ServerResponse, files: Download[], signedIn = false, lang: Lang = 'zh', home = '/') {
  const t = downloadText[lang];
  const cards = (['android', 'plugin'] as const).map(kind => {
    const text = t[kind];
    const latest = files.filter(file => file.kind === kind).sort((a, b) => b.modified - a.modified);
    const file = latest[0];
    const version = file && releaseVersion(file.name);
    return `<article class="release"><div class="release-head"><span class="tile">${text.icon}</span>
        <div><h3>${text.title}</h3>${file ? `<span class="chip">${version ? 'v' + escapeHtml(version) : t.latest}</span>` : `<span class="chip muted">${t.none}</span>`}</div></div>
      <p>${text.summary}</p>
      ${file ? `<a class="action primary wide-button" href="/downloads/${encodeURIComponent(file.name)}" download>${icons.download}${t.button}</a>
      <small class="meta">${size(file.size)} · ${t.updated} ${new Date(file.modified).toISOString().slice(0, 10)}</small>` : ''}
      <ol class="steps">${text.steps.map(step => '<li>' + step + '</li>').join('')}</ol>
      ${file ? `<details><summary>${t.verify}</summary><small><code>${escapeHtml(file.name)}</code><br>SHA-256<br><code>${file.sha256}</code></small>
        ${latest.slice(1).map(old => `<small><a href="/downloads/${encodeURIComponent(old.name)}" download><code>${escapeHtml(old.name)}</code></a></small>`).join('')}</details>` : ''}
    </article>`;
  }).join('');
  page(response, `<div class="page-nav">${signedIn ? `<a class="back" href="/account">${t.back[0]}</a>` : `<a class="back" href="${home}">${t.back[1]}</a>`}<a class="back lang" href="${t.other[0]}">${t.other[1]}</a></div><h1>${t.title}</h1>
    <p>${t.intro}</p><div class="releases">${cards}</div>`, 200, true, lang);
}

export function securityPage(response: ServerResponse, totp: boolean, error?: string, status = 200) {
  page(response,`${backToAccount}<h1>账号安全</h1>${alert(error)}
    <section class="group"><h2>登录密码</h2><details><summary>修改密码</summary>
      ${action('/account/security/password',currentPassword+'<label>新密码<input name="password" type="password" autocomplete="new-password" minlength="12" maxlength="1024" placeholder="至少 12 个字符" required></label>'+(totp ? code : ''),'保存密码')}</details></section>
    <section class="group"><h2>二次验证</h2><p>${totp ? '已开启。登录时还需要验证器中的 6 位验证码。' : '开启后，每次登录还需输入验证器中的 6 位验证码。'}</p>
      ${totp ? '<details><summary>关闭二次验证</summary>'+action('/account/security/disable',password+code,'确认关闭')+'</details>' :
        '<details><summary>设置验证器</summary>'+action('/account/security/begin',currentPassword,'继续')+'</details>'}</section>`,status,true);
}

export function verifyPage(response: ServerResponse, totp: boolean, destination: 'security'|'connections', error?: string, status = 428) {
  const url = '/account/' + destination;
  page(response,`<h1>确认是你本人</h1><p>${destination === 'connections' ? '管理设备授权前' : '更改账号安全设置前'}，请${totp ? '输入验证器中的 6 位验证码' : '再次输入登录密码'}。验证后请继续刚才的操作。</p>${alert(error)}
    ${action('/account/security/verify','<input type="hidden" name="destination" value="'+destination+'">'+(totp ? code : password),'验证并返回')}
    <a class="action" href="${url}">取消</a>`,status);
}

export function connectionsPage(response: ServerResponse, devices: Record<string,unknown>[], sessions: Record<string,unknown>[], server: string) {
  const format = (value: unknown) => typeof value === 'number' ? new Date(value).toISOString().replace('T',' ').slice(0,16)+' UTC' : '暂无';
  const hidden = (id: unknown) => `<input type="hidden" name="id" value="${escapeHtml(String(id))}">`;
  const entries = (items: Record<string,unknown>[], device: boolean) => items.map(item => {
    const heading = escapeHtml(String((device ? item.name : item.browser) || '浏览器'));
    return `<section class="device">
      <strong>${heading}${item.current ? '（当前登录）' : ''}</strong>
      <small>${device && item.type !== 'App' ? '配对' : '登录'} ${format(item.created)}<br>最后活动 ${format(item.lastSeen)} · ${escapeHtml(String(item.ip || '暂无 IP'))}<br>到期 ${format(item.expires)}</small>
      ${action('/account/connections/'+(device ? 'devices' : 'sessions'),hidden(item.id),device ? '吊销设备' : '注销登录')}
    </section>`;
  }).join('');
  page(response,`${backToAccount}<h1>设备与登录</h1>
    <details><summary>连接新电脑</summary><ol class="steps"><li>在电脑上打开 Harness 插件的「网盘设置」，选择同步文件夹。</li>
    <li>选择托管服务，或填写自建服务地址 <code>${escapeHtml(server)}</code>。</li><li>点击「网页登录并授权」，用插件显示的配对码确认这台电脑。</li></ol>
    <small>旧版插件需要导入配对文件。</small><a class="action" href="/account/pairing.json" download="local.json">下载旧版配对文件</a></details>
    <h2 class="group">已授权设备</h2>${entries(devices,true) || '<p>暂无设备</p>'}
    ${devices.length > 1 ? action('/account/connections/devices',hidden('others') +
      '<label>保留的设备<select name="keep" required><option value="">选择设备</option>' +
      devices.map(device => '<option value="'+escapeHtml(String(device.id))+'">'+escapeHtml(String(device.name))+'</option>').join('') +
      '</select></label>','吊销其他设备') : ''}
    <h2 class="group">浏览器登录</h2>${entries(sessions,false)}
    ${sessions.length > 1 ? action('/account/connections/sessions',hidden('others'),'注销其他登录') : ''}`,200,true);
}

export function setupPage(response: ServerResponse, email: string, ticket: string, error?: string, status?: number) {
  page(response, `<h1>设置管理员密码</h1><p>${escapeHtml(email)}</p>${alert(error)}
    ${action('/account/setup','<input type="hidden" name="ticket" value="'+escapeHtml(ticket)+'">' +
      '<label>密码<input name="password" type="password" autocomplete="new-password" minlength="12" maxlength="1024" required></label>','创建账号')}`,status);
}

function pairField(id?: string) {
  return id ? '<input type="hidden" name="pair" value="' + escapeHtml(id) + '">' : '';
}

export interface PairingOrigin { name: string; peer: string; created: number; viewer: string; now: number }

function pairingAge(created: number, now: number) {
  const minutes = Math.max(0, Math.floor((now - created) / 60_000));
  return minutes < 1 ? '不到 1 分钟前' : minutes + ' 分钟前';
}

export function devicePairingPage(response: ServerResponse, id: string, origin: PairingOrigin, email: string, verify?: 'totp' | 'password',
  error?: string, status?: number) {
  // The device name is chosen by whoever started the pairing, so it is shown as an unverified claim next to facts the server observed.
  const elsewhere = origin.peer !== origin.viewer;
  page(response, `<h1>授权 Harness 设备</h1>
    <p>未验证的设备名称：${escapeHtml(origin.name)}<br>要授权给：${escapeHtml(email)}</p>
    <p>发起配对的网络：${escapeHtml(origin.peer)}（${pairingAge(origin.created, origin.now)}发起）<br>你当前的网络：${escapeHtml(origin.viewer)}</p>
    ${elsewhere ? '<p role="alert">这次配对不是从你当前所在的网络发起的。如果这是别人发给你的链接或配对码，请不要授权；只有你刚刚在自己电脑上的 Harness 里发起的配对才能授权。</p>' :
      '<p>只有你刚刚在自己电脑上的 Harness 里发起的配对才能授权。别人发来的链接或配对码一律不要授权。</p>'}
    <p>请输入 Harness「网盘设置」里显示的配对码。授权后，这台设备可以访问你的网盘和对话，并以本机身份接收任务。</p>${alert(error)}
    ${action('/account/pair/' + escapeHtml(id),
      '<label>Harness 配对码<input name="pairingCode" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" placeholder="6 位数字" required></label>' +
      (verify === 'totp' ? code.replace('验证码<input','验证器中的验证码<input') : verify === 'password' ? password : ''),'授权设备')}`,status);
}

export function devicePairedPage(response: ServerResponse) {
  page(response,'<h1>已授权设备</h1><p>请返回 Harness，配对会自动完成。</p><a class="action" href="/account">返回账号</a>');
}
