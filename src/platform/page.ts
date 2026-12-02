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

function page(response: ServerResponse, html: string, status = 200, layout: Layout | boolean = 'card') {
  const kind: Layout = layout === true ? 'wide' : layout === false ? 'card' : layout;
  response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; img-src data:; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
  const head = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>平台账号 · Harness</title><style>${style}</style></head>`;
  if (kind === 'auth') {
    response.end(`${head}<body class="auth"><aside class="hero"><span class="brand" lang="en">${logo}Harness</span>
      <div><h2>Mac 与云端接力的<br>AI 工作区</h2><p>在本机开始的对话，可以交给云端继续执行；网盘、技能和会话在设备之间保持同步。</p>
      <ul class="features"><li>${icons.relay}<span>本机和云端随时切换执行位置，断线后从已保存的进度继续</span></li>
      <li>${icons.sync}<span>对话、网盘文件与技能在 Mac、网页和手机之间同步</span></li>
      <li>${icons.shield}<span>每个账号独立的云端环境，支持二次验证和设备管理</span></li></ul></div>
      <small>© Harness Cloud</small></aside><main>${html}</main></body></html>`);
    return;
  }
  response.end(`${head}<body><header><div class="bar"><a class="brand" href="/account" lang="en">${logo}Harness</a><span class="context">平台账号</span></div></header><main class="${kind === 'wide' ? 'wide' : ''}">${html}</main></body></html>`);
}

export function landingPage(response: ServerResponse) {
  const step = (n: number, title: string, text: string) => `<li><span class="num">${n}</span><div><strong>${title}</strong><p>${text}</p></div></li>`;
  const feature = (svg: string, title: string, text: string) => `<article><span class="tile">${svg}</span><h3>${title}</h3><p>${text}</p></article>`;
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; img-src data:; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
  response.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Harness · Mac 与云端接力的 AI 工作区</title><meta name="description" content="Harness 让 AI 对话在 Mac、云端和手机之间接力执行，网盘、技能和会话保持同步。"><style>${style}${landingStyle}</style></head>
<body class="landing"><header><div class="bar"><a class="brand" href="/" lang="en">${logo}Harness</a><nav><a href="#features">功能</a><a href="#how">使用方式</a><a href="/downloads">下载</a></nav>
<a class="action primary" href="/account/login">登录</a></div></header>
<section class="splash"><div class="inner"><span class="eyebrow">Harness Cloud</span>
<h1>Mac 与云端接力的<br><em>AI 工作区</em></h1>
<p>在本机开始的对话，合上电脑后交给云端继续执行；回到电脑前，再从最新进度接着来。网盘、技能和会话在 Mac、网页和手机之间保持同步。</p>
<div class="cta"><a class="action primary big" href="/account/login">登录工作区</a><a class="action big ghost" href="/downloads">下载客户端</a></div>
<small>暂不开放注册，账号由管理员开通。</small></div>
<div class="visual" aria-hidden="true"><div class="win"><div class="dots"><i></i><i></i><i></i></div>
<div class="msg me">把上周的客户访谈整理成一份要点总结</div>
<div class="msg ai"><b>正在整理 · 云端执行</b><span class="line w90"></span><span class="line w70"></span><span class="line w80"></span></div>
<div class="handoff">${icons.relay}<span>已从 MacBook 接力到云端</span></div></div></div></section>
<section id="features" class="block"><h2>为持续进行的工作而设计</h2><div class="grid">
${feature(icons.relay,'本机与云端接力','随时切换执行位置。断线或关机后，另一端从已保存的历史和文件继续。')}
${feature(icons.sync,'对话与网盘同步','会话、文件和技能在 Mac、网页和手机之间同步，换设备不丢上下文。')}
${feature(icons.phone,'手机随时跟进','在手机上查看进度、回答 agent 的提问、审批操作。')}
${feature(icons.shield,'账号级隔离','每个账号独立的云端环境与数据目录，支持二次验证和设备管理。')}
</div></section>
<section id="how" class="block"><h2>三步开始</h2><ol class="how">
${step(1,'获取账号','由管理员为你开通账号，登录后可开启二次验证。')}
${step(2,'安装客户端','在<a href="/downloads">下载页</a>获取 Mac 桌面端插件和安卓 App。')}
${step(3,'配对并开始','在 Mac 上用网页登录完成配对，或直接打开云端工作区开始对话。')}
</ol></section>
<footer class="foot"><span class="brand" lang="en">${logo}Harness</span><small>© Harness Cloud</small></footer></body></html>`);
}

