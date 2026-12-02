import type { Side } from './protocol.js';

/** A leading instruction on a user submission. Never scan model output or quoted examples. */
export function turnLocation(prompt: unknown): Side | undefined {
  if (typeof prompt !== 'string') return;
  const text = prompt.trimStart().replace(/^(?:那\s*)?(?:请\s*)?(?:你\s*)?/u, '');
  // A spoken location followed by a pause and an action is an explicit instruction too.
  // Keep questions, quotations and descriptions in the normal model path.
  const command = /^在(本地(?:电脑)?|本机|端侧|云端|云上)(?:上)?执行(?!环境|了[吗么]|[吗么]|还是|失败|成功|过[吗么]|的意思|[，,]\s*还是)/u;
  const shortcut = /^(本地|本机|端侧|云端)执行(?=$|[\s:：，,。！!])/u;
  const location = /^在(本地电脑|本机|端侧|云端|云上)(?:上)?[\s,，:：]+(?=看|查|找|读|搜|跑|运行|执行|生成|打开|导出|把|将)/u;
  const match = command.exec(text) ?? shortcut.exec(text) ?? location.exec(text);
  return match ? (['云端', '云上'].includes(match[1]) ? 'cloud' : 'local') : undefined;
}
