import type {SharedEvent} from './protocol.js';
import {textOf} from './activity.js';
import {attachmentRefs} from '../handoff/attachments.js';

interface Data {
  callId?:string; arguments?:unknown; error?:unknown; name?:string; toolName?:string; outcome?:string;
  id?:string; jobId?:string; job?:{id?:string}; status?:string; title?:string; turn?:number; reason?:{kind?:string};
  message?:{isError?:boolean;callId?:string;toolCallId?:string;source?:{callId?:string}}; inserted?:unknown[];
}

// An empty array means this event only contains Harness input for the model.
function userMessages(event: SharedEvent): unknown[] | undefined {
  const data = event.data as Data | null;
  const user = (message:unknown) => (message as {source?:{kind?:string}} | null)?.source?.kind === 'user';
  if (event.type === 'user/message') return user(data) ? [data] : [];
  if (event.type === 'agent/inbox/spliced') return Array.isArray(data?.inserted) ? data.inserted.filter(user) : [];
}

export function visibleMobileMessage(event:SharedEvent) {
  return userMessages(event)?.length !== 0;
}

export function stepId(event:SharedEvent) {
  const data=event.data as Data|null;
  if (event.type.startsWith('job/')) return data?.jobId ?? data?.id ?? data?.job?.id;
  return data?.callId ?? data?.message?.toolCallId ?? data?.message?.source?.callId ?? data?.message?.callId;
}

// Both owners project the same native event contract. The start timestamp is
// looked up in the owner's own journal; Mac-private events never enter sync.
export function mobileMessage(seq:number,event:SharedEvent,started?:number) {
  const {type,time}=event;
  const data=event.data as Data|null;
  const key=stepId(event);
  const messages = userMessages(event);
  if (messages?.length === 0) return {seq,type,time,source:'system',hidden:true,text:'',attachments:[]};
  const parts = messages?.map(data => ({...event,seq,data})) ?? [{...event,seq}];
  const text = parts.map(textOf).filter(Boolean).join('\n');
  const source = messages ? 'user' : type === 'assistant/message' ? 'assistant'
    : type.startsWith('tool/') ? 'tool' : 'system';
  const projectedUsers = messages && parts.map(part => {
    const id = (part.data as {id?:string}).id;
    const attachments = [...attachmentRefs([part]).values()].map(({attachmentId,name,mediaType,bytes})=>({attachmentId,name,mediaType,bytes}));
    return {id, text:textOf(part), attachments};
  });
  return {seq,type,time,text,source,...(projectedUsers && {userMessages:projectedUsers}),
    attachments:[...attachmentRefs(parts).values()].map(({attachmentId,name,mediaType,bytes})=>({attachmentId,name,mediaType,bytes})),
    ...(key && type.startsWith('job/') ? {jobId:key} : key ? {callId:key} : {}),
    ...(data?.name ? {name:data.name} : {}), ...(data?.toolName ? {toolName:data.toolName} : {}),
    ...(data?.outcome ? {outcome:data.outcome} : {}), ...(started===undefined ? {} : {durationMs:Math.max(0,time-started)}),
    ...(type==='tool/call' ? {arguments:data?.arguments} : {}),
    ...(type==='tool/result' ? {status:data?.error || data?.message?.isError ? 'failed':'completed'} : {}),
    ...(type.startsWith('turn/') ? {running:type==='turn/start'?'local':null,turn:data?.turn,reason:data?.reason?.kind} : {}),
    ...(type==='session/title' ? {title:data?.title} : {}), ...(data?.status ? {status:data.status} : {})};
}
