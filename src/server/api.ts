import {ProjectCreation} from './project-creation.ts';
import {createHash} from 'node:crypto';
import {requireNative} from '../adapters/codex/registration.ts';
import type {Maintenance} from './maintenance.ts';
import { join, resolve, isAbsolute } from 'node:path';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import {sharedResource} from './shared-resources.ts';
import {nativeConversationScope,nativeImageCurrent,nativeNotificationCurrent,type Runtime} from '../codex/runtime.ts';
import {turnNotStartedErrors} from '../codex/runtime-errors.ts';
import type { Projects } from '../projects.ts';
import { FILE_SAVE_BODY_LIMIT, pathKey } from '../projects.ts';
import { MetadataStore,type DirectoryAccess } from './metadata.ts';
import {ProjectCatalog} from './project-catalog.ts';
import {homedir} from 'node:os';
import { AccountUsage } from './account-usage.ts';
import {SharedClientState,sharedStateUnavailable,type SessionQuery} from './shared-client-state.ts';
import {AsyncInputs} from './async-input.ts';
import { parseTestReport } from './test-reports.ts';
import type { UploadService } from './uploads.ts';
import {prepareAgyAttachments} from './agy-attachments.ts';
import {renderNativeImage} from './native-images.ts';
import {settingsError} from '../codex/settings.ts';
import type {DiagnosticEvent} from './diagnostics.ts';
import {registerRichPreviewRoutes} from './rich-preview.ts';
import {eventHeartbeatMs} from './event-stream.ts';
import {ConversationDirectory} from './conversation-directory.ts';
import {reconcileLegacyNativeMetadata,registerConversationManagement} from './conversation-management.ts';
import {registerConversationAttention} from './conversation-attention.ts';
import {createWorkbench} from './workbench.ts';
import type {ActivityDays} from '../shared/workbench.ts';
import {registerConversationTurns,withNativeBinding} from './conversation-turns.ts';
import {buildProjectMemoryDelivery} from '../orchestration/conversation-handoff.ts';
import {NativeFirstMemoryReceipts} from '../orchestration/conversation-first-memory.ts';
import {NativeCreationReceipts} from '../orchestration/native-creation-receipts.ts';
import {originalFirstMemoryItem,originalFirstMemoryTurns} from '../adapters/codex/first-memory-projection.ts';
import type {NotificationKind,RoundNotification} from '../shared/conversation-turns.ts';
import type {ConversationAgent,ConversationDriver} from '../orchestration/conversation-turns.ts';
import type {ProjectMemorySnapshotReader,RecordAgentConversationMemory,VerifyProjectMemorySource} from '../shared/project-memory.ts';
import type {EditorConversations} from '../orchestration/editor-conversations.ts';
import {conversationDataKey,validConversationId,validConversationSourceId,type ConversationAlias,type ConversationIdentity} from '../orchestration/conversation-identities.ts';
import type {AgentCatalogOptions,ConversationNavigation} from '../shared/agents.ts';
import {GitService,type GitAccess} from './git/service.ts';
import {worktreesOverlap} from './git-access.ts';
import {gitTextCapability,type GitTextProvider} from './git-ai.ts';

const text = { type: 'string', minLength: 1, maxLength: 12_000 };
const short = { type: 'string', minLength: 1, maxLength: 120 };
const requestId = { type: 'string', minLength: 8, maxLength: 128, pattern: '^[a-zA-Z0-9_-]+$' };
const body = (properties: Record<string, unknown>, required: string[] = Object.keys(properties)) => ({
  body: { type: 'object', additionalProperties: false, properties, required },
});
const params = (request: FastifyRequest) => request.params as { threadId: string; requestId: string; turnId: string; itemId: string };
const conversationError=(statusCode:number,code:string,message:string)=>Object.assign(new Error(message),{statusCode,code});
const missingConversation=()=>conversationError(404,'CONVERSATION_NOT_FOUND','Conversation not found.');
const invalidConversation=()=>conversationError(400,'CONVERSATION_INVALID','Invalid conversation identifier.');
const changedConversationScope=()=>conversationError(409,'CONVERSATION_SCOPE_CHANGED','This conversation belongs to a different data scope.');
const unattributedConversationData='Some older Web metadata, answers or attachments could not be verified for this conversation.';
const directoryIdentity=(conversationId:string)=>({conversationId,canonicalUrl:'/conversations/'+conversationId});
type CreatedConversationIdentity=ReturnType<typeof directoryIdentity>|{conversationId?:never;canonicalUrl?:never;identityWarning?:string};
const navigation=({conversationId,source,sourceId,agentId}:ConversationIdentity):ConversationNavigation=>({
  conversationId,source,sourceId,agentId,conversationUrl:directoryIdentity(conversationId).canonicalUrl,
  legacyUrl:(source==='native'?'/sessions/':'/agent-conversations/')+encodeURIComponent(sourceId),
});
const sessionSource=(url:string|undefined)=>url?.startsWith('/api/sessions/:threadId')?'native'
  :url?.startsWith('/api/agent-conversations/:id')?'editor':undefined;
const gitWorkspaceRoute=(url:string|undefined)=>/^\/api\/(?:sessions\/:threadId|projects\/:workspaceId)\/git\/(?:operations|fetch)$/.test(url??'');
function readSignal(reply: FastifyReply): AbortSignal {
  const controller = new AbortController();
  reply.raw.once('close', () => { if (!reply.raw.writableEnded) controller.abort(); });
  return controller.signal;
}

