import { REMOTE_EXECUTION_WINDOW_SECONDS } from '../routes.js';
import type { AuditEvent, AuditSink } from './adapters.js';
import { randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { digest, ProtocolError } from '../handoff/protocol.js';

import { base32, matchStep, seal, unseal } from './totp.js';

const VERIFY_MS = 10 * 60_000;
const CHALLENGE_MS = 5 * 60_000;
const derive = promisify(scrypt);
const SESSION_MS = 12 * 60 * 60_000;
const DEVICE_MS = 30 * 24 * 60 * 60_000;
const ATTEMPTS_MS = 15 * 60_000;
export const SESSION_COOKIE = '__Host-harness_account';
const secret = () => randomBytes(32).toString('base64url');
const TOKEN = /^[\w-]{43}$/;

export interface Account {
  id: string;
  email: string;
  spaceId: string;
  localToken: string;
  workerToken: string; // sha256 of the Authorization header, stored as hex
  workerDevice: string; // sha256 of the device token, stored as hex
}

interface AccountRow extends Account { salt: string; passwordHash: string }
export interface Login { account: Account; key: string; expires: number }

export interface WorkerCredentials { workerToken: string; workerDevice: string }

export function matchesDigest(candidate: string, hex: string) {
  return /^[a-f0-9]{64}$/.test(hex) && timingSafeEqual(Buffer.from(digest(candidate), 'hex'), Buffer.from(hex, 'hex'));
}

export class Accounts {
  readonly db: DatabaseSync;
  private readonly attempts = new Map<string, { count: number; until: number }>();
  private readonly locked = new Map<string, number>();
  private checking = 0;

  constructor(database: string, private readonly masterKey?: Buffer, private readonly now = Date.now,
    private readonly mode: 'single' | 'multi' = 'multi', private readonly sink?: AuditSink) {
    this.db = new DatabaseSync(database);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=5000;
      PRAGMA foreign_keys=ON;
      PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, salt TEXT NOT NULL, passwordHash TEXT NOT NULL,
        spaceId TEXT NOT NULL UNIQUE, localToken TEXT NOT NULL, workerToken TEXT NOT NULL, workerDevice TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS account_sessions (
        token TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id), expires INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id), name TEXT NOT NULL,
        token TEXT NOT NULL UNIQUE, expires INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS mobile_devices (
        device_id TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
        session_key TEXT NOT NULL UNIQUE REFERENCES account_sessions(token) ON DELETE CASCADE,
        push_platform TEXT, push_token TEXT
      );
      CREATE TRIGGER IF NOT EXISTS mobile_session_removed BEFORE DELETE ON account_sessions BEGIN
        UPDATE devices SET revoked=1 WHERE id=(SELECT device_id FROM mobile_devices WHERE session_key=OLD.token);
      END;
      CREATE TRIGGER IF NOT EXISTS mobile_device_revoked AFTER UPDATE OF revoked ON devices WHEN NEW.revoked=1 AND OLD.revoked=0 BEGIN
        DELETE FROM account_sessions WHERE token=(SELECT session_key FROM mobile_devices WHERE device_id=NEW.id);
      END;
      CREATE TABLE IF NOT EXISTS browser_paired_devices (
        device_id TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS device_activity (
        device_id TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
        created INTEGER, last_seen INTEGER, last_ip TEXT
      );
      CREATE TABLE IF NOT EXISTS session_activity (
        session_key TEXT PRIMARY KEY REFERENCES account_sessions(token) ON DELETE CASCADE,
        browser TEXT NOT NULL, created INTEGER NOT NULL, last_seen INTEGER NOT NULL, last_ip TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS account_totp (
        account_id TEXT PRIMARY KEY REFERENCES accounts(id), secret TEXT NOT NULL, last_step INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS totp_enrollments (
        session_key TEXT PRIMARY KEY REFERENCES account_sessions(token) ON DELETE CASCADE,
        secret TEXT NOT NULL, expires INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS recovery_codes (
        account_id TEXT NOT NULL REFERENCES accounts(id), code TEXT NOT NULL, PRIMARY KEY(account_id, code)
      );
      CREATE TABLE IF NOT EXISTS login_challenges (
        token TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id), expires INTEGER NOT NULL, ip TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS session_security (
        session_key TEXT PRIMARY KEY REFERENCES account_sessions(token) ON DELETE CASCADE,
        verified INTEGER NOT NULL DEFAULT 0, remote_until INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS audit_events (
        ts INTEGER NOT NULL, account_id TEXT REFERENCES accounts(id), ip TEXT NOT NULL,
        action TEXT NOT NULL, target TEXT NOT NULL, result TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS audit_by_account ON audit_events(account_id, ts);
      CREATE TABLE IF NOT EXISTS cloud_workers (account_id TEXT PRIMARY KEY REFERENCES accounts(id));
      CREATE TABLE IF NOT EXISTS worker_inventory (account_id TEXT PRIMARY KEY);
      INSERT OR IGNORE INTO worker_inventory SELECT account_id FROM cloud_workers;
      CREATE TABLE IF NOT EXISTS worker_restarts (account_id TEXT PRIMARY KEY, generation TEXT NOT NULL);
    `);
    this.db.exec('BEGIN IMMEDIATE');
    let migrated = false;
    try {
      for (const row of this.db.prepare('SELECT id,workerToken,workerDevice FROM accounts WHERE length(workerToken) != 64 OR length(workerDevice) != 64').all()) {
        const token = String(row.workerToken), device = String(row.workerDevice);
        if (!TOKEN.test(token) || !TOKEN.test(device)) throw new Error('旧版云端凭证格式无效，数据库迁移已中止');
        this.db.prepare('UPDATE accounts SET workerToken=?,workerDevice=? WHERE id=?')
          .run(digest('Bearer ' + token), digest(device), row.id);
        migrated = true;
      }
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); this.db.close(); throw error; }
    if (migrated) this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  }

  close() { this.db.close(); }

  accountCount() { return Number(this.db.prepare('SELECT count(*) AS count FROM accounts').get()?.count); }

  checkExecutionWindow(key: string, accountId: string | undefined, now: number, until?: number) {
    if (!this.sessionActive(key, accountId)) return false;
    if (until !== undefined) return Boolean(this.db.prepare(
      'UPDATE session_security SET remote_until=? WHERE session_key=? AND remote_until>?').run(until, key, now).changes);
    return Boolean(this.db.prepare('SELECT 1 FROM session_security WHERE session_key=? AND remote_until>?').get(key, now));
  }

  account(id: string) {
    return this.db.prepare('SELECT * FROM accounts WHERE id=? AND enabled=1').get(id) as unknown as Account | undefined;
  }

  markCloudActive(id: string) {
    this.db.prepare('INSERT OR IGNORE INTO cloud_workers(account_id) VALUES (?)').run(id);
    this.db.prepare('INSERT OR IGNORE INTO worker_inventory VALUES (?)').run(id);
  }

  staleWorkers() {
    return this.db.prepare(`SELECT w.account_id AS id FROM worker_inventory w LEFT JOIN accounts a ON w.account_id=a.id
      WHERE a.id IS NULL OR a.enabled=0`).all().map(row=>String(row.id));
  }

  workerRemoved(id:string) {
    this.db.prepare('DELETE FROM cloud_workers WHERE account_id=?').run(id);
    this.db.prepare('DELETE FROM worker_inventory WHERE account_id=?').run(id);
    this.db.prepare('DELETE FROM worker_restarts WHERE account_id=?').run(id);
  }

  queuedRestarts() {
    return this.db.prepare('SELECT account_id AS id,generation FROM worker_restarts').all()
      .map(row=>({id:String(row.id),generation:String(row.generation)}));
  }

  restartCompleted(id:string,generation:string) {
    this.db.prepare('DELETE FROM worker_restarts WHERE account_id=? AND generation=?').run(id,generation);
  }

  activeCloudAccounts() {
    return this.db.prepare('SELECT a.* FROM accounts a JOIN cloud_workers w ON a.id=w.account_id WHERE a.enabled=1').all() as unknown as Account[];
  }

  private validatePassword(password: unknown): asserts password is string {
    if (typeof password !== 'string' || password.length < 12 || password.length > 1024) {
      throw new ProtocolError(400, '密码需要 12 至 1024 个字符');
    }
  }

  async create(emailValue: unknown, password: unknown) {
    const email = typeof emailValue === 'string' ? emailValue.trim().toLowerCase() : '';
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ProtocolError(400, '邮箱地址无效');
    this.validatePassword(password);
    const salt = randomBytes(16).toString('hex');
    const passwordHash = (await derive(password, salt, 64) as Buffer).toString('hex');
    const account = { id: randomUUID(), email, spaceId: randomUUID(), localToken: secret(), workerToken: digest('Bearer ' + secret()), workerDevice: digest(secret()) };
    const result = this.db.prepare(`INSERT INTO accounts(id,email,salt,passwordHash,spaceId,localToken,workerToken,workerDevice)
      SELECT ?,?,?,?,?,?,?,? WHERE ?=0 OR NOT EXISTS (SELECT 1 FROM accounts) ON CONFLICT(email) DO NOTHING`).run(account.id, email, salt, passwordHash,
      account.spaceId, account.localToken, account.workerToken, account.workerDevice, Number(this.mode === 'single'));
    if (!result.changes) throw new ProtocolError(409, this.mode === 'single' ?
      '单账号模式已有账号，请迁移到多账号模式后再添加' : '该邮箱已存在');
    return account;
  }

  private checkRate(email: string, peer: string, accountId?: string) {
    const now = this.now();
    for (const [id, attempt] of this.attempts) if (attempt.until <= now) this.attempts.delete(id);
    for (const [id, expiry] of this.locked) if (expiry <= now) this.locked.delete(id);
    // Bound memory by forgetting the oldest per-IP counters. Account counters and locks are never evicted,
    // so flooding from many addresses cannot reset an account or shut every other visitor out.
    for (const key of this.attempts.keys()) {
      if (this.attempts.size < 8192) break;
      if (key.startsWith('ip:') && key !== 'ip:' + peer) this.attempts.delete(key);
    }
    const ipCount = this.attempts.get('ip:' + peer)?.count ?? 0;
    // A network the account already signed in from keeps working while strangers trip the account lock,
    // so guessing someone's email cannot lock them out of their own devices.
    const lockedOut = this.locked.has(email) && !(accountId && this.knownPeer(accountId, peer));
    if (this.checking >= 8 || ipCount >= 10 || lockedOut) {
      this.audit('login', 'limited', accountId, peer);
      const until = Math.max(this.locked.get(email) ?? now, ipCount >= 10 ? this.attempts.get('ip:' + peer)!.until : now);
      const minutes = Math.ceil((until-now)/60_000);
      throw new ProtocolError(429, minutes ? `验证尝试过多，请在 ${minutes} 分钟后重试` : '验证请求繁忙，请稍后再试');
    }
  }

  private knownPeer(accountId: string, peer: string) {
    return Boolean(this.db.prepare(`SELECT 1 FROM session_activity t JOIN account_sessions s ON s.token=t.session_key
        WHERE s.account_id=? AND s.expires>? AND t.last_ip=?
      UNION ALL SELECT 1 FROM device_activity t JOIN devices d ON d.id=t.device_id
        WHERE d.account_id=? AND d.revoked=0 AND d.expires>? AND t.last_ip=? LIMIT 1`)
      .get(accountId, this.now(), peer, accountId, this.now(), peer));
  }

  private failedLogin(email: string, peer: string, accountId?: string) {
    const now = this.now();
    const keys = ['ip:' + peer, ...(accountId ? ['account:' + accountId] : [])];
    for (const key of keys) {
      const prior = this.attempts.get(key);
      const attempt = prior && prior.until > now ? prior : { count: 0, until: now + ATTEMPTS_MS };
      this.attempts.set(key, attempt);
      if (++attempt.count >= 20 && key.startsWith('account:')) this.locked.set(email, now + ATTEMPTS_MS);
    }
  }

  private async passwordMatches(password: unknown, row?: AccountRow) {
    if (typeof password !== 'string' || password.length > 1024) return false;
    this.checking++;
    let calculated: Buffer;
    try { calculated = await derive(password, row?.salt ?? '0'.repeat(32), 64) as Buffer; }
    finally { this.checking--; }
    return timingSafeEqual(calculated, Buffer.from(row?.passwordHash ?? '0'.repeat(128), 'hex')) && Boolean(row);
  }

  async login(emailValue: unknown, password: unknown, peer: string, browser = '') {
    const email = typeof emailValue === 'string' ? emailValue.trim().toLowerCase() : '';
    const row = email && email.length <= 254 ? this.db.prepare('SELECT * FROM accounts WHERE email=? AND enabled=1').get(email) as unknown as AccountRow | undefined : undefined;
    this.checkRate(email, peer, row?.id);
    const correct = await this.passwordMatches(password,row);
    const stillCurrent = row && this.db.prepare('SELECT 1 FROM accounts WHERE id=? AND enabled=1 AND passwordHash=?').get(row.id,row.passwordHash);
    if (!correct || !row || !stillCurrent) {
      this.failedLogin(email, peer, row?.id);
      this.audit('login', 'denied', row?.id, peer);
      throw new ProtocolError(401, '邮箱或密码有误');
    }
    if (this.hasTotp(row.id)) {
      this.db.prepare('DELETE FROM login_challenges WHERE expires<=? OR (account_id=? AND ip=?)').run(this.now(), row.id, peer);
      const challenge = secret();
      this.db.prepare('INSERT INTO login_challenges VALUES (?,?,?,?)').run(digest(challenge), row.id, this.now()+CHALLENGE_MS, peer);
      return { challenge };
    }
    this.audit('login', 'ok', row.id, peer);
    return this.openSession(row,peer,browser);
  }

  private openSession(row: Account, peer: string, browser: string) {
    const now = this.now();
    const token = secret();
    this.db.prepare('DELETE FROM account_sessions WHERE expires<=?').run(now);
    this.db.prepare('INSERT INTO account_sessions(token,account_id,expires) VALUES (?,?,?)').run(digest(token), row.id, now + SESSION_MS);
    // Signing in counts as one authorization: the computer can be used for the fixed window without verifying again.
    this.db.prepare('INSERT INTO session_security(session_key,verified,remote_until) VALUES (?,?,?)')
      .run(digest(token), this.now(), this.now() + REMOTE_EXECUTION_WINDOW_SECONDS * 1000);
    this.db.prepare('INSERT INTO session_activity VALUES (?,?,?,?,?)').run(digest(token),browser.slice(0,256),now,now,peer);
    return { account: row, token, duration: SESSION_MS };
  }

  session(token?: string): Login | undefined {
    if (!token || !TOKEN.test(token)) return;
    const key = digest(token);
    const row = this.db.prepare(`SELECT a.*, s.expires FROM account_sessions s JOIN accounts a ON a.id=s.account_id
      WHERE s.token=? AND s.expires>? AND a.enabled=1`).get(key, this.now()) as unknown as (Account & { expires: number }) | undefined;
    if (row) return { account: row, key, expires: row.expires };
  }

  sessionActive(key: string, accountId?: string) {
    return Boolean(this.db.prepare(`SELECT 1 FROM account_sessions s JOIN accounts a ON a.id=s.account_id
      WHERE s.token=? AND s.expires>? AND a.enabled=1 AND (? IS NULL OR s.account_id=?)`).get(key,this.now(),accountId ?? null,accountId ?? null));
  }

  logout(session: Login) { this.db.prepare('DELETE FROM account_sessions WHERE token=?').run(session.key); }

  device(token?: string, peer?: string) {
    if (!token || !TOKEN.test(token)) return;
    const row = this.db.prepare(`SELECT a.*, d.id AS device_id, EXISTS(
        SELECT 1 FROM browser_paired_devices p WHERE p.device_id=d.id) AS browser_paired
      FROM devices d JOIN accounts a ON a.id=d.account_id
      WHERE d.token=? AND d.expires>? AND d.revoked=0 AND a.enabled=1 AND NOT EXISTS (SELECT 1 FROM mobile_devices m WHERE m.device_id=d.id)`).get(digest(token), this.now()) as unknown as (Account & {device_id:string;browser_paired:number}) | undefined;
    if (row) {
      if (peer) this.db.prepare(`INSERT INTO device_activity(device_id,last_seen,last_ip) VALUES (?,?,?)
        ON CONFLICT(device_id) DO UPDATE SET last_seen=excluded.last_seen,last_ip=excluded.last_ip
        WHERE device_activity.last_seen IS NULL OR device_activity.last_seen<=excluded.last_seen-60000`).run(row.device_id,this.now(),peer);
      return { account: row, role: 'local' as const, id:row.device_id, browserPaired:row.browser_paired === 1 };
    }
    const worker = this.db.prepare('SELECT * FROM accounts WHERE workerDevice=? AND enabled=1').get(digest(token)) as unknown as Account | undefined;
    if (worker && matchesDigest(token, worker.workerDevice)) return { account: worker, role: 'cloud' as const };
  }

  // The bearer is independent of the private Web session used by the Mac execution guard.
  issueMobile(login: { account: Account; token: string }, ip: string, platform: 'ios' | 'android' = 'ios') {
    // A distinct wire format also prevents older servers interpreting an App bearer as a paired Mac on rollback.
    const key = digest(login.token), token = 'mob_' + secret(), id = randomUUID(), now = this.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!this.sessionActive(key,login.account.id)) throw new ProtocolError(401,'登录已失效');
      this.db.prepare('INSERT INTO devices(id,account_id,name,token,expires) VALUES (?,?,?,?,?)')
        .run(id,login.account.id,platform==='android'?'Android · App':'iPhone · App',digest(token),now+DEVICE_MS);
      this.db.prepare('INSERT INTO mobile_devices(device_id,session_key) VALUES (?,?)').run(id,key);
      this.db.prepare('INSERT INTO device_activity VALUES (?,?,?,?)').run(id,now,now,ip);
      this.db.prepare('UPDATE account_sessions SET expires=? WHERE token=?').run(now+DEVICE_MS,key);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    return {deviceId:id, token, expiresAt:now+DEVICE_MS};
  }

  mobileLogin(token: string | undefined, ip: string) {
    if (!token || !/^mob_[\w-]{43}$/.test(token)) return;
    const now = this.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare(`SELECT d.id,d.account_id,m.session_key FROM devices d JOIN mobile_devices m ON d.id=m.device_id
        JOIN account_sessions s ON s.token=m.session_key JOIN accounts a ON a.id=d.account_id
        WHERE d.token=? AND d.revoked=0 AND a.enabled=1 AND d.expires>? AND s.expires>?`).get(digest(token),now,now);
      if (!row) { this.db.exec('COMMIT'); return; }
      const id = String(row.id), key = String(row.session_key), expires = now+DEVICE_MS;
      const account = this.account(String(row.account_id))!;
      this.db.prepare('UPDATE devices SET expires=? WHERE id=?').run(expires,id);
      this.db.prepare('UPDATE account_sessions SET expires=? WHERE token=?').run(expires,key);
      this.db.prepare('UPDATE device_activity SET last_seen=?,last_ip=? WHERE device_id=?').run(now,ip,id);
      this.db.exec('COMMIT');
      return {account,key,expires,deviceId:id};
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  registerPush(id: string, platform: unknown, token: unknown) {
    if (typeof platform !== 'string' || !['apns','fcm'].includes(platform) || typeof token !== 'string' ||
        !/^[A-Za-z0-9_:.-]{16,4096}$/.test(token)) throw new ProtocolError(400,'推送登记无效');
    if (!this.db.prepare('UPDATE mobile_devices SET push_platform=?,push_token=? WHERE device_id=?').run(platform,token,id).changes)
      throw new ProtocolError(401,'设备已失效');
  }

  hasTotp(id: string) { return Boolean(this.db.prepare('SELECT 1 FROM account_totp WHERE account_id=?').get(id)); }

  private key() {
    if (!this.masterKey) throw new ProtocolError(503, '平台尚未配置二次验证主密钥');
    return this.masterKey;
  }

  private consumeCode(id: string, code: unknown, recovery: boolean, peer: string) {
    const data = this.db.prepare('SELECT secret,last_step FROM account_totp WHERE account_id=?').get(id);
    if (!data) return false;
    const step = matchStep(unseal(String(data.secret), this.key(), id), code, Number(data.last_step), this.now());
    if (step !== undefined) {
      return Boolean(this.db.prepare('UPDATE account_totp SET last_step=? WHERE account_id=? AND last_step<?').run(step,id,step).changes);
    }
    if (recovery && typeof code === 'string' && /^[a-f0-9]{24}$/i.test(code)) {
      const used = this.db.prepare('DELETE FROM recovery_codes WHERE account_id=? AND code=?').run(id, digest(code.toLowerCase())).changes;
      if (used) { this.audit('totp.recovery','ok',id,peer); return true; }
    }
    this.audit('totp.verify','denied',id,peer);
    return false;
  }

  finishLogin(challenge: unknown, code: unknown, peer: string, browser = '') {
    if (typeof challenge !== 'string' || !TOKEN.test(challenge)) throw new ProtocolError(401, '登录票据已失效');
    const key = digest(challenge);
    const record = this.db.prepare('SELECT * FROM login_challenges WHERE token=? AND expires>? AND ip=?').get(key,this.now(),peer);
    const row = record && this.account(String(record.account_id));
    if (!row) throw new ProtocolError(401, '登录票据已失效');
    this.checkRate(row.email, peer, row.id);
    if (!this.consumeCode(row.id, code, true, peer)) {
      this.failedLogin(row.email, peer, row.id);
      this.audit('login','denied',row.id,peer);
      throw new ProtocolError(401, '验证码或恢复码无效');
    }
    this.db.prepare('DELETE FROM login_challenges WHERE token=?').run(key);
    this.audit('login','ok',row.id,peer);
    return this.openSession(row,peer,browser);
  }

  requireFresh(login: Login) {
    const record = this.db.prepare('SELECT verified FROM session_security WHERE session_key=?').get(login.key);
    if (!record || Number(record.verified) <= this.now() - VERIFY_MS) throw new ProtocolError(428, '请先验证身份');
  }

  async reverify(login: Login, code: unknown, password: unknown, peer: string, remote = false) {
    const id = login.account.id;
    const row = this.db.prepare('SELECT * FROM accounts WHERE id=? AND enabled=1').get(id) as unknown as AccountRow | undefined;
    this.checkRate(login.account.email, peer, id);
    if (!(this.hasTotp(id) ? this.consumeCode(id,code,false,peer) : await this.passwordMatches(password,row))) {
      this.failedLogin(login.account.email,peer,id);
      this.audit('session.verify','denied',id,peer);
      throw new ProtocolError(401, '验证失败，请检查密码或验证码');
    }
    const old = this.db.prepare('SELECT 1 FROM account_sessions WHERE token=? AND expires>?').get(login.key,this.now());
    if (!old) throw new ProtocolError(401, '请先登录');
    this.db.prepare(`INSERT INTO session_security(session_key,verified,remote_until) VALUES (?,?,?)
      ON CONFLICT(session_key) DO UPDATE SET verified=excluded.verified, remote_until=MAX(session_security.remote_until,excluded.remote_until)`)
      .run(login.key,this.now(),remote ? this.now()+REMOTE_EXECUTION_WINDOW_SECONDS*1000 : 0);
    this.audit('session.verify','ok',id,peer,remote ? 'mac' : 'account');
  }

  /**
   * Credential changes ask for what only the account holder knows, on top of a fresh session: the current password,
   * and with two-factor sign-in a current code. A stolen session alone can no longer take the account over.
   */
  private async confirmIdentity(login: Login, current: unknown, code: unknown, peer: string, action: string) {
    const id = login.account.id;
    this.checkRate(login.account.email, peer, id);
    const row = this.db.prepare('SELECT * FROM accounts WHERE id=? AND enabled=1').get(id) as unknown as AccountRow | undefined;
    const totp = this.hasTotp(id);
    if (!await this.passwordMatches(current, row) || !this.sessionActive(login.key) || (totp && !this.consumeCode(id, code, false, peer))) {
      this.failedLogin(login.account.email, peer, id);
      this.audit(action, 'denied', id, peer);
      throw new ProtocolError(401, totp ? '当前密码或验证码无效' : '当前密码不正确');
    }
  }

  async beginTotp(login: Login, current: unknown, peer: string) {
    this.requireFresh(login);
    if (this.hasTotp(login.account.id)) throw new ProtocolError(409, '二次验证已开启');
    await this.confirmIdentity(login, current, undefined, peer, 'totp.begin');
    const raw = randomBytes(20), encoded = base32(raw);
    this.db.prepare('INSERT OR REPLACE INTO totp_enrollments VALUES (?,?,?)')
      .run(login.key,seal(raw,this.key(),login.account.id),this.now()+CHALLENGE_MS);
    return { secret:encoded, uri:'otpauth://totp/' + encodeURIComponent('Harness:' + login.account.email) + '?' +
      new URLSearchParams({secret:encoded,issuer:'Harness',algorithm:'SHA1',digits:'6',period:'30'}) };
  }

  confirmTotp(login: Login, code: unknown, peer: string) {
    this.requireFresh(login);
    const id = login.account.id;
    this.checkRate(login.account.email,peer,id);
    const row = this.db.prepare('SELECT secret FROM totp_enrollments WHERE session_key=? AND expires>?').get(login.key,this.now());
    const encrypted = row && String(row.secret);
    if (!encrypted || this.hasTotp(id)) throw new ProtocolError(409, '请重新发起绑定');
    const step = matchStep(unseal(encrypted,this.key(),id),code,-1,this.now());
    if (step === undefined) {
      this.failedLogin(login.account.email,peer,id);
      this.audit('totp.verify','denied',id,peer);
      throw new ProtocolError(401, '当前验证码无效');
    }
    const recovery = Array.from({length:10},()=>randomBytes(12).toString('hex'));
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('INSERT INTO account_totp VALUES (?,?,?)').run(id,encrypted,step);
      for (const item of recovery) this.db.prepare('INSERT INTO recovery_codes VALUES (?,?)').run(id,digest(item));
      this.db.prepare('DELETE FROM totp_enrollments WHERE session_key=?').run(login.key);
      this.revokeOthers(id,login.key);
      this.db.prepare('UPDATE session_security SET verified=? WHERE session_key=?').run(this.now(),login.key);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    this.audit('totp.enable','ok',id,peer);
    return recovery;
  }

  private clearTotp(id: string) {
    this.db.prepare('DELETE FROM account_totp WHERE account_id=?').run(id);
    this.db.prepare('DELETE FROM recovery_codes WHERE account_id=?').run(id);
    this.db.prepare('DELETE FROM login_challenges WHERE account_id=?').run(id);
    this.db.prepare('DELETE FROM totp_enrollments WHERE session_key IN (SELECT token FROM account_sessions WHERE account_id=?)').run(id);
  }

  async disableTotp(login: Login, password: unknown, code: unknown, peer: string) {
    this.requireFresh(login);
    const id = login.account.id;
    this.checkRate(login.account.email,peer,id);
    const row = this.db.prepare('SELECT * FROM accounts WHERE id=? AND enabled=1').get(id) as unknown as AccountRow | undefined;
    if (!await this.passwordMatches(password,row) || !this.sessionActive(login.key) || !this.consumeCode(id,code,false,peer)) {
      this.failedLogin(login.account.email,peer,id);
      throw new ProtocolError(401, '密码或当前验证码无效');
    }
    this.db.exec('BEGIN IMMEDIATE');
    try { this.clearTotp(id); this.revokeOthers(id,login.key); this.db.exec('COMMIT'); }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
    this.audit('totp.disable','ok',id,peer);
  }

  async changePassword(login: Login, password: unknown, current: unknown, code: unknown, peer: string) {
    this.requireFresh(login);
    this.validatePassword(password);
    await this.confirmIdentity(login, current, code, peer, 'password.change');
    const salt = randomBytes(16).toString('hex');
    const hash = (await derive(password, salt, 64) as Buffer).toString('hex');
    this.requireFresh(login);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('UPDATE accounts SET salt=?, passwordHash=? WHERE id=?').run(salt,hash,login.account.id);
      this.revokeOthers(login.account.id,login.key);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    this.audit('password.change','ok',login.account.id,peer);
  }

  /** A credential change signs out every other browser, App and paired computer; only the acting session survives. */
  private revokeOthers(id: string, key: string) {
    const own = this.db.prepare('SELECT device_id FROM mobile_devices WHERE session_key=?').get(key) as {device_id?: string} | undefined;
    this.db.prepare('DELETE FROM account_sessions WHERE account_id=? AND token<>?').run(id,key);
    this.revokeOtherDevices(id,own?.device_id);
  }

  append(event: AuditEvent) {
    this.db.prepare('INSERT INTO audit_events(ts,account_id,ip,action,target,result) VALUES (?,?,?,?,?,?)')
      .run(event.timestamp, event.accountId ?? null, event.ip, event.action, event.target, event.result);
  }

  audit(action: string, result: string, accountId?: string, ip = '', target = '') {
    (this.sink ?? this).append({ timestamp: this.now(), accountId, action, ip, target, result });
  }

  auditSince(email: string | undefined, since: number) {
    const id = email ? this.findAccount(email) : null;
    return this.db.prepare(`SELECT a.ts, u.email, a.ip, a.action, a.target, a.result FROM audit_events a
      LEFT JOIN accounts u ON u.id=a.account_id WHERE a.ts >= ? AND (? IS NULL OR a.account_id=?) ORDER BY a.ts, a.rowid`)
      .iterate(since, id, id);
  }

  private findAccount(email: string) {
    const row = this.db.prepare('SELECT id FROM accounts WHERE email=?').get(email.trim().toLowerCase());
    if (!row) throw new ProtocolError(404, '账号不存在');
    return String(row.id);
  }

  async administer(action: string, email: string, password?: string) {
    const id = this.findAccount(email);
    if (action === 'reset-password') {
      this.validatePassword(password);
      const salt = randomBytes(16).toString('hex');
      const hash = (await derive(password, salt, 64) as Buffer).toString('hex');
      this.db.prepare('UPDATE accounts SET salt=?, passwordHash=? WHERE id=?').run(salt, hash, id);
      this.db.prepare('DELETE FROM account_sessions WHERE account_id=?').run(id);
      this.db.prepare('DELETE FROM login_challenges WHERE account_id=?').run(id);
    } else if (action === 'reset-2fa') {
      this.clearTotp(id);
      this.db.prepare('DELETE FROM account_sessions WHERE account_id=?').run(id);
    } else if (action === 'restart-instance') {
      if (!this.account(id)) throw new ProtocolError(403,'账号未启用');
      this.db.prepare('INSERT OR REPLACE INTO worker_restarts VALUES (?,?)').run(id,randomUUID());
    } else if (action === 'disable-user') {
      this.db.prepare('UPDATE accounts SET enabled=0 WHERE id=?').run(id);
      this.db.prepare('DELETE FROM account_sessions WHERE account_id=?').run(id);
    } else if (action === 'revoke-sessions') {
      this.db.prepare('DELETE FROM account_sessions WHERE account_id=?').run(id);
    } else if (action === 'revoke-devices') {
      this.db.prepare('UPDATE devices SET revoked=1 WHERE account_id=?').run(id);
    } else throw new ProtocolError(400, '无效的管理命令');
    this.audit(action, 'ok', id);
  }

  deviceActive(id: string) {
    return Boolean(this.db.prepare(`SELECT 1 FROM devices d JOIN accounts a ON a.id=d.account_id
      WHERE d.id=? AND d.revoked=0 AND d.expires>? AND a.enabled=1`).get(id,this.now()));
  }

  deviceRevoked(token?: string) {
    if (!token || !TOKEN.test(token)) return false;
    return Boolean(this.db.prepare(`SELECT 1 FROM devices d JOIN accounts a ON a.id=d.account_id
      WHERE d.token=? AND (d.revoked=1 OR a.enabled=0)`).get(digest(token)));
  }

  trackLogin(session: Login, peer: string, browser: string) {
    const now = this.now();
    this.db.prepare(`INSERT INTO session_activity VALUES (?,?,?,?,?)
      ON CONFLICT(session_key) DO UPDATE SET last_seen=excluded.last_seen,last_ip=excluded.last_ip
      WHERE session_activity.last_seen <= excluded.last_seen-60000`).run(session.key,browser.slice(0,256),now,now,peer);
  }

  devicesFor(id: string) {
    return this.db.prepare(`SELECT d.id,d.name,d.expires,COALESCE(t.created,d.expires-?) AS created,
      t.last_seen AS lastSeen,t.last_ip AS ip,CASE WHEN m.device_id IS NULL THEN 'Mac' ELSE 'App' END AS type FROM devices d LEFT JOIN device_activity t ON t.device_id=d.id LEFT JOIN mobile_devices m ON m.device_id=d.id
      WHERE d.account_id=? AND d.revoked=0 ORDER BY created DESC`).all(DEVICE_MS,id);
  }

  revokeOtherDevices(id: string, keep?: string) {
    this.db.prepare('UPDATE devices SET revoked=1 WHERE account_id=? AND id!=? AND revoked=0').run(id,keep ?? '');
  }

  sessionsFor(login: Login) {
    return this.db.prepare(`SELECT s.token,s.expires,t.browser,t.created,t.last_seen AS lastSeen,t.last_ip AS ip
      FROM account_sessions s LEFT JOIN session_activity t ON t.session_key=s.token
      WHERE s.account_id=? AND s.expires>? AND NOT EXISTS (SELECT 1 FROM mobile_devices WHERE session_key=s.token) ORDER BY created DESC`).all(login.account.id,this.now()).map(({token,...rest}) => ({
        ...rest,id:digest('session-id:' + token),current:token === login.key,
      }));
  }

  revokeBrowser(login: Login, target: string) {
    const rows = this.db.prepare('SELECT token FROM account_sessions WHERE account_id=? AND NOT EXISTS (SELECT 1 FROM mobile_devices WHERE session_key=token)').all(login.account.id);
    let matched = false;
    for (const row of rows) {
      const key = String(row.token);
      if (target === 'others' ? key !== login.key : digest('session-id:'+key) === target) {
        this.db.prepare('DELETE FROM account_sessions WHERE token=?').run(key);
        matched = true;
      }
    }
    if (!matched && target !== 'others') throw new ProtocolError(404,'登录会话不存在');
  }

  invalidateWorker(id:string) {
    this.db.prepare('UPDATE accounts SET workerToken=?,workerDevice=? WHERE id=?')
      .run(digest('Bearer ' + secret()),digest(secret()),id);
  }

  provisionWorker(id: string, previous?: WorkerCredentials): WorkerCredentials {
    const account = this.account(id);
    if (!account) throw new ProtocolError(403, '账号未启用');
    if (previous && matchesDigest('Bearer ' + previous.workerToken, account.workerToken) &&
        matchesDigest(previous.workerDevice, account.workerDevice)) return previous;
    const workerToken = secret(), workerDevice = secret();
    this.db.prepare('UPDATE accounts SET workerToken=?,workerDevice=? WHERE id=?')
      .run(digest('Bearer ' + workerToken), digest(workerDevice), id);
    return {workerToken,workerDevice};
  }

  issueDevice(account: Account, name: unknown, scopes: unknown, browserPaired = false) {
    if (typeof name !== 'string' || !name.trim() || name.length > 160 || !Array.isArray(scopes) || scopes.length !== 1 || scopes[0] !== account.spaceId) {
      throw new ProtocolError(400, '设备名称或网盘范围无效');
    }
    const token = secret();
    const id = randomUUID();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('INSERT INTO devices(id,account_id,name,token,expires) VALUES (?,?,?,?,?)')
        .run(id, account.id, name, digest(token), this.now() + DEVICE_MS);
      this.db.prepare('INSERT INTO device_activity(device_id,created) VALUES (?,?)').run(id,this.now());
      if (browserPaired) this.db.prepare('INSERT INTO browser_paired_devices VALUES (?)').run(id);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    return { id, token, expiresIn: DEVICE_MS / 1000 };
  }

  revoke(account: Account, id: string) {
    const result = this.db.prepare('UPDATE devices SET revoked=1 WHERE id=? AND account_id=?').run(id, account.id);
    if (!result.changes) throw new ProtocolError(404, '设备不存在');
  }
}
