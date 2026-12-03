// Updates of this plugin go through DeepSeek Harness's own plugin manager: it reads the npm registry, checks the
// version declares a bundle and accepts the running Harness, installs it with the registry's integrity check, and
// restores the old version if the install fails. The plugin only asks and shows the answer; the server never ships code.

export type RemoteAnswer<T> = { ok: true; value: T } | { ok: false; error: { message: string } };

export interface PublishedVersion {
  version: string;
  tags: readonly string[];
  prerelease: boolean;
  bundle?: boolean;
  deprecated?: string;
  incompatible?: unknown;
}

export type VersionList =
  | { status: 'listed'; installed: string; registry: string; versions: readonly PublishedVersion[] }
  | { status: 'refused'; problem: string; reason?: string };

export interface ChangeResult {
  changed: boolean;
  application: 'applied' | 'restart-required' | 'overridden' | 'failed' | 'cancelled';
  error?: { code?: string; diagnostic?: string };
}

export interface UpdateResult { from: string; to: string; result: ChangeResult; restore?: ChangeResult }

/** The parts of Harness's plugin manager this plugin calls, through the client's remote connection. */
export interface PluginManagerRemote {
  listVersions(name: string, options: { registry?: string }): Promise<RemoteAnswer<VersionList>>;
  updateBundle(name: string, version: string, options: { registry?: string; requestId?: string }): Promise<RemoteAnswer<UpdateResult>>;
}

export interface AvailableUpdate { installed: string; version: string; registry: string }

/**
 * The version to offer: the one tagged latest when it is newer, otherwise the newest; never one that is deprecated,
 * rejects the running Harness, or is not a bundle. Nothing when the plugin was not installed from a registry.
 */
export function chooseUpdate(list: VersionList | undefined): AvailableUpdate | undefined {
  if (list?.status !== 'listed') return;
  const usable = list.versions.filter(item => !item.deprecated && item.incompatible === undefined && item.bundle !== false);
  const pick = usable.find(item => item.tags.includes('latest')) ?? usable[0];
  return pick && { installed: list.installed, version: pick.version, registry: list.registry };
}

/** What to tell the person once Harness answers the update. */
export function updateOutcome(answer: RemoteAnswer<UpdateResult>): { tone: 'good' | 'bad'; text: string } {
  if (!answer.ok) return { tone: 'bad', text: '更新没有完成：' + answer.error.message };
  const { result, to, restore } = answer.value;
  if (result.application === 'applied' || result.application === 'overridden') return { tone: 'good', text: `已更新到 ${to}，正在重新加载插件。` };
  if (result.application === 'restart-required') return { tone: 'good', text: `已更新到 ${to}，重启 Harness 后生效。` };
  if (result.application === 'cancelled') return { tone: 'bad', text: '更新已取消，仍在使用原来的版本。' };
  const why = result.error?.diagnostic ? '：' + result.error.diagnostic.slice(0, 200) : '';
  const kept = restore && restore.application !== 'failed' ? '已恢复原来的版本。' : '';
  return { tone: 'bad', text: `更新失败${why}。${kept}` };
}
