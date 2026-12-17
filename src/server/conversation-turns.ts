import {realpath} from 'node:fs/promises';
import {isAbsolute} from 'node:path';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {nativeEditorAgent} from '../adapters/editor-registry.ts';
import {nativeConversationScope,type Runtime} from '../codex/runtime.ts';
import {conversationDataKey,validConversationId} from '../orchestration/conversation-identities.ts';
import {ConversationTurns,conversationTurnError,unconfirmedWorkspaceMove,type ConversationAgent,type ConversationCapabilityOptions,type ConversationDriver,type ResolvedConversationTarget,type TurnCommand,type TurnInput} from '../orchestration/conversation-turns.ts';
import type {EditorConversations} from '../orchestration/editor-conversations.ts';
import {pathKey} from '../projects.ts';
import type {MetadataStore} from './metadata.ts';
import type {NativeFirstMemoryReader,ProjectMemorySnapshotReader,RecordAgentConversationMemory} from '../shared/project-memory.ts';
import {handoffSelectionLimit,handoffTurnIdLimit} from '../orchestration/handoff-selection.ts';
import {conversationRequirementLimit,conversationTopicTitleLimit,type ConversationTopicCommand,type TurnRecoveryCommand} from '../shared/conversation-turns.ts';
import {fixedConversationWriteCeilings,type ConversationWriteCeilingCommand} from '../shared/conversation-write-ceiling.ts';
import type {QueueTurnInput,RoundNotification} from '../shared/conversation-turns.ts';
import {agentCatalogFields,parseCatalogRefresh} from './editor-conversations.ts';
import type {UploadService} from './uploads.ts';
import {agyAttachmentIds,prepareAgyAttachments} from './agy-attachments.ts';
import {requireNative} from '../adapters/codex/registration.ts';
import type {Maintenance} from './maintenance.ts';
import {traceConversationRead,type DiagnosticEvent} from './diagnostics.ts';
import {measureConversationRead,type ConversationReadTiming} from '../shared/diagnostics.ts';

type NativeThread={cwd:string;projectId?:string|null};
const missing=()=>conversationTurnError(404,'CONVERSATION_NOT_FOUND','Conversation not found.');
const changed=()=>conversationTurnError(409,'CONVERSATION_SCOPE_CHANGED','This conversation belongs to a different data scope.');
const bounded=(maxLength:number)=>({type:'string',minLength:1,maxLength});
const object=(properties:Record<string,unknown>,required:string[]=[])=>({type:'object',properties,required,additionalProperties:false});
const agent={type:'string',pattern:'^[a-z][a-z0-9-]{0,63}$'};
const version={type:'integer',minimum:0,maximum:Number.MAX_SAFE_INTEGER};
const clientKey={type:'string',pattern:'^[a-zA-Z0-9_-]{8,128}$'};
const handoffSelection=object({requiredTurnIds:{type:'array',items:bounded(handoffTurnIdLimit),uniqueItems:true,maxItems:handoffSelectionLimit},
  acknowledgeAcpReplay:{const:true},selectedOnly:{const:true}},['requiredTurnIds']);
const selection={agentId:agent,text:{...bounded(24*1024),minLength:0},model:bounded(256),effort:{...bounded(128),minLength:0},permissionMode:bounded(64),expectedVersion:version,handoffSelection,attachmentIds:agyAttachmentIds,
  proposeProjectMemory:{const:true}};
const selectionRequired=['agentId','text','expectedVersion'];

function matchesTimeline(header:string|undefined,etag:string){
  const condition=header?.trim();
  if(!condition)return false;
  if(condition==='*')return true;
  for(const match of condition.matchAll(/(?:^|,)\s*(?:W\/)?("[\x21\x23-\x7e\x80-\xff]*")\s*(?=,|$)/g)){
    if(match[1]===etag.slice(2))return true;
  }
  return false;
}

export function withNativeBinding<T>(runtime:Runtime|undefined,scope:string,account:string|undefined,read:(scope:string,current:()=>boolean)=>Promise<T>){
  const native=requireNative(runtime);
  return native.withConversationScope(scope,async(confirmedScope,scopeCurrent)=>{
    const proof=account?await native.conversationAccount():undefined;
    const current=()=>scopeCurrent()&&(proof?.current()??true);
    if(!current()||account&&proof?.identity!==account)throw conversationTurnError(409,'CONVERSATION_BINDING_CHANGED','The verified Codex login or workspace changed.');
    const result=await read(confirmedScope,current);
    if(!current())throw changed();
    return result;
  });
}

