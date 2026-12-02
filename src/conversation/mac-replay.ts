import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fchmodSync, openSync } from 'node:fs';
import { mobileMessage, stepId, visibleMobileMessage } from './mobile-message.js';
import type { SessionEvent } from '../handoff/protocol.js';

const nativeKinds: Record<string,string> = {
  'user/message':'message','assistant/message':'message','agent/inbox/spliced':'message',
  'tool/call':'tool','tool/result':'tool','job/registered':'tool','job/settled':'tool',
  'turn/start':'status','turn/end':'status','session/title':'status',
};

// This database lives only in the paired Mac's private state directory. Native
// messages/tools are references to local sequence numbers, not copied transcripts.
export class MacReplay {
  private readonly db: DatabaseSync;
  readonly epoch: string;
  constructor(path: string) {
    const file=openSync(path,constants.O_RDWR|constants.O_CREAT|constants.O_NOFOLLOW,0o600);
    try { fchmodSync(file,0o600); } finally { closeSync(file); }
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS identity(id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS indexed(session TEXT PRIMARY KEY,seq INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS replay(id INTEGER PRIMARY KEY AUTOINCREMENT,session TEXT NOT NULL,kind TEXT NOT NULL,seq INTEGER,anchor INTEGER NOT NULL,payload TEXT,
        UNIQUE(session,seq,kind));
      CREATE INDEX IF NOT EXISTS replay_session ON replay(session,id);`);
    this.db.prepare('INSERT INTO identity SELECT ? WHERE NOT EXISTS (SELECT 1 FROM identity)').run(randomUUID());
    this.epoch=String(this.db.prepare('SELECT id FROM identity').get()!.id);
  }
  close() { this.db.close(); }
  head() { return Number(this.db.prepare('SELECT MAX(id) AS n FROM replay').get()?.n ?? 0); }
  event(session:string, event:SessionEvent) {
    const kind=nativeKinds[event.type];
    if (!kind || kind==='message' && !visibleMobileMessage(event)) return;
    const stmt=this.db.prepare('INSERT OR IGNORE INTO replay(session,kind,seq,anchor) VALUES (?,?,?,?)');
    stmt.run(session,kind,event.seq,event.seq);
    if (event.type==='turn/end') stmt.run(session,'push.taskEnded',event.seq,event.seq);
  }
  index(session:string,events:readonly SessionEvent[]) {
    this.db.exec('BEGIN');
    try {
      const through=Number(this.db.prepare('SELECT seq FROM indexed WHERE session=?').get(session)?.seq ?? -1);
      const last=events.at(-1)?.seq;
      if (last!==undefined && last>through) {
        for (const event of events) if (event.seq>through) this.event(session,event);
        this.db.prepare('INSERT OR REPLACE INTO indexed VALUES (?,?)').run(session,last);
      }
      this.db.exec('COMMIT');
    }
    catch(error) { this.db.exec('ROLLBACK'); throw error; }
  }
  record(session:string,kind:string,data:object,anchor=-1) {
    this.db.prepare('INSERT INTO replay(session,kind,anchor,payload) VALUES (?,?,?,?)').run(session,kind,anchor,JSON.stringify(data));
  }
  async page(session:string|undefined,trace:boolean,cursor:number,limit:number,
    load:(id:string)=>Promise<readonly SessionEvent[]>,permitted:(id:string)=>Promise<boolean>) {
    const kinds=trace ? "'tool'" : "'message','tool','approval.open','approval.closed'";
    const anchor=session ? this.db.prepare('SELECT anchor FROM replay WHERE session=? AND id=?').get(session,cursor)?.anchor ?? Number.MAX_SAFE_INTEGER : 0;
    const rows=session ? this.db.prepare(`SELECT * FROM replay WHERE session=? AND (anchor<? OR (anchor=? AND id<?)) AND kind IN (${kinds})
      ORDER BY anchor DESC,id DESC LIMIT ?`).all(session,anchor,anchor,cursor,limit+1)
      : this.db.prepare('SELECT * FROM replay WHERE id>? ORDER BY id LIMIT ?').all(cursor,limit);
    const cache=new Map<string,readonly SessionEvent[]>();
    const admitted=new Map<string,boolean>();
    const items=[];
    for (const row of rows.slice(0,limit)) {
      const id=String(row.session);
      if (!admitted.has(id)) admitted.set(id,await permitted(id));
      if (!admitted.get(id)) continue;
      let data;
      if (row.seq===null) data=JSON.parse(String(row.payload));
      else {
        let events=cache.get(id);
        if (!events) { events=await load(id); cache.set(id,events); }
        const seq=Number(row.seq);
        const event=events[seq]?.seq===seq ? events[seq] : events.find(e=>e.seq===seq);
        if (!event) continue;
        data=project(event,events);
      }
      items.push({id:Number(row.id),type:String(row.kind),session:id,data});
    }
    // Grants or archive state may change while native history is being loaded.
    for (const id of admitted.keys()) admitted.set(id,await permitted(id));
    return {items:items.filter(item=>admitted.get(item.session)),after:Number(rows.at(-1)?.id ?? cursor),
      nextBefore:rows.length>limit ? Number(rows[limit-1].id) : null};
  }
}

function project(event:SessionEvent,events:readonly SessionEvent[]) {
  const key=stepId(event);
  const startType=event.type==='tool/result' ? 'tool/call' : event.type==='job/settled' ? 'job/registered' : undefined;
  const start=key && startType ? events.findLast(e=>e.seq<event.seq && e.type===startType && stepId(e)===key) : undefined;
  return mobileMessage(event.seq,event,start?.time);
}
