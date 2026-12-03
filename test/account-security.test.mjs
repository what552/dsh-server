import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from './bundle.mjs';
const { Accounts } = await build('src/platform/accounts.ts');
const email = 'security@example.test';
const password = 'temporary-test-password';

test('IP rate limit leaves another IP usable until account-wide lockout; audit omits secrets', async t => {
  const a = new Accounts(':memory:');
  t.after(() => a.close());
  await a.create(email, password);
  for (let i = 0; i < 10; i++) await assert.rejects(a.login(email, 'wrong', '192.0.2.1'), {status:401});
  await assert.rejects(a.login(email, password, '192.0.2.1'), {status:429,message:'验证尝试过多，请在 15 分钟后重试'});
  await a.login(email, password, '192.0.2.2');
  for (let i = 0; i < 10; i++) await assert.rejects(a.login(email, 'wrong', '192.0.2.2'), {status:401});
  await assert.rejects(a.login(email, password, '192.0.2.3'), {status:429});
  const events = [...a.auditSince(email, 0)];
  assert.ok(events.some(e => e.result === 'ok' && e.ip === '192.0.2.2'));
  assert.ok(!JSON.stringify(events).includes(password));
});

test('an account lock stops strangers but not a network the account already uses, and flooding cannot reset it', async t => {
  const a = new Accounts(':memory:');
  t.after(() => a.close());
  await a.create(email, password);
  const home = await a.login(email, password, '198.51.100.1');
  a.trackLogin(a.session(home.token), '198.51.100.1', 'test browser');
  for (let i = 0; i < 20; i++) await assert.rejects(a.login(email, 'wrong', '192.0.2.' + (i % 4 + 10)), {status:401});
  await assert.rejects(a.login(email, password, '192.0.2.99'), {status:429});
  assert.ok(await a.login(email, password, '198.51.100.1'), 'the owner keeps signing in from a known network');
  for (let i = 0; i < 9000; i++) a.failedLogin('nobody@example.test', '10.' + (i >> 16 & 255) + '.' + (i >> 8 & 255) + '.' + (i & 255));
  await assert.rejects(a.login(email, password, '192.0.2.98'), {status:429}, 'flooding other addresses does not clear the lock');
  assert.ok(await a.login('nobody@example.test', 'wrong', '203.0.113.5').catch(e => e.status === 401), 'a fresh visitor is not blocked by the flood');
});

test('App renewal and the Mac execution window use independent clocks; renewing the bearer cannot renew Mac authority',async t=>{
  let now=Date.now();
  const accounts=new Accounts(':memory:',undefined,()=>now);
  t.after(()=>accounts.close());
  const user=await accounts.create(email,password);
  const device=accounts.issueMobile(await accounts.login(email,password,'127.0.0.1'),'127.0.0.1');
  const login=accounts.mobileLogin(device.token,'127.0.0.1');
  assert.equal(accounts.checkExecutionWindow(login.key,user.id,now),true,'signing in on the App opens the window');
  now+=2*60*60_000;
  assert.equal(accounts.checkExecutionWindow(login.key,user.id,now),false);
  await accounts.reverify(login,undefined,password,'127.0.0.1',true);
  assert.equal(accounts.checkExecutionWindow(login.key,user.id,now),true);
  now+=2*60*60_000-1;
  assert.equal(accounts.checkExecutionWindow(login.key,user.id,now),true);
  now+=1;
  assert.ok(accounts.mobileLogin(device.token,'127.0.0.1'));
  assert.equal(accounts.checkExecutionWindow(login.key,user.id,now),false);
  now+=29*86400000;
  assert.ok(accounts.mobileLogin(device.token,'127.0.0.1'));
  now+=30*86400000+1;
  assert.equal(accounts.mobileLogin(device.token,'127.0.0.1'),undefined);
  assert.equal(accounts.sessionActive(login.key),false);
});

test('administrator reset and revocations apply to existing sessions and paired devices', async t => {
  const a = new Accounts(':memory:');
  t.after(() => a.close());
  const account = await a.create(email, password);
  const login = await a.login(email, password, '127.0.0.1');
  const mac = a.issueDevice(account, 'test Mac', [account.spaceId]);
  await a.administer('reset-password', email, 'replacement-password');
  assert.equal(a.session(login.token), undefined);
  assert.equal(a.device(mac.token)?.account.id, account.id);
  const next = await a.login(email, 'replacement-password', '127.0.0.1');
  await a.administer('revoke-devices', email);
  assert.equal(a.device(mac.token), undefined);
  await a.administer('revoke-sessions', email);
  assert.equal(a.session(next.token), undefined);
  await a.administer('disable-user', email);
  await assert.rejects(a.login(email, 'replacement-password', '127.0.0.1'), {status:401});
});

