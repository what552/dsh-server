import type { DatabaseSync } from 'node:sqlite';
import type {QuestionCard} from './questions.js';
import { ProtocolError } from '../handoff/protocol.js';
import { mobileMessage, stepId, visibleMobileMessage } from './mobile-message.js';
import type { SharedEvent, Progress } from './protocol.js';

// Journal references share the transaction that writes the authoritative history.
// Only ephemeral UI changes need a payload of their own.
export class MobileFeed {
  constructor(private db: DatabaseSync) {
    // Filter before LIMIT so pages and reconnect cursors span any number of hidden
    // records, including those indexed by earlier versions.
    db.function('mobile_message_visible',{deterministic:true},raw =>
      typeof raw === 'string' && visibleMobileMessage(JSON.parse(raw)) ? 1 : 0);
    db.exec('BEGIN IMMEDIATE');
    try {
      const existed = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mobile_feed'").get();
      db.exec(`CREATE TABLE IF NOT EXISTS mobile_feed (
      cursor INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL,
      kind TEXT NOT NULL, seq INTEGER, payload TEXT);
      CREATE TRIGGER IF NOT EXISTS mobile_history AFTER INSERT ON conversation_events
      WHEN json_extract(NEW.event,'$.type') IN ('user/message','assistant/message','agent/inbox/spliced','tool/call','tool/result','job/registered','job/settled','turn/end') BEGIN
        INSERT INTO mobile_feed(conversation_id,kind,seq) VALUES(NEW.conversation_id,
          CASE json_extract(NEW.event,'$.type') WHEN 'turn/end' THEN 'push.taskEnded'
            WHEN 'tool/call' THEN 'tool' WHEN 'tool/result' THEN 'tool' WHEN 'job/registered' THEN 'tool' WHEN 'job/settled' THEN 'tool'
            ELSE 'message' END,NEW.seq);
      END;
      CREATE TRIGGER IF NOT EXISTS mobile_approval AFTER INSERT ON approvals BEGIN
        INSERT INTO mobile_feed(conversation_id,kind,payload) VALUES
          (NEW.conversation_id,'approval.open',json_object('id',NEW.id,'time',NEW.created_at,'side',NEW.side,'toolName',NEW.tool_name,'reason',NEW.reason)),
          (NEW.conversation_id,'push.approval',json_object('id',NEW.id));
      END;
      CREATE TRIGGER IF NOT EXISTS mobile_decided AFTER UPDATE OF outcome ON approvals WHEN OLD.outcome IS NULL BEGIN
        INSERT INTO mobile_feed(conversation_id,kind,payload) VALUES(NEW.conversation_id,'approval.closed',json_object('id',NEW.id,'time',NEW.decided_at,'outcome',NEW.outcome));
      END;
      CREATE TRIGGER IF NOT EXISTS mobile_dismissed AFTER DELETE ON approvals WHEN OLD.outcome IS NULL BEGIN
        INSERT INTO mobile_feed(conversation_id,kind,payload) VALUES(OLD.conversation_id,'approval.closed',json_object('id',OLD.id,'outcome','dismissed'));
      END;
      CREATE INDEX IF NOT EXISTS mobile_by_session ON mobile_feed(conversation_id,cursor);
      CREATE INDEX IF NOT EXISTS mobile_tool_start ON conversation_events(conversation_id,json_extract(event,'$.data.callId'),seq)
        WHERE json_extract(event,'$.type')='tool/call';`);
      if (!existed) {
        // Index references to older rows so pagination works immediately after an upgrade.
        db.exec(`INSERT INTO mobile_feed(conversation_id,kind,seq)
          SELECT conversation_id,CASE WHEN json_extract(event,'$.type') IN ('tool/call','tool/result','job/registered','job/settled')
            THEN 'tool' ELSE 'message' END,seq FROM conversation_events
          WHERE json_extract(event,'$.type') IN ('user/message','assistant/message','agent/inbox/spliced','tool/call','tool/result','job/registered','job/settled')
          ORDER BY rowid;`);
      }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  record(id: string, type: string, value: unknown) {
    this.db.prepare('INSERT INTO mobile_feed(conversation_id,kind,payload) VALUES (?,?,?)').run(id,type,JSON.stringify(value));
  }

  questions(id: string, before: QuestionCard[] = [], after: QuestionCard[] = [], side?: string) {
    for (const card of before) if (!after.some(q=>q.id===card.id)) this.record(id,'question.closed',{card,side});
    for (const card of after) if (!before.some(q=>q.id===card.id)) {
      this.record(id,'question.open',{card,side});
      this.record(id,'push.question',{id:card.id,side});
    }
  }

  progress(id: string, current: Omit<Progress,'updatedAt'>, previous?: Progress['activity']) {
    this.questions(id,previous?.questions,current.activity?.questions,current.side);
    for (const item of current.activity?.items ?? []) {
      const old = previous?.items.find(i => i.id === item.id);
      if (JSON.stringify(item) === JSON.stringify(old)) continue;
      if (item.kind !== 'reply') this.record(id,'tool',{turn:current.turn,item});
      else if (item.streaming) {
        const append = old?.kind === 'reply' && item.text.startsWith(old.text);
        this.record(id,'text.delta',{turn:current.turn,itemId:item.id,replace:!append,text:append ? item.text.slice(old.text.length) : item.text});
      }
    }
  }

  head() { return Number(this.db.prepare('SELECT MAX(cursor) AS n FROM mobile_feed').get()?.n ?? 0); }

  after(cursor: number) {
    return this.db.prepare(`SELECT m.*,e.event FROM mobile_feed m LEFT JOIN conversation_events e
      ON e.conversation_id=m.conversation_id AND e.seq=m.seq WHERE m.cursor>?
      AND (m.kind!='message' OR mobile_message_visible(e.event)) ORDER BY m.cursor LIMIT 32`).all(cursor)
      .map(row => ({id:Number(row.cursor), type:String(row.kind), conversationId:String(row.conversation_id),
        data: row.event ? this.project(String(row.conversation_id),Number(row.seq),JSON.parse(String(row.event))) : JSON.parse(String(row.payload))}));
  }

  history(id: string, trace: boolean, before: number, limit: number) {
    if (!this.db.prepare('SELECT 1 FROM conversations WHERE id=?').get(id)) throw new ProtocolError(404,'对话不存在');
    const kinds = trace ? "'tool'" : "'message','tool','approval.open','approval.closed'";
    const rows = this.db.prepare(`SELECT m.cursor,m.kind,m.seq,m.payload,e.event FROM mobile_feed m
      LEFT JOIN conversation_events e ON e.conversation_id=m.conversation_id AND e.seq=m.seq
      WHERE m.conversation_id=? AND m.cursor<? AND m.kind IN (${kinds})
        AND (m.kind!='message' OR mobile_message_visible(e.event))
        AND (m.seq IS NOT NULL OR m.kind IN ('approval.open','approval.closed'))
      ORDER BY m.cursor DESC LIMIT ?`).all(id,before,limit+1);
    const items = rows.slice(0,limit).map(row => ({cursor:Number(row.cursor),...(row.event
      ? this.project(id,Number(row.seq),JSON.parse(String(row.event)))
      : {type:row.kind,...JSON.parse(String(row.payload))})}));
    return {items,nextBefore:rows.length > limit ? items.at(-1)!.cursor : null};
  }

  private project(id: string, seq: number, event: SharedEvent) {
    const {type}=event, key=stepId(event);
    let started: number | undefined;
    if (type === 'tool/result' && key) {
      const row = this.db.prepare(`SELECT json_extract(event,'$.time') AS started FROM conversation_events
        WHERE conversation_id=? AND seq<? AND json_extract(event,'$.type')='tool/call'
        AND json_extract(event,'$.data.callId')=? ORDER BY seq DESC LIMIT 1`).get(id,seq,key);
      if (row) started = Number(row.started);
    }
    if (type === 'job/settled' && key) {
      const row = this.db.prepare(`SELECT json_extract(event,'$.time') AS started FROM conversation_events
        WHERE conversation_id=? AND seq<? AND json_extract(event,'$.type')='job/registered' AND
        COALESCE(json_extract(event,'$.data.jobId'),json_extract(event,'$.data.id'),json_extract(event,'$.data.job.id'))=?
        ORDER BY seq DESC LIMIT 1`).get(id,seq,key);
      if (row) started = Number(row.started);
    }
    return mobileMessage(seq,event,started);
  }
}
