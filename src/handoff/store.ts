import { DatabaseSync } from 'node:sqlite';
import type { SkillSnapshot } from './protocol.js';

/** The Mac's shared skills and when each side was last seen. Conversations live in the conversation store. */
export class HandoffStore {
  private readonly db: DatabaseSync;

  constructor(path: string, private readonly now = Date.now) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS skills (slot INTEGER PRIMARY KEY CHECK(slot=1), version TEXT NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS subprojects (path TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS presence (role TEXT PRIMARY KEY, seen INTEGER NOT NULL);`);
  }

  close() { this.db.close(); }

  seen(role: 'local' | 'worker') {
    this.db.prepare('INSERT INTO presence(role,seen) VALUES (?,?) ON CONFLICT(role) DO UPDATE SET seen=excluded.seen').run(role, this.now());
  }

  /** Milliseconds since each side last talked to the service. */
  presence() {
    const rows = this.db.prepare('SELECT role, seen FROM presence').all() as { role: string; seen: number }[];
    const now = this.now();
    const ago = (role: string) => { const row = rows.find((item) => item.role === role); return row ? now - row.seen : undefined; };
    return { local: ago('local'), cloud: ago('worker') };
  }

  projects(): string[] {
    return this.db.prepare('SELECT path FROM subprojects ORDER BY path').all().map(row => String(row.path));
  }

  addProject(path: string) {
    this.db.prepare('INSERT OR IGNORE INTO subprojects(path) VALUES (?)').run(path);
    return this.projects();
  }

  saveSkills(snapshot: SkillSnapshot) {
    this.db.prepare(`INSERT INTO skills(slot,version,payload) VALUES (1,?,?) ON CONFLICT(slot)
      DO UPDATE SET version=excluded.version,payload=excluded.payload WHERE skills.version<>excluded.version`)
      .run(snapshot.version, JSON.stringify(snapshot.files));
    return { version: snapshot.version };
  }

  loadSkills(current: string | null, full: boolean) {
    const row = this.db.prepare('SELECT version,payload FROM skills WHERE slot=1').get() as { version: string; payload: string } | undefined;
    return row ? { version: row.version, ...(full && current !== row.version ? { files: JSON.parse(row.payload) } : {}) } : null;
  }
}
