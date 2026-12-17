import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import Fastify from 'fastify';
import {Runtime} from '../src/codex/runtime.ts';
import {GitService,type GitAccess} from '../src/server/git/service.ts';
import type {EditorConversations} from '../src/orchestration/editor-conversations.ts';
import {Projects} from '../src/projects.ts';
import {registerApi} from '../src/server/api.ts';
import {Maintenance} from '../src/server/maintenance.ts';
import {MetadataStore} from '../src/server/metadata.ts';
import {forwardSharedState,sharedStateEvent,type SharedStateChange} from '../src/web/sharedState.ts';

test('Git requests bind native and editor proofs to the expected workspace and recheck authority before execution',async t=>{
  const dataDir=await mkdtemp(join(tmpdir(),'git-access-')),workRoot=join(dataDir,'work');
  const nativeDir=join(workRoot,'native'),otherDir=join(workRoot,'other'),scope=join(dataDir,'native-home');
  const app=Fastify(),maintenance=new Maintenance(),runtime=new Runtime({executable:process.execPath,cwd:workRoot});
  const editorScope=randomUUID(),header='x-web-conversation',threadId='native-thread',editorId='editor-thread';
  let cwd=nativeDir,authenticated=true,scopeCurrent=true,nativeArchived=false,nativeStatus='idle',editorOwned=true;
  let activePaths:Array<string|undefined>=[];
  t.mock.method(runtime,'withConversationScope',async(expected:string,read:(scope:string,current:()=>boolean)=>Promise<unknown>)=>{
    assert.equal(expected,scope);return read(scope,()=>scopeCurrent);
  });
  t.mock.method(runtime,'close',async()=>{});
  t.mock.method(runtime,'threadHeaderRead',async(id:string)=>({id,cwd,status:{type:nativeStatus},model:'codex-test'}));
  t.mock.method(runtime,'conversationArchiveObservation',()=>nativeArchived);
  t.mock.method(runtime,'workspaceActivity',()=>activePaths);

  let entered:(()=>void)|undefined,continueExecution:Promise<unknown>|undefined;
  const receipts:GitAccess[]=[];
  t.mock.method(GitService.prototype,'request',async(access:GitAccess,input:{mode:string;generate?:boolean})=>{
    receipts.push(access);
    if(input.mode==='execute'){
      entered?.();
      await continueExecution;
    }
    await access.authorize();
    return {busy:await access.busy(),owner:access.owner,admitted:access.admitted??false,model:access.ai?.model,writerConfirmed:access.writerConfirmed?.()};
  });
  try{
    await Promise.all([mkdir(nativeDir,{recursive:true}),mkdir(otherDir,{recursive:true})]);
    const projects=new Projects(workRoot),workspaces=await projects.list();
    const nativeProject=workspaces.find(item=>item.name==='native')!,otherProject=workspaces.find(item=>item.name==='other')!;
    const metadata=new MetadataStore(join(dataDir,'metadata.sqlite'));
    const [native,editor,archived,pending,foreign]=metadata.conversations.bindBatch([
      {source:'native',scope,sourceId:threadId,agentId:'codex'},
      {source:'editor',scope:editorScope,sourceId:editorId,agentId:'editor-agent'},
      {source:'editor',scope:editorScope,sourceId:'archived-thread',agentId:'editor-agent'},
      {source:'editor',scope:editorScope,sourceId:'pending-thread',agentId:'editor-agent'},
      {source:'editor',scope:randomUUID(),sourceId:'foreign-thread',agentId:'editor-agent'},
    ]);
    metadata.management.start(archived.conversationId,{field:'archived',value:true,expectedVersion:0,clientRequestId:'archive-1'});
    metadata.management.start(pending.conversationId,{field:'archived',value:true,expectedVersion:0,clientRequestId:'archive-2'},undefined,true);
    metadata.close();
    const editors={
      conversationScope:editorScope,
      conversationAgentId:()=>editor.agentId,
      workspaceAuthority:async(_id:string,allowUnconfirmedWriter:boolean)=>{
        if(!editorOwned&&!allowUnconfirmedWriter)throw Object.assign(Error('Unverified editor owner'),{statusCode:409,code:'GIT_WORKSPACE_WRITER_UNCONFIRMED'});
        return {cwd:otherDir,projectId:otherProject.id,model:'editor-test',writerConfirmed:editorOwned};
      },
      workspaceActivity:()=>[],
    } as unknown as EditorConversations;
    registerApi(app,{dataDir,runtime,projects,maintenance,editorConversations:()=>editors,authenticated:()=>()=>authenticated,
      gitTextProvider:{textOnly:true,supports:({agent,model})=>agent==='codex'&&model==='codex-test',
        complete:async({model})=>({model,text:'Generated draft'})}});
    const session='/api/sessions/'+threadId+'/git/operations';
    const project=(id:string)=>'/api/projects/'+id+'/git/operations';
    const payload={workspaceId:nativeProject.id,repository:'',mode:'state'};
    const post=(url:string,key?:string,input:Record<string,unknown>=payload)=>app.inject({
      method:'POST',url,headers:key?{[header]:key}:{},payload:input,
    });
    const error=async(url:string,key:string|undefined,status:number,code:string,input=payload)=>{
      const response=await post(url,key,input);
      assert.equal(response.statusCode,status,response.body);
      assert.equal(response.json().code,code,response.body);
    };
    for(const route of [session,project(nativeProject.id)])await error(route,undefined,403,'GIT_CONVERSATION_REQUIRED');
    await error(session,'not-a-conversation',400,'CONVERSATION_INVALID');
    await error(project(nativeProject.id),randomUUID(),404,'CONVERSATION_NOT_FOUND');
    await error(session,editor.conversationId,404,'CONVERSATION_NOT_FOUND');
    await error(session.replace(threadId,'wrong-thread'),native.conversationId,404,'CONVERSATION_NOT_FOUND');
    await error(project(nativeProject.id),editor.conversationId,409,'CONVERSATION_SCOPE_CHANGED');
    await error(project(otherProject.id),native.conversationId,409,'CONVERSATION_SCOPE_CHANGED',{...payload,workspaceId:otherProject.id});
    for(const [entry,code] of [[archived,'CONVERSATION_ARCHIVED'],[pending,'CONVERSATION_MANAGEMENT_PENDING'],[foreign,'CONVERSATION_SCOPE_CHANGED']] as const)
      await error(project(otherProject.id),entry.conversationId,409,code,{...payload,workspaceId:otherProject.id});
    authenticated=false;
    await error(session,native.conversationId,401,'AUTH_REQUIRED');
    authenticated=true;
    nativeArchived=true;
    const archivedNative=await post(session,native.conversationId);
    assert.equal(archivedNative.statusCode,409,archivedNative.body);
    assert.match(archivedNative.json().code,/^CONVERSATION_ARCHIV/);
    nativeArchived=false;
    scopeCurrent=false;
    await error(session,native.conversationId,409,'CONVERSATION_BINDING_CHANGED');
    scopeCurrent=true;
    assert.equal(receipts.length,0);

    const nativeView=await post(session,native.conversationId);
    assert.equal(nativeView.statusCode,200,nativeView.body);
    assert.equal(nativeView.json().model,'codex-test');
    const nativeFromProject=await post(project(nativeProject.id),native.conversationId);
    assert.equal(nativeFromProject.json().owner,nativeView.json().owner);
    assert.equal((await post(session,native.conversationId,{...payload,model:null})).json().model,undefined);
    const editorView=await post(project(otherProject.id),editor.conversationId,{...payload,workspaceId:otherProject.id});
    assert.equal(editorView.statusCode,200,editorView.body);
    assert.notEqual(editorView.json().owner,nativeView.json().owner);
    assert.equal(editorView.json().model,undefined);
    assert.equal(editorView.json().writerConfirmed,true);

    nativeStatus='active';editorOwned=false;
    for(const [route,key,workspaceId,writerCode] of [
      [project(nativeProject.id),native.conversationId,nativeProject.id,'RUNTIME_THREAD_CONFLICT'],
      [project(otherProject.id),editor.conversationId,otherProject.id,'GIT_WORKSPACE_WRITER_UNCONFIRMED'],
    ]){
      for(const action of [{mode:'state'},{mode:'result'},{mode:'preview',command:{action:'compare'}},{mode:'preview',command:{action:'resolve'}}]){
        const read=await post(route,key,{...payload,workspaceId,...action});
        assert.equal(read.statusCode,200,read.body);
        assert.equal(read.json().writerConfirmed,false);
        assert.equal(read.json().model,undefined);
      }
      const reads=receipts.length;
      for(const action of [{mode:'execute',command:{action:'compare'}},{mode:'preview',command:{action:'fetch'}},{mode:'preview',command:{action:'resolve',side:'ours'}}])
        await error(route,key,409,writerCode,{...payload,workspaceId,...action});
      assert.equal(receipts.length,reads,'Unconfirmed writer reached GitService for a write request');
    }
    nativeStatus='idle';editorOwned=true;
    const editorRecovered=await post(project(otherProject.id),editor.conversationId,{...payload,workspaceId:otherProject.id});
    assert.equal(editorRecovered.json().writerConfirmed,true);
    activePaths=[join(nativeDir,'nested','dir')];
    assert.equal((await post(session,native.conversationId,{...payload,repository:'nested'})).json().busy,true);
    assert.equal((await post(session,native.conversationId,{...payload,repository:'separate'})).json().busy,false);
    activePaths=[undefined];
    assert.equal((await post(session,native.conversationId)).json().busy,true);
    activePaths=[];

    const started=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>();
    entered=started.resolve;continueExecution=resume.promise;
    const execution=Promise.resolve(post(session,native.conversationId,{...payload,mode:'execute'}));
    try{
      await started.promise;
      assert.equal(receipts.at(-1)?.admitted,true);
      const res=await post(session,native.conversationId,{...payload,mode:'result'});
      assert.equal(res.statusCode,200,res.body);
      cwd=otherDir;
    }finally{resume.resolve();}
    const changed=await execution;
    assert.equal(changed.statusCode,409,changed.body);
    assert.equal(changed.json().code,'CONVERSATION_SCOPE_CHANGED');
    assert.equal((await maintenance.inspectMaintenance()).activities.length,0);
  }finally{await app.close();await rm(dataDir,{recursive:true,force:true});}
});