const landingStyle = `
body.landing {background:var(--bg)}
.landing .bar {max-width:1120px}
.landing header nav {display:flex;gap:22px;margin-left:auto;margin-right:8px}
.landing header nav a {color:var(--muted);text-decoration:none;font-size:14px}
.landing header nav a:hover {color:var(--ink)}
.splash {max-width:1120px;margin:auto;padding:clamp(48px,9vh,110px) 28px 72px;display:grid;grid-template-columns:1.05fr .95fr;gap:56px;align-items:center}
.eyebrow {display:inline-block;font-size:13px;font-weight:600;color:var(--blue);background:var(--blue-soft);padding:4px 12px;border-radius:999px;margin-bottom:20px}
.splash h1 {font-size:clamp(36px,5vw,60px);line-height:1.12;letter-spacing:-.045em;font-weight:760;margin-bottom:20px}
.splash h1 em {font-style:normal;background:linear-gradient(90deg,#4c6ef5,#7950f2);-webkit-background-clip:text;background-clip:text;color:transparent}
.splash p {font-size:17px;line-height:1.7;max-width:34em;margin-bottom:30px}
.cta {display:flex;gap:12px;flex-wrap:wrap;margin-bottom:14px}
.big {min-height:50px;padding:12px 24px;font-size:15px;border-radius:12px}
.ghost {background:transparent}
.splash small {color:var(--faint)}
.visual {position:relative}
.visual::before {content:"";position:absolute;inset:-30px;background:radial-gradient(closest-side,color-mix(in srgb,#7950f2 30%,transparent),transparent);filter:blur(30px);z-index:0}
.win {position:relative;z-index:1;background:var(--panel);border:1px solid var(--line);border-radius:18px;padding:18px 20px 22px;box-shadow:var(--shadow),0 30px 60px -20px #3b5bdb40}
.dots {display:flex;gap:6px;margin-bottom:18px}
.dots i {width:10px;height:10px;border-radius:50%;background:var(--line)}
.msg {border-radius:14px;padding:12px 14px;font-size:14px;margin-bottom:12px;max-width:88%}
.msg.me {margin-left:auto;background:var(--blue);color:white;border-bottom-right-radius:4px}
.msg.ai {background:var(--inset);border-bottom-left-radius:4px;display:grid;gap:8px}
.msg.ai b {font-size:12.5px;color:var(--blue);font-weight:600}
.line {height:8px;border-radius:4px;background:color-mix(in srgb,var(--muted) 22%,transparent)}
.w90 {width:90%}.w80 {width:80%}.w70 {width:70%}
.handoff {display:inline-flex;align-items:center;gap:8px;font-size:13px;color:var(--ok);background:color-mix(in srgb,var(--ok) 12%,transparent);padding:6px 12px;border-radius:999px}
.handoff svg {width:16px;height:16px}
.block {max-width:1120px;margin:auto;padding:56px 28px}
.block h2 {font-size:clamp(24px,3vw,32px);letter-spacing:-.03em;font-weight:700;margin-bottom:28px;text-align:center}
.grid {display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:16px}
.grid article {background:var(--panel);border:1px solid var(--line);border-radius:16px;padding:22px}
.grid h3 {margin:16px 0 8px}
.grid p {font-size:14px;margin:0}
.how {list-style:none;padding:0;margin:0 auto;max-width:860px;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px}
.how li {display:flex;gap:14px;background:var(--panel);border:1px solid var(--line);border-radius:16px;padding:20px}
.how p {font-size:14px;margin:6px 0 0}
.num {flex:none;width:30px;height:30px;border-radius:50%;display:grid;place-items:center;font-weight:700;font-size:14px;color:white;background:linear-gradient(135deg,#4c6ef5,#7950f2)}
.foot {max-width:1120px;margin:24px auto 0;padding:28px;border-top:1px solid var(--line);display:flex;justify-content:space-between;align-items:center}
.foot small {margin:0;color:var(--faint)}
@media(max-width:900px) {
  .splash {grid-template-columns:1fr;gap:40px;padding-top:40px}
  .grid {grid-template-columns:repeat(2,minmax(0,1fr))}
  .how {grid-template-columns:1fr}
}
@media(max-width:560px) {
  .landing header nav {display:none}
  .landing header .action {margin-left:auto}
  .splash,.block {padding-inline:18px}
  .grid {grid-template-columns:1fr}
  .cta .action {flex:1}
}
`;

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
  android: { title: '安卓 App', icon: icons.phone, summary: '随时查看对话、网盘文件，在手机上审批和继续任务。',
    steps: ['在安卓手机的浏览器里打开本页，点「下载安装包」。', '打开下载的文件安装。首次安装需在系统设置里允许「安装未知来源应用」。', '打开 App，用你的账号登录。'] },
  plugin: { title: 'Mac 桌面端插件', icon: icons.laptop, summary: '让本机 Harness 与云端同步对话和网盘，并支持云端接力。',
    steps: ['在 Mac 上下载插件包（.tgz），放在不会被删除的位置。', '在 Harness 桌面端打开「插件 → 添加插件」，填入插件包的完整路径，安装后选择「立即启用」。', '在「网盘 → 网盘设置」选择「Harness 托管服务」，点「网页登录并授权」完成配对。'] },
};

