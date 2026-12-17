import {requireNative} from '../adapters/codex/registration.ts';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {randomUUID} from 'node:crypto';
import {nativeConversationScope,type Runtime} from '../codex/runtime.ts';
import {conversationDataKey,validConversationId,validConversationSourceId,type ConversationIdentity} from '../orchestration/conversation-identities.ts';
import type {ManagementCommand,ManagementFlags,ManagementState} from '../orchestration/conversation-management.ts';
import type {EditorConversations} from '../orchestration/editor-conversations.ts';
import type {MetadataStore} from './metadata.ts';
import {withNativeBinding} from './conversation-turns.ts';

const issue=(statusCode:number,code:string,message:string)=>Object.assign(new Error(message),{statusCode,code});
const missing=()=>issue(404,'CONVERSATION_NOT_FOUND','Conversation not found.');
const scopeChanged=()=>issue(409,'CONVERSATION_SCOPE_CHANGED','This conversation belongs to a different data scope.');
type ManagementResult={status:'applied'|'pending';management:ManagementState};
type LegacyMetadataAccess={scope?:string;account?:string;current?:()=>boolean};

export async function reconcileLegacyNativeMetadata(runtime:Runtime,metadata:MetadataStore,ids:string[],access:LegacyMetadataAccess,timeout=1800,includeOwned=false){
  const {scope,account,current}=access;
  const matched=new Map<string,Awaited<ReturnType<Runtime['legacyMetadataHeaders']>>[number]>();
  const recovery=new Set<string>();
  let adopted=false;
  if(!scope||!account||!current?.())return {matched,recovery,adopted};
  const candidates=[...new Set(ids)].filter(id=>validConversationSourceId(id)&&(includeOwned
    ?metadata.legacyNativeMetadataEligible(id,scope,account):metadata.legacyNativeMetadataPending(id,scope)));
  if(!candidates.length)return {matched,recovery,adopted};
  const headers=await runtime.legacyMetadataHeaders(candidates,scope,account,timeout);
  if(!current())return {matched,recovery,adopted};
  const bindings=metadata.conversations.bindBatch(headers.map(({thread})=>({source:'native',scope,agentId:'codex',sourceId:String(thread.id)})));
  for(const [index,binding] of bindings.entries()){
    const header=headers[index];
    if(header.creator==='current'&&metadata.adoptLegacyNativeMetadata(binding,header.thread,account))adopted=true;
    if(header.creator==='unknown')recovery.add(binding.sourceId);
    if(header.creator!=='different'&&header.creator!=='unavailable'&&metadata.legacyNativeMetadataAccount(binding.conversationId)===account)
      matched.set(binding.sourceId,header);
  }
  return {matched,recovery,adopted};
}