test('Git change events forward the repository identity and reconcile a missed invalidation on reconnect',()=>{
  const previous=Object.getOwnPropertyDescriptor(globalThis,'window'),target=new EventTarget();
  const changes:SharedStateChange[]=[];
  target.addEventListener(sharedStateEvent,event=>changes.push((event as CustomEvent<SharedStateChange>).detail));
  Object.defineProperty(globalThis,'window',{configurable:true,value:target});
  const send=(source:EventTarget,type:string,data:unknown)=>source.dispatchEvent(new MessageEvent(type,{data:JSON.stringify(data)}));
  const ready=(source:EventTarget,git:number)=>send(source,'ready',{instance:'git-events',projectCatalog:0,sessions:0,usage:0,git});
  const first=new EventTarget(),later=new EventTarget();
  const stopFirst=forwardSharedState(first as EventSource);
  try{
    const value={workspaceId:'abcdefabcdefabcdefabcdef',repository:'nested',version:'git-version',generation:1};
    ready(first,0);
    send(first,'git-invalidated',value);
    send(first,'git-invalidated',value);
    assert.deepEqual(changes,[{kind:'git-invalidated',value}]);
    stopFirst();
    const stopLater=forwardSharedState(later as EventSource);
    try{
      ready(later,2);
      ready(later,2);
      assert.deepEqual(changes,[{kind:'git-invalidated',value},{kind:'git-resync'}]);
    }finally{stopLater();}
  }finally{
    stopFirst();
    if(previous)Object.defineProperty(globalThis,'window',previous);
    else Reflect.deleteProperty(globalThis,'window');
  }
});

