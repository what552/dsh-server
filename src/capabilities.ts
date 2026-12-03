import manifest from '../packages/plugin/package.json' with {type:'json'};

export const CAPABILITIES_PATH = '/api/v1/capabilities';
export const PLUGIN_NAME = manifest.name;
export const PLUGIN_VERSION = manifest.version;
export const MINIMUM_PLUGIN_VERSION = '0.12.0-alpha.1';

const features = ['sync', 'cloudInstance', 'remoteControl', 'totp', 'passkey', 'billing', 'notifications',
  'scheduledTasks', 'imageGen', 'videoGen', 'asr', 'search', 'webPdf', 'mobileApi','mobilePermission','mobileModel','mobileAsr','mobileDrive','mobileAccount','mobileQuestions'] as const;
export type Feature = typeof features[number];
const methods = ['password', 'browserPairing'] as const;
type Method = typeof methods[number];

export interface Capabilities {
  mobileApiVersion?: number;
  remoteExecutionWindowSeconds?: number;
  name: string;
  version: string;
  minPluginVersion: string;
  features: Partial<Record<Feature, boolean>>;
  loginMethods: Method[];
}

const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\w-]+(?:\.[\w-]+)*))?(?:\+[\w-]+(?:\.[\w-]+)*)?$/;
const numeric = /^\d+$/;

function parseVersion(value: unknown) {
  if (typeof value !== 'string' || value.length > 100 || value.includes('_')) return;
  const match = semver.exec(value);
  if (!match) return;
  const pre = match[4]?.split('.') ?? [];
  if (pre.some(part => numeric.test(part) && part.length > 1 && part.startsWith('0'))) return;
  return { core: match.slice(1, 4).map(BigInt), pre };
}

export function compareVersions(actual: string, minimum: string) {
  const a = parseVersion(actual), b = parseVersion(minimum);
  if (!a || !b) throw new Error('插件版本格式无效');
  for (let i = 0; i < a.core.length; i++) {
    if (a.core[i] !== b.core[i]) return a.core[i] < b.core[i] ? -1 : 1;
  }
  if (!a.pre.length || !b.pre.length) return Math.sign(b.pre.length - a.pre.length);
  for (let i = 0; i < Math.min(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i], y = b.pre[i];
    if (x === y) continue;
    const xn = numeric.test(x), yn = numeric.test(y);
    if (xn && yn) return BigInt(x) < BigInt(y) ? -1 : 1;
    if (xn !== yn) return xn ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return Math.sign(a.pre.length - b.pre.length);
}

export function upgradeMessage(capabilities: Capabilities, current = PLUGIN_VERSION) {
  return compareVersions(current, capabilities.minPluginVersion) < 0 ?
    `此服务器要求插件 ${capabilities.minPluginVersion} 或更高版本。当前版本为 ${current}，请升级插件后重试。` : undefined;
}

const legacy: Capabilities = {
  name: 'Harness Sync', version: '0.0.0', minPluginVersion: '0.0.0',
  features: { sync: true, cloudInstance: true, remoteControl: true, totp: true, asr: true, webPdf: true },
  loginMethods: ['password'],
};

export class CapabilitiesUnavailable extends Error {}

export async function discoverCapabilities(base: string, signal?: AbortSignal): Promise<Capabilities> {
  const response = await fetch(base + CAPABILITIES_PATH, {
    credentials: 'omit', redirect: 'error',
    signal: AbortSignal.any([AbortSignal.timeout(8_000), ...(signal ? [signal] : [])]),
  }).catch(cause => {
    signal?.throwIfAborted();
    throw new CapabilitiesUnavailable('暂时无法读取服务器能力清单', { cause });
  });
  // Earlier Harness and standalone Drive servers may reject this previously unknown route.
  if ([401, 404, 405, 501].includes(response.status)) {
    await response.body?.cancel();
    return legacy;
  }
  if (!response.ok) {
    await response.body?.cancel();
    const Failure = response.status >= 500 || response.status === 429 ? CapabilitiesUnavailable : Error;
    throw new Failure(`无法读取服务器能力清单（HTTP ${response.status}）`);
  }
  const data = await response.json().catch(() => null);
  if (!data || typeof data.name !== 'string' || !data.name.trim() || data.name.length > 100 ||
      !parseVersion(data.version) || !parseVersion(data.minPluginVersion) || !data.features ||
      typeof data.features !== 'object' || Array.isArray(data.features) ||
      !Array.isArray(data.loginMethods) || data.loginMethods.some((item: unknown) => typeof item !== 'string') ||
      features.some(feature => Object.hasOwn(data.features, feature) && typeof data.features[feature] !== 'boolean')) {
    throw new Error('服务器能力清单格式无效');
  }
  return { ...(Number.isSafeInteger(data.remoteExecutionWindowSeconds) && data.remoteExecutionWindowSeconds > 0 ? {remoteExecutionWindowSeconds:data.remoteExecutionWindowSeconds} : {}),
    ...(Number.isSafeInteger(data.mobileApiVersion) && data.mobileApiVersion>0 ? {mobileApiVersion:data.mobileApiVersion} : {}), name: data.name, version: data.version, minPluginVersion: data.minPluginVersion,
    features: Object.fromEntries(features.map(feature => [feature, data.features[feature] === true])),
    loginMethods: methods.filter(method => data.loginMethods.includes(method)) };
}
