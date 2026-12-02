import { randomUUID } from 'node:crypto';
import { object, ProtocolError, validId } from '../handoff/protocol.js';

export interface Question {
  id: string; question: string; header?: string; detail?: string;
  multiSelect?: true; options?: { label: string; description?: string }[];
}
export interface QuestionCard { id: string; questions: Question[] }
export interface QuestionAnswer { id: string; selected: string[]; custom?: string }

function invalid(): never { throw new ProtocolError(400, '问题或回答格式无效'); }
function field(value: unknown, limit: number) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) invalid();
  return value;
}
function list(value: unknown, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max) invalid();
  return value;
}

// Carry only the human-facing fields of ordinary questions. Approval and plan-review
// requests have separate authorization and presentation semantics.
export function questionCard(value: unknown): QuestionCard {
  const card = object(value);
  if (!validId(card.id)) invalid();
  const ids = new Set<string>();
  const questions = list(card.questions, 16).map(value => {
    const q = object(value);
    const id = field(q.id, 256);
    if (ids.has(id) || q.intent != null) invalid();
    ids.add(id);
    const options = q.options == null ? undefined : list(q.options, 32).map(value => {
      const o = object(value);
      return { label: field(o.label, 1024), ...(o.description ? { description: field(o.description, 2000) } : {}) };
    });
    return { id, question: field(q.question, 8000), ...(q.header ? {header:field(q.header,512)} : {}),
      ...(q.detail ? {detail:field(q.detail,8000)} : {}), ...(q.multiSelect === true ? {multiSelect:true as const} : {}),
      ...(options?.length ? {options} : {}) };
  });
  if (!questions.length || JSON.stringify(questions).length > 32_000) invalid();
  return { id:card.id, questions };
}

export function questionAnswers(value: unknown): QuestionAnswer[] {
  return list(value, 16).map(value => {
    const a = object(value);
    return {id:field(a.id,256), selected:list(a.selected,32).map(label => field(label,1024)),
      ...(a.custom ? {custom:field(a.custom,8000)} : {})};
  });
}

export function checkAnswers(card: QuestionCard, answers: QuestionAnswer[]) {
  if (answers.length !== card.questions.length) invalid();
  return card.questions.map(q => {
    const a = answers.find(a => a.id === q.id);
    if (!a || new Set(a.selected).size !== a.selected.length ||
        (!q.multiSelect && a.selected.length + Number(Boolean(a.custom)) > 1) ||
        a.selected.some(label => !q.options?.some(option => option.label === label))) invalid();
    return a;
  });
}

export type PendingQuestions = Map<string,{card:QuestionCard; answer(answers:QuestionAnswer[]):void}>;

export async function mirrorQuestion(request:{questions:unknown;signal?:AbortSignal}, next:()=>Promise<{answers:QuestionAnswer[]}>,
  lifetime:AbortSignal, pending:PendingQuestions, changed?:(card:QuestionCard,open:boolean)=>void) {
  if (pending.size>=8) return next();
  let card: QuestionCard;
  try { card=questionCard({id:randomUUID(),questions:request.questions}); } catch { return next(); }
  const done=new AbortController(), prior=request.signal;
  const signal=AbortSignal.any([prior ?? lifetime,lifetime,done.signal]);
  signal.throwIfAborted();
  request.signal=signal;
  const result=Promise.withResolvers<{answers:QuestionAnswer[]}>();
  const abort=()=>result.reject(signal.reason);
  signal.addEventListener('abort',abort,{once:true});
  pending.set(card.id,{card,answer(answers) {
    signal.throwIfAborted();
    const checked=checkAnswers(card,answers);
    pending.delete(card.id);
    result.resolve({answers:checked});
  }});
  try {
    changed?.(card,true);
    return await Promise.race([result.promise,next()]);
  } finally {
    pending.delete(card.id);
    signal.removeEventListener('abort',abort);
    done.abort();
    request.signal=prior;
    changed?.(card,false);
  }
}
