import {initializeSessionEvents,readSessionEvents,recordSessionEvent} from './editor-session-events.ts';
import {createHash, randomUUID} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {realpath} from 'node:fs/promises';
import {acpFingerprint,acpReplayEvidenceLimit,mergeAcpReplayGap,observeAcpReplay} from './acp-replay.ts';
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';
import {pathKey, type Projects} from '../projects.ts';
import type {RoundNotification} from '../shared/conversation-turns.ts';
import type {AgentCatalog, AgentCatalogOptions, AgentChatSnapshot, AgentChatSummary, AgentChatTurn, ConversationDirectoryRow, DirectoryPosition, DirectorySort, EditorAgent, EditorNativeSession} from '../shared/agents.ts';
import type {FirstMemoryPrompt} from '../shared/project-memory.ts';
import {mergeAntigravityCatalog,verifiedProviderSelection} from '../shared/provider-continuity.ts';
import {conversationPageSize,projectConversationRows,readConversationCursor} from './conversation-history.ts';
import {openOwnedAcpSession} from '../shared/acp-ownership.ts';
import type {PrepareAgyAttachments,PreparedAgyAttachments} from '../shared/agy-attachments.ts';
import {AgentRegistry} from '../shared/agent-registry.ts';
import {conversationOperations,conversationTurnError} from '../shared/conversation-turn-driver.ts';

type Settings = {model?:string; effort?:string; permissionMode?:string};
type Message = Settings & {text:string; clientRequestId:string; expectedVersion?:number; attachmentIds?:string[]};
type Action = {turnId:string; clientRequestId:string; expectedVersion?:number; requestId?:string; optionId?:string; answer?:unknown};
type Creation = Settings & {agentId?:string; projectId?:string; prompt?:string; clientRequestId:string; nativeProjectId?:string|null; attachmentIds?:string[]; useLastTaskSettings?:boolean;
  prepareProjectMemory?:()=>FirstMemoryPrompt;prepareAttachments?:PrepareAgyAttachments};
type CreatedEditorConversation = {threadId:string;conversationUrl:string;status:AgentChatTurn['status']|'created';attachmentDelivery?:AgentChatTurn['attachmentDelivery'];foreground?:true};
type Chat = AgentChatSummary & {version:number; cwd:string; nativeId:string|null; writerOpen:number; commandIdentity:string|null;titleAlias:string|null};
type OpenEditor = {session:EditorNativeSession; idle?:NodeJS.Timeout};
type EditorRelease = {session:EditorNativeSession; done:Promise<void>};
import type {MaintenanceAdmission as Maintenance,MaintenanceActivity} from '../shared/maintenance.ts';

export type EditorAcpOwner=(editorId:string,nativeId:string,operation:'verify'|'claim'|'restore',scope?:string)=>void;
export type ReserveAcpModelProbe=(agentId:string,scope:string,nativeId:string)=>()=>void;
export const editorError=(statusCode:number,message:string)=>Object.assign(new Error(message),{statusCode,code:'AGENT_CHAT_ERROR'});
export const editorDirectoryChanged=Symbol('editorDirectoryChanged');
export const editorNotification=Symbol('editorNotification');
const signature=(...parts:unknown[])=>createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const publicTurn=({acpPrompt,acpReplayGap,...turn}:AgentChatTurn)=>turn;
const now=()=>new Date().toISOString();
const attachmentUploads=(agent:EditorAgent)=>agent.attachmentUploads||typeof agent.conversation==='object'&&agent.conversation.attachments;

export class EditorConversations {
  readonly db:DatabaseSync;
  readonly agents:Map<string,EditorAgent>;
  readonly registry:AgentRegistry;
  readonly changes=new EventEmitter();
  readonly projects:Projects;
  readonly conversationScope:string;
  #historyKey=randomUUID();
  private readonly acpOwner?:EditorAcpOwner;
  private readonly reserveAcpModelProbe?:ReserveAcpModelProbe;
  #catalogs=new Map<string,{until:number;read:Promise<AgentCatalog>}>();
  #modelProbe?:{key:string;read:Promise<AgentCatalog>};
  #unconfirmedModelProbe=false;
  #sessions=new Map<string,OpenEditor>();
  #conversationCatalogs=new Map<string,Promise<AgentCatalog>>();
  #releases=new Map<string,EditorRelease>();
  #jobs=new Set<Promise<void>>();
  #closing=false;
  #managementAttached=false;
  readonly #unregisterMaintenance?:()=>void;
  private readonly maintenance?:Maintenance;