export function registerApi(app: FastifyInstance, options: {
  dataDir: string; runtime?: Runtime; maintenance?:Maintenance; projects: Projects; authenticated: (request: FastifyRequest) => () => boolean;
  uploads?: UploadService; uploadOwner?: (request:FastifyRequest)=>string;
  catalogOwner?:(request:FastifyRequest)=>string;
  createEditorSession?: EditorConversations['create'];
  editorConversations?: ()=>EditorConversations;
  conversationDrivers?:Partial<Record<ConversationAgent,ConversationDriver>>;
  gitTextProvider?:GitTextProvider;
  projectMemorySnapshot?:ProjectMemorySnapshotReader;
  recordAgentConversationMemory?:RecordAgentConversationMemory;
  notifyRound?:(id:string,notice:RoundNotification)=>void;
  diagnostic?: (event:DiagnosticEvent)=>void;
}) {
  const { runtime, projects } = options;
  const nativeRuntime=()=>requireNative(runtime);
  const empty = { type: 'object', additionalProperties: false, properties: {} };
  const passiveConversationRead=(request:FastifyRequest)=>
    (request.method==='GET'||request.method==='HEAD')&&request.headers['x-codex-read-mode']==='passive';
  const deferredConversationRead=(request:FastifyRequest,error:unknown)=>
    passiveConversationRead(request)&&(error as {code?:string})?.code==='RUNTIME_BACKGROUND_DEFERRED';
  const duringConversationRequest=<T>(request:FastifyRequest,work:()=>Promise<T>)=>{
    const hold=()=>runtime?.duringConversationRequest?runtime.duringConversationRequest(work):work();
    return passiveConversationRead(request)&&runtime?.background?runtime.background(hold):hold();
  };
  app.addHook('onRoute', route => {
    if(route.url.startsWith('/api/conversations/:id')){
      const handler=route.handler;
      route.handler=async function(request,reply){
        try{return await duringConversationRequest(request,async()=>handler.call(this,request,reply));}
        catch(error){if(deferredConversationRead(request,error))return {deferred:true};throw error;}
      };
    }
    if (!route.url.startsWith('/api/projects') && !route.url.startsWith('/api/project-catalog') && !route.url.startsWith('/api/sessions')) return;
    const fields: Record<string, unknown> = {};
    if(route.url.includes(':workspaceId'))fields.workspaceId={type:'string',pattern:'^[a-f0-9]{24}$'};
    if (route.url.includes(':threadId')) fields.threadId = { ...short, pattern: '^[a-zA-Z0-9-]+$' };
    if (route.url.includes(':requestId')) fields.requestId = { ...short, maxLength: 256, pattern: '^[a-zA-Z0-9:_-]+$' };
    for (const name of ['turnId', 'itemId']) if (route.url.includes(':' + name)) fields[name] = { ...short, maxLength: 256, pattern: '^[a-zA-Z0-9:_-]+$' };
    if(route.url.includes(':imageId'))fields.imageId={type:'string',pattern:'^[a-f0-9]{64}$'};
    route.schema = { querystring: empty, ...route.schema,
      ...(Object.keys(fields).length ? { params: { ...empty, required: Object.keys(fields), properties: fields } } : {}),
      ...(/\/(release|refresh|release-on-leave|cancel-release)$/.test(route.url) ? { body: empty } : {}),
    };
  });
  const metadata = new MetadataStore(join(options.dataDir, 'metadata.sqlite'));
  const projectCreation=new ProjectCreation(metadata.db,projects);
  const firstMemory=new NativeFirstMemoryReceipts(metadata.db);
  const nativeCreation=new NativeCreationReceipts(metadata.db);
  const legacyUploadOrigin=metadata.db.prepare('SELECT scope,account FROM legacy_native_metadata WHERE threadId=?');
  const competingUploadOrigin=metadata.db.prepare("SELECT 1 FROM conversation_identities WHERE source='native' AND sourceId=? AND scope<>? LIMIT 1");
  const nativeFirstMemory=firstMemory.byThread.bind(firstMemory);
  const proofs=new WeakMap<FastifyRequest,string>();
  const nativeProofCurrent=new WeakMap<FastifyRequest,()=>boolean>();
  const dataKey=(request:FastifyRequest,threadId:string)=>{
    const id=proofs.get(request);
    return id?conversationDataKey(id):threadId;
  };
  const verifiedDataKey=(sourceId:string,proof:object,bindMissing=false)=>{
    const scope=nativeConversationScope(proof);
    const existing=scope&&(metadata.conversations.findByAlias('native',scope,sourceId)||
      (bindMissing&&bind({source:'native',scope,sourceId,agentId:'codex'})));
    return existing?conversationDataKey(existing.conversationId):undefined;
  };
  async function receiptWriteKey(request:FastifyRequest,threadId:string){
    const known=proofs.get(request);
    if(known)return conversationDataKey(known);
    const binding=await legacyManagementBinding(request,threadId,true);
    if(binding)return conversationDataKey(binding.conversationId);
    if(metadata.conversations.hasSourceId('native',threadId))throw changedConversationScope();
    return threadId;
  }
  function editorAlias(sourceId:string,expectedScope?:string):ConversationAlias{
    const editor=options.editorConversations?.();
    if(!editor)throw missingConversation();
    if(expectedScope!==undefined&&editor.conversationScope!==expectedScope)throw changedConversationScope();
    return {source:'editor',scope:editor.conversationScope,sourceId,agentId:editor.conversationAgentId(sourceId)};
  }
  app.addHook('preValidation',async request=>{
    if(!sessionSource(request.routeOptions.url)&&!gitWorkspaceRoute(request.routeOptions.url))return;
    const query=request.query as Record<string,unknown>|undefined;
    const fromUrl=query?.webConversation,fromHeader=request.headers['x-web-conversation'];
    if(fromUrl!==undefined){
      if(!['GET','HEAD'].includes(request.method))throw invalidConversation();
      delete query!.webConversation;
    }
    if(fromHeader!==undefined&&fromUrl!==undefined&&fromHeader!==fromUrl)throw invalidConversation();
    const proof=fromHeader??fromUrl;
    if(proof===undefined)return;
    if(typeof proof!=='string'||!validConversationId(proof))throw invalidConversation();
    proofs.set(request,proof);
  });
  app.addHook('onRoute',route=>{
    const source=sessionSource(route.url);
    // These routes share the same workspace lock and identity checks across both URL shapes.
    if(!source||route.method==='POST'&&gitWorkspaceRoute(route.url))return;
    const writer=route.method==='POST'&&/\/(open|messages|abort|answer|respond|fork|cancel|permissions|release|release-on-leave|cancel-release)$/.test(route.url);
    const workspaceMutation=source==='native'&&route.method==='POST'&&/\/files\/(save|create|rename|delete)$/.test(route.url);
    const workspaceAccess=source==='native'&&/\/(?:(?:files|git)(?:\/|$)|(?:test-reports|rich-preview)$)/.test(route.url);
    const editorModels=source==='editor'&&route.method==='GET'&&route.url.endsWith('/models');
    const handler=route.handler;
    route.handler=async function(request,reply){
      const proof=proofs.get(request);
      const requested=request.params as {threadId?:string;id?:string};
      const rawId=(source==='native'?requested.threadId:requested.id)!;
      const invoke=async()=>handler.call(this,request,reply);
      const readEditorModels=async (binding:ConversationIdentity)=>{
        const opts=request.query as AgentCatalogOptions;
        const result=await turns.capabilities(binding.conversationId,binding.agentId,opts);
        if(opts.model!==undefined&&!options.authenticated(request)())return reply.code(401).send({error:'Authentication required',code:'AUTH_REQUIRED'});
        return result;
      };
      const write=(id?:string,scope?:string)=>{
        if(id&&(workspaceMutation||workspaceAccess&&turns.hasWorkspaceChange(id)))return turns.workspaceOperation(id,invoke);
        if(!writer||!id)return invoke();
        const message=route.url.endsWith('/messages');
        const checkProjectMemory=message&&(source==='native'
          ? !!firstMemory.byThread(scope,rawId)?.projectMemory.included.length
          : options.editorConversations?.()?.hasFirstProjectMemory(rawId)===true);
        return turns.legacyWrite(id,invoke,scope&&(message||route.url.endsWith('/open'))
          ?{scope,nativeSessionId:rawId,message:message?true:undefined}:undefined,checkProjectMemory,message);
      };
      if(!proof){
        if(source==='editor'){
          const editor=options.editorConversations?.();
          if(!editor)return invoke();
          const binding=metadata.conversations.findByAlias(source,editor.conversationScope,rawId);
          if(binding&&turns.managed(binding.conversationId)){
            await verifyManagedScope(binding);
            if(editorModels)return readEditorModels(binding);
          }
          return write(binding?.conversationId);
        }
        const legacyOwned=metadata.hasLegacyNativeMetadataOwner(rawId);
        if(!legacyOwned&&!writer&&!workspaceMutation&&!turns.mayOwnNative(rawId))return invoke();
        if(!metadata.conversations.hasSourceId(source,rawId)&&!turns.mayOwnNative(rawId))return invoke();
        const guarded=()=>nativeRuntime().withConversationScope(undefined,async scope=>{
          const owner=turns.nativeOwner(scope,rawId),root=owner&&metadata.conversations.findById(owner);
          if(root&&turns.managed(root.conversationId))await verifyManagedScope(root);
          const alias=metadata.conversations.findByAlias(source,scope,rawId),id=owner??alias?.conversationId;
          const account=alias?metadata.legacyNativeMetadataAccount(alias.conversationId):undefined;
          if(account||id&&turns.hasWorkspaceChange(id))return withNativeBinding(runtime,scope,account??(id?turns.nativeBinding(id)?.account:undefined),async(_scope,current)=>{
            nativeProofCurrent.set(request,current);
            return write(id,scope);
          });
          return write(id,scope);
        });
        if(legacyOwned&&request.headers['x-codex-read-mode']==='passive'&&['GET','HEAD'].includes(request.method)){
          try{return await nativeRuntime().background(guarded);}
          catch(error){if((error as {code?:string})?.code==='RUNTIME_BACKGROUND_DEFERRED')return {deferred:true};throw error;}
        }
        return guarded();
      }
      const binding=metadata.conversations.findById(proof);
      if(!binding||binding.source!==source||binding.sourceId!==(source==='native'?requested.threadId:requested.id))throw missingConversation();
      if(source==='editor'){
        if(editorAlias(binding.sourceId,binding.scope).agentId!==binding.agentId)throw changedConversationScope();
        if(turns.managed(proof)){
          await verifyManagedScope(binding);
          if(editorModels)return readEditorModels(binding);
        }
        return write(proof);
      }
      const owner=turns.nativeOwner(binding.scope,rawId)??proof,managed=turns.managed(owner);
      const checkAccount=managed||turns.hasWorkspaceChange(owner);
      const account=metadata.legacyNativeMetadataAccount(proof)??(checkAccount?turns.nativeBinding(owner)?.account:undefined);
      const guarded=()=>withNativeBinding(runtime,binding.scope,account,async(_scope,current)=>{
        nativeProofCurrent.set(request,current);
        if(request.method==='POST'&&/\/(open|messages|abort|answer|respond|cwd|name|archive|files\/(?:save|create|rename|delete))$/.test(route.url)){
          if(metadata.management.read(binding.conversationId).pending)throw conversationError(409,'CONVERSATION_MANAGEMENT_PENDING','An archive request is waiting for confirmation.');
          const webArchive=route.url.endsWith('/archive')&&turns.bindingCount(owner)>1;
          if(!webArchive)await nativeRuntime().assertConversationWritable(binding.sourceId);
        }
        return write(writer||workspaceAccess?turns.nativeOwner(binding.scope,rawId)??proof:undefined,binding.scope);
      });
      if(request.headers['x-codex-read-mode']==='passive'&&['GET','HEAD'].includes(request.method)){
        try{return await nativeRuntime().background(guarded);}
        catch(error){if((error as {code?:string})?.code==='RUNTIME_BACKGROUND_DEFERRED')return {deferred:true};throw error;}
      }
      return guarded();
    };
  });
  const bind=(alias:ConversationAlias)=>metadata.conversations.bindBatch([alias])[0];
  function secondaryRoot(scope:string,nativeId:string){
    const owner=turns.nativeOwner(scope,nativeId);
    const root=owner?metadata.conversations.findById(owner):null;
    return root&&(root.source!=='native'||root.scope!==scope||root.sourceId!==nativeId)?root:undefined;
  }
  function managedNativeScope(binding:ConversationIdentity){
    const native=turns.nativeBinding(binding.conversationId);
    const scope=binding.source==='native'?binding.scope:native?.scope;
    const accounts=new Set([metadata.legacyNativeMetadataAccount(binding.conversationId),metadata.nativeHeaderAccount(binding.conversationId),native?.account].filter((value):value is string=>!!value));
    if(accounts.size>1||accounts.size&&!scope)throw changedConversationScope();
    return {scope,account:accounts.values().next().value};
  }
  async function verifyManagedScope(binding:ConversationIdentity){
    if(binding.source==='editor'&&editorAlias(binding.sourceId,binding.scope).agentId!==binding.agentId)throw changedConversationScope();
    const {scope,account}=managedNativeScope(binding);
    if(scope)return withNativeBinding(runtime,scope,account,async(_scope,current)=>current);
  }
  app.addHook('preHandler',async(request,reply)=>{
    const path=request.routeOptions.url??'';
    const canonicalChild=path.startsWith('/api/conversations/:id/');
    const nativeManagement=request.method==='POST'&&/^\/api\/sessions\/:threadId\/(archive|unarchive|name|metadata(?:\/clear)?)$/.test(path);
    if(!(canonicalChild||nativeManagement)||!options.authenticated(request)())return;
    const check=async()=>{
      let root:ConversationIdentity|undefined;
      if(canonicalChild){
        const binding=metadata.conversations.findById((request.params as {id:string}).id);
        if(binding?.source==='native')root=secondaryRoot(binding.scope,binding.sourceId);
        const scopedTimeline=request.method==='GET'&&path.endsWith('/timeline')&&binding&&turns.managed(binding.conversationId);
        if(binding&&(root||!scopedTimeline&&metadata.legacyNativeMetadataAccount(binding.conversationId)||path.endsWith('/management')&&turns.managed(binding.conversationId)))await verifyManagedScope(binding);
      }else{
        const {threadId}=request.params as {threadId:string};
        if(!turns.mayOwnNative(threadId))return;
        const proof=proofs.get(request),binding=proof&&metadata.conversations.findById(proof);
        if(proof&&(!binding||binding.source!=='native'||binding.sourceId!==threadId))throw missingConversation();
        root=await nativeRuntime().withConversationScope(binding?binding.scope:undefined,async scope=>secondaryRoot(scope,threadId));
      }
      if(root){
        await verifyManagedScope(root);
        return reply.code(409).send({code:'CONVERSATION_ALIAS_MOVED',error:'Open the linked conversation to continue.',canonicalUrl:directoryIdentity(root.conversationId).canonicalUrl});
      }
    };
    if(!canonicalChild)return check();
    try{return await duringConversationRequest(request,check);}
    catch(error){if(deferredConversationRead(request,error))return reply.send({deferred:true});throw error;}
  });
  function creationIdentity(alias:()=>ConversationAlias|undefined,requestId:string):CreatedConversationIdentity{
    try{
      const confirmed=alias();
      if(confirmed)return directoryIdentity(bind(confirmed).conversationId);
    }catch{
      try{options.diagnostic?.({event:'conversation_identity_write_failed',requestId});}catch{/* The session was already created. */}
      return {identityWarning:'The conversation was created. Its stable link could not be saved.'};
    }
    return {};
  }
  async function resolveAlias(source:ConversationAlias['source'],sourceId:string,expected?:ConversationIdentity){
    if(expected){
      const root=expected.source==='native'&&secondaryRoot(expected.scope,sourceId);
      if(root||turns.managed(expected.conversationId))await verifyManagedScope(expected);
      if(root){await verifyManagedScope(root);return {...navigation(root),managed:true,aliasUrl:directoryIdentity(expected.conversationId).canonicalUrl};}
      if(turns.managed(expected.conversationId))return {...navigation(expected),managed:true};
    }
    const alias=source==='editor'?editorAlias(sourceId,expected?.scope)
      :{source,scope:await nativeRuntime().readConversationAlias(sourceId,expected?.scope),sourceId,agentId:'codex'};
    const root=source==='native'&&secondaryRoot(alias.scope,sourceId);
    if(root){await verifyManagedScope(root);return {...navigation(root),managed:true,aliasUrl:'/sessions/'+encodeURIComponent(sourceId)};}
    const existing=expected??metadata.conversations.findByAlias(alias.source,alias.scope,alias.sourceId);
    if(existing&&existing.agentId!==alias.agentId)throw changedConversationScope();
    const binding=existing??bind(alias),result=navigation(binding);
    const managed=turns.managed(result.conversationId);
    if(managed||turns.hasWorkspaceChange(result.conversationId)||metadata.legacyNativeMetadataAccount(result.conversationId))await verifyManagedScope(binding);
    return managed?{...result,managed}:result;
  }
  app.get('/api/conversations/:id',{schema:{querystring:empty}},async(request,reply)=>{
    if(!options.authenticated(request)())return reply.code(401).send({error:'Authentication required',code:'AUTH_REQUIRED'});
    const {id}=request.params as {id:string};
    if(!validConversationId(id))throw invalidConversation();
    const existing=metadata.conversations.findById(id);
    if(!existing)throw missingConversation();
    try{return await resolveAlias(existing.source,existing.sourceId,existing);}
    catch(error){
      if(![409,503].includes((error as {statusCode?:number}).statusCode??0)||!turns.managed(id))throw error;
      const {timeline}=await turns.readVersioned(id,()=>false,{});
      if(!timeline?.restrictedSources?.length||!options.authenticated(request)())throw error;
      return {conversationId:id,conversationUrl:'/conversations/'+id,managed:true,restrictedSources:timeline.restrictedSources};
    }
  });
  app.get('/api/conversation-aliases/:source/:id',{schema:{querystring:empty}},async(request,reply)=>{
    if(!options.authenticated(request)())return reply.code(401).send({error:'Authentication required',code:'AUTH_REQUIRED'});
    const {source,id}=request.params as {source:string;id:string};
    if((source!=='native'&&source!=='editor')||!validConversationSourceId(id))throw invalidConversation();
    return resolveAlias(source,id);
  });
  const accountUsage=new AccountUsage(runtime,metadata.db);
  const inputs=new AsyncInputs(metadata.db,runtime);
  app.post('/api/sessions/:threadId/turns/:turnId/items/:itemId/answer',{schema:body({answers:{type:'array',minItems:1,maxItems:20,items:text},clientRequestId:requestId,expectedTurnId:short},['answers','clientRequestId'])},async request=>{
    const {threadId,turnId,itemId}=params(request);
    return inputs.answer(threadId,turnId,itemId,request.body as any,await receiptWriteKey(request,threadId));
  });
  app.get('/api/account/usage',{schema:{querystring:{type:'object',additionalProperties:false,properties:{refresh:{type:'string',enum:['true']}}}}},async request=>shared.readUsage((request.query as any).refresh==='true',request.headers['x-codex-read-mode']==='passive'));
  app.post('/api/account/usage/reset',{schema:{...body({accountId:{type:'string',pattern:'^[a-f0-9]{64}$'},creditId:{type:'string',minLength:1,maxLength:512},idempotencyKey:{type:'string',format:'uuid'}}),querystring:empty}},async request=>accountUsage.reset(request.body as any));
  const currentNativeBinding=(threadId:string)=>{
    const scope=runtime?.currentConversationScope?.();
    return scope?metadata.conversations.findByAlias('native',scope,threadId):null;
  };
  const readMeta = (threadId:string,key=threadId) => {
    try{
      const row=metadata.get(key);
      const binding=key!==threadId?metadata.conversations.findById(key.slice('web:'.length)):null;
      if(binding?.source==='native'){
        const scoped=metadata.nativeManagementMetadata(binding,undefined,row??undefined);
        if(scoped)return scoped;
      }
      return row?{...row,thread_id:threadId}:null;
    }catch{return null;}
  };
  async function nativeMetadataAccess(ids:string[],scope?:string,notify=false):Promise<DirectoryAccess&{current?:()=>boolean}>{
    if(!scope||!ids.some(id=>metadata.hasLegacyNativeMetadata(id)))return {scope};
    const proof=await nativeRuntime().conversationAccount().catch(()=>undefined);
    const current=()=>scope===nativeRuntime().currentConversationScope()&&!!proof?.current();
    const access={scope,account:proof?.identity,current};
    const matched=await reconcileLegacyNativeMetadata(nativeRuntime(),metadata,ids,access).catch(error=>{
      if((error as {code?:string})?.code==='RUNTIME_BACKGROUND_DEFERRED')throw error;
    });
    if(notify&&matched?.adopted){shared.invalidateSessions('metadata');closeInvalid();}
    return access;
  }
  function verifiedMetadataKey(id:string,access:DirectoryAccess&{current?:()=>boolean},bindingKey?:string){
    const binding=access.scope&&metadata.conversations.findByAlias('native',access.scope,id);
    if(binding){
      const account=metadata.legacyNativeMetadataAccount(binding.conversationId);
      if((!account||account===access.account&&access.current?.()===true)&&(!bindingKey||bindingKey===conversationDataKey(binding.conversationId)))
        return conversationDataKey(binding.conversationId);
    }
    if(!access.scope&&!bindingKey&&!metadata.hasLegacyNativeMetadata(id))return id;
  }
  const saveMeta = (threadId: string, projectPath: string | null, title: string | null,key=threadId) => {
    try {
      const previous=readMeta(threadId,key),saved=metadata.save(key, projectPath, title);
      const sameProject=previous&&(previous.project_path===null?null:pathKey(previous.project_path))===(saved.project_path===null?null:pathKey(saved.project_path));
      if(!sameProject||previous!.web_title!==saved.web_title)shared.invalidateSessions();return undefined;
    }
    catch { return 'Web metadata could not be saved; native thread history remains available.'; }
  };
  const connections = new Set<{ valid: () => boolean; close: () => void }>();
  const shared=new SharedClientState(runtime,accountUsage,
    (query,signal,previous)=>query.directory?directory.native(query,signal,previous):loadSessions(query,signal),
    options.diagnostic,()=>directory.invalidate());
  const gitService=new GitService(projects,options.dataDir,options.maintenance,(workspaceId,repository,version)=>shared.invalidateGit(workspaceId,repository,version));
  app.addHook('preHandler',async(request,reply)=>{
    if(request.method!=='GET')return;
    const resource=sharedResource(request.routeOptions.url?.slice(4)??'');
    if(!resource)return;
    // Stamp the start of the read. A change during I/O must still trigger reconciliation.
    const versions=shared.resumeVersions();
    reply.header('X-Codex-State-Instance',versions.instance).header('X-Codex-State-Version',String(versions[resource]));
  });
  const catalog=new ProjectCatalog(runtime,projects,metadata,()=>shared.invalidateProjectCatalog());
  const turns=registerConversationTurns(app,{runtime,maintenance:options.maintenance,metadata,editor:()=>options.editorConversations?.(),drivers:options.conversationDrivers,
    firstNativeProjectMemory:nativeFirstMemory,
    verifyWorkspaceForNativeProject:(workspaceId,nativeProjectId)=>catalog.verifyMoveRoot(workspaceId,nativeProjectId),
    projectMemorySnapshot:options.projectMemorySnapshot,recordAgentConversationMemory:options.recordAgentConversationMemory,
    uploads:options.uploads,uploadOwner:options.uploadOwner,
    projectForNative:thread=>projectForCwd(thread.cwd),authenticated:options.authenticated,catalogOwner:options.catalogOwner,diagnostic:options.diagnostic,deferredRead:deferredConversationRead,
    changed:()=>shared.invalidateSessions('metadata'),notify:options.notifyRound});
  registerConversationAttention(app,{runtime,metadata,projects,turns,editor:()=>options.editorConversations?.(),authenticated:options.authenticated});
  const workbench=createWorkbench(runtime,turns,metadata,projects);
  app.addHook('preClose',async()=>workbench.close());
  const activityDays={type:'integer',enum:[1,3,7,30]};
  app.get('/api/workbench/history',{schema:{querystring:{...empty,properties:{days:{type:'string',enum:['1','3','7','30']},
    summaries:{type:'string',enum:['0','1']}}}}},async(request,reply)=>{
    const {days='7',summaries}=request.query as {days?:'1'|'3'|'7'|'30';summaries?:'0'|'1'};
    const current=options.authenticated(request);
    const result=await workbench.history(Number(days) as ActivityDays,undefined,summaries!=='0');
    if(!current())throw conversationError(401,'AUTH_REQUIRED','Authentication required');
    return reply.header('cache-control','no-store').send(result);
  });
  app.post('/api/workbench/summary',{schema:body({projectId:{anyOf:[short,{type:'null'}]},days:activityDays},['projectId'])},async(request,reply)=>{
    const {projectId,days=7}=request.body as {projectId:string|null;days?:ActivityDays};
    await workbench.history(days,{projectId});
    return reply.code(202).send({accepted:true});
  });
  const directory=new ConversationDirectory(runtime,metadata,projects,catalog,()=>options.editorConversations?.(),turns);
  const management=registerConversationManagement(app,{runtime,metadata,editor:()=>options.editorConversations?.(),
    archiveWrite:(id,operation)=>turns.archiveWrite(id,operation),mixed:id=>turns.bindingCount(id)>1,
    authenticated:options.authenticated,changed:id=>{shared.invalidateSessions('metadata');workbench.visibilityChanged(id);}});
  async function legacyManagementBinding(request:FastifyRequest,id:string,wake=false){
    const proof=proofs.get(request);
    if(proof)return metadata.conversations.findById(proof);
    const known=currentNativeBinding(id),scope=runtime?.currentConversationScope?.();
    if(known){
      const account=metadata.legacyNativeMetadataAccount(known.conversationId);
      return account?withNativeBinding(runtime,known.scope,account,async()=>known):known;
    }
    if(!scope&&(!wake||typeof nativeRuntime().readConversationAlias!=='function'))return null;
    try{
      const verified=await nativeRuntime().readConversationAlias(id,scope);
      const binding=bind({source:'native',scope:verified,sourceId:id,agentId:'codex'});
      const account=metadata.legacyNativeMetadataAccount(binding.conversationId);
      return account?await withNativeBinding(runtime,binding.scope,account,async()=>binding):binding;
    }catch(error){
      if(['RUNTIME_NOT_FOUND','RUNTIME_THREAD_NOT_LOADED','RUNTIME_SUBAGENT_THREAD','RUNTIME_CONVERSATION_SCOPE_UNAVAILABLE'].includes((error as {code?:string}).code??''))return null;
      throw error;
    }
  }
  const wakeMetadataSource=(id:string)=>metadata.hasLegacyNativeMetadata(id)||metadata.conversations.hasSourceId('native',id);
  shared.setViewerListener(count=>{catalog.setViewers(count);runtime?.setViewerCount(count);});
  const catalogChanged=()=>catalog.invalidate();
  runtime?.on('projectCatalogChanged',catalogChanged);
  app.addHook('onReady',async()=>{catalog.start();});
  app.get('/api/project-catalog',async request=>passiveConversationRead(request)?catalog.read(true):duringConversationRequest(request,()=>catalog.read()));
  app.post('/api/project-catalog/:workspaceId/retry',{schema:body({},[])},async request=>duringConversationRequest(request,()=>catalog.retry((request.params as any).workspaceId)));
  const saveFork=(thread:any)=>{const change=metadata.registerFork(thread);if(change==='hard')shared.invalidateSessions('metadata');else if(change==='soft')shared.refreshSessions('fork');};
  const closeInvalid = () => { for (const connection of connections) if (!connection.valid()) connection.close(); };
  const scopeChanged=()=>{shared.invalidateSessions();closeInvalid();};
  const directoryAccountChanged=(event?:{method?:string})=>{if(!event?.method||event.method==='account/updated'){shared.invalidateSessions();closeInvalid();}};
  runtime?.on('nativeConversationScopeChanged',scopeChanged);
  runtime?.on('accountChanged',directoryAccountChanged);
  const expiry = setInterval(closeInvalid, 10_000); expiry.unref();
  app.addHook('preClose', async () => {runtime?.off('projectCatalogChanged',catalogChanged);runtime?.off('nativeConversationScopeChanged',scopeChanged);runtime?.off('accountChanged',directoryAccountChanged);await catalog.close();for (const connection of [...connections]) connection.close();shared.close();accountUsage.close(); });
  app.addHook('onClose', async () => {
    clearInterval(expiry); for (const connection of [...connections]) connection.close();
    shared.close();accountUsage.close();try{await gitService.close();await runtime?.close();}finally{metadata.close();}
  });

  async function projectForCwd(cwd: unknown) {
    return typeof cwd === 'string' && isAbsolute(cwd) && (process.platform === 'win32' || !cwd.startsWith('//'))
      ? (await projects.list()).find(p => pathKey(resolve(p.path)) === pathKey(resolve(cwd))) ?? null : null;
  }

  async function associated(threadId:string,key:string,signal?:AbortSignal,restartHistory=false){
    const snapshot = await nativeRuntime().snapshot(threadId, { window: true, signal,restartHistory });
    const withProof=key!==threadId;
    const stateKey=withProof?key:verifiedDataKey(threadId,snapshot,true);
    inputs.reconcile(stateKey??key,snapshot);
    const project = await projectForCwd(snapshot.thread.cwd);
    const scope=nativeConversationScope(snapshot);
    const access=await nativeMetadataAccess([threadId],scope,true);
    const metadataKey=verifiedMetadataKey(threadId,access,withProof?key:undefined);
    const saved=metadataKey?readMeta(threadId,metadataKey):null;
    const unclaimed=metadataKey!==threadId&&!saved&&(metadata.hasLegacyNativeMetadata(threadId)||metadata.get(threadId));
    const warning=withProof||!metadataKey||unclaimed?undefined:saveMeta(threadId,saved?.project_path??project?.path??null,null,metadataKey);
    try{saveFork(snapshot.thread);}catch{}
    return {snapshot:decorateSnapshot(snapshot,project,warning,key,stateKey,scope,{key:metadataKey}),stateKey,scope};
  }
  function decorateSnapshot(snapshot:any,project:any,warning?:string,key=snapshot.thread.id as string,stateKey?:string,scope=nativeConversationScope(snapshot),metadataOverride?:{key?:string}){
    const id=snapshot.thread.id;
    const origin=firstMemory.byThread(scope,id);
    const thread=origin&&Array.isArray(snapshot.thread.turns)?{...snapshot.thread,turns:originalFirstMemoryTurns(origin,snapshot.thread.turns)}:snapshot.thread;
    const metadataKey=metadataOverride?metadataOverride.key:key;
    return {...snapshot,thread,project,metadata:metadataKey?readMeta(id,metadataKey):null,
      inputAnswers:answerStates(id,stateKey??key,snapshot.thread.turns??[]),warning};
  }
  function answerStates(id:string,key:string,turns:any[]){
    if(key!==id)return inputs.scopedStates(id,key,turns);
    return metadata.conversations.hasSourceId('native',id)?inputs.scopedStates(id,undefined,turns):inputs.states(id);
  }

  const turnFields={model:short,effort:short,permissionMode:{type:'string',enum:['ask','auto-review','full-access','custom']},attachmentIds:{type:'array',maxItems:5,uniqueItems:true,items:{type:'string',pattern:'^[a-f0-9-]{36}$'}}};
  const newTaskFields={...turnFields,permissionMode:{type:'string',enum:[...turnFields.permissionMode.enum,'auto','accept-edits']},agentId:short,useLastTaskSettings:{type:'boolean'},recoverCreation:{type:'boolean'}};
  const readLastTaskSettings=()=>{
    try{return metadata.lastTaskSettings();}
    catch{throw sharedStateUnavailable();}
  };
  app.get('/api/last-task-settings',{schema:{querystring:empty}},async()=>readLastTaskSettings());
  async function attachments(input:any,request:FastifyRequest,threadId:string|null,createRetry?:{threadId?:string}){
    if(!input.attachmentIds?.length)return [];
    if(!options.uploads||!options.uploadOwner)throw Object.assign(new Error('Attachments unavailable'),{statusCode:503});
    const claimed=await options.uploads.claim(options.uploadOwner(request),threadId,input.clientRequestId,input.attachmentIds,createRetry).catch(error=>{
      const key=error.partial?.threadId;
      if(typeof key==='string'&&key.startsWith('web:')){
        const binding=metadata.conversations.findById(key.slice('web:'.length));
        error.partial=binding&&key===(createRetry?.threadId??threadId)?{threadId:binding.sourceId,...directoryIdentity(binding.conversationId)}:undefined;
      }
      throw error;
    });
    return claimed.inputs.map(item=>item.type==='text'?{...item,text_elements:[] as []}:item);
  }
  async function settleFailedAttachments(input:any,request:FastifyRequest,error:any,key?:string|null){
    const safe=['RUNTIME_INVALID_INPUT','RUNTIME_THREAD_BUSY','RUNTIME_THREAD_CONFLICT','RUNTIME_STEER_CONFLICT','RUNTIME_NOT_FOUND','RUNTIME_PERMISSION_UNAVAILABLE'];
    if(!input.attachmentIds?.length)return;
    if(turnNotStartedErrors.has(error.code)||(error.statusCode<500&&!error.partial?.threadId&&safe.includes(error.code))){
      await options.uploads!.rollbackClaim(options.uploadOwner!(request),input.clientRequestId);
    }else{
      const target=key===undefined?error.partial?.threadId:key;
      if(target)await options.uploads!.bindClaim(options.uploadOwner!(request),input.clientRequestId,target,{confirmed:false});
    }
  }
  function* nativeUserMessages(turns:unknown){
    if(!Array.isArray(turns))return;
    for(const turn of turns){
      if(!Array.isArray(turn?.items))continue;
      for(const item of turn.items){
        if(item?.type==='userMessage'&&typeof item.id==='string'&&typeof item.clientId==='string'&&Array.isArray(item.content)){
          yield {clientId:item.clientId,content:item.content};
        }
      }
    }
  }
  async function attachmentPreviews(request:FastifyRequest,id:string,turns:unknown,key:string,scope?:string){
    const uploads=options.uploads;
    if(!uploads||!options.uploadOwner)return [];
    if(key===id&&metadata.conversations.hasSourceId('native',id))return [];
    const owner=options.uploadOwner(request),messages=[...nativeUserMessages(turns)],frozen=legacyUploadOrigin.get(id);
    const receipts=new Map([...new Set([...uploads.acceptedRequestIds(owner,key),...messages.map(message=>message.clientId)])]
      .map(clientId=>[clientId,nativeCreation.read(clientId)]));
    const account=scope&&(frozen?.scope===scope&&frozen.account||[...receipts.values()].some(receipt=>receipt?.scope===scope&&receipt.threadId===id&&!!receipt.account))
      ?await nativeRuntime().conversationAccount().catch(()=>undefined):undefined;
    if(!options.authenticated(request)()||nativeProofCurrent.get(request)?.()===false||
      scope&&nativeRuntime().currentConversationScope()!==scope)return [];
    const legacyAllowed=(!frozen?.scope||frozen.scope===scope)&&(!frozen?.account||account?.current()===true&&account.identity===frozen.account)&&
      (!scope||!competingUploadOrigin.get(id,scope));
    const allowed=(clientId:string|undefined,source:string|null)=>{
      const receipt=clientId?receipts.get(clientId):undefined;
      if(receipt)return !!scope&&receipt.scope===scope&&receipt.threadId===id&&
        (!receipt.account||account?.current()===true&&account.identity===receipt.account);
      return source===key&&key!==id||legacyAllowed;
    };
    uploads.confirmClaims(owner,key,messages,key!==id?id:undefined,allowed);
    return uploads.listForThread(owner,key,allowed).map(item=>({...item,url:'/api/uploads/'+item.uploadId}));
  }
  function hasUnverifiedLegacyData(request:FastifyRequest,threadId:string,snapshot:any){
    const raw=metadata.get(threadId);
    const migrated=raw&&snapshot.metadata?.created_at===raw.created_at&&snapshot.metadata?.project_path===raw.project_path;
    return !!(raw&&!migrated&&(raw.favorite||raw.hidden)||(raw?.web_title&&raw.web_title!==snapshot.metadata?.web_title)||(raw?.project_path&&raw.project_path!==snapshot.metadata?.project_path)||
      Object.keys(inputs.states(threadId)).length||(options.uploads&&options.uploadOwner&&options.uploads.listForThread(options.uploadOwner(request),threadId).length));
  }
  async function createSession(input: any,request:FastifyRequest) {
    if(input.agentId&&input.agentId!=='codex'&&(input.recoverCreation===true||nativeCreation.read(input.clientRequestId)))
      throw conversationError(409,'RUNTIME_IDEMPOTENCY_CONFLICT','clientRequestId was already used for a native task.');
    if(input.agentId){
      const prepareProjectMemory=input.projectId&&options.projectMemorySnapshot
        ? ()=>buildProjectMemoryDelivery(input.prompt??'',options.projectMemorySnapshot!(input.projectId)):undefined;
      const prepareAttachments=input.attachmentIds?.length&&options.uploadOwner
        ?prepareAgyAttachments(options.uploads,options.uploadOwner(request),options.authenticated(request)):undefined;
      const editor=await options.createEditorSession?.({...input,prepareProjectMemory,prepareAttachments});
      if(editor){
        const identity=creationIdentity(()=>editorAlias(editor.threadId),request.id);
        if(!editor.foreground||!input.prompt?.trim()&&!input.attachmentIds?.length)return {...editor,...identity};
        const partial={threadId:editor.threadId,...identity};
        if(!identity.conversationId)throw Object.assign(new Error('The configured ACP conversation link is unavailable.'),{statusCode:503,partial});
        try{
          const timeline=await turns.read(identity.conversationId);
          const submitted=await turns.send(identity.conversationId,{agentId:input.agentId,text:input.prompt??'',attachmentIds:input.attachmentIds,expectedVersion:timeline.version,
            clientRequestId:input.clientRequestId,model:input.model,effort:input.effort,permissionMode:'prompt'},undefined,options.authenticated(request),prepareAttachments);
          const status=submitted.turns.find(turn=>turn.clientRequestId===input.clientRequestId)?.status??'created';
          return {...editor,...identity,status};
        }catch(error){throw Object.assign(error instanceof Error?error:new Error('Conversation could not start.'),{partial});}
      }
      if(!options.createEditorSession&&input.agentId!=='codex')throw Object.assign(new Error('Unknown agent.'),{statusCode:404,code:'AGENT_CHAT_ERROR'});
    }
    if(input.permissionMode&&!turnFields.permissionMode.enum.includes(input.permissionMode))
      throw conversationError(400,'CONVERSATION_TURN_INVALID','Unsupported permission mode for this agent.');
    const claimed=input.attachmentIds?.length&&options.uploads&&options.uploadOwner
      ?options.uploads.claimedThread(options.uploadOwner(request),input.clientRequestId):undefined;
    if(typeof claimed==='string'&&claimed.startsWith('web:')){
      const existing=metadata.conversations.findById(claimed.slice('web:'.length));
      if(!existing||existing.source!=='native')throw missingConversation();
      return duringConversationRequest(request,()=>nativeRuntime().withConversationScope(existing.scope,()=>createNativeSession(input,request,claimed)));
    }
    return duringConversationRequest(request,()=>createNativeSession(input,request));
  }

  async function createNativeSession(input:any,request:FastifyRequest,previousClaim?:string){
    const project = input.projectId ? await projects.resolve(input.projectId) : null;
    const checking=input.recoverCreation===true||!!nativeCreation.read(input.clientRequestId);
    const unverified=()=>Object.assign(new Error('The original task could not be verified. Check Recent Sessions before starting another task.'),
      {statusCode:504,code:'RUNTIME_RESULT_UNKNOWN'});
    let target=checking?{id:await recoveryProject(),assertCurrent:undefined}:await catalog.resolveCreation(project?.id,input.nativeProjectId);
    async function recoveryProject(){
      if(input.nativeProjectId===null||!project&&!input.nativeProjectId)return null;
      if(!project)throw unverified();
      const matches=await nativeRuntime().listProjects()
        .then(rows=>rows.filter(row=>row.roots.some(root=>pathKey(root.path)===pathKey(project!.path))))
        .catch(()=>[]);
      const match=input.nativeProjectId?matches.find(row=>row.id===input.nativeProjectId):matches.length===1?matches[0]:undefined;
      if(!match)throw unverified();
      return match.id;
    }
    const recoveryInputs=checking&&input.attachmentIds?.length
      ?options.uploads&&options.uploadOwner&&options.uploads.recoveryInputs(options.uploadOwner(request),input.clientRequestId,input.attachmentIds)
      :[];
    const nativeInput=checking?recoveryInputs:await attachments(input,request,null,{threadId:previousClaim});
    if(!nativeInput)throw unverified();
    let result:any;
    try{
      for(let attempt=0;;attempt++){
      try{
      result=await nativeRuntime().create({ cwd: project?.path ?? projects.root, nativeProjectId:target.id,clientRequestId: input.clientRequestId, prompt: input.prompt, model: input.model,effort:input.effort,permissionMode:input.permissionMode,...(nativeInput.length?{nativeInput}:{}) }, {
        creation:{receipts:nativeCreation,recover:input.recoverCreation},
        assertProjectCurrent:target.assertCurrent,
        ...(input.useLastTaskSettings?{read:()=>readLastTaskSettings().lastUsed}:{}),
        firstMemory:{
          projectId:project?.id,
          prepare:project&&options.projectMemorySnapshot?()=>buildProjectMemoryDelivery(input.prompt??'',options.projectMemorySnapshot!(project.id)):undefined,
          prior:(scope,clientRequestId)=>firstMemory.prior(scope,clientRequestId),
          reserve:(scope,row)=>firstMemory.reserve(scope,row),
          confirm:(scope,row,turnId,status)=>firstMemory.confirm(scope,row,turnId,status),
        },
        record:pair=>{
          let snapshot;
          try{snapshot=metadata.saveLastTaskSettings(pair);}
          catch{
            try{options.diagnostic?.({event:'last_task_settings_write_failed',requestId:request.id});}catch{/* An accepted turn remains successful. */}
            return;
          }
          shared.publishLastTaskSettings(snapshot);
          return snapshot;
        },
      });
      break;
      }catch(error:any){
        if(error.code!=='RUNTIME_PROJECT_CONTEXT_CHANGED')throw error;
        if(attempt===2)throw Object.assign(new Error('Native project synchronization failed before dispatch.'),{statusCode:503,code:'RUNTIME_PROJECT_SYNC_FAILED',dispatch:'not-started'});
        target=await catalog.resolveCreation(project?.id,input.nativeProjectId);
      }
      }
    }
    catch(error:any){
      if(error.partial?.threadId)shared.invalidateSessions();
      if(!checking&&input.attachmentIds?.length&&error.code!=='RUNTIME_LEGACY_CREATION_FOUND'){
        const receipt=nativeCreation.read(input.clientRequestId),reported=error.partial?.threadId;
        const scope=receipt?.scope??nativeConversationScope(error);
        const threadId=receipt?receipt.threadId:reported;
        const identity=scope&&threadId&&(!reported||reported===threadId)
          ?creationIdentity(()=>({source:'native',scope,sourceId:threadId,agentId:'codex'}),request.id):undefined;
        const key=identity?.conversationId?conversationDataKey(identity.conversationId):scope?null:undefined;
        if(error.code==='RUNTIME_PROJECT_SYNC_FAILED')await options.uploads!.rollbackClaim(options.uploadOwner!(request),input.clientRequestId);
        else await settleFailedAttachments(input,request,error,key);
      }
      throw error;
    }
    const scope=nativeConversationScope(result),id=result.threadId as string;
    const identity=creationIdentity(()=>scope?{source:'native',scope,sourceId:id,agentId:'codex'}:undefined,request.id);
    const key=identity.conversationId?conversationDataKey(identity.conversationId):id;
    if(nativeInput.length&&!checking)await options.uploads!.bindClaim(options.uploadOwner!(request),input.clientRequestId,key);
    const warning=result.recoveredCreation?undefined:saveMeta(id,project?.path??null,null,key);
    if(!result.recoveredCreation&&key!==id&&!readMeta(id))saveMeta(id,project?.path??null,null);
    const initialSnapshot=result.initialSnapshot&&decorateSnapshot(result.initialSnapshot,project,warning,key,undefined,scope);
    return { ...result, warning,...identity,
      ...(initialSnapshot?{initialSnapshot}:{}) };
  }

  const desktopProjectlessRoot=process.platform==='win32'?join(homedir(),'Documents','Codex'):null;
  app.get('/api/projects', async () => ({ projects: await projects.list(), workRoot:projects.root,desktopProjectlessRoot }));
  app.post('/api/model-defaults', { schema: body({ model: short, effort: short, projectId: short,expectedVersion:{type:'string',minLength:1,maxLength:512},lastTaskRevision:{type:'integer',minimum:1,maximum:Number.MAX_SAFE_INTEGER} }, ['model']) }, async request => {
    const input = request.body as {model:string;effort?:string;projectId?:string;expectedVersion?:string;lastTaskRevision?:number};
    if(!input.expectedVersion)throw settingsError(409,'SETTINGS_VERSION_REQUIRED','缺少读取时的配置版本，请刷新页面后再保存。');
    const cwd = input.projectId ? (await projects.resolve(input.projectId)).path : projects.root;
    const guard=input.lastTaskRevision===undefined?undefined:()=>{
      if(metadata.lastTaskSettings().revision!==input.lastTaskRevision)throw settingsError(409,'SETTINGS_LAST_TASK_SUPERSEDED','已有更新的任务设置。');
    };
    guard?.();
    return nativeRuntime().saveModelDefaults(cwd, input.model, input.effort,input.expectedVersion,guard);
  });
  app.post('/api/projects/refresh', async () => {const result=await projects.refresh();workbench.projectsChanged(result);await catalog.sync();void catalog.maintain();return {projects:result,workRoot:projects.root,desktopProjectlessRoot};});
  app.get('/api/models',{schema:{querystring:{type:'object',additionalProperties:false,properties:{refresh:{type:'string',enum:['true']}}}}},async request=>shared.readModels((request.query as any).refresh==='true',request.headers['x-codex-read-mode']==='passive'));
  app.post('/api/models/reload',{schema:body({mode:{enum:['normal','force']},version:{type:'string',pattern:'^[a-f0-9]{64}$'}},[])},async request=>{
    const native=nativeRuntime();
    const release=options.maintenance?.admit({source:'codex',operationId:request.id,kind:'writing',label:'Codex reload'});
    try{return {...await native.reloadModels(request.body as any),source:native.modelInfo()};}
    finally{release?.();}
  });
  app.get('/api/permission-modes',{schema:{querystring:{type:'object',additionalProperties:false,properties:{projectId:short}}}},async request=>nativeRuntime().permissionModes((request.query as any).projectId?(await projects.resolve((request.query as any).projectId)).path:projects.root));
  const projectFields = { name: short, folderName: { ...short, maxLength: 80 }, projectOnly:{type:'boolean'},initialPrompt: {...text,minLength:0}, clientRequestId: requestId, ...newTaskFields };
  for (const clone of [false, true]) {
    app.post(clone ? '/api/projects/clone' : '/api/projects', {
      schema: body({ ...projectFields, ...(clone ? { repoUrl: { ...text, maxLength: 2048 } } : {}) }, clone ? ['name','folderName','repoUrl'] : ['name','folderName']),
    }, async (request, reply) => {
      const input = request.body as any;
      if(input.projectOnly&&Object.keys(input).some(key=>!['name','folderName','repoUrl','clientRequestId','projectOnly'].includes(key)))
        return reply.code(400).send({error:'A workspace-only request contains task settings.',code:'REQUEST_VALIDATION_FAILED'});
      if ((input.initialPrompt||input.recoverCreation) && !input.clientRequestId) return reply.code(400).send({ error: 'clientRequestId required with initialPrompt or recovery' });
      const checking=input.recoverCreation===true||!!(input.clientRequestId&&nativeCreation.read(input.clientRequestId));
      if(input.projectOnly&&checking&&!projectCreation.has(input.clientRequestId))
        return reply.code(409).send({error:'This request ID already belongs to a session.',code:'PROJECT_ERROR'});
      const project = checking&&!projectCreation.has(input.clientRequestId)
        ?(await projects.list()).find(row=>pathKey(row.path)===pathKey(join(projects.root,input.folderName)))
        :await projectCreation.create(input);
      if(!project)return reply.code(504).send({error:'The original project could not be verified. Check Recent Sessions before starting another task.',code:'RUNTIME_RESULT_UNKNOWN'});
      if(!checking)catalog.invalidate();
      await workbench.projectCreated(project);
      try {
        if(input.projectOnly)return {project,nativeProjectId:null,native:{state:runtime?'pending':'unavailable'}};
        if(!input.clientRequestId){
          if(!runtime)return {project,nativeProjectId:null,native:{state:'unavailable'}};
          try{return {project,nativeProjectId:await catalog.resolve(project.id)};}
          catch(error){return {project,nativeProjectId:null,native:{state:'unavailable',error:(error as Error).message}};}
        }
        return { project, session: await createSession({ ...input, projectId: project.id, prompt: input.initialPrompt },request) };
      } catch (error: any) {
        if(error.code==='SHARED_STATE_UNAVAILABLE')return reply.code(error.statusCode).send({error:error.message,code:error.code,project});
        if(error.code==='AGENT_CHAT_ERROR')return reply.code(error.statusCode).send({error:error.message,code:error.code,project,partial:error.partial});
        const known = typeof error.code === 'string' && error.code.startsWith('RUNTIME_');
        return reply.code(known ? error.statusCode : 500).send({
          error: error.dispatch==='not-started'?error.message:!input.clientRequestId ? 'Project directory created; native project synchronization failed. Retry adding this directory.' : error.statusCode === 504 ? 'Project created; session result is uncertain. Check Recent Sessions before retrying.' : 'Project created; session could not be confirmed. Check Recent Sessions before retrying.',
          code: known ? error.code : 'SESSION_CREATION_FAILED', project, partial: known ? error.partial : undefined, nativeReason: known ? error.nativeReason : undefined,
          ...(error.dispatch==='not-started'?{dispatch:error.dispatch}:{}),
        });
      }
    });
  }
  app.get('/api/sessions', { schema: { querystring: { type: 'object', additionalProperties: false, properties: { cursor: { ...text, maxLength: 4096 }, searchTerm:{type:'string',maxLength:200}, sortKey:{type:'string',enum:['updated_at','created_at']},includeHidden:{type:'string',enum:['true','false']},archived:{type:'string',enum:['true','false']},refresh:{type:'string',enum:['true']},recovery:{type:'string',enum:['foreground','stream-ready','shared-update','manual']},directory:{type:'string',enum:['true','false']} } } } }, async (request,reply) => {
    const query=request.query as any;
    const filters:SessionQuery={cursor:query.cursor,sortKey:query.sortKey??'updated_at',archived:query.archived==='true',includeHidden:query.includeHidden==='true',searchTerm:(query.searchTerm??'').trim()};
    const passive=request.headers['x-codex-read-mode']==='passive';
    const read=()=>shared.readSessions(filters,query.refresh==='true',true,request.id,passive);
    if(query.directory!=='true'){requireNative(runtime);return read();}
    filters.directory=true;
    try{
      const result=await directory.read(filters,()=>{requireNative(runtime);return read();},passive);
      if(query.refresh==='true'&&!filters.cursor)shared.retryDirectoryContinuations(filters);
      return result;
    }
    catch(error){
      const failure=error as {code?:string;message?:string};
      if(failure.code==='SESSION_CURSOR_INVALID')return reply.code(400).send({error:failure.message,code:failure.code});
      throw error;
    }
  });
  async function loadSessions(query:SessionQuery,signal:AbortSignal){
    const {sortKey,archived,includeHidden,searchTerm}=query;
    let nativeCursor:string|null|undefined=query.cursor,forkBefore=Number.MAX_SAFE_INTEGER;
    if(query.cursor){
      try{
        if(!/^web2:[A-Za-z0-9_-]+$/.test(query.cursor))throw Error();
        const page=JSON.parse(Buffer.from(query.cursor.slice(5),'base64url').toString());
        if(!page||!['archived,forkBefore,includeHidden,native,sortKey','archived,forkBefore,includeHidden,native,searchTerm,sortKey'].includes(Object.keys(page).sort().join(','))||(page.searchTerm??'')!==searchTerm||page.sortKey!==sortKey||page.archived!==archived||page.includeHidden!==includeHidden||!Number.isSafeInteger(page.forkBefore)||page.forkBefore<1||(page.native!==null&&(typeof page.native!=='string'||!page.native||page.native.length>2048)))throw Error();
        nativeCursor=page.native;forkBefore=page.forkBefore;
      }catch{throw Object.assign(new Error('Session cursor is invalid; refresh the list'),{statusCode:400,code:'SESSION_CURSOR_INVALID'});}
    }
    signal.throwIfAborted();
    let result=nativeCursor===null?{data:[],nextCursor:null}:await nativeRuntime().list(nativeCursor,archived,sortKey,searchTerm);signal.throwIfAborted();const wanted=Math.max(1,result.data.length);const data:any[]=[],nativeIds=new Set<string>();
    // Keep hidden-heavy histories bounded; the existing Load more action continues at nextCursor.
    const seen=new Set<string>(nativeCursor?[nativeCursor]:[]);
    for(let pages=1;;pages++){
      const access=await nativeMetadataAccess(result.data.map(thread=>thread.id),nativeConversationScope(result));
      signal.throwIfAborted();
      for(const thread of result.data){
        nativeIds.add(thread.id);
        const key=verifiedMetadataKey(thread.id,access),meta=key?readMeta(thread.id,key):null;
        if(archived||includeHidden||!meta?.hidden)data.push({...thread,metadata:meta});
      }
      if(result.nextCursor&&seen.has(result.nextCursor))throw Object.assign(new Error('Native session pagination is invalid'),{statusCode:503,code:'RUNTIME_UNAVAILABLE'});
      if(data.length>=wanted||!result.nextCursor||pages>=5)break;
      signal.throwIfAborted();seen.add(result.nextCursor);result=await nativeRuntime().list(result.nextCursor,archived,sortKey,searchTerm);signal.throwIfAborted();
    }
    const candidates=metadata.knownForks(forkBefore),deadline=Date.now()+5000;let processed=0,forkReadsFailed=false;
    // ponytail: two bounded streams, sort all loaded rows in the browser; no whole-history snapshot.
    for(let offset=0;offset<candidates.length&&Date.now()<deadline;offset+=4){
      signal.throwIfAborted();
      const batch=candidates.slice(offset,offset+4);
      const rows=await Promise.all(batch.map(async candidate=>{if(nativeIds.has(candidate.id))return null;try{return await nativeRuntime().forkListHeader(candidate.id,Math.max(1,deadline-Date.now()));}catch(error){if((error as any)?.code==='RUNTIME_BACKGROUND_DEFERRED')throw error;forkReadsFailed=true;return null;}}));
      signal.throwIfAborted();
      for(const row of rows)if(row&&row.archived===archived&&!data.some(thread=>thread.id===row.thread.id)){
        const access=await nativeMetadataAccess([row.thread.id],nativeConversationScope(row));
        const key=verifiedMetadataKey(row.thread.id,access),meta=key?readMeta(row.thread.id,key):null;
        if((archived||includeHidden||!meta?.hidden)&&(!searchTerm||String(row.thread.name||meta?.web_title||'').toLowerCase().includes(searchTerm.toLowerCase())))data.push({...row.thread,metadata:meta});
      }
      processed+=batch.length;
    }
    if(processed)forkBefore=candidates[processed-1].seq;
    const forksPending=metadata.hasForksBefore(forkBefore),native=result.nextCursor;
    const nextCursor=native||forksPending?'web2:'+Buffer.from(JSON.stringify({native,forkBefore,sortKey,archived,includeHidden,searchTerm})).toString('base64url'):null;
    const time=(thread:any)=>Number(sortKey==='created_at'?thread.createdAt:thread.recencyAt??thread.createdAt)||0;
    data.sort((a,b)=>time(b)-time(a)||String(a.id).localeCompare(String(b.id)));
    return { data, nextCursor,forksPending,forkReadsFailed };
  }
  app.post('/api/sessions', { schema: body({ projectId: short,nativeProjectId:{...short,type:['string','null']}, clientRequestId: requestId, prompt: {...text,minLength:0}, ...newTaskFields }, ['clientRequestId']) }, async request => createSession(request.body,request));
  app.post('/api/sessions/:threadId/cwd',{schema:body({workspaceId:{type:'string',minLength:1,maxLength:120}})},async request=>{
    const id=params(request).threadId,{workspaceId}=request.body as {workspaceId:string};
    const authenticate=options.authenticated(request);
    return nativeRuntime().withConversationScope(undefined,async(scope,scopeCurrent)=>{
      const owner=turns.nativeOwner(scope,id);
      let identity=owner?metadata.conversations.findById(owner):metadata.conversations.findByAlias('native',scope,id);
      if(!identity){
        if(await nativeRuntime().readConversationAlias(id,scope)!==scope||!scopeCurrent())throw changedConversationScope();
        identity=bind({source:'native',scope,sourceId:id,agentId:'codex'});
      }
      if(identity.source!=='native'||identity.sourceId!==id||identity.scope!==scope)throw changedConversationScope();
      const moved=await turns.moveWorkspace(identity.conversationId,async target=>{
        const workspace=await projects.resolve(workspaceId),nativeProjectId=target.nativeProjectId;
        if(!nativeProjectId)throw conversationError(409,'RUNTIME_PROJECT_SYNC_FAILED','请选择已归属项目的会话。');
        const account=await nativeRuntime().conversationAccount();
        const projectCurrent=await catalog.verifyMoveRoot(workspaceId,nativeProjectId);
        const assertCurrent=()=>{
          if(!authenticate())throw conversationError(401,'AUTH_REQUIRED','Authentication required');
          if(!scopeCurrent()||!account.current()||target.nativeAccount!==undefined&&target.nativeAccount!==account.identity)throw changedConversationScope();
          projectCurrent();
        };
        assertCurrent();
        await nativeRuntime().assertConversationWritable(id);
        assertCurrent();
        if(pathKey(target.cwd)!==pathKey(workspace.path)&&firstMemory.byThread(scope,id)?.projectMemory.included.length){
          throw conversationError(409,'CONVERSATION_USE_CANONICAL_WRITER','This conversation has received project memory. Start a new conversation in the other workspace.');
        }
        return {cwd:workspace.path,projectId:workspace.id,apply:beforeDispatch=>nativeRuntime().setThreadCwd(id,workspace.path,nativeProjectId,{
          fromCwd:target.cwd,beforeDispatch:()=>{assertCurrent();beforeDispatch();},
        })};
      });
      return {cwd:moved.cwd,nativeProjectId:moved.nativeProjectId,workspaceId:moved.projectId};
    });
  });
  app.post('/api/sessions/:threadId/fork', { schema: body({ lastTurnId: { ...short, maxLength: 256, pattern: '^[a-zA-Z0-9:_-]+$' }, clientRequestId: requestId }) }, async request => {
    const result = await nativeRuntime().fork(params(request).threadId, request.body as { lastTurnId: string; clientRequestId: string },source=>metadata.nextForkTitle(source));
    const scope=nativeConversationScope(result),id=result.threadId;
    const identity=creationIdentity(()=>scope?{source:'native',scope,sourceId:id,agentId:'codex'}:undefined,request.id);
    const key=identity.conversationId?conversationDataKey(identity.conversationId):id;
    let warning: string | undefined;
    try{saveFork(result.header);}catch{warning='Web fork metadata could not be saved; native thread history remains available.';}
    try {
      const project=await projectForCwd(result.cwd);
      if(key!==id&&!proofs.has(request))warning=saveMeta(id,project?.path??null,null)??warning;
      warning=saveMeta(id,project?.path??null,null,key)??warning;
    }catch{warning='Web metadata could not be saved; native thread history remains available.';}
    return { threadId: result.threadId, status: result.status, warning,...(proofs.has(request)?identity:{}) };
  });
  app.get('/api/sessions/:threadId',{schema:{querystring:{type:'object',additionalProperties:false,properties:{restartHistory:{type:'string',enum:['true']}}}}}, async (request,reply) => {
    const id=params(request).threadId,key=dataKey(request,id);
    const {snapshot,stateKey,scope}=await associated(id,key,readSignal(reply),(request.query as any).restartHistory==='true');
    return {...snapshot,attachmentPreviews:await attachmentPreviews(request,id,snapshot.thread.turns,stateKey??key,scope),
      ...(key!==id&&hasUnverifiedLegacyData(request,id,snapshot)?{warning:unattributedConversationData}:{}),
      ...(key!==id&&nativeRuntime().conversationArchived(snapshot.thread)?{archived:true}:{})};
  });
  app.get('/api/sessions/:threadId/history', { schema: { querystring: { type: 'object', additionalProperties: false, required: ['before'], properties: { before: { ...short, maxLength: 256, pattern: '^[a-zA-Z0-9:_-]+$' } } } } }, async (request,reply) => {
    const id=params(request).threadId,key=dataKey(request,id);
    const page=await nativeRuntime().history(id,(request.query as any).before,readSignal(reply));
    const stateKey=key===id?verifiedDataKey(id,page,true)??key:key;
    inputs.reconcile(stateKey,{thread:{turns:page.turns}});
    const origin=firstMemory.byThread(nativeConversationScope(page),id);
    return {...page,turns:originalFirstMemoryTurns(origin,page.turns),inputAnswers:answerStates(id,stateKey,page.turns),
      attachmentPreviews:await attachmentPreviews(request,id,page.turns,stateKey,nativeConversationScope(page))};
  });
  app.get('/api/sessions/:threadId/turns/:turnId/items/:itemId/output', async request => {
    const { threadId, turnId, itemId } = params(request);
    return nativeRuntime().output(threadId, turnId, itemId);
  });
  // At most 4 MiB of thumbnails; two workers keep decoding off the history response path.
  type ImageResult=Awaited<ReturnType<typeof renderNativeImage>>;
  const thumbnails=new Map<string,ImageResult>(),decoding=new Map<string,Promise<ImageResult>>(),workers=[Promise.resolve(),Promise.resolve()];
  let nextWorker=0,pendingImages=0;
  app.get('/api/sessions/:threadId/turns/:turnId/items/:itemId/images/:imageId',{schema:{querystring:{type:'object',additionalProperties:false,properties:{size:{type:'string',enum:['thumbnail','original']}}}}},async(request,reply)=>{
    const {threadId,turnId,itemId,imageId}=request.params as any,original=(request.query as any).size==='original';
    if(pendingImages>=32)return reply.code(429).header('retry-after','2').send({error:'图片加载繁忙，请稍后重试。'});
    const authenticated=options.authenticated(request),bound=nativeProofCurrent.get(request);
    const assertCurrent=(image?:Buffer)=>{
      if(!authenticated())throw conversationError(401,'AUTH_REQUIRED','Authentication required');
      if(bound?.()===false||image&&!nativeImageCurrent(image))throw changedConversationScope();
    };
    const worker=nextWorker++%workers.length;
    pendingImages++;
    const job=workers[worker].then(async()=>{
      assertCurrent();
      const image=await nativeRuntime().image(threadId,turnId,itemId,imageId);
      assertCurrent(image);
      // The digest is a render-cache key only after the native item confirms the bytes.
      const cached=!original?thumbnails.get(imageId):undefined;
      if(cached)return {image,result:cached};
      const key=original?'original:'+imageId:imageId;
      let render=decoding.get(key);
      if(!render){
        render=renderNativeImage(image,original).then(result=>{
          if(!original){thumbnails.set(imageId,result);while(thumbnails.size>64)thumbnails.delete(thumbnails.keys().next().value!);}
          return result;
        }).finally(()=>decoding.delete(key));
        decoding.set(key,render);
      }
      return {image,result:await render};
    });
    workers[worker]=job.then(()=>{},()=>{});
    try{
      const {image,result}=await job;
      assertCurrent(image);
      return reply.header('cache-control','no-store').header('content-disposition','inline').type(result.type).send(result.bytes);
    }finally{pendingImages--;}
  });
  app.post('/api/sessions/:threadId/messages', { schema: body({ text:{...text,minLength:0}, clientRequestId: requestId, expectedTurnId:short, ...turnFields }, ['text','clientRequestId']) }, async request => {
    const input=request.body as any,id=params(request).threadId;
    const key=input.attachmentIds?.length?await receiptWriteKey(request,id):dataKey(request,id);
    const nativeInput=await attachments(input,request,key);
    try{
      const result=await nativeRuntime().send(id,{text:input.text,clientRequestId:input.clientRequestId,expectedTurnId:input.expectedTurnId,model:input.model,effort:input.effort,permissionMode:input.permissionMode,...(nativeInput.length?{nativeInput}:{})});
      if(nativeInput.length)await options.uploads!.bindClaim(options.uploadOwner!(request),input.clientRequestId,key);
      return result;
    }catch(error){await settleFailedAttachments(input,request,error,key===id?undefined:key);throw error;}
  });
  app.post('/api/sessions/:threadId/abort',{schema:body({expectedTurnId:short},[])},async request=>nativeRuntime().abort(params(request).threadId,(request.body as {expectedTurnId?:string}|undefined)?.expectedTurnId));
  for(const archived of [true,false])app.post('/api/sessions/:threadId/'+(archived?'archive':'unarchive'),{schema:body({},[])},async(request,reply)=>{
    const id=params(request).threadId,binding=await legacyManagementBinding(request,id,true);
    if(binding){
      const result=await management.legacyArchive(binding,archived);
      if(result.status==='pending')return reply.code(202).send({...result,threadId:id,archived:result.management.archived});
      return {threadId:id,archived:result.management.archived};
    }
    const result=await nativeRuntime().archive(id,archived);shared.invalidateSessions('archive');return result;
  });
  app.post('/api/sessions/:threadId/open',{schema:body({},[])},async request=>nativeRuntime().open(params(request).threadId));
  app.post('/api/sessions/:threadId/release', async request => {const result=await nativeRuntime().release(params(request).threadId);shared.refreshSessions('release');return result;});
  app.post('/api/sessions/:threadId/release-on-leave', async request => {const result=await nativeRuntime().requestRelease(params(request).threadId);shared.refreshSessions('release');return result;});
  app.post('/api/sessions/:threadId/cancel-release', async request => {const result=await nativeRuntime().cancelRelease(params(request).threadId);shared.refreshSessions('release');return result;});
  app.post('/api/sessions/:threadId/name',{schema:body({name:short},['name'])},async request=>{
    const id=params(request).threadId,name=(request.body as {name:string}).name.trim();
    if(!name)throw Object.assign(new Error('Invalid name'),{statusCode:400});
    const binding=await legacyManagementBinding(request,id,wakeMetadataSource(id));
    if(binding)await nativeMetadataAccess([id],binding.scope,true);
    const rename=async(key:string,current:()=>boolean)=>{
      await nativeRuntime().rename(id,name);
      if(!current())throw changedConversationScope();
      const previous=readMeta(id,key),value=metadata.update(key,{webTitle:name});
      shared.invalidateSessions('name');
      return {name,metadata:{...value,thread_id:id},warning:previous===null?'Web metadata created':undefined};
    };
    if(binding)return withNativeBinding(runtime,binding.scope,metadata.legacyNativeMetadataAccount(binding.conversationId),
      async(_scope,current)=>{
        if(metadata.legacyNativeMetadataPending(id,binding.scope))throw changedConversationScope();
        return rename(conversationDataKey(binding.conversationId),current);
      });
    if(metadata.hasLegacyNativeMetadata(id))throw changedConversationScope();
    return rename(id,()=>true);
  });
  app.post('/api/sessions/:threadId/metadata',{schema:body({favorite:{type:'boolean'},hidden:{type:'boolean'}},[])},async request=>{
    const id=params(request).threadId,binding=await legacyManagementBinding(request,id,wakeMetadataSource(id)),patch=request.body as {favorite?:boolean;hidden?:boolean};
    if(binding){
      const state=await management.legacyFlags(binding,patch);
      return {metadata:metadata.nativeManagementMetadata(binding,state)};
    }
    if(metadata.hasLegacyNativeMetadata(id))throw changedConversationScope();
    const value=metadata.update(id,patch);shared.invalidateSessions();return {metadata:{...value,thread_id:id}};
  });
  app.post('/api/sessions/:threadId/metadata/clear',{schema:body({},[])},async request=>{
    const id=params(request).threadId,binding=await legacyManagementBinding(request,id,wakeMetadataSource(id));
    if(binding){
      await management.legacyFlags(binding,{favorite:false,hidden:false},true);
    }else if(metadata.hasLegacyNativeMetadata(id))throw changedConversationScope();
    else metadata.clear(id);
    nativeRuntime().invalidateForkHeader(id);shared.invalidateSessions();return {metadata:null};
  });
  app.post('/api/sessions/:threadId/requests/:requestId/respond', { schema: body({ answer: { type: 'object', maxProperties: 8 } }) }, async request => nativeRuntime().respond(params(request).threadId, params(request).requestId, (request.body as any).answer));

  const boundProject=async(threadId:string)=>{const project=await projectForCwd(await nativeRuntime().threadCwd(threadId));if(!project)throw Object.assign(new Error('This thread is not bound to a project in WORK_ROOT'),{statusCode:404,code:'PROJECT_ERROR'});return project;};
  const boundFiles=async(threadId:string)=>{const cwd=await nativeRuntime().threadCwd(threadId),project=await projectForCwd(cwd);if(project)return project.id;if(typeof cwd==='string'&&isAbsolute(cwd)&&pathKey(resolve(cwd))===pathKey(resolve(projects.root)))return undefined;throw Object.assign(new Error('This thread has no readable file root in WORK_ROOT'),{statusCode:404,code:'PROJECT_ERROR'});};
  async function gitWorkspaceOperation<T>(request:FastifyRequest,expectedWorkspaceId:string|undefined,repository:string,mutating:boolean,allowUnconfirmedWriter:boolean,
    aiSelection:{model:unknown;signal:AbortSignal}|undefined,
    operation:(access:GitAccess)=>Promise<T>):Promise<T>{
    const authenticate=options.authenticated(request);
    const assertAuthenticated=()=>{if(!authenticate())throw conversationError(401,'AUTH_REQUIRED','Authentication required');};
    assertAuthenticated();
    const proof=proofs.get(request);
    if(!proof)throw conversationError(403,'GIT_CONVERSATION_REQUIRED','Open a linked conversation to use Git operations.');
    const binding=metadata.conversations.findById(proof);
    if(!binding)throw missingConversation();
    const {threadId,workspaceId}=request.params as {threadId?:string;workspaceId?:string};
    if(threadId&&(binding.source!=='native'||binding.sourceId!==threadId))throw missingConversation();
    if(workspaceId&&expectedWorkspaceId!==undefined&&workspaceId!==expectedWorkspaceId)throw changedConversationScope();
    const nativeBinding=managedNativeScope(binding),{account}=nativeBinding;
    const run=async(current:()=>boolean,admitted:boolean)=>{
      const assertWorkspace=turns.workspaceAuthority(proof);
      let writerConfirmed=true;
      const assertIdentity=()=>{
        assertAuthenticated();
        if(!current())throw changedConversationScope();
        assertWorkspace();
        const known=metadata.conversations.findById(proof);
        if(!known||known.source!==binding.source||known.scope!==binding.scope||known.sourceId!==binding.sourceId||known.agentId!==binding.agentId)throw changedConversationScope();
        const liveNative=managedNativeScope(binding);
        if(liveNative.account!==account||liveNative.scope!==nativeBinding.scope)throw changedConversationScope();
        const management=metadata.management.read(proof);
        if(management.pending)throw conversationError(409,'CONVERSATION_MANAGEMENT_PENDING','An archive request is waiting for confirmation.');
        if(management.archived)throw conversationError(409,'CONVERSATION_ARCHIVED','Restore this conversation to use Git operations.');
        turns.assertWorkspaceWriter(proof);
      };
      const readProject=async()=>{
        assertIdentity();
        let project,model:string|undefined;
        if(binding.source==='native'){
          if(secondaryRoot(binding.scope,binding.sourceId))throw changedConversationScope();
          [project,model]=await Promise.all([boundProject(binding.sourceId),nativeRuntime().assertWorkspaceWriter(binding.sourceId).catch(error=>{
            if(!allowUnconfirmedWriter||!['RUNTIME_THREAD_CONFLICT','CONVERSATION_ARCHIVE_UNVERIFIED'].includes(error.code))throw error;
            writerConfirmed=false;
            return undefined;
          })]);
        }else{
          const editor=options.editorConversations?.();
          if(!editor||editorAlias(binding.sourceId,binding.scope).agentId!==binding.agentId)throw changedConversationScope();
          const authority=await editor.workspaceAuthority(binding.sourceId,allowUnconfirmedWriter);
          if(!authority.projectId)throw changedConversationScope();
          project=await projects.resolve(authority.projectId);
          model=authority.model;
          if(!authority.writerConfirmed)writerConfirmed=false;
          if(pathKey(authority.cwd)!==pathKey(project.path))throw changedConversationScope();
          await verifyManagedScope(binding);
        }
        assertIdentity();
        if((workspaceId&&workspaceId!==project.id)||(expectedWorkspaceId!==undefined&&expectedWorkspaceId!==project.id))throw changedConversationScope();
        return {project,model};
      };
      const {project,model}=await readProject();
      const owner=createHash('sha256').update(JSON.stringify([proof,binding.source,binding.scope,binding.sourceId,account])).digest('hex');
      const authorize=async()=>{
        const {project:verified}=await readProject();
        if(verified.id!==project.id||pathKey(verified.path)!==pathKey(project.path))throw changedConversationScope();
      };
      const ai=writerConfirmed&&aiSelection?gitTextCapability(options.gitTextProvider,binding.agentId,aiSelection.model===undefined?model:aiSelection.model,authorize,aiSelection.signal):undefined;
      const result=await operation({workspaceId:project.id,owner,authorize,ai,writerConfirmed:()=>writerConfirmed,admitted:admitted?true:undefined,busy:()=>{
        const cwd=resolve(project.path,repository);
        const active=[
          ...turns.workspaceActivity(),
          ...(runtime?.workspaceActivity()??[]),
          ...(options.editorConversations?.()?.workspaceActivity()??[]),
        ];
        return active.some(path=>!path||worktreesOverlap(cwd,path));
      }});
      assertIdentity();
      return result;
    };
    const release=mutating?options.maintenance?.admit({source:'git',operationId:request.id,kind:'writing',label:'Git workspace operation'}):undefined;
    const guard=(current:()=>boolean)=>mutating?turns.workspaceOperation(proof,()=>run(current,!!release)):run(current,false);
    try{
      if(binding.source==='native')return await duringConversationRequest(request,()=>withNativeBinding(runtime,binding.scope,account,async(_scope,current)=>guard(current)));
      return await guard(()=>options.editorConversations?.()?.conversationScope===binding.scope);
    }finally{
      release?.();
    }
  }
  registerRichPreviewRoutes(app,projects,boundProject);
  const repositoryPath={type:'string',maxLength:1024};
  function gitRoutes(base:string,target:(request:FastifyRequest)=>Promise<import('../projects.ts').Project>){
    app.get(base+'/status', { schema: { querystring: { type: 'object', additionalProperties: false, properties: { staged: { type: 'string', enum: ['true','false'] } } } } }, async request => {
      const project = await target(request);
      return projects.gitStatus(project.id);
    });
    app.get(base+'/repositories',async request=>{const project=await target(request);return projects.gitRepositories(project.id);});
    app.post(base+'/fetch',{schema:body({repository:repositoryPath},[])},async request=>{
      const {repository=''}=request.body as {repository?:string};
      if(!proofs.get(request)){
        if(!options.authenticated(request)())throw conversationError(401,'AUTH_REQUIRED','Authentication required');
        const project=await target(request);
        return gitService.fetchLegacy(undefined,project.id,repository);
      }
      return gitWorkspaceOperation(request,undefined,repository,true,false,undefined,access=>gitService.fetchLegacy(access,access.workspaceId,repository));
    });
    app.post(base+'/operations',{bodyLimit:7*1024*1024},async(request,reply)=>{
      const input=request.body as {workspaceId?:unknown;repository?:unknown;mode?:unknown;model?:unknown;command?:{model?:unknown;action?:unknown;side?:unknown}}|undefined;
      if(typeof input?.workspaceId!=='string'||!/^[a-f0-9]{24}$/.test(input.workspaceId)||typeof input.repository!=='string'||input.repository.length>1024)
        throw conversationError(400,'GIT_REQUEST_INVALID','Choose a valid workspace and repository.');
      if(input.model!=null&&(typeof input.model!=='string'||input.model.length>256))
        throw conversationError(400,'GIT_REQUEST_INVALID','Choose a valid model for the linked conversation.');
      const {model,...payload}=input;
      const readOnly=input.mode==='state'||input.mode==='result'||input.mode==='preview'&&
        (input.command?.action==='compare'||input.command?.action==='resolve'&&input.command.side===undefined);
      return gitWorkspaceOperation(request,input.workspaceId,input.repository,input.mode==='execute',readOnly,{model:model===undefined?input.command?.model:model,signal:readSignal(reply)},
        access=>gitService.request(access,payload));
    });
    app.get(base+'/log',{schema:{querystring:{type:'object',additionalProperties:false,properties:{repository:repositoryPath,ref:{type:'string',minLength:1,maxLength:512},cursor:{type:'string',minLength:1,maxLength:4096}}}}},async request=>{const project=await target(request),q=request.query as any;return projects.gitLog(project.id,q.ref??'HEAD',q.cursor,q.repository);});
    app.get(base+'/commit',{schema:{querystring:{type:'object',additionalProperties:false,required:['commit'],properties:{repository:repositoryPath,commit:{type:'string',pattern:'^[0-9a-fA-F]{40,64}$'},parent:{type:'string',pattern:'^[0-9a-fA-F]{40,64}$'}}}}},async request=>{const project=await target(request),q=request.query as any;return projects.gitCommit(project.id,q.commit,q.parent,q.repository);});
    app.get(base+'/commit/diff',{schema:{querystring:{type:'object',additionalProperties:false,required:['commit','path'],properties:{repository:repositoryPath,commit:{type:'string',pattern:'^[0-9a-fA-F]{40,64}$'},parent:{type:'string',pattern:'^[0-9a-fA-F]{40,64}$'},path:{type:'string',minLength:1,maxLength:1024}}}}},async request=>{const project=await target(request),q=request.query as any;return projects.gitCommitDiff(project.id,q.commit,q.parent,q.path,q.repository);});
    app.get(base+'/files',{schema:{querystring:{type:'object',additionalProperties:false,properties:{repository:repositoryPath,staged:{type:'string',enum:['true','false','both']}}}}},async request=>{const project=await target(request),q=request.query as any;return q.staged==='both'?projects.gitFileGroups(project.id,q.repository):projects.gitFiles(project.id,q.staged==='true',q.repository);});
    app.get(base+'/diff',{schema:{querystring:{type:'object',additionalProperties:false,properties:{repository:repositoryPath,staged:{type:'string',enum:['true','false']},path:{type:'string',minLength:1,maxLength:1024}}}}},async request=>{const project=await target(request),q=request.query as any;return q.path?projects.gitFileDiff(project.id,q.path,q.staged==='true',q.repository):projects.gitDiff(project.id,q.staged==='true',q.repository);});
    app.get(base+'/diff/patch',{schema:{querystring:{type:'object',additionalProperties:false,required:['path'],properties:{repository:repositoryPath,staged:{type:'string',enum:['true','false']},path:{type:'string',minLength:1,maxLength:1024}}}}},async(request,reply)=>{const project=await target(request),q=request.query as any;const patch=await projects.gitPatch(project.id,q.path,q.staged==='true',q.repository);if(Buffer.byteLength(patch)>5*1024*1024)return reply.code(413).send({error:'Patch exceeds 5 MiB'});return reply.type('text/x-diff; charset=utf-8').header('content-disposition','attachment; filename="change.patch"').send(patch);});
  }
  gitRoutes('/api/sessions/:threadId/git',request=>boundProject(params(request).threadId));
  gitRoutes('/api/projects/:workspaceId/git',request=>projects.resolve((request.params as {workspaceId:string}).workspaceId));
  app.get('/api/projects/:workspaceId/git/image',{schema:{querystring:{type:'object',additionalProperties:false,required:['path'],properties:{
    path:{type:'string',minLength:1,maxLength:1024},v:{type:'string',maxLength:64},repository:repositoryPath,revision:{type:'string',pattern:'^(index|[0-9a-fA-F]{40,64})$'},
  }}}},async(request,reply)=>{
    const {workspaceId}=request.params as {workspaceId:string},q=request.query as {path:string;revision?:string;repository?:string};
    const bytes=await projects.readImage(workspaceId,q.path,q.revision,q.repository);
    return reply.headers({'cache-control':'no-store','x-content-type-options':'nosniff','content-security-policy':"default-src 'none'; sandbox"}).type('image/webp').send(bytes);
  });
  function fileRoutes(base:string,target:(request:FastifyRequest)=>Promise<string|undefined>,sessionFiles=false){
    const path={type:'string',minLength:1,maxLength:1024},directory={type:'string',maxLength:1024},
      name={type:'string',minLength:1,maxLength:255},workspaceId={type:'string',pattern:'^[a-f0-9]{24}$'};
    const query=(properties:Record<string,unknown>,required:string[]=[])=>({querystring:{type:'object',additionalProperties:false,properties,required}});
    const fileBody=(properties:Record<string,unknown>)=>({
      ...query({}), ...body({...properties,workspaceId},[...Object.keys(properties),...(sessionFiles?['workspaceId']:[])]),
    });
    const writableTarget=async(request:FastifyRequest,expected?:string)=>{
      const id=await target(request);
      if(!id)throw Object.assign(new Error('The workspace overview is read-only.'),{statusCode:403,code:'FILE_WRITE_FORBIDDEN'});
      if(expected!==undefined&&id!==expected)throw Object.assign(new Error('The active workspace has changed.'),{statusCode:409,code:'WORKSPACE_CHANGED'});
      return id;
    };
    app.get(base,{schema:query({directory})},async request=>projects.listFiles(await target(request),(request.query as any).directory??''));
    app.get(base+'/entry',{schema:query({path},['path'])},async request=>projects.fileEntry(await target(request),(request.query as any).path));
    app.get(base+'/content',{schema:query({path},['path'])},async request=>projects.readFile(await target(request),(request.query as any).path));
    app.get(base+'/raw',{schema:query({path},['path'])},async(request,reply)=>{
      const image=await projects.readRawImage(await target(request),(request.query as any).path);
      return reply.headers({'cache-control':'no-store','x-content-type-options':'nosniff','content-security-policy':"default-src 'none'; sandbox",'content-disposition':'inline'}).type(image.type).send(image.bytes);
    });
    app.get(base+'/image',{schema:query({path,v:{type:'string',maxLength:64},...(sessionFiles?{repository:repositoryPath,revision:{type:'string',pattern:'^(index|[0-9a-fA-F]{40,64})$'}}:{})},['path'])},async(request,reply)=>{
      const id=await target(request),q=request.query as any;
      if(id===undefined&&(q.revision!==undefined||q.repository!==undefined))return reply.code(400).send({error:'Root file previews do not support Git versions'});
      const image=await projects.readImage(id,q.path,q.revision,q.repository);return reply.headers({'cache-control':'no-store','x-content-type-options':'nosniff','content-security-policy':"default-src 'none'; sandbox"}).type('image/webp').send(image);
    });
    app.get(base+'/edit',{schema:query({path,workspaceId},['path'])},async(request,reply)=>{
      const input=request.query as {path:string;workspaceId?:string};
      const document=await projects.editFile(await writableTarget(request,input.workspaceId),input.path);
      return reply.header('cache-control','no-store').send(document);
    });
    app.post(base+'/save',{bodyLimit:FILE_SAVE_BODY_LIMIT,schema:fileBody({path,text:{type:'string'},version:{type:'string',pattern:'^[a-f0-9]{64}$'}})},async request=>{
      const input=request.body as {path:string;text:string;version:string;workspaceId?:string};
      return projects.saveFile(await writableTarget(request,input.workspaceId),input);
    });
    app.post(base+'/create',{schema:fileBody({directory,name,type:{type:'string',enum:['file','directory']}})},async request=>{
      const input=request.body as {directory:string;name:string;type:'file'|'directory';workspaceId?:string};
      return projects.createFileEntry(await writableTarget(request,input.workspaceId),input);
    });
    app.post(base+'/rename',{schema:fileBody({path,name})},async request=>{
      const input=request.body as {path:string;name:string;workspaceId?:string};
      return projects.renameFileEntry(await writableTarget(request,input.workspaceId),input);
    });
    app.post(base+'/delete',{schema:fileBody({path})},async request=>{
      const input=request.body as {path:string;workspaceId?:string};
      return projects.deleteFileEntry(await writableTarget(request,input.workspaceId),input.path);
    });
  }
  fileRoutes('/api/files',async()=>undefined);
  fileRoutes('/api/projects/:workspaceId/files',async request=>(request.params as {workspaceId:string}).workspaceId);
  fileRoutes('/api/sessions/:threadId/files',request=>boundFiles(params(request).threadId),true);
  app.post('/api/sessions/:threadId/test-reports',{schema:body({turnId:short,commandItemId:short,relativePath:{type:'string',minLength:1,maxLength:1024},format:{type:'string',enum:['junit']}},['turnId','commandItemId','relativePath','format'])},async request=>{const id=params(request).threadId,input=request.body as any,project=await boundProject(id),command=await nativeRuntime().command(id,input.turnId,input.commandItemId);return parseTestReport(projects,project.id,command,input);});

  app.get('/api/sessions/:threadId/status', { schema: { querystring: { type: 'object', additionalProperties: false, properties: { epoch: { ...short, pattern: '^[a-zA-Z0-9-]+$' } } } } }, async request => nativeRuntime().status(params(request).threadId, (request.query as any).epoch));
  function eventStream(request:FastifyRequest,reply:FastifyReply,changed?:(event:any)=>void){
    const authentic = options.authenticated(request),current=nativeProofCurrent.get(request);
    const nativeSource=sessionSource(request.routeOptions.url)==='native'?params(request).threadId:undefined;
    const owner=()=>{
      const binding=nativeSource?currentNativeBinding(nativeSource):null;
      return binding?metadata.legacyNativeMetadataAccount(binding.conversationId):undefined;
    };
    const nativeOwner=owner();
    const valid=()=>authentic()&&(current?.()??true)&&owner()===nativeOwner;
    reply.hijack();
    const stream = reply.raw;
    stream.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    let closed = false;
    const close = () => {
      if (closed) return; closed = true;
      clearInterval(heartbeat);if(changed)runtime?.off('change',changed);unsubscribe();connections.delete(connection);stream.end();
    };
    const write = (kind: string, data: unknown, id?: string) => {
      if (closed) return;
      if (stream.destroyed || stream.writableEnded) return close();
      if (!valid() || stream.writableLength > 256 * 1024) return close();
      try { stream.write(`${id ? `id: ${id}\n` : ''}event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`); }
      catch { close(); }
    };
    const heartbeat = setInterval(() => write('ping', {}), eventHeartbeatMs); heartbeat.unref();
    const connection = { valid, close }; connections.add(connection);
    let unsubscribe=()=>{};
    stream.on('error', close); stream.on('close', close);if(changed)runtime?.on('change',changed);
    const subscribe=()=>{
      write('ready',shared.resumeVersions());
      if(closed)return;
      try{write('last-task-settings',readLastTaskSettings());}
      catch{try{options.diagnostic?.({event:'last_task_settings_read_failed',requestId:request.id});}catch{/* Shared snapshots remain available. */}}
      if(closed)return;
      const unshare=shared.subscribe(valid,write);
      const leave=!closed&&request.routeOptions.url==='/api/state/events'&&(request.query as {activity?:string}).activity==='1'
        ?workbench.subscribe(frame=>write('activity',frame)):undefined;
      unsubscribe=()=>{unshare();leave?.();};
      if(closed)unsubscribe();
    };
    return {write,close,subscribe};
  }
  app.get('/api/state/events',{schema:{querystring:{...empty,properties:{activity:{type:'string',enum:['1']}}}}},async(request,reply)=>{eventStream(request,reply).subscribe();});
  app.get('/api/sessions/:threadId/events', { schema: { querystring: { type: 'object', additionalProperties: false, properties: { cursor: { type: 'string', maxLength: 160, pattern: '^[a-zA-Z0-9-]+:[0-9]+$' } } } } }, async (request, reply) => {
    const threadId = params(request).threadId;
    const proof=proofs.get(request),scope=proof?metadata.conversations.findById(proof)?.scope:undefined;
    const changed=(event:any)=>{
      if(event.threadId!==threadId)return;
      const {turn,item}=event.patch??{},origin=turn||item?.item?.type==='userMessage'?firstMemory.byThread(scope,threadId):undefined;
      const projected=origin?{...event,patch:{...event.patch,
        ...(turn?{turn:originalFirstMemoryTurns(origin,[turn])[0]}:{}),
        ...(item?{item:{...item,item:originalFirstMemoryItem(origin,item.turnId,item.item)??item.item}}:{}),
      }}:event;
      write(event.kind==='resync'?'resync':'change',projected,event.id);
    };
    const {write,subscribe}=eventStream(request,reply,changed);
    const lastId = request.headers['last-event-id'];
    const replay = nativeRuntime().replay(threadId, typeof lastId === 'string' ? lastId : (request.query as any).cursor);
    if (replay.reset) write('resync', {});
    else for (const event of replay.events) changed(event);
    subscribe();
  });
  const scopedEventKey=(binding:ConversationIdentity,threadId:string,eventKey:string)=>
    binding.source==='native'&&binding.sourceId===threadId?eventKey:'native:'+threadId+':'+eventKey;
  const notificationNative=async(event:{threadId:string;turnId?:string;itemId?:string;requestId?:string;eventKey:string;kind:NotificationKind})=>{
    if(!nativeNotificationCurrent(event))return;
    const scope=nativeConversationScope(event),sourceId=event.threadId;
    if(!validConversationSourceId(sourceId))return;
    if(!scope)return {...event,openWorkbench:true,current:()=>nativeNotificationCurrent(event)};
    if(nativeRuntime().currentConversationScope()!==scope)return;
    try{
      const id=turns.nativeOwner(scope,sourceId)??bind({source:'native',scope,sourceId,agentId:'codex'}).conversationId;
      const binding=metadata.conversations.findById(id);
      if(!binding)return;
      const proof=await verifyManagedScope(binding);
      const current=()=>nativeRuntime().currentConversationScope()===scope&&nativeNotificationCurrent(event)&&(proof?.()??true);
      if(current())return {...event,conversationId:id,eventKey:scopedEventKey(binding,sourceId,event.eventKey),current};
    }
    catch{return undefined;}
  };
  const verifyProjectMemorySource:VerifyProjectMemorySource=async(projectId,selection)=>{
    if(!validConversationId(selection.conversationId))return;
    const timeline=await turns.read(selection.conversationId);
    if(timeline.projectId!==projectId)return;
    const turn=timeline.turns.find(row=>row.id===selection.turnId);
    if(!turn||!turns.projectMemorySourceAllowed(selection.conversationId,turn)||turn.deliveryState!=='received'
      ||selection.role==='assistant'&&turn.status!=='completed')return;
    const text=selection.role==='user'?turn.text:turn.reply;
    return text?{...selection,projectId,text}:undefined;
  };
  const notificationRound=async(id:string,{nativeThreadId,eventKey,...target}:RoundNotification)=>{
    const binding=metadata.conversations.findById(id);
    if(!binding)return;
    const current=await verifyManagedScope(binding);
    return {...target,conversationId:id,eventKey:nativeThreadId?scopedEventKey(binding,nativeThreadId,eventKey):eventKey,current};
  };
  const notificationEditor=(sourceId:string,notice:RoundNotification)=>notificationRound(bind(editorAlias(sourceId)).conversationId,notice);
  const editorAcpOwner:import('../orchestration/editor-conversations.ts').EditorAcpOwner=(editorId,nativeSessionId,operation,scope)=>{
    const alias=editorAlias(editorId),id=bind(alias).conversationId;
    if(operation==='restore')turns.restoreAcpOwner(id,alias.agentId,scope??alias.scope,nativeSessionId);
    else if(operation==='claim')turns.claimAcpOwner(id,alias.agentId,scope??alias.scope,nativeSessionId,true);
    else turns.verifyAcpOwner(id,alias.agentId,scope??alias.scope,nativeSessionId);
  };
  return {closeInvalid,workbench,editorSessionsChanged:()=>shared.editorSessionsChanged(),notificationNative,notificationRound,notificationEditor,verifyProjectMemorySource,nativeFirstMemory,
    editorAcpOwner,verifyAcpProbe:(agentId:string,scope:string,nativeSessionId:string)=>turns.verifyAcpOwner(undefined,agentId,scope,nativeSessionId),
    reserveAcpModelProbe:(agentId:string,scope:string,nativeSessionId:string)=>turns.reserveAcpModelProbe(agentId,scope,nativeSessionId),conversationBusy:()=>turns.busy()};
}
