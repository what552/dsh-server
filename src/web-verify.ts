import { MAC_REVERIFY, REMOTE_EXECUTION_WINDOW_SECONDS } from './routes.js';

let prompt: Promise<void> | undefined;

async function verify(signal?: AbortSignal) {
  signal?.throwIfAborted();
  const status = await fetch('/api/v1/security', { signal });
  if (!status.ok) throw new Error('请先登录 Web 账号');
  const { totp, remoteExecutionWindowSeconds } = await status.json();
  const duration = remoteExecutionWindowSeconds === REMOTE_EXECUTION_WINDOW_SECONDS ? '验证后 2 小时内可以继续操作本机，到时需要再次验证。' : '';
  return new Promise<void>((resolve,reject) => {
    const dialog = document.createElement('dialog');
    dialog.className = 'cos-web-verify';
    dialog.setAttribute('aria-label','验证身份');
    dialog.innerHTML = `<style>
      .cos-web-verify{box-sizing:border-box;color:CanvasText;background:Canvas;width:min(390px,calc(100vw - 32px));padding:22px;border:1px solid GrayText;border-radius:14px;font:14px/1.5 system-ui}
      .cos-web-verify::backdrop{background:rgb(0 0 0/.27)}
      .cos-web-verify h2{margin:0;font-size:18px}.cos-web-verify p{margin:9px 0 16px}
      .cos-web-verify input{box-sizing:border-box;width:100%;padding:9px;border:1px solid GrayText;border-radius:7px;font:inherit;background:Canvas;color:CanvasText}
      .cos-web-verify footer{display:flex;justify-content:flex-end;gap:8px;margin-top:16px}
      .cos-web-verify button{border:1px solid GrayText;border-radius:7px;padding:7px 15px;background:Canvas;color:CanvasText;font:inherit;cursor:pointer}
      .cos-web-verify button[type=submit]{background:CanvasText;color:Canvas}
    </style><form>
      <h2>验证身份</h2><p>验证后可从网页操作已配对的电脑。${duration}</p>
      ${totp ? '' : '<p>建议在账号设置中开启二次验证。</p>'}
      <label>${totp ? '验证器中的六位码' : '账号密码'}<input required autofocus></label>
      <p role="alert" hidden></p><footer><button type="button">取消</button><button type="submit">验证</button></footer>
    </form>`;
    const form = dialog.querySelector('form')!;
    const entry = form.querySelector('input')!;
    entry.type = totp ? 'text' : 'password';
    entry.autocomplete = totp ? 'one-time-code' : 'current-password';
    entry.inputMode = totp ? 'numeric' : 'text';
    entry.maxLength = totp ? 6 : 1024;
    const message = form.querySelector<HTMLElement>('[role=alert]')!;
    const submit = form.querySelector<HTMLButtonElement>('button[type=submit]')!;
    let completed = false;
    form.querySelector('button[type=button]')!.addEventListener('click', () => dialog.close());
    const controller = new AbortController();
    dialog.addEventListener('close', () => {
      controller.abort();
      dialog.remove();
      if (completed) resolve();
      else reject(new Error('已取消身份验证，草稿已保留。'));
    }, {once:true});
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (submit.disabled) return;
      submit.disabled = true;
      message.hidden = true;
      try {
        const response = await fetch('/api/v1/security/verify', {method:'POST',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({purpose:'mac', [totp ? 'code' : 'password']:entry.value}),signal:controller.signal});
        if (!response.ok) {
          const body = await response.json().catch(() => null);
          throw new Error(body?.error || '验证失败，请重试');
        }
        completed = true;
        dialog.close();
      } catch (error) {
        if (controller.signal.aborted) return;
        message.textContent = error instanceof Error ? error.message : '验证失败';
        message.hidden = false;
        entry.focus();
        entry.select();
      } finally {
        submit.disabled = false;
      }
    });
    document.body.append(dialog);
    dialog.showModal();
  });
}

export function verifyMacNow() {
  prompt ??= verify().finally(() => { prompt = undefined; });
  return prompt;
}

export async function withMacVerification(send: () => Promise<Response>, signal?: AbortSignal) {
  const response = await send();
  if (response.status !== 428 || (await response.clone().json().catch(() => null))?.error !== MAC_REVERIFY) return response;
  await verifyMacNow();
  signal?.throwIfAborted();
  return send();
}
