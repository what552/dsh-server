import { createHash } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const owned = 'io.harness-sync.account';
const accountIdPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

export function workerNetwork(id: string) {
  if (!accountIdPattern.test(id)) throw new Error('云端账号标识无效');
  return {name:'harness-net-'+id, bridge:'hsw'+createHash('sha256').update(id).digest('hex').slice(0,12)};
}

async function inspect(name: string) {
  try {
    return JSON.parse((await run('docker',['network','inspect',name],{timeout:8000})).stdout)[0];
  } catch (error) {
    if (/network .* not found|No such network/i.test((error as {stderr?:string}).stderr ?? '')) return;
    throw error;
  }
}

export async function ensureWorkerNetwork(id: string) {
  const {name,bridge} = workerNetwork(id);
  let network = await inspect(name);
  if (!network) {
    try {
      await run('docker',['network','create','--driver','bridge','--label',owned+'='+id,
        '--opt','com.docker.network.bridge.enable_icc=false','--opt','com.docker.network.bridge.name='+bridge,name],{timeout:12000});
    } catch (error) {
      if (!/already exists/i.test((error as {stderr?:string}).stderr ?? '')) throw error;
    }
    network = await inspect(name);
  }
  if (network?.Driver !== 'bridge' || network.EnableIPv6 || network.Labels?.[owned] !== id ||
      network.Options?.['com.docker.network.bridge.enable_icc'] !== 'false' ||
      network.Options?.['com.docker.network.bridge.name'] !== bridge) throw new Error('账号网桥配置与平台要求不符');
  const gateway = network.IPAM?.Config?.find((item:{Gateway?:string})=>isIPv4(item.Gateway ?? ''))?.Gateway;
  if (!gateway) throw new Error('账号网桥缺少 IPv4 网关');
  return {name, gateway:String(gateway)};
}

export async function removeWorkerNetwork(id: string) {
  const {name} = workerNetwork(id);
  const network = await inspect(name);
  if (network?.Labels?.[owned] === id) await run('docker',['network','rm',name],{timeout:8000});
}

export function workerCallbackHost(gateway: string, platform = process.platform) {
  return platform === 'darwin' ? 'host.docker.internal' : gateway;
}
