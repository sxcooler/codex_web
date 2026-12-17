import type {DatabaseSync} from 'node:sqlite';
import type {NativeCreationReceipt,NativeCreationStore} from '../shared/native-creation-receipts.ts';

export class NativeCreationReceipts implements NativeCreationStore {
  private readonly db:DatabaseSync;

  constructor(db:DatabaseSync){
    this.db=db;
    db.exec(`CREATE TABLE IF NOT EXISTS native_creation_receipts (
      clientKey TEXT PRIMARY KEY, scope TEXT NOT NULL, account TEXT, signature TEXT NOT NULL,
      threadId TEXT, turnId TEXT, status TEXT
    ) STRICT`);
  }

  read(clientKey:string){
    return this.db.prepare('SELECT scope,account,signature,threadId,turnId,status FROM native_creation_receipts WHERE clientKey=?')
      .get(clientKey) as NativeCreationReceipt|undefined;
  }

  reserve(clientKey:string,scope:string,account:string|null,signature:string){
    return this.db.prepare('INSERT INTO native_creation_receipts(clientKey,scope,account,signature) VALUES(?,?,?,?) ON CONFLICT(clientKey) DO NOTHING')
      .run(clientKey,scope,account,signature).changes===1;
  }

  bindThread(clientKey:string,threadId:string){
    this.db.prepare('UPDATE native_creation_receipts SET threadId=? WHERE clientKey=? AND threadId IS NULL').run(threadId,clientKey);
  }

  confirm(clientKey:string,turnId:string|null,status:string){
    this.db.prepare('UPDATE native_creation_receipts SET turnId=?,status=? WHERE clientKey=?').run(turnId,status,clientKey);
  }
}