function size(bytes: number) {
  return bytes >= 1024 * 1024 ? (bytes / 1024 / 1024).toFixed(1) + ' MB' : Math.max(1, Math.round(bytes / 1024)) + ' KB';
}

const releaseVersion = (name: string) => /(\d+(?:\.\d+)+(?:-[\w.]+?)?)\.(?:apk|tgz)$/i.exec(name)?.[1];

export function downloadsPage(response: ServerResponse, files: Download[], signedIn = false) {
  const cards = (['android', 'plugin'] as const).map(kind => {
    const text = downloadText[kind];
    const latest = files.filter(file => file.kind === kind).sort((a, b) => b.modified - a.modified);
    const file = latest[0];
    const version = file && releaseVersion(file.name);
    return `<article class="release"><div class="release-head"><span class="tile">${text.icon}</span>
        <div><h3>${text.title}</h3>${file ? `<span class="chip">${version ? 'v' + escapeHtml(version) : '最新版'}</span>` : '<span class="chip muted">暂未发布</span>'}</div></div>
      <p>${text.summary}</p>
      ${file ? `<a class="action primary wide-button" href="/downloads/${encodeURIComponent(file.name)}" download>${icons.download}下载安装包</a>
      <small class="meta">${size(file.size)} · 更新于 ${new Date(file.modified).toISOString().slice(0, 10)}</small>` : ''}
      <ol class="steps">${text.steps.map(step => '<li>' + step + '</li>').join('')}</ol>
      ${file ? `<details><summary>校验文件</summary><small><code>${escapeHtml(file.name)}</code><br>SHA-256<br><code>${file.sha256}</code></small>
        ${latest.slice(1).map(old => `<small><a href="/downloads/${encodeURIComponent(old.name)}" download><code>${escapeHtml(old.name)}</code></a></small>`).join('')}</details>` : ''}
    </article>`;
  }).join('');
  page(response, `${signedIn ? backToAccount : '<a class="back" href="/">← 首页</a>'}<h1>下载客户端</h1>
    <p>Harness 客户端和插件开源发布。使用托管服务需要管理员开通的账号，也可以连接自建服务。</p><div class="releases">${cards}</div>`, 200, true);
}

export function securityPage(response: ServerResponse, totp: boolean, error?: string, status = 200) {
  page(response,`${backToAccount}<h1>账号安全</h1>${alert(error)}
    <section class="group"><h2>登录密码</h2><details><summary>修改密码</summary>
      ${action('/account/security/password','<label>新密码<input name="password" type="password" autocomplete="new-password" minlength="12" maxlength="1024" placeholder="至少 12 个字符" required></label>','保存密码')}</details></section>
    <section class="group"><h2>二次验证</h2><p>${totp ? '已开启。登录时还需要验证器中的 6 位验证码。' : '开启后，每次登录还需输入验证器中的 6 位验证码。'}</p>
      ${totp ? '<details><summary>关闭二次验证</summary>'+action('/account/security/disable',password+code,'确认关闭')+'</details>' :
        action('/account/security/begin','','设置验证器')}</section>`,status,true);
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
