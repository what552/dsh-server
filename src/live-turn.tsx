import { LiveQuestion, type SubmitQuestion } from './live-question.js';
import React, { useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Progress, Side, TurnActivity } from './conversation/protocol.js';
import { ChevronIcon } from './ui.js';

const names: Record<string, string> = {
  ask_user_question: '向你提问', bash: '运行命令', exec_command: '运行命令', read: '读取文件', write: '写入文件', edit: '编辑文件',
  grep: '搜索内容', glob: '查找文件', web_search: '搜索网页', web_fetch: '访问网页', working_directory: '检查工作目录',
};
const stepStatus = { running: '进行中', completed: '已完成', failed: '失败', stopped: '已停止' };

function chatFlow(anchor: HTMLElement) {
  for (let parent = anchor.parentElement; parent; parent = parent.parentElement) {
    const flow = [...parent.querySelectorAll<HTMLElement>('[data-chat-flow]')].find((node) =>
      node.nextElementSibling?.hasAttribute('data-chat-turn-spacer') && node.getClientRects().length);
    if (flow) return flow;
  }
}

function scrollParent(node: HTMLElement) {
  for (let parent = node.parentElement; parent; parent = parent.parentElement) {
    if (/^(auto|scroll|overlay)$/.test(getComputedStyle(parent).overflowY)) return parent;
  }
}

export function LiveTurn({ side, progress, hasLivePrompt, submitQuestion }: {
  side: Side; progress?: Progress; hasLivePrompt?: true; submitQuestion?: SubmitQuestion;
}) {
  const anchor = useRef<HTMLDivElement>(null);
  const [host, setHost] = useState<HTMLElement>();
  const [expanded, setExpanded] = useState(true);
  const detailsId = useId();
  const scroller = useRef<HTMLElement | undefined>(undefined);
  const following = useRef(false);
  const activity: TurnActivity | undefined = progress?.activity;

  useLayoutEffect(() => {
    const marker = anchor.current;
    if (!marker) return;
    const target = document.createElement('div');
    let observedScroll: HTMLElement | undefined;
    let attachedFlow: HTMLElement | undefined;
    const onScroll = () => {
      if (observedScroll) following.current = observedScroll.scrollHeight - observedScroll.scrollTop - observedScroll.clientHeight < 96;
    };
    function place() {
      if (!marker?.isConnected) return;
      if (attachedFlow?.isConnected && attachedFlow.lastElementChild === target && attachedFlow.getClientRects().length) return;
      const flow = chatFlow(marker);
      if (flow && flow.lastElementChild === target) return;
      if (!flow && target.parentElement === marker) return;
      observedScroll?.removeEventListener('scroll', onScroll);
      target.className = flow ? 'cos-live-host' : 'cos-live-host cos-live-fallback';
      attachedFlow = flow;
      if (flow) flow.append(target);
      else marker.append(target);
      observedScroll = flow && scrollParent(target);
      scroller.current = observedScroll;
      following.current = false;
      onScroll();
      observedScroll?.addEventListener('scroll', onScroll, { passive: true });
    }
    place();
    const observer = new MutationObserver(place);
    observer.observe(document.body, { childList: true, subtree: true });
    setHost(target);
    return () => {
      observer.disconnect();
      observedScroll?.removeEventListener('scroll', onScroll);
      target.remove();
    };
  }, []);

  useLayoutEffect(() => {
    const element = scroller.current;
    if (element && expanded && following.current) element.scrollTop = element.scrollHeight;
  }, [activity, expanded, host]);

  const location = side === 'cloud' ? '云端' : '本机';
  const status = activity?.phase === 'finishing' ? '正在同步本轮记录' : `${location}正在执行`;
  return <><div className="cos-live-anchor" ref={anchor} />{host && createPortal(
    <section className="cos-live-turn" aria-label={`${location}实时进度`} data-side={side}>
      <style>{styles}</style>
      {!hasLivePrompt && progress?.prompt && <div className="cos-live-prompt">{progress.prompt}</div>}
      <div className="cos-live-header">
        <span className="cos-live-status" role="status"><span className="cos-live-spinner" aria-hidden="true" />{status}</span>
        <button className="cos-live-toggle" type="button" aria-expanded={expanded} aria-controls={detailsId}
          onClick={() => setExpanded((value) => !value)}>
          <ChevronIcon size={14} />{expanded ? '收起实时进度' : '展开实时进度'}
        </button>
      </div>
      {activity?.questions?.map(card => <LiveQuestion key={card.id} card={card} submit={submitQuestion} location={location} />)}
      {!activity?.questions?.length && activity?.phase === 'running' && activity.items.some(item =>
        item.kind === 'tool' && item.name === 'ask_user_question' && item.status === 'running') &&
        <span role="status">{location}正在提问，请在{location}查看问题。</span>}
      <div className="cos-live-details" id={detailsId} hidden={!expanded}>
        {activity?.omitted && <div className="cos-live-muted">仅显示最近的步骤</div>}
        {activity?.items.map((item) => item.kind === 'reply' ? <div key={item.id} className="cos-live-reply" data-streaming={item.streaming}>
          {item.text}
        </div> : <div key={item.id} className="cos-live-step" data-step-status={item.status}>
          <span aria-hidden="true" className="cos-live-step-icon">{item.kind === 'job' ? '◷' : '›_'}</span>
          <span className="cos-live-step-name">{Object.hasOwn(names, item.name) ? names[item.name] : item.name}{item.detail && ` · ${item.detail}`}</span>
          <span>{stepStatus[item.status]}</span>
        </div>)}
      </div>
    </section>, host)}</>;
}

