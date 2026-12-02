export interface ContainerLimits {memoryMiB:number; cpus:number; pids:number}

export function containerSecurity(config: Partial<ContainerLimits> = {}, uid = process.getuid?.(), gid = process.getgid?.()) {
  const {memoryMiB=2048, cpus=1.5, pids=512} = config;
  if (!Number.isSafeInteger(memoryMiB) || memoryMiB < 64 || !Number.isFinite(cpus) || cpus < 0.01 ||
      !Number.isSafeInteger(pids) || pids < 1) throw new Error('账号容器资源上限无效');
  if (!Number.isSafeInteger(uid) || !Number.isSafeInteger(gid) || !uid || uid < 0 || gid == null || gid < 0) {
    throw new Error('平台须由非 root 服务账号运行，以同一 UID 挂载私有数据目录');
  }
  return ['--user', uid + ':' + gid, '--cap-drop=ALL', '--security-opt', 'no-new-privileges=true',
    '--memory', memoryMiB + 'm', '--memory-swap', memoryMiB + 'm', '--cpus', String(cpus), '--pids-limit', String(pids)];
}
