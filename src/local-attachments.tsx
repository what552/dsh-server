import React from 'react';
import { ReferenceChip } from '@deepseek-ai/dsh-client-ui-primitives';
import { uploadedPaths } from './sent-attachments.js';

const id = 'company-os-uploaded-file';

/** New sends use Harness's @"path" file-reference grammar. Render the older bare-path lines
 * through the native session-scoped file viewer too, without changing the local journal. */
export function mountLocalAttachments(ctx:any) {
  const registry = ctx.get?.('uiConversation')?.userText;
  if (!registry) return;
  const stop = registry.register({
    id, order:20,
    match(text:string, from:number) {
      const file = uploadedPaths(text).find(item => item.start >= from && text[item.start] === '/');
      return file && {id,start:file.start,end:file.end,data:{path:file.path,label:file.name}};
    },
  });
  const unmount = ctx.slots.register({name:'conversation.user.text.node',key:id,locale:'common',
    inject:(sessionId:string) => ({open:(path:string) => {
      const parts = path.split('/').slice(-2).map(encodeURIComponent);
      ctx.get('sidebarRight').openResource('dsh-resource://file/session/' + encodeURIComponent(sessionId) + '/' + parts.join('/'));
    }}),
  }, ({node,interactive,open}:any) => <ReferenceChip appearance="file" label={node.data.label} title={node.data.label}
    {...interactive ? {onActivate:() => open(node.data.path)} : {}}/>);
  return () => { unmount(); stop(); };
}