const styles = `
.cos-question { display:grid; gap:12px; padding:16px; border:1px solid color-mix(in srgb,currentColor 18%,transparent); border-radius:12px; }
.cos-question fieldset { min-width:0; margin:0; padding:0; border:0; display:grid; gap:6px; }
.cos-question legend,.cos-question p { margin:0 0 6px; white-space:pre-wrap; }
.cos-question label { display:flex; align-items:baseline; gap:6px; }
.cos-question small { display:block; opacity:.75; }
.cos-question textarea { font:inherit; padding:8px; color:inherit; background:transparent; border:1px solid color-mix(in srgb,currentColor 23%,transparent); border-radius:8px; resize:vertical; }
.cos-question footer { display:flex; justify-content:flex-end; flex-wrap:wrap; gap:8px; }
.cos-question button { font:inherit; color:inherit; background:transparent; padding:5px 10px; border:1px solid color-mix(in srgb,currentColor 20%,transparent); border-radius:8px; cursor:pointer; }
.cos-question button:last-child { background:var(--dsw-color-primary,#365ecd); color:white; }
.cos-question button:disabled { opacity:.5; cursor:default; }
.cos-live-anchor { display:contents; }
.cos-live-host { min-width:0; }
.cos-live-turn { display:grid; gap:12px; min-width:0; padding-block:12px 16px; font:inherit; overflow-wrap:anywhere;
  font-size:var(--dsh-content-font-size,14px); }
.cos-live-header { display:flex; align-items:center; flex-wrap:wrap; gap:4px 10px; color:color-mix(in srgb,currentColor 62%,transparent);
  font-size:var(--dsh-content-font-size-secondary,13px); }
.cos-live-status, .cos-live-toggle { display:inline-flex; align-items:center; gap:8px; }
.cos-live-toggle { border:0; border-radius:6px; background:transparent; color:inherit; font:inherit; min-height:32px; padding:2px 6px; cursor:pointer; }
.cos-live-toggle:hover { background:color-mix(in srgb,currentColor 8%,transparent); }
.cos-live-toggle:focus-visible { outline:2px solid currentColor; outline-offset:2px; }
.cos-live-toggle[aria-expanded="true"] > svg { transform:rotate(90deg); }
.cos-live-details:not([hidden]):not(:empty) { display:grid; gap:12px; min-width:0; }
.cos-live-details:empty { display:none; }
.cos-live-spinner { width:12px; height:12px; flex:none; border-radius:50%; border:1.5px solid currentColor; border-inline-end-color:transparent;
  animation:cos-live-rotate 1s linear infinite; }
.cos-live-prompt { justify-self:end; max-width: min(86%,620px); padding:9px 14px; border-radius:13px;
  line-height:calc(22px + var(--dsh-content-font-delta,0px));
  background:color-mix(in srgb,currentColor 6%,transparent); white-space:pre-wrap; }
.cos-live-reply { font:var(--dsw-font-markdown-base,inherit); white-space:pre-wrap; }
.cos-live-reply[data-streaming="true"]::after { content:""; display:inline-block; margin-inline-start:5px; width:5px; height:1em;
  vertical-align:text-bottom; border-radius:1px; background:color-mix(in srgb,currentColor 45%,transparent); }
.cos-live-step { display:flex; align-items:baseline; gap:8px; color:color-mix(in srgb,currentColor 62%,transparent);
  font-size:var(--dsh-content-font-size-secondary,13px); }
.cos-live-step > :last-child { flex:none; font-size:12px; }
.cos-live-step-name { flex:1; min-width:0; }
.cos-live-step-icon { flex:none; font-family:ui-monospace,monospace; }
.cos-live-step[data-step-status="failed"] > :last-child { color:light-dark(#a33f32,#e98c7e); }
.cos-live-muted { opacity:.65; font-size:12px; }
.cos-live-fallback { position:absolute; right:0; bottom:calc(100% + 10px); z-index:4; width:min(460px,calc(100vw - 24px));
  max-height:38dvh; overflow:auto; padding:0 14px; background:var(--dsw-alias-bg-base,Canvas);
  border:1px solid color-mix(in srgb,currentColor 12%,transparent); border-radius:12px; box-shadow:0 4px 16px #0001; }
@keyframes cos-live-rotate { to { transform:rotate(360deg); } }
@media(prefers-reduced-motion:reduce) { .cos-live-spinner { animation:none; } }
`;
