import {realpath} from 'node:fs/promises';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {notificationTarget} from '../codex/notificationTarget.ts';
import type {NativeConversationAttention,Runtime} from '../codex/runtime.ts';
import type {ConversationIdentity} from '../orchestration/conversation-identities.ts';
import type {ConversationTurns} from '../orchestration/conversation-turns.ts';
import type {EditorConversations} from '../orchestration/editor-conversations.ts';
import {pathKey,type Projects} from '../projects.ts';
import type {ConversationAttention,ConversationAttentionItem} from '../shared/conversation-attention.ts';
import type {MetadataStore} from './metadata.ts';

type Options={runtime?:Runtime;metadata:MetadataStore;projects:Projects;turns:ConversationTurns;
  editor:()=>EditorConversations|undefined;authenticated:(request:FastifyRequest)=>()=>boolean};
type Source=keyof ConversationAttention['coverage'];

export function registerConversationAttention(app:FastifyInstance,{runtime,metadata,projects,turns,editor,authenticated}:Options){
  const nativeOwner=(candidate:NativeConversationAttention)=>turns.nativeOwner(candidate.scope,candidate.threadId);
  const observe=(candidate:NativeConversationAttention)=>{
    if(!candidate.current()||nativeOwner(candidate))return;
    try{metadata.conversations.bindBatch([{source:'native',scope:candidate.scope,sourceId:candidate.threadId,agentId:'codex'}]);}
    catch{} // The inbox cannot use a thread without a verified platform identity.
  };
  runtime?.on('conversationAttentionObserved',observe);
  app.addHook('preClose',async()=>{runtime?.off('conversationAttentionObserved',observe);});

  const allowed=(binding:ConversationIdentity)=>{
    const state=metadata.management.read(binding.conversationId);
    return !state.archived&&state.pending?.field!=='archived';
  };

  app.get('/api/conversation-attention',{schema:{querystring:{type:'object',additionalProperties:false,
    properties:{projectId:{type:'string',pattern:'^[a-f0-9]{24}$'}}}}},async request=>{
    const authorize=authenticated(request);
    const verifyAuth=()=>{if(!authorize())throw Object.assign(Error('Authentication required'),{statusCode:401,code:'AUTH_REQUIRED'});};
    verifyAuth();
    const {projectId}=request.query as {projectId?:string};
    // This sample bounds the response. The last check can drop requests that were handled during I/O.
    const native=runtime?.conversationAttention()??{coverage:'unavailable' as const,items:[]};
    const chats=editor();
    const canonical=turns.attentionRequests();
    const editorRequests=chats?.attentionRequests()??[];
    const hasCandidates=!!(native.items.length||editorRequests.length||canonical.length);
    const coverage:ConversationAttention['coverage']={native:native.coverage,editor:chats?'observed':'unavailable',canonical:'observed'};
    const missingProject=()=>Object.assign(Error('Project not found.'),{statusCode:404,code:'PROJECT_ERROR'});
    let directory:Promise<Awaited<ReturnType<Projects['list']>>>|undefined;
    const catalog=()=>directory??=projects.list();
    if(projectId){
      if(hasCandidates){
        if(!(await catalog()).some(project=>project.id===projectId))throw missingProject();
      }else{
        try{await projects.resolve(projectId);}
        catch(error){
          const {code,statusCode}=error as {code?:string;statusCode?:number};
          if(code!=='PROJECT_ERROR'||statusCode!==404&&statusCode!==409)throw error;
          // A stale cached project may have fallen out of the selectable directory.
          if(statusCode===404||!(await catalog()).some(project=>project.id===projectId))throw missingProject();
        }
      }
    }
    if(!hasCandidates){
      const latest=runtime?.conversationAttention();
      if(latest&&latest.coverage!=='observed')coverage.native=latest.coverage;
      verifyAuth();
      return {items:[],coverage} satisfies ConversationAttention;
    }
    const currentAgent=(entry:typeof canonical[number],binding:ConversationIdentity|null)=>{
      if(!binding)return false;
      try{
        if(binding.source==='editor'&&(chats?.conversationScope!==binding.scope||chats.conversationAgentId(binding.sourceId)!==binding.agentId))return false;
        const command=chats?.agents.get(entry.agentId)?.commandIdentity;
        return !command||!!entry.bindingScope&&command()===entry.bindingScope;
      }catch{return false;}
    };
    const account=native.items.length||canonical.some(candidate=>turns.nativeBinding(candidate.conversationId))
      ?await runtime?.conversationAttentionAccount():undefined;
    const items=new Map<string,{source:Source;item:ConversationAttentionItem}>();
    const paths=new Map<string,Promise<string|null|undefined>>();
    let projectPaths:Promise<{byPath:Map<string,string>;root?:string}>|undefined;
    const projectFor=(cwd:string)=>{
      let result=paths.get(cwd);
      if(!result){
        result=realpath(cwd).then(async path=>{
          projectPaths??=catalog().then(async entries=>({byPath:new Map(entries.map(project=>[pathKey(project.path),project.id])),
            root:await realpath(projects.root).catch(()=>undefined)}));
          const {byPath,root}=await projectPaths;
          return byPath.get(pathKey(path))??(root&&pathKey(root)===pathKey(path)?undefined:null);
        },()=>null);
        paths.set(cwd,result);
      }
      return result;
    };
    const add=(source:Source,item:ConversationAttentionItem)=>{
      if(projectId&&item.projectId!==projectId)return;
      if(!notificationTarget(item))return;
      items.set(item.conversationId+':'+item.requestId,{source,item});
    };
    for(const source of native.items){
      if(!source.current()||!account?.current()||source.scope!==account.scope||source.account!==account.identity){
        coverage.native='limited';continue;
      }
      const owner=nativeOwner(source);
      const binding=owner?metadata.conversations.findById(owner):metadata.conversations.findByAlias('native',source.scope,source.threadId);
      if(!binding){coverage.native='limited';continue;}
      // A managed conversation renders its pending controls only from the coordinated round.
      if(turns.managed(binding.conversationId)||!allowed(binding))continue;
      const confirmed=await projectFor(source.cwd);
      if(confirmed===null){coverage.native='limited';continue;}
      if(!source.current()||!account.current()){coverage.native='limited';continue;}
      add('native',{conversationId:binding.conversationId,agentId:'codex',projectId:confirmed,
        threadId:source.threadId,turnId:source.turnId,requestId:source.requestId,kind:source.kind});
    }
    for(const source of editorRequests){
      const binding=metadata.conversations.findByAlias('editor',chats!.conversationScope,source.sourceId);
      if(!binding||binding.agentId!==source.agentId){coverage.editor='limited';continue;}
      if(turns.managed(binding.conversationId)||!allowed(binding))continue;
      const confirmed=await projectFor(source.cwd);
      if(confirmed===null||confirmed!==source.projectId){coverage.editor='limited';continue;}
      add('editor',{conversationId:binding.conversationId,agentId:source.agentId,projectId:confirmed,
        roundId:source.roundId,requestId:source.requestId,kind:source.kind});
    }
    for(const source of canonical){
      const binding=metadata.conversations.findById(source.conversationId);
      if(!binding){coverage.canonical='limited';continue;}
      if(!allowed(binding))continue;
      if(!currentAgent(source,binding)){coverage.canonical='limited';continue;}
      const target=turns.nativeBinding(binding.conversationId);
      const scope=binding.source==='native'?binding.scope:target?.scope;
      if(scope&&(!target?.account||!account?.current()||account.scope!==scope||account.identity!==target.account)){
        coverage.canonical='limited';continue;
      }
      if(source.agentId==='codex'&&!native.items.some(item=>item.threadId===source.nativeSessionId&&item.requestId===source.requestId&&item.current())){
        coverage.canonical='limited';continue;
      }
      const confirmed=await projectFor(source.cwd);
      if(confirmed===null||confirmed!==source.projectId){coverage.canonical='limited';continue;}
      if(scope&&!account?.current()){coverage.canonical='limited';continue;}
      add('canonical',{conversationId:binding.conversationId,agentId:source.agentId,projectId:confirmed,
        roundId:source.roundId,requestId:source.requestId,kind:source.kind});
    }
    // Scope reads yield to native events and answers. Keep only requests that still exist after those checks.
    const latestNative=runtime?.conversationAttention()??{coverage:'unavailable' as const,items:[]},nativeLive=latestNative.items;
    if(latestNative.coverage!=='observed')coverage.native=latestNative.coverage;
    const live={
      native:new Set(nativeLive.flatMap(item=>{
        const id=nativeOwner(item)??metadata.conversations.findByAlias('native',item.scope,item.threadId)?.conversationId;
        return id&&account?.current()&&!turns.managed(id)?[id+':'+item.requestId]:[];
      })),
      editor:new Set((chats?.attentionRequests()??[]).flatMap(item=>{
        const id=metadata.conversations.findByAlias('editor',chats!.conversationScope,item.sourceId)?.conversationId;
        return id&&!turns.managed(id)?[id+':'+item.requestId]:[];
      })),
      canonical:new Set(turns.attentionRequests()
        .filter(item=>currentAgent(item,metadata.conversations.findById(item.conversationId))&&(!turns.nativeBinding(item.conversationId)||account?.current())&&
          (item.agentId!=='codex'||nativeLive.some(native=>native.requestId===item.requestId&&native.threadId===item.nativeSessionId)))
        .map(item=>item.conversationId+':'+item.requestId)),
    };
    verifyAuth();
    const result=[...items].filter(([key,{source}])=>live[source].has(key)).map(([,entry])=>entry.item);
    return {items:result,coverage} satisfies ConversationAttention;
  });
}
