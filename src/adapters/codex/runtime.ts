import {validateMcpValue} from '../../shared/elicitation.ts';
import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { EventEmitter } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import {setTimeout as wait} from 'node:timers/promises';
import { basename, isAbsolute, join, resolve, relative, sep } from 'node:path';
import {createReadStream} from 'node:fs';
import {realpath,stat} from 'node:fs/promises';
import {createZstdDecompress} from 'node:zlib';
import { harnessReadOnlyPolicy, permissionChoices, threadPermissionOptions, type PermissionMode, type PermissionPolicy } from './permissions.ts';
import { AppServer } from './app-server.ts';
import {retainWriterLease,type WriterLease} from './writer-lease.ts';
import {generateNativeProjectSummary,generateNativeTitle,nativeTitleCleanupPending,settleNativeTitleCleanup} from './nativeTitle.ts';
import {baseUserLayer,readSettings,writeSettings,type SettingsWriteInput} from './settings.ts';
import {readInstalledPlugins,type InstalledPluginsSnapshot} from './installed-plugins.ts';
import {runExtensionCli,type ExtensionMutation,type ExtensionSection} from './extensions.ts';
import {ExtensionService} from './extension-service.ts';
import { itemWithTimes } from '../../codex/itemTimes.ts';
import {diagnosticCode,diagnosticId,type DiagnosticEvent} from '../../shared/diagnostics.ts';
import {harnessDenial} from '../../shared/approval.ts';
import {projectFile,sha256} from '../../shared/knowledge.ts';
import type {GatewayAccess} from '../../harness.ts';
import type {ModelCatalog,ModelList} from './model-catalog.ts';
import {modelReadBlockers,runtimeAdmissionErrors} from '../../codex/runtime-errors.ts';
import type {LastTaskSettings} from '../../codex/last-task-settings.ts';
import type {NativeCreationStore} from '../../shared/native-creation-receipts.ts';
import type {FirstMemoryPrompt,NativeFirstMemory} from '../../shared/project-memory.ts';
import {originalFirstMemoryItem} from './first-memory-projection.ts';
import {fixedConversationPolicy,writeCeilingDenial} from './conversation-write-ceiling.ts';
import {conversationWriteCeilingUnsupported,fixedConversationWriteCeilings,type FixedConversationWriteCeiling} from '../../shared/conversation-write-ceiling.ts';

export type NativeInput = import('../../shared/native-upload.ts').NativeUploadInput;
type LegacyNativeHeader={thread:Record<string,unknown>;archived:boolean;creator:'current'|'different'|'unknown'|'unavailable'};
export type TurnOptions = { model?: string; effort?: string; permissionMode?: PermissionMode; nativeInput?: NativeInput[] };
type NativeConversationCeiling={cwd:string;mode:FixedConversationWriteCeiling;projectId?:string};
type ConversationConfiguration = {model:string;reasoningEffort?:string|null;permissions:PermissionPolicy};
function reportedThreadSettings({cwd,model,reasoningEffort,approvalPolicy,approvalsReviewer,sandbox}:Record<string,any>){
  return {cwd,model,reasoningEffort,approvalPolicy,approvalsReviewer,sandbox};
}
type CreatePreferences={
  read?:()=>LastTaskSettings['lastUsed'];
  record:(pair:NonNullable<LastTaskSettings['lastUsed']>)=>LastTaskSettings|undefined;
  assertProjectCurrent?:()=>void;
  creation?:{receipts:NativeCreationStore;recover?:boolean};
  firstMemory?:{
    projectId?:string;
    prepare?:()=>FirstMemoryPrompt;
    prior:(scope:string,clientRequestId:string)=>NativeFirstMemory|undefined;
    reserve:(scope:string,row:NativeFirstMemory)=>void;
    confirm:(scope:string,row:NativeFirstMemory,turnId:string,status:string)=>void;
  };
};
type RequestScope='creation'|'creation-recovery';
type HarnessThreadOptions={gateway?:GatewayAccess;readOnly?:boolean;developerInstructions?:string;skills?:readonly {name:string;digest:string}[]};
export type NativeProjectContext={home:string;epoch:string;accountRevision:number};
const directoryKey=(path:string)=>process.platform==='win32'?resolve(path.replaceAll('/','\\').replace(/^\\\\\?\\UNC\\/i,'\\\\').replace(/^\\\\\?\\/,'')).toLowerCase():resolve(path);
const conversationScopes=new WeakMap<object,string>();
const creationUnknown=(threadId?:string)=>Object.assign(
  runtimeError(504,'RUNTIME_RESULT_UNKNOWN','The original task could not be verified. Check Recent Sessions before starting another task.'),
  threadId?{partial:{threadId,recoveredCreation:true}}:{},
);
const legacyCreationFound=(threadId:string)=>Object.assign(
  runtimeError(409,'RUNTIME_LEGACY_CREATION_FOUND','The original native task was found. Open it to check its result and settings.'),
  {partial:{threadId,recoveredCreation:true}},
);
export const nativeConversationScope=(value:object)=>conversationScopes.get(value);
const notificationCurrent=new WeakMap<object,()=>boolean>();
export const nativeNotificationCurrent=(event:object)=>notificationCurrent.get(event)?.()??true;
const imageCurrent=new WeakMap<Buffer,()=>boolean>();
export const nativeImageCurrent=(image:Buffer)=>imageCurrent.get(image)?.()??true;
function scopedConversation<T extends object>(value:T,scope:string|undefined):T{
  if(scope)conversationScopes.set(value,scope);
  return value;
}
export type NativeProject={id:string;name:string;roots:Array<{path:string}>};
export type RestartSession={threadId:string;turnId?:string;name?:string;projectName?:string;parentThreadId?:string;category:'session'|'subagent'|'temporary';kind:'running'|'approval'|'input'|'writing'|'ending'|'unknown';ownership?:'web'|'external'};
export type RestartIssue={stage:string;threadId?:string;message:string;code?:string|number};
export type RestartInspection={checkedAt:string;complete:boolean;sessions:RestartSession[];blockers:string[];issues:RestartIssue[];canRestart:boolean;canForce:boolean;version:string};
export type RestartSelection={mode?:'normal'|'force';version?:string};
export type RestartScope={epoch:string;sessions:Array<{threadId:string;turnId?:string}>;instance?:string;version?:string};
export type ReclaimResult={outcome:'alreadyStopped'|'stopped'|'blocked'|'unverified';inspection?:RestartInspection};
type Id = string | number;
type Options = {
  executable: string;
  cwd: string;
  idleMs?: number;
  args?: string[];
  diagnostic?:(event:DiagnosticEvent)=>void;
  writerLease?:(home:string,threadId:string)=>Promise<WriterLease>;
};
type Patch = { state?: any; thread?: any; turn?: any; item?: { turnId: string; item: any; completed?: boolean }; delta?: { turnId: string; itemId: string; field: 'text' | 'aggregatedOutput' | 'summary' | 'content'; index?: number; offset: number; text: string } };
type Change = { id: string; threadId: string; kind: string; revision: number; patch: Patch };
type Waiter = { promise: Promise<'started' | 'completed' | 'failed'>; resolve: (value: 'started' | 'completed' | 'failed') => void };
type PendingRequest = { requestId: string; nativeId: Id; method: string; params: Record<string, any>; epoch: string; accountRevision:number; threadId: string; turnId: string; answered: boolean };
export type NativeConversationAttention={threadId:string;turnId:string;requestId:string;kind:'approval'|'input';cwd:string;scope:string;account:string;current:()=>boolean};
type ThreadState = {
  lastEvictedSequence?: number;
  titleGeneration?: {controller:AbortController;promise:Promise<void>};
  nameWrite?: Promise<any>;
  nameRevision?: number;
  nativeName?: string | null;
  subagent?: boolean;
  activityCwd?:string;
  activityName?:string|null;
  activityParent?:string;
  activityBranch?:string;
  openPromise?: Promise<any>;
  externalWriter?: boolean;
  activeTurnId: string | null;
  activeWriteCeiling?:FixedConversationWriteCeiling;
  cwd?: string;
  diagnosticProjectKey?:string;
  model?: string;
  reasoningEffort?: string | null;
  conversationSettings?:ReturnType<typeof reportedThreadSettings>;
  conversationSettingsUpdated?:()=>void;
  conversationModelRoutes?:Map<string,string>;
  retry?: { turnId: string; message: string };
  releaseRequested?: boolean;
  releasePromise?: Promise<any>;
  releaseError?: string;
  handoffReady?: boolean;
  writerReleaseProven?:boolean;
  nativeReleaseStatus?: string;
  writerLease?:WriterLease;
  writerLeaseServer?:AppServer;
  nativeUnloaded?:boolean;
  unloadReceipt?:ReturnType<typeof Promise.withResolvers<void>>;
  handoffCheck?:Promise<boolean>;
  completedTurns: Set<string>;
  completedItems: Set<string>;
  completion?: { promise: Promise<void>; resolve: () => void };
  emptyThreadEpoch?: string;
  initialHistory?: {epoch:string;turnId:string;deadline?:number};
  historyRead?: {epoch:string;deadline:number;controller:AbortController;users:Set<symbol>;promise:Promise<any>};
  // History/status reconciliation cannot validate effective cwd and permission grants.
  contextUnknown?: boolean;
  pendingCwdIdentity?: {cwd:string;projectId:string};
  unconfirmedStart?:{clientId:string;turnId?:string;conflict?:boolean};
  error?: string;
  liveTurns: Map<string, any>;
  loaded: boolean;
  maintenanceOnly?:boolean;
  identityRevision?:number;
  nativeStatus?: any;
  pending: Map<string, PendingRequest>;
  permissions?: any;
  selectedPermissionMode?: PermissionMode;
  harnessManaged?: boolean;
  harnessGateway?: boolean;
  harnessTools?: readonly string[];
  harnessReadOnly?: boolean;
  harnessAccountRevision?:number;
  recoverOnIdle?: boolean;
  released: boolean;
  reserved: boolean;
  revision: number;
  activityRevision: number;
  syncConflict?: boolean;
  terminalCheck?: {epoch:string;activityRevision:number;controller:AbortController;promise:Promise<any>};
  snapshotSequence: number;
  acceptedSnapshotSequence?: number;
  syncHeader?: any;
  syncTurns?: Map<string, string>;
  syncEpoch?: string;
  waiter?: Waiter;
};
type Idempotent = { signature: string; promise: Promise<any> };
type NativeShutdown = {server:AppServer;epoch:string;force:boolean;exited:boolean;cleanup?:Promise<void>;error?:unknown};

const HISTORY_SIZE = 20;
// ponytail: bound first-paint native reads; a single oversized turn still needs native item pagination.
const INITIAL_HISTORY_SIZE = 3;
type HistoryWindow = { before?: string; headersOnly?: boolean };

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
function browserMedia(value: any, images: Map<string, string>): any {
  const image = (data: string) => {
    if (data.length && data.length <= Math.ceil(MAX_IMAGE_BYTES / 3) * 4 && /^[a-z0-9+/]*={0,2}$/i.test(data)) images.set(createHash('sha256').update(data).digest('hex'), data);
    return '[图片单独加载]';
  };
  if (typeof value === 'string') {
    if (!/^data:image\//i.test(value)) return value;
    const comma = value.indexOf(',');
    return /^data:image\/[a-z0-9.+-]+;base64$/i.test(value.slice(0, comma)) ? image(value.slice(comma + 1)) : '[图片格式不支持]';
  }
  if (Array.isArray(value)) return value.map(child => browserMedia(child, images));
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key,
    key === 'result' && value.type === 'imageGeneration' && typeof child === 'string' && !/^(?:https?:)?\/\/|^data:/i.test(child)
      ? image(child) : key === 'data' && typeof child === 'string' && (value.type === 'image' || /^image\//i.test(value.mimeType ?? ''))
      ? image(child) : ['text', 'command', 'aggregatedOutput'].includes(key) ? child : browserMedia(child, images),
  ]));
}

function browserItem(item: any, completed = false): any {
  const images = new Map<string, string>();
  item = browserMedia(item, images);
  if (images.size) item.imagePreviews = [...images.keys()].map(id => ({ id }));
  if (item?.type !== 'commandExecution' || (!completed && !['completed', 'failed', 'declined', 'interrupted'].includes(item.status)) || typeof item.aggregatedOutput !== 'string') return item;
  const outputBytes = Buffer.byteLength(item.aggregatedOutput);
  return outputBytes > 8192 ? { ...item, aggregatedOutput: item.aggregatedOutput.slice(0, 2048), outputDeferred: true, outputChars: item.aggregatedOutput.length, outputBytes } : item;
}

function browserTurn(turn: any): any {
  return { ...turn, items: (turn.items ?? []).map((item: any) => browserItem(item, ['completed', 'failed', 'interrupted'].includes(turn.status))) };
}

function historyWindow(turns: any[], before?: string): { turns: any[]; nextCursor: string | null } {
  const end = before === undefined ? turns.length : turns.findIndex(turn => turn.id === before);
  if (end < 0) throw runtimeError(409, 'RUNTIME_HISTORY_CURSOR_INVALID', 'History cursor is no longer available; refresh the session and retry');
  const start = Math.max(0, end - (before === undefined ? INITIAL_HISTORY_SIZE : HISTORY_SIZE));
  return { turns: turns.slice(start, end), nextCursor: start > 0 ? turns[start].id : null };
}

const EVENT_BYTES = 64 * 1024;
const SYNC_CACHE_BYTES = 8 * 1024 * 1024;
const REQUEST_LIMIT = 1024;
const UNRECONCILED_ACTIVITY = 'Native thread activity could not be reconciled';
const SOURCE_KINDS = ['cli', 'vscode', 'appServer', 'exec'];
const COMMAND_DECISIONS = new Set(['accept', 'acceptForSession', 'decline', 'cancel']);
const hasOwn = (value: object, key: string) => Object.hasOwn(value, key);
const isObject = (value: unknown): value is Record<string, any> => value !== null && typeof value === 'object' && !Array.isArray(value);
const harnessServer = 'codex_web_harness';
const isolatedFeatures = ['apps', 'hooks', 'plugins'] as const;
const unverifiedHarness = (reason: string) => runtimeError(409, 'RUNTIME_HARNESS_CAPABILITY_UNVERIFIED', reason);
type NativeInventoryPage<T> = { data: T[]; nextCursor: string | null };
type NativeFeatureEntry = { name: string; enabled: boolean };
type NativeMcpEntry = { name: string; runtimeStatus?: string; tools: Record<string,unknown>; toolsError?: string | null };
// A human fork has forkedFromId; only native subagent lineage/source hides a thread.
const isSubagentThread = (thread: any): boolean => Boolean(thread?.parentThreadId || (isObject(thread?.source) && (hasOwn(thread.source,'subAgent') || hasOwn(thread.source,'subagent'))));
const userThreadSource = (thread:any):boolean => SOURCE_KINDS.includes(thread?.source)&&!isSubagentThread(thread)&&thread.ephemeral!==true;
const progressModel='gpt-6-luna',progressEffort='low';
const nativeKey = (id: Id) => `${typeof id}:${id}`;

function runtimeError(statusCode: number, code: string, message: string): Error & { statusCode: number; code: string } {
  return Object.assign(new Error(message), { statusCode, code });
}
const unverifiedWriteCeiling=()=>runtimeError(409,conversationWriteCeilingUnsupported,'Codex could not verify the conversation file write ceiling.');
const workspaceReconciliation='Native working directory and permissions require reconciliation';

function exactKeys(value: Record<string, any>, keys: string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}



export class Runtime extends EventEmitter {
  private options: Options;
  private idleMs: number;
  private server?: AppServer;
  private readonly attentionProofs=new WeakMap<PendingRequest,NativeConversationAttention>();
  private starting?: Promise<AppServer>;
  private stopping?: Promise<void>;
  private shutdownState?:NativeShutdown;
  private reloadStop?:AppServer;
  private releaseQueued = false;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private idleDeadline?:number;
  private idleRetryAt=0;
  private viewerCount?:number;
  private viewerHandoffUntil=0;
  private activityRevision=0;
  private reclaiming?:Promise<ReclaimResult>;
  private idleWaitingForReads=false;
  private lastReclaim?:{reason:string;outcome:ReclaimResult['outcome'];checkedAt:string};
  private backgroundContext=new AsyncLocalStorage<{server?:AppServer;epoch:string}>();
  private conversationContext=new AsyncLocalStorage<()=>boolean>();
  private conversationHost?:{server:AppServer;scope:string};
  private hasInitializedConversationPeer=false;
  private archivedConversationIds=new Set<string>();
  private activeConversationIds=new Set<string>();
  private closed = false;
  private updating=false;
  private maintenanceFence?:()=>void;

  setMaintenanceFence(fence:()=>void){this.maintenanceFence=fence;}

  cancelMaintenance(){this.updating=false;this.scheduleIdle();}

  hasMaintenanceWrites(){return this.writes>0||this.startingRequests.size>0;}
  private reloading?:Promise<any>;
  private epoch = randomUUID();
  private harnessAccountRevision=0;
  private sequence = 0;
  private requestSequence = 0;
  private events: Array<{ change: Change; bytes: number; sequence: number }> = [];
  private eventBytes = 0;
  private syncCache = new Map<string, { state: ThreadState; bytes: number }>();
  private syncCacheBytes = 0;
  private states = new Map<string, ThreadState>();
  private requests = new Map<string, Idempotent>();
  private startingRequests = new Map<string,Idempotent>();
  private nativeRequests = new Map<string, PendingRequest>();
  private inFlight = 0;
  private reads = 0;
  private writes = 0;
  private settingsRevision=0;
  private settingsWrites=0;
  private failures = 0;
  private diagnosticsSeen = 0;
  private initializeInfo?: any;
  private readonly modelInstance=this.epoch;
  private modelRevision=0;
  private modelVersion=0;
  private modelCatalog?: { epoch:string; readAt:number; data:any[] };
  private modelFailure?: ModelCatalog['error'];
  private modelLoading?: { epoch:string; revision:number; refresh:boolean; promise:Promise<ModelList>; followup?:Promise<ModelList> };
  private modelConfigSequence=0;
  private modelConfigs=new Map<string,{sequence:number;fingerprint:string}>();
  private forkHeaders=new Map<string,{thread:any;expiresAt:number}>();
  private listReads=new Map<string,{epoch:string;promise:Promise<any>}>();
  private headerReads=new Map<string,{epoch:string;promise:Promise<any>}>();
  private notificationKeys = new Set<string>();
  private temporaryThreads = new Set<string>();

  constructor(options: Options) {
    super();
    this.options = { ...options };
    this.idleMs = options.idleMs ?? 10 * 60_000;
    if (!options.executable || !options.cwd || !Number.isSafeInteger(this.idleMs) || this.idleMs < 1) throw runtimeError(400, 'RUNTIME_INVALID_INPUT', 'Invalid runtime options');
    this.on('accountChanged',(event?:{method?:string})=>{this.extensionCatalog.invalidate(event?.method);if(event?.method==='account/updated')this.invalidateModels();});
  }

  isRunning():boolean{return !!this.server&&!this.starting&&!this.stopping&&!this.shutdownState&&!this.closed&&!this.updating&&!this.reloadStop;}

  touch():void{if(this.isRunning()&&!this.backgroundContext.getStore())this.noteActivity();}

  async duringConversationRequest<T>(work:()=>Promise<T>):Promise<T>{
    // An HTTP client can be reading or switching a conversation without an SSE viewer.
    this.reads++;
    this.touch();
    try{return await work();}
    finally{this.reads--;this.scheduleIdle();}
  }

  background<T>(work:()=>Promise<T>):Promise<T>{
    return this.backgroundContext.run(this.backgroundContext.getStore()??{server:this.server,epoch:this.epoch},work);
  }

  setViewerCount(count:number):void{
    if(!Number.isSafeInteger(count)||count<0)throw runtimeError(400,'RUNTIME_INVALID_INPUT','Invalid viewer count');
    if(this.viewerCount===count)return;
    // A route change closes the old event stream before the new one subscribes.
    this.viewerHandoffUntil=count===0&&this.viewerCount?performance.now()+2000:0;
    this.viewerCount=count;this.activityRevision++;this.idleRetryAt=0;this.scheduleIdle();
  }

  private assertBackground(server=this.server):void{
    const context=this.backgroundContext.getStore();
    if(context&&(!context.server||context.server!==server||server!==this.server||context.epoch!==this.epoch||this.stopping||this.shutdownState||this.closed||this.updating||this.reloadStop))throw runtimeError(503,'RUNTIME_BACKGROUND_DEFERRED','Native background read deferred while runtime is sleeping or changed');
  }

  private noteActivity():void{
    try{this.assertBackground();}catch{return;}
    this.activityRevision++;this.idleDeadline=undefined;this.idleRetryAt=0;
    this.scheduleIdle();
  }

  reclaim(reason:'manual'|'automatic'='automatic'):Promise<ReclaimResult>{
    if(this.reclaiming)return this.reclaiming;
    if(!this.server)return Promise.resolve({outcome:this.starting?'blocked':'alreadyStopped'});
    const server=this.server,epoch=this.epoch,revision=this.activityRevision;
    const operation=async():Promise<ReclaimResult>=>{
      const inspection=await this.inspectRestart();
      if(!inspection.complete)return {outcome:'unverified',inspection};
      if(!inspection.canRestart)return {outcome:'blocked',inspection};
      if(server!==this.server||epoch!==this.epoch||revision!==this.activityRevision)return {outcome:'blocked',inspection};
      try{this.assertIdle();}catch{this.idleWaitingForReads=!!(this.inFlight||this.reads);return {outcome:'blocked',inspection};}
      // No await between the final admission fence and closeIdleServer setting stopping.
      try{return {outcome:await this.closeIdleServer(false,false,{server,epoch,revision})?'stopped':'blocked',inspection};}
      catch(error){return {outcome:'unverified',inspection:{...inspection,complete:false,canRestart:false,canForce:false,issues:[...inspection.issues,{stage:'shutdown',message:String((error as any)?.message??error)}]}};}
    };
    this.reclaiming=operation().then(result=>{
      this.lastReclaim={reason,outcome:result.outcome,checkedAt:new Date().toISOString()};return result;
    }).finally(()=>{
      this.reclaiming=undefined;
      if(this.server&&!this.idleWaitingForReads&&revision===this.activityRevision)this.idleRetryAt=performance.now()+30_000;
      this.scheduleIdle();
    });
    return this.reclaiming;
  }

  async list(cursor?: string, archived = false, sortKey:'updated_at'|'created_at'='updated_at', searchTerm?:string, projectId?:null): Promise<{ data: any[]; nextCursor: string | null }> {
    if(!['updated_at','created_at'].includes(sortKey))throw runtimeError(400,'RUNTIME_INVALID_INPUT','Invalid session sort');
    const key=JSON.stringify([cursor??null,archived,sortKey,searchTerm||null,projectId===null]);
    let pending=this.listReads.get(key);
    if(pending?.epoch!==this.epoch){
      const promise=this.call<any>('thread/list', { cursor: cursor ?? null, sourceKinds: SOURCE_KINDS, useStateDbOnly: true, sortKey:sortKey==='updated_at'?'recency_at':sortKey, sortDirection:'desc', ...(archived?{archived:true}:{}), ...(searchTerm?{searchTerm}:{}), ...(projectId===null?{projectId:null,limit:100}:{}) }).finally(()=>{if(this.listReads.get(key)?.promise===promise)this.listReads.delete(key);});
      pending={epoch:this.epoch,promise};this.listReads.set(key,pending);
    }
    const result = await pending.promise;
    const scope=result&&nativeConversationScope(result);
    const data=Array.isArray(result?.data) ? result.data.filter((thread:any)=>!thread.ephemeral&&!this.temporaryThreads.has(thread.id)&&!isSubagentThread(thread)).map((thread: any) => ({ ...thread, ...(this.states.has(thread.id) ? { release: this.releaseState(this.states.get(thread.id)!) } : {}) })) : [];
    if(scope&&scope===this.conversationHost?.scope){
      for(const {id} of data)this.rememberConversationArchive(id,archived);
    }
    return scopedConversation({data,nextCursor:typeof result?.nextCursor==='string'?result.nextCursor:null},scope);
  }

  async withConversationScope<T>(expectedScope:string|undefined,operation:(scope:string,current:()=>boolean)=>Promise<T>):Promise<T>{
    const server=await this.getServer();
    const host=this.conversationHost;
    const current=()=>this.server===server&&!this.stopping&&!this.closed&&this.shutdownState?.server!==server;
    if(!host||host.server!==server||!current())throw runtimeError(503,'RUNTIME_CONVERSATION_SCOPE_UNAVAILABLE','Native conversation data scope could not be verified.');
    if(expectedScope!==undefined&&host.scope!==expectedScope)throw runtimeError(409,'CONVERSATION_SCOPE_CHANGED','This conversation belongs to a different native data scope.');
    return this.conversationContext.run(current,()=>operation(host.scope,current));
  }

  async readAcrossNativeExit<T>(read:()=>Promise<T>,waitForExit?:(wait:()=>Promise<void>)=>Promise<void>):Promise<T>{
    const previous=this.server;
    try{return await read();}
    catch(error){
      const code=(error as {code?:string})?.code;
      if(!previous||this.closed||this.updating||this.reloadStop||
        code!=='RUNTIME_UNAVAILABLE'&&code!=='RUNTIME_EXIT_UNCONFIRMED')throw error;
      if(this.server===previous){
        const shutdown=this.shutdownState;
        if(!shutdown||shutdown.server!==previous||shutdown.force)throw error;
        try{await (waitForExit?waitForExit(()=>this.shutdownServer(previous)):this.shutdownServer(previous));}
        catch{throw error;}
      }
      // Restart only the read. The caller resolves the original home and account again.
      return read();
    }
  }

  async readConversationAlias(threadId:string,expectedScope?:string){
    return this.withConversationScope(expectedScope,async(scope,current)=>{
      const result=await this.call<any>('thread/read',{threadId,includeTurns:false});
      const thread=result.thread;
      if(!current())throw runtimeError(503,'RUNTIME_SYNC_RESTARTED','Native process changed while verifying the conversation.');
      if(isSubagentThread(thread)||thread.ephemeral||this.temporaryThreads.has(threadId))throw runtimeError(404,'RUNTIME_NOT_FOUND','Conversation not found.');
      return scope;
    });
  }

  async legacyMetadataHeaders(ids:string[],scope:string,expectedAccount:string,timeoutMs:number):Promise<LegacyNativeHeader[]>{
    const deadline=Date.now()+timeoutMs;
    const [login,...pages]=await Promise.all([
      this.call<any>('account/read',{refreshToken:false},false,false,timeoutMs),
      ...[false,true].map(archived=>this.call<{data:Record<string,unknown>[];nextCursor?:string|null}>('thread/list',{
        archived,currentAccountOnly:true,includedThreadIds:ids,sourceKinds:SOURCE_KINDS,limit:ids.length,useStateDbOnly:true,
      },false,false,timeoutMs)),
    ] as const);
    if(this.stableConversationAccount(login)!==expectedAccount)return [];
    const matches=new Map<string,{thread:Record<string,unknown>;archived:boolean}[]>();
    let complete=true;
    for(const [index,page] of pages.entries()){
      if(nativeConversationScope(page)!==scope||!Array.isArray(page.data))return [];
      if(page.nextCursor)complete=false;
      for(const thread of page.data){
        if(typeof thread?.id!=='string'||!ids.includes(thread.id)||thread.ephemeral!==false||typeof thread.source!=='string'||
          !SOURCE_KINDS.includes(thread.source)||this.temporaryThreads.has(thread.id)||isSubagentThread(thread))continue;
        const entries=matches.get(thread.id)??[];
        entries.push({thread,archived:index===1});
        matches.set(thread.id,entries);
      }
    }
    if(!complete){
      // Older app servers can ignore includedThreadIds. Verify a missed durable thread directly.
      const missing=ids.filter(id=>!matches.has(id));
      for(let offset=0;offset<missing.length&&Date.now()<deadline;offset+=4){
        const found=await Promise.all(missing.slice(offset,offset+4).map(async id=>{
          const header=await this.favoriteListHeader(id,Math.max(1,deadline-Date.now())).catch(()=>null);
          return header&&nativeConversationScope(header)===scope?header:null;
        }));
        for(const header of found)if(header)matches.set(header.thread.id,[header]);
      }
    }
    return Promise.all([...matches.values()].flatMap(entries=>entries.length===1?entries:[]).map(async entry=>({
      ...entry,creator:await this.legacyRolloutCreator(entry.thread,scope,entry.archived,login.userId,login.workspaceRouting.chatgptAccountId),
    })));
  }

  private async legacyRolloutCreator(thread:Record<string,unknown>,scope:string,archived:boolean,userId:string,accountId:string):Promise<LegacyNativeHeader['creator']>{
    // Older rollouts without creator IDs can appear in every account's filtered list.
    if(thread.path===undefined||thread.path===null)return 'unknown';
    if(typeof thread.path!=='string'||!isAbsolute(thread.path)||!/\.jsonl(?:\.zst)?$/.test(thread.path))return 'unavailable';
    const inside=(root:string,path:string)=>{const child=relative(root,path);return !!child&&!isAbsolute(child)&&child!=='..'&&!child.startsWith('..'+sep);};
    try{
      const [root,path]=await Promise.all([realpath(join(scope,archived?'archived_sessions':'sessions')),realpath(thread.path)]);
      if(!inside(scope,directoryKey(root))||!inside(root,path)||!(await stat(path)).isFile())return 'unavailable';
      const limit=64*1024,source=createReadStream(path,{end:limit-1});
      const stream=path.endsWith('.zst')?source.pipe(createZstdDecompress()):source;
      if(source!==stream)source.on('error',error=>stream.destroy(error));
      try{
        let line=Buffer.alloc(0);
        for await(const chunk of stream){
          const bytes:Buffer=chunk;
          const end=bytes.indexOf(10);
          line=Buffer.concat([line,end===-1?bytes:bytes.subarray(0,end)]);
          if(line.length>limit)return 'unavailable';
          if(end===-1)continue;
          const record=JSON.parse(line.toString('utf8')),meta=record?.payload;
          if(record?.type!=='session_meta'||meta?.id!==thread.id)return 'unavailable';
          if(meta.creator_user_id&&meta.creator_user_id!==userId||meta.creator_account_id&&meta.creator_account_id!==accountId)return 'different';
          return meta.account_scoped===true&&meta.creator_user_id===userId&&meta.creator_account_id===accountId?'current':'unknown';
        }
        return 'unavailable';
      }finally{stream.destroy();source.destroy();}
    }catch{return 'unavailable';}
  }

  currentConversationScope():string|undefined{
    const host=this.conversationHost;
    return host&&host.server===this.server&&!this.closed&&!this.stopping&&this.shutdownState?.server!==host.server?host.scope:undefined;
  }

  conversationArchiveObservation(thread:{id:string;path?:string|null}):boolean|undefined{
    if(typeof thread.path==='string'&&isAbsolute(thread.path)){
      for(const home of [this.conversationHost?.scope,this.initializeInfo?.codexHome]){
        if(typeof home!=='string'||!isAbsolute(home))continue;
        for(const archived of [true,false]){
          const path=relative(directoryKey(resolve(home,archived?'archived_sessions':'sessions')),directoryKey(thread.path));
          if(path&&!isAbsolute(path)&&path!=='..'&&!path.startsWith('..'+sep))return archived;
        }
      }
    }
    if(this.archivedConversationIds.has(thread.id))return true;
    if(this.activeConversationIds.has(thread.id))return false;
  }

