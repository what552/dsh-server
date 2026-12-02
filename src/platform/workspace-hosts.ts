import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** The cookie a workspace host uses. `__Host-` keeps it on that one host: no sibling or parent can read or plant it. */
export const WORKSPACE_COOKIE = '__Host-harness_workspace';
const TICKET_MS = 60_000;
const LIMIT = 8192;

interface Entry { token: string; accountId: string; expires: number }

/**
 * Each account's cloud workspace is served from its own origin, `w-<label>.<domain>`, so a compromised
 * workspace runs script on an origin that holds none of the account cookies and is refused by every
 * account API. Labels are keyed hashes: they reveal nothing about the account when they appear in public
 * certificate logs, and nobody can name a workspace host that the platform would accept or certify.
 */
export class WorkspaceHosts {
  private readonly labels = new Map<string, string>();
  private readonly tickets = new Map<string, Entry>();

  private refreshed = 0;
  /** `known` lists accounts that may have a workspace; it lets labels issued before a restart resolve again. */
  constructor(readonly domain: string, private readonly secret: Buffer, private readonly now = Date.now,
    private readonly known: () => string[] = () => []) {}

  static async open(domain: string, root: string, known?: () => string[]) {
    const normalized = domain.trim().toLowerCase().replace(/\.$/, '');
    if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(normalized)) throw new Error('workspaceDomain 必须是域名');
    const file = join(root, 'workspace-host.key');
    let secret = await readFile(file).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return undefined; throw error; });
    if (!secret) {
      await writeFile(file, randomBytes(32), { mode: 0o600, flag: 'wx' }).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error; });
      secret = await readFile(file);
    }
    if (secret.length !== 32) throw new Error('workspace-host.key 无效');
    return new WorkspaceHosts(normalized, secret, Date.now, known);
  }

  label(accountId: string) {
    const label = 'w-' + createHmac('sha256', this.secret).update('workspace-host:' + accountId).digest('hex').slice(0, 24);
    this.labels.set(label, accountId);
    return label;
  }

  hostname(accountId: string) { return this.label(accountId) + '.' + this.domain; }

  /** The account a Host header names, or undefined when it is not a workspace host the platform issued. */
  account(host: string | undefined) {
    const name = (host ?? '').toLowerCase().replace(/:\d+$/, '');
    if (!name.endsWith('.' + this.domain)) return;
    const label = name.slice(0, -this.domain.length - 1);
    // Labels live in memory. After a restart, pages and certificates for existing workspaces still use them,
    // so recompute once for the accounts that have a workspace (at most every ten seconds for unknown names).
    if (!this.labels.has(label) && this.now() - this.refreshed > 10_000) {
      this.refreshed = this.now();
      for (const id of this.known()) this.label(id);
    }
    return this.labels.get(label);
  }

  /** Whether a Host header is under the workspace domain at all, issued or not. */
  isWorkspace(host: string | undefined) {
    return (host ?? '').toLowerCase().replace(/:\d+$/, '').endsWith('.' + this.domain);
  }

  /** Caddy asks before it requests a certificate; only hosts handed out to a signed-in account qualify. */
  certifiable(name: string) { return this.account(name) !== undefined; }

  /** A one-minute, one-use handoff from the account origin to the workspace origin. */
  ticket(sessionToken: string, accountId: string) {
    this.prune(this.tickets);
    if (this.tickets.size >= LIMIT) throw Object.assign(new Error('busy'), { status: 429 });
    const ticket = randomBytes(32).toString('base64url');
    this.tickets.set(ticket, { token: sessionToken, accountId, expires: this.now() + TICKET_MS });
    return ticket;
  }

  redeem(ticket: string | null, accountId: string, sessionExpires: (token: string) => number | undefined) {
    const entry = ticket ? this.tickets.get(ticket) : undefined;
    if (ticket) this.tickets.delete(ticket);
    if (!entry || entry.expires <= this.now() || entry.accountId !== accountId) return;
    const expires = sessionExpires(entry.token);
    if (!expires) return;
    return { cookie: this.seal({ token: entry.token, accountId, expires }), maxAge: Math.max(0, Math.floor((expires - this.now()) / 1000)) };
  }

  /** The account session behind a workspace cookie, if it still belongs to this workspace host. */
  session(cookie: string | undefined, accountId: string) {
    const entry = cookie ? this.open(cookie) : undefined;
    if (!entry || entry.expires <= this.now() || entry.accountId !== accountId) return;
    return entry.token;
  }

  /**
   * Workspace cookies are sealed with a key derived from workspace-host.key rather than kept in memory,
   * so open workspace tabs survive a platform restart. The account session inside still decides: signing
   * out or revoking it ends the cookie as before. Only this server can read or forge one.
   */
  private cookieKey() { return createHmac('sha256', this.secret).update('workspace-cookie').digest(); }

  private seal(entry: Entry) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.cookieKey(), iv);
    const body = Buffer.concat([cipher.update(JSON.stringify(entry), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
  }

  private open(cookie: string): Entry | undefined {
    try {
      const raw = Buffer.from(cookie, 'base64url');
      if (raw.length < 29 || raw.length > 2048) return;
      const decipher = createDecipheriv('aes-256-gcm', this.cookieKey(), raw.subarray(0, 12));
      decipher.setAuthTag(raw.subarray(12, 28));
      const entry = JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8'));
      if (typeof entry?.token !== 'string' || typeof entry.accountId !== 'string' || !Number.isSafeInteger(entry.expires)) return;
      return entry as Entry;
    } catch { return; }
  }

  private prune(map: Map<string, Entry>) {
    const now = this.now();
    for (const [key, entry] of map) if (entry.expires <= now) map.delete(key);
  }
}