export function registerConversationManagement(app:FastifyInstance,options:{
  runtime?:Runtime;metadata:MetadataStore;editor:()=>EditorConversations|undefined;changed:(conversationId:string)=>void;authenticated:(request:FastifyRequest)=>()=>boolean;
  archiveWrite?:<T>(id:string,operation:()=>Promise<T>)=>Promise<T>;
  mixed?:(id:string)=>boolean;
}){
  const {metadata,editor,changed}=options,store=metadata.management;
  const dispatching=new Set<string>();
  const nativeState=(binding:ConversationIdentity,archived?:boolean):ManagementState=>{
    const {conversationId}=binding,defaults=metadata.nativeManagementDefaults(binding,archived);
    if(archived!==undefined&&!dispatching.has(conversationId)){
      const observed=store.observeArchive(conversationId,archived);
      if(observed){changed(conversationId);return observed;}
    }
    return store.read(conversationId,defaults);
  };
  const resolveBinding=(request:FastifyRequest)=>{
    if(!options.authenticated(request)())throw issue(401,'AUTH_REQUIRED','Authentication required');
    const {id}=request.params as {id:string};
    if(!validConversationId(id))throw issue(400,'CONVERSATION_INVALID','Invalid conversation identifier.');
    const binding=metadata.conversations.findById(id);
    if(!binding)throw missing();
    return binding;
  };
  const target=async<T>(binding:ConversationIdentity,operation:(state:ManagementState,knownArchive?:boolean,chats?:EditorConversations)=>T|Promise<T>)=>{
    const {source,scope,sourceId,agentId,conversationId}=binding;
    if(source==='editor'){
      const chats=editor();
      if(!chats)throw missing();
      if(chats.conversationScope!==scope||chats.conversationAgentId(sourceId)!==agentId)throw scopeChanged();
      return operation(store.read(conversationId),undefined,chats);
    }
    const runtime=requireNative(options.runtime);
    const legacyAccount=metadata.legacyNativeMetadataAccount(conversationId);
    return withNativeBinding(runtime,scope,legacyAccount,async(_scope,current)=>{
      let reconciledAccount:Awaited<ReturnType<Runtime['conversationAccount']>>|undefined;
      if(metadata.legacyNativeMetadataPending(sourceId,scope)){
        reconciledAccount=await runtime.conversationAccount().catch(()=>undefined);
        const matched=await reconcileLegacyNativeMetadata(runtime,metadata,[sourceId],{scope,account:reconciledAccount?.identity,current:()=>current()&&!!reconciledAccount?.current()});
        if(matched.adopted)changed(conversationId);
      }
      const assertCurrent=()=>{
        const owner=metadata.legacyNativeMetadataAccount(conversationId);
        if(owner&&!legacyAccount&&(!reconciledAccount?.current()||owner!==reconciledAccount.identity))throw scopeChanged();
      };
      assertCurrent();
      const webState=()=>store.read(conversationId,metadata.nativeManagementDefaults(binding));
      if(options.mixed?.(conversationId))return operation(webState());
      const header=await runtime.threadHeaderRead(sourceId);
      assertCurrent();
      if(!current()||nativeConversationScope(header)!==scope)throw issue(503,'RUNTIME_SYNC_RESTARTED','Native process changed while verifying the conversation.');
      if(header.ephemeral)throw missing();
      if(options.mixed?.(conversationId))return operation(webState());
      const archived=runtime.conversationArchiveObservation(header);
      return operation(nativeState(binding,archived),archived);
    });
  };
  const change=async(binding:ConversationIdentity,command:ManagementCommand,state:ManagementState,knownArchive?:boolean,chats?:EditorConversations):Promise<ManagementResult>=>{
    const {conversationId,source,sourceId}=binding;
    if(source==='native'&&metadata.legacyNativeMetadataPending(sourceId,binding.scope)&&command.field!=='archived')throw scopeChanged();
    const result=store.start(conversationId,command,state,
      source==='native'&&command.field==='archived'&&!options.mixed?.(conversationId)&&knownArchive!==command.value,
      chats&&command.field==='archived'&&command.value&&!state.archived?()=>chats.assertArchivable(sourceId):undefined);
    if(result.status==='applied'){
      if(result.state.version>state.version){
        changed(conversationId);
        if(chats&&command.field==='archived')chats.changes.emit(sourceId);
      }
      return {status:'applied',management:result.state};
    }
    if(result.status==='dispatch'){
      dispatching.add(conversationId);
      let sent=false;
      try{
        await requireNative(options.runtime).archive(sourceId,command.value,()=>{sent=true;});
        const confirmation=store.complete(conversationId,command.clientRequestId);
        changed(conversationId);
        return {status:'applied',management:confirmation.state};
      }catch(error){
        const failure=error as {code?:string;statusCode?:number;message?:string};
        if(!sent||failure.statusCode!==undefined&&failure.statusCode<500){
          const {code,statusCode,message}=failure.code?.startsWith('RUNTIME_')&&failure.statusCode&&failure.message
            ?issue(failure.statusCode,failure.code,failure.message)
            :issue(503,'CONVERSATION_ARCHIVE_FAILED','The archive change could not be sent.');
          store.reject(conversationId,command.clientRequestId,code,statusCode,message);
          throw Object.assign(issue(statusCode,code,message),{managementRejected:true});
        }
        changed(conversationId);
      }finally{dispatching.delete(conversationId);}
    }
    return {status:'pending',management:store.read(conversationId)};
  };
  const withArchiveLock=<T>(binding:ConversationIdentity,field:ManagementCommand['field'],operation:()=>Promise<T>)=>
    field==='archived'&&options.archiveWrite?options.archiveWrite(binding.conversationId,operation):operation();
  const path='/api/conversations/:id/management';
  const querystring={type:'object',additionalProperties:false,properties:{}};
  app.get(path,{schema:{querystring}},async request=>target(resolveBinding(request),management=>({management})));
  app.post('/api/conversations/:id/legacy-preferences',{schema:{querystring,body:{type:'object',additionalProperties:false,
    required:['confirmation'],properties:{confirmation:{type:'string',pattern:'^[a-f0-9]{64}$'}}},
  }},async request=>{
    const binding=resolveBinding(request),{scope,sourceId,conversationId}=binding;
    if(binding.source!=='native')throw missing();
    const {confirmation}=request.body as {confirmation:string};
    const runtime=requireNative(options.runtime);
    return runtime.withConversationScope(scope,async(_scope,current)=>{
      const account=await runtime.conversationAccount();
      if(!current()||!account.current()||!account.identity||confirmation!==metadata.legacyNativeConfirmation(sourceId,scope,account.identity))throw scopeChanged();
      const [header]=await runtime.legacyMetadataHeaders([sourceId],scope,account.identity,1800);
      if(!current()||!account.current()||!options.authenticated(request)()||!header||
        header.creator==='different'||header.creator==='unavailable')throw scopeChanged();
      if(metadata.adoptLegacyNativeMetadata(binding,header.thread,account.identity))changed(conversationId);
      if(metadata.legacyNativeMetadataAccount(conversationId)!==account.identity)throw scopeChanged();
      return {management:nativeState(binding,header.archived)};
    });
  });
  app.post(path,{schema:{querystring,body:{type:'object',additionalProperties:false,
    required:['clientRequestId','expectedVersion','field','value'],properties:{
      clientRequestId:{type:'string',pattern:'^[a-zA-Z0-9_-]{8,128}$'},
      expectedVersion:{type:'integer',minimum:0,maximum:Number.MAX_SAFE_INTEGER},
      field:{type:'string',enum:['favorite','hidden','archived']},value:{type:'boolean'},
    }}}},async(request,reply)=>{
    const binding=resolveBinding(request);
    const command=request.body as ManagementCommand;
    try{
      return await withArchiveLock(binding,command.field,()=>target(binding,async(state,knownArchive,chats)=>{
        const result=await change(binding,command,state,knownArchive,chats);
        return reply.code(result.status==='pending'?202:200).send(result);
      }));
    }catch(error){
      const failure=error as {statusCode?:number;code?:string;message?:string;managementRejected?:boolean};
      if(failure.code==='CONVERSATION_SCOPE_CHANGED'||failure.code==='CONVERSATION_BINDING_CHANGED')throw error;
      if(failure.statusCode===409||failure.managementRejected)return reply.code(failure.statusCode??503).send({code:failure.code,error:failure.message,
        management:store.read(binding.conversationId,binding.source==='native'?metadata.nativeManagementDefaults(binding):undefined),...(failure.managementRejected?{managementRejected:true}:{})});
      throw error;
    }
  });
  return {
    legacyArchive:(binding:ConversationIdentity,value:boolean)=>withArchiveLock(binding,'archived',()=>target(binding,(state,knownArchive,chats)=>
      change(binding,{field:'archived',value,expectedVersion:state.version,clientRequestId:randomUUID()},state,knownArchive,chats))),
    legacyFlags:(binding:ConversationIdentity,patch:Partial<Pick<ManagementFlags,'favorite'|'hidden'>>,clearMetadata=false)=>target(binding,state=>{
      if(metadata.legacyNativeMetadataPending(binding.sourceId,binding.scope))throw scopeChanged();
      const updated=store.updateLegacyFlags(binding.conversationId,patch,state);
      if(clearMetadata)metadata.clear(conversationDataKey(binding.conversationId));
      if(updated.version!==state.version)changed(binding.conversationId);
      return updated;
    }),
  };
}
