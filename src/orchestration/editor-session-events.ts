import type {DatabaseSync} from 'node:sqlite';
import type {EditorSessionEvent} from '../shared/agents.ts';

export function initializeSessionEvents(db:DatabaseSync){
  db.exec('CREATE TABLE IF NOT EXISTS editor_session_events(conversation TEXT NOT NULL, nativeId TEXT NOT NULL, data TEXT NOT NULL); CREATE INDEX IF NOT EXISTS editor_session_events_by_chat ON editor_session_events(conversation)');
}

export function recordSessionEvent(db:DatabaseSync,id:string,nativeId:string,event:EditorSessionEvent){
  const previous=db.prepare('SELECT rowid,nativeId,data FROM editor_session_events WHERE conversation=? ORDER BY rowid DESC LIMIT 1').get(id);
  if(event.kind==='reply'&&previous?.nativeId===nativeId){
    const last=JSON.parse(String(previous.data)) as EditorSessionEvent;
    if(last.kind==='reply'&&event.time-last.time<2000&&event.text.length+last.text.length<=4096){
      db.prepare('UPDATE editor_session_events SET data=? WHERE rowid=?').run(JSON.stringify({...event,text:last.text+event.text}),previous.rowid);
      return;
    }
  }
  db.prepare('INSERT INTO editor_session_events VALUES(?,?,?)').run(id,nativeId,JSON.stringify(event));
  db.prepare('DELETE FROM editor_session_events WHERE conversation=? AND rowid<(SELECT rowid FROM editor_session_events WHERE conversation=? ORDER BY rowid DESC LIMIT 1 OFFSET 99)').run(id,id);
}

export function readSessionEvents(db:DatabaseSync,id:string):{sessionEvents?:EditorSessionEvent[]}{
  const rows=db.prepare('SELECT data FROM editor_session_events WHERE conversation=? ORDER BY rowid').all(id);
  return rows.length?{sessionEvents:rows.map(row=>JSON.parse(String(row.data)) as EditorSessionEvent)}:{};
}