  // registerHarness owns the exclusive Web data directory lease for this server.
  constructor(file:string, projects:Projects, agents:EditorAgent[], managementFile?:string,acpOwner?:EditorAcpOwner,reserveAcpModelProbe?:ReserveAcpModelProbe,
    maintenance?:Maintenance) {
    this.projects=projects;
    this.maintenance=maintenance;
    this.acpOwner=acpOwner;
    this.reserveAcpModelProbe=reserveAcpModelProbe;
    this.registry=new AgentRegistry(agents);
    this.agents=this.registry.agents;
    this.changes.setMaxListeners(0);
    this.db=new DatabaseSync(file);
    initializeSessionEvents(this.db);
    this.db.exec('CREATE TABLE IF NOT EXISTS native_history_open(requestId TEXT PRIMARY KEY, signature TEXT NOT NULL, chatId TEXT); CREATE TABLE IF NOT EXISTS native_history_text(chatId TEXT PRIMARY KEY, data TEXT NOT NULL)');

    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS chats(id TEXT PRIMARY KEY, agentId TEXT NOT NULL, projectId TEXT, cwd TEXT NOT NULL, nativeId TEXT,
        title TEXT NOT NULL, titleAlias TEXT, updatedAt TEXT NOT NULL, createdAt INTEGER, version INTEGER NOT NULL DEFAULT 0, model TEXT, effort TEXT,
        writerOpen INTEGER NOT NULL DEFAULT 0, commandIdentity TEXT,
        createKey TEXT NOT NULL UNIQUE, createSig TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS turns(id TEXT PRIMARY KEY, chat TEXT NOT NULL REFERENCES chats(id), data TEXT NOT NULL, dispatched INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS chat_turns ON turns(chat);
      CREATE INDEX IF NOT EXISTS chat_turn_requests ON turns(chat,json_extract(data,'$.clientRequestId'))
        WHERE json_extract(data,'$.clientRequestId') IS NOT NULL;
      CREATE TABLE IF NOT EXISTS chat_catalogs(chat TEXT PRIMARY KEY REFERENCES chats(id), data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS commands(chat TEXT NOT NULL, key TEXT NOT NULL, sig TEXT NOT NULL, PRIMARY KEY(chat,key));
      CREATE TABLE IF NOT EXISTS conversation_scope(singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT NOT NULL) STRICT;`);
    this.db.prepare('INSERT OR IGNORE INTO conversation_scope(singleton,id) VALUES(1,?)').run(randomUUID());
    this.conversationScope=String(this.db.prepare('SELECT id FROM conversation_scope WHERE singleton=1').get()!.id);
    if(!this.db.prepare("SELECT 1 FROM pragma_table_info('chats') WHERE name='createdAt'").get()){
      this.db.exec('ALTER TABLE chats ADD COLUMN createdAt INTEGER');
    }
    if(!this.db.prepare("SELECT 1 FROM pragma_table_info('chats') WHERE name='writerOpen'").get()){
      this.db.exec('ALTER TABLE chats ADD COLUMN writerOpen INTEGER NOT NULL DEFAULT 0');
    }
    if(!this.db.prepare("SELECT 1 FROM pragma_table_info('chats') WHERE name='commandIdentity'").get()){
      this.db.exec('ALTER TABLE chats ADD COLUMN commandIdentity TEXT');
    }
    if(!this.db.prepare("SELECT 1 FROM pragma_table_info('chats') WHERE name='titleAlias'").get()){
      this.db.exec('ALTER TABLE chats ADD COLUMN titleAlias TEXT');
    }
    if(managementFile){
      const location=pathToFileURL(managementFile);location.searchParams.set('mode','ro');
      this.db.prepare('ATTACH DATABASE ? AS management').run(location.href);
      this.#managementAttached=true;
    }
    this.db.function('directory_name_matches',{deterministic:true},(title,term)=>String(title).toLowerCase().includes(String(term))?1:0);
    for(const row of this.db.prepare("SELECT id,chat,data,dispatched FROM turns WHERE json_extract(data,'$.status')='running'").all()){
      const turn=JSON.parse(String(row.data)) as AgentChatTurn;
      turn.status=row.dispatched?'unknown':'failed';
      if(turn.projectMemoryState==='reserved')turn.projectMemoryState='not-sent';
      turn.error=row.dispatched?'Web restarted before the agent confirmed this turn.':'Web restarted before sending this turn.';
      delete turn.pending;delete turn.permission;
      this.#save(String(row.chat),turn);
    }
    this.#unregisterMaintenance=maintenance?.register(()=>this.maintenanceActivity());
  }
  agent(id:string){
    const agent=this.registry.get(id);
    if(!agent)throw editorError(404,'Unknown agent.');
    return agent;
  }
  async #cwd(projectId?:string){
    return projectId?(await this.projects.resolve(projectId)).path:await realpath(this.projects.root);
  }
  async nativeHistoryPage(projectId?:string,cursor?:string,agentId='antigravity'){
    const agent=this.agent(agentId),history=agent.history;
    if(!history)throw editorError(409,'This agent does not offer CLI history.');
    const scope=agent.commandIdentity?.()??this.conversationScope;
    if(agent.commandIdentity&&!agent.commandIdentity())throw editorError(409,'The history command binding is unavailable.');
    const cwd=await this.#cwd(projectId),page=await history.list(cwd,cursor);
    if(pathKey(cwd)!==pathKey(await this.#cwd(projectId))||agent.commandIdentity&&agent.commandIdentity()!==scope)throw editorError(409,'The workspace or binding changed during discovery.');
    const existing=this.db.prepare('SELECT id FROM chats WHERE agentId=? AND cwd=? AND nativeId=? AND projectId IS ? AND commandIdentity IS ?');
    return {...page,sessions:page.sessions.map(row=>{
      const chat=existing.get(agentId,cwd,row.sessionId,projectId??null,agent.commandIdentity?scope:null);
      return {...row,...(chat&&{conversationUrl:'/agent-conversations/'+chat.id})};
    })};
  }
  async openNativeHistory(input:{projectId?:string;cursor?:string;sessionId:string;fork:boolean;clientRequestId:string},authorized:()=>boolean,agentId='antigravity'){
    const agent=this.agent(agentId),commandIdentity=agent.commandIdentity?.();
    const checkView=()=>{
      if(!authorized()||this.#closing)throw editorError(409,'The authorized history view changed.');
      if(agent.commandIdentity&&(!commandIdentity||agent.commandIdentity()!==commandIdentity))throw editorError(409,'The history command binding changed.');
    };
    checkView();
    const {sessionId,projectId,clientRequestId,fork,cursor}=input;
    const history=agent.history,owner=this.acpOwner;
    if(!history||!owner||!this.reserveAcpModelProbe)throw editorError(409,'Native history ownership is unavailable.');
    const sig=agent.id==='antigravity'&&!commandIdentity?signature(projectId,sessionId,fork):
      signature(agent.id,commandIdentity,projectId,sessionId,fork);
    const url=(id:unknown)=>({conversationUrl:'/agent-conversations/'+id});
    const previous=this.db.prepare('SELECT * FROM native_history_open WHERE requestId=?').get(clientRequestId);
    if(previous){
      if(previous.signature!==sig||!previous.chatId)throw editorError(409,'Check CLI history before retrying this request.');
      return url(previous.chatId);
    }
    const cwd=await this.#cwd(projectId),page=await this.nativeHistoryPage(projectId,cursor,agentId);
    checkView();
    const row=page.sessions.find(item=>item.sessionId===sessionId);
    if(!row||fork&&!page.canFork)throw editorError(409,'This session is unavailable in the current workspace.');
    const existing=row.conversationUrl?.split('/').at(-1);
    if(existing&&!fork)return url(existing);
    const check=()=>{
      checkView();
      if(existing){
        const chat=this.#chat(existing);
        this.#verifyAcpOwner(chat);this.#assertWritable(chat);
        if(chat.writerOpen||this.#active.has(existing))throw editorError(409,'The source session still has an active writer.');
      }
    };
    check();
    const done=this.maintenance?.admit({source:agent.id,operationId:clientRequestId,nativeSessionId:sessionId,kind:'writing'});
    try{
    const pending=this.db.prepare('INSERT OR IGNORE INTO native_history_open VALUES(?,?,NULL)').run(clientRequestId,sig);
    if(!pending.changes)throw editorError(409,'This request was already submitted.');
    let release:(()=>void)|undefined,leasedId:string|undefined,forkPossiblyWritten=false;
    try{
      const result=await history.read(cwd,{sessionId,fork,beforeFork:()=>{check();forkPossiblyWritten=true;},beforeRead:nativeId=>{
        check();
        if(existing&&nativeId===sessionId||leasedId===nativeId)return;
        release?.();release=undefined;
        release=this.reserveAcpModelProbe!(agent.id,commandIdentity??this.conversationScope,nativeId);leasedId=nativeId;
      }});
      const currentCwd=await this.#cwd(projectId);
      if(pathKey(currentCwd)!==pathKey(cwd)||!result.sessionId||fork===(result.sessionId===sessionId)||leasedId!==result.sessionId)
        throw editorError(409,'Native history binding changed.');
      check();
      const id=randomUUID(),updated=row.updatedAt??now(),createdAt=Math.trunc(Date.parse(updated)/1000);
      this.#transaction(()=>{
        this.db.prepare('INSERT INTO chats(id,agentId,projectId,cwd,nativeId,title,updatedAt,createdAt,createKey,createSig,commandIdentity) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
          .run(id,agent.id,projectId??null,cwd,result.sessionId,row.title??'',updated,createdAt,clientRequestId,sig,commandIdentity??null);
        this.db.prepare('INSERT INTO native_history_text VALUES(?,?)').run(id,JSON.stringify(result.messages));
        this.db.prepare('UPDATE native_history_open SET chatId=? WHERE requestId=?').run(id,clientRequestId);
        release?.();release=undefined;
        owner(id,result.sessionId,'claim',commandIdentity);
      });
      this.changes.emit(editorDirectoryChanged);
      return url(id);
    }catch(error){
      if(!forkPossiblyWritten)this.db.prepare('DELETE FROM native_history_open WHERE requestId=? AND chatId IS NULL').run(clientRequestId);
      throw error;
    }finally{release?.();}
    }finally{done?.();}
  }
  async catalog(id:string,projectId?:string,opts:AgentCatalogOptions={},owner=''){
    const agent=this.agent(id),cwd=await this.#cwd(projectId);
    const result=await this.modelCatalog(id,cwd,opts,owner);
    if(pathKey(cwd)!==pathKey(await this.#cwd(projectId)))throw editorError(409,'Conversation workspace has changed.');
    const driver=typeof agent.conversation==='object'?agent.conversation:undefined;
    const live={...result,permissions:[]};
    return {...result,operations:conversationOperations(driver,agent,live)};
  }
  async modelCatalog(agentId:string,cwd:string,opts:AgentCatalogOptions={},owner=''){
    if(this.#closing)throw editorError(503,'The agent model catalog is unavailable.');
    const agent=this.agent(agentId),scope=agent.commandIdentity?.(),{model}=opts;
    if(agent.unavailableReason)throw editorError(503,agent.unavailableReason);
    if(agent.commandIdentity&&!scope)throw editorError(409,'The configured agent command has changed or is unavailable.');
    if(model!==undefined&&(typeof model!=='string'||!model||model.trim()!==model||model.length>256||/[\u0000-\u001f\u007f]/.test(model)))throw editorError(400,'Invalid model identifier.');
    if(model!==undefined&&agent.openOwned&&this.#unconfirmedModelProbe)throw editorError(409,'The prior model query process did not confirm shutdown.');
    const result=opts.mode==='discovery'&&agent.discoverModels?await agent.discoverModels(cwd,owner,opts.refresh):
      await this.#catalog(agent,cwd,opts,scope);
    if(agent.commandIdentity&&agent.commandIdentity()!==scope)throw editorError(409,'The configured agent command changed during discovery.');
    if(model!==undefined&&!agent.openOwned){
      const entry=result.models.find(item=>item.id===model);
      if(!entry)throw editorError(409,'The selected model is unavailable.');
      return {...result,models:[entry],defaultModel:model===result.defaultModel?model:undefined};
    }
    return result;
  }
  #catalog(agent:EditorAgent,cwd:string,opts:AgentCatalogOptions={},scope?:string){
    const model=agent.openOwned?opts.model:undefined;
    const key=JSON.stringify([agent.id,pathKey(cwd),scope,model,opts.refresh]);
    let entry=this.#catalogs.get(key);
    if(!entry||entry.until<=Date.now()){
      if(model!==undefined&&this.#modelProbe){
        if(this.#modelProbe.key===key)return this.#modelProbe.read;
        throw Object.assign(new Error('Antigravity is checking another model. Try again.'),{code:'CONVERSATION_MODEL_PROBE_BUSY',statusCode:409});
      }
      const current={until:Date.now()+60_000,read:(model===undefined?agent.models(cwd,opts):this.#discoverModel(agent,cwd,model)).catch(error=>{
        if(this.#catalogs.get(key)===current)this.#catalogs.delete(key);
        if(model!==undefined&&typeof error?.statusCode==='number')throw error;
        throw editorError(503,error instanceof Error?error.message:'The agent model catalog is unavailable.');
      }).finally(()=>{if(this.#modelProbe?.key===key)this.#modelProbe=undefined;})};
      if(model!==undefined)this.#modelProbe={key,read:current.read};
      if(this.#catalogs.size>=64)this.#catalogs.delete(this.#catalogs.keys().next().value!);
      this.#catalogs.set(key,current);entry=current;
    }
    return entry.read;
  }
  async #discoverModel(agent:EditorAgent,cwd:string,model:string):Promise<AgentCatalog>{
    const open=agent.openOwned,reserve=this.reserveAcpModelProbe;
    if(!open||!reserve)throw editorError(503,'Antigravity model discovery is unavailable.');
    let release:(()=>void)|undefined;
    try{
      const probe=await openOwnedAcpSession(beforeBind=>open(cwd,undefined,beforeBind),id=>{
        release=reserve(agent.id,this.conversationScope,id);
      });
      try{
        if(!probe.catalog.models.some(choice=>choice.id===model))throw editorError(409,'The selected Antigravity model is unavailable.');
        const selected=await probe.select(model),catalog=probe.catalog;
        const entry=catalog.models.find(choice=>choice.id===model);
        if(selected.model!==model||catalog.defaultModel!==model||!entry)throw editorError(409,'Antigravity did not confirm the selected model.');
        const defaultEffort=selected.effort===catalog.defaultEffort&&entry.efforts?.includes(selected.effort??'')?selected.effort:undefined;
        return {models:[entry],defaultModel:model,defaultEffort};
      }finally{
        await probe.disconnect();
        release?.();
        release=undefined;
      }
    }finally{
      // Keep the reserved handle fenced while the native process may still own it.
      if(release)this.#unconfirmedModelProbe=true;
    }
  }
  #chat(id:string):Chat{
    const row=this.db.prepare('SELECT * FROM chats WHERE id=?').get(id);
    if(!row)throw editorError(404,'Conversation not found.');
    return row as unknown as Chat;
  }
  conversationAgentId(id:string):string{
    const chat=this.#chat(id);
    this.#assertCommand(chat);
    return chat.agentId;
  }
  async conversationTarget(id:string){
    const chat=this.#chat(id);
    const cwd=await this.#bound(chat);
    const readImportedGap=()=>{
      const history=this.db.prepare('SELECT data FROM native_history_text WHERE chatId=?').get(id);
      if(!history)return;
      const messages=JSON.parse(String(history.data)) as NonNullable<AgentChatSnapshot['nativeHistory']>;
      const fragments=messages.slice(0,acpReplayEvidenceLimit).map(message=>acpFingerprint(message.role,message.text));
      return mergeAcpReplayGap(undefined,{fragments,limited:messages.length>acpReplayEvidenceLimit||undefined});
    };
    const latestTurn=()=>this.db.prepare("SELECT id,json_extract(data,'$.status') AS status FROM turns WHERE chat=? ORDER BY rowid DESC LIMIT 1")
      .get(id) as Pick<AgentChatTurn,'id'|'status'>|undefined;
    const readNativeTurns=()=>this.db.prepare('SELECT data,dispatched FROM turns WHERE chat=? ORDER BY rowid').all(id).map(row=>{
      const turn=JSON.parse(String(row.data)) as AgentChatTurn;
      const deliveryState=!row.dispatched&&(turn.status==='failed'||turn.status==='cancelled')?'not-sent' as const:undefined;
      return {...turn,deliveryState};
    });
    return {cwd,nativeSessionId:chat.nativeId??undefined,projectId:chat.projectId??undefined,readImportedGap,latestTurn,readNativeTurns,commandIdentity:chat.commandIdentity??undefined};
  }
  async workspaceAuthority(id:string,allowUnconfirmedWriter=false){
    const chat=this.#chat(id),cwd=await this.#bound(chat);
    const current=this.#chat(id);
    if(chat.projectId!==current.projectId||chat.cwd!==current.cwd||chat.nativeId!==current.nativeId||chat.commandIdentity!==current.commandIdentity)
      throw editorError(409,'Conversation workspace or binding has changed.');
    this.#assertCommand(current);
    this.#verifyAcpOwner(current);
    this.#assertWritable(current);
    const writerConfirmed=!(this.#closing||this.#releases.has(id)||current.writerOpen&&!this.#sessions.has(id));
    if(!writerConfirmed&&!allowUnconfirmedWriter)
      throw Object.assign(new Error('The workspace writer has not confirmed ownership.'),{statusCode:409,code:'GIT_WORKSPACE_WRITER_UNCONFIRMED'});
    return {cwd,projectId:current.projectId??undefined,model:current.model??undefined,writerConfirmed};
  }
  restoreAcpOwners(){
    for(const row of this.db.prepare('SELECT id,agentId,nativeId,commandIdentity FROM chats WHERE nativeId IS NOT NULL').all()){
      const agent=this.registry.get(String(row.agentId));
      if(agent?.openOwned&&(!agent.commandIdentity||agent.commandIdentity()===row.commandIdentity)){
        this.acpOwner?.(String(row.id),String(row.nativeId),'restore',typeof row.commandIdentity==='string'?row.commandIdentity:undefined);
      }
    }
  }
  #verifyAcpOwner(chat:Chat){
    if(chat.nativeId&&this.agents.get(chat.agentId)?.openOwned){
      if(!this.acpOwner)throw editorError(503,'ACP session ownership is unavailable.');
      this.acpOwner(chat.id,chat.nativeId,'verify',chat.commandIdentity??undefined);
    }
  }
  #open(chat:Chat,cwd:string){
    const agent=this.agent(chat.agentId),existing=chat.nativeId??undefined;
    if(agent.openOwned){
      const owner=this.acpOwner;
      if(!owner)throw editorError(503,'ACP session ownership is unavailable.');
      this.#verifyAcpOwner(chat);
      const open=agent.openOwned;
      return openOwnedAcpSession(beforeBind=>open(cwd,existing,beforeBind),id=>{
        if(existing&&id!==existing)throw editorError(409,'Native session binding changed.');
        owner(chat.id,id,existing?'verify':'claim',chat.commandIdentity??undefined);
      });
    }
    if(!agent.open)throw editorError(503,'This agent has no conversation driver.');
    return agent.open(cwd,existing);
  }
  connectedConversationCatalog(id:string){
    this.#verifyAcpOwner(this.#chat(id));
    return this.#sessions.get(id)?.session.catalog;
  }
  recordAcpTitle(id:string,nativeId:string,title:string){
    if(this.#closing)return;
    const changed=this.db.prepare(`UPDATE chats SET title=?,version=version+1 WHERE id=?
      AND (nativeId IS NULL OR nativeId=?) AND title<>?`).run(title,id,nativeId,title).changes;
    if(changed){
      this.changes.emit(id);
      this.changes.emit(editorDirectoryChanged);
    }
  }
  async renameAlias(id:string,raw:string,authorize:()=>boolean){
    const title=raw.trim(),chat=this.#chat(id);
    if(!title||title.length>200||/[\x00-\x1f\x7f]/.test(title))throw editorError(400,'Enter a valid conversation name.');
    if(chat.agentId!=='antigravity')throw editorError(409,'A Web name is unavailable for this agent.');
    await this.#bound(chat);
    if(!authorize())throw editorError(401,'Authentication required');
    this.#assertWritable(this.#chat(id));
    const changed=this.db.prepare('UPDATE chats SET titleAlias=?,version=version+1 WHERE id=? AND titleAlias IS NOT ?')
      .run(title,id,title).changes;
    if(changed){
      const turn=this.activityTurn(id);
      if(turn)this.onActivity?.(id,turn);
      this.changes.emit(id);this.changes.emit(editorDirectoryChanged);
    }
    return {title};
  }
  conversationCatalog(id:string,opts:AgentCatalogOptions={},owner=''):Promise<AgentCatalog>{
    const agent=this.agent(this.conversationAgentId(id));
    if(opts.model!==undefined||opts.mode==='discovery'&&agent.discoverModels||opts.refresh!==undefined)
      return this.#readConversationModel(id,opts,owner);
    const pending=this.#conversationCatalogs.get(id);
    if(pending)return pending;
    if(this.#closing||this.#active.has(id)&&!this.#sessions.has(id)){
      return Promise.reject(editorError(409,'The current conversation configuration is not ready.'));
    }
    const read=this.#readConversationCatalog(id).finally(()=>this.#conversationCatalogs.delete(id));
    this.#conversationCatalogs.set(id,read);
    return read;
  }
  async #readConversationModel(id:string,opts:AgentCatalogOptions,owner:string){
    const chat=this.#chat(id),cwd=await this.#bound(chat);
    this.#verifyAcpOwner(chat);
    const result=await this.modelCatalog(chat.agentId,cwd,opts,owner);
    if(this.#closing)throw editorError(503,'The agent model catalog is unavailable.');
    const current=this.#chat(id);
    if(pathKey(cwd)!==pathKey(await this.#bound(current))||chat.nativeId!==current.nativeId)
      throw editorError(409,'Conversation workspace or binding has changed.');
    if(this.#closing)throw editorError(503,'The agent model catalog is unavailable.');
    this.#verifyAcpOwner(current);
    return opts.mode==='discovery'?mergeAntigravityCatalog(result,this.#sessions.get(id)?.session.catalog):result;
  }
  async #readConversationCatalog(id:string){
    const chat=this.#chat(id);
    const cwd=await this.#bound(chat);
    this.#verifyAcpOwner(chat);
    const live=this.#sessions.get(id)?.session.catalog;
    if(live)return live;
    if(!chat.nativeId)return this.catalog(chat.agentId,chat.projectId??undefined);
    if(chat.writerOpen||this.#releases.has(id))throw editorError(409,'The prior agent process has not confirmed shutdown.');
    const probe=await this.#open(chat,cwd);
    try{
      if(probe.nativeSessionId!==chat.nativeId)throw editorError(409,'Native session binding changed.');
      return probe.catalog;
    }finally{
      try{
        if('disconnect' in probe&&typeof probe.disconnect==='function')await probe.disconnect();
        else await probe.close(true);
      }
      catch(error){this.db.prepare('UPDATE chats SET writerOpen=1 WHERE id=?').run(id);throw error;}
    }
  }
  async releaseForConversation(id:string){
    this.#verifyAcpOwner(this.#chat(id));
    const catalog=this.#conversationCatalogs.get(id);
    if(catalog){
      try{await catalog;}catch{return false;}
      this.#verifyAcpOwner(this.#chat(id));
    }
    const last=this.#last(id);
    if(last?.status==='running'||last?.status==='unknown')return false;
    const entry=this.#sessions.get(id);
    if(entry)await this.#release(id,entry);
    const closing=this.#releases.get(id);
    if(closing?.session.closeForRecovery){
      await closing.done.catch(()=>{});
      if(this.#releases.get(id)===closing&&await closing.session.closeForRecovery()&&this.#releases.get(id)===closing){
        this.#recordRelease(id);
      }
    }
    return !this.#conversationCatalogs.has(id)&&!this.#releases.has(id)&&!this.#chat(id).writerOpen;
  }
  #summary(row:Chat):AgentChatSummary{
    return {id:row.id,agentId:row.agentId,title:row.titleAlias??row.title,updatedAt:row.updatedAt,...(row.projectId?{projectId:row.projectId}:{}),
      ...(row.model?{model:row.model}:{}),...(row.effort?{effort:row.effort}:{})};
  }
  list(){
    return this.db.prepare('SELECT id,agentId,projectId,title,titleAlias,updatedAt,model,effort FROM chats ORDER BY updatedAt DESC,id').all().map(row=>this.#summary(row as unknown as Chat));
  }
  directoryRows(sort:DirectorySort, searchTerm:string, after:DirectoryPosition|undefined, limit:number,
    filters:{archived:boolean;includeHidden:boolean}={archived:false,includeHidden:false},
    access:{scope?:string;account?:string}={}):Array<ConversationDirectoryRow&{activityAgent?:string}>{
    const time=sort==='created_at'?'createdAt':'recencyAt';
    const joins=this.#managementAttached?`LEFT JOIN management.conversation_identities binding
      ON binding.source='editor' AND binding.scope=? AND binding.sourceId=chats.id AND binding.agentId=chats.agentId
      LEFT JOIN management.conversation_preferences preference ON preference.conversationId=binding.conversationId
      LEFT JOIN management.conversation_activity activity ON activity.conversationId=binding.conversationId
      LEFT JOIN management.conversation_turn_state turnState ON turnState.id=binding.conversationId
      WHERE NOT EXISTS (SELECT 1 FROM json_each(turnState.data,'$.bindings')
        WHERE json_extract(value,'$.agentId')='codex' AND json_type(value,'$.nativeSessionId')='text'
          AND (json_extract(value,'$.scope') IS NOT ? OR (json_extract(value,'$.account') IS NOT NULL AND json_extract(value,'$.account') IS NOT ?)))`:'';
    const sourceTime='unixepoch(updatedAt)',activityTime='CAST(activity.observedAt/1000 AS INTEGER)';
    const recency=this.#managementAttached?`CASE WHEN ${sourceTime} IS NULL OR ${activityTime}>=${sourceTime} THEN ${activityTime} ELSE ${sourceTime} END`:sourceTime;
    const activityAgent=this.#managementAttached?`CASE WHEN activity.conversationId IS NULL THEN NULL
      WHEN ${sourceTime} IS NULL OR ${activityTime}>=${sourceTime} THEN activity.agentId ELSE chats.agentId END`:'NULL';
    const column=(name:string)=>this.#managementAttached?`coalesce(preference.${name},0) AS ${name}`:`0 AS ${name}`;
    const afterClause=after?`AND (favorite < ? OR (favorite = ? AND
      (coalesce(${time}, -9007199254740991) < ? OR (coalesce(${time}, -9007199254740991) = ? AND id > ?))))`:'';
    const boundary=after?.time??Number.MIN_SAFE_INTEGER;
    const rows=this.db.prepare(`WITH ranked AS (SELECT chats.id,chats.agentId,projectId,coalesce(titleAlias,title) AS title,createdAt,${recency} AS recencyAt,${activityAgent} AS activityAgent,
      ${['favorite','hidden','archived','version'].map(column).join(',')} FROM chats ${joins})
      SELECT * FROM ranked WHERE archived=? AND (? OR hidden=0) AND directory_name_matches(title,?) ${afterClause}
      ORDER BY favorite DESC,${time} DESC,id LIMIT ?`)
      .all(...(this.#managementAttached?[this.conversationScope,access.scope??null,access.account??null]:[]),+filters.archived,+(filters.archived||filters.includeHidden),searchTerm.toLowerCase(),
        ...(after?[+after.favorite,+after.favorite,boundary,boundary,after.id]:[]),limit) as Array<{
        id:string;agentId:string;projectId:string|null;title:string;createdAt:number|null;recencyAt:number|null;
        favorite:number;hidden:number;archived:number;version:number;activityAgent:string|null;
      }>;
    return rows.map(row=>({
      source:'editor',id:row.id,conversationUrl:'/agent-conversations/'+encodeURIComponent(row.id),agentId:row.agentId,
      agentLabel:this.agents.get(row.agentId)?.label??row.agentId,workspaceId:row.projectId,name:row.title,
      createdAt:row.createdAt,recencyAt:row.recencyAt,activityAgent:row.activityAgent??undefined,
      management:{favorite:!!row.favorite,hidden:!!row.hidden,archived:!!row.archived,version:row.version},
    }));
  }
  async history(id:string,before?:string,receipt?:string,roundId?:string){
    const chat=this.#chat(id);
    await this.#bound(chat);
    const row=roundId&&this.db.prepare('SELECT rowid AS position FROM turns WHERE chat=? AND id=?').get(id,roundId);
    const boundary=roundId?(row?Number(row.position)+1:0):
      before?readConversationCursor(this.#historyKey,this.#historyScope(chat),before):true;
    return this.snapshot(id,boundary,receipt);
  }
  #storedTurns(id:string){
    return this.db.prepare('SELECT data FROM turns WHERE chat=? ORDER BY rowid').all(id)
      .map(item=>JSON.parse(String(item.data)) as AgentChatTurn);
  }
  #historyScope(chat:Chat){return [this.conversationScope,chat.id,chat.agentId,chat.projectId];}
  snapshot(id:string,before?:number|true,receiptKey?:string):AgentChatSnapshot{
    const row=this.#chat(id);
    const page=before===undefined?undefined:projectConversationRows<AgentChatTurn>(
      this.db.prepare(`SELECT rowid AS position,data FROM turns WHERE chat=? ${before===true?'':'AND rowid<?'}
        ORDER BY rowid DESC LIMIT ${conversationPageSize+1}`).all(...(before===true?[id]:[id,before])) as {position:number;data:string}[],
      this.#historyKey,this.#historyScope(row));
    const turns=page?.turns??this.#storedTurns(id);
    const receipt=page&&receiptKey&&!turns.some(turn=>turn.clientRequestId===receiptKey)
      ? this.db.prepare("SELECT data FROM turns WHERE chat=? AND json_extract(data,'$.clientRequestId')=? LIMIT 1").get(id,receiptKey):undefined;
    const catalog=this.db.prepare('SELECT data FROM chat_catalogs WHERE chat=?').get(id);
    const history=this.db.prepare('SELECT data FROM native_history_text WHERE chatId=?').get(id);
    return {...this.#summary(row),...(history&&{nativeHistory:JSON.parse(String(history.data))}),...readSessionEvents(this.db,id),version:row.version,turns:turns.map(publicTurn),...(catalog?{catalog:JSON.parse(String(catalog.data)) as AgentCatalog}:{}),
      ...(page&&{window:{nextCursor:page.nextCursor,positions:page.positions,...(receipt&&{receipt:publicTurn(JSON.parse(String(receipt.data)) as AgentChatTurn)})}}),
      ...(this.#archived(row)?{archived:true}:{})};
  }
  #archived(chat:Chat):boolean{
    return this.#managementAttached&&!!this.db.prepare(`SELECT preference.archived FROM management.conversation_identities binding
      JOIN management.conversation_preferences preference ON preference.conversationId=binding.conversationId
      WHERE binding.source='editor' AND binding.scope=? AND binding.sourceId=? AND binding.agentId=?`)
      .get(this.conversationScope,chat.id,chat.agentId)?.archived;
  }
  #assertWritable(chat:Chat){
    if(this.#archived(chat))throw Object.assign(new Error('Restore this conversation before resuming it.'),{statusCode:409,code:'CONVERSATION_ARCHIVED'});
  }
  assertArchivable(id:string){
    const last=this.#last(id);
    if(this.#closing||this.#releases.has(id)||last?.status==='running'||last?.status==='unknown'){
      throw Object.assign(new Error('The previous turn has no confirmed terminal outcome.'),{statusCode:409,code:'CONVERSATION_BUSY'});
    }
  }
  async create(input:Creation):Promise<CreatedEditorConversation|undefined>{
    const agent=this.agent(input.agentId??'codex');
    if(agent.view==='native'){
      if(agent.id!=='codex')throw editorError(409,'This agent has no native conversation driver.');
      return;
    }
    if(input.attachmentIds?.length&&(!attachmentUploads(agent)||!input.prepareAttachments))
      throw conversationTurnError(415,'CONVERSATION_ATTACHMENT_UNSUPPORTED','This agent does not support uploaded attachments.');
    if(input.permissionMode!==undefined&&!agent.permissionModes?.includes(input.permissionMode)||input.nativeProjectId||input.useLastTaskSettings)throw editorError(400,'This agent accepts text and its own model settings.');
    const commandIdentity=agent.commandIdentity?.();
    if(agent.commandIdentity&&!commandIdentity)throw editorError(503,'The configured ACP executable or launch files are unavailable or changed.');
    const sig=signature(agent.id,input.projectId,input.prompt,input.model,input.effort,...(input.permissionMode?[input.permissionMode]:[]),...(input.attachmentIds?.length?[input.attachmentIds]:[])),cwd=await this.#cwd(input.projectId);
    const previous=this.db.prepare('SELECT id,createSig FROM chats WHERE createKey=?').get(input.clientRequestId);
    if(previous&&previous.createSig!==sig)throw editorError(409,'Creation request ID was reused with different inputs.');
    if(this.#closing)throw editorError(503,'Web is stopping.');
    this.maintenance?.assertAdmission();
    const id=previous?String(previous.id):randomUUID(),prompt=input.prompt??'';
    if(!previous){
      const created=now();
      this.db.prepare('INSERT INTO chats(id,agentId,projectId,cwd,title,updatedAt,createdAt,model,effort,createKey,createSig,commandIdentity) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(id,agent.id,input.projectId??null,cwd,prompt.trim().slice(0,80),created,Math.trunc(Date.parse(created)/1000),input.model??null,input.effort??null,input.clientRequestId,sig,commandIdentity??null);
      this.changes.emit(editorDirectoryChanged);
    }
    const link={threadId:id,conversationUrl:'/agent-conversations/'+id};
    try{
      if(commandIdentity){
        await this.#bound(this.#chat(id));
        return {...link,status:'created',foreground:true};
      }
      if(prompt.trim()||input.attachmentIds?.length)await this.message(id,{text:prompt,clientRequestId:input.clientRequestId,model:input.model,effort:input.effort,permissionMode:input.permissionMode,attachmentIds:input.attachmentIds},input.prepareProjectMemory,undefined,input.prepareAttachments);
    }catch(error){throw Object.assign(error instanceof Error?error:editorError(503,'Conversation could not start.'),{partial:link});}
    const first=this.snapshot(id).turns[0];
    return {...link,status:first?.status??'created',attachmentDelivery:first?.attachmentDelivery};
  }
  #receipt(id:string,key:string,sig:string){
    const prior=this.db.prepare('SELECT sig FROM commands WHERE chat=? AND key=?').get(id,key);
    if(prior&&prior.sig!==sig)throw editorError(409,'Request ID was reused with different inputs.');
    return Boolean(prior);
  }
  #remember(id:string,key:string,sig:string){this.db.prepare('INSERT INTO commands VALUES(?,?,?)').run(id,key,sig);}
  #checkVersion(chat:Chat,expected?:number){
    if(expected!==undefined&&chat.version!==expected)throw editorError(409,'Conversation changed. Refresh before sending.');
  }
  #last(id:string){
    const row=this.db.prepare('SELECT data FROM turns WHERE chat=? ORDER BY rowid DESC LIMIT 1').get(id);
    return row?JSON.parse(String(row.data)) as AgentChatTurn:undefined;
  }
  #touch(id:string){
    this.db.prepare('UPDATE chats SET version=version+1,updatedAt=? WHERE id=?').run(now(),id);
  }
  #transaction<T>(operation:()=>T):T{
    this.db.exec('BEGIN IMMEDIATE');
    try{const result=operation();this.db.exec('COMMIT');return result;}
    catch(error){this.db.exec('ROLLBACK');throw error;}
  }
  #save(id:string,turn:AgentChatTurn){
    this.#transaction(()=>{
      this.db.prepare('UPDATE turns SET data=? WHERE chat=? AND id=?').run(JSON.stringify(turn),id,turn.id);
      this.#touch(id);
    });
    this.onActivity?.(id,turn);
    this.changes.emit(id);
    this.changes.emit(editorDirectoryChanged);
  }
  #assertCommand(chat:Chat){
    const command=this.agents.get(chat.agentId)?.commandIdentity;
    if((chat.commandIdentity||command)&&(command?.()??null)!==chat.commandIdentity)
      throw Object.assign(new Error('The configured ACP command bound to this conversation changed.'),{statusCode:409,code:'CONVERSATION_BINDING_CHANGED'});
  }
  async #bound(chat:Chat){
    this.#assertCommand(chat);
    const cwd=await this.#cwd(chat.projectId||undefined);
    if(pathKey(cwd)!==pathKey(chat.cwd))throw editorError(409,'Conversation workspace has changed.');
    return cwd;
  }
  async message(id:string,input:Message,prepareProjectMemory?:()=>FirstMemoryPrompt,window?:true,prepareAttachments?:PrepareAgyAttachments){
    const ids=input.attachmentIds??[];
    if(!input.text.trim()&&!ids.length)throw editorError(400,'Enter a message.');
    const sig=signature('message',input.text,input.model,input.effort,...(input.permissionMode?[input.permissionMode]:[]),...(ids.length?[ids]:[]));
    const cwd=await this.#bound(this.#chat(id));
    if(this.#receipt(id,input.clientRequestId,sig))return this.snapshot(id,window,input.clientRequestId);
    let chat=this.#chat(id);
    if(input.permissionMode!==undefined&&!this.agent(chat.agentId).permissionModes?.includes(input.permissionMode))
      throw editorError(400,'Invalid permission mode.');
    if(chat.commandIdentity)throw editorError(409,'Continue this configured ACP conversation through its Web conversation link.');
    const assertReady=()=>{
      const last=this.#last(id);
      this.#verifyAcpOwner(chat);
      this.#assertWritable(chat);
      this.#checkVersion(chat,input.expectedVersion);
      if(this.#closing||last?.status==='running'||last?.status==='unknown')throw editorError(409,'The previous turn has no confirmed terminal outcome.');
    };
    assertReady();
    if(chat.nativeId&&(input.model===undefined||chat.effort&&input.effort===undefined)){
      verifiedProviderSelection(await this.conversationCatalog(id),input,chat);
      if(this.#receipt(id,input.clientRequestId,sig))return this.snapshot(id,window,input.clientRequestId);
      chat=this.#chat(id);
      assertReady();
    }
    const plan=prepareProjectMemory?.();
    if(ids.length&&(!attachmentUploads(this.agent(chat.agentId))||!prepareAttachments))throw editorError(415,'This agent does not support uploaded attachments.');
    const done=this.maintenance?.admit({source:chat.agentId,operationId:id,turnId:input.clientRequestId,kind:'writing'});
    try{
    const attachments=ids.length?await prepareAttachments!('agy:legacy:'+id,input.clientRequestId,ids):undefined;
    const turn:AgentChatTurn={id:randomUUID(),clientRequestId:input.clientRequestId,text:input.text,reply:'',status:'running',
      ...(attachments&&{unsharedAttachments:true,attachmentDelivery:'pending'}),
      ...(plan?.projectMemory&&{projectMemory:plan.projectMemory,projectMemoryState:'reserved'})};
    try{
      if(attachments){
        if(this.#receipt(id,input.clientRequestId,sig))return this.snapshot(id,window,input.clientRequestId);
        chat=this.#chat(id);assertReady();
      }
      this.#transaction(()=>{
        this.#remember(id,input.clientRequestId,sig);
        this.db.prepare('INSERT INTO turns(id,chat,data) VALUES(?,?,?)').run(turn.id,id,JSON.stringify(turn));
        if(!chat.title)this.db.prepare('UPDATE chats SET title=? WHERE id=?').run(input.text.trim().slice(0,80),id);
        this.#touch(id);
      });
    }catch(error){await attachments?.settle('not-sent');throw error;}
    this.changes.emit(id);
    this.changes.emit(editorDirectoryChanged);
    const beforeDispatch=attachments?Promise.withResolvers<void>():undefined;
    const job=this.#run(chat,cwd,turn,input,plan?.prompt??input.text,attachments,beforeDispatch);
    this.#jobs.add(job);
    void job.finally(()=>this.#jobs.delete(job)).catch(()=>{});
    await beforeDispatch?.promise;
    return this.snapshot(id,window,input.clientRequestId);
    }finally{done?.();}
  }
  #active=new Map<string,AgentChatTurn>();
  #dispatched=new Set<string>();
  #cancelled=new Set<string>();
  onActivity?: (id:string,turn:AgentChatTurn)=>void;
  activityDetails(id:string){
    const chat=this.#chat(id);
    this.#assertCommand(chat);
    return {...this.#summary(chat),cwd:chat.cwd,titleIsAlias:chat.titleAlias!==null};
  }
  activityTurn(id:string){return this.#active.get(id)??this.#last(id);}
  activityHistory(before:number,limit:number){
    return this.db.prepare(`SELECT chats.id, chats.updatedAt, turns.data FROM chats
      JOIN turns ON turns.rowid=(SELECT max(rowid) FROM turns WHERE chat=chats.id)
      WHERE chats.updatedAt>=? ORDER BY chats.updatedAt DESC LIMIT ?`).all(new Date(before).toISOString(),limit)
      .map(row=>({id:String(row.id),at:Date.parse(String(row.updatedAt)),turn:JSON.parse(String(row.data)) as AgentChatTurn}));
  }
  busy(){return this.#active.size>0;}
  maintenanceActivity():MaintenanceActivity[]{
    const values:MaintenanceActivity[]=[];
    for(const [id,turn] of this.#active){
      const chat=this.#chat(id);
      const kind=turn.pending?.some(request=>request.kind==='input')?'input':turn.permission||turn.pending?.length?'approval':
        turn.status==='unknown'?'unknown':this.#dispatched.has(turn.id)?'running':'writing';
      values.push({source:chat.agentId,operationId:id,turnId:turn.id,nativeSessionId:chat.nativeId??undefined,kind});
    }
    const uncertain=this.db.prepare(`SELECT chats.id,chats.agentId,chats.nativeId,turns.id AS turnId FROM chats
      JOIN turns ON turns.rowid=(SELECT max(rowid) FROM turns WHERE chat=chats.id)
      WHERE chats.writerOpen=1 AND json_extract(turns.data,'$.status')='unknown'`).iterate();
    for(const row of uncertain){
      if(!this.#active.has(String(row.id)))values.push({source:String(row.agentId),operationId:String(row.id),turnId:String(row.turnId),
        nativeSessionId:typeof row.nativeId==='string'?row.nativeId:undefined,kind:'unknown'});
    }
    return values;
  }
  workspaceActivity(){return this.maintenanceActivity().map(activity=>this.#chat(activity.operationId).cwd);}
  attentionRequests(){
    return [...this.#active].flatMap(([sourceId,turn])=>{
      if(turn.status!=='running')return [];
      const {agentId,projectId,cwd}=this.#chat(sourceId);
      const context={sourceId,agentId,projectId:projectId??undefined,cwd,roundId:turn.id};
      return [...(turn.permission?[{...context,requestId:turn.permission.id,kind:'approval' as const}]:[]),
        ...(turn.pending??[]).map(r=>({...context,requestId:r.id,kind:r.kind}))];
    });
  }
  hasFirstProjectMemory(id:string){
    return !!this.db.prepare("SELECT 1 FROM turns WHERE chat=? AND json_array_length(data,'$.projectMemory.included')>0 LIMIT 1").get(id);
  }
  async #run(chat:Chat,cwd:string,turn:AgentChatTurn,settings:Settings,prompt:string,attachments?:PreparedAgyAttachments,beforeDispatch?:PromiseWithResolvers<void>){
    const id=chat.id;
    let entry=this.#sessions.get(id),dispatched=false,received=false,rejected=false,timer:NodeJS.Timeout|undefined,preflightError:unknown;
    const publish=()=>{clearTimeout(timer);timer=undefined;this.#save(id,turn);};
    const refresh=()=>{timer??=setTimeout(publish,100);};
    const markReceived=()=>{
      if(!received&&entry?.session.takeReplay)turn.acpPrompt=acpFingerprint('user',prompt);
      received=true;if(turn.projectMemory)turn.projectMemoryState='received';
    };
    const notify=(notice:RoundNotification)=>this.changes.emit(editorNotification,id,notice);
    this.#active.set(id,turn);
    this.onActivity?.(id,turn);
    try{
      await this.#releases.get(id)?.done;
      await this.#conversationCatalogs.get(id);
      if(entry)clearTimeout(entry.idle);
      else{
        if(this.#chat(id).writerOpen)throw editorError(409,'The prior agent process has not confirmed shutdown.');
        entry={session:await this.#open(chat,cwd)};
        if(chat.nativeId&&entry.session.nativeSessionId!==chat.nativeId){await entry.session.close();throw editorError(409,'Native session binding changed.');}
        entry.session.onSessionEvent=event=>{
          if(this.#sessions.get(id)!==entry||this.#closing)return;
          if(event.kind==='title'){this.recordAcpTitle(id,entry!.session.nativeSessionId,event.text);return;}
          this.#transaction(()=>{recordSessionEvent(this.db,id,entry!.session.nativeSessionId,event);this.#touch(id);});
          this.changes.emit(id);
        };
        this.#sessions.set(id,entry);
        this.db.prepare('UPDATE chats SET nativeId=?,writerOpen=1 WHERE id=?').run(entry.session.nativeSessionId,id);
        const title=entry.session.catalog.sessionDetails?.title;
        if(title)this.recordAcpTitle(id,entry.session.nativeSessionId,title);
      }
      const expected=verifiedProviderSelection(entry.session.catalog,settings,chat.nativeId?chat:undefined);
      const {model,effort}=await entry.session.select(expected.model,expected.effort,settings.permissionMode);
      if(!model||(expected.model&&model!==expected.model)||(expected.effort&&effort!==expected.effort))throw editorError(409,'The agent did not confirm the requested model settings.');
      turn.model=model;turn.effort=effort;
      if(settings.permissionMode)turn.permissionMode=settings.permissionMode;
      this.#transaction(()=>{
        this.db.prepare('UPDATE chats SET model=?,effort=? WHERE id=?').run(model,effort??null,id);
        this.db.prepare('INSERT INTO chat_catalogs VALUES(?,?) ON CONFLICT(chat) DO UPDATE SET data=excluded.data').run(id,JSON.stringify(entry!.session.catalog));
      });
      await this.#bound(chat);
      this.#verifyAcpOwner(this.#chat(id));
      const replay=entry.session.takeReplay?.();
      if(replay){
        const known=(this.db.prepare('SELECT data FROM turns WHERE chat=? AND id<>? ORDER BY rowid DESC LIMIT ?').all(id,turn.id,acpReplayEvidenceLimit))
          .map(row=>JSON.parse(String(row.data)) as AgentChatTurn)
          .filter(earlier=>earlier.status==='completed'||earlier.acpPrompt&&earlier.status!=='unknown'&&earlier.status!=='running')
          .flatMap(earlier=>[
            ...(earlier.acpPrompt?[earlier.acpPrompt]:earlier.projectMemory?[]:[acpFingerprint('user',earlier.text)]),
            ...(earlier.reply?[acpFingerprint('assistant',earlier.reply)]:[]),
          ]);
        turn.acpReplayGap=observeAcpReplay(replay,known);
      }
      if(this.#cancelled.has(turn.id)||this.#closing){turn.status='cancelled';return;}
      if(attachments&&!attachments.current())throw editorError(401,'Authentication required');
      if(attachments)entry.session.checkPrompt?.(prompt,attachments.blocks);
      this.db.prepare('UPDATE turns SET dispatched=1 WHERE id=?').run(turn.id);
      this.#dispatched.add(turn.id);
      if(turn.projectMemory)turn.projectMemoryState='possibly-sent';
      publish();dispatched=true;beforeDispatch?.resolve();
      const result=await entry.session.prompt(prompt,{
        text:delta=>{markReceived();turn.reply+=delta;refresh();},
        tool:(summary,steps)=>{markReceived();if(steps)turn.toolSteps=steps;else (turn.tools??=[]).push(summary);refresh();},
        pending:requests=>{
          markReceived();
          const previous=new Set(turn.pending?.map(r=>r.id));
          turn.pending=requests;publish();
          for(const r of requests)if(!previous.has(r.id))notify({roundId:turn.id,requestId:r.id,kind:r.kind,eventKey:'round:'+turn.id+':request:'+r.id});
        },
        permission:request=>{
          markReceived();
          const first=turn.permission?.id!==request.id;
          turn.permission=request;publish();
          if(first)notify({roundId:turn.id,requestId:request.id,kind:'approval',eventKey:'round:'+turn.id+':request:'+request.id});
        },
        permissionCleared:()=>{
          if(turn.permission){delete turn.permission;publish();}
        },
        permissionHistory:history=>{
          const operations=new Map(turn.permissionHistory?.map(activity=>[activity.request.id,activity.clientRequestId]));
          turn.permissionHistory=history.map(activity=>({...activity,clientRequestId:operations.get(activity.request.id)}));
          publish();
        },
      },attachments?.blocks);
      if(result.status!=='unknown'&&result.received!==false)markReceived();
      else if(!received&&result.received===false){rejected=true;if(turn.projectMemory)turn.projectMemoryState='not-sent';}
      turn.status=result.status;turn.error=result.error;
    }catch(error){
      if(!dispatched)preflightError=error;
      turn.status=dispatched?'unknown':this.#cancelled.has(turn.id)?'cancelled':'failed';
      turn.error=error instanceof Error?error.message:'The agent disconnected.';
    }finally{
      await attachments?.settle(received?'received':dispatched&&!rejected?'possibly-sent':'not-sent').catch(()=>{});
      if(!dispatched)beforeDispatch?.reject(preflightError??editorError(409,'The attachment turn stopped before sending.'));
      if(attachments){
        if(received){turn.attachmentDelivery='received';turn.attachments=attachments.files;}
        else if(!dispatched||rejected){turn.attachmentDelivery='not-sent';delete turn.unsharedAttachments;}
      }
      if(turn.projectMemoryState==='reserved')turn.projectMemoryState='not-sent';
      delete turn.pending;delete turn.permission;this.#active.delete(id);this.#cancelled.delete(turn.id);this.#dispatched.delete(turn.id);publish();
      if(received&&(turn.status==='completed'||turn.status==='failed'))notify({roundId:turn.id,kind:turn.status==='completed'?'complete':'failed',eventKey:'round:'+turn.id});
      if(entry){
        if(this.#closing||turn.status==='unknown'||turn.status==='failed')await this.#release(id,entry);
        else{entry.idle=setTimeout(()=>void this.#release(id,entry!),120_000);entry.idle.unref();}
      }
    }
  }
  async #release(id:string,entry:OpenEditor){
    if(this.#sessions.get(id)!==entry)return this.#releases.get(id)?.done;
    this.#sessions.delete(id);clearTimeout(entry.idle);
    const closing=entry.session.close(true).catch(()=>{throw editorError(409,'The prior agent process has not confirmed shutdown.');});
    this.#releases.set(id,{session:entry.session,done:closing});
    try{
      await closing;
      this.#recordRelease(id);
    }catch{/* Keep the failed close as a fence for this conversation. */}
  }
  #recordRelease(id:string){
    this.db.prepare('UPDATE chats SET writerOpen=0 WHERE id=?').run(id);
    this.#releases.delete(id);
  }
  async action(id:string,kind:'cancel'|'permissions',input:Action,window?:true){
    const sig=signature(kind,input.turnId,input.requestId,input.optionId,...(input.answer===undefined?[]:[input.answer])),chat=this.#chat(id);
    if(this.#receipt(id,input.clientRequestId,sig))return this.snapshot(id,window);
    if(kind==='permissions'){
      await this.#bound(chat);
      if(this.#receipt(id,input.clientRequestId,sig))return this.snapshot(id,window);
    }
    this.#verifyAcpOwner(chat);
    this.#assertWritable(chat);
    const turn=this.#active.get(id),entry=this.#sessions.get(id);
    if(!turn||turn.id!==input.turnId||turn.status!=='running')throw editorError(409,'This turn is no longer active.');
    this.maintenance?.assertAdmission();
    if(kind==='permissions'&&input.answer!==undefined){
      if(input.optionId||!entry?.session.respond||!turn.pending?.some(r=>r.id===input.requestId))throw editorError(409,'This question is no longer pending.');
      try{entry.session.respond(input.requestId!,input.answer);}catch{throw editorError(400,'The agent could not accept this form response.');}
    }else if(kind==='permissions'){
      if(!entry||!turn.permission||turn.permission.id!==input.requestId||!turn.permission.options.some(option=>option.id===input.optionId))throw editorError(409,'This permission choice is no longer pending.');
      try{entry.session.answer(input.requestId!,input.optionId!);}catch{throw editorError(409,'The agent could not accept this permission choice.');}
      if(turn.permission?.id===input.requestId)delete turn.permission;
      const activity=turn.permissionHistory?.find(item=>item.request.id===input.requestId);
      if(activity)activity.clientRequestId=input.clientRequestId;
    }else{
      this.#cancelled.add(turn.id);entry?.session.cancel();
    }
    this.#remember(id,input.clientRequestId,sig);this.#save(id,turn);
    return this.snapshot(id,window);
  }
  async close(){
    this.#closing=true;
    this.#unregisterMaintenance?.();
    await Promise.allSettled([...this.#conversationCatalogs.values(),this.#modelProbe?.read]);
    for(const {session} of this.#sessions.values())session.cancel();
    await Promise.allSettled([...this.#sessions].map(([id,e])=>this.#release(id,e)));
    await Promise.allSettled([...this.#jobs,...[...this.#releases.values()].map(release=>release.done)]);
    this.changes.removeAllListeners();this.db.close();
  }
}