  conversationArchived(thread:{id:string;path?:string|null}):boolean{return this.conversationArchiveObservation(thread)===true;}

  async assertConversationWritable(threadId:string,header?:{id:string;path?:string|null}){
    if(this.conversationArchived(header??await this.threadHeaderRead(threadId))){
      throw runtimeError(409,'CONVERSATION_ARCHIVED','Restore this conversation before resuming it.');
    }
  }

  async assertWorkspaceWriter(threadId:string){
    const thread=await this.threadHeaderRead(threadId);
    await this.assertConversationWritable(threadId,thread);
    const state=this.states.get(threadId),status=thread.status?.type;
    const locallyActive=state?.loaded&&!state.released&&(state.reserved||state.activeTurnId||state.pending.size);
    if(!['idle','notLoaded','active'].includes(status)||status==='active'&&!locallyActive||
      state?.externalWriter||state?.contextUnknown||state?.unconfirmedStart||state?.syncConflict||state?.releasePromise){
      throw runtimeError(409,'RUNTIME_THREAD_CONFLICT','The native workspace writer could not be verified.');
    }
    if(this.conversationArchiveObservation(thread)!==false){
      throw runtimeError(409,'CONVERSATION_ARCHIVE_UNVERIFIED','Confirm that the native conversation is active before using Git operations.');
    }
    return state?.model??(typeof thread.model==='string'?thread.model:undefined);
  }

  workspaceActivity():Array<string|undefined>{
    const paths:Array<string|undefined>=[];
    if(this.startingRequests.size)paths.push(undefined);
    for(const state of this.states.values()){
      if(state.activeTurnId||state.reserved||state.pending.size||state.externalWriter||state.unconfirmedStart||
        state.recoverOnIdle||state.releasePromise||['active','systemError'].includes(state.nativeStatus?.type)){
        paths.push(state.cwd);
      }
    }
    return paths;
  }

  private rememberConversationArchive(threadId:string,archived:boolean){
    const changed=archived?!this.archivedConversationIds.has(threadId):this.archivedConversationIds.has(threadId);
    const [observed,opposite]=archived?[this.archivedConversationIds,this.activeConversationIds]:[this.activeConversationIds,this.archivedConversationIds];
    opposite.delete(threadId);
    observed.delete(threadId);observed.add(threadId);
    if(observed.size>REQUEST_LIMIT)observed.delete(observed.values().next().value!);
    if(changed)this.emit('nativeThreadVisibilityChanged',threadId);
  }

  private assertConversationContext(){
    if(this.conversationContext.getStore()?.()===false)throw runtimeError(503,'RUNTIME_SYNC_RESTARTED','Native process changed while handling the conversation.');
  }

  async projectContext():Promise<NativeProjectContext>{
    const home=await this.configurationHome();
    if(!home)throw runtimeError(503,'RUNTIME_UNAVAILABLE','Native project home is unavailable');
    return {home,epoch:this.epoch,accountRevision:this.harnessAccountRevision};
  }
  assertProjectContext(context:NativeProjectContext){
    const home=this.initializeInfo?.codexHome;
    if(this.closed||!this.server||this.stopping||this.epoch!==context.epoch||this.harnessAccountRevision!==context.accountRevision||typeof home!=='string'||directoryKey(home)!==directoryKey(context.home))throw runtimeError(503,'RUNTIME_SYNC_RESTARTED','Native project process or account changed during synchronization');
  }
  async listProjects(context?:NativeProjectContext):Promise<NativeProject[]>{
    const bound=context??await this.projectContext();this.assertProjectContext(bound);
    const data:NativeProject[]=[],ids=new Set<string>(),cursors=new Set<string>(),deadline=Date.now()+30_000;
    let cursor:string|null=null;
    for(let page=0;page<100;page++){
      if(Date.now()>=deadline)throw runtimeError(503,'RUNTIME_UNAVAILABLE','Native project pagination exceeded its deadline');
      this.assertProjectContext(bound);
      const result:{data:unknown[];nextCursor?:string|null}=await this.call('project/list',{cursor,limit:100},false,false,Math.max(1,deadline-Date.now()),bound);
      this.assertProjectContext(bound);
      if(!Array.isArray(result?.data))throw runtimeError(503,'RUNTIME_UNAVAILABLE','Native project catalog is unavailable');
      for(const project of result.data){this.requireProject(project);if(ids.has(project.id))throw runtimeError(503,'RUNTIME_UNAVAILABLE','Duplicate native project identity');ids.add(project.id);data.push(project);}
      cursor=result.nextCursor??null;
      if(cursor===null)return data;
      if(typeof cursor!=='string'||!cursor||cursor.length>4096||cursors.has(cursor))throw runtimeError(503,'RUNTIME_UNAVAILABLE','Invalid native project pagination');
      cursors.add(cursor);
    }
    throw runtimeError(503,'RUNTIME_UNAVAILABLE','Native project pagination exceeded its page limit');
  }
  private requireProject(project:any):asserts project is NativeProject{
    if(!isObject(project)||typeof project.id!=='string'||!project.id||typeof project.name!=='string'||!Array.isArray(project.roots)||!project.roots.every((root:any)=>isObject(root)&&typeof root.path==='string'&&isAbsolute(root.path)))throw runtimeError(503,'RUNTIME_UNAVAILABLE','Invalid native project response');
  }
  async createProject(input:{idempotencyKey:string;name:string;roots:Array<{path:string}>},context?:NativeProjectContext):Promise<NativeProject>{
    const bound=context??await this.projectContext();this.assertProjectContext(bound);
    const result=await this.mutation<any>('project/create',input,bound);this.assertProjectContext(bound);this.requireProject(result?.project);return result.project;
  }
  async setThreadProject(threadId:string,projectId:string,expected:{cwd:string;context:NativeProjectContext;assertCurrent?:()=>void}){
    this.requireString(projectId,'projectId');this.assertProjectContext(expected.context);
    if(!this.states.has(threadId))this.state(threadId).maintenanceOnly=true;
    return this.updateThreadIdentity(threadId,async before=>{
      this.assertProjectContext(expected.context);
      expected.assertCurrent?.();
      if(typeof before.cwd!=='string'||directoryKey(before.cwd)!==directoryKey(expected.cwd)||(before.projectId!==null&&before.projectId!==projectId))throw runtimeError(409,'RUNTIME_THREAD_CONFLICT','Thread project or working directory changed before synchronization');
      const state=this.state(threadId),activity=state.activityRevision,identity=state.identityRevision;
      const guard=()=>{expected.assertCurrent?.();if(state.releasePromise||state.activeTurnId||state.pending.size||state.contextUnknown||state.error||state.externalWriter||['active','systemError'].includes(state.nativeStatus?.type)||state.activityRevision!==activity||state.identityRevision!==identity)throw runtimeError(409,'RUNTIME_THREAD_CONFLICT','Thread identity or activity changed before synchronization');};
      if(before.projectId!==projectId)await this.mutation('thread/metadata/update',{threadId,projectId},expected.context,guard);
      this.assertProjectContext(expected.context);
      const thread=await this.threadHeaderRead(threadId);
      this.assertProjectContext(expected.context);
      if(thread.projectId!==projectId||thread.cwd!==before.cwd)throw runtimeError(503,'RUNTIME_UNAVAILABLE','Native project assignment could not be verified');
      this.invalidateForkHeader(threadId);this.change(threadId,'thread',{thread:this.threadHeader(thread)});
      return {threadId,nativeProjectId:thread.projectId,cwd:thread.cwd};
    });
  }
  async setThreadCwd(threadId:string,cwd:string,projectId:string,edge?:{fromCwd:string;beforeDispatch:()=>void}){
    this.requireString(threadId,'threadId');
    this.state(threadId).maintenanceOnly=false;
    this.requireString(cwd,'cwd');
    return this.updateThreadIdentity(threadId,async before=>{
      if(before.projectId!==projectId||edge&&(typeof before.cwd!=='string'||directoryKey(before.cwd)!==directoryKey(edge.fromCwd))){
        throw runtimeError(409,'RUNTIME_THREAD_CONFLICT','Native project or working directory changed; refresh before switching directories');
      }
      const state=this.state(threadId);
      const activity=state.activityRevision,identity=state.identityRevision;
      const previous={contextUnknown:state.contextUnknown,loaded:state.loaded,permissions:state.permissions,conversationSettings:state.conversationSettings,
        selectedPermissionMode:state.selectedPermissionMode,error:state.error,recoverOnIdle:state.recoverOnIdle};
      try{
        await this.mutation('thread/settings/update',{threadId,cwd},undefined,undefined,()=>{
          if(state.activityRevision!==activity||state.identityRevision!==identity||state.externalWriter||state.activeTurnId||state.pending.size){
            throw runtimeError(409,'RUNTIME_THREAD_CONFLICT','Thread identity or activity changed before switching directories');
          }
          edge?.beforeDispatch();
          // Invalidate the old policy at the wire boundary, even if verification is lost.
          state.contextUnknown=true;state.loaded=false;state.permissions=undefined;state.conversationSettings=undefined;
          state.selectedPermissionMode=undefined;state.error=workspaceReconciliation;state.recoverOnIdle=false;
        });
      }catch(error){
        if(isObject(error)&&error.code==='RUNTIME_CWD_REJECTED'&&state.activityRevision===activity&&state.identityRevision===identity)Object.assign(state,previous);
        throw error;
      }
      const thread=await this.threadHeaderRead(threadId);
      this.applyThreadCwdReadback(threadId,thread,{cwd,projectId});
      return {cwd,nativeProjectId:projectId};
    });
  }

  confirmThreadCwd(threadId:string,thread:any,expected:{cwd:string;projectId:string}){
    const scope=this.conversationHost?.scope;
    if(!scope||nativeConversationScope(thread)!==scope)throw runtimeError(503,'RUNTIME_UNAVAILABLE','Native working directory scope could not be verified');
    this.applyThreadCwdReadback(threadId,thread,expected);
  }

  private applyThreadCwdReadback(threadId:string,thread:any,expected:{cwd:string;projectId:string}){
    if(thread.id!==threadId||typeof thread.cwd!=='string'
      ||directoryKey(thread.cwd)!==directoryKey(expected.cwd)||thread.projectId!==expected.projectId||!['idle','notLoaded'].includes(thread.status?.type)){
      throw runtimeError(503,'RUNTIME_UNAVAILABLE','Native working directory change could not be verified');
    }
    const state=this.state(threadId);
    if(state.activeTurnId||state.pending.size||state.syncConflict||state.externalWriter||state.unconfirmedStart
      ||state.error&&state.error!==workspaceReconciliation)throw runtimeError(409,'RUNTIME_THREAD_CONFLICT','Thread activity prevents working directory verification');
    if(state.loaded&&!state.contextUnknown&&state.cwd&&directoryKey(state.cwd)===directoryKey(expected.cwd))return;
    state.cwd=expected.cwd;state.pendingCwdIdentity=expected;state.error=undefined;state.contextUnknown=true;
    state.loaded=false;state.permissions=undefined;state.conversationSettings=undefined;state.selectedPermissionMode=undefined;
    this.invalidateForkHeader(threadId);this.change(threadId,'thread',{thread:this.threadHeader(thread)});
  }

  awaitingWorkspaceResume(threadId:string,cwd:string,projectId?:string){
    const state=this.states.get(threadId),pending=state?.pendingCwdIdentity;
    return !!(pending&&directoryKey(pending.cwd)===directoryKey(cwd)&&pending.projectId===projectId
      &&state.contextUnknown&&!state.error&&!state.externalWriter&&!state.syncConflict&&!state.unconfirmedStart);
  }
  private async updateThreadIdentity<T>(threadId:string,operation:(before:any)=>Promise<T>):Promise<T>{
    this.requireString(threadId,'threadId');const state=this.state(threadId);
    if(state.releasePromise||state.reserved||state.activeTurnId||state.pending.size||state.contextUnknown||state.error||state.externalWriter||['active','systemError'].includes(state.nativeStatus?.type))throw runtimeError(409,'RUNTIME_THREAD_BUSY','Thread already has active or unresolved work');
    this.noteActivity();state.reserved=true;
    try{
      const revision=state.activityRevision,identity=state.identityRevision;
      this.headerReads.delete(threadId);const before=await this.threadHeaderRead(threadId);
      if(!['idle','notLoaded'].includes(before.status?.type)||state.releasePromise||state.activeTurnId||state.pending.size||state.contextUnknown||state.error||state.externalWriter||['active','systemError'].includes(state.nativeStatus?.type)||state.activityRevision!==revision||state.identityRevision!==identity)throw runtimeError(409,'RUNTIME_THREAD_CONFLICT','Thread is active or changed in another client');
      try{return await operation(before);}
      catch(error){this.invalidateForkHeader(threadId);this.change(threadId,'resync');throw error;}
    }finally{state.reserved=false;this.scheduleIdle();}
  }

  open(threadId:string,writeCeiling?:NativeConversationCeiling):Promise<any>{
    this.requireString(threadId,'threadId');const state=this.state(threadId);
    state.maintenanceOnly=false;
    if(state.subagent)return Promise.reject(runtimeError(404,'RUNTIME_SUBAGENT_THREAD','子 Agent 会话不单独展示，请返回主会话。'));
    if(state.openPromise)return state.openPromise;
    if(state.reserved||state.activeTurnId||state.pending.size||(state.loaded&&!state.contextUnknown&&!state.released&&!state.error&&!state.externalWriter&&state.nativeStatus?.type==='idle'))return Promise.resolve({phase:this.phase(state),epoch:this.epoch});
    if(state.unconfirmedStart)return this.snapshot(threadId,{window:true}).then(()=>state.unconfirmedStart?{phase:this.phase(state),epoch:this.epoch}:this.open(threadId,writeCeiling));
    this.noteActivity();state.reserved=true;
    const operation=async()=>{
      try {
        const owned=state.loaded&&!state.contextUnknown&&!state.released&&!state.externalWriter;
        const activityRevision=state.activityRevision;
        const read=owned?{thread:await this.readThread(threadId,{headersOnly:true})}:await this.call<any>('thread/read',{threadId,includeTurns:false});
        if(!isObject(read?.thread))throw runtimeError(503,'RUNTIME_UNAVAILABLE','Native thread status is unavailable');
        this.requireUserThread(read.thread);
        if(state.pendingCwdIdentity&&(typeof read.thread.cwd!=='string'||directoryKey(read.thread.cwd)!==directoryKey(state.pendingCwdIdentity.cwd)||read.thread.projectId!==state.pendingCwdIdentity.projectId))throw runtimeError(503,'RUNTIME_UNAVAILABLE','Native working directory identity changed before resume');
        if(writeCeiling&&(typeof read.thread.cwd!=='string'||directoryKey(read.thread.cwd)!==directoryKey(writeCeiling.cwd)))throw unverifiedWriteCeiling();
        state.cwd=read.thread.cwd;state.model=read.thread.model;
        if(owned){
          this.reconcile(threadId,read.thread,activityRevision);
          if(state.activeTurnId||state.pending.size)return {phase:this.phase(state),epoch:this.epoch};
          if(!this.canUnload(state,read.thread))throw runtimeError(409,'RUNTIME_THREAD_BUSY',UNRECONCILED_ACTIVITY);
          if(read.thread.status?.type!=='notLoaded'){
            state.error=undefined;state.recoverOnIdle=false;
            return {phase:'IDLE',epoch:this.epoch};
          }
        }
        if(read.thread.status?.type==='active')throw runtimeError(409,'RUNTIME_THREAD_CONFLICT','Thread is active in another client');
        const fixed=writeCeiling&&await this.conversationWritePolicy(writeCeiling);
        const policy=fixed?.policy??await this.resolvePermissions(state.selectedPermissionMode,state.cwd!);
        await this.discardWriterLease(state);
        const resumed=await this.mutation<any>('thread/resume',{threadId,excludeTurns:true,...(policy?threadPermissionOptions(policy):{})},undefined,undefined,fixed?.current);
        if(!isObject(resumed?.thread))throw runtimeError(503,'RUNTIME_UNAVAILABLE','Native thread resume was not confirmed');
        if((writeCeiling||state.contextUnknown)&&(typeof resumed.thread.cwd!=='string'||typeof resumed.cwd!=='string'||directoryKey(resumed.thread.cwd)!==directoryKey(state.cwd!)||directoryKey(resumed.cwd)!==directoryKey(state.cwd!)||resumed.thread.projectId!==read.thread.projectId))throw writeCeiling?unverifiedWriteCeiling():runtimeError(503,'RUNTIME_UNAVAILABLE','Native working directory reconciliation was not confirmed');
        if(resumed.thread.status?.type==='active')throw runtimeError(409,'RUNTIME_THREAD_CONFLICT','Thread is active in another client');
        state.loaded=true;state.released=false;state.handoffReady=false;state.writerReleaseProven=false;state.externalWriter=false;
        state.nativeStatus=resumed.thread.status;state.model=resumed.model;state.reasoningEffort=resumed.reasoningEffort;
        state.permissions=this.verifyConversationPermissions(resumed,policy,state.cwd!,!!writeCeiling);
        state.conversationSettings=reportedThreadSettings(resumed);
        state.contextUnknown=false;state.pendingCwdIdentity=undefined;state.error=undefined;state.recoverOnIdle=false;
      } catch(error){
        const mapped=this.mapError(error);state.externalWriter=mapped.code==='RUNTIME_THREAD_CONFLICT';
        state.error=state.externalWriter||mapped.code===conversationWriteCeilingUnsupported?undefined:mapped.message;state.recoverOnIdle=false;
        if(!state.externalWriter)throw mapped;
      } finally {
        state.reserved=false;state.openPromise=undefined;this.change(threadId,'status');
        if(state.releaseRequested&&state.loaded)void this.requestRelease(threadId).catch(()=>{});
        this.scheduleIdle();
      }
      return {phase:this.phase(state),epoch:this.epoch};
    };
    state.openPromise=Promise.resolve().then(operation);return state.openPromise;
  }

  async threadCwd(threadId: string): Promise<string | null> {
    const thread=await this.threadHeaderRead(threadId);
    return typeof thread.cwd === 'string' ? thread.cwd : null;
  }

  async threadHeaderRead(threadId:string,timeoutMs?:number):Promise<any>{
    this.requireString(threadId, 'threadId');
    let result:any;
    if(timeoutMs!==undefined)result=await this.call<any>('thread/read', { threadId, includeTurns: false },false,false,timeoutMs);
    else{
      let pending=this.headerReads.get(threadId);
      if(pending?.epoch!==this.epoch){
        const promise=this.call<any>('thread/read', { threadId, includeTurns: false }).finally(()=>{if(this.headerReads.get(threadId)?.promise===promise)this.headerReads.delete(threadId);});
        pending={epoch:this.epoch,promise};this.headerReads.set(threadId,pending);
      }
      result=await pending.promise;
    }
    if (!isObject(result?.thread)||result.thread.id!==threadId) throw runtimeError(503, 'RUNTIME_UNAVAILABLE', 'Native thread information is unavailable');
    this.requireUserThread(result.thread);
    const {turns,...thread}=result.thread;return scopedConversation(thread,nativeConversationScope(result));
  }

  invalidateForkHeader(threadId:string){this.forkHeaders.delete(threadId);}
  async forkListHeader(threadId:string,timeoutMs?:number):Promise<{thread:any;archived:boolean}|null>{
    return this.localListHeader(threadId,timeoutMs,true);
  }

  async favoriteListHeader(threadId:string,timeoutMs:number):Promise<{thread:any;archived:boolean}|null>{
    try{return await this.localListHeader(threadId,timeoutMs,false);}
    catch(error){
      if(['RUNTIME_NOT_FOUND','RUNTIME_THREAD_NOT_LOADED','RUNTIME_SUBAGENT_THREAD'].includes(String((error as any)?.code)))return null;
      throw error;
    }
  }

  private async localListHeader(threadId:string,timeoutMs:number|undefined,forkOnly:boolean):Promise<{thread:any;archived:boolean}|null>{
    const cached=this.forkHeaders.get(threadId);
    const thread=forkOnly&&cached&&cached.expiresAt>Date.now()?cached.thread:await this.threadHeaderRead(threadId,timeoutMs),home=this.initializeInfo?.codexHome;
    this.requireUserThread(thread);
    if(thread.ephemeral||this.temporaryThreads.has(threadId)||!SOURCE_KINDS.includes(thread.source)||typeof home!=='string'||!isAbsolute(home)||typeof thread.path!=='string'||!isAbsolute(thread.path))return null;
    if(forkOnly&&(typeof thread.forkedFromId!=='string'||!thread.forkedFromId||thread.preview!==''))return null;
    if(forkOnly&&thread!==cached?.thread){this.forkHeaders.set(threadId,{thread,expiresAt:Date.now()+30_000});while(this.forkHeaders.size>32)this.forkHeaders.delete(this.forkHeaders.keys().next().value!);}
    const inside=(root:string,path:string)=>{const child=relative(root,path);return !!child&&!isAbsolute(child)&&child!=='..'&&!child.startsWith('..'+sep);};
    for(const archived of [false,true]){
      const root=resolve(home,archived?'archived_sessions':'sessions');
      if(!inside(root,resolve(thread.path)))continue;
      try{const [canonicalRoot,path]=await Promise.all([realpath(root),realpath(thread.path)]);if(inside(canonicalRoot,path)&&(await stat(path)).isFile())return scopedConversation({thread:{...thread,...(this.states.has(threadId)?{release:this.releaseState(this.states.get(threadId)!)}:{})},archived},nativeConversationScope(thread));}catch{}
    }
    return null;
  }

  async snapshot(threadId: string, options?: { window: boolean; signal?: AbortSignal; restartHistory?:boolean }): Promise<any> {
    this.requireString(threadId, 'threadId');
    const state = this.state(threadId);
    state.maintenanceOnly=false;
    if(options?.restartHistory){state.terminalCheck?.controller.abort();state.terminalCheck=undefined;}
    const revision = state.revision;
    let activityRevision = state.activityRevision;
    const snapshotSequence = ++state.snapshotSequence;
    // Keep content that arrives while native history pages are in flight, including
    // terminal turns that reconcile removes from liveTurns. Offsets handle overlap.
    const changes: Change[] = [];
    const changed = (event: Change) => { if (event.threadId === threadId) changes.push(event); };
    this.on('snapshotChange', changed);
    let thread: any;
    try {
      thread = await this.readThread(threadId, options?.window ? {} : undefined, options?.signal,options?.restartHistory);
      const readEpoch=this.epoch;
      // Paginated history can predate a terminal notification even when both look finished.
      const terminalChanged=thread.turns.some((turn:any)=>{
        const live=state.liveTurns.get(turn.id);
        return live&&live.status!==turn.status&&['completed','interrupted','failed'].includes(live.status)&&['completed','interrupted','failed'].includes(turn.status);
      });
      if(this.terminalConflict(thread,state,activityRevision)||terminalChanged){
        const checked=await this.verifyTerminalHistory(threadId,options?.signal);
        if(readEpoch!==this.epoch)throw runtimeError(503,'RUNTIME_SYNC_RESTARTED','会话运行时已切换，请重新读取历史。');
        if(checked){
          const scope=nativeConversationScope(thread);
          if(scope!==nativeConversationScope(checked.thread))throw runtimeError(503,'RUNTIME_SYNC_RESTARTED','会话历史来源已变更，请重新读取。');
          const previousTurns=new Map<string,any>(thread.turns.map((turn:any)=>[turn.id,turn]));
          thread=scopedConversation({...thread,...checked.thread,turns:checked.thread.turns.map((turn:any)=>{
            const previous=previousTurns.get(turn.id);
            return previous&&turn.itemsView!=='full'&&!turn.items?.length?{...previous,...turn,items:previous.items,itemsView:previous.itemsView}:turn;
          })},scope);
          activityRevision=checked.activityRevision;
        }
      }else if(state.activityRevision===activityRevision&&state.syncConflict){
        state.syncConflict=false;
      }
    } finally { this.off('snapshotChange', changed); }
    if((state.acceptedSnapshotSequence??0)>snapshotSequence&&thread.turns.some((turn:any)=>['completed','interrupted','failed'].includes(turn.status)&&state.syncTurns?.has(turn.id)&&state.syncTurns.get(turn.id)!==this.turnSignature(turn)))throw runtimeError(503,'RUNTIME_SYNC_RESTARTED','会话状态已更新，请重新读取历史。');
    const mergedThread = this.mergeThread(thread, state);
    for (const event of changes) this.mergeSnapshotPatch(mergedThread, event.patch);
    // A read started before a newer operation/notification must not unlock that work.
    if (state.snapshotSequence === snapshotSequence && !state.reserved && (state.revision === revision || (state.activeTurnId && thread.turns.some((turn: any) => turn.id === state.activeTurnId && ['completed', 'interrupted', 'failed'].includes(turn.status))))) {
      const previousPhase = this.phase(state), previousError = state.error;
      this.reconcile(threadId, thread, activityRevision);
      const recovered = thread.turns.find((turn:any)=>turn.id===state.activeTurnId&&turn.status==='inProgress');
      if(recovered){
        const index=mergedThread.turns.findIndex((turn:any)=>turn.id===recovered.id&&turn.status!=='inProgress');
        if(index>=0)mergedThread.turns[index]=structuredClone(recovered);
      }
      if (!state.syncConflict&&state.activityRevision===activityRevision&&thread.status?.type === 'notLoaded') state.loaded = false;
      if (!state.contextUnknown && ['idle', 'notLoaded'].includes(thread.status?.type)
        && !state.activeTurnId && !state.pending.size && !thread.turns.some((turn: any) => turn.status === 'inProgress')
        && (!state.unconfirmedStart||thread.turns.some((turn:any)=>(!state.unconfirmedStart!.conflict&&turn.id===state.unconfirmedStart!.turnId)||turn.items?.some((item:any)=>item.type==='userMessage'&&item.clientId===state.unconfirmedStart!.clientId)))) {
        if(state.recoverOnIdle){state.error=undefined;state.recoverOnIdle=false;}
        state.unconfirmedStart=undefined;
      }
      if (this.phase(state) !== previousPhase || state.error !== previousError) this.change(threadId, 'status');
      this.scheduleIdle();
    }
    for (const turn of mergedThread.turns) if (turn.status === 'inProgress' && !state.liveTurns.has(turn.id) && !state.completedTurns.has(turn.id)) state.liveTurns.set(turn.id, structuredClone(turn));
    if (state.snapshotSequence === snapshotSequence&&!state.syncConflict) {this.rememberSync(state, mergedThread);state.acceptedSnapshotSequence=snapshotSequence;}
    if(state.initialHistory?.epoch===this.epoch&&thread.turns.some((turn:any)=>turn.id===state.initialHistory!.turnId))state.initialHistory=undefined;
    return scopedConversation(this.browserSnapshot(mergedThread,state,!!options?.window),nativeConversationScope(thread));
  }

  private browserSnapshot(mergedThread:any,state:ThreadState,windowed:boolean):any {
    const window = windowed ? historyWindow(mergedThread.turns) : null;
    const omitted = mergedThread.turns.length - (window?.turns.length ?? mergedThread.turns.length);
    const unfinished = omitted > 0 && mergedThread.turns.find((turn:any,index:number)=>index<omitted&&turn.status==='inProgress');
    return {
      thread: window ? { ...mergedThread, turns: window.turns.map(browserTurn) } : mergedThread,
      ...(unfinished ? { unfinishedEarlierTurnId: unfinished.id } : {}),
      ...(window ? { history: { nextCursor: window.nextCursor } } : {}),
      model: state.model ?? mergedThread.model ?? null,
      reasoningEffort: state.reasoningEffort !== undefined ? state.reasoningEffort : mergedThread.reasoningEffort ?? null,
      phase: this.phase(state),
      activeTurnId: state.activeTurnId,
      syncConflict: !!state.syncConflict,
      pending: this.browserRequests(state).map(request=>structuredClone(request)),
      epoch: this.epoch,
      revision: state.revision,
      syncCursor: `${this.epoch}:${this.sequence}`,
      ...(state.error ? { error: state.error } : {}),
      ...(state.permissions ? { permissions: structuredClone(state.permissions) } : {}),
      retry: state.retry ? { ...state.retry } : null,
      release: this.releaseState(state),
      titlePending: !!state.titleGeneration, unmaterialized: state.emptyThreadEpoch === this.epoch,
      historyPending: state.initialHistory?.epoch === this.epoch,
    };
  }

  async history(threadId: string, before: string, signal?: AbortSignal): Promise<{ turns: any[]; nextCursor: string | null }> {
    this.requireString(threadId, 'threadId');
    this.requireString(before, 'before');
    const native=await this.readThread(threadId,{before},signal);
    const thread=this.mergeThread(native,this.state(threadId),true);
    const page = historyWindow(thread.turns, before);
    return scopedConversation({turns:page.turns.map(browserTurn),nextCursor:page.nextCursor},nativeConversationScope(native));
  }

  async output(threadId: string, turnId: string, itemId: string): Promise<{ output: string }> {
    const item = await this.command(threadId, turnId, itemId);
    return { output: typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : '' };
  }

  async command(threadId: string, turnId: string, itemId: string): Promise<any> {
    const item = await this.readItem(threadId, turnId, itemId);
    if (item?.type !== 'commandExecution') throw runtimeError(404, 'RUNTIME_NOT_FOUND', 'Command item was not found');
    return item;
  }

