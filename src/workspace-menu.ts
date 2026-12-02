export interface WorkspaceMenus {
  register(action: { id: string; target: 'workspace'; order: number; resolve(target: {workspaceId: string}):
    {id: string; label: string; run(): void}[] }): () => void;
}

// rc.5 publishes workspace context menus. rc.3 renders a fixed portal menu.
// In the older host only extend the open workspace's own rename/delete menu.
export function addSubprojectMenu(menus: WorkspaceMenus | undefined, projects: Map<string,string>, open: (path:string) => void) {
  if (menus) return menus.register({
    id:'sync.add-subproject', target:'workspace', order:150,
    resolve: ({workspaceId}) => {
      const path = projects.get(workspaceId);
      return path === undefined ? [] : [{id:'add-subproject',label:'添加子项目',run:() => open(path)}];
    },
  });
  let added: HTMLElement | undefined;
  let trigger: HTMLButtonElement | undefined;
  function update() {
    const row = document.querySelector<HTMLElement>('[data-row-key^="workspace:"][class*="menuOpen"]');
    const path = row && projects.get(row.dataset.rowKey!.slice('workspace:'.length));
    const menu = [...document.querySelectorAll<HTMLElement>('[role="menu"]')].find(el => el.getClientRects().length &&
      [...el.querySelectorAll('[role="menuitem"]')].some(item => /删除工作区|移除工作区|Delete workspace|Remove workspace/i.test(item.textContent ?? '')));
    if (!menu || path == null) { added?.remove(); added = undefined; return; }
    if (added?.isConnected && menu.contains(added)) return;
    const peer = menu.querySelector<HTMLElement>('[role="menuitem"]');
    if (!peer) return;
    trigger = row!.querySelector<HTMLButtonElement>('button[aria-label*="操作"],button[aria-label^="Workspace actions"]') ?? undefined;
    const item = document.createElement('button');
    item.type = 'button'; item.className = peer.className;
    item.setAttribute('role','menuitem'); item.textContent = '添加子项目';
    item.onclick = e => { e.stopPropagation(); trigger?.click(); open(path); };
    added = item; peer.after(item);
  }
  const observer = new MutationObserver(update);
  observer.observe(document.body,{subtree:true,childList:true,attributes:true,attributeFilter:['class','aria-expanded']});
  update();
  return () => { observer.disconnect(); added?.remove(); };
}