test('legacy fetch without conversation proof only preserves the no-remote receipt',async t=>{
  const dataDir=await mkdtemp(join(tmpdir(),'git-legacy-access-')),workRoot=join(dataDir,'work'),cwd=join(workRoot,'repo');
  const app=Fastify(),runtime=new Runtime({executable:process.execPath,cwd:workRoot});
  t.mock.method(runtime,'threadCwd',async()=>cwd);
  t.mock.method(runtime,'close',async()=>{});
  const git=(...args:string[])=>execFileSync('git',args,{cwd,windowsHide:true,stdio:'pipe'});
  try{
    await mkdir(cwd,{recursive:true});
    git('init');
    const projects=new Projects(workRoot),[project]=await projects.list();
    registerApi(app,{dataDir,projects,runtime,authenticated:()=>()=>true});
    const routes=['/api/sessions/thread-1/git/fetch','/api/projects/'+project.id+'/git/fetch'];
    const fetchRemotes=(url:string)=>app.inject({method:'POST',url,payload:{repository:''}});
    for(const url of routes){
      const response=await fetchRemotes(url);
      assert.equal(response.statusCode,200,response.body);
      assert.deepEqual(response.json(),{skipped:'no-remotes',remotes:[]});
    }
    git('remote','add','origin',join(dataDir,'local-remote'));
    for(const url of routes){
      const response=await fetchRemotes(url);
      assert.equal(response.statusCode,403,response.body);
    }
  }finally{await app.close();await rm(dataDir,{recursive:true,force:true});}
});
