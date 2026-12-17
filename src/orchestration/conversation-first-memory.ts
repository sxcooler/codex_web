import type {DatabaseSync} from 'node:sqlite';
import type {NativeFirstMemory} from '../shared/project-memory.ts';

export class NativeFirstMemoryReceipts {
  private readonly db:DatabaseSync;

  constructor(db:DatabaseSync){
    this.db=db;
    db.exec(`CREATE TABLE IF NOT EXISTS native_first_project_memory (
      scope TEXT NOT NULL, threadId TEXT NOT NULL, clientKey TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY(scope,threadId), UNIQUE(scope,clientKey)
    ) STRICT`);
  }

  prior(scope:string,clientRequestId:string){
    const row=this.db.prepare('SELECT data FROM native_first_project_memory WHERE scope=? AND clientKey=?').get(scope,clientRequestId);
    return row?JSON.parse(String(row.data)) as NativeFirstMemory:undefined;
  }

  byThread(scope:string|undefined,threadId:string){
    if(!scope)return undefined;
    const row=this.db.prepare('SELECT data FROM native_first_project_memory WHERE scope=? AND threadId=?').get(scope,threadId);
    return row?JSON.parse(String(row.data)) as NativeFirstMemory:undefined;
  }

  reserve(scope:string,row:NativeFirstMemory){
    this.db.prepare('INSERT INTO native_first_project_memory VALUES(?,?,?,?)')
      .run(scope,row.threadId,row.clientRequestId,JSON.stringify(row));
  }

  confirm(scope:string,row:NativeFirstMemory,turnId:string,status:string) {
    this.db.prepare('UPDATE native_first_project_memory SET data=? WHERE scope=? AND threadId=? AND clientKey=?')
      .run(JSON.stringify({...row,turnId,status}),scope,row.threadId,row.clientRequestId);
  }
}
