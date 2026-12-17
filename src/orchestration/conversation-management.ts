import type {DatabaseSync} from 'node:sqlite';
import type {ManagementCommand,ManagementField,ManagementFlags,ManagementState} from '../shared/conversation-management.ts';
export type {ManagementCommand,ManagementField,ManagementFlags,ManagementState} from '../shared/conversation-management.ts';
type Receipt={field:ManagementField;value:number;expectedVersion:number;response:string|null;errorCode:string|null;errorStatus:number|null;errorMessage:string|null};
type Result={status:'applied'|'dispatch'|'pending';state:ManagementState};
const issue=(code:string,message:string,statusCode=409)=>Object.assign(new Error(message),{code,statusCode});
const empty:ManagementFlags={favorite:false,hidden:false,archived:false};

export class ConversationManagement {
  readonly db:DatabaseSync;
  constructor(db:DatabaseSync){
    this.db=db;
    db.exec(`CREATE TABLE IF NOT EXISTS conversation_preferences(
      conversationId TEXT PRIMARY KEY, favorite INTEGER NOT NULL, hidden INTEGER NOT NULL,
      archived INTEGER NOT NULL, version INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS conversation_management_commands(
      conversationId TEXT NOT NULL, clientRequestId TEXT NOT NULL, field TEXT NOT NULL CHECK(field IN ('favorite','hidden','archived')),
      value INTEGER NOT NULL, expectedVersion INTEGER NOT NULL, response TEXT, errorCode TEXT, errorStatus INTEGER, errorMessage TEXT,
      PRIMARY KEY(conversationId,clientRequestId)
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS conversation_management_pending ON conversation_management_commands(conversationId)
      WHERE response IS NULL AND errorCode IS NULL`);
  }
  read(id:string,defaults:Partial<ManagementFlags>={}):ManagementState {
    const row=this.db.prepare('SELECT favorite,hidden,archived,version FROM conversation_preferences WHERE conversationId=?').get(id);
    const state:ManagementState=row?{favorite:!!row.favorite,hidden:!!row.hidden,archived:!!row.archived,version:Number(row.version)}
      :{...empty,...defaults,version:0};
    const pending=this.db.prepare('SELECT clientRequestId,field,value FROM conversation_management_commands WHERE conversationId=? AND response IS NULL AND errorCode IS NULL').get(id);
    if(pending)state.pending={clientRequestId:String(pending.clientRequestId),field:pending.field as ManagementField,value:!!pending.value};
    return state;
  }
  private transaction<T>(action:()=>T){
    this.db.exec('BEGIN IMMEDIATE');
    try{const result=action();this.db.exec('COMMIT');return result;}
    catch(error){this.db.exec('ROLLBACK');throw error;}
  }
  private receipt(id:string,key:string):Receipt|undefined {
    return this.db.prepare('SELECT field,value,expectedVersion,response,errorCode,errorStatus,errorMessage FROM conversation_management_commands WHERE conversationId=? AND clientRequestId=?').get(id,key) as Receipt|undefined;
  }
  private result(id:string,receipt:Receipt):Result {
    if(receipt.errorCode)throw Object.assign(issue(receipt.errorCode,receipt.errorMessage??'The previous management request was rejected.',receipt.errorStatus??409),{managementRejected:true});
    if(receipt.response)return {status:'applied',state:JSON.parse(receipt.response)};
    return {status:'pending',state:this.read(id)};
  }
  private materialize(id:string,state:ManagementState){
    this.db.prepare('INSERT OR IGNORE INTO conversation_preferences VALUES(?,?,?,?,?)').run(id,+state.favorite,+state.hidden,+state.archived,state.version);
  }
  start(id:string,command:ManagementCommand,defaults:Partial<ManagementFlags>={},nativeArchive=false,beforeStart?:()=>void):Result {
    const {field,value,clientRequestId,expectedVersion}=command;
    if(!Object.hasOwn(empty,field)||typeof value!=='boolean'||!Number.isSafeInteger(expectedVersion)||expectedVersion<0||
        !/^[a-zA-Z0-9_-]{8,128}$/.test(clientRequestId)||nativeArchive&&field!=='archived'){
      throw issue('CONVERSATION_INVALID_COMMAND','Invalid management command.',400);
    }
    return this.transaction(()=>{
      const prior=this.receipt(id,clientRequestId);
      if(prior){
        if(prior.field!==field||!!prior.value!==value||prior.expectedVersion!==expectedVersion){
          throw issue('CONVERSATION_COMMAND_CONFLICT','Request ID already used for another change.');
        }
        return this.result(id,prior);
      }
      const state=this.read(id,defaults);
      if(state.pending)throw issue('CONVERSATION_MANAGEMENT_PENDING','An archive request is waiting for confirmation.');
      if(state.version!==expectedVersion)throw issue('CONVERSATION_VERSION_CONFLICT','The conversation changed. Refresh its current state.');
      beforeStart?.();
      this.materialize(id,state);
      this.db.prepare('INSERT INTO conversation_management_commands(conversationId,clientRequestId,field,value,expectedVersion) VALUES(?,?,?,?,?)').run(id,clientRequestId,field,+value,expectedVersion);
      if(nativeArchive)return {status:'dispatch',state:this.read(id)};
      return this.apply(id,clientRequestId,field,value);
    });
  }
  private apply(id:string,key:string,field:ManagementField,value:boolean):Result {
    this.db.prepare(`UPDATE conversation_preferences SET ${field}=?,version=version+1 WHERE conversationId=? AND ${field}<>?`).run(+value,id,+value);
    const {pending,...state}=this.read(id);
    this.db.prepare('UPDATE conversation_management_commands SET response=? WHERE conversationId=? AND clientRequestId=?').run(JSON.stringify(state),id,key);
    return {status:'applied',state};
  }
  complete(id:string,key:string):Result {
    return this.transaction(()=>{
      const prior=this.receipt(id,key);
      if(!prior)throw issue('CONVERSATION_COMMAND_MISSING','Unknown archive request.',404);
      if(prior.response||prior.errorCode)return this.result(id,prior);
      return this.apply(id,key,prior.field,!!prior.value);
    });
  }
  reject(id:string,key:string,code:string,statusCode:number,message?:string){
    this.db.prepare('UPDATE conversation_management_commands SET errorCode=?,errorStatus=?,errorMessage=? WHERE conversationId=? AND clientRequestId=? AND response IS NULL AND errorCode IS NULL')
      .run(code,statusCode,message??null,id,key);
  }
  observeArchive(id:string,archived:boolean):ManagementState|undefined {
    const current=this.read(id);
    if(current.pending?current.pending.value!==archived:current.archived===archived)return;
    return this.transaction(()=>{
      const state=this.read(id);
      if(state.pending)return state.pending.value===archived?this.apply(id,state.pending.clientRequestId,'archived',archived).state:undefined;
      if(state.archived===archived)return;
      const changed=this.db.prepare('UPDATE conversation_preferences SET archived=?,version=version+1 WHERE conversationId=?').run(+archived,id);
      if(changed.changes)return this.read(id);
    });
  }
  updateLegacyFlags(id:string,patch:Partial<Pick<ManagementFlags,'favorite'|'hidden'>>,defaults:Partial<ManagementFlags>={}):ManagementState {
    return this.transaction(()=>{
      const state=this.read(id,defaults);
      if(state.pending)throw issue('CONVERSATION_MANAGEMENT_PENDING','An archive request is waiting for confirmation.');
      const favorite=patch.favorite??state.favorite,hidden=patch.hidden??state.hidden;
      if(favorite===state.favorite&&hidden===state.hidden)return state;
      this.materialize(id,state);
      this.db.prepare('UPDATE conversation_preferences SET favorite=?,hidden=?,version=version+1 WHERE conversationId=?').run(+favorite,+hidden,id);
      return this.read(id);
    });
  }
}
