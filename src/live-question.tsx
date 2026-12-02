import React, { useState } from 'react';
import type { QuestionAnswer, QuestionCard } from './conversation/questions.js';

export type SubmitQuestion = (id:string, answers:QuestionAnswer[]) => Promise<void>;

export function LiveQuestion({card, submit, location}: {card:QuestionCard; submit?:SubmitQuestion; location:string}) {
  const [answers, setAnswers] = useState<QuestionAnswer[]>(() => card.questions.map(q => ({id:q.id,selected:[]})));
  const [state, setState] = useState<'ready'|'sending'|'sent'>('ready');
  const [error, setError] = useState('');
  const disabled = state !== 'ready';
  function update(index:number, change:Partial<QuestionAnswer>) {
    setAnswers(items => items.map((item,i) => i === index ? {...item,...change} : item));
  }
  async function send(skip:boolean) {
    if (!submit || disabled) return;
    setState('sending'); setError('');
    try {
      await submit(card.id, skip ? answers.map(a => ({id:a.id,selected:[]})) : answers);
      setState('sent');
    } catch (error) {
      setError(error instanceof Error ? error.message : '发送失败，请重试');
      setState('ready');
    }
  }
  return <section className="cos-question" aria-label="待回答的问题">
    <strong>{state === 'sent' ? '回答已发送' : location + '正在等待你的回答'}</strong>
    {card.questions.map((q,index) => {
      const a = answers[index];
      return <fieldset key={q.id} disabled={disabled}>
        <legend>{q.question}</legend>
        {q.detail && <p>{q.detail}</p>}
        {q.options?.map((o,i) => <label key={i}>
          {submit && <input type={q.multiSelect ? 'checkbox' : 'radio'} name={card.id+'-'+index} checked={a.selected.includes(o.label)}
            onChange={e => update(index,q.multiSelect ? {selected:e.target.checked ? [...a.selected,o.label] : a.selected.filter(s => s !== o.label)} :
              {selected:[o.label],custom:undefined})}/>}
          <span>{o.label}{o.description && <small>{o.description}</small>}</span></label>)}
        {submit && <textarea aria-label={q.question} placeholder={q.options?.length ? '其他回答' : '输入你的回答'} maxLength={8000}
          value={a.custom ?? ''} onChange={e => update(index,{custom:e.target.value,...(!q.multiSelect && e.target.value ? {selected:[]} : {})})}/>}
      </fieldset>;
    })}
    {error && <p role="alert">{error}</p>}
    {submit ? <footer>
      <button type="button" disabled={disabled} onClick={() => void send(true)}>跳过本次提问</button>
      <button type="button" disabled={disabled || !answers.some(a => a.selected.length || a.custom?.trim())}
        onClick={() => void send(false)}>{state === 'sending' ? '正在发送' : '提交回答'}</button>
    </footer> : <small>请在{location}回答</small>}
  </section>;
}