  async image(threadId: string, turnId: string, itemId: string, imageId: string): Promise<Buffer> {
    if (!/^[a-f0-9]{64}$/.test(imageId)) throw runtimeError(400, 'RUNTIME_INVALID_INPUT', 'Invalid image ID');
    await this.getServer();
    const epoch=this.epoch,accountRevision=this.harnessAccountRevision;
    const current=()=>epoch===this.epoch&&accountRevision===this.harnessAccountRevision&&!this.closed&&!this.stopping&&!this.shutdownState;
    const item = await this.readItem(threadId, turnId, itemId), images = new Map<string, string>();
    if(!current())throw runtimeError(409,'CONVERSATION_BINDING_CHANGED','The verified Codex login or data scope changed.');
    browserMedia(item, images);
    const data = images.get(imageId);
    if (!data) throw runtimeError(404, 'RUNTIME_NOT_FOUND', 'Image was not found or exceeds 10 MiB');
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length > MAX_IMAGE_BYTES) throw runtimeError(413, 'RUNTIME_INVALID_INPUT', 'Image exceeds 10 MiB');
    imageCurrent.set(bytes,current);
    return bytes;
  }

  async question(threadId:string,turnId:string,itemId:string):Promise<any>{
    const live=this.states.get(threadId)?.liveTurns.get(turnId)?.items?.find((item:any)=>item.id===itemId);
    const item=live??await this.readItem(threadId,turnId,itemId);
    if(item.type!=='agentMessage'||item.delivery!=='async'||!Array.isArray(item.questions)||!item.questions.length||item.questions.some((q:any)=>typeof q.title!=='string'))throw runtimeError(409,'RUNTIME_STALE_REQUEST','没有可回答的原生提问');
    return structuredClone(item);
  }

  private async readItem(threadId: string, turnId: string, itemId: string): Promise<any> {
    this.requireString(threadId, 'threadId');
    this.requireString(turnId, 'turnId');
    this.requireString(itemId, 'itemId');
    this.reads++;
    try {
      await this.getServer();
      const epoch = this.epoch;
      const turn = { id: turnId, items: [] as any[], itemsView: 'notLoaded' };
      try { await this.readTurnBodies(threadId, [turn], itemId); }
      catch (error) {
        if (!isObject(error) || error.code !== 'RUNTIME_HISTORY_UNSUPPORTED') throw error;
        const full = await this.fullThread(threadId);
        const nativeTurn = full.turns.find((entry: any) => entry?.id === turnId);
        if (nativeTurn && Array.isArray(nativeTurn.items)) turn.items = nativeTurn.items;
      }
      if (epoch !== this.epoch) throw runtimeError(503, 'RUNTIME_SYNC_RESTARTED', 'Native runtime changed during item loading; retry');
      const item = turn.items.find(item => item.id === itemId);
      if (!item) throw runtimeError(404, 'RUNTIME_NOT_FOUND', 'Item was not found');
      return item;
    } finally { this.reads--; this.scheduleIdle(); }
  }

  async status(threadId: string, epoch?: string): Promise<{ resync: boolean; epoch: string; revision: number }> {
    this.requireString(threadId, 'threadId');
    const state = this.state(threadId);
    await this.getServer();
    const reply=(resync:boolean)=>({resync,epoch:this.epoch,revision:state.revision});
    if (state.syncConflict || !state.syncHeader || !state.syncTurns || state.syncEpoch !== this.epoch || (epoch && epoch !== this.epoch)) return reply(true);
    const revision = state.revision;
    const result = await this.call<any>('thread/read', { threadId, includeTurns: false });
    if (!isObject(result?.thread)) throw runtimeError(503, 'RUNTIME_UNAVAILABLE', 'Native thread status is unavailable');
    if (!state.syncHeader || !state.syncTurns) return reply(true);
    const header = this.threadHeader(result.thread);
    // Native clocks change while this client streams. Completion and turn headers
    // below still detect missing terminal notifications without reloading items.
    const expected = { ...state.syncHeader, status: state.nativeStatus ?? state.syncHeader.status };
    if (state.activeTurnId) { delete header.updatedAt; delete header.recencyAt; delete expected.updatedAt; delete expected.recencyAt; }
    let resync = !isDeepStrictEqual(header, expected);
    let cursor: string | null = null;
    const seen = new Set<string>();
    const turns = new Map<string, string>();
    do {
      let page: any;
      try { page = await this.call('thread/turns/list', { threadId, cursor, sortDirection: 'asc', itemsView: 'notLoaded' }); }
      catch (error) {
        if (isObject(error) && ['RUNTIME_HISTORY_UNSUPPORTED','RUNTIME_HISTORY_NOT_MATERIALIZED'].includes(error.code) && state.emptyThreadEpoch === this.epoch && state.syncTurns?.size === 0 && turns.size === 0) break;
        if (isObject(error) && error.code === 'RUNTIME_HISTORY_UNSUPPORTED') {
          const full = await this.fullThread(threadId);
          for (const turn of full.turns) if (typeof turn?.id === 'string') turns.set(turn.id, this.turnSignature(turn));
          break;
        }
        throw error;
      }
      if (!Array.isArray(page?.data)) throw runtimeError(503, 'RUNTIME_UNAVAILABLE', 'Native turn history is unavailable');
      for (const turn of page.data) if (typeof turn?.id === 'string') turns.set(turn.id, this.turnSignature(turn));
      cursor = page.nextCursor;
      if (cursor !== null && (typeof cursor !== 'string' || seen.has(cursor))) throw runtimeError(503, 'RUNTIME_UNAVAILABLE', 'Native turn pagination is invalid');
      if (cursor) seen.add(cursor);
    } while (cursor);
    // A notification during the probe may be newer than its native response.
    if (state.syncEpoch !== this.epoch || (epoch && epoch !== this.epoch)) return reply(true);
    if (state.revision !== revision) return reply(false);
    resync ||= !isDeepStrictEqual(turns, state.syncTurns);
    return reply(resync);
  }

  private async acceptedUserItem(threadId: string, turnId: string, clientId: string): Promise<any> {
    let cursor: string | null = null;
    const seen = new Set<string>();
    do {
      const page: any = await this.call('thread/items/list', { threadId, turnId, cursor, limit: 10, sortDirection: 'desc' });
      if (!Array.isArray(page?.data)) return null;
      const entry = page.data.find((entry: any) => entry?.turnId === turnId && entry.item?.type === 'userMessage' && entry.item.clientId === clientId && typeof entry.item.id === 'string');
      if (entry) return entry.item;
      cursor = page.nextCursor;
      if (cursor !== null && (typeof cursor !== 'string' || seen.has(cursor))) return null;
      if (cursor) seen.add(cursor);
    } while (cursor);
    return null;
  }

  private threadHeader(thread: any): any {
    const { turns, ...header } = thread;
    return structuredClone(header);
  }

  private turnSignature(turn: any): string {
    const { items, itemsView, ...header } = turn;
    return JSON.stringify(header);
  }

  private rememberSync(state: ThreadState, thread: any): void {
    state.syncHeader = this.threadHeader(thread);
    state.syncTurns = new Map(thread.turns.map((turn: any) => [turn.id, this.turnSignature(turn)]));
    state.syncEpoch = this.epoch;
    this.cacheSync(thread.id, state);
  }

  private cacheSync(threadId: string, state: ThreadState): void {
    this.syncCacheBytes -= this.syncCache.get(threadId)?.bytes ?? 0;
    this.syncCache.delete(threadId);
    const bytes = Buffer.byteLength(JSON.stringify([state.syncHeader, [...state.syncTurns!]]));
    this.syncCache.set(threadId, { state, bytes });
    this.syncCacheBytes += bytes;
    // Evicted baselines ask for an authoritative snapshot; they never permit stale reuse.
    while (this.syncCacheBytes > SYNC_CACHE_BYTES && this.syncCache.size) {
      const id = this.syncCache.keys().next().value!, entry = this.syncCache.get(id)!;
      entry.state.syncHeader = undefined;
      entry.state.syncTurns = undefined;
      this.syncCacheBytes -= entry.bytes;
      this.syncCache.delete(id);
    }
  }

  private mergeSnapshotPatch(thread: any, patch: Patch): void {
    if (patch.thread) Object.assign(thread, structuredClone(patch.thread));
    const turnId = patch.turn?.id ?? patch.item?.turnId ?? patch.delta?.turnId;
    if (!turnId) return;
    let turn = thread.turns.find((entry: any) => entry.id === turnId);
    if (!turn) { turn = { id: turnId, items: [], status: 'inProgress' }; thread.turns.push(turn); }
    if (patch.turn) {
      if (turn.status !== 'inProgress' && patch.turn.status === 'inProgress') return;
      const { items, ...header } = structuredClone(patch.turn);
      Object.assign(turn, header);
      for (const item of items ?? []) this.mergeSnapshotPatch(thread, { item: { turnId, item, completed: patch.turn.status !== 'inProgress' } });
    }
    if (patch.delta) {
      const delta = patch.delta, item = turn.items.find((entry: any) => entry.id === delta.itemId);
      if (item && turn.status === 'inProgress') {
        const target=delta.index===undefined?item:(item[delta.field]??=[]),key=delta.index??delta.field;
        if(delta.index!==undefined)while(target.length<=delta.index)target.push('');
        const text = target[key] ?? '';
        if (text.length >= delta.offset && text.length < delta.offset + delta.text.length) target[key] = text + delta.text.slice(text.length - delta.offset);
      }
    }
    if (patch.item) {
      if (turn.status !== 'inProgress' && !patch.item.completed) return;
      const index = turn.items.findIndex((entry: any) => entry.id === patch.item!.item.id);
      if (index < 0) turn.items.push(structuredClone(patch.item.item));
      else turn.items[index] = itemWithTimes(patch.item.item, {}, turn.items[index]);
    }
  }

  private async readCreationTurn(threadId:string,clientRequestId:string,deadline:number){
    const read=<T>(method:string,params:object)=>this.historyCall<T>(method,params,undefined,deadline);
    const turns=await read<{data:{id:string;status:string}[]}>('thread/turns/list',{
      threadId,cursor:null,limit:1,itemsView:'notLoaded',sortDirection:'asc',
    });
    const turn=turns?.data?.[0];
    if(!turn||typeof turn.id!=='string'||!['inProgress','completed','failed','interrupted'].includes(turn.status))return;
    const page=await read<{data:{turnId:string;item:{type:string;clientId?:string}}[]}>('thread/items/list',{
      threadId,turnId:turn.id,cursor:null,limit:1,sortDirection:'asc',
    });
    const item=page?.data?.[0];
    if(item?.turnId===turn.id&&item.item?.type==='userMessage'&&item.item.clientId===clientRequestId)
      return {threadId,turnId:turn.id,status:turn.status};
  }

  private async legacyCreationThread(scope:string,cwd:string,projectId:string|null,clientRequestId:string,threadId?:string){
    const deadline=Date.now()+1800,pageSize=6;
    const lists=await Promise.allSettled([false,true].map(archived=>this.historyCall<any>('thread/list',{
      archived,cwd,currentAccountOnly:true,sourceKinds:['appServer'],limit:pageSize,sortKey:'created_at',sortDirection:'desc',useStateDbOnly:true,
      ...(threadId?{includedThreadIds:[threadId]}:{}),
    },undefined,deadline)));
    const candidates=new Set<string>();
    for(const result of lists){
      if(result.status!=='fulfilled'||nativeConversationScope(result.value)!==scope||!Array.isArray(result.value.data))continue;
      for(const thread of result.value.data.slice(0,pageSize)){
        if(typeof thread.id==='string'&&(!threadId||thread.id===threadId)&&!thread.ephemeral&&thread.source==='appServer'&&typeof thread.cwd==='string'
          &&directoryKey(thread.cwd)===directoryKey(cwd)&&(thread.projectId??null)===projectId)candidates.add(thread.id);
      }
    }
    const seen=(await Promise.allSettled([...candidates].map(id=>this.readCreationTurn(id,clientRequestId,deadline))))
      .flatMap(result=>result.status==='fulfilled'&&result.value?[result.value]:[]);
    if(seen.length>1)throw creationUnknown();
    return seen[0]?.threadId;
  }

  create(input: { cwd: string; clientRequestId: string; prompt?: string; nativeProjectId?:string|null } & TurnOptions, preferences?:CreatePreferences,
    harness?: HarnessThreadOptions,writeCeiling?:FixedConversationWriteCeiling): Promise<any> {
    this.requireString(input?.cwd, 'cwd');
    this.requireRequestId(input?.clientRequestId);
    if (input.prompt !== undefined && typeof input.prompt !== 'string') throw runtimeError(400, 'RUNTIME_INVALID_INPUT', 'prompt must be a string');
    this.validateTurnInput(input);
    if(input.nativeProjectId!==undefined&&input.nativeProjectId!==null)this.requireString(input.nativeProjectId,'nativeProjectId');
    const gateway = harness?.gateway;
    const gatewayDigest = gateway ? createHash('sha256').update(JSON.stringify(gateway)).digest('hex') : null;
    const rulesDigest = harness?.developerInstructions ? sha256(harness.developerInstructions) : null;
    const skillDigests = harness?.skills?.map(({name,digest})=>[name,digest]);
    const signature=JSON.stringify(['create', input.cwd, input.prompt ?? null, input.model ?? null, input.effort ?? null, input.permissionMode ?? null, input.nativeInput ?? null,input.nativeProjectId??null,!!preferences?.read,!!harness,gatewayDigest,!!harness?.readOnly,rulesDigest,skillDigests,...(writeCeiling?[writeCeiling]:[])]);
    return this.idempotent(input.clientRequestId,signature, async () => {
      let dispatchStarted=false;
      try{
      const hasTask=!!(input.prompt?.trim()||input.nativeInput?.length);
      if(writeCeiling&&(hasTask||harness))throw unverifiedWriteCeiling();
      if(harness&&hasTask)throw runtimeError(400,'RUNTIME_INVALID_INPUT','A harness thread must be bound before sending a prompt');
      const initial=preferences?.firstMemory;
      const knownScope=this.conversationHost?.server===this.server?this.conversationHost?.scope:undefined;
      const creation=preferences?.creation,receipts=creation?.receipts,key=input.clientRequestId;
      const signatureDigest=initial||receipts?sha256(signature):'';
      const stored=receipts?.read(key);
      const accountRevisionBeforeRead=this.harnessAccountRevision;
      const account=knownScope&&receipts?await this.conversationAccount().catch(error=>{
        if((error as {code?:string})?.code==='CONVERSATION_BINDING_CHANGED'||accountRevisionBeforeRead!==this.harnessAccountRevision)
          throw creationUnknown();
        return undefined;
      }):undefined;
      const accountIdentity=account?.identity??null;
      const accountCurrent=()=>account?account.current():accountRevisionBeforeRead===this.harnessAccountRevision;
      const checkCreationScope=()=>{
        if(knownScope!==this.currentConversationScope()||!accountCurrent())throw creationUnknown();
      };
      if(stored){
        if(!knownScope||!accountIdentity||stored.scope!==knownScope||stored.account!==accountIdentity)throw creationUnknown();
        checkCreationScope();
        if(stored.signature!==signatureDigest)throw runtimeError(409,'RUNTIME_IDEMPOTENCY_CONFLICT','clientRequestId was already used for different content');
        if(!stored.threadId)throw creationUnknown();
        const recovered=stored.status?{threadId:stored.threadId,turnId:stored.turnId??undefined,status:stored.status}
          :await this.readCreationTurn(stored.threadId,key,Date.now()+1800).catch(()=>undefined);
        checkCreationScope();
        if(!recovered)throw creationUnknown(stored.threadId);
        if(!stored.status)receipts!.confirm(key,recovered.turnId??null,recovered.status);
        return scopedConversation({...recovered,recoveredCreation:true},knownScope);
      }
      const previous=knownScope&&initial?.prior(knownScope,input.clientRequestId);
      if(previous){
        if(creation){
          const legacy=knownScope&&account?.identity
            ?await this.legacyCreationThread(knownScope,input.cwd,input.nativeProjectId??null,key,previous.threadId):undefined;
          checkCreationScope();
          if(!legacy)throw creationUnknown();
          throw legacyCreationFound(legacy);
        }
        if(previous.signature!==signatureDigest||previous.projectId!==initial?.projectId)throw runtimeError(409,'RUNTIME_IDEMPOTENCY_CONFLICT','clientRequestId was already used for different content');
        let {turnId,status}=previous;
        if(!turnId||!status){
          const read=await this.snapshot(previous.threadId).catch(()=>undefined);
          const matches=nativeConversationScope(read??{})===knownScope&&read?.thread?.cwd&&directoryKey(read.thread.cwd)===directoryKey(input.cwd)
            ? (read.thread.turns??[]).filter((turn:any)=>typeof turn.id==='string'&&turn.items?.some((item:any)=>originalFirstMemoryItem(previous,turn.id,item)))
            : [];
          const matched=matches.length===1&&matches[0];
          if(!matched||!['inProgress','completed','failed','interrupted'].includes(matched.status))throw Object.assign(
            runtimeError(504,'RUNTIME_RESULT_UNKNOWN','Check the saved native session before retrying the first turn.'),{partial:{threadId:previous.threadId}});
          turnId=matched.id;status=matched.status;
          initial!.confirm(knownScope!,previous,turnId!,status!);
        }
        return scopedConversation({threadId:previous.threadId,turnId,status,recoveredCreation:true},knownScope);
      }
      if(creation&&creation.recover!==false){
        const legacy=knownScope&&account?.identity&&hasTask
          ?await this.legacyCreationThread(knownScope,input.cwd,input.nativeProjectId??null,key):undefined;
        checkCreationScope();
        if(legacy)throw legacyCreationFound(legacy);
        if(creation.recover===true)throw creationUnknown();
      }
      const plan=hasTask?initial?.prepare?.():undefined;
      if(hasTask&&preferences?.read&&input.model===undefined&&input.effort===undefined){
        const remembered=preferences.read();
        if(remembered)input={...input,model:remembered.model,effort:remembered.effort??undefined};
      }
      const catalog = harness ? await this.permissionCatalog(input.cwd,true) : undefined;
      const fixed=writeCeiling&&await this.conversationWritePolicy({cwd:input.cwd,mode:writeCeiling});
      const policy = fixed?.policy??(harness?.readOnly
        ? await this.readOnlyHarnessPermissions(input.cwd,catalog)
        : await this.resolvePermissions(input.permissionMode, input.cwd, undefined, catalog));
      const permissionOptions = policy ? threadPermissionOptions(policy) : undefined;
      const config = catalog && this.harnessThreadConfig(catalog, gateway);
      const epoch = this.epoch;
      const accountRevision=this.harnessAccountRevision;
      const result = await this.mutation<any>('thread/start', { cwd: input.cwd, ...(input.nativeProjectId?{projectId:input.nativeProjectId}:{}), ...(input.model ? { model: input.model } : {}), ...permissionOptions,
        ...(harness?.developerInstructions ? {developerInstructions:harness.developerInstructions} : {}),
        ...(config ? { config: { ...permissionOptions?.config, ...config, ...(input.effort?{model_reasoning_effort:input.effort}:{}) } } : {}),
      }, undefined, harness ? () => {
        if(this.epoch!==epoch||accountRevision!==this.harnessAccountRevision)throw unverifiedHarness('The native environment changed during capability admission.');
      } : fixed?.current,()=>{
        preferences?.assertProjectCurrent?.();
        if(knownScope&&receipts){
          checkCreationScope();
          if(!receipts.reserve(key,knownScope,accountIdentity,signatureDigest))throw creationUnknown();
        }
        dispatchStarted=true;
      });
      const threadId = result?.thread?.id;
      if (typeof threadId !== 'string') throw runtimeError(503, 'RUNTIME_UNAVAILABLE', 'Native thread creation returned an invalid result');
      if(knownScope&&receipts){
        checkCreationScope();
        if(nativeConversationScope(result)!==knownScope)throw creationUnknown();
      }
      const state = this.state(threadId);
      state.loaded = true;
      state.released = false;
      state.emptyThreadEpoch = this.epoch;
      state.harnessManaged=!!harness;
      state.harnessGateway=!!gateway;
      state.harnessTools=gateway?.tools;
      state.harnessReadOnly=!!harness?.readOnly;
      state.harnessAccountRevision=harness?accountRevision:undefined;
      try {
        if(input.nativeProjectId&&result.thread.projectId!==input.nativeProjectId)throw runtimeError(503,'RUNTIME_UNAVAILABLE','Native thread project identity was not confirmed; no task was sent');
        if(typeof result.thread.cwd!=='string'||typeof result.cwd!=='string'||directoryKey(result.thread.cwd)!==directoryKey(input.cwd)||directoryKey(result.cwd)!==directoryKey(input.cwd)){state.contextUnknown=true;state.error='Native working directory was not confirmed';throw runtimeError(503,'RUNTIME_UNAVAILABLE','Native thread working directory was not confirmed; no task was sent');}
        state.permissions = this.verifyConversationPermissions(result,policy,input.cwd,!!writeCeiling);
        state.selectedPermissionMode = input.permissionMode;
        state.cwd = input.cwd;
        state.model = result.model;
        state.reasoningEffort = result.reasoningEffort;
        state.conversationSettings=reportedThreadSettings(result);
        state.nativeName = result.thread.name;
        if(harness) {
          await this.verifyHarnessCapabilities(threadId,!!gateway,epoch,state.harnessTools);
          if (harness.skills?.length) await this.verifyHarnessSkills(input.cwd,harness.skills,epoch);
        }
        this.change(threadId, 'thread', { thread: this.threadHeader(result.thread) });
        const scope=nativeConversationScope(result);
        if(knownScope&&receipts){
          checkCreationScope();
          receipts.bindThread(key,threadId);
        }
        if (!hasTask){
          if(knownScope&&receipts)receipts.confirm(key,null,'idle');
          return scopedConversation({ threadId, status: 'idle', ...(harness ? { epoch, model:result.model, reasoningEffort:result.reasoningEffort } : {}) },scope);
        }
        const first=scope&&initial?.projectId&&plan?.projectMemory?{
          threadId,projectId:initial.projectId,clientRequestId:input.clientRequestId,signature:signatureDigest,text:input.prompt??'',
          promptDigest:sha256(plan.prompt),projectMemory:plan.projectMemory,
        }:undefined;
        const accepted=await this.startTurn(threadId,first?plan!.prompt:input.prompt??'',input,state,state.permissions,()=>{
          if(knownScope&&receipts)checkCreationScope();
          if(first)initial!.reserve(scope!,first);
        });
        if(knownScope&&receipts){
          checkCreationScope();
          receipts.confirm(key,accepted.turnId,accepted.status);
        }
        if(first)initial!.confirm(scope!,first,accepted.turnId,accepted.status);
        const lastTaskSettings=typeof state.model==='string'&&state.model.trim()
          ?preferences?.record({model:state.model,effort:typeof state.reasoningEffort==='string'&&state.reasoningEffort.trim()?state.reasoningEffort:null})
          :undefined;
        if(input.prompt?.trim()&&!state.nativeName&&!state.nameRevision)this.startTitleGeneration(threadId,input.prompt,result.modelProvider,result.thread.source,state);
        const initialThread=this.mergeThread({...result.thread,turns:result.thread.turns??[]},state);
        this.rememberSync(state,initialThread);
        return scopedConversation({...accepted,initialSnapshot:this.browserSnapshot(initialThread,state,true),...(lastTaskSettings?{lastTaskSettings}:{})},nativeConversationScope(result));
      } catch (error) {
        if(knownScope&&receipts&&(knownScope!==this.currentConversationScope()||!accountCurrent()))throw creationUnknown();
        throw Object.assign(this.mapError(error), { partial: { threadId } });
      }
      }catch(error){
        if(preferences?.assertProjectCurrent&&!dispatchStarted&&!preferences.creation?.receipts.read(input.clientRequestId)&&(error as any)?.code==='RUNTIME_SYNC_RESTARTED')
          throw runtimeError(503,'RUNTIME_PROJECT_CONTEXT_CHANGED','Native project changed before session creation.');
        throw error;
      }
    },preferences?.creation?.recover===true?'creation-recovery':preferences?.creation?'creation':undefined);
  }

  async resumeEmptyHarness(threadId:string,cwd:string,settings:Pick<TurnOptions,'model'|'effort'>,harness:HarnessThreadOptions,signal:AbortSignal) {
    const epoch=this.epoch,accountRevision=this.harnessAccountRevision;
    const sameContext=()=>{
      if (signal.aborted||this.epoch!==epoch||accountRevision!==this.harnessAccountRevision) {
        throw unverifiedHarness('The native environment changed while recovering the unsent thread.');
      }
    };
    const empty=(thread:any)=>thread?.id===threadId&&typeof thread.cwd==='string'&&directoryKey(thread.cwd)===directoryKey(cwd)
      && Array.isArray(thread.turns)&&thread.turns.length===0;
    const read=await this.call<any>('thread/read',{threadId,includeTurns:true},false,false,5000);
    this.requireUserThread(read.thread);
    if (!empty(read.thread)||!['notLoaded','idle'].includes(read.thread.status?.type)) {
      throw unverifiedHarness('The saved native thread could not be verified as empty.');
    }
    const catalog=await this.permissionCatalog(cwd,true);
    const policy=harness.readOnly?await this.readOnlyHarnessPermissions(cwd,catalog):await this.resolvePermissions('ask',cwd,undefined,catalog);
    const options=threadPermissionOptions(policy!);
    const result=await this.mutation<any>('thread/resume',{threadId,excludeTurns:false,cwd,...options,
      ...(settings.model?{model:settings.model}:{}),
      ...(harness.developerInstructions?{developerInstructions:harness.developerInstructions}:{}),
      config:{...options.config,...this.harnessThreadConfig(catalog,harness.gateway),
        ...(settings.effort?{model_reasoning_effort:settings.effort}:{})},
    },undefined,sameContext);
    if (!empty(result?.thread)||result.thread.status?.type!=='idle'||typeof result.cwd!=='string'||directoryKey(result.cwd)!==directoryKey(cwd)) {
      throw unverifiedHarness('The recovered native thread did not confirm empty history and its exact workspace.');
    }
    const permissions=this.verifyPermissions(result,policy,cwd);
    await this.verifyHarnessCapabilities(threadId,!!harness.gateway,epoch,harness.gateway?.tools);
    if (harness.gateway&&!harness.gateway.wasDiscovered?.()) throw unverifiedHarness('The recovered thread did not authenticate with its fresh run gateway.');
    if (harness.skills?.length) await this.verifyHarnessSkills(cwd,harness.skills,epoch);
    sameContext();
    const state=this.state(threadId);
    Object.assign(state,{loaded:true,released:false,emptyThreadEpoch:epoch,harnessManaged:true,harnessGateway:!!harness.gateway,
      harnessTools:harness.gateway?.tools,harnessReadOnly:!!harness.readOnly,harnessAccountRevision:accountRevision,permissions,
      cwd,nativeStatus:result.thread.status,model:result.model,reasoningEffort:result.reasoningEffort,
      selectedPermissionMode:harness.readOnly?undefined:'ask'});
    this.change(threadId,'thread',{thread:this.threadHeader(result.thread)});
    return {threadId,epoch,model:result.model,reasoningEffort:result.reasoningEffort};
  }

  fork(threadId: string, input: { lastTurnId: string; clientRequestId: string },titleForFork?:(source:any)=>string): Promise<{ threadId: string; status: 'idle'; cwd: string;header:any }> {
    this.requireString(threadId, 'threadId');
    this.requireString(input?.lastTurnId, 'lastTurnId');
    this.requireRequestId(input?.clientRequestId);
    if (!isObject(input) || !exactKeys(input, ['lastTurnId', 'clientRequestId'])) throw runtimeError(400, 'RUNTIME_INVALID_INPUT', 'Invalid fork input');
    return this.idempotent(input.clientRequestId, JSON.stringify(['fork', threadId, input.lastTurnId]), async () => {
      const source = await this.readThread(threadId, { headersOnly: true });
      if (source.id !== threadId) throw runtimeError(503, 'RUNTIME_UNAVAILABLE', 'Native source thread could not be verified');
      const end = source.turns.findIndex((turn: any) => turn.id === input.lastTurnId);
      if (end < 0) throw runtimeError(404, 'RUNTIME_NOT_FOUND', 'Fork target turn was not found');
      if (source.turns[end].status !== 'completed') throw runtimeError(409, 'RUNTIME_FORK_TURN_INCOMPLETE', 'Only completed turns can be forked');
      const model = typeof source.model === 'string' && source.model ? source.model : undefined;
      const effort = typeof source.reasoningEffort === 'string' && source.reasoningEffort ? source.reasoningEffort : undefined;
      const result = await this.mutation<any>('thread/fork', { threadId, lastTurnId: input.lastTurnId, excludeTurns: true,
        ...(model ? { model } : {}), ...(effort ? { config: { model_reasoning_effort: effort } } : {}) });
      const id = result?.thread?.id;
      const unknown = () => runtimeError(504, 'RUNTIME_RESULT_UNKNOWN', 'Fork could not be verified; check Recent Sessions before retrying');
      if (typeof id !== 'string' || !/^[a-zA-Z0-9-]{1,120}$/.test(id) || id === threadId) throw unknown();
      const state = this.state(id);
      try {
        const required = ['thread', 'model', 'modelProvider', 'serviceTier', 'disabledPluginIds', 'cwd', 'instructionSources', 'approvalPolicy', 'approvalsReviewer', 'sandbox', 'reasoningEffort'];
        if (!required.every(key => hasOwn(result, key)) || !isObject(result.thread) || result.thread.status?.type !== 'idle'
          || typeof result.cwd !== 'string' || !isAbsolute(result.cwd) || result.cwd !== source.cwd || result.thread.cwd !== result.cwd
          || typeof result.model !== 'string' || !result.model || typeof result.modelProvider !== 'string' || !result.modelProvider
          || (result.serviceTier !== null && typeof result.serviceTier !== 'string')
          || (result.reasoningEffort !== null && typeof result.reasoningEffort !== 'string')
          || (model !== undefined && result.model !== model) || (effort !== undefined && result.reasoningEffort !== effort)
          || !Array.isArray(result.disabledPluginIds) || !result.disabledPluginIds.every((value: any) => typeof value === 'string')
          || !Array.isArray(result.instructionSources) || !result.instructionSources.every((value: any) => typeof value === 'string')) throw unknown();
        this.requireUserThread(result.thread);
        state.permissions = this.verifyPermissions(result, undefined, result.cwd);
        state.cwd = result.cwd;
        state.model = result.model;
        state.reasoningEffort = result.reasoningEffort;
        state.nativeStatus = result.thread.status;
        state.loaded = true;
        state.released = false;
        const forked = await this.readThread(id, { headersOnly: true });
        const headers = (turns: any[]) => turns.map(turn => [turn.id, turn.status]);
        if (forked.id !== id || forked.cwd !== result.cwd || forked.status?.type !== 'idle'
          || !isDeepStrictEqual(headers(forked.turns), headers(source.turns.slice(0, end + 1)))) throw unknown();
        if(titleForFork){const name=titleForFork(source);await this.rename(id,name);forked.name=name;}
        this.change(id, 'thread', { thread: this.threadHeader(forked) });
        return scopedConversation({ threadId: id, status: 'idle' as const, cwd: result.cwd,header:this.threadHeader(forked) },nativeConversationScope(result));
      } catch (error) {
        const mapped = isObject(error) && error.code === 'RUNTIME_PERMISSION_MISMATCH' ? this.mapError(error) : unknown();
        state.error = mapped.message;
        throw Object.assign(mapped, { partial: { threadId: id } });
      } finally { this.scheduleIdle(); }
    });
  }

  send(threadId: string, input: { text: string; clientRequestId: string; expectedTurnId?: string } & TurnOptions, harnessSignal?:AbortSignal,
    edge?:{identity?:string;assertCurrent?:()=>void;beforeDispatch?:(configured?:ConversationConfiguration)=>void;writeCeiling?:NativeConversationCeiling}): Promise<any> {
    this.requireString(threadId, 'threadId');
    if (typeof input?.text !== 'string' || (!input.text && !input.nativeInput?.length)) throw runtimeError(400, 'RUNTIME_INVALID_INPUT', 'text or attachments are required');
    this.requireRequestId(input?.clientRequestId);
    this.validateTurnInput(input);
    if (input.expectedTurnId !== undefined) this.requireString(input.expectedTurnId, 'expectedTurnId');
    const writeCeiling=edge?.writeCeiling;
    if(writeCeiling&&(!edge?.assertCurrent||!edge.beforeDispatch||input.expectedTurnId!==undefined))throw unverifiedWriteCeiling();
    return this.idempotent(input.clientRequestId, JSON.stringify(['send', threadId, input.text, input.model ?? null, input.effort ?? null, input.permissionMode ?? null, input.nativeInput ?? null, input.expectedTurnId ?? null,...(writeCeiling?[writeCeiling]:[])]), async () => {
      const state = this.state(threadId);
      state.maintenanceOnly=false;
      this.requireUserThread({id:threadId});
      if (input.expectedTurnId !== undefined) {
        if (input.model !== undefined || input.effort !== undefined || input.permissionMode !== undefined) throw runtimeError(400, 'RUNTIME_INVALID_INPUT', '插话沿用当前轮次的模型、推理强度和权限');
        if (!state.loaded || state.released || state.releasePromise || state.reserved || state.pending.size || state.contextUnknown || state.error || state.syncConflict || state.activeTurnId !== input.expectedTurnId) throw runtimeError(409, 'RUNTIME_STEER_CONFLICT', '当前轮次已变化或无法插话，请刷新后重新发送');
        const result = await this.mutation<any>('turn/steer', {
          threadId, expectedTurnId: input.expectedTurnId, clientUserMessageId: input.clientRequestId,
          input: [...(input.text ? [{ type: 'text', text: input.text, text_elements: [] }] : []), ...(input.nativeInput ?? [])],
        });
        if (result?.turnId !== input.expectedTurnId) throw runtimeError(504, 'RUNTIME_RESULT_UNKNOWN', '插话结果待核实，请刷新历史');
        // The acknowledgement has no item: read only this turn to obtain its native id.
        try {
          const item = await this.acceptedUserItem(threadId, result.turnId, input.clientRequestId);
          if (item) this.onNotification({ method: 'item/completed', params: { threadId, turnId: result.turnId, item } });
          else this.change(threadId, 'resync');
        } catch { this.change(threadId, 'resync'); }
        return { threadId, turnId: result.turnId, status: 'steered' };
      }
      if (state.releasePromise || state.reserved || state.activeTurnId || state.pending.size || state.contextUnknown || state.error || state.unconfirmedStart || state.syncConflict || state.externalWriter || ['active', 'systemError'].includes(state.nativeStatus?.type)) throw runtimeError(409, 'RUNTIME_THREAD_BUSY', 'Thread already has active or unresolved work');
      state.releaseRequested = false;
      state.handoffReady = false;
      state.writerReleaseProven = false;
      this.noteActivity();state.reserved = true;
      await this.discardWriterLease(state);
      state.waiter = this.waiter();
      state.completion = this.completion();
      this.change(threadId, 'phase');
      let starting=false;
      try {
        if (!state.cwd) {
          const read = await this.call<any>('thread/read', { threadId, includeTurns: false });
          this.requireUserThread(read.thread);
          state.cwd = read.thread?.cwd ?? this.options.cwd;
          state.model = read.thread?.model;
        }
        if(writeCeiling&&(state.harnessManaged||!state.cwd||directoryKey(state.cwd)!==directoryKey(writeCeiling.cwd)))throw unverifiedWriteCeiling();
        const fixed=writeCeiling&&await this.conversationWritePolicy(writeCeiling);
        const policy = fixed?.policy??(state.harnessReadOnly
          ? await this.readOnlyHarnessPermissions(state.cwd!)
          : await this.resolvePermissions(input.permissionMode ?? state.selectedPermissionMode, state.cwd!, state.loaded && !state.released ? state.permissions : undefined));
        let harnessGuard:(()=>void)|undefined;
        if (state.harnessManaged) {
          const epoch=this.epoch;
          harnessGuard=()=>{
            if (harnessSignal?.aborted) throw unverifiedHarness('The Harness run was cancelled before sending a prompt.');
            if (epoch!==this.epoch || state.harnessAccountRevision!==this.harnessAccountRevision || !state.loaded || state.released || state.activeTurnId || state.pending.size
              || state.contextUnknown || state.error || state.externalWriter || state.syncConflict
              || ['active','systemError'].includes(state.nativeStatus?.type)) {
              throw unverifiedHarness('The isolated native thread changed during capability admission.');
            }
          };
          harnessGuard();
          await this.verifyHarnessCapabilities(threadId,!!state.harnessGateway,epoch,state.harnessTools);
          harnessGuard();
          if (edge?.identity && (await this.accountIdentity()).identity!==edge.identity) {
            throw unverifiedHarness('The Codex account changed after the run was admitted.');
          }
          harnessGuard();
          const check=harnessGuard;
          harnessGuard=()=>{check();edge?.beforeDispatch?.();};
        }
        if (!state.loaded || state.released) {
          const resumed = await this.mutation<any>('thread/resume', { threadId, excludeTurns: true, ...(policy ? threadPermissionOptions(policy) : {}) },undefined,undefined,fixed?.current);
          state.permissions = this.verifyConversationPermissions(resumed,policy,state.cwd!,!!writeCeiling);
          state.model = resumed.model;
          state.reasoningEffort = resumed.reasoningEffort;
          state.conversationSettings=reportedThreadSettings(resumed);
          if (resumed?.thread?.status?.type === 'active') throw runtimeError(409, 'RUNTIME_THREAD_CONFLICT', 'Thread is active in another client; release it there before continuing');
          state.loaded = true;
          state.released = false;
          state.nativeStatus = resumed.thread.status;
        }
        const effective=policy??state.permissions;
        let beforeDispatch=harnessGuard??edge?.beforeDispatch;
        if(!state.harnessManaged&&edge?.assertCurrent&&edge.beforeDispatch){
          const activityRevision=state.activityRevision;
          const guard=()=>{
            edge.assertCurrent!();
            if(state.activeTurnId||state.pending.size||state.releasePromise||state.contextUnknown||state.externalWriter||state.syncConflict||!state.loaded||state.released||
              ['active','systemError'].includes(state.nativeStatus?.type))
              throw runtimeError(409,'RUNTIME_THREAD_CONFLICT','The native thread changed while confirming the selected configuration.');
          };
          const configured=await this.configureConversation(threadId,state,input,effective,guard).catch(error=>{
            if(writeCeiling&&error?.code==='RUNTIME_PERMISSION_MISMATCH')throw unverifiedWriteCeiling();
            throw error;
          });
          const observed=state.conversationSettings;
          const identityRevision=state.identityRevision;
          const rechecked=writeCeiling&&await this.recheckWriteCeiling(threadId,writeCeiling,effective);
          beforeDispatch=()=>{
            guard();
            if(rechecked){
              rechecked();
              if(state.activityRevision!==activityRevision||state.identityRevision!==identityRevision||state.conversationSettings!==observed||
                !isDeepStrictEqual(this.verifiedConversationConfiguration(state,input,effective),configured))throw unverifiedWriteCeiling();
            }
            if(state.conversationSettings!==observed)throw runtimeError(409,'RUNTIME_THREAD_CONFLICT','The native thread configuration changed before dispatch.');
            edge.beforeDispatch!(configured);
          };
        }
        starting=true;
        return await this.startTurn(threadId,input.text,input,state,effective,beforeDispatch,writeCeiling?.mode);
      } catch (error) {
        const mapped = this.mapError(error);
        if(starting)throw mapped;
        state.reserved = false;
        state.waiter?.resolve('failed');
        if (runtimeAdmissionErrors.has(mapped.code) || mapped.code==='RUNTIME_HARNESS_CAPABILITY_UNVERIFIED'||mapped.code===conversationWriteCeilingUnsupported) {
          state.completion?.resolve();
          state.waiter = undefined;
          state.completion = undefined;
          this.change(threadId, 'phase');
        } else {
          state.error = mapped.message;
          state.recoverOnIdle = true;
          this.change(threadId, 'error');
        }
        throw mapped;
      }
    });
  }

  async abort(threadId: string, expectedTurnId?: string,beforeWrite?:()=>void): Promise<any> {
    this.requireString(threadId, 'threadId');
    const state = this.state(threadId);
    if(expectedTurnId!==undefined){
      this.requireString(expectedTurnId,'expectedTurnId');
      if(state.activeTurnId!==expectedTurnId)throw runtimeError(409,'RUNTIME_ABORT_CONFLICT','画面中的轮次已结束或已更换。');
    }
    const generation=state.titleGeneration;
    generation?.controller.abort();
    try {
      if (!state.reserved && !state.activeTurnId) return { threadId, status: 'idle' };
      if (!state.activeTurnId && state.waiter) await state.waiter.promise;
      const turnId = state.activeTurnId;
      if (!turnId) return { threadId, status: state.error ? 'unknown' : 'idle' };
      try{
        await this.mutation('turn/interrupt',{threadId,turnId},undefined,undefined,beforeWrite?()=>{
          if(state.activeTurnId!==turnId)throw runtimeError(409,'RUNTIME_ABORT_CONFLICT','The active turn changed before interrupt.');
          beforeWrite();
        }:undefined,!!beforeWrite);
      }catch(error){
        if(beforeWrite&&typeof (error as {code?:unknown})?.code==='number')return {threadId,turnId,status:'rejected'};
        throw error;
      }
      if(beforeWrite)return {threadId,turnId,status:'accepted'};
      if (state.activeTurnId === turnId && state.completion) await state.completion.promise;
      return { threadId, turnId, status: state.activeTurnId===turnId ? 'interrupting' : state.activeTurnId ? 'running' : 'idle' };
    } finally {await generation?.promise;}
  }

  release(threadId: string, automatic = false, verifyWriter?: (thread: any)=>void): Promise<any> {
    this.requireString(threadId, 'threadId');
    const state = this.state(threadId);
    const writerProofOnly=!!verifyWriter;
    if (state.releasePromise) return automatic ? state.releasePromise : state.releasePromise.then(result => {
      state.selectedPermissionMode = undefined;
      return result;
    });
    if (state.reserved) return Promise.reject(runtimeError(409, 'RUNTIME_THREAD_BUSY', 'Thread operation is in progress'));
    if(writerProofOnly&&(state.externalWriter||state.titleGeneration||state.nameWrite)){
      return Promise.reject(runtimeError(409,'RUNTIME_THREAD_BUSY','The native writer is external or still active'));
    }
    this.noteActivity();state.reserved = true;
    state.releaseError = undefined;
    this.change(threadId, 'release');
    const operation = async () => {
      try {
        state.titleGeneration?.controller.abort();
        await state.titleGeneration?.promise;
        await state.nameWrite?.catch(()=>{});
        if (!state.released) {
          let activityRevision = state.activityRevision;
          const identityRevision=state.identityRevision;
          let thread = await this.readThread(threadId, { headersOnly: true });
          const readEpoch=this.epoch;
          if(this.terminalConflict(thread,state,activityRevision)){
            const checked=await this.verifyTerminalHistory(threadId);
            if(readEpoch!==this.epoch)throw runtimeError(503,'RUNTIME_SYNC_RESTARTED','会话运行时已切换，请重新读取历史。');
            if(checked){thread=checked.thread;activityRevision=checked.activityRevision;}
          }
          this.reconcile(threadId, thread, activityRevision);
          if (!this.canUnload(state, thread)) throw runtimeError(409, 'RUNTIME_THREAD_BUSY', 'Native thread must be idle or finished before release');
          const fence=()=>{
            if(this.epoch!==readEpoch||state.activityRevision!==activityRevision||state.identityRevision!==identityRevision||state.externalWriter||!this.canUnload(state,thread)){
              throw runtimeError(409,'RUNTIME_THREAD_CONFLICT','The native writer or thread activity changed before release');
            }
            verifyWriter?.(thread);
          };
          if(writerProofOnly)fence();
          await this.discardWriterLease(state);
          state.nativeUnloaded=false;
          state.writerReleaseProven=false;
          state.unloadReceipt=Promise.withResolvers<void>();
          const retain=this.options.writerLease??(process.platform==='win32'&&!this.options.args?retainWriterLease:undefined);
          if(retain)try{state.writerLease=await retain(this.initializeInfo?.codexHome,threadId);state.writerLeaseServer=this.server;}
          catch(error){this.writerCheckFailure(threadId,'capture_failed',error);}
          if(writerProofOnly&&!state.writerLease)throw runtimeError(409,'RUNTIME_THREAD_BUSY','The native writer lock could not be identified');
          const result = await this.mutation<any>('thread/unsubscribe', { threadId },undefined,undefined,writerProofOnly?fence:undefined);
          if (!['unsubscribed', 'notSubscribed', 'notLoaded'].includes(result?.status)) throw runtimeError(503, 'RUNTIME_UNAVAILABLE', 'Native release was not confirmed');
          state.nativeReleaseStatus = result.status;
          state.loaded = false;
          state.released = true;
          this.clearLiveState(state);
          state.error = undefined;
          state.recoverOnIdle = false;
        }
        if (!automatic&&!writerProofOnly) { state.selectedPermissionMode = undefined;state.releaseRequested = true; }
        state.reserved = false;
        if(state.writerLease&&!state.nativeUnloaded){
          let timer:ReturnType<typeof setTimeout>|undefined;
          try{await Promise.race([state.unloadReceipt?.promise,new Promise(resolve=>{timer=setTimeout(resolve,2000);})]);}finally{clearTimeout(timer);}
          if(!state.nativeUnloaded)this.options.diagnostic?.({event:'writer_release_check',threadId:diagnosticId(threadId),outcome:'unconfirmed',reason:'unload_timeout'});
        }
        await this.finishThreadHandoff(threadId,state,writerProofOnly);
        const runtimeStopped = !writerProofOnly&&(state.handoffReady ? !this.server&&!this.stopping : await this.closeIdleServer(false,false,undefined,state,automatic));
        state.handoffReady ||= !!runtimeStopped;
        return { threadId, status: 'released', nativeStatus: state.nativeReleaseStatus ?? null, runtimeStopped: !!runtimeStopped,
          ...(writerProofOnly&&state.writerReleaseProven&&{writerProof:'positive-lock'}),
          handoffReady:!!state.handoffReady,...(!state.handoffReady ? { warning: 'Subscription cancelled; waiting for ownership release confirmation' } : {}) };
      } catch (error) {
        await this.discardWriterLease(state);
        state.releaseError = this.mapError(error).message;
        throw error;
      } finally {
        state.reserved = false;
        state.releasePromise = undefined;
        this.change(threadId, 'release');
      }
    };
    state.releasePromise = Promise.resolve().then(operation);
    return state.releasePromise;
  }

  async requestRelease(threadId: string): Promise<any> {
    this.requireString(threadId, 'threadId');
    const state = this.state(threadId);
    if (!state.loaded && !state.released && !state.reserved && !state.activeTurnId) return { threadId, status: 'skipped', ...this.releaseState(state) };
    state.releaseRequested = true;
    state.releaseError = undefined;
    this.change(threadId, 'release');
    if (!state.reserved) {
      try { await this.release(threadId, true); } catch (error) {
        if (this.mapError(error).code === 'RUNTIME_THREAD_BUSY') state.releaseError = undefined;
      }
    }
    return { threadId, status: state.handoffReady ? 'released' : 'pending', ...this.releaseState(state) };
  }

  async cancelRelease(threadId: string): Promise<any> {
    this.requireString(threadId, 'threadId');
    const state = this.state(threadId);
    state.releaseRequested = false;
    if (state.releasePromise) { try { await state.releasePromise; } catch {} }
    this.change(threadId, 'release');
    return { threadId, ...this.releaseState(state) };
  }

  private releaseState(state: ThreadState) {
    return { requested: !!state.releaseRequested, inProgress: !!state.releasePromise, handoffReady: !!state.handoffReady, ...(state.releaseError ? { error: state.releaseError } : {}) };
  }

  private canUnload(state: ThreadState, thread: any): boolean {
    if(state.syncConflict||state.unconfirmedStart||state.activeTurnId||state.pending.size||thread.turns.some((turn:any)=>turn.status==='inProgress'))return false;
    if(['idle','notLoaded'].includes(thread.status?.type))return true;
    return thread.status?.type==='systemError'&&state.loaded&&!state.released&&!state.externalWriter&&thread.turns.length>0&&thread.turns.every((turn:any)=>['completed','interrupted','failed'].includes(turn.status));
  }

  private reconcile(threadId: string, thread: any, activityRevision: number): void {
    const state = this.state(threadId);
    if(this.terminalConflict(thread,state,activityRevision))state.syncConflict=true;
    if(state.syncConflict)return;
    if(state.activityRevision===activityRevision)state.nativeStatus = thread.status;
    for (const turn of thread.turns) {
      if (!['completed', 'interrupted', 'failed'].includes(turn.status)) continue;
      if(!state.completedTurns.has(turn.id)&&(state.activeTurnId===turn.id||state.liveTurns.get(turn.id)?.status==='inProgress')&&(state.activityRevision!==activityRevision||state.syncConflict))continue;
      state.completedTurns.add(turn.id);
      state.liveTurns.delete(turn.id);
      if (state.retry?.turnId === turn.id) state.retry = undefined;
      if (state.activeTurnId === turn.id) {
        state.activeTurnId = null;
        state.activeWriteCeiling=undefined;
        state.waiter?.resolve('completed');
        state.completion?.resolve();
      }
      for (const pending of [...state.pending.values()]) if (pending.turnId === turn.id) this.clearPending(pending, 'request');
    }
    if(state.loaded&&!state.released&&!state.externalWriter&&!state.activeTurnId&&thread.status?.type==='active'){
      const active=thread.turns.filter((turn:any)=>turn.status==='inProgress');
      // A fresh native read can correct a terminal cache entry, but cannot override
      // a start/completion/status notification received while that read was in flight.
      if(active.length===1&&state.activityRevision===activityRevision){
        state.completedTurns.delete(active[0].id);
        const live=state.liveTurns.get(active[0].id);
        if(live&&live.status!=='inProgress')state.liveTurns.delete(active[0].id);
        state.activeTurnId=active[0].id;
        if(state.error===UNRECONCILED_ACTIVITY){state.error=undefined;state.recoverOnIdle=false;}
      }
    }
    // Native systemError is an idle error flag cleared by the next turn, not a writer lock.
    // Keep the raw thread status/error in the snapshot; only reconcile our operation state.
    if(thread.status?.type==='systemError'&&this.canUnload(state,thread))state.nativeStatus={type:'idle'};
  }

  private terminalConflict(thread:any,state:ThreadState,activityRevision:number):boolean{
    const running=thread.status?.type==='active'?thread.turns.filter((turn:any)=>turn.status==='inProgress'):undefined;
    // An active thread can contain a terminal correction for a different, earlier turn.
    const activityUnresolved=running&&(running.length!==1||running[0]!==thread.turns.at(-1)||state.activeTurnId&&state.activeTurnId!==running[0].id);
    return thread.turns.some((turn:any)=>['completed','interrupted','failed'].includes(turn.status)&&!state.completedTurns.has(turn.id)
      &&(state.activeTurnId===turn.id||state.liveTurns.get(turn.id)?.status==='inProgress')
      &&(state.syncConflict||state.activityRevision!==activityRevision||activityUnresolved))
      ||running?.length===0&&thread.turns.length>0;
  }

  private async verifyTerminalHistory(threadId:string,signal?:AbortSignal):Promise<{thread:any;activityRevision:number}|undefined>{
    const state=this.state(threadId),epoch=this.epoch,activityRevision=state.activityRevision;
    state.syncConflict=true;
    let check=state.terminalCheck;
    if(!check||check.epoch!==epoch||check.activityRevision!==activityRevision){
      check?.controller.abort();
      const controller=new AbortController(),deadline=Date.now()+10_000;
      check={epoch,activityRevision,controller,promise:Promise.resolve(undefined)};
      state.terminalCheck=check;
      const timer=setTimeout(()=>controller.abort(runtimeError(503,'RUNTIME_SYNC_CONFLICT','Native turn status verification timed out')),10_000);
      const owned=check;
      owned.promise=(async()=>{
        try{
          const thread=await this.abortable(this.loadThread(threadId,{headersOnly:true},controller.signal,deadline),controller.signal);
          if(epoch!==this.epoch||state.activityRevision!==activityRevision||state.terminalCheck!==owned||this.closed)return;
          if(this.terminalConflict(thread,{...state,syncConflict:false},activityRevision))return;
          state.syncConflict=false;
          return {thread,activityRevision};
        }catch{return;}
        finally{
          clearTimeout(timer);
          this.options.diagnostic?.({event:'turn_status_check',epoch,threadId:diagnosticId(threadId),turnId:diagnosticId(state.activeTurnId),source:'native-history',activityRevision,currentActivityRevision:state.activityRevision,outcome:epoch!==this.epoch?'epoch-changed':state.syncConflict?'unresolved':'verified'});
        }
      })();
    }
    const checked=await this.abortable(check.promise,signal);
    if(checked&&epoch===this.epoch&&state.activityRevision===activityRevision&&state.terminalCheck===check&&!this.closed){
      state.syncConflict=false;
      return checked;
    }
  }

  async respond(threadId: string, requestId: string, answer: any,beforeWrite?:()=>void,expectedTurnId?:string): Promise<any> {
    this.maintenanceFence?.();
    this.requireString(threadId, 'threadId');
    this.requireString(requestId, 'requestId');
    const state = this.state(threadId);
    const pending = state.pending.get(requestId);
    const stale=()=>runtimeError(409,'RUNTIME_STALE_REQUEST','The interaction is stale or already answered');
    if(!pending||!this.pendingCurrent(pending))throw stale();
    this.writes++;
    try{
    const proof=this.attentionProofs.get(pending);
    if(proof){
      if(!proof.current())throw stale();
      const account=await this.conversationAttentionAccount();
      if(!account?.current()||account.scope!==proof.scope||account.identity!==proof.account||!proof.current())throw stale();
    }
    const result = this.validateAnswer(pending, answer);
    const server = await this.getServer();
    this.assertConversationContext();
    if(!this.pendingCurrent(pending)||state.pending.get(requestId)!==pending)throw stale();
    if(state.activeWriteCeiling&&writeCeilingDenial(pending.method))throw unverifiedWriteCeiling();
    try { server.respond(pending.nativeId,result,beforeWrite?()=>{
      if(expectedTurnId&&(state.activeTurnId!==expectedTurnId||pending.params?.turnId&&pending.params.turnId!==expectedTurnId)){
        throw runtimeError(409,'RUNTIME_STALE_REQUEST','The interaction belongs to a different native turn.');
      }
      beforeWrite();
    }:undefined); }
    catch (error) { throw this.mapError(error); }
    pending.answered = true;
    state.pending.delete(requestId);
    this.nativeRequests.delete(nativeKey(pending.nativeId));
    this.change(threadId, 'request');
    return { requestId, status: 'accepted' };
    }finally{this.writes--;this.scheduleIdle();}
  }

  async diagnostics({currentOnly=false}={}): Promise<any> {
    if(currentOnly)return {available:null,...this.diagnosticState(),permissionModes:null,
      userAgent:this.initializeInfo?.userAgent??null,codexHome:this.initializeInfo?.codexHome??null,
      platformFamily:this.initializeInfo?.platformFamily??null,platformOs:this.initializeInfo?.platformOs??null,
      account:null,requiresOpenaiAuth:null,note:'仅展示当前运行时内存状态；有效权限与账户尚未在此页面读取，请到配置和使用情况中核对。'};
    try {
      await this.getServer();
      const account = await this.call<any>('account/read', { refreshToken: false });
      return {
        available: true,
        epoch: this.epoch,
        failures: this.failures,
        diagnosticsSeen: this.diagnosticsSeen,
        permissionModes: await this.permissionModes(this.options.cwd),
        userAgent: this.initializeInfo?.userAgent ?? null,
        codexHome: this.initializeInfo?.codexHome ?? null,
        platformFamily: this.initializeInfo?.platformFamily ?? null,
        platformOs: this.initializeInfo?.platformOs ?? null,
        account: account?.account ?? null,
        requiresOpenaiAuth: account?.requiresOpenaiAuth ?? null,
      };
    } catch (error) {
      const mapped = this.mapError(error);
      return { available: false, epoch: this.epoch, failures: this.failures, diagnosticsSeen: this.diagnosticsSeen, error: mapped.message, code: mapped.code };
    }
  }

  foregroundBusy() {
    return this.writes > 0 || [...this.states.values()].some(state =>
      !state.harnessManaged && (state.reserved || state.activeTurnId || state.pending.size || state.nativeStatus?.type === 'active'));
  }

  // No RPC or filesystem access: sampling must not wake or wait for the native process.
  diagnosticState(){
    const native=this.server?.diagnosticState(),waiting=new Set(native?.pending.map(request=>request.threadId));
    return {idle:{viewerCount:this.viewerCount??null,deadline:this.idleDeadline??null,remainingMs:this.idleDeadline===undefined?null:Math.max(0,this.idleDeadline-performance.now()),retryAt:this.idleRetryAt||null,lastReclaim:this.lastReclaim??null},epoch:this.epoch,starting:!!this.starting,stopping:!!this.stopping,inFlight:this.inFlight,reads:this.reads,failures:this.failures,diagnosticsSeen:this.diagnosticsSeen,
      native,threads:[...this.states.entries()].filter(([id,state])=>state.loaded||state.activeTurnId||state.reserved||waiting.has(id)||((state.releaseRequested||state.released)&&!state.handoffReady)).sort(([left],[right])=>Number(waiting.has(right))-Number(waiting.has(left))).slice(0,20).map(([id,state])=>({threadId:diagnosticId(id),phase:this.phase(state),projectKey:state.diagnosticProjectKey??(state.cwd?createHash('sha256').update(process.platform==='win32'?state.cwd.toLowerCase():state.cwd).digest('hex').slice(0,24):undefined),release:{requested:!!state.releaseRequested,released:!!state.released,handoffReady:!!state.handoffReady}}))};
  }

  replay(threadId: string, lastId?: string): { reset: boolean; events: any[] } {
    this.requireString(threadId, 'threadId');
    if (!lastId) return { reset: true, events: [] };
    const split = lastId.lastIndexOf(':');
    const epoch = split < 0 ? '' : lastId.slice(0, split);
    const suffix = lastId.slice(split + 1);
    const sequence = /^\d+$/.test(suffix) ? Number(suffix) : NaN;
    const lastEvicted = this.states.get(threadId)?.lastEvictedSequence ?? 0;
    if (epoch !== this.epoch || !Number.isSafeInteger(sequence) || sequence < lastEvicted || sequence > this.sequence) return { reset: true, events: [] };
    return { reset: false, events: this.events.filter((event) => event.sequence > sequence && event.change.threadId === threadId).map((event) => event.change) };
  }

  async close(): Promise<void> {
    if (this.closed&&!this.server) return;
    this.closed = true;
    this.extensionCatalog.invalidate();
    for(const state of this.states.values()){state.titleGeneration?.controller.abort();state.historyRead?.controller.abort();state.terminalCheck?.controller.abort();}
    await Promise.all([...this.states.values()].map(async state=>{await state.titleGeneration?.promise;await state.nameWrite?.catch(()=>{});}));
    this.listReads.clear();this.headerReads.clear();
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const server = this.server;
    this.starting = undefined;
    if(server)await this.shutdownServer(server);
    else await Promise.all([...this.states.values()].map(state=>this.discardWriterLease(state)));
  }

  private state(threadId: string): ThreadState {
    let state = this.states.get(threadId);
    if (!state) {
      state = { activeTurnId: null, completedTurns: new Set(), completedItems: new Set(), liveTurns: new Map(), loaded: false, pending: new Map(), released: false, reserved: false, revision: 0, activityRevision: 0, snapshotSequence: 0 };
      this.states.set(threadId, state);
    }
    return state;
  }

  private waiter(): Waiter {
    let resolve!: Waiter['resolve'];
    const promise = new Promise<'started' | 'completed' | 'failed'>((done) => { resolve = done; });
    return { promise, resolve };
  }

  private completion(): { promise: Promise<void>; resolve: () => void } {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => { resolve = done; });
    return { promise, resolve };
  }

  private async startTurn(threadId: string, text: string, input: TurnOptions & { clientRequestId: string }, state: ThreadState, policy: PermissionPolicy, beforeSend?:()=>void,writeCeiling?:FixedConversationWriteCeiling): Promise<any> {
    const emptyThreadEpoch=state.emptyThreadEpoch,attempt:{clientId:string;turnId?:string;conflict?:boolean}={clientId:input.clientRequestId};
    state.unconfirmedStart=attempt;
    state.emptyThreadEpoch = undefined;
    if (!state.waiter) state.waiter = this.waiter();
    if (!state.completion) state.completion = this.completion();
    this.noteActivity();state.reserved = true;
    try{
    if(!this.verifiedConversationConfiguration(state,input,policy))state.conversationSettings=undefined;
    const result = await this.mutation<any>('turn/start', {
      threadId,
      clientUserMessageId: input.clientRequestId,
      input: [...(text ? [{ type: 'text', text, text_elements: [] }] : []), ...(input.nativeInput ?? [])],
      ...(input.model ? { model: input.model } : {}),
      ...(input.effort ? { effort: input.effort } : {}),
      approvalPolicy: policy.approvalPolicy,
      approvalsReviewer: policy.approvalsReviewer,
      sandboxPolicy: policy.sandbox,
    },undefined,undefined,()=>{
      beforeSend?.();
      state.activeWriteCeiling=writeCeiling;
    });
    state.permissions = structuredClone(policy);
    if (!writeCeiling&&input.permissionMode !== undefined) state.selectedPermissionMode = input.permissionMode;
    const turnId = result?.turn?.id;
    if(typeof turnId==='string'&&turnId){if(attempt.turnId&&attempt.turnId!==turnId)attempt.conflict=true;else attempt.turnId=turnId;}
    if (typeof turnId !== 'string'||!turnId||attempt.conflict||!['inProgress','completed','failed','interrupted'].includes(result.turn.status)) throw runtimeError(504, 'RUNTIME_RESULT_UNKNOWN', 'Native turn start returned an incomplete or conflicting result; synchronize the session before sending again');
    if(emptyThreadEpoch===this.epoch)state.initialHistory={epoch:emptyThreadEpoch,turnId};
    // A model-only change does not confirm which effort the new model resolved.
    if (input.effort !== undefined || (input.model && input.model !== state.model)) state.reasoningEffort = input.effort ?? null;
    state.model = input.model ?? state.model;
    this.mergeLiveTurn(state, result.turn);
    if (!state.completedTurns.has(turnId) && result.turn.status === 'inProgress') state.activeTurnId ??= turnId;
    state.reserved = false;
    if(state.unconfirmedStart===attempt)state.unconfirmedStart=undefined;
    this.change(threadId, 'turn', { turn: state.liveTurns.get(turnId) ?? result.turn });
    return { threadId, turnId, status: state.completedTurns.has(turnId) ? 'completed' : result.turn.status };
    }catch(error){
      let mapped=this.mapError(error);
      if(state.activeTurnId||state.pending.size||attempt.turnId)mapped=runtimeError(504,'RUNTIME_RESULT_UNKNOWN','Native activity was observed but the turn receipt was not confirmed; synchronize the session');
      state.reserved=false;state.waiter?.resolve('failed');
      if(mapped.code==='RUNTIME_RESULT_UNKNOWN'){
        state.error=mapped.message;state.recoverOnIdle=true;this.change(threadId,'error');
      }else{
        if(state.unconfirmedStart===attempt)state.unconfirmedStart=undefined;
        state.activeWriteCeiling=undefined;
        state.emptyThreadEpoch=emptyThreadEpoch;state.completion?.resolve();state.waiter=undefined;state.completion=undefined;
        this.change(threadId,'phase');
      }
      throw mapped;
    }
  }

  modelInfo():ModelCatalog['source']{return {executable:this.options.executable,version:this.initializeInfo?.userAgent??null,readAt:this.modelCatalog?.epoch===this.epoch?this.modelCatalog.readAt:null,remote:'unknown'};}

  modelSnapshot():ModelCatalog{
    const catalog=this.modelCatalog?.epoch===this.epoch?this.modelCatalog:undefined;
    return {data:structuredClone(catalog?.data??[]),nextCursor:null,instance:this.modelInstance,revision:this.modelVersion,source:this.modelInfo(),...(this.modelFailure?{error:{...this.modelFailure},...(catalog?{stale:true}:{})}:{})};
  }

  private publishModels(invalidated=false){this.modelVersion++;this.emit('modelsChanged',this.modelSnapshot(),invalidated);}

  private invalidateModels(){this.modelRevision++;this.modelCatalog=undefined;this.modelFailure=undefined;this.modelLoading=undefined;this.publishModels(true);}

  private modelReadFailed(error:unknown){
    const nativeCode=isObject(error)?error.code:undefined;
    const code=nativeCode==='RUNTIME_MODEL_PROVIDER_RESTART'?nativeCode:nativeCode==='RUNTIME_RESULT_UNKNOWN'?'RUNTIME_MODEL_READ_TIMEOUT':'RUNTIME_MODEL_READ_FAILED';
    this.modelFailure={code,failedAt:Date.now()};this.publishModels();
  }

  assertIdle(allowReads=false){
    if(this.starting||this.stopping||this.shutdownState||this.writes||this.startingRequests.size||(!allowReads&&(this.inFlight||this.reads))||(this.server&&nativeTitleCleanupPending(this.server))||[...this.states.values()].some(s=>s.reserved||s.activeTurnId||s.pending.size||s.recoverOnIdle||s.releasePromise||s.titleGeneration||s.nameWrite||['active','systemError'].includes(s.nativeStatus?.type)))throw runtimeError(409,'RUNTIME_THREAD_BUSY',allowReads?'仍有活动任务或正在提交写入。请等待所有任务、审批和输入处理完毕后再操作。':'仍有活动会话、待处理请求或读取操作。请等待所有任务、审批和输入处理完毕后再操作。');
  }

  inspectRestart():Promise<RestartInspection>{return this.inspectRestartForClose();}

  private async inspectRestartForClose(settlingRelease?:ThreadState):Promise<RestartInspection>{
    const server=this.server,epoch=this.epoch,deadline=Date.now()+20_000;
    const sessions=new Map<string,RestartSession>(),issues:RestartIssue[]=[],blockers:string[]=[];
    const issue=(stage:string,error:any,threadId?:string)=>{
      if(error?.code==='RUNTIME_BACKGROUND_DEFERRED')throw error;
      const value:RestartIssue={stage,...(threadId?{threadId}:{}),message:String(error?.message??error).slice(0,2000),...(['string','number'].includes(typeof error?.code)?{code:error.code}:{})};
      issues.push(value);this.options.diagnostic?.({event:'restart_inspection',stage,threadId,outcome:'unverified',errorCode:value.code});
    };
    const request=async(method:string,params:any)=>{
      this.assertBackground(server);
      if(!server||server!==this.server||epoch!==this.epoch)throw Error('Native runtime changed during activity check');
      if(Date.now()>=deadline)throw Error('Activity check timed out');
      const result=await server.request<any>(method,params,Math.max(1,deadline-Date.now()));
      this.assertBackground(server);
      if(server!==this.server||epoch!==this.epoch)throw Error('Native runtime changed during activity check');
      if(Date.now()>=deadline)throw Error('Activity check timed out');
      return result;
    };
    const describe=(id:string,thread:any,kind:RestartSession['kind'],turnId?:string):RestartSession=>({threadId:id,...(turnId?{turnId}:{}),...(typeof thread?.name==='string'&&thread.name?{name:thread.name}:{}),...(typeof thread?.cwd==='string'&&thread.cwd?{projectName:basename(thread.cwd)}:{}),...(typeof thread?.parentThreadId==='string'?{parentThreadId:thread.parentThreadId}:{}),category:isSubagentThread(thread)?'subagent':thread?.ephemeral||this.temporaryThreads.has(id)?'temporary':'session',kind});
    const checked=new Map<string,any>();
    this.reads++;
    try{
      const shutdown=this.shutdownState;
      if(shutdown){
        blockers.push(shutdown.exited?'runtimeCleanup':'runtimeExit');
        const error=this.shutdownError(shutdown);
        if(shutdown.exited&&shutdown.error!==undefined){const detail=shutdown.error instanceof Error?`${shutdown.error.name}: ${shutdown.error.message}`:String(shutdown.error);error.message+=' '+detail.slice(0,1500);}
        issue('runtime',error);
      }
      if(server&&!shutdown){
        let cursor:string|null=null;const cursors=new Set<string>(),ids=new Set<string>();
        do{
          let page:any;
          try{
            page=await request('thread/loaded/list',{cursor,limit:100});
            if(!Array.isArray(page?.data)||!page.data.every((id:unknown)=>typeof id==='string'&&id.length>0&&id.length<=1024))throw Error('Invalid native loaded thread list');
          }catch(error){issue('thread/loaded/list',error);break;}
          for(const threadId of page.data){
            if(ids.has(threadId))continue;ids.add(threadId);
            let stage='thread/read',thread:any;
            const state=this.states.get(threadId),activityRevision=state?.activityRevision;
            try{
              const result=await request(stage,{threadId,includeTurns:false});thread=result?.thread;
              if(thread?.id!==threadId)throw Error('Invalid native thread status');
              const status=thread?.status?.type;
              if(status==='active'||status==='systemError'){
                stage='thread/turns/list';const turns:any[]=[],seen=new Set<string>();let turnCursor:string|null=null;
                do{
                  const page=await request(stage,{threadId,cursor:turnCursor,limit:100,sortDirection:'desc',itemsView:'notLoaded'});
                  if(!Array.isArray(page?.data)||!page.data.every((turn:any)=>typeof turn?.id==='string'&&['inProgress','completed','interrupted','failed'].includes(turn.status)))throw Error('Invalid native turn status');
                  turns.push(...page.data);turnCursor=page.nextCursor;
                  if(turnCursor!==null&&(typeof turnCursor!=='string'||!turnCursor||seen.has(turnCursor)))throw Error('Invalid native turn cursor');
                  if(turnCursor)seen.add(turnCursor);
                }while(turnCursor);
                thread={...thread,turns};
                const active=turns.filter(turn=>turn.status==='inProgress');
                if(status==='active'){
                  const flags=thread.status.activeFlags??[],kind=flags.includes('waitingOnUserInput')?'input':flags.includes('waitingOnApproval')?'approval':'running';
                  sessions.set(threadId,describe(threadId,thread,kind,active.length===1?active[0].id:state?.activeTurnId??undefined));
                  if(active.length!==1&&!state?.activeTurnId)issue(stage,Error('Active native turn could not be identified'),threadId);
                }else{
                  const terminalSubagent=isSubagentThread(thread)&&turns.length>0&&active.length===0&&!state?.activeTurnId&&!state?.pending.size&&!state?.externalWriter;
                  if(state!==this.states.get(threadId)||state?.activityRevision!==activityRevision||!terminalSubagent&&(!state||!this.canUnload(state,thread)))throw Error('Native systemError has not been verified as terminal and owned');
                  if(state)state.nativeStatus={type:'idle'};
                }
              }else if(!['idle','notLoaded'].includes(status))throw Error('Unknown native activity: '+String(status));
              else if(state&&state.activityRevision===activityRevision&&!state.activeTurnId&&!state.pending.size)state.nativeStatus=thread.status;
              if(state===this.states.get(threadId)&&state?.activityRevision===activityRevision)checked.set(threadId,thread);
            }catch(error){
              issue(stage,error,threadId);
              if(!sessions.has(threadId))sessions.set(threadId,describe(threadId,thread,'unknown'));
            }
          }
          cursor=page.nextCursor;
          if(cursor!==null&&(typeof cursor!=='string'||!cursor||cursors.has(cursor))){issue('thread/loaded/list',Error('Invalid native loaded thread cursor'));break;}
          if(cursor)cursors.add(cursor);
        }while(cursor);
        if(server!==this.server||epoch!==this.epoch)issue('runtime',Error('Native runtime changed during activity check'));
      }
      for(const [id,state] of this.states){
        const pending=[...state.pending.values()],thread=checked.get(id),previous=sessions.get(id);
        const ending=state.releasePromise&&!(state===settlingRelease&&state.released);
        const kind:RestartSession['kind']|undefined=pending.length?pending.some(request=>['item/tool/requestUserInput','mcpServer/elicitation/request'].includes(request.method))?'input':'approval':state.reserved||state.nameWrite?'writing':ending?'ending':state.activeTurnId||state.titleGeneration?'running':state.unconfirmedStart||state.recoverOnIdle||(!checked.has(id)&&['active','systemError'].includes(state.nativeStatus?.type))?'unknown':undefined;
        if(kind)sessions.set(id,{...describe(id,thread??{name:state.nativeName,cwd:state.cwd},kind,state.activeTurnId??undefined),...previous,kind,...(state.activeTurnId?{turnId:state.activeTurnId}:{})});
        if(state.reserved||state.nameWrite||ending)blockers.push('thread-write');
        if(state.externalWriter&&(kind||previous)){
          const activity=sessions.get(id);if(activity)activity.ownership='external';
          blockers.push('external-writer');issue('ownership',Error('Native writer ownership is external'),id);
        }
        if(kind==='unknown')issue('state',Error('Local activity has not been reconciled'),id);
      }
      if(this.starting||this.stopping)blockers.push('lifecycle');
      if(this.updating||this.reloadStop&&!shutdown)blockers.push('maintenance');
      if(this.hasMaintenanceWrites())blockers.push('write');
      if(server&&nativeTitleCleanupPending(server))blockers.push('native-cleanup');
      const values=[...sessions.values()].sort((a,b)=>a.threadId.localeCompare(b.threadId)),unique=[...new Set(blockers)].sort();
      const version=createHash('sha256').update(JSON.stringify([epoch,values.map(({threadId,turnId,kind})=>[threadId,turnId,kind]),unique,issues.map(({stage,threadId,code})=>[stage,threadId,code])])).digest('hex');
      return {checkedAt:new Date().toISOString(),complete:!issues.length,sessions:values,blockers:unique,issues,canRestart:!issues.length&&!values.length&&!unique.length,canForce:!issues.length&&!!values.length&&!unique.length,version};
    }finally{this.reads--;this.scheduleIdle();}
  }

  async assertNativeIdle(){
    const report=await this.inspectRestart();
    this.requireRestartReport(report,false);
    this.assertIdle(true);
  }

  private requireRestartReport(report:RestartInspection,force:boolean){
    if(report.canRestart||(force&&report.canForce))return;
    if(report.sessions.some(session=>session.kind!=='unknown')||report.blockers.length)throw Object.assign(runtimeError(409,'RUNTIME_THREAD_BUSY','仍有活动任务或正在提交写入。请等待所有任务、审批和输入处理完毕后再操作。'),{inspection:report});
    throw Object.assign(runtimeError(503,'RUNTIME_UNAVAILABLE','无法可靠查询本机 Codex App Server 的活动状态，请稍后重试。'),{inspection:report});
  }

  async authorizeRestart(selection:RestartSelection={}):Promise<RestartScope|undefined>{
    if(!isObject(selection)||!exactKeys(selection,['mode','version'])||(selection.mode!==undefined&&!['normal','force'].includes(selection.mode))||(selection.version!==undefined&&!/^[a-f0-9]{64}$/.test(selection.version))||(selection.mode==='force'&&!selection.version))throw runtimeError(400,'RUNTIME_INVALID_INPUT','A checked restart version is required for force restart');
    const report=await this.inspectRestart();
    if(selection.version&&selection.version!==report.version)throw Object.assign(runtimeError(409,'RUNTIME_RESTART_CHANGED','活动会话已变化，请查看更新后的检查结果再确认。'),{inspection:report});
    this.requireRestartReport(report,selection.mode==='force');
    return selection.mode==='force'?{epoch:this.epoch,sessions:report.sessions.map(({threadId,turnId})=>({threadId,...(turnId?{turnId}:{})}))}:undefined;
  }

  async prepareRestart(scope?:RestartScope,reload=false,checkedVersion?:string){
    if(scope===undefined){await this.assertNativeIdle();this.assertIdle(true);this.updating=true;return;}
    if(!isObject(scope)||!exactKeys(scope,['epoch','sessions'])||typeof scope.epoch!=='string'||scope.epoch.length>100||!Array.isArray(scope.sessions)||scope.sessions.length>1000||!scope.sessions.every((value:any)=>isObject(value)&&exactKeys(value,['threadId','turnId'])&&typeof value.threadId==='string'&&value.threadId.length>0&&value.threadId.length<=1024&&(value.turnId===undefined||typeof value.turnId==='string'&&value.turnId.length>0&&value.turnId.length<=1024)))throw runtimeError(400,'RUNTIME_INVALID_INPUT','Invalid restart authorization scope');
    const report=await this.inspectRestart();
    if(scope.epoch!==this.epoch||checkedVersion!==undefined&&checkedVersion!==report.version||
      report.sessions.some(session=>!scope.sessions.some(approved=>approved.threadId===session.threadId&&approved.turnId===session.turnId)))throw Object.assign(runtimeError(409,'RUNTIME_RESTART_CHANGED','活动会话或后台实例已变化，已取消重启。'),{inspection:report});
    this.requireRestartReport(report,true);
    if(this.starting||this.stopping||this.updating||this.writes||[...this.states.values()].some(state=>state.reserved||state.nameWrite||state.releasePromise))throw runtimeError(409,'RUNTIME_THREAD_BUSY','仍有正在提交的写入，暂不能强制重启。');
    const server=this.server;if(reload)this.reloadStop=server;else this.updating=true;
    for(const state of this.states.values())state.titleGeneration?.controller.abort();
    if(server){
      await Promise.all(report.sessions.filter(session=>session.turnId).map(async session=>{
        try{await server.request('turn/interrupt',{threadId:session.threadId,turnId:session.turnId},1000);}
        catch{this.options.diagnostic?.({event:'restart_interrupt',threadId:session.threadId,outcome:'unconfirmed'});}
      }));
      if(this.server===server)await this.closeIdleServer(true,true);
      else await this.shutdownServer(server,true);
    }
  }

  prepareMaintenanceAfterNativeExit(){
    const shutdown=this.shutdownState;
    if(shutdown&&!shutdown.exited||this.server&&shutdown?.server!==this.server||this.starting||this.hasMaintenanceWrites()||this.reads||this.inFlight||
      [...this.states.values()].some(state=>state.externalWriter||state.reserved||state.activeTurnId||state.pending.size||
        state.unconfirmedStart||state.recoverOnIdle||state.releasePromise||state.nameWrite||state.titleGeneration||['active','systemError'].includes(state.nativeStatus?.type))){
      throw runtimeError(409,'RUNTIME_THREAD_BUSY','The ended native process still has unverified Web-owned work.');
    }
    this.updating=true;
  }

  reloadModels(selection:RestartSelection={}):Promise<any>{
    this.maintenanceFence?.();
    if(this.reloading)return this.reloading;
    const operation=async()=>{
      const scope=await this.authorizeRestart(selection);
      if(scope)await this.prepareRestart(scope,true);
      else{
        this.assertIdle(true);
        if(this.server&&!await this.closeIdleServer(true))throw runtimeError(409,'RUNTIME_THREAD_BUSY','仍有活动任务或正在提交写入，请稍后重启。');
      }
      return this.models(true);
    };
    return this.reloading=operation().finally(()=>{this.reloading=undefined;});
  }

  async models(refresh=false,allowStale=false):Promise<ModelList&{stale?:boolean}>{
    const ready=this.getServer(),startingRevision=this.modelRevision,passive=!!this.backgroundContext.getStore();
    let server:AppServer;
    try{server=await ready;}catch(error){
      if(startingRevision===this.modelRevision&&!this.closed&&isObject(error)&&!modelReadBlockers.has(error.code))this.modelReadFailed(error);
      throw error;
    }
    const epoch=this.epoch,revision=this.modelRevision;
    const fence=()=>{
      if(epoch!==this.epoch||revision!==this.modelRevision||server!==this.server||this.stopping||this.closed)throw runtimeError(409,'RUNTIME_MODEL_CONTEXT_CHANGED','The native model context changed during the read');
    };
    fence();
    const cached=this.modelCatalog?.epoch===epoch?this.modelCatalog:undefined;
    if(!refresh&&cached&&!this.modelFailure&&Date.now()-cached.readAt<5*60_000)return {data:structuredClone(cached.data),nextCursor:null};
    const active=this.modelLoading;
    let loading:Promise<ModelList>;
    if(active?.epoch===epoch&&active.revision===revision){
      if(!refresh||active.refresh||passive)loading=active.promise;
      else loading=active.followup??=active.promise.catch(()=>{}).then(()=>{fence();return this.models(true);});
    }else{
      this.reads++;
      const promise=this.loadModels(fence).then(result=>{
        fence();this.modelCatalog={epoch,readAt:Date.now(),data:structuredClone(result.data)};this.modelFailure=undefined;this.publishModels();return result;
      },error=>{
        fence();if(!isObject(error)||error.code!=='RUNTIME_BACKGROUND_DEFERRED')this.modelReadFailed(error);throw error;
      }).finally(()=>{this.reads--;this.scheduleIdle();if(this.modelLoading?.promise===promise)this.modelLoading=undefined;});
      this.modelLoading={epoch,revision,refresh,promise};loading=promise;
    }
    try{const result=await loading;fence();return structuredClone(result);}
    catch(error){fence();if(allowStale&&!refresh&&cached)return {data:structuredClone(cached.data),nextCursor:null,stale:true};throw error;}
  }

  private async loadModels(guard?:()=>void): Promise<ModelList> {
    const data: any[] = [];
    const cursors = new Set<string>();
    let cursor: string | null = null;
    do {
      const result: any = await this.call('model/list', { cursor, includeHidden: true },false,false,undefined,undefined,guard);
      guard?.();
      if (!Array.isArray(result?.data) || !result.data.every((m:unknown) => isObject(m) && typeof m.model === 'string' && m.model.trim()))
        throw runtimeError(503, 'RUNTIME_UNAVAILABLE', 'Native model catalog is unavailable');
      data.push(...result.data.map((m: any) => {
        const serviceTiers=Array.isArray(m.serviceTiers)?m.serviceTiers.filter((t:any)=>isObject(t)&&typeof t.id==='string'&&t.id.length>0&&t.id.length<=120&&typeof t.name==='string'&&typeof t.description==='string').map((t:any)=>({id:t.id,name:t.name,description:t.description})):[];
        const defaultServiceTier=typeof m.defaultServiceTier==='string'&&(m.defaultServiceTier==='default'||serviceTiers.some((t:any)=>t.id===m.defaultServiceTier))?m.defaultServiceTier:null;
        return { id: m.id, model: m.model, displayName: m.displayName, description: m.description, hidden: m.hidden, supportedReasoningEfforts: m.supportedReasoningEfforts, defaultReasoningEffort: m.defaultReasoningEffort, inputModalities: m.inputModalities, isDefault: m.isDefault,serviceTiers,defaultServiceTier };
      }));
      cursor = result.nextCursor ?? null;
      if (cursor !== null && (typeof cursor !== 'string' || !cursor || cursors.has(cursor))) throw runtimeError(503, 'RUNTIME_UNAVAILABLE', 'Invalid model pagination');
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return { data, nextCursor: null };
  }

  private async readModelConfig(cwd:string,includeLayers:boolean){
    const pending=this.call<any>('config/read',{cwd,includeLayers},false,true);
    const epoch=this.epoch,revision=this.modelRevision,sequence=++this.modelConfigSequence;
    const read=await pending;
    if(isObject(read?.config)&&epoch===this.epoch&&revision===this.modelRevision){
      const fingerprint=(config:any)=>createHash('sha256').update(JSON.stringify([config.model_provider,config.model_providers?.[config.model_provider],config.model_catalog_json,config.profile,config.model,config.model_reasoning_effort,config.service_tier])).digest('hex');
      const user=includeLayers?baseUserLayer(read):null;
      const contexts:Array<[string,string]>=[['cwd:'+directoryKey(cwd),fingerprint(read.config)]];
      if(user)contexts.push(['user:'+directoryKey(user.name.file),fingerprint(user.config)]);
      let changed=false;
      for(const [key,value] of contexts){
        const previous=this.modelConfigs.get(key);if(previous&&previous.sequence>sequence)continue;
        changed||=!!previous&&previous.fingerprint!==value;
        this.modelConfigs.delete(key);this.modelConfigs.set(key,{sequence,fingerprint:value});
      }
      while(this.modelConfigs.size>32)this.modelConfigs.delete(this.modelConfigs.keys().next().value!);
      if(changed)this.invalidateModels();
    }
    return read;
  }

  private async permissionCatalog(cwd: string,includeLayers=false) {
    this.requireString(cwd, 'cwd');
    const [read, requirements] = await Promise.all([this.readModelConfig(cwd,includeLayers), this.call<any>('configRequirements/read', {})]);
    if (!isObject(read?.config) || !isObject(requirements) || !hasOwn(requirements, 'requirements')) throw runtimeError(503, 'RUNTIME_PERMISSION_UNAVAILABLE', 'Native permission configuration is unavailable');
    const layer=includeLayers?baseUserLayer(read):null;
    return { ...permissionChoices(cwd, read.config, requirements.requirements, this.initializeInfo?.platformFamily),
      nativeConfig:read.config,nativeLayers:read.layers,nativeRequirements:requirements.requirements,
      userVersion:layer&&layer.disabledReason==null&&layer.disabled_reason==null&&read.config.profile==null?layer.version:null,
      model: typeof read.config.model === 'string' ? read.config.model : null,
      effort: typeof read.config.model_reasoning_effort === 'string' ? read.config.model_reasoning_effort : null };
  }

  private harnessThreadConfig(catalog:Awaited<ReturnType<Runtime['permissionCatalog']>>,gateway?:{url:string;token:string}) {
    const {nativeConfig,nativeLayers,nativeRequirements}=catalog;
    const servers=nativeConfig.mcp_servers;
    const overridesIsolation=(features:any)=>isObject(features)&&isolatedFeatures.some(feature=>hasOwn(features,feature)&&features[feature]!==false);
    if ((servers!=null&&!isObject(servers))||!Array.isArray(nativeLayers)) throw unverifiedHarness('The native configuration layers or MCP registry could not be read.');
    if (gateway && servers && hasOwn(servers,harnessServer)) throw unverifiedHarness('The reserved Harness MCP name is already defined in native configuration.');
    if (nativeRequirements?.hooks!=null || nativeRequirements?.mcpServers!=null || overridesIsolation(nativeRequirements?.featureRequirements)) {
      throw unverifiedHarness('Managed native requirements prevent isolated Harness capabilities.');
    }
    for (const layer of nativeLayers) {
      if (!['legacyManagedConfigTomlFromFile','legacyManagedConfigTomlFromMdm'].includes(layer?.name?.type) || layer.disabledReason!=null || layer.disabled_reason!=null) continue;
      if (layer.config?.mcp_servers!=null || overridesIsolation(layer.config?.features)) {
        throw unverifiedHarness('A higher-priority native configuration layer controls Harness capabilities.');
      }
    }
    // Native config merges tables recursively. Disable each inherited MCP name explicitly.
    return {
      features:Object.fromEntries(isolatedFeatures.map(feature=>[feature,false])),
      mcp_servers:{...Object.fromEntries(Object.keys(servers??{}).map(name=>[name,{enabled:false}])),
        ...(gateway?{[harnessServer]:{url:gateway.url,http_headers:{Authorization:`Bearer ${gateway.token}`},required:true}}:{})},
    };
  }

  private async verifyHarnessCapabilities(threadId:string,gateway:boolean,epoch:string,expectedTools?:readonly string[]) {
    const inventory=async<T>(method:string,extra:Record<string,unknown>)=>{
      const entries:T[]=[], seen=new Set<string>(), deadline=Date.now()+10_000;
      let cursor:string|null=null;
      do {
        if (seen.size>=8 || Date.now()>=deadline || epoch!==this.epoch) throw Error('Incomplete capability inventory');
        const page:NativeInventoryPage<T>=await this.call<NativeInventoryPage<T>>(method,{threadId,limit:200,cursor,...extra},false,false,Math.max(1,deadline-Date.now()));
        if(!Array.isArray(page?.data) || (page.nextCursor!==null && (typeof page.nextCursor!=='string'||!page.nextCursor||seen.has(page.nextCursor)))) throw Error('Invalid capability inventory');
        entries.push(...page.data);
        cursor=page.nextCursor;
        if(cursor)seen.add(cursor);
      } while(cursor);
      return entries;
    };
    let features:NativeFeatureEntry[],servers:NativeMcpEntry[];
    try {
      [features,servers]=await Promise.all([
        inventory<NativeFeatureEntry>('experimentalFeature/list',{}),
        inventory<NativeMcpEntry>('mcpServerStatus/list',{detail:'toolsAndAuthOnly'}),
      ]);
    } catch {throw unverifiedHarness('The native App Server could not confirm this thread’s complete effective capability inventory.');}
    if (epoch!==this.epoch) throw unverifiedHarness('The native environment changed during capability verification.');
    if (isolatedFeatures.some(feature=>features.filter(entry=>entry?.name===feature).length!==1||features.find(entry=>entry?.name===feature)?.enabled!==false)) {
      throw unverifiedHarness('The native thread did not confirm Apps, plugins, and hooks are disabled.');
    }
    const grants=servers.filter(entry=>entry?.name===harnessServer);
    if (grants.length!==(gateway?1:0) || (gateway && (grants[0]?.runtimeStatus!=='connected'||!isObject(grants[0]?.tools) || grants[0]?.toolsError!=null || !Object.keys(grants[0].tools).length))
      || servers.some(entry=>entry?.name!==harnessServer && (entry?.runtimeStatus!=='disabled' || !isObject(entry?.tools) || Object.keys(entry.tools).length))) {
      throw unverifiedHarness('The native thread did not confirm an MCP inventory limited to its assigned Harness gateway.');
    }
    if (expectedTools && !isDeepStrictEqual(Object.keys(grants[0]?.tools??{}).sort(),[...expectedTools].sort())) {
      throw unverifiedHarness('The native thread did not confirm the projected Harness tools.');
    }
  }

  private async verifyHarnessSkills(cwd:string,skills:readonly {name:string;digest:string}[],epoch:string) {
    try {
      const result = await this.call<any>('skills/list',{cwds:[cwd],forceReload:true},false,false,10_000);
      const groups = result?.data?.filter((group:any)=>typeof group?.cwd==='string'&&directoryKey(group.cwd)===directoryKey(cwd));
      if (groups?.length!==1 || !Array.isArray(groups[0].skills)) throw Error('Skill inventory unavailable');
      for (const {name,digest} of skills) {
        if (!/^[a-z0-9][a-z0-9_-]{0,79}$/i.test(name)) throw Error('Invalid skill identity');
        const parts=['.agents','skills',name,'SKILL.md'];
        const path=directoryKey(join(cwd,...parts));
        const returned=groups[0].skills.filter((skill:any)=>typeof skill?.path==='string'&&directoryKey(skill.path)===path);
        if (returned.length!==1 || returned[0].enabled!==true || sha256(await projectFile(cwd,parts,24*1024))!==digest) {
          throw Error('Native skill identity or bytes changed');
        }
      }
      if (epoch!==this.epoch) throw Error('Native skill inventory changed');
    } catch { throw unverifiedHarness('The native App Server could not confirm the projected skills.'); }
  }

  async permissionModes(cwd: string,{includeWriteCeilings=false}={}) {
    const { modes, current, model, effort,userVersion,nativeConfig,nativeRequirements } = await this.permissionCatalog(cwd,true);
    return {modes,current,model,effort,userVersion,...(includeWriteCeilings&&{
      writeCeilings:fixedConversationWriteCeilings.filter(mode=>fixedConversationPolicy(cwd,mode,nativeConfig,nativeRequirements,this.initializeInfo?.platformFamily)),
    })};
  }

  private settingsPeer(beforeWrite?:()=>void){
    return {
      request:(method:string,params:any)=>{
        if(method==='config/read')return this.readModelConfig(params.cwd,params.includeLayers);
        return this.call<any>(method,params,false,true,undefined,undefined,method==='config/batchWrite'?beforeWrite:undefined);
      },
      models:()=>this.models(),
      platform:()=>this.initializeInfo?.platformFamily,
    };
  }

  async configurationHome():Promise<string|null>{
    this.reads++;
    try{
      const server=await this.getServer();
      if(this.server!==server||this.closed)throw runtimeError(503,'RUNTIME_UNAVAILABLE','当前原生进程不可用。');
      const home=this.initializeInfo?.codexHome;
      return typeof home==='string'&&isAbsolute(home)?resolve(home):null;
    }finally{this.reads--;this.scheduleIdle();}
  }

  async readSettings(cwd:string){
    this.requireString(cwd,'cwd');this.reads++;
    try{return await readSettings(this.settingsPeer(),cwd);}finally{this.reads--;this.scheduleIdle();}
  }

  async installedPlugins(cwd?:string):Promise<InstalledPluginsSnapshot>{
    if(cwd!==undefined)this.requireString(cwd,'cwd');
    return readInstalledPlugins(this.settingsPeer(),cwd);
  }

  private extensionWriting=false;
  private extensionCatalog=new ExtensionService({peer:cwd=>this.extensionPeer(cwd),epoch:()=>this.epoch,normalize:directoryKey});
  private async extensionPeer(cwd:string){
    const home=await this.configurationHome();
    if(!home)throw runtimeError(503,'EXTENSION_HOST_UNAVAILABLE','无法核实原生配置目录。');
    const context={home,epoch:this.epoch,accountRevision:this.harnessAccountRevision};this.assertProjectContext(context);
    return {home,request:async(method:string,params:any)=>{
      this.assertProjectContext(context);
      return this.call<any>(method,params,false,true,undefined,context);
    },cli:async(args:string[])=>{
      this.assertProjectContext(context);
      const result=await runExtensionCli({executable:this.options.executable,home,cwd},args);
      this.assertProjectContext(context);return result;
    }};
  }
  async extensions(cwd:string,options:{section?:ExtensionSection;refresh?:boolean;key?:string}={}){
    this.requireString(cwd,'cwd');this.reads++;
    try{return await this.extensionCatalog.read(cwd,options);}finally{this.reads--;this.scheduleIdle();}
  }
  async searchExtensions(cwd:string,input:{query:string;cursor?:string;refresh?:boolean}){
    this.requireString(cwd,'cwd');this.reads++;
    try{return await this.extensionCatalog.search(cwd,input);}finally{this.reads--;this.scheduleIdle();}
  }
  async changeExtension(cwd:string,input:ExtensionMutation){
    this.maintenanceFence?.();
    this.requireString(cwd,'cwd');
    if(this.extensionWriting)throw runtimeError(409,'EXTENSION_BUSY','另一项扩展操作仍在进行，请等待并刷新。');
    this.extensionWriting=true;this.reads++;this.noteActivity();this.writes++;
    try{return await this.extensionCatalog.change(cwd,input);}finally{this.extensionWriting=false;this.reads--;this.writes--;this.scheduleIdle();}
  }

  async writeSettings(cwd:string,input:SettingsWriteInput,guard?:()=>void){
    this.maintenanceFence?.();
    this.requireString(cwd,'cwd');this.reads++;this.noteActivity();this.writes++;
    this.settingsWrites++;this.settingsRevision++;
    try{return await writeSettings(this.settingsPeer(guard),cwd,input);}finally{this.settingsWrites--;this.reads--;this.writes--;this.scheduleIdle();}
  }

  async saveModelDefaults(cwd: string, selectedModel: string, selectedEffort?: string, expectedVersion?:string,guard?:()=>void) {
    this.maintenanceFence?.();
    this.requireString(cwd, 'cwd');
    this.requireString(selectedModel, 'model');
    this.noteActivity();this.writes++;
    try{
    const model = (await this.models()).data.find(entry => entry.model === selectedModel);
    if (!model) throw runtimeError(400, 'RUNTIME_INVALID_MODEL', 'Selected model is unavailable');
    const effort = selectedEffort ?? model.defaultReasoningEffort;
    if (typeof effort !== 'string' || !model.supportedReasoningEfforts?.some((entry: any) => entry.reasoningEffort === effort))
      throw runtimeError(400, 'RUNTIME_INVALID_EFFORT', 'Reasoning effort is not supported by this model');
    const values={model:selectedModel,model_reasoning_effort:effort};
    const snapshot=await this.writeSettings(cwd,{expectedVersion:expectedVersion!,values},guard)
      .then(result=>result.snapshot,async error=>{
        if(error.code!=='SETTINGS_CONFLICT')throw error;
        // Starting a task can change unrelated config. Confirm both user values without retrying a stale write.
        const current=await this.readSettings(cwd);
        guard?.();
        if(current.fields.model.userValue!==selectedModel||current.fields.model_reasoning_effort.userValue!==effort)throw error;
        return current;
      });
    return { model: selectedModel, effort, effectiveModel: snapshot.fields.model.effectiveValue, effectiveEffort: snapshot.fields.model_reasoning_effort.effectiveValue };
    }finally{this.writes--;this.scheduleIdle();}
  }

  private async resolvePermissions(mode: PermissionMode | undefined, cwd: string, previous?: PermissionPolicy, checked?:Awaited<ReturnType<Runtime['permissionCatalog']>>): Promise<PermissionPolicy | undefined> {
    if (mode === undefined) return previous;
    if (!['ask', 'auto-review', 'full-access', 'custom'].includes(mode)) throw runtimeError(400, 'RUNTIME_INVALID_INPUT', 'Invalid permission mode');
    const catalog = checked ?? await this.permissionCatalog(cwd);
    const choice = catalog.modes.find(m => m.id === mode)!;
    if (!choice.available) throw runtimeError(409, 'RUNTIME_PERMISSION_UNAVAILABLE', choice.reason!);
    return { ...catalog.policies[mode], mode };
  }

  private async readOnlyHarnessPermissions(cwd:string,checked?:Awaited<ReturnType<Runtime['permissionCatalog']>>) {
    const {nativeConfig,nativeRequirements}=checked??await this.permissionCatalog(cwd);
    const policy=harnessReadOnlyPolicy(nativeConfig,nativeRequirements,this.initializeInfo?.platformFamily);
    if (!policy) throw unverifiedHarness('Native requirements do not permit the required read-only Harness sandbox.');
    return policy;
  }

  async verifyConversationWriteCeiling(cwd:string,mode:FixedConversationWriteCeiling){
    await this.conversationWritePolicy({cwd,mode});
  }

  private async conversationWritePolicy({cwd,mode}:NativeConversationCeiling){
    const epoch=this.epoch,revision=this.settingsRevision;
    const current=()=>{
      if(epoch!==this.epoch||revision!==this.settingsRevision||this.settingsWrites)throw unverifiedWriteCeiling();
    };
    current();
    const [catalog,actualPath]=await Promise.all([
      this.permissionCatalog(cwd).catch(()=>undefined),realpath(cwd).catch(()=>undefined),
    ]);
    current();
    if(!catalog||!actualPath||directoryKey(actualPath)!==directoryKey(cwd))throw unverifiedWriteCeiling();
    const policy=fixedConversationPolicy(cwd,mode,catalog.nativeConfig,catalog.nativeRequirements,this.initializeInfo?.platformFamily);
    if(!policy)throw unverifiedWriteCeiling();
    return {policy,current};
  }

  private async recheckWriteCeiling(threadId:string,ceiling:NativeConversationCeiling,expected:PermissionPolicy){
    const [fixed,{thread}]=await Promise.all([
      this.conversationWritePolicy(ceiling),this.call<any>('thread/read',{threadId,includeTurns:false}),
    ]);
    if(!isDeepStrictEqual(fixed.policy,expected)||typeof thread.cwd!=='string'||directoryKey(thread.cwd)!==directoryKey(ceiling.cwd)
      ||(thread.projectId??undefined)!==ceiling.projectId||thread.status?.type!=='idle'||thread.ephemeral||isSubagentThread(thread))throw unverifiedWriteCeiling();
    return fixed.current;
  }

  private verifyConversationPermissions(result:any,policy:PermissionPolicy|undefined,cwd:string,fixed:boolean){
    try{return this.verifyPermissions(result,policy,cwd);}
    catch(error){if(fixed)throw unverifiedWriteCeiling();throw error;}
  }

  private validateTurnInput(input: TurnOptions): void {
    if (input.model !== undefined) this.requireString(input.model,'model');
    if (input.effort !== undefined && (typeof input.effort !== 'string' || !input.effort)) throw runtimeError(400, 'RUNTIME_INVALID_EFFORT', 'Invalid reasoning effort');
    if (input.nativeInput !== undefined && (!Array.isArray(input.nativeInput) || input.nativeInput.some(item => !isObject(item) || (item.type !== 'localImage' && item.type !== 'text') || (item.type === 'localImage' ? typeof item.path !== 'string' || !item.path : typeof item.text !== 'string' || !Array.isArray(item.text_elements) || item.text_elements.length)))) throw runtimeError(400, 'RUNTIME_INVALID_INPUT', 'Invalid controlled attachment input');
  }

  async rename(threadId: string, name: string): Promise<any> {
    this.requireString(threadId, 'threadId');
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 120) throw runtimeError(400, 'RUNTIME_INVALID_INPUT', 'Name must contain 1 to 120 characters');
    const state=this.state(threadId);
    state.maintenanceOnly=false;
    state.nameRevision=(state.nameRevision??0)+1;
    state.titleGeneration?.controller.abort();
    return this.queueName(state,()=>this.writeName(threadId,name.trim()));
  }

  private queueName(state:ThreadState,operation:()=>Promise<any>):Promise<any>{
    const next=(state.nameWrite??Promise.resolve()).catch(()=>{}).then(operation);
    state.nameWrite=next;
    void next.finally(()=>{if(state.nameWrite===next)state.nameWrite=undefined;}).catch(()=>{});
    return next;
  }

  private async writeName(threadId:string,name:string):Promise<any>{
    try{await this.mutation('thread/name/set',{threadId,name});}
    catch(error){
      if(this.mapError(error).code!=='RUNTIME_RESULT_UNKNOWN')throw error;
      const read=await this.call<any>('thread/read',{threadId,includeTurns:false});
      if(read.thread.name!==name)throw error;
    }
    const state=this.state(threadId);if(state.nativeName!==name){state.nativeName=name;this.change(threadId,'name',{thread:{name}});}
    return {threadId,name};
  }

  private startTitleGeneration(threadId:string,prompt:string,provider:string,source:string,state:ThreadState):void {
    if(typeof provider!=='string'||!SOURCE_KINDS.includes(source))return;
    const model=progressModel,effort=progressEffort,cwd=state.cwd!;
    const controller=new AbortController(),epoch=this.epoch,revision=state.nameRevision??0;
    const generation={controller,promise:Promise.resolve()};
    state.titleGeneration=generation;
    this.change(threadId,'title');
    generation.promise=(async()=>{
      const server=await this.getServer();
      const title=await generateNativeTitle(server,{cwd,model,provider,effort,prompt,source},controller.signal,id=>this.temporaryThreads.add(id),this.temporaryThreads);
      if(!title||controller.signal.aborted)return;
      await this.queueName(state,async()=>{
        const writable=()=>!controller.signal.aborted&&!this.closed&&this.epoch===epoch&&state.loaded&&!state.released&&!state.releaseRequested&&!state.releasePromise&&(state.nameRevision??0)===revision&&!state.nativeName;
        if(!writable())return;
        const read=await this.call<any>('thread/read',{threadId,includeTurns:false});
        if(read.thread.name){state.nativeName=read.thread.name;this.change(threadId,'name',{thread:{name:read.thread.name}});return;}
        if(writable())await this.writeName(threadId,title);
      });
    })().catch(()=>{}).finally(()=>{
      if(state.titleGeneration===generation)state.titleGeneration=undefined;
      this.change(threadId,'title');this.scheduleIdle();
    });
  }

  async accountIdentity(): Promise<{identity:string;quotaAccountId?:string;resetProtocol:boolean}> {
    const result=await this.call<any>('account/read',{refreshToken:false});
    const account=result?.account, routing=result?.workspaceRouting;
    const resetProtocol=account?.type==='chatgpt';
    if(resetProtocol && [account.email,routing?.chatgptAccountId,routing?.backendOrigin].every(value=>typeof value==='string'&&value.trim())){
      const scope=[account.type,account.email,routing.chatgptAccountId,routing.backendOrigin,account.planType];
      return {identity:createHash('sha256').update(JSON.stringify(scope)).digest('hex'),
        quotaAccountId:createHash('sha256').update(routing.chatgptAccountId).digest('hex'),resetProtocol};
    }
    return {identity:createHash('sha256').update(JSON.stringify(account??null)+'|'+this.epoch).digest('hex'),resetProtocol};
  }

  private stableConversationAccount(result:any){
    const account=result?.account,routing=result?.workspaceRouting;
    const proof=[result?.userId,routing?.chatgptAccountId,routing?.backendOrigin];
    return account?.type==='chatgpt'&&proof.every(value=>typeof value==='string'&&value.trim())
      ?'account-v2:'+createHash('sha256').update(JSON.stringify(proof)).digest('hex')
      :undefined;
  }

  async conversationAccount(){
    await this.getServer();
    const epoch=this.epoch;
    let revision=this.harnessAccountRevision;
    const current=()=>epoch===this.epoch&&revision===this.harnessAccountRevision;
    const readIdentity=async()=>this.stableConversationAccount(await this.call<any>('account/read',{refreshToken:false}));
    const identity=await readIdentity();
    if(!current()){
      const changed=()=>runtimeError(409,'CONVERSATION_BINDING_CHANGED','The Codex login changed while verifying the conversation.');
      if(epoch!==this.epoch||!identity)throw changed();
      // A cold app-server can announce its existing login during the first account/read.
      revision=this.harnessAccountRevision;
      if(await readIdentity()!==identity||!current())throw changed();
    }
    return {identity,current};
  }

  async conversationAttentionAccount(){
    const server=this.server,scope=this.currentConversationScope(),revision=this.harnessAccountRevision;
    const current=()=>this.isRunning()&&this.server===server&&this.currentConversationScope()===scope&&this.harnessAccountRevision===revision;
    if(!server||!scope||!current())return;
    const reply=await server.request('account/read',{refreshToken:false},2500).catch(()=>undefined);
    const identity=this.stableConversationAccount(reply);
    if(identity&&current())return {scope,identity,current};
  }

  // Lightweight projection of an already observed thread. Never start or resume a session here.
  activityHeader(threadId:string){
    const state=this.states.get(threadId);
    if(!state||state.harnessManaged||this.temporaryThreads.has(threadId))return;
    const title=state.nativeName!==undefined?state.nativeName:state.syncHeader?.name??state.activityName;
    return {title,cwd:state.cwd??state.syncHeader?.cwd??state.activityCwd,
      phase:this.phase(state),turnId:state.activeTurnId,scope:this.currentConversationScope(),
      visibility:state.subagent===true?'child' as const:state.subagent===false?'user' as const:'unverified' as const,
      parentThreadId:state.activityParent,branch:state.activityBranch,archived:this.archivedConversationIds.has(threadId)};
  }

  async verifyActivityThread(threadId:string){
    const server=this.server,scope=this.currentConversationScope(),revision=this.harnessAccountRevision;
    if(!server||!scope||!this.isRunning())return;
    const result=await server.request<any>('thread/read',{threadId,includeTurns:false},2500);
    if(server!==this.server||scope!==this.currentConversationScope()||revision!==this.harnessAccountRevision||
      !isObject(result?.thread)||result.thread.id!==threadId)return;
    this.rememberThreadSource(result.thread);
    const archived=this.conversationArchiveObservation(result.thread);
    if(archived!==undefined)this.rememberConversationArchive(threadId,archived);
    return this.activityHeader(threadId);
  }

  async activityHistory(before:number,proof:NonNullable<Awaited<ReturnType<Runtime['conversationAttentionAccount']>>>) {
    const server=this.server;
    if(!server||!proof.current())return;
    const rows:{thread:any;turn?:any}[]=[];
    const known=new Set<string>();
    let complete=false,cursor:string|null=null;
    let missingEvidence=false;
    this.reads++;
    try{
      const login:any=await server.request('account/read',{refreshToken:false},2500);
      const scope=proof.scope;
      if(!proof.current()||this.stableConversationAccount(login)!==proof.identity||!scope)return;
      for(let page=0;page<4&&proof.current();page++){
        const result:any=await server.request('thread/list',{cursor,limit:48,sourceKinds:SOURCE_KINDS,sortKey:'recency_at',
          sortDirection:'desc',archived:false,useStateDbOnly:true,currentAccountOnly:true},2500);
        if(!proof.current()||!Array.isArray(result?.data))return;
        const threads=result.data.filter((thread:any)=>typeof thread?.id==='string'&&userThreadSource(thread)&&
          !this.temporaryThreads.has(thread.id)&&!this.states.get(thread.id)?.harnessManaged);
        for(const thread of threads)known.add(thread.id);
        const recent=threads.filter((thread:any)=>thread.status?.type==='active'||Number(thread.recencyAt??thread.updatedAt)*1000>=before);
        for(let offset=0;offset<recent.length&&proof.current();offset+=6){
          const chunk=recent.slice(offset,offset+6);
          const entries=await Promise.all(chunk.map(async(thread:any)=>{
            const creator=await this.legacyRolloutCreator(thread,scope,false,login.userId,login.workspaceRouting.chatgptAccountId);
            if(creator!=='current'){
              if(creator==='different')known.delete(thread.id);
              else missingEvidence=true;
              return;
            }
            if(!proof.current())return;
            const page:any=await server.request('thread/turns/list',{threadId:thread.id,limit:1,sortDirection:'desc',itemsView:'notLoaded'},2500).catch(()=>undefined);
            if(!Array.isArray(page?.data))missingEvidence=true;
            return {thread,turn:page?.data?.[0]};
          }));
          for(const entry of entries)if(entry)rows.push(entry);
        }
        const next=typeof result.nextCursor==='string'&&result.nextCursor?result.nextCursor:null;
        if(!next||result.data.some((thread:any)=>Number(thread.recencyAt??thread.updatedAt)*1000<before)){complete=true;break;}
        if(next===cursor)break;
        cursor=next;
      }
      const confirmed=await server.request('account/read',{refreshToken:false},2500);
      return proof.current()&&this.stableConversationAccount(confirmed)===proof.identity?{rows,known,complete:complete&&!missingEvidence}:undefined;
    }finally{this.reads--;this.scheduleIdle();}
  }

  async summarizeActivity(cwd:string,prompt:string,evidenceCount:number,signal:AbortSignal){
    if(signal.aborted)return null;
    this.reads++;
    try{
      const server=await this.getServer();
      const scope=this.currentConversationScope(),revision=this.harnessAccountRevision;
      if(signal.aborted||this.server!==server)return null;
      const result:any=await server.request('config/read',{cwd,includeLayers:false},2500);
      if(signal.aborted||this.server!==server||scope!==this.currentConversationScope()||revision!==this.harnessAccountRevision)return null;
      const provider=typeof result?.config?.model_provider==='string'&&result.config.model_provider?result.config.model_provider:'openai';
      const mcpServers=isObject(result?.config?.mcp_servers)?Object.keys(result.config.mcp_servers):[];
      const output=await generateNativeProjectSummary(server,{cwd,model:progressModel,provider,effort:progressEffort,prompt,source:'appServer',mcpServers},
        evidenceCount,signal,id=>this.temporaryThreads.add(id),this.temporaryThreads);
      return !signal.aborted&&this.server===server&&scope===this.currentConversationScope()&&revision===this.harnessAccountRevision?output:null;
    }finally{this.reads--;this.scheduleIdle();}
  }

  activityGenerationReady(){return !this.closed&&!this.stopping&&!this.shutdownState&&!this.writes&&!this.startingRequests.size;}

  conversationAttention(){
    const items:NativeConversationAttention[]=[];
    if(!this.isRunning()||!this.currentConversationScope())return {items,coverage:'unavailable' as const};
    let unverified=false;
    for(const request of this.nativeRequests.values()){
      const state=this.states.get(request.threadId);
      if(!state||state.harnessManaged||state.subagent||request.answered||request.epoch!==this.epoch)continue;
      const proof=this.attentionProofs.get(request);
      if(proof?.current())items.push(proof);
      else unverified=true;
    }
    return {items,coverage:unverified?'limited' as const:'observed' as const};
  }

  private async proveAttention(server:AppServer,state:ThreadState,pending:PendingRequest,kind:'approval'|'input'){
    if(state.harnessManaged||state.subagent||!this.currentConversationScope()||!this.isRunning())return;
    const {threadId,turnId,requestId}=pending,identityRevision=state.identityRevision;
    try{
      const [account,result]=await Promise.all([
        this.conversationAttentionAccount(),
        server.request<any>('thread/read',{threadId,includeTurns:false},2500),
      ]);
      const thread=result?.thread;
      if(!account||thread?.id!==threadId||typeof thread.cwd!=='string'||!isAbsolute(thread.cwd)||thread.ephemeral)return;
      this.requireUserThread(thread);
      const current=()=>account.current()&&state.activeTurnId===turnId&&state.pending.get(requestId)===pending&&
        state.identityRevision===identityRevision&&(!state.cwd||directoryKey(state.cwd)===directoryKey(thread.cwd))&&
        !pending.answered&&!state.released&&!this.conversationArchived(thread);
      if(!current())return;
      const proof={threadId,turnId,requestId,kind,cwd:thread.cwd,scope:account.scope,account:account.identity,current};
      this.attentionProofs.set(pending,proof);
      this.emit('conversationAttentionObserved',proof);
    }catch{}
  }

  conversationModelRoute(threadId:string,turnId:string){
    return this.states.get(threadId)?.conversationModelRoutes?.get(turnId);
  }

  readAccountUsage():Promise<any>{return this.call('account/rateLimits/read',{});}

  async consumeAccountReset(input:{creditId:string;idempotencyKey:string},accountId:string):Promise<any>{
    this.maintenanceFence?.();
    this.inFlight++;this.noteActivity();this.writes++;
    try {
      const server=await this.getServer();
      const usage=await server.request<any>('account/rateLimits/read',{});
      if(typeof usage?.accountId!=='string'||!usage.accountId||createHash('sha256').update(usage.accountId).digest('hex')!==accountId||server!==this.server)throw runtimeError(409,'RUNTIME_ACCOUNT_CHANGED','账户已变化，请重新读取用量。');
      try {return await server.request('account/rateLimitResetCredit/consume',input);}
      catch(error){
        if(isObject(error)&&error.code===-32601)throw runtimeError(409,'RUNTIME_ACCOUNT_UNSUPPORTED','当前 Codex 未提供重置接口，请升级 CLI 后重试。');
        throw runtimeError(504,'RUNTIME_RESULT_UNKNOWN','重置结果待核实，请使用原操作标识重试。');
      }
    } catch(error){throw this.mapError(error);}
    finally {this.inFlight--;this.writes--;this.scheduleIdle();}
  }

  async archive(threadId:string,archived=true,beforeSend?:()=>void):Promise<any>{
    this.requireString(threadId,'threadId');
    if(archived)await this.open(threadId);
    else if(beforeSend&&(await this.threadHeaderRead(threadId)).status?.type==='active')throw runtimeError(409,'RUNTIME_THREAD_CONFLICT','Thread is active in another client');
    const state=this.state(threadId);
    state.maintenanceOnly=false;
    if(state.reserved||state.activeTurnId||state.pending.size||state.releasePromise||(archived&&this.phase(state)!=='IDLE'))throw runtimeError(409,'RUNTIME_THREAD_BUSY','会话仍被占用，请先结束任务或在其他应用中关闭。');
    this.noteActivity();state.reserved=true;
    try{
      const receipt=await this.mutation<any>(archived?'thread/archive':'thread/unarchive',{threadId},undefined,undefined,beforeSend);
      if(!isObject(receipt)||(!archived&&(!isObject(receipt.thread)||receipt.thread.id!==threadId))){
        throw runtimeError(504,'RUNTIME_RESULT_UNKNOWN','Codex did not confirm the archive change.');
      }
      this.rememberConversationArchive(threadId,archived);
      this.invalidateForkHeader(threadId);
      state.loaded=false;state.released=true;state.handoffReady=true;state.releaseRequested=false;state.releaseError=undefined;state.externalWriter=false;state.error=undefined;state.recoverOnIdle=false;state.nativeStatus={type:'notLoaded'};this.clearLiveState(state);
      return {threadId,archived};
    }finally{state.reserved=false;this.change(threadId,'archive');this.scheduleIdle();}
  }

  private verifiedConversationConfiguration(state:ThreadState,input:TurnOptions,policy:PermissionPolicy):ConversationConfiguration|undefined{
    const result=state.conversationSettings;
    if(!result||!state.cwd||typeof result.cwd!=='string'||directoryKey(result.cwd)!==directoryKey(state.cwd)||
      typeof result.model!=='string'||!result.model||input.model!==undefined&&input.model!==result.model||
      input.effort!==undefined&&input.effort!==result.reasoningEffort)return;
    try{
      return {model:result.model,reasoningEffort:result.reasoningEffort,permissions:this.verifyPermissions(result,policy,state.cwd)};
    }catch{return;}
  }

  private async configureConversation(threadId:string,state:ThreadState,input:TurnOptions,policy:PermissionPolicy,guard:()=>void){
    guard();
    const prior=this.verifiedConversationConfiguration(state,input,policy);
    if(prior)return prior;
    const observation=Promise.withResolvers<ConversationConfiguration>();
    state.conversationSettingsUpdated=()=>{
      const verified=this.verifiedConversationConfiguration(state,input,policy);
      if(verified)observation.resolve(verified);
    };
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{
      await this.mutation('thread/settings/update',{
        threadId,model:input.model,effort:input.effort,approvalPolicy:policy.approvalPolicy,
        approvalsReviewer:policy.approvalsReviewer,sandboxPolicy:policy.sandbox,
      },undefined,undefined,guard);
      const verified=await Promise.race([observation.promise,new Promise<undefined>(resolve=>{
        timer=setTimeout(()=>resolve(undefined),1500).unref();
      })]);
      if(!verified||!isDeepStrictEqual(verified,this.verifiedConversationConfiguration(state,input,policy)))
        throw runtimeError(409,'RUNTIME_PERMISSION_MISMATCH','Codex did not confirm the selected model, reasoning effort and permissions.');
      return verified;
    }finally{
      clearTimeout(timer);
      state.conversationSettingsUpdated=undefined;
    }
  }

  private verifyPermissions(result: any, expected?: PermissionPolicy, cwd?: string): PermissionPolicy {
    if (!expected) {
      const approval = result?.approvalPolicy, sandbox = result?.sandbox;
      const validApproval = ['untrusted', 'on-request', 'never'].includes(approval) || (isObject(approval?.granular) && ['sandbox_approval', 'rules', 'skill_approval', 'request_permissions', 'mcp_elicitations'].every(key => typeof approval.granular[key] === 'boolean'));
      const validSandbox = sandbox?.type === 'dangerFullAccess'
        || (sandbox?.type === 'readOnly' && typeof sandbox.networkAccess === 'boolean')
        || (sandbox?.type === 'externalSandbox' && ['restricted', 'enabled'].includes(sandbox.networkAccess))
        || (sandbox?.type === 'workspaceWrite' && Array.isArray(sandbox.writableRoots) && sandbox.writableRoots.every((root: unknown) => typeof root === 'string') && ['networkAccess', 'excludeTmpdirEnvVar', 'excludeSlashTmp'].every(key => typeof sandbox[key] === 'boolean'));
      if (!validApproval || !validSandbox || !['user', 'auto_review'].includes(result?.approvalsReviewer)) throw runtimeError(503, 'RUNTIME_PERMISSION_MISMATCH', 'Native effective permissions cannot be represented by this protocol');
      return { mode: 'custom', approvalPolicy: structuredClone(approval), approvalsReviewer: result.approvalsReviewer, sandbox: structuredClone(sandbox) };
    }
    // Native workspace-write includes cwd implicitly and may omit it from writableRoots.
    const effectiveSandbox = (sandbox: any, directory: unknown) => {
      if (sandbox?.type !== 'workspaceWrite' || typeof directory !== 'string' || !isAbsolute(directory)
        || !Array.isArray(sandbox.writableRoots) || !sandbox.writableRoots.every((root: unknown) => typeof root === 'string' && isAbsolute(root))) return sandbox;
      return {...sandbox, writableRoots: [...new Set([...sandbox.writableRoots, directory].map(root => resolve(root)))].sort()};
    };
    if (!isDeepStrictEqual(result?.approvalPolicy, expected.approvalPolicy) || result?.approvalsReviewer !== expected.approvalsReviewer || !isDeepStrictEqual(effectiveSandbox(result?.sandbox, result?.cwd), effectiveSandbox(expected.sandbox, cwd))) {
      throw runtimeError(503, 'RUNTIME_PERMISSION_MISMATCH', 'Codex did not apply the selected approval and sandbox policy');
    }
    return { ...expected, sandbox: structuredClone(result.sandbox) };
  }

  private idempotent(clientRequestId: string, signature: string, operation: () => Promise<any>, requestScope?:RequestScope): Promise<any> {
    try{if(requestScope!=='creation-recovery')this.maintenanceFence?.();}
    catch(error){return Promise.reject(error);}
    this.assertConversationContext();
    if(this.isRunning())return this.idempotentInCurrentScope(clientRequestId,signature,operation,requestScope);
    const ready=this.getServer(),key=JSON.stringify([this.epoch,clientRequestId,requestScope??null,requestScope?this.harnessAccountRevision:null]);
    const pending=this.startingRequests.get(key);
    if(pending){
      // An existing startup waits on the same peer. Keep the caller's promise identity.
      void ready.catch(()=>{});
      return pending.signature===signature?pending.promise:Promise.reject(runtimeError(409,'RUNTIME_IDEMPOTENCY_CONFLICT','clientRequestId was already used for different content'));
    }
    const promise=ready.then(server=>{
      this.assertConversationContext();
      if(this.server!==server||this.shutdownState||this.stopping)throw runtimeError(503,'RUNTIME_SYNC_RESTARTED','Native process changed before the request could start.');
      return this.idempotentInCurrentScope(clientRequestId,signature,operation,requestScope);
    }).finally(()=>{if(this.startingRequests.get(key)?.promise===promise)this.startingRequests.delete(key);});
    this.startingRequests.set(key,{signature,promise});
    return promise;
  }

  private idempotentInCurrentScope(clientRequestId:string,signature:string,operation:()=>Promise<any>,requestScope?:RequestScope){
    const host=this.conversationHost,server=this.server;
    const scope=host?.server===server?host?.scope:undefined;
    const key=JSON.stringify([scope??null,scope?null:this.epoch,clientRequestId,requestScope??null,requestScope?this.harnessAccountRevision:null]);
    const old = this.requests.get(key);
    if (old) {
      if (old.signature !== signature) return Promise.reject(runtimeError(409, 'RUNTIME_IDEMPOTENCY_CONFLICT', 'clientRequestId was already used for different content'));
      return old.promise;
    }
    if (this.requests.size >= REQUEST_LIMIT) return Promise.reject(runtimeError(503, 'RUNTIME_REQUEST_CAPACITY', 'Runtime request capacity is full'));
    const current=this.conversationContext.getStore()??(()=>this.server===server&&!this.stopping&&!this.closed&&this.shutdownState?.server!==server);
    const recovery=requestScope==='creation-recovery';
    const promise=this.conversationContext.run(current,async()=>{
      if(recovery)this.reads++;
      else {this.noteActivity();this.writes++;this.listReads.clear();this.headerReads.clear();}
      try{return await operation();}
      finally{
        if(recovery)this.reads--;
        else {this.writes--;this.listReads.clear();this.headerReads.clear();}
        this.scheduleIdle();
      }
    });
    this.requests.set(key, { signature, promise });
    if(recovery){
      // Coalesce concurrent checks. An unresolved read must not hide a later native receipt.
      const forget=()=>{if(this.requests.get(key)?.promise===promise)this.requests.delete(key);};
      void promise.then(forget,forget);
    }else if(requestScope==='creation'){
      void promise.catch(error=>{
        if(error.code==='RUNTIME_PROJECT_CONTEXT_CHANGED'&&this.requests.get(key)?.promise===promise)this.requests.delete(key);
      });
    }
    return promise;
  }

  private async mutation<T = unknown>(method: string, params: unknown,context?:NativeProjectContext,guard?:()=>void,beforeSend?:()=>void,rawErrors=false): Promise<T> {
    this.maintenanceFence?.();
    this.noteActivity();this.writes++;this.listReads.clear();this.headerReads.clear();
    try{return await this.call<T>(method, params, true,rawErrors,undefined,context,guard,beforeSend);}
    finally{this.writes--;this.listReads.clear();this.headerReads.clear();this.scheduleIdle();}
  }

  private async call<T = unknown>(method: string, params: unknown, uncertain = false, rawErrors = false,timeoutMs?:number,context?:NativeProjectContext,guard?:()=>void,beforeSend?:()=>void): Promise<T> {
    const deadline=timeoutMs===undefined?undefined:Date.now()+timeoutMs;
    this.inFlight++;
    try {
      let server: AppServer;
      try {
        if(deadline===undefined)server=await this.getServer();
        else{
          let timer:ReturnType<typeof setTimeout>|undefined;
          try{server=await Promise.race([this.getServer(),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(runtimeError(503,'RUNTIME_UNAVAILABLE','Native initialization exceeded the bounded header read budget')),Math.max(1,deadline-Date.now()));})]);}
          finally{clearTimeout(timer);}
        }
      }
      catch (error) { throw this.mapError(error); }
      for (let attempt = 0; ; attempt++) {
        try {
          this.assertBackground(server);
          this.assertConversationContext();
          if(deadline!==undefined&&Date.now()>=deadline)throw runtimeError(503,'RUNTIME_UNAVAILABLE','Native header read budget expired');
          if(context)this.assertProjectContext(context);
          guard?.();
          const result=await server.request<T>(method,params,deadline===undefined?undefined:Math.max(1,deadline-Date.now()),undefined,this.conversationContext.getStore()?()=>{
            this.assertConversationContext();beforeSend?.();
          }:beforeSend);
          this.assertConversationContext();
          if(context)this.assertProjectContext(context);
          if(method==='thread/read'&&(!isObject(result)||!isObject(result.thread)||!isObject(params)||typeof result.thread.id!=='string'||result.thread.id!==params.threadId))throw runtimeError(503,'RUNTIME_UNAVAILABLE','Native thread information is unavailable');
          if(isObject(result)&&isObject(result.thread))this.rememberThreadSource(result.thread);
          if(isObject(result)&&this.conversationHost?.server===server&&['thread/list','thread/read','thread/start','thread/fork'].includes(method)){
            scopedConversation(result,this.conversationHost.scope);
          }
          return result;
        }
        catch (error) {
          if(context)this.assertProjectContext(context);
          if(rawErrors||(error as any)?.code==='RUNTIME_SYNC_RESTARTED')throw error;
          const mapped = this.mapError(error, method, params);
          // thread/start may return before its rollout metadata is flushed. Retry only this read race.
          if (!uncertain && mapped.code === 'RUNTIME_HISTORY_NOT_READY' && attempt < 4 && (deadline===undefined||Date.now()+50*2**attempt<deadline)) {
            await new Promise(resolve => setTimeout(resolve, 50 * 2 ** attempt));
            continue;
          }
          if (uncertain && mapped.statusCode === 503 && mapped.code!=='RUNTIME_BACKGROUND_DEFERRED') throw runtimeError(504, 'RUNTIME_RESULT_UNKNOWN', 'Codex did not confirm the operation; its result is unknown');
          throw mapped;
        }
      }
    } catch (error) {
      if(rawErrors)throw error;
      throw this.mapError(error, method, params);
    } finally {
      this.inFlight--;
      this.scheduleIdle();
    }
  }

  private getServer(): Promise<AppServer> {
    try{this.assertBackground();this.assertConversationContext();}catch(error){return Promise.reject(error);}
    if(!this.backgroundContext.getStore())this.noteActivity();
    if(this.updating||this.reloadStop&&!this.shutdownState)return Promise.reject(runtimeError(503,'RUNTIME_UPDATING','正在更新应用，请稍后重试。'));
    if (this.closed) return Promise.reject(runtimeError(503, 'RUNTIME_UNAVAILABLE', 'Runtime is closed'));
    if(this.stopping)return this.stopping.then(()=>this.getServer(),()=>{if(this.shutdownState)throw this.shutdownError(this.shutdownState);return this.getServer();});
    const shutdown=this.shutdownState;
    if(shutdown){
      if(!shutdown.exited)return Promise.reject(this.shutdownError(shutdown));
      return this.finishServerExit(shutdown,true).then(()=>this.getServer(),()=>{throw this.shutdownError(shutdown);});
    }
    if (this.starting) return this.starting;
    if (this.server) return Promise.resolve(this.server);
    try{this.maintenanceFence?.();}catch(error){return Promise.reject(error);}
    this.epoch = randomUUID();
    this.emit('nativeAccountContextStarted');
    this.modelConfigs.clear();this.invalidateModels();
    this.idleDeadline=undefined;this.idleRetryAt=0;
    this.extensionCatalog.invalidate();
    for(const state of this.states.values()){
      state.lastEvictedSequence=undefined;
      state.historyRead?.controller.abort(runtimeError(503,'RUNTIME_SYNC_RESTARTED','会话运行时已切换，请重新读取历史。'));
    }
    this.listReads.clear();this.headerReads.clear();
    this.forkHeaders.clear();
    this.sequence = 0;
    this.events = [];
    this.eventBytes = 0;
    const server = new AppServer({ executable: this.options.executable, cwd: this.options.cwd, args: this.options.args??(process.platform==='win32'?['-c','thread_unload_delay_secs=0','app-server']:undefined),diagnostic:this.options.diagnostic });
    this.server = server;
    server.on('notification', (message) => { if (this.server === server) void this.background(async()=>this.onNotification(message)); });
    server.on('request', (message) => { if (this.server === server){this.noteActivity();this.onRequest(message);} });
    server.on('diagnostic',(chunk:string)=>{
      this.diagnosticsSeen++;
      if(this.server!==server)return;
      const failure=/\bcodex_models_manager::manager: failed to refresh available models: ([^\r\n]*)/.exec(chunk);
      if(failure)try{this.options.diagnostic?.({event:'native_model_refresh_error',epoch:this.epoch,errorClass:/timed? ?out|timeout/i.test(failure[1])?'timeout':'refresh-failed',time:new Date().toISOString()});}catch{}
    });
    server.on('failure', () => this.onFailure(server));
    this.starting = Promise.resolve().then(()=>server.initialize()).then(async(result) => {
      this.initializeInfo = structuredClone(result);
      const home=isObject(result)?result.codexHome:undefined;
      const canonical=typeof home==='string'&&isAbsolute(home)?await realpath(home).catch(()=>undefined):undefined;
      const directory=canonical&&await stat(canonical).then(info=>info.isDirectory(),()=>false);
      if(this.server===server){
        const scope=canonical&&directory?directoryKey(canonical):undefined;
        const changed=this.hasInitializedConversationPeer&&(!scope||this.conversationHost?.scope!==scope);
        if(changed){
          // Raw state belongs to the previous peer. An unknown home also requires fresh state.
          this.states.clear();this.syncCache.clear();this.syncCacheBytes=0;
          this.nativeRequests.clear();this.notificationKeys.clear();this.temporaryThreads.clear();this.archivedConversationIds.clear();this.activeConversationIds.clear();
        }
        this.hasInitializedConversationPeer=true;
        this.conversationHost=scope?{server,scope}:undefined;
        if(changed)this.emit('nativeConversationScopeChanged');
      }
      return server;
    }).catch(async (error) => {
      try { await this.shutdownServer(server); } catch {}
      throw this.mapError(error);
    }).finally(() => {
      this.starting = undefined;
      if(this.server===server&&this.currentConversationScope())this.emit('nativeAccountContextReady');
    });
    return this.starting;
  }

  private onFailure(server: AppServer): void {
    if (this.server !== server) return;
    if(this.shutdownState?.server===server)return;
    this.registerShutdown(server);
    this.invalidateModels();
    this.extensionCatalog.invalidate();
    this.failures++;
    this.listReads.clear();this.headerReads.clear();
    for (const [threadId, state] of this.states) {
      const maintenanceOnly=state.maintenanceOnly&&!state.loaded&&state.cwd===undefined&&!state.error&&!state.contextUnknown&&!state.externalWriter&&!state.activeTurnId&&!state.pending.size&&!state.liveTurns.size&&!state.openPromise&&!state.nameWrite&&!state.waiter&&!state.completion&&!state.writerLease&&!state.pendingCwdIdentity&&!['active','systemError'].includes(state.nativeStatus?.type);
      state.historyRead?.controller.abort(runtimeError(503,'RUNTIME_UNAVAILABLE','Native Codex runtime is unavailable'));
      const uncertain=state.error||state.contextUnknown||state.openPromise||state.reserved||state.activeTurnId||state.pending.size||state.nameWrite||state.titleGeneration||state.externalWriter||['active','systemError'].includes(state.nativeStatus?.type);
      state.loaded = false;
      state.waiter?.resolve('failed');
      state.completion?.resolve();
      this.clearLiveState(state);
      if (state.released) continue;
      if(maintenanceOnly||!uncertain){state.reserved=false;continue;}
      if(state.error!==workspaceReconciliation)state.error = 'Native runtime stopped; the last operation may have an unknown result';
      state.recoverOnIdle = true;
      state.activeTurnId = null;
      state.reserved = false;
      for (const pending of state.pending.values()) this.nativeRequests.delete(nativeKey(pending.nativeId));
      state.pending.clear();
      this.change(threadId, 'error');
    }
    if(!this.starting)void this.shutdownServer(server).catch(()=>{});
  }

  private onNotification(message: any): void {
    const method = message?.method;
    const params = message?.params;
    if (!isObject(params)) return;
    if(method==='project/changed'){this.emit('projectCatalogChanged');return;}
    if(params.thread?.ephemeral===true){if(typeof params.thread.id==='string')this.temporaryThreads.add(params.thread.id);return;}
    if(this.temporaryThreads.has(params.threadId))return;
    if(method==='thread/started'&&isObject(params.thread)){this.noteActivity();this.rememberThreadSource(params.thread);return;}
    if(method==='app/list/updated')this.extensionCatalog.invalidate(method);
    if(method==='account/updated'){
      this.harnessAccountRevision++;
      this.emit('accountChanged',{method,...(params?.authMode===null?{signedOut:true}:{})});
      for(const threadId of new Set([...this.nativeRequests.values()].map(pending=>pending.threadId)))this.change(threadId,'request');
    }
    if(method==='account/rateLimits/updated')this.emit('accountChanged',{method});
    if (method === 'serverRequest/resolved') {
      const pending = this.nativeRequests.get(nativeKey(params.requestId));
      if (pending) this.clearPending(pending, 'request');
      return;
    }
    if (typeof params.threadId !== 'string') return;
    const state = this.state(params.threadId);
    if(method==='model/rerouted'){
      if(typeof params.turnId!=='string'||!params.turnId||typeof params.toModel!=='string'||!params.toModel)return;
      const routes=state.conversationModelRoutes??=new Map();
      routes.set(params.turnId,params.toModel);
      if(routes.size>32)routes.delete(routes.keys().next().value!);
      return;
    }
    if(method==='thread/settings/updated'){
      const settings=params.threadSettings;
      if(!isObject(settings)||typeof settings.cwd!=='string'||!isAbsolute(settings.cwd))return;
      state.identityRevision=(state.identityRevision??0)+1;
      if(typeof state.cwd==='string'&&directoryKey(state.cwd)!==directoryKey(settings.cwd)){state.contextUnknown=true;state.loaded=false;state.permissions=undefined;}
      state.cwd=settings.cwd;this.headerReads.delete(params.threadId);this.invalidateForkHeader(params.threadId);
      state.conversationSettings=reportedThreadSettings({...settings,reasoningEffort:settings.effort,sandbox:settings.sandboxPolicy});
      state.conversationSettingsUpdated?.();
      this.change(params.threadId,'thread',{thread:{cwd:settings.cwd}});return;
    }
    if(method==='thread/project/updated'){
      if(params.projectId!==null&&typeof params.projectId!=='string')return;
      state.identityRevision=(state.identityRevision??0)+1;
      this.headerReads.delete(params.threadId);this.invalidateForkHeader(params.threadId);
      this.change(params.threadId,'thread',{thread:{projectId:params.projectId}});this.emit('projectCatalogChanged');return;
    }
    if(method==='thread/name/updated'){
      if(params.threadName!==undefined&&typeof params.threadName!=='string')return;
      if(state.nativeName===(params.threadName??null))return;
      state.nativeName=params.threadName??null;state.nameRevision=(state.nameRevision??0)+1;
      this.change(params.threadId,'name',{thread:{name:state.nativeName}});return;
    }
    if(method==='turn/started'||method==='turn/completed'||method==='thread/closed'||method==='thread/status/changed'&&params.status?.type!=='idle'||typeof method==='string'&&method.startsWith('item/')&&typeof params.turnId==='string'&&!state.completedTurns.has(params.turnId))this.noteActivity();
    if(['thread/status/changed','thread/closed','turn/started','turn/completed'].includes(method)||typeof method==='string'&&method.startsWith('item/')&&typeof params.turnId==='string'&&!state.completedTurns.has(params.turnId)){state.activityRevision++;if(method==='turn/started'||params.status?.type==='active')state.maintenanceOnly=false;}
    if (method === 'thread/status/changed' || method === 'thread/closed') {
      if(method==='thread/closed'){state.nativeUnloaded=true;state.unloadReceipt?.resolve();}
      state.nativeStatus = method === 'thread/closed' ? { type: 'notLoaded' } : params.status;
      if (state.nativeStatus?.type === 'notLoaded') state.loaded = false;
      this.change(params.threadId, 'status', { thread: { status: state.nativeStatus } });
      this.scheduleIdle();
      return;
    }
    if (method === 'turn/started' && isObject(params.turn)) {
      if (state.completedTurns.has(params.turn.id)) return;
      if(state.unconfirmedStart){if(state.unconfirmedStart.turnId&&state.unconfirmedStart.turnId!==params.turn.id)state.unconfirmedStart.conflict=true;else state.unconfirmedStart.turnId=params.turn.id;}
      const turn = this.mergeLiveTurn(state, params.turn);
      state.activeTurnId = params.turn.id;
      state.nativeStatus = { type: 'active', activeFlags: [] };
      state.reserved = false;
      state.error = undefined;
      state.recoverOnIdle = false;
      state.waiter?.resolve('started');
      this.change(params.threadId, 'turn', { turn, thread: { status: state.nativeStatus } });
      return;
    }
    if (method === 'turn/completed' && isObject(params.turn)) {
      if(state.completedTurns.has(params.turn.id)){this.change(params.threadId,'resync');return;}
      if (state.retry?.turnId === params.turn.id) state.retry = undefined;
      const turn = this.mergeLiveTurn(state, params.turn);
      const finalItem=state.liveTurns.get(params.turn.id)?.items?.findLast((item:any)=>item?.type==='agentMessage'&&item.phase==='final_answer'&&typeof item.id==='string');
      if(params.turn.status==='failed'||params.turn.status==='completed'){
        void this.notification(params.threadId, `turn:${params.turn.id}`, params.turn.status === 'failed' ? 'failed' : 'complete',
          {turnId:params.turn.id,...(finalItem?{itemId:finalItem.id}:{})});
      }
      state.completedTurns.add(params.turn.id);
      if(!state.activeTurnId||state.activeTurnId===params.turn.id)state.syncConflict=false;
      if (!state.activeTurnId || state.activeTurnId === params.turn.id) {
        if(state.activeTurnId===params.turn.id)state.activeWriteCeiling=undefined;
        state.activeTurnId = null;
        state.nativeStatus = { type: 'idle' };
      }
      state.reserved = false;
      state.waiter?.resolve('completed');
      state.completion?.resolve();
      for (const pending of [...state.pending.values()]) if (pending.turnId === params.turn.id) this.clearPending(pending, 'request');
      this.change(params.threadId, 'turn', { turn, thread: { status: state.nativeStatus } });
      this.scheduleIdle();
      return;
    }
    if (typeof method === 'string' && method.startsWith('item/') && state.retry?.turnId === params.turnId) state.retry = undefined;
    if ((method === 'item/started' || method === 'item/completed') && isObject(params.item) && typeof params.turnId === 'string') {
      if(state.completedTurns.has(params.turnId))return;
      const itemKey = `${params.turnId}:${params.item.id}`;
      if (method === 'item/started' && state.completedItems.has(itemKey)) return;
      const activeTurn = state.liveTurns.get(params.turnId) ?? { id: params.turnId, items: [], itemsView: 'full', status: 'inProgress', error: null, startedAt: null, completedAt: null, durationMs: null };
      const index = activeTurn.items.findIndex((item: any) => item.id === params.item.id);
      const item = itemWithTimes(params.item, params, activeTurn.items[index]);
      if (index < 0) activeTurn.items.push(item);
      else activeTurn.items[index] = item;
      if (method === 'item/completed') state.completedItems.add(itemKey);
      state.liveTurns.set(params.turnId, activeTurn);
      this.change(params.threadId, 'item', { item: { turnId: params.turnId, item, completed: method === 'item/completed' } });
      return;
    }
    const summaryPart=method==='item/reasoning/summaryPartAdded',reasoning=summaryPart||method==='item/reasoning/summaryTextDelta'||method==='item/reasoning/textDelta';
    if ((reasoning || method === 'item/agentMessage/delta' || method === 'item/commandExecution/outputDelta') && typeof params.turnId === 'string' && typeof params.itemId === 'string' && (summaryPart||typeof params.delta === 'string')) {
      const index=reasoning?(method==='item/reasoning/textDelta'?params.contentIndex:params.summaryIndex):undefined;
      if(reasoning&&(!Number.isSafeInteger(index)||index<0||index>10000))return;
      if (state.completedTurns.has(params.turnId) || state.completedItems.has(`${params.turnId}:${params.itemId}`)) return;
      const activeTurn = state.liveTurns.get(params.turnId) ?? { id: params.turnId, items: [], itemsView: 'full', status: 'inProgress', error: null, startedAt: null, completedAt: null, durationMs: null };
      let item = activeTurn.items.find((candidate: any) => candidate.id === params.itemId);
      if (!item) {
        item = reasoning ? {type:'reasoning',id:params.itemId,summary:[],content:[]} : method === 'item/agentMessage/delta'
          ? { type: 'agentMessage', id: params.itemId, text: '', phase: null, memoryCitation: null, delivery: null, questions: null }
          : { type: 'commandExecution', id: params.itemId, pluginId: null, scriptPath: null, command: '', cwd: '', processId: null, source: 'agent', status: 'inProgress', commandActions: [], aggregatedOutput: '', exitCode: null, durationMs: null };
        activeTurn.items.push(item);
      }
      const field = reasoning ? method==='item/reasoning/textDelta'?'content':'summary' : method === 'item/agentMessage/delta' ? 'text' : 'aggregatedOutput';
      if(reasoning&&(item.type!=='reasoning'||!Array.isArray(item[field])))return;
      const target=reasoning?item[field]:item,key=reasoning?index:field;
      if(summaryPart&&target[index]!==undefined)return;
      if(reasoning)while(target.length<=index)target.push('');
      const offset = (target[key] ?? '').length,text=summaryPart?'':params.delta;
      target[key] = `${target[key] ?? ''}${text}`;
      state.liveTurns.set(params.turnId, activeTurn);
      this.change(params.threadId, 'delta', { delta: { turnId: params.turnId, itemId: params.itemId, field, ...(reasoning?{index}:{}), offset, text } });
      return;
    }
    if (method === 'error') {
      const turnId = typeof params.turnId === 'string' ? params.turnId : state.activeTurnId;
      if (turnId && params.willRetry === true) {
        if (!state.completedTurns.has(turnId)) state.retry = { turnId, message: typeof params.error?.message === 'string' ? params.error.message : 'Native model is retrying' };
        this.change(params.threadId, 'retry');
        return;
      }
      if (turnId) {
        state.retry = undefined;
        const activeTurn = state.liveTurns.get(turnId) ?? { id: turnId, items: [], itemsView: 'full', status: 'inProgress', error: null, startedAt: null, completedAt: null, durationMs: null };
        activeTurn.error = structuredClone(params.error ?? null);
        state.liveTurns.set(turnId, activeTurn);
      }
      this.diagnosticsSeen++;
      this.change(params.threadId, 'error', turnId ? { turn: { id: turnId, error: params.error ?? null } } : {});
      return;
    }
    this.diagnosticsSeen++;
  }

  private onRequest(message: any): void {
    const server = this.server;
    const params = message?.params;
    if(this.temporaryThreads.has(params?.threadId)){try{server?.respondError(message.id,-32601,'Temporary generation does not accept tool interactions');}catch{}return;}
    const supported = new Set(['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval', 'item/tool/requestUserInput', 'mcpServer/elicitation/request']);
    const turnId = isObject(params) && typeof params.turnId === 'string'
      ? params.turnId
      : isObject(params) && message?.method === 'mcpServer/elicitation/request' && typeof params.threadId === 'string'
        ? this.states.get(params.threadId)?.activeTurnId
        : null;
    if (!server || !supported.has(message?.method) || !isObject(params) || typeof params.threadId !== 'string' || !turnId) {
      try { server?.respondError(message.id, -32601, `Unsupported interaction: ${typeof message?.method === 'string' ? message.method : 'unknown'}`); } catch {}
      if (isObject(params) && typeof params.threadId === 'string') {
        const state = this.state(params.threadId);
        state.error = 'Codex requested an unsupported interaction';
        state.recoverOnIdle = false;
        this.change(params.threadId, 'error');
      }
      return;
    }
    const state = this.state(params.threadId);
    if (state.released || turnId !== state.activeTurnId) {
      try { server.respondError(message.id, -32600, 'Stale interaction'); } catch {}
      return;
    }
    const fixed=state.activeWriteCeiling&&writeCeilingDenial(message.method);
    if(fixed){
      try{server.respond(message.id,fixed);}catch{state.error='The conversation write ceiling denial could not be delivered.';}
      return;
    }
    if (state.harnessManaged && state.cwd) {
      const denial=state.harnessReadOnly&&message.method==='item/fileChange/requestApproval'
        ? {decision:'decline'} : harnessDenial(message.method,params,state.cwd);
      if (denial) {
        try {server.respond(message.id,denial);} catch {state.error='Harness policy denial could not be delivered';}
        this.change(params.threadId,'harnessDenied');
        return;
      }
    }
    const requestId = `${this.epoch}:request:${++this.requestSequence}`;
    const pending: PendingRequest = { requestId, nativeId: message.id, method: message.method, params: structuredClone(params), epoch: this.epoch,
      accountRevision:this.harnessAccountRevision,threadId: params.threadId, turnId, answered: false };
    state.pending.set(requestId, pending);
    this.nativeRequests.set(nativeKey(message.id), pending);
    const kind=['item/tool/requestUserInput', 'mcpServer/elicitation/request'].includes(message.method) ? 'input' : 'approval';
    void this.proveAttention(server,state,pending,kind);
    this.notification(params.threadId, `request:${turnId}:${message.method}:${params.approvalId ?? params.itemId ?? nativeKey(message.id)}`, kind,
      {turnId,requestId:String(pending.requestId),...(typeof params.itemId==='string'?{itemId:params.itemId}:{})});
    this.change(params.threadId, 'request');
  }

  private validateAnswer(pending: PendingRequest, answer: any): any {
    if (!isObject(answer)) throw runtimeError(400, 'RUNTIME_INVALID_ANSWER', 'Invalid interaction answer');
    if (pending.method === 'item/commandExecution/requestApproval' || pending.method === 'item/fileChange/requestApproval') {
      if (!exactKeys(answer, ['decision']) || !COMMAND_DECISIONS.has(answer.decision)) throw runtimeError(400, 'RUNTIME_INVALID_ANSWER', 'Invalid approval decision');
      return { decision: answer.decision };
    }
    if (pending.method === 'item/permissions/requestApproval') {
      if (!exactKeys(answer, ['permissions', 'scope', 'strictAutoReview']) || !isObject(answer.permissions) || !['turn', 'session'].includes(answer.scope) || (answer.strictAutoReview !== undefined && typeof answer.strictAutoReview !== 'boolean')) throw runtimeError(400, 'RUNTIME_INVALID_ANSWER', 'Invalid permission decision');
      if (Object.keys(answer.permissions).length && !isDeepStrictEqual(answer.permissions, pending.params.permissions)) throw runtimeError(400, 'RUNTIME_INVALID_ANSWER', 'Permission grant exceeds the requested profile');
      return structuredClone(answer);
    }
    if (pending.method === 'item/tool/requestUserInput') {
      if (!exactKeys(answer, ['answers']) || !isObject(answer.answers)) throw runtimeError(400, 'RUNTIME_INVALID_ANSWER', 'Invalid user input answer');
      const questions = Array.isArray(pending.params.questions) ? pending.params.questions : [];
      if (Object.keys(answer.answers).length !== questions.length) throw runtimeError(400, 'RUNTIME_INVALID_ANSWER', 'Every question requires an answer');
      for (const question of questions) {
        const entry = answer.answers[question.id];
        if (!isObject(entry) || !exactKeys(entry, ['answers']) || !Array.isArray(entry.answers) || !entry.answers.every((value: unknown) => typeof value === 'string')) throw runtimeError(400, 'RUNTIME_INVALID_ANSWER', 'Invalid user input answer');
        const labels = Array.isArray(question.options) ? new Set(question.options.map((option: any) => option.label)) : null;
        if (labels && !question.isOther && !entry.answers.every((value: string) => labels.has(value))) throw runtimeError(400, 'RUNTIME_INVALID_ANSWER', 'Answer is outside the allowed options');
      }
      return structuredClone(answer);
    }
    if (!exactKeys(answer, ['action', 'content', '_meta']) || !['accept', 'decline', 'cancel'].includes(answer.action)) throw runtimeError(400, 'RUNTIME_INVALID_ANSWER', 'Invalid MCP elicitation answer');
    if (answer._meta !== null) throw runtimeError(400, 'RUNTIME_INVALID_ANSWER', 'MCP client metadata is not accepted from the browser');
    if (answer.action !== 'accept') {
      if (answer.content !== null || answer._meta !== null) throw runtimeError(400, 'RUNTIME_INVALID_ANSWER', 'Declined MCP elicitation must not include content');
      return structuredClone(answer);
    }
    if (pending.params.mode === 'url') {
      if (answer.content !== null) throw runtimeError(400, 'RUNTIME_INVALID_ANSWER', 'URL elicitation content must be null');
    } else if (!validateMcpValue(pending.params.requestedSchema, answer.content)) {
      throw runtimeError(400, 'RUNTIME_INVALID_ANSWER', 'MCP elicitation content does not match the requested schema');
    }
    return structuredClone(answer);
  }

  private clearPending(pending: PendingRequest, kind: string): void {
    const state = this.states.get(pending.threadId);
    state?.pending.delete(pending.requestId);
    this.nativeRequests.delete(nativeKey(pending.nativeId));
    if (state) this.change(pending.threadId, kind);
  }

  private pendingCurrent(pending:PendingRequest){
    return !pending.answered&&pending.epoch===this.epoch&&pending.accountRevision===this.harnessAccountRevision;
  }

  private browserRequests(state:ThreadState){
    return [...state.pending.values()].filter(request=>this.pendingCurrent(request)&&(this.attentionProofs.get(request)?.current()??true))
      .map(({requestId,method,params})=>({requestId,method,params}));
  }

  private mergeLiveTurn(state: ThreadState, incoming: any): any {
    const old = state.liveTurns.get(incoming.id);
    incoming = { ...incoming, items: (incoming.items ?? []).map((item: any) => itemWithTimes(item, {}, old?.items?.find((entry: any) => entry.id === item.id))) };
    if (!old) { state.liveTurns.set(incoming.id, structuredClone(incoming)); return incoming; }
    if (state.completedTurns.has(incoming.id) && incoming.status === 'inProgress') return incoming;
    const items = [...(Array.isArray(old.items) ? old.items : [])];
    for (const item of Array.isArray(incoming.items) ? incoming.items : []) {
      const index = items.findIndex((candidate: any) => candidate.id === item.id);
      if (index < 0) items.push(structuredClone(item));
      else items[index] = structuredClone(item);
    }
    const merged = { ...old, ...structuredClone(incoming), items };
    if (incoming.status === 'inProgress' && old.error && !incoming.error) merged.error = old.error;
    state.liveTurns.set(incoming.id, merged);
    return incoming;
  }

  private async readThread(threadId: string, window?: HistoryWindow, signal?: AbortSignal,restartHistory=false): Promise<any> {
    this.reads++;
    try {
      signal?.throwIfAborted();
      const ready = this.getServer();
      if (signal) {
        let abort!: () => void;
        const cancelled = new Promise<never>((_, reject) => {
          abort = () => reject(signal.reason);
          signal.addEventListener('abort', abort, { once: true });
        });
        try { await Promise.race([ready, cancelled]); }
        finally { signal.removeEventListener('abort', abort); }
      } else await ready;
      signal?.throwIfAborted();
      const epoch=this.epoch,state=this.state(threadId),thread=state.initialHistory?.epoch===epoch&&!window?.before&&!window?.headersOnly
        ?await this.startupHistory(threadId,window,signal,restartHistory):await this.loadThread(threadId, window, signal);
      signal?.throwIfAborted();
      if(epoch!==this.epoch)throw runtimeError(503,'RUNTIME_SYNC_RESTARTED','会话运行时已切换，请重新读取历史。');
      return thread;
    }
    finally { this.reads--; this.scheduleIdle(); }
  }

  private async startupHistory(threadId:string,window?:HistoryWindow,signal?:AbortSignal,restartHistory=false):Promise<any>{
    const state=this.state(threadId);
    let job=state.historyRead;
    const expired=()=>runtimeError(503,'RUNTIME_HISTORY_NOT_MATERIALIZED','任务已启动，历史同步仍未完成，请重新同步。');
    if(job&&Date.now()>=job.deadline){job.controller.abort(expired());if(state.historyRead===job)state.historyRead=undefined;job=undefined;}
    if(!job||job.epoch!==this.epoch||job.controller.signal.aborted){
      const history=state.initialHistory!;
      const now=Date.now(),readDeadline=now+15_000;
      if(restartHistory||history.deadline===undefined)history.deadline=readDeadline;
      // The startup budget limits retries. A later reader still gets one bounded read of current history.
      const canRetry=now<history.deadline;
      const controller=new AbortController(),epoch=this.epoch,deadline=canRetry?history.deadline:readDeadline;
      const timer=setTimeout(()=>controller.abort(expired()),deadline-Date.now());
      job={epoch,deadline,controller,users:new Set(),promise:Promise.resolve()};state.historyRead=job;
      const owned=job;
      owned.promise=(async()=>{
        const delays=canRetry?[200,500,1000,2000,4000]:[];
        for(let attempt=0;;attempt++){
          controller.signal.throwIfAborted();
          if(epoch!==this.epoch)throw runtimeError(503,'RUNTIME_SYNC_RESTARTED','会话运行时已切换，请重新读取历史。');
          try{return await this.abortable(this.loadThread(threadId,window,controller.signal,deadline),controller.signal);}
          catch(error){
            controller.signal.throwIfAborted();
            // During first-turn indexing even the full-read fallback can report list_turns as unsupported.
            const retryable=['RUNTIME_HISTORY_NOT_READY','RUNTIME_HISTORY_NOT_MATERIALIZED','RUNTIME_HISTORY_UNSUPPORTED'].includes((error as any)?.code);
            if(!retryable||attempt===delays.length)throw error;
            try{await wait(delays[attempt],undefined,{signal:controller.signal});}
            catch(error){controller.signal.throwIfAborted();throw error;}
          }
        }
      })().finally(()=>{clearTimeout(timer);if(state.historyRead===owned)state.historyRead=undefined;});
    }
    const user=Symbol();job.users.add(user);
    try{return await this.abortable(job.promise,signal);}
    finally{job.users.delete(user);if(!job.users.size)job.controller.abort();}
  }

  private async abortable<T>(promise:Promise<T>,signal?:AbortSignal):Promise<T>{
    signal?.throwIfAborted();if(!signal)return promise;
    let abort!:()=>void;
    try{return await Promise.race([promise,new Promise<never>((_,reject)=>{abort=()=>reject(signal.reason);signal.addEventListener('abort',abort,{once:true});})]);}
    finally{signal.removeEventListener('abort',abort);}
  }

  private historyCall<T=any>(method:string,params:unknown,signal?:AbortSignal,deadline?:number):Promise<T>{
    signal?.throwIfAborted();
    return this.abortable(this.call<T>(method,params,false,false,deadline===undefined?undefined:Math.max(1,deadline-Date.now())),signal);
  }

  private async loadThread(threadId: string, window?: HistoryWindow, signal?: AbortSignal,deadline?:number): Promise<any> {
    const state = this.state(threadId);
    let result: any;
    try { result = await this.historyCall('thread/read', { threadId, includeTurns: false },signal,deadline); }
    catch (error) {
      if (isObject(error) && error.code === 'RUNTIME_THREAD_NOT_LOADED' && state.emptyThreadEpoch && state.emptyThreadEpoch !== this.epoch) {
        throw runtimeError(404, 'RUNTIME_EMPTY_THREAD_NOT_PERSISTED', 'Empty thread was not persisted before the runtime stopped');
      }
      throw error;
    }
    signal?.throwIfAborted();
    if (!isObject(result?.thread)) throw runtimeError(503, 'RUNTIME_UNAVAILABLE', 'Native thread history is unavailable');
    this.requireUserThread(result.thread);
    const thread=scopedConversation(structuredClone(result.thread),nativeConversationScope(result));
    if(this.options.diagnostic&&typeof thread.cwd==='string')state.diagnosticProjectKey=createHash('sha256').update(process.platform==='win32'?thread.cwd.toLowerCase():thread.cwd).digest('hex').slice(0,24);
    const turns = new Map<string, any>();
    for (const value of Array.isArray(thread.turns) ? thread.turns : []) if (isObject(value) && typeof value.id === 'string') this.mergeNativeTurn(turns, value);

    let cursor: string | null = null;
    const seenTurnCursors = new Set<string>();
    for (;;) {
      let page: any;
      // Full turns can exceed the protocol frame limit; load their items in small pages below.
      try { page = await this.historyCall('thread/turns/list', { threadId, cursor, sortDirection: 'asc', itemsView: 'notLoaded' },signal,deadline); }
      catch (error) {
        if (isObject(error) && ['RUNTIME_HISTORY_UNSUPPORTED','RUNTIME_HISTORY_NOT_MATERIALIZED'].includes(error.code) && state.emptyThreadEpoch === this.epoch && turns.size === 0) {
          thread.turns = [];
          return thread;
        }
        if (isObject(error) && error.code === 'RUNTIME_HISTORY_UNSUPPORTED') {
          signal?.throwIfAborted();
          return this.fullThread(threadId,signal,deadline);
        }
        throw error;
      }
      signal?.throwIfAborted();
      if (!Array.isArray(page?.data)) throw runtimeError(503, 'RUNTIME_UNAVAILABLE', 'Native turn history is unavailable');
      for (const value of page.data) if (isObject(value) && typeof value.id === 'string') this.mergeNativeTurn(turns, value);
      if (page.nextCursor === null) break;
      if (typeof page.nextCursor !== 'string' || seenTurnCursors.has(page.nextCursor)) throw runtimeError(503, 'RUNTIME_UNAVAILABLE', 'Native turn pagination is invalid');
      seenTurnCursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }

    const selected = window?.headersOnly ? [] : window ? historyWindow([...turns.values()], window.before).turns : [...turns.values()];
    await this.readTurnBodies(threadId, selected, undefined, Boolean(window?.before), signal,deadline);
    thread.turns = [...turns.values()];
    // A turn may finish while history is paginating; confirm the earlier active header.
    if (thread.status?.type === 'active' && !thread.turns.some((turn: any) => turn.status === 'inProgress')) {
      const latest = await this.historyCall('thread/read', { threadId, includeTurns: false },signal,deadline);
      if (!isObject(latest?.thread)) throw runtimeError(503, 'RUNTIME_UNAVAILABLE', 'Native thread status is unavailable');
      thread.status = latest.thread.status;
    }
    return thread;
  }

  private async fullThread(threadId: string,signal?:AbortSignal,deadline?:number): Promise<any> {
    // ponytail: full-history reads are bounded by the protocol frame; use native pagination when available.
    const result = await this.historyCall('thread/read', { threadId, includeTurns: true },signal,deadline);
    if (!isObject(result?.thread) || result.thread.id !== threadId || !Array.isArray(result.thread.turns))
      throw runtimeError(503, 'RUNTIME_UNAVAILABLE', 'Native full thread history is unavailable');
    return scopedConversation(result.thread,nativeConversationScope(result));
  }

  private async readTurnBodies(threadId: string, turns: any[], itemId?: string, seek = false, signal?: AbortSignal,deadline?:number): Promise<void> {
    signal?.throwIfAborted();
    try {
      for (const turn of turns) {
        if (turn.itemsView === 'full') continue;
        turn.items = await this.readItems(threadId, turn.id, itemId, signal,deadline);
        turn.itemsView = 'full';
      }
      return;
    } catch (error) {
      if (!isObject(error) || error.code !== 'RUNTIME_ITEMS_UNSUPPORTED') throw error;
    }
    signal?.throwIfAborted();
    // Older persisted threads expose full turns but do not implement item pagination.
    const pending = new Map(turns.filter(turn => turn.itemsView !== 'full').map(turn => [turn.id, turn]));
    if (itemId || seek) {
      const seen = new Set<string>();
      let cursor: string | null = null;
      while (pending.size) {
        const pageCursor = cursor;
        const page: any = await this.historyCall('thread/turns/list', { threadId, cursor, limit: HISTORY_SIZE, sortDirection: 'desc', itemsView: 'notLoaded' },signal,deadline);
        signal?.throwIfAborted();
        if (!Array.isArray(page?.data)) throw runtimeError(503, 'RUNTIME_UNAVAILABLE', 'Native turn history is unavailable');
        const targets: { index: number; id: string; turn: any }[] = [];
        for (let index = 0; index < page.data.length; index++) {
          const id = page.data[index]?.id, turn = pending.get(id);
          if (turn) targets.push({ index, id, turn });
        }
        let bodyCursor = pageCursor, consumed = 0;
        for (const target of targets) {
          const gap = target.index - consumed;
          if (gap) {
            const skipped: any = await this.historyCall('thread/turns/list', { threadId, cursor: bodyCursor, limit: gap, sortDirection: 'desc', itemsView: 'notLoaded' },signal,deadline);
            signal?.throwIfAborted();
            if (!Array.isArray(skipped?.data) || skipped.data.length !== gap || typeof skipped.nextCursor !== 'string') throw runtimeError(503, 'RUNTIME_UNAVAILABLE', 'Native turn pagination changed while loading history');
            bodyCursor = skipped.nextCursor;
          }
          const full: any = await this.historyCall('thread/turns/list', { threadId, cursor: bodyCursor, limit: 1, sortDirection: 'desc', itemsView: 'full' },signal,deadline);
          signal?.throwIfAborted();
          if (!Array.isArray(full?.data) || full.data.length !== 1 || full.data[0]?.id !== target.id) throw runtimeError(503, 'RUNTIME_UNAVAILABLE', 'Native turn pagination changed while loading history');
          const value = full.data[0];
          if (value.itemsView !== 'full' || !Array.isArray(value.items)) throw runtimeError(503, 'RUNTIME_UNAVAILABLE', 'Native full turn history is incomplete');
          target.turn.items = structuredClone(value.items);
          target.turn.itemsView = 'full';
          pending.delete(target.id);
          bodyCursor = full.nextCursor;
          consumed = target.index + 1;
        }
        if (!pending.size) return;
        if (page.nextCursor === null) throw runtimeError(404, 'RUNTIME_NOT_FOUND', 'Requested turn history was not found');
        if (typeof page.nextCursor !== 'string' || seen.has(page.nextCursor)) throw runtimeError(503, 'RUNTIME_UNAVAILABLE', 'Native turn pagination is invalid');
        seen.add(page.nextCursor);
        cursor = page.nextCursor;
      }
      return;
    }
    const seen = new Set<string>();
    let cursor: string | null = null;
    while (pending.size) {
      const page: any = await this.historyCall('thread/turns/list', { threadId, cursor, limit: 1, sortDirection: 'desc', itemsView: 'full' },signal,deadline);
      signal?.throwIfAborted();
      if (!Array.isArray(page?.data)) throw runtimeError(503, 'RUNTIME_UNAVAILABLE', 'Native full turn history is unavailable');
      for (const value of page.data) {
        const turn = pending.get(value?.id);
        if (!turn) continue;
        if (value.itemsView !== 'full' || !Array.isArray(value.items)) throw runtimeError(503, 'RUNTIME_UNAVAILABLE', 'Native full turn history is incomplete');
        turn.items = structuredClone(value.items);
        turn.itemsView = 'full';
        pending.delete(value.id);
      }
      if (!pending.size) return;
      if (page.nextCursor === null) throw runtimeError(404, 'RUNTIME_NOT_FOUND', 'Requested turn history was not found');
      if (typeof page.nextCursor !== 'string' || seen.has(page.nextCursor)) throw runtimeError(503, 'RUNTIME_UNAVAILABLE', 'Native turn pagination is invalid');
      seen.add(page.nextCursor);
      cursor = page.nextCursor;
    }
  }

  private async readItems(threadId: string, turnId: string, itemId?: string, signal?: AbortSignal,deadline?:number): Promise<any[]> {
    const items = new Map<string, any>();
    let cursor: string | null = null;
    const seen = new Set<string>();
    for (;;) {
      const page: any = await this.historyCall('thread/items/list', { threadId, turnId, cursor, limit: 10, sortDirection: 'asc' },signal,deadline);
      signal?.throwIfAborted();
      if (!Array.isArray(page?.data)) throw runtimeError(503, 'RUNTIME_UNAVAILABLE', 'Native item history is unavailable');
      for (const entry of page.data) if (entry?.turnId === turnId && isObject(entry.item) && typeof entry.item.id === 'string') {
        if (itemId && entry.item.id === itemId) return [itemWithTimes(entry.item, entry)];
        if (!itemId) items.set(entry.item.id, itemWithTimes(entry.item, entry));
      }
      if (page.nextCursor === null) return [...items.values()];
      if (typeof page.nextCursor !== 'string' || seen.has(page.nextCursor)) throw runtimeError(503, 'RUNTIME_UNAVAILABLE', 'Native item pagination is invalid');
      seen.add(page.nextCursor);
      cursor = page.nextCursor;
    }
  }

  private mergeNativeTurn(turns: Map<string, any>, incoming: any): void {
    const old = turns.get(incoming.id);
    if (!old) {
      turns.set(incoming.id, structuredClone(incoming));
      return;
    }
    const items = new Map<string, any>();
    for (const item of Array.isArray(old.items) ? old.items : []) if (isObject(item) && typeof item.id === 'string') items.set(item.id, structuredClone(item));
    for (const item of Array.isArray(incoming.items) ? incoming.items : []) if (isObject(item) && typeof item.id === 'string') items.set(item.id, structuredClone(item));
    turns.set(incoming.id, { ...old, ...structuredClone(incoming), items: [...items.values()] });
  }

  private mergeThread(nativeThread: any, state: ThreadState, preserveActive=false): any {
    const thread = structuredClone(nativeThread);
    thread.turns = Array.isArray(thread.turns) ? thread.turns : [];
    for (const live of state.liveTurns.values()) {
      const index = thread.turns.findIndex((turn: any) => turn.id === live.id);
      if (index < 0) thread.turns.push(structuredClone(live));
      else {
        if (['completed', 'interrupted', 'failed'].includes(thread.turns[index].status)&&!((preserveActive||state.syncConflict)&&state.activeTurnId===live.id&&live.status==='inProgress')) {
          // Sparse terminal notifications can omit items already streamed. Keep native
          // replacements, while retaining live items absent from that terminal page.
          const items = thread.turns[index].items ??= [];
          for (let i = 0; i < items.length; i++) items[i] = itemWithTimes(items[i], {}, live.items?.find((item: any) => item.id === items[i].id));
          if (['completed', 'interrupted', 'failed'].includes(live.status)) for (const item of live.items ?? []) if (!items.some((candidate: any) => candidate.id === item.id)) items.push(structuredClone(item));
          continue;
        }
        const mergedItems = [...(Array.isArray(thread.turns[index].items) ? thread.turns[index].items : [])];
        for (const item of Array.isArray(live.items) ? live.items : []) {
          const itemIndex = mergedItems.findIndex((candidate: any) => candidate.id === item.id);
          if (itemIndex < 0) mergedItems.push(structuredClone(item));
          else mergedItems[itemIndex] = itemWithTimes(item, {}, mergedItems[itemIndex]);
        }
        thread.turns[index] = { ...thread.turns[index], ...structuredClone(live), items: mergedItems };
      }
    }
    return thread;
  }

  private phase(state: ThreadState): string {
    if (state.pending.size) return [...state.pending.values()].some(({ method }) => method === 'item/tool/requestUserInput' || method === 'mcpServer/elicitation/request') ? 'WAITING_INPUT' : 'WAITING_APPROVAL';
    if (state.reserved || state.activeTurnId) return 'RUNNING';
    if (state.externalWriter) return 'EXTERNAL';
    if (state.nativeStatus?.type === 'active') return state.loaded && !state.released ? 'UNKNOWN' : 'EXTERNAL';
    if (state.contextUnknown || state.error || state.unconfirmedStart || state.syncConflict || state.nativeStatus?.type === 'systemError') return 'UNKNOWN';
    if (state.released) return 'RELEASED';
    return 'IDLE';
  }

  private rememberThreadSource(thread: any): boolean | undefined {
    if(typeof thread?.id!=='string')return undefined;
    const state=this.state(thread.id);
    if(thread.ephemeral===true)this.temporaryThreads.add(thread.id);
    if(isSubagentThread(thread)){
      state.subagent=true;
      const source=thread.source?.subAgent??thread.source?.subagent;
      const parent=thread.parentThreadId??source?.thread_spawn?.parent_thread_id??source?.threadSpawn?.parentThreadId;
      if(typeof parent==='string'&&parent!==thread.id)state.activityParent=parent;
    }else if(userThreadSource(thread)&&state.subagent===undefined)state.subagent=false;
    // A read-only projection never establishes the cwd or name used by execution.
    if(typeof thread.cwd==='string'&&isAbsolute(thread.cwd))state.activityCwd=thread.cwd;
    if(typeof thread.name==='string'||thread.name===null)state.activityName=thread.name;
    if(typeof thread.gitInfo?.branch==='string')state.activityBranch=thread.gitInfo.branch;
    return state.subagent;
  }

  private requireUserThread(thread: any): void {
    if(this.rememberThreadSource(thread))throw runtimeError(404,'RUNTIME_SUBAGENT_THREAD','子 Agent 会话不单独展示，请返回主会话。');
  }

  private async notification(threadId: string, eventKey: string, kind: 'complete' | 'failed' | 'approval' | 'input', target:{turnId?:string;itemId?:string;requestId?:string}={}): Promise<void> {
    const key = `${threadId}:${eventKey}`;
    if (this.notificationKeys.has(key)) return;
    this.notificationKeys.add(key);
    if (this.notificationKeys.size > REQUEST_LIMIT) this.notificationKeys.delete(this.notificationKeys.values().next().value!);
    const server=this.server,host=this.conversationHost,accountRevision=this.harnessAccountRevision;
    const current=()=>!this.closed&&this.server===server&&this.harnessAccountRevision===accountRevision;
    const scope=host?.server===server?host?.scope:undefined;
    const state=this.state(threadId);
    if(state.subagent===undefined){
      // Completion/request events carry no source. Read metadata only; never resume or load history.
      try{await this.call('thread/read',{threadId,includeTurns:false});}catch{return;}
    }
    if(state.subagent!==false||!current())return;
    const event=scopedConversation({threadId,eventKey,kind,...target},scope);
    notificationCurrent.set(event,current);
    this.emit('notification',event);
  }

  private change(threadId: string, kind: string, patch: Patch = {}): void {
    const state = this.state(threadId);
    state.revision++;
    const sequence = ++this.sequence;
    if (state.syncHeader && patch.thread) Object.assign(state.syncHeader, structuredClone(patch.thread));
    if (state.syncTurns && patch.turn?.status) state.syncTurns.set(patch.turn.id, this.turnSignature(patch.turn));
    if (state.syncHeader && state.syncTurns && (patch.thread || patch.turn?.status)) this.cacheSync(threadId, state);
    const metadata = { phase: this.phase(state), activeTurnId: state.activeTurnId, syncConflict: !!state.syncConflict, pending: this.browserRequests(state), error: state.error ?? null, permissions: state.permissions ?? null, retry: state.retry ?? null, release: this.releaseState(state), model: state.model ?? null, ...(state.reasoningEffort !== undefined ? {reasoningEffort:state.reasoningEffort} : {}), titlePending: !!state.titleGeneration, unmaterialized: state.emptyThreadEpoch === this.epoch };
    let change: Change = structuredClone({ id: `${this.epoch}:${sequence}`, threadId, kind, revision: state.revision, patch: { state: metadata, ...patch } });
    this.emit('snapshotChange', change);
    // Keep authoritative snapshot merges complete; only the browser journal is projected.
    change = { ...change, patch: { ...change.patch,
      ...(change.patch.turn ? { turn: browserTurn(change.patch.turn) } : {}),
      ...(change.patch.item ? { item: { ...change.patch.item, item: browserItem(change.patch.item.item, change.patch.item.completed) } } : {}),
    } };
    let bytes = Buffer.byteLength(JSON.stringify(change));
    if (bytes > EVENT_BYTES) { change = { ...change, kind: 'resync', patch: {} }; bytes = Buffer.byteLength(JSON.stringify(change)); }
    this.events.push({ change, bytes, sequence });
    this.eventBytes += bytes;
    while (this.eventBytes > EVENT_BYTES) {
      const evicted = this.events.shift()!;
      this.eventBytes -= evicted.bytes;
      this.state(evicted.change.threadId).lastEvictedSequence = evicted.sequence;
    }
    this.emit('change', change);
  }

  private scheduleIdle(): void {
    try{this.assertBackground();}catch{return;}
    if (!this.releaseQueued && !this.closed && [...this.states.values()].some(state => state.releaseRequested && !state.handoffReady && !state.releaseError && !state.releasePromise && !state.reserved && !state.activeTurnId && !state.pending.size)) {
      this.releaseQueued = true;
      void this.background(async()=>{setImmediate(async () => {
        try {
          for (const [id, state] of this.states) if (state.releaseRequested && !state.handoffReady && !state.releaseError && !state.releasePromise && !state.reserved && !state.activeTurnId && !state.pending.size) {
            try { if(state.released){if(!await this.finishThreadHandoff(id,state))await this.closeIdleServer(false,false,undefined,state,true);}else await this.release(id, true); } catch {}
          }
        } finally { this.releaseQueued = false; }
      });});
    }
    const busy=this.writes||[...this.states.values()].some(state=>state.reserved||state.activeTurnId||state.pending.size||state.recoverOnIdle||state.titleGeneration||state.nameWrite||state.releasePromise||['active','systemError'].includes(state.nativeStatus?.type));
    if(busy){this.idleDeadline=undefined;if(this.viewerCount!==0){if(this.idleTimer)clearTimeout(this.idleTimer);this.idleTimer=undefined;return;}}
    if(this.closed||!this.server||this.starting||this.stopping||this.shutdownState||this.updating||this.reclaiming)return;
    if(this.idleWaitingForReads&&(this.inFlight||this.reads))return;
    this.idleWaitingForReads=false;
    const now=performance.now();
    this.idleDeadline??=now+this.idleMs;
    if(this.idleTimer)clearTimeout(this.idleTimer);
    const idleAt=this.viewerCount===0?Math.max(now,this.viewerHandoffUntil):this.idleDeadline;
    const deadline=Math.max(busy?now+30_000:idleAt,this.idleRetryAt);
    this.idleTimer = setTimeout(() => {
      this.idleTimer=undefined;
      void this.reclaim('automatic').catch(()=>{});
    }, Math.max(1,deadline-performance.now()));
    this.idleTimer.unref?.();
  }

  private async closeIdleServer(allowReads=false,force=false,checked?:{server:AppServer;epoch:string;revision:number},settlingRelease?:ThreadState,automaticRelease=false): Promise<boolean> {
    if (this.stopping) { await this.stopping; return true; }
    const busy = () => this.writes>0 || [...this.states.values()].some(state => state.reserved || state.activeTurnId || state.pending.size || state.recoverOnIdle || state.titleGeneration || state.nameWrite || ['active', 'systemError'].includes(state.nativeStatus?.type));
    const deadline = Date.now() + 2000;
    while (!allowReads && (this.inFlight || this.reads) && !busy() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    const server = this.server;
    if (!server || (automaticRelease&&(this.viewerCount||performance.now()<this.viewerHandoffUntil)) || (!allowReads&&(this.inFlight||this.reads)) || (!force&&busy())) return false;
    const epoch=this.epoch,revision=this.activityRevision;
    if(!force&&!checked){
      const inspection=await this.inspectRestartForClose(settlingRelease);
      if(!inspection.canRestart)return false;
    }
    // Every ordinary whole-process close shares the same native check and final admission fence.
    if(server!==this.server||epoch!==this.epoch||revision!==this.activityRevision||checked&&(checked.server!==server||checked.epoch!==epoch||checked.revision!==revision)||(!allowReads&&(this.inFlight||this.reads))||!force&&busy())return false;
    if(this.stopping){await this.stopping;return true;}
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.stopping = this.shutdownServer(server,force);
    try { await this.stopping; } finally { this.stopping = undefined; }
    return true;
  }

  private shutdownError(shutdown:NativeShutdown):Error&{statusCode:number;code:string}{
    return runtimeError(503,shutdown.exited?'RUNTIME_CLEANUP_PENDING':'RUNTIME_EXIT_UNCONFIRMED',shutdown.exited?'Native Codex exited; its cleanup is incomplete. Retry to finish cleanup.':'Waiting for the owned native Codex process to confirm exit. Retry after it exits.');
  }

  private registerShutdown(server:AppServer,force=false):NativeShutdown{
    if(this.shutdownState?.server===server){this.shutdownState.force||=force;return this.shutdownState;}
    const shutdown:NativeShutdown={server,epoch:this.epoch,force,exited:false};
    this.shutdownState=shutdown;
    void server.whenExited().then(()=>{
      shutdown.exited=true;
      if(this.shutdownState===shutdown&&this.server===server&&this.epoch===shutdown.epoch)void this.finishServerExit(shutdown).catch(()=>{});
    });
    return shutdown;
  }

  private async shutdownServer(server:AppServer,force=false):Promise<void>{
    if(this.server!==server){await server.close(force);await settleNativeTitleCleanup(server);return;}
    const shutdown=this.registerShutdown(server,force);
    const retry=shutdown.exited&&!!shutdown.error;
    await server.close(force);
    await server.whenExited();
    shutdown.exited=true;
    await this.finishServerExit(shutdown,retry);
  }

  private finishServerExit(shutdown:NativeShutdown,retry=false):Promise<void>{
    if(retry&&shutdown.error){shutdown.cleanup=undefined;shutdown.error=undefined;}
    if(shutdown.cleanup)return shutdown.cleanup;
    const current=()=>this.shutdownState===shutdown&&this.server===shutdown.server&&this.epoch===shutdown.epoch;
    if(!shutdown.exited||!current())return Promise.resolve();
    const operation=async()=>{
      await settleNativeTitleCleanup(shutdown.server);
      if(!current())return;
      const releases:Array<[string,ThreadState]>=[],resync:string[]=[];
      for(const [id,state] of this.states){
        if(!current())return;
        state.loaded=false;
        if(shutdown.force){
          const interrupted=!!state.activeTurnId||!!state.pending.size;
          state.waiter?.resolve('failed');state.completion?.resolve();state.activeTurnId=null;state.recoverOnIdle=false;
          for(const pending of state.pending.values())this.nativeRequests.delete(nativeKey(pending.nativeId));
          state.pending.clear();
          if(interrupted)state.error='Native runtime restarted; the last operation may have an unknown result';
        }
        this.clearLiveState(state);
        if(!state.writerLeaseServer||state.writerLeaseServer===shutdown.server)await this.discardWriterLease(state,true);
        if(!current())return;
        if(shutdown.force)resync.push(id);
        if(!this.closed&&state.released&&!state.handoffReady)releases.push([id,state]);
      }
      if(!current())return;
      for(const [,state] of releases)state.handoffReady=true;
      this.server=undefined;this.shutdownState=undefined;
      this.emit('nativeAccountContextEnded');
      if(this.reloadStop===shutdown.server)this.reloadStop=undefined;
      for(const id of resync)this.change(id,'resync');
      for(const [id] of releases)this.change(id,'release');
    };
    const cleanup=operation().catch(error=>{shutdown.error=error;throw error;});
    shutdown.cleanup=cleanup;
    return cleanup;
  }

  private async discardWriterLease(state:ThreadState,retainOnFailure=false):Promise<boolean>{
    const lease=state.writerLease;
    const clear=()=>{if(state.writerLease!==lease)return;state.writerLease=undefined;state.writerLeaseServer=undefined;state.nativeUnloaded=false;state.unloadReceipt?.resolve();state.unloadReceipt=undefined;};
    if(!retainOnFailure)clear();
    try{await lease?.close();if(retainOnFailure)clear();return true;}catch(error){this.writerCheckFailure([...this.states].find(([,value])=>value===state)?.[0]??'','helper_cleanup_failed',error);if(retainOnFailure)throw error;return false;}
  }

  private finishThreadHandoff(threadId:string,state:ThreadState,keepUnproven=false):Promise<boolean>{
    if(state.handoffReady)return Promise.resolve(true);
    if(state.handoffCheck)return state.handoffCheck;
    const lease=state.writerLease,server=state.writerLeaseServer;
    if(!lease||!state.nativeUnloaded||!state.released||state.reserved||state.activeTurnId||state.pending.size||server!==this.server||this.closed)return Promise.resolve(false);
    const activityRevision=state.activityRevision,identityRevision=state.identityRevision;
    const recoveryProofCurrent=()=>!keepUnproven||state.activityRevision===activityRevision&&state.identityRevision===identityRevision
      &&!state.externalWriter&&state.nativeStatus?.type!=='active';
    if(!recoveryProofCurrent())return Promise.resolve(false);
    const operation=async()=>{
      let released=false;
      let failure:unknown;
      try{released=await lease.released();}catch(error){failure=error;}
      if(state.writerLease!==lease||server!==this.server||this.closed||!state.released||state.reserved||state.activeTurnId||state.pending.size)return false;
      if(failure)this.writerCheckFailure(threadId,'probe_failed',failure);
      else this.options.diagnostic?.({event:'writer_release_check',threadId:diagnosticId(threadId),outcome:released?'released':'unconfirmed',reason:released?'positive_lock':'writer_held'});
      if(!released&&!failure&&keepUnproven)return false;
      const cleaned=await this.discardWriterLease(state);
      if(released&&cleaned&&!this.closed&&server===this.server&&state.released&&!state.reserved&&!state.activeTurnId&&!state.pending.size&&recoveryProofCurrent()){
        state.handoffReady=true;state.writerReleaseProven=true;this.change(threadId,'release');return true;
      }
      return false;
    };
    state.handoffCheck=operation().finally(()=>{state.handoffCheck=undefined;});return state.handoffCheck;
  }

  private writerCheckFailure(threadId:string,reason:string,error:unknown):void{
    const exception=error instanceof Error?error:new Error(String(error));
    const errorMessage=exception.message.slice(0,2048),errorName=exception.name.slice(0,128);
    const action=(error as any)?.writerAction;
    this.options.diagnostic?.({event:'writer_release_check',threadId:diagnosticId(threadId),outcome:'unconfirmed',reason,errorName,errorMessage,
      code:diagnosticCode((error as any)?.code),writerAction:action==='retain'||action==='probe'?action:undefined,
      ...(Number.isSafeInteger((error as any)?.win32Error)?{win32Error:(error as any).win32Error}:{})});
    if((error as any)?.code!=='WRITER_CHECK_NOT_HELD')console.error(`Writer release check ${reason}: ${errorName}: ${errorMessage}`);
  }

  private clearLiveState(state: ThreadState): void {
    state.terminalCheck?.controller.abort();state.terminalCheck=undefined;state.syncConflict=false;
    state.retry = undefined;
    state.nativeStatus = undefined;
    state.liveTurns.clear();
    state.completedItems.clear();
    state.completedTurns.clear();
    state.waiter = undefined;
    state.completion = undefined;
  }

  private mapError(error: unknown, method?: string, params?: unknown): Error & { statusCode: number; code: string } {
    if (isObject(error) && typeof error.statusCode === 'number' && typeof error.code === 'string'
      &&(error.code.startsWith('RUNTIME_')||error.code===conversationWriteCeilingUnsupported)) return error as any;
    if (isObject(error) && ['ENOENT', 'EACCES', 'ENOEXEC'].includes(error.code) && typeof error.syscall === 'string' && error.syscall.startsWith('spawn')) {
      return runtimeError(503, 'RUNTIME_UNAVAILABLE', `无法启动 Codex：${this.options.executable}。请检查文件、执行权限以及 CODEX_BIN 或 codexBin 配置。`);
    }
    const message = error instanceof Error ? error.message : '';
    if(method==='model/list'&&isObject(error)&&error.code===-32600&&message==='Model provider settings changed. Restart Codex to apply them, then retry fetching the model list')return runtimeError(409,'RUNTIME_MODEL_PROVIDER_RESTART','Native Codex requires a restart to apply the changed model provider');
    if (method === 'thread/fork' && isObject(error) && error.code === -32601) return runtimeError(409, 'RUNTIME_FORK_UNSUPPORTED', 'Native Codex does not support thread fork; upgrade the CLI');
    if (method === 'thread/read' && /^failed to read thread: thread-store internal error: failed to read session metadata .+: rollout at .+ is empty$/.test(message)) {
      return runtimeError(503, 'RUNTIME_HISTORY_NOT_READY', '会话历史暂不可读，原生记录仍为空，请稍后重试');
    }
    if (method === 'thread/items/list' && message === 'thread/items/list is not supported yet') return runtimeError(503, 'RUNTIME_ITEMS_UNSUPPORTED', 'Native item pagination is not supported');
    if (method === 'turn/steer' && /no active turn|expected.*turn|turn.*mismatch/i.test(message)) return runtimeError(409, 'RUNTIME_STEER_CONFLICT', '当前轮次已结束或变化，请刷新后重新发送');
    if (method === 'thread/turns/list' && message.trim().toLowerCase() === 'list_turns is not supported yet') return runtimeError(503, 'RUNTIME_HISTORY_UNSUPPORTED', 'Native turn history is not supported');
    if(method==='thread/read'&&isObject(error)&&error.code===-32601&&isObject(params)&&params.includeTurns===true&&message==='list_turns is not supported yet')return runtimeError(503,'RUNTIME_HISTORY_UNSUPPORTED','Native turn history is not supported');
    if (method === 'thread/turns/list' && isObject(error) && error.code===-32600 && isObject(params) && typeof params.threadId === 'string'
      && message === `thread ${params.threadId} is not materialized yet; thread/turns/list is unavailable before first user message`) {
      return runtimeError(503, 'RUNTIME_HISTORY_NOT_MATERIALIZED', '会话历史尚未物化，请稍后重新同步。');
    }
    if (method === 'thread/read' && /^thread not loaded(?::|$)/i.test(message.trim())) return runtimeError(404, 'RUNTIME_THREAD_NOT_LOADED', 'Thread is not loaded in the native runtime');
    if (method?.startsWith('thread/') && /(?:record|thread) not found/i.test(message)) return runtimeError(404, 'RUNTIME_NOT_FOUND', 'Thread was not found');
    if ((method==='thread/start'||method==='turn/start'||method==='turn/steer')&&isObject(error)&&error.code===-32602) {
      const rejected=runtimeError(400,'RUNTIME_TURN_REJECTED','Native Codex rejected the request parameters; edit the message or settings and retry');
      if (error.data?.input_error_code==='input_too_large') return Object.assign(rejected,{nativeReason:'inputTooLarge'});
      return rejected;
    }
    if (/timed out|uncertain/i.test(message)) return runtimeError(504, 'RUNTIME_RESULT_UNKNOWN', 'Codex did not confirm the operation; its result is unknown');
    if (/active writer|already.*active|in use/i.test(message)) return runtimeError(409, 'RUNTIME_THREAD_CONFLICT', 'Thread is active in another client; release it there before continuing');
    if((method==='thread/archive'||method==='thread/unarchive')&&isObject(error)&&Number.isSafeInteger(error.code)&&
        ([-32600,-32601,-32602].includes(error.code)||/^(?:thread )?(?:archive|unarchive)(?: is)? (?:denied|not permitted|not allowed)\b/i.test(message))){
      return runtimeError(409,'RUNTIME_ARCHIVE_REJECTED','Native Codex rejected the archive change.');
    }
    if(method==='thread/settings/update'&&isObject(params)&&hasOwn(params,'cwd')&&isObject(error)&&[-32601,-32602].includes(error.code)){
      return runtimeError(409,'RUNTIME_CWD_REJECTED','Native Codex rejected the working directory change.');
    }
    return runtimeError(503, 'RUNTIME_UNAVAILABLE', 'Native Codex runtime is unavailable');
  }

  private requireString(value: unknown, name: string): asserts value is string {
    if (typeof value !== 'string' || !value) throw runtimeError(400, 'RUNTIME_INVALID_INPUT', `${name} must be a non-empty string`);
  }

  private requireRequestId(value: unknown): asserts value is string {
    this.requireString(value, 'clientRequestId');
    if (value.length > 200) throw runtimeError(400, 'RUNTIME_INVALID_INPUT', 'clientRequestId is too long');
  }
}
