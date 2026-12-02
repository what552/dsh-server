import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Menu, IconEllipsisOutlineMedium, IconSettingsOutlineMedium, IconPaperPlaneOutlineMedium, IconUserOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives';

// Public feedback form shipped with the pinned Harness Web client.
const feedback = 'https://trtgsjkv6r.feishu.cn/share/base/form/shrcnlCoGElW7MQznGy9r3YYXcg?hide_uid=1&hide_device_info=1&hide_harness_version=1';

export function CloudAccountMenu({wide, openSettings, settingsShortcut}: {
  wide:boolean; openSettings():void; settingsShortcut?:{keys:string[];aria:string};
}) {
  const [open,setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const zh = (document.documentElement.lang || navigator.language).startsWith('zh');
  const more = zh ? '更多' : 'More';
  return <Menu open={open} side="top" portal autoFocus
    anchor={<button type="button" ref={trigger} aria-label={more} title={more} aria-haspopup="menu" aria-expanded={open}
      style={{display:'inline-flex',alignItems:'center',gap:8,padding:'6px 8px',font:'inherit',color:'inherit',background:'transparent',border:0,cursor:'pointer'}}
      onClick={() => setOpen(value=>!value)}><IconEllipsisOutlineMedium size={14}/>{wide && more}</button>}
    items={[
      {id:'settings',label:zh?'设置':'Settings',icon:<IconSettingsOutlineMedium size={16}/>,shortcut:settingsShortcut},
      {id:'feedback',label:zh?'Harness 意见反馈':'Harness feedback',icon:<IconPaperPlaneOutlineMedium size={16}/>},
      {id:'account',label:zh?'平台账号':'Platform account',icon:<IconUserOutlineMedium size={16}/>},
    ]}
    onClose={() => setOpen(false)} onSelect={(id:string) => {
      setOpen(false);
      trigger.current?.focus();
      if (id === 'account') window.location.assign('/account');
      if (id === 'settings') openSettings();
      if (id === 'feedback') window.open(feedback,'_blank','noopener,noreferrer');
    }}/>;
}

type ModelSnapshot = {
  status:string;
  credentialError?:string | null;
  rows: {entry:{active:boolean;provider:string}; apiKeyEnv?:string; credential?:{configured:boolean}; accountAvailable?:boolean}[];
};
type ModelController = {
  load():Promise<void>;
  store:{subscribe(callback:()=>void):()=>void; getSnapshot():ModelSnapshot};
};

function ModelNotice({controller, openModels}: {controller:ModelController; openModels():void}) {
  const snapshot = useSyncExternalStore(cb => controller.store.subscribe(cb), () => controller.store.getSnapshot());
  useEffect(() => {
    if (controller.store.getSnapshot().status === 'idle') void controller.load().catch(()=>{});
  },[controller]);
  if (snapshot.status !== 'ready' || snapshot.credentialError || snapshot.rows.some(row =>
    row.entry.active && (row.entry.provider === 'deepseek-account' ? row.accountAvailable :
      row.apiKeyEnv === undefined || row.credential?.configured))) return null;
  return <button type="button" title="打开当前工作区的模型设置" onClick={openModels}>云端尚未配置模型 · 配置模型</button>;
}

export function CloudModelNotice({controller,openModels}: {controller?:ModelController;openModels():void}) {
  return controller ? <ModelNotice controller={controller} openModels={openModels}/> : null;
}
