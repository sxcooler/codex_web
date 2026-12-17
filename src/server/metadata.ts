import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import {isAbsolute} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {pathKey} from '../projects.ts';
import type {LastTaskSettings} from '../codex/last-task-settings.ts';
import {ConversationIdentities,conversationDataKey,type ConversationIdentity} from '../orchestration/conversation-identities.ts';
import {ConversationManagement,type ManagementState} from '../orchestration/conversation-management.ts';
import {rootKey} from './project-catalog.ts';
import type {DirectoryPosition} from '../shared/agents.ts';
import type {SessionQuery} from './shared-client-state.ts';

export type SessionMetadata={thread_id:string;project_path:string|null;web_title:string|null;last_opened_at:number;created_at:number;favorite:boolean;hidden:boolean;updated_at:number|null};
export type ProjectSync={native_project_id:string|null;idempotency_key:string;suppressed:boolean};
type StoredTaskSettings={revision:number;model:string;effort:string|null};
export type DirectoryAccess={scope?:string;account?:string};
type DirectoryCandidate={id:string;header:string;account:string|null;nativeArchived:number;mixed:number;favorite:number;position:number|null};
export const directorySecond=(value:unknown)=>typeof value==='number'&&Number.isFinite(value)?Math.trunc(value):null;

export class MetadataStore {
  readonly db:DatabaseSync;
  readonly conversations:ConversationIdentities;
  readonly management:ConversationManagement;
  private readonly legacyRecoverySalt=randomUUID();
  constructor(path:string){
    this.db=new DatabaseSync(path,{timeout:5000});
    try {
      this.db.exec('PRAGMA journal_mode=WAL');
      const exists=this.db.prepare("SELECT 1 ok FROM sqlite_master WHERE type='table' AND name='session_meta'").get();
      if(exists && Number((this.db.prepare('PRAGMA user_version').get() as any).user_version)<1){
        const backup=`${path}.v0-${randomUUID()}.bak`;
        this.db.exec(`VACUUM INTO '${backup.replaceAll("'","''")}'`); this.db.exec('BEGIN EXCLUSIVE');
        try {
          if(Number(this.db.prepare('PRAGMA user_version').get()?.user_version)<1)
            this.db.exec('ALTER TABLE session_meta ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0; ALTER TABLE session_meta ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0; ALTER TABLE session_meta ADD COLUMN updated_at INTEGER; PRAGMA user_version=1');
          this.db.exec('COMMIT');
        }
        catch(error){this.db.exec('ROLLBACK');throw error;}
      } else if(!exists) this.db.exec(`CREATE TABLE IF NOT EXISTS session_meta(thread_id TEXT PRIMARY KEY,project_path TEXT,web_title TEXT,last_opened_at INTEGER NOT NULL,created_at INTEGER NOT NULL,favorite INTEGER NOT NULL DEFAULT 0,hidden INTEGER NOT NULL DEFAULT 0,updated_at INTEGER); PRAGMA user_version=1`);
      this.db.exec('CREATE TABLE IF NOT EXISTS known_forks(seq INTEGER PRIMARY KEY AUTOINCREMENT,thread_id TEXT NOT NULL UNIQUE,header TEXT NOT NULL,confirmed_at INTEGER NOT NULL)');
      this.db.exec(`CREATE TABLE IF NOT EXISTS conversation_native_headers(
        conversationId TEXT PRIMARY KEY, header TEXT NOT NULL, account TEXT,
        nativeArchived INTEGER NOT NULL DEFAULT 0
      ) STRICT`);
      const headerColumns=new Set(this.db.prepare("SELECT name FROM pragma_table_info('conversation_native_headers')").all().map(row=>row.name));
      if(!headerColumns.has('account'))this.db.exec('ALTER TABLE conversation_native_headers ADD COLUMN account TEXT');
      if(!headerColumns.has('nativeArchived'))this.db.exec('ALTER TABLE conversation_native_headers ADD COLUMN nativeArchived INTEGER NOT NULL DEFAULT 0');
      this.db.function('directory_name_matches',{deterministic:true},(name,term)=>String(name).toLowerCase().includes(String(term))?1:0);
      this.db.exec('CREATE TABLE IF NOT EXISTS project_sync(native_home TEXT NOT NULL,workspace_id TEXT NOT NULL,native_project_id TEXT,idempotency_key TEXT NOT NULL,suppressed INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(native_home,workspace_id))');
      this.freezeLegacyNativeMetadata();
      this.db.exec(`CREATE TABLE IF NOT EXISTS last_task_settings(
        singleton INTEGER PRIMARY KEY CHECK(singleton=1),
        revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
        model TEXT NOT NULL CHECK(length(model)>0),
        effort TEXT CHECK(length(effort)>0)
      ) STRICT`);
      this.conversations=new ConversationIdentities(this.db);
      this.management=new ConversationManagement(this.db);
    } catch(error) { this.db.close(); throw error; }
  }
  lastTaskSettings():LastTaskSettings {
    const row=this.db.prepare('SELECT revision,model,effort FROM last_task_settings WHERE singleton=1').get() as StoredTaskSettings|undefined;
    return row?{revision:row.revision,lastUsed:{model:row.model,effort:row.effort}}:{revision:0,lastUsed:null};
  }
  saveLastTaskSettings(lastUsed:NonNullable<LastTaskSettings['lastUsed']>):LastTaskSettings {
    const row=this.db.prepare(`INSERT INTO last_task_settings(singleton,revision,model,effort) VALUES(1,1,?,?)
      ON CONFLICT(singleton) DO UPDATE SET revision=revision+1,model=excluded.model,effort=excluded.effort
      RETURNING revision`).get(lastUsed.model,lastUsed.effort) as {revision:number};
    return {revision:row.revision,lastUsed};
  }
  get(id:string):SessionMetadata|null { const row=this.db.prepare('SELECT * FROM session_meta WHERE thread_id=?').get(id) as any; return row?{...row,favorite:!!row.favorite,hidden:!!row.hidden}:null; }
  private freezeLegacyNativeMetadata(){
    const exists=()=>this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='legacy_native_metadata'").get();
    if(exists())return;
    this.db.function('legacy_workspace_id',{deterministic:true},path=>typeof path==='string'
      ?createHash('sha256').update(pathKey(path)).digest('hex').slice(0,24):null);
    this.db.exec('BEGIN IMMEDIATE');
    try{
      if(!exists())this.db.exec(`CREATE TABLE legacy_native_metadata(
        threadId TEXT PRIMARY KEY NOT NULL, scope TEXT, projectId TEXT, projectPath TEXT, createdAt INTEGER NOT NULL,
        account TEXT, conversationId TEXT UNIQUE
      ) STRICT;
      CREATE INDEX legacy_native_metadata_scope ON legacy_native_metadata(scope,threadId);
      INSERT INTO legacy_native_metadata(threadId,scope,projectId,projectPath,createdAt)
        SELECT meta.thread_id,project.home,project.id,meta.project_path,meta.created_at FROM session_meta meta
        LEFT JOIN (
          SELECT workspace_id,min(native_home) AS home,min(native_project_id) AS id FROM project_sync
          GROUP BY workspace_id HAVING count(*)=1 AND max(suppressed)=0 AND min(native_project_id) IS NOT NULL
        ) project ON project.workspace_id=legacy_workspace_id(meta.project_path)
        WHERE meta.thread_id NOT LIKE 'web:%'`);
      this.db.exec('COMMIT');
    }catch(error){this.db.exec('ROLLBACK');throw error;}
  }
  hasLegacyNativeMetadata(id:string){
    return !!this.db.prepare('SELECT 1 FROM legacy_native_metadata WHERE threadId=?').get(id);
  }
  legacyNativeMetadataAccount(conversationId:string){
    return this.db.prepare('SELECT account FROM legacy_native_metadata WHERE conversationId=?').get(conversationId)?.account as string|undefined;
  }
  hasLegacyNativeMetadataOwner(threadId:string){
    return !!this.db.prepare('SELECT 1 FROM legacy_native_metadata WHERE threadId=? AND account IS NOT NULL').get(threadId);
  }
  legacyNativeMetadataPending(id:string,scope:string){
    return !!this.db.prepare('SELECT 1 FROM legacy_native_metadata WHERE threadId=? AND scope=? AND account IS NULL').get(id,scope);
  }
  legacyNativeMetadataEligible(id:string,scope:string,account:string){
    return !!this.db.prepare('SELECT 1 FROM legacy_native_metadata WHERE threadId=? AND scope=? AND (account IS NULL OR account=?)').get(id,scope,account);
  }
  legacyNativeConfirmation(id:string,scope:string,account:string){
    return createHash('sha256').update(JSON.stringify([this.legacyRecoverySalt,id,scope,account])).digest('hex');
  }
  legacyNativeRecoveryOffer(thread:Record<string,unknown>,access:DirectoryAccess){
    const {scope,account}=access;
    if(!scope||!account||typeof thread.id!=='string'||!this.legacyNativeMetadataMatches(thread,scope))return;
    const legacy=this.get(thread.id);
    if(legacy?.favorite||legacy?.hidden)return this.legacyNativeConfirmation(thread.id,scope,account);
  }
  private legacyNativeMetadataMatches(thread:Record<string,unknown>,scope:string){
    if(typeof thread.id!=='string'||thread.ephemeral!==false||typeof thread.cwd!=='string'||!isAbsolute(thread.cwd)||
      typeof thread.projectId!=='string'||typeof thread.createdAt!=='number'||!Number.isSafeInteger(thread.createdAt)||thread.createdAt<=0)return false;
    const anchor=this.db.prepare(`SELECT projectPath FROM legacy_native_metadata
      WHERE threadId=? AND scope=? AND projectId=? AND account IS NULL AND createdAt/1000>=?`)
      .get(thread.id,scope,thread.projectId,thread.createdAt);
    return typeof anchor?.projectPath==='string'&&isAbsolute(anchor.projectPath)&&rootKey(thread.cwd)===rootKey(anchor.projectPath);
  }
  adoptLegacyNativeMetadata(binding:ConversationIdentity,thread:Record<string,unknown>,account:string){
    if(binding.source!=='native'||binding.sourceId!==thread.id||!this.legacyNativeMetadataMatches(thread,binding.scope))return false;
    // The upgrade origin is fixed before project synchronization can associate another home.
    this.db.exec('BEGIN IMMEDIATE');
    try{
      const legacy=this.get(binding.sourceId);
      const claimed=legacy&&
        this.db.prepare(`UPDATE legacy_native_metadata SET account=?,conversationId=?
          WHERE threadId=? AND scope=? AND account IS NULL AND createdAt=? AND projectPath=?`)
          .run(account,binding.conversationId,binding.sourceId,binding.scope,legacy.created_at,legacy.project_path).changes===1;
      if(claimed){
        this.db.prepare(`INSERT INTO session_meta VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(thread_id) DO UPDATE SET
          project_path=coalesce(session_meta.project_path,excluded.project_path),
          web_title=coalesce(session_meta.web_title,excluded.web_title),
          last_opened_at=max(session_meta.last_opened_at,excluded.last_opened_at),
          created_at=min(session_meta.created_at,excluded.created_at),
          favorite=max(session_meta.favorite,excluded.favorite),hidden=max(session_meta.hidden,excluded.hidden),
          updated_at=max(coalesce(session_meta.updated_at,0),coalesce(excluded.updated_at,0))`)
          .run(conversationDataKey(binding.conversationId),legacy.project_path,legacy.web_title===thread.name?legacy.web_title:null,
            legacy.last_opened_at,legacy.created_at,+legacy.favorite,+legacy.hidden,legacy.updated_at);
      }
      this.db.exec('COMMIT');
      return claimed===true;
    }catch(error){this.db.exec('ROLLBACK');throw error;}
  }
  nativeManagementDefaults(binding:ConversationIdentity,archived=false){
    const legacy=this.get(conversationDataKey(binding.conversationId));
    return {favorite:legacy?.favorite??false,hidden:legacy?.hidden??false,archived};
  }
  nativeManagementMetadata(binding:ConversationIdentity,state?:ManagementState,base=this.get(conversationDataKey(binding.conversationId))):SessionMetadata|null{
    const flags=state??this.management.read(binding.conversationId,this.nativeManagementDefaults(binding));
    if(!base&&!flags.favorite&&!flags.hidden&&!flags.version)return null;
    return {...(base??{project_path:null,web_title:null,last_opened_at:0,created_at:0,updated_at:null}),
      thread_id:binding.sourceId,favorite:flags.favorite,hidden:flags.hidden};
  }
  projectSync(home:string,workspaceId:string):ProjectSync{
    this.db.prepare('INSERT OR IGNORE INTO project_sync(native_home,workspace_id,idempotency_key) VALUES(?,?,?)').run(home,workspaceId,randomUUID());
    const row=this.db.prepare('SELECT native_project_id,idempotency_key,suppressed FROM project_sync WHERE native_home=? AND workspace_id=?').get(home,workspaceId) as any;
    return {...row,suppressed:!!row.suppressed};
  }
  saveProjectSync(home:string,workspaceId:string,value:ProjectSync){this.db.prepare('UPDATE project_sync SET native_project_id=?,idempotency_key=?,suppressed=? WHERE native_home=? AND workspace_id=?').run(value.native_project_id,value.idempotency_key,value.suppressed?1:0,home,workspaceId);}
  save(id:string,projectPath:string|null,title:string|null){const now=Date.now();this.db.prepare(`INSERT INTO session_meta(thread_id,project_path,web_title,last_opened_at,created_at,favorite,hidden,updated_at) VALUES(?,?,?,?,?,0,0,?) ON CONFLICT(thread_id) DO UPDATE SET last_opened_at=excluded.last_opened_at,project_path=excluded.project_path,web_title=COALESCE(session_meta.web_title,excluded.web_title),updated_at=excluded.updated_at`).run(id,projectPath,title,now,now,now);return this.get(id)!;}
  update(id:string,patch:{favorite?:boolean;hidden?:boolean;webTitle?:string|null}){const current=this.get(id)??this.save(id,null,null);this.db.prepare('UPDATE session_meta SET favorite=?,hidden=?,web_title=?,updated_at=? WHERE thread_id=?').run(patch.favorite??current.favorite?1:0,patch.hidden??current.hidden?1:0,patch.webTitle===undefined?current.web_title:patch.webTitle,Date.now(),id);return this.get(id)!;}
  registerFork(thread:any):'hard'|'soft'|false{
    if(typeof thread?.id!=='string'||typeof thread.forkedFromId!=='string'||!thread.forkedFromId||thread.parentThreadId||(thread.source&&typeof thread.source==='object'&&(Object.hasOwn(thread.source,'subAgent')||Object.hasOwn(thread.source,'subagent'))))return false;
    const {turns,...header}=thread;
    const serialized=JSON.stringify(header),previous=this.db.prepare('SELECT header FROM known_forks WHERE thread_id=?').get(thread.id) as {header:string}|undefined;
    const oldHeader=previous?JSON.parse(previous.header):undefined,savedHeader=JSON.parse(serialized);
    const meaning=(value:any)=>{const {status,release,updatedAt,recencyAt,...fields}=value;for(const key of ['cwd','path'])if(typeof fields[key]==='string')fields[key]=pathKey(fields[key]);return fields;};
    const changed=!previous||!isDeepStrictEqual(meaning(oldHeader),meaning(savedHeader))?'hard':oldHeader.updatedAt!==savedHeader.updatedAt||oldHeader.recencyAt!==savedHeader.recencyAt?'soft':false;
    this.db.prepare('INSERT INTO known_forks(thread_id,header,confirmed_at) VALUES(?,?,?) ON CONFLICT(thread_id) DO UPDATE SET header=excluded.header,confirmed_at=excluded.confirmed_at').run(thread.id,serialized,Date.now());
    return changed;
  }
  knownForks(before=Number.MAX_SAFE_INTEGER){return (this.db.prepare('SELECT seq,thread_id,header FROM known_forks WHERE seq<? ORDER BY seq DESC LIMIT 32').all(before) as Array<{seq:number;thread_id:string;header:string}>).map(row=>({seq:row.seq,id:row.thread_id,header:JSON.parse(row.header)}));}
  rememberNativeHeader(conversationId:string,thread:Record<string,unknown>,archived:boolean,account?:string){
    const {id,name,preview,cwd,projectId,source,createdAt,updatedAt,recencyAt}=thread;
    const header=JSON.stringify({id,name,preview,cwd,projectId,source,createdAt:directorySecond(createdAt),
      updatedAt:directorySecond(updatedAt),recencyAt:directorySecond(recencyAt)});
    this.db.prepare(`INSERT INTO conversation_native_headers(conversationId,header,account,nativeArchived) VALUES(?,?,?,?)
      ON CONFLICT(conversationId) DO UPDATE SET header=excluded.header,account=excluded.account,nativeArchived=excluded.nativeArchived
      WHERE (account IS NULL OR excluded.account IS NOT NULL) AND
        (header<>excluded.header OR account IS NOT excluded.account OR nativeArchived<>excluded.nativeArchived)`)
      .run(conversationId,header,account??null,+archived);
  }
  nativeHeaderAccount(conversationId:string){
    const row=this.db.prepare('SELECT account FROM conversation_native_headers WHERE conversationId=?').get(conversationId);
    return typeof row?.account==='string'?row.account:undefined;
  }
  directoryActivity(conversationId:string){
    return this.db.prepare('SELECT agentId,CAST(observedAt/1000 AS INTEGER) AS time FROM conversation_activity WHERE conversationId=?')
      .get(conversationId) as {agentId:string;time:number}|undefined;
  }
  directoryProjection(query:SessionQuery,access:DirectoryAccess,after:DirectoryPosition|undefined,online:boolean,limit:number){
    if(!access.scope||!online&&!access.account)return [];
    const time=query.sortKey==='created_at'?'createdAt':'recencyAt';
    const boundary=after?.time??Number.MIN_SAFE_INTEGER;
    const seek=after?`AND (favorite < ? OR (favorite=? AND
      (coalesce(${time},-9007199254740991) < ? OR (coalesce(${time},-9007199254740991) = ? AND id > ?))))`:'';
    return this.db.prepare(`WITH candidates AS (
      SELECT binding.sourceId AS id,head.header,head.account,head.nativeArchived,
        coalesce(preference.favorite,meta.favorite,0) AS favorite,coalesce(preference.hidden,meta.hidden,0) AS hidden,
        coalesce(preference.archived,0) AS webArchived,
        coalesce(nullif(json_extract(head.header,'$.name'),''),nullif(meta.web_title,''),json_extract(head.header,'$.preview'),'') AS name,
        json_extract(head.header,'$.createdAt') AS createdAt,
        nullif(max(coalesce(CAST(activity.observedAt/1000 AS INTEGER),-9007199254740991),
          coalesce(json_extract(head.header,'$.recencyAt'),json_extract(head.header,'$.createdAt'),-9007199254740991)),-9007199254740991) AS recencyAt,
        EXISTS(SELECT 1 FROM json_each(state.data,'$.bindings') WHERE json_type(value,'$.nativeSessionId')='text' LIMIT 1 OFFSET 1) AS mixed,
        activity.conversationId IS NOT NULL AS active,
        (SELECT json_extract(value,'$.account') FROM json_each(state.data,'$.bindings') WHERE json_extract(value,'$.agentId')='codex'
          AND json_type(value,'$.nativeSessionId')='text' LIMIT 1) AS boundAccount
      FROM conversation_identities binding
      JOIN conversation_native_headers head USING(conversationId)
      JOIN conversation_turn_state state ON state.id=binding.conversationId
      LEFT JOIN conversation_activity activity USING(conversationId)
      LEFT JOIN conversation_preferences preference USING(conversationId)
      LEFT JOIN session_meta meta ON meta.thread_id='web:'||binding.conversationId
      WHERE binding.source='native' AND binding.scope=?
    ) SELECT id,header,account,nativeArchived,mixed,favorite,${time} AS position FROM candidates
      WHERE (mixed OR active) AND (boundAccount IS NULL OR boundAccount=?) AND (account IS NULL OR account=?)
        AND (? OR (mixed AND account IS NOT NULL AND account=?))
        AND (CASE WHEN mixed THEN webArchived ELSE nativeArchived END)=?
        AND (? OR NOT hidden) AND directory_name_matches(name,?) ${seek}
      ORDER BY favorite DESC,${time} DESC,id LIMIT ?`)
      .all(access.scope,access.account??null,access.account??null,+online,access.account??null,+query.archived,
        +(query.archived||query.includeHidden),query.searchTerm.toLowerCase(),...(after?[+after.favorite,+after.favorite,boundary,boundary,after.id]:[]),limit) as DirectoryCandidate[];
  }
  directorySupplements(after:string,limit:number,scope?:string){
    if(scope)return this.db.prepare(`SELECT id, max(favorite) AS favorite FROM (
      SELECT binding.sourceId AS id, 1 AS favorite FROM conversation_identities binding
        LEFT JOIN session_meta meta ON meta.thread_id='web:'||binding.conversationId
        LEFT JOIN conversation_preferences preference ON preference.conversationId=binding.conversationId
        WHERE binding.source='native' AND binding.scope=? AND binding.sourceId>?
          AND (coalesce(preference.favorite,meta.favorite)=1 OR EXISTS (
            SELECT 1 FROM conversation_management_commands command WHERE command.conversationId=binding.conversationId
              AND command.response IS NULL AND command.errorCode IS NULL))
      UNION ALL SELECT legacy.threadId,1 FROM legacy_native_metadata legacy
        JOIN session_meta meta ON meta.thread_id=legacy.threadId
        WHERE legacy.scope=? AND legacy.account IS NULL AND legacy.threadId>? AND meta.favorite=1
      UNION ALL SELECT thread_id,0 FROM known_forks WHERE thread_id>?
    ) GROUP BY id ORDER BY id LIMIT ?`).all(scope,after,scope,after,after,limit) as Array<{id:string;favorite:number}>;
    return this.db.prepare(`SELECT thread_id AS id, max(favorite) AS favorite FROM (
      SELECT thread_id,favorite FROM session_meta WHERE thread_id>? AND favorite=1 AND thread_id NOT LIKE 'web:%'
        AND NOT EXISTS(SELECT 1 FROM legacy_native_metadata legacy WHERE legacy.threadId=session_meta.thread_id)
      UNION ALL SELECT thread_id,0 FROM known_forks WHERE thread_id>?
    ) GROUP BY thread_id ORDER BY thread_id LIMIT ?`).all(after,after,limit) as Array<{id:string;favorite:number}>;
  }
  nextForkTitle(source:{name?:string|null;preview?:string}):string{
    const title=source.name?.trim()||source.preview?.trim()||'Untitled',base=title.replace(/（\d+）$/,'');
    const names=new Set((this.db.prepare("SELECT json_extract(header,'$.name') name FROM known_forks WHERE json_type(header,'$.name')='text'").all() as Array<{name:string}>).map(row=>row.name));
    names.add(title);
    for(let number=1;;number++){
      const suffix=`（${number}）`,name=base.slice(0,120-suffix.length).replace(/[\uD800-\uDBFF]$/,'').trimEnd()+suffix;
      if(!names.has(name))return name;
    }
  }
  hasForksBefore(before:number){return !!this.db.prepare('SELECT 1 FROM known_forks WHERE seq<? LIMIT 1').get(before);}
  clear(id:string){this.db.prepare('DELETE FROM session_meta WHERE thread_id=?').run(id);}
  close(){this.db.close();}
}