test('changing the password signs out every other browser, App and paired computer but keeps the acting session', async t => {
  const a = new Accounts(':memory:');
  t.after(() => a.close());
  const account = await a.create(email, password);
  const acting = await a.login(email, password, '127.0.0.1');
  const other = await a.login(email, password, '127.0.0.2');
  const phone = a.issueMobile(await a.login(email, password, '127.0.0.3'), '127.0.0.3');
  const mac = a.issueDevice(account, 'test Mac', [account.spaceId]);
  // A session alone cannot change the password: the current password is required.
  await assert.rejects(a.changePassword(a.session(acting.token), 'replacement-password', undefined, undefined, '127.0.0.1'), {status:401});
  await assert.rejects(a.changePassword(a.session(acting.token), 'replacement-password', 'not-the-password', undefined, '127.0.0.1'), {status:401});
  assert.ok(a.session(other.token), 'a refused change signs nobody out');
  await a.changePassword(a.session(acting.token), 'replacement-password', password, undefined, '127.0.0.1');
  assert.ok(a.session(acting.token));
  assert.equal(a.session(other.token), undefined);
  assert.equal(a.mobileLogin(phone.token, '127.0.0.3'), undefined);
  assert.equal(a.device(mac.token), undefined);
  const again = a.issueMobile(await a.login(email, 'replacement-password', '127.0.0.4'), '127.0.0.4');
  const second = await a.login(email, 'replacement-password', '127.0.0.5');
  const fromPhone = a.mobileLogin(again.token, '127.0.0.4');
  await a.changePassword(fromPhone, 'third-replacement-password', 'replacement-password', undefined, '127.0.0.4');
  assert.ok(a.mobileLogin(again.token, '127.0.0.4'), 'the App that changed the password stays signed in');
  assert.equal(a.session(second.token), undefined);
  assert.equal(a.session(acting.token), undefined);
});

const {totpCode} = await build('src/platform/totp.ts');

test('RFC 6238 SHA1, enrollment, login challenge, replay, recovery and sudo window', async t => {
  assert.equal(totpCode(Buffer.from('12345678901234567890'),1),'287082');
  let now = Date.now();
  const ip = '192.0.2.2';
  const a = new Accounts(':memory:', Buffer.alloc(32,7), () => now);
  t.after(() => a.close());
  await a.create(email,password);
  const original = a.session((await a.login(email,password,ip)).token);
  await assert.rejects(a.beginTotp(original, 'not-the-password', ip), {status:401});
  const enrollment = await a.beginTotp(original, password, ip);
  let bits = 0, value = 0;
  const bytes = [];
  for (const letter of enrollment.secret) {
    value = value * 32 + 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(letter);
    bits += 5;
    if (bits >= 8) { bits -= 8; bytes.push(value >> bits); value &= (1 << bits) - 1; }
  }
  const code = () => totpCode(Buffer.from(bytes), Math.floor(now / 30_000));
  const recoveries = a.confirmTotp(original,code(),ip);
  assert.equal(recoveries.length,10);
  assert.ok(a.hasTotp(original.account.id));
  // With two-factor sign-in on, the current password alone does not change the password either.
  now += 30_000;
  await assert.rejects(a.changePassword(original,'two-factor-replacement',password,undefined,ip),{status:401});
  await a.changePassword(original,'two-factor-replacement',password,code(),ip);
  await assert.rejects(a.login(email,password,ip),{status:401});
  now += 30_000;
  await a.changePassword(original,password,'two-factor-replacement',code(),ip);
  const login = () => a.login(email,password,ip);
  let pending = await login();
  assert.equal(pending.token,undefined);
  assert.throws(() => a.finishLogin(pending.challenge,code(),ip),{status:401});
  now += 30_000;
  const completed = a.finishLogin(pending.challenge,code(),ip);
  assert.ok(completed.token);
  assert.throws(() => a.finishLogin(pending.challenge,code(),ip),{status:401});
  pending = await login();
  assert.ok(a.finishLogin(pending.challenge,recoveries[0],ip).token);
  pending = await login();
  assert.throws(() => a.finishLogin(pending.challenge,recoveries[0],ip),{status:401});
  now += 11 * 60_000;
  const session = a.session(completed.token);
  assert.throws(() => a.requireFresh(session),{status:428});
  await a.reverify(session,code(),undefined,ip);
  now += 30_000;
  await assert.rejects(a.disableTotp(session,'wrong password',code(),ip),{status:401});
  await a.disableTotp(session,password,code(),ip);
  assert.ok((await login()).token);
  await a.administer('reset-2fa',email);
  assert.ok((await login()).token);
});

test('signing in opens a fixed two-hour window that use never extends; verifying reopens it', async t => {
  const {MacExecution} = await build('src/platform/mac-execution.ts');
  let now = Date.now();
  const ip='192.0.2.1';
  const a=new Accounts(':memory:', undefined, () => now);
  t.after(()=>a.close());
  await a.create(email,password);
  const login=a.session((await a.login(email,password,ip)).token);
  const requests=new MacExecution(a,()=>now);
  const first=requests.consume(login.account.id,requests.issue(login,ip),true);
  assert.equal(requests.check(first),true,'signing in counts as one authorization');
  now += 2 * 60 * 60_000 - 60_000;
  assert.equal(requests.check(first,true),true);
  now += 60_000;
  assert.equal(requests.check(first,true),false,'continuous use does not extend the window');
  await a.reverify(login,undefined,password,ip,true);
  assert.equal(requests.check(first),true);
  now += 2 * 60 * 60_000;
  assert.equal(requests.check(first),false);
  await a.reverify(login,undefined,password,ip,false);
  assert.equal(requests.check(first),false,'verifying for an account change does not open the computer');
  await a.administer('restart-instance',email);
  assert.equal(a.queuedRestarts().length,1);
  const old=a.provisionWorker(login.account.id);
  a.invalidateWorker(login.account.id);
  assert.equal(a.device(old.workerDevice),undefined);
});