export function registerConversationTurns(app:FastifyInstance,options:{
  runtime?:Runtime;metadata:MetadataStore;editor:()=>EditorConversations|undefined;
  projectForNative:(thread:NativeThread,id:string)=>Promise<{id:string}|null|undefined>;
  verifyWorkspaceForNativeProject?:(workspaceId:string,nativeProjectId:string)=>Promise<()=>void>;
  authenticated:(request:FastifyRequest)=>()=>boolean;changed:()=>void;notify?:(id:string,notice:RoundNotification)=>void;
  catalogOwner?:(request:FastifyRequest)=>string;
  diagnostic?:(event:DiagnosticEvent)=>void;
  deferredRead:(request:FastifyRequest,error:unknown)=>boolean;
  uploads?:UploadService;uploadOwner?:(request:FastifyRequest)=>string;
  drivers?:Partial<Record<ConversationAgent,ConversationDriver>>;
  projectMemorySnapshot?:ProjectMemorySnapshotReader;
  recordAgentConversationMemory?:RecordAgentConversationMemory;
  firstNativeProjectMemory?:NativeFirstMemoryReader;
  maintenance?:Maintenance;
}):ConversationTurns{
  const {runtime,metadata,editor}=options;
  function lookup(id:string){
    const identity=metadata.conversations.findById(id);
    if(!identity)throw missing();
    return identity;
  }
  const archived=(id:string,legacyArchive?:boolean)=>{
    const state=metadata.management.read(id,{archived:legacyArchive===true});
    return state.archived||state.pending?.field==='archived';
  };
  const drivers=options.drivers??(runtime?standaloneNativeDrivers(runtime,options.firstNativeProjectMemory):{});
  const turnCoordinator:ConversationTurns=new ConversationTurns(metadata.db,async(id,stored,partialRead):Promise<ResolvedConversationTarget>=>{
    const identity=lookup(id);
    const {source,sourceId,scope,agentId}=identity;
    const legacyAccount=metadata.legacyNativeMetadataAccount(id);
    if(source==='editor'){
      const chats=editor();
      if(!chats)throw missing();
      if(chats.conversationScope!==scope||chats.conversationAgentId(sourceId)!==agentId)throw changed();
      if(!Object.hasOwn(drivers,agentId))throw conversationTurnError(409,'CONVERSATION_AGENT_UNAVAILABLE','This editor does not have a unified conversation driver.');
      const native=turnCoordinator.nativeBinding(id),target=await chats.conversationTarget(sourceId);
      const {cwd,nativeSessionId,projectId,readNativeTurns,readImportedGap,latestTurn,commandIdentity}=target;
      let nativeCurrent:(()=>boolean)|undefined,restrictedNative:true|undefined;
      if(legacyAccount&&!native)throw changed();
      if(native){
        try{
          if(legacyAccount&&native.account&&legacyAccount!==native.account||!legacyAccount&&!native.account)throw changed();
          nativeCurrent=await withNativeBinding(runtime,native.scope,legacyAccount??native.account,async(_scope,current)=>current);
        }catch(error){
          if(!partialRead)throw error;
          restrictedNative=true;
        }
      }
      const configured=chats.registry.get(agentId)?.commandIdentity;
      const current=()=>((!configured||configured()===commandIdentity)&&(nativeCurrent?.()??true));
      return {agentId,cwd,projectId,scope:commandIdentity??scope,nativeSessionId,legacy:!commandIdentity,legacyId:sourceId,archived:archived(id),
        recordAcpTitle:(nativeId,title)=>chats.recordAcpTitle(sourceId,nativeId,title),
        current,restrictedNative,unverifiedNativeAccount:native&&!native.account?true:undefined,
        readImportedGap,latestEditorTurn:latestTurn,
        loadTurns:()=>readNativeTurns().map(turn=>({nativeTurnId:turn.id,legacyWeb:true,text:turn.text,reply:turn.reply,status:turn.status,
          deliveryState:turn.deliveryState,error:turn.error,
          configured:{model:turn.model,effort:turn.effort,permissionMode:turn.permissionMode},projectMemory:turn.projectMemory,projectMemoryState:turn.projectMemoryState,unsharedAttachments:turn.unsharedAttachments,attachments:turn.attachments,
          toolSteps:turn.toolSteps,permissionHistory:turn.permissionHistory,
          acpPrompt:turn.acpPrompt,acpReplayGap:turn.acpReplayGap})),
      };
    }
    const bindingAccount=turnCoordinator.nativeBinding(id)?.account,headerAccount=metadata.nativeHeaderAccount(id);
    const boundAccount=legacyAccount??bindingAccount??headerAccount;
    try{
      if(legacyAccount&&(bindingAccount&&legacyAccount!==bindingAccount||headerAccount&&legacyAccount!==headerAccount))throw changed();
      if(!boundAccount&&turnCoordinator.hasVerifiedForegroundBinding(id))throw changed();
      const native=requireNative(runtime);
      return await withNativeBinding(native,scope,boundAccount,async(expected,current)=>{
        if(stored&&!stored.allowLegacyWorkspaceReconciliation&&!stored.workspaceMove){
          const cwd=await realpath(stored.cwd).catch(()=>null);
          if(!current()||!cwd||pathKey(cwd)!==pathKey(stored.cwd))throw changed();
          return {cwd:stored.cwd,projectId:stored.projectId,nativeProjectId:stored.nativeProjectId,nativeArchived:stored.nativeArchived,
            agentId:'codex',scope,nativeSessionId:sourceId,archived:archived(id,stored.nativeArchived),nativeAccount:boundAccount,
            current,unverifiedNativeAccount:boundAccount?undefined:true};
        }
        const thread=await native.threadHeaderRead(sourceId);
        if(!current()||nativeConversationScope(thread)!==expected)throw changed();
        if(thread.ephemeral||typeof thread.cwd!=='string'||!isAbsolute(thread.cwd))throw missing();
        const cwd=await realpath(thread.cwd).catch(()=>null);
        if(!cwd||pathKey(cwd)!==pathKey(thread.cwd))throw changed();
        const nativeArchived=native.conversationArchived(thread);
        const nativeProjectId=thread.projectId??undefined;
        const base={agentId:'codex',scope,nativeSessionId:sourceId,nativeArchived,archived:archived(id,nativeArchived),current,unverifiedNativeAccount:boundAccount?undefined:true as const};
        const move=stored?.workspaceMove,samePath=stored&&pathKey(cwd)===pathKey(stored.cwd);
        if(move&&(pathKey(cwd)!==pathKey(move.cwd)||nativeProjectId!==stored.nativeProjectId))throw unconfirmedWorkspaceMove();
        if(stored&&!move&&samePath&&nativeProjectId===stored.nativeProjectId){
          return {...base,cwd:stored.cwd,projectId:stored.projectId,nativeProjectId,nativeAccount:boundAccount};
        }
        const project=await options.projectForNative(thread,id);
        const account=boundAccount?undefined:await native.conversationAccount().catch(()=>undefined);
        const accountCurrent=()=>current()&&(account?.current()??true);
        const assertCurrent=()=>{if(!accountCurrent())throw changed();};
        assertCurrent();
        const nativeAccount=boundAccount??account?.identity;
        const verified={...base,nativeAccount,current:accountCurrent,unverifiedNativeAccount:nativeAccount?undefined:true as const};
        if(!stored){
          metadata.rememberNativeHeader(id,thread,nativeArchived,nativeAccount);
          return {...verified,cwd,projectId:project?.id,nativeProjectId};
        }
        const memory=options.firstNativeProjectMemory?.(scope,sourceId);
        const sameNativeProject=nativeProjectId===stored.nativeProjectId||!move&&samePath&&!stored.nativeProjectId&&project?.id===stored.projectId;
        if(!stored.allowLegacyWorkspaceReconciliation||!project||!nativeProjectId||!sameNativeProject
          ||(!move&&!stored.projectId)||(move&&project.id!==move.projectId)
          ||(memory?.projectMemory.included.length&&memory.projectId!==project.id)
          ||!['idle','notLoaded'].includes(thread.status?.type)||!options.verifyWorkspaceForNativeProject){
          throw move?unconfirmedWorkspaceMove():changed();
        }
        const projectCurrent=await options.verifyWorkspaceForNativeProject(project.id,nativeProjectId);
        assertCurrent();
        return {...verified,cwd,projectId:project.id,nativeProjectId,
          commitWorkspaceReconciliation:()=>{
            assertCurrent();
            projectCurrent();
            native.confirmThreadCwd(sourceId,thread,{cwd,projectId:nativeProjectId});
            metadata.save(conversationDataKey(id),cwd,null);
            metadata.rememberNativeHeader(id,thread,nativeArchived,nativeAccount);
          },
        };
      });
    }catch(error){
      if(!partialRead||!stored||stored.workspaceMove||!turnCoordinator.hasVerifiedForegroundBinding(id))throw error;
      const cwd=await realpath(stored.cwd).catch(()=>null);
      if(!cwd||pathKey(cwd)!==pathKey(stored.cwd))throw error;
      return {agentId,scope,nativeSessionId:sourceId,cwd,projectId:stored.projectId,nativeProjectId:stored.nativeProjectId,
        nativeArchived:stored.nativeArchived,archived:archived(id,stored.nativeArchived),restrictedNative:true,unverifiedNativeAccount:true};
    }
  },drivers,options.changed,options.projectMemorySnapshot,options.notify,options.recordAgentConversationMemory,{
    get:agentId=>editor()?.registry.get(agentId),
    read:(agentId,cwd,opts,owner)=>{
      const chats=editor();
      if(!chats)throw conversationTurnError(503,'CONVERSATION_AGENT_UNAVAILABLE','Agent capabilities are unavailable.');
      return chats.modelCatalog(agentId,cwd,opts,owner);
    },
  },options.maintenance);

  const id=(request:FastifyRequest)=>{
    if(!options.authenticated(request)())throw conversationTurnError(401,'AUTH_REQUIRED','Authentication required');
    const value=(request.params as {id:string}).id;
    if(!validConversationId(value))throw conversationTurnError(400,'CONVERSATION_INVALID','Invalid conversation identifier.');
    return value;
  };
  const path='/api/conversations/:id';
  const windowField={type:'string',enum:['latest']};
  const latest=(request:FastifyRequest)=>request.headers['x-codex-timeline-window']==='latest'?true:undefined;
  app.get(path+'/timeline',{schema:{querystring:object({window:windowField,before:bounded(100),receipt:clientKey,
    roundId:bounded(256),nativeSessionId:bounded(256),nativeTurnId:bounded(256)})}},(req,reply)=>traceConversationRead(req,reply,'timeline',options.diagnostic,options.deferredRead,async trace=>{
    const conversationId=id(req);
    const query=req.query as {window?:'latest';before?:string;receipt?:string;roundId?:string;nativeSessionId?:string;nativeTurnId?:string};
    const {roundId,nativeSessionId,nativeTurnId}=query;
    const around=roundId?{roundId}:nativeSessionId&&nativeTurnId?{nativeSessionId,nativeTurnId}:undefined;
    if((roundId&&(nativeSessionId||nativeTurnId))||!!nativeSessionId!==!!nativeTurnId||query.before&&around)
      throw conversationTurnError(400,'CONVERSATION_TIMELINE_QUERY_INVALID','Choose one history position.');
    let attempt=0,timing:ConversationReadTiming|undefined;
    const read=()=>{
      timing=trace?.attempt(++attempt,'timeline');
      return measureConversationRead(timing,'attempt',()=>turnCoordinator.readVersioned(conversationId,etag=>matchesTimeline(req.headers['if-none-match'],etag),
        query.window||query.before||query.receipt||around?{before:query.before,receipt:query.receipt,around}:undefined,timing));
    };
    const result=runtime?await runtime.readAcrossNativeExit(read,trace?wait=>measureConversationRead(timing,'native-exit',wait):undefined):await read();
    if(!options.authenticated(req)())throw conversationTurnError(401,'AUTH_REQUIRED','Authentication required');
    if(result.etag)reply.header('etag',result.etag);
    if(!result.timeline)return reply.code(304).send();
    return result.timeline;
  }));
  app.get(path+'/actions/:clientRequestId',{schema:{params:object({id:bounded(128),clientRequestId:clientKey},['id','clientRequestId'])}},async(req,reply)=>{
    const receipt=await turnCoordinator.actionReceipt(id(req),(req.params as {clientRequestId:string}).clientRequestId,options.authenticated(req));
    return reply.header('cache-control','no-store').send({receipt});
  });
  const capabilityFields={...agentCatalogFields,mode:{...agentCatalogFields.mode,enum:[...agentCatalogFields.mode.enum,'controls']}};
  app.get(path+'/capabilities',{preValidation:parseCatalogRefresh,schema:{querystring:object({agentId:agent,...capabilityFields},['agentId'])}},(req,reply)=>traceConversationRead(req,reply,'capabilities',options.diagnostic,options.deferredRead,async trace=>{
    const opts=req.query as ConversationCapabilityOptions&{agentId:ConversationAgent};
    const conversationId=id(req),timing=trace?.attempt(1,'driver');
    const result=await measureConversationRead(timing,'attempt',()=>turnCoordinator.capabilities(conversationId,opts.agentId,opts,options.catalogOwner?.(req),timing));
    if(!options.authenticated(req)())return reply.code(401).send({error:'Authentication required',code:'AUTH_REQUIRED'});
    return result;
  }));
  const ceilingFields={mode:{type:'string',enum:['inherit',...fixedConversationWriteCeilings]},expectedVersion:version,clientRequestId:clientKey};
  app.post(path+'/write-ceiling',{schema:{body:object(ceilingFields,Object.keys(ceilingFields))}},req=>
    turnCoordinator.setWriteCeiling(id(req),req.body as ConversationWriteCeilingCommand,options.authenticated(req),latest(req)));
  for(const kind of ['start','end','replace','withdraw'] as const){
    const fields={expectedVersion:version,clientRequestId:clientKey,
      ...(kind==='start'&&{title:bounded(conversationTopicTitleLimit)}),
      ...((kind==='replace'||kind==='withdraw')&&{turnId:bounded(handoffTurnIdLimit)}),
      ...(kind==='replace'&&{text:bounded(conversationRequirementLimit)})};
    app.post(path+'/topic/'+kind,{schema:{body:object(fields,Object.keys(fields))}},req=>
      turnCoordinator.changeTopic(id(req),{...req.body as Omit<ConversationTopicCommand,'kind'>,kind} as ConversationTopicCommand,options.authenticated(req),latest(req)));
  }
  app.post(path+'/handoff/preview',{schema:{body:object(selection,selectionRequired)}},req=>
    turnCoordinator.preview(id(req),req.body as TurnInput,options.authenticated(req)));
  app.post(path+'/messages',{schema:{body:object({...selection,clientRequestId:clientKey,handoffDigest:{type:'string',pattern:'^[a-f0-9]{64}$'}},[...selectionRequired,'clientRequestId'])}},req=>{
    const input=req.body as TurnCommand,authorized=options.authenticated(req);
    const prepare=input.attachmentIds?.length&&options.uploadOwner?prepareAgyAttachments(options.uploads,options.uploadOwner(req),authorized):undefined;
    return turnCoordinator.send(id(req),input,latest(req),authorized,prepare);
  });
  const queueFields={clientRequestId:clientKey,expectedTurnId:bounded(128),text:selection.text,model:selection.model,effort:selection.effort,permissionMode:selection.permissionMode};
  app.post(path+'/queue',{schema:{body:object(queueFields,['clientRequestId','expectedTurnId','text'])}},req=>
    turnCoordinator.queueTurn(id(req),req.body as QueueTurnInput,options.authenticated(req),latest(req)));
  app.post(path+'/queue/withdraw',{schema:{body:object({clientRequestId:clientKey},['clientRequestId'])}},req=>
    turnCoordinator.withdrawQueuedTurn(id(req),(req.body as {clientRequestId:string}).clientRequestId,options.authenticated(req),latest(req)));
  for(const kind of ['cancel','permissions'] as const){
    const fields={expectedVersion:version,clientRequestId:clientKey,turnId:bounded(128)};
    const properties=kind==='permissions'?{...fields,requestId:bounded(256),optionId:bounded(256),answer:{}}:fields;
    app.post(path+'/'+kind,{schema:{body:object(properties,kind==='permissions'?[...Object.keys(fields),'requestId']:Object.keys(fields))}},req=>
      turnCoordinator.action(id(req),kind,req.body as Parameters<typeof turnCoordinator.action>[2],options.authenticated(req),latest(req)));
  }
  for(const kind of ['stop','verify-release'] as const){
    const fields={expectedVersion:version,clientRequestId:clientKey,turnId:bounded(128)};
    app.post(path+'/recovery/'+kind,{schema:{body:object(fields,Object.keys(fields))}},req=>
      turnCoordinator.recover(id(req),kind,req.body as TurnRecoveryCommand,latest(req)));
  }
  const terminal=(event:{threadId:string;patch?:{turn?:{status?:string}}})=>{
    if(['completed','failed','interrupted'].includes(event.patch?.turn?.status??'')){
      void turnCoordinator.noteNativeTerminal(event.threadId).catch(()=>{});
    }
  };
  runtime?.on('change',terminal);
  app.addHook('preClose',async()=>{runtime?.off('change',terminal);await turnCoordinator.close();});
  return turnCoordinator;
}

function standaloneNativeDrivers(runtime:Runtime,firstMemory?:NativeFirstMemoryReader){
  const agent=nativeEditorAgent(runtime,firstMemory);
  return {[agent.id]:agent.conversation};
}
