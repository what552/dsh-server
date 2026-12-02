import { readFile } from 'node:fs/promises';

const [input] = process.argv.slice(2);
if (!input) throw new Error('Usage: node scripts/chromium-seccomp.mjs <docker-default.json>');
const profile = JSON.parse(await readFile(input, 'utf8'));
const namespaceMask = 0x7e020000; // Docker's clone namespace flag mask on arm64 and amd64.
if (profile.defaultAction !== 'SCMP_ACT_ERRNO' || !Array.isArray(profile.syscalls) ||
    !profile.syscalls.some((rule) => rule.names.includes('clone') && rule.action === 'SCMP_ACT_ALLOW' &&
      rule.args?.some((arg) => arg.index === 0 && arg.value === namespaceMask && arg.op === 'SCMP_CMP_MASKED_EQ' && !arg.valueTwo))) {
  throw new Error('Expected a Docker default seccomp profile with masked clone namespace rules');
}

const user = 0x10000000;
const pid = 0x20000000;
const net = 0x40000000;
// Chromium tests each namespace, launches its zygote, then forks renderers in a nested PID namespace.
for (const flags of [user, user | pid, user | net, user | pid | net, pid]) {
  profile.syscalls.push({
    names: ['clone'], action: 'SCMP_ACT_ALLOW',
    includes: { arches: ['arm64', 'amd64'] },
    args: [{ index: 0, value: namespaceMask, valueTwo: flags, op: 'SCMP_CMP_MASKED_EQ' }],
  });
}
profile.syscalls.push({
  names: ['unshare'], action: 'SCMP_ACT_ALLOW',
  includes: { arches: ['arm64', 'amd64'] },
  args: [{ index: 0, value: user, op: 'SCMP_CMP_EQ' }],
});
process.stdout.write(JSON.stringify(profile, null, 2) + '\n');
