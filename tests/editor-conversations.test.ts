import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {Runtime} from '../src/codex/runtime.ts';
import {EditorConversations} from '../src/orchestration/editor-conversations.ts';
import {pluginInventory} from '../src/adapters/antigravity/plugins.ts';
import {HarnessStore} from '../src/orchestration/store.ts';
import {Projects} from '../src/projects.ts';
import {buildServer} from '../src/server/app.ts';
import {initializeAuth} from '../src/server/auth.ts';
import type {AgentChatSnapshot,EditorAgent,EditorNativeSession} from '../src/shared/agents.ts';

function fixture(){
  const catalog={models:[{id:'m1',label:'One'},{id:'m2',label:'Two'}],defaultModel:'m1'},sessions:string[]=[],prompts:string[]=[];
  let accept:(v:{status:'cancelled'|'completed'})=>void=()=>{},catalogReads=0;
  const agent:EditorAgent={id:'fixture',label:'Fixture',view:'standard',available:async()=>true,models:async()=>{catalogReads++;return catalog;},
    async open(_,id){
      const nativeSessionId=id??randomUUID();sessions.push(nativeSessionId);
      let emit:Parameters<EditorNativeSession['prompt']>[1];
      return {nativeSessionId,catalog,async select(model='m1'){if(!catalog.models.some(x=>x.id===model))throw new Error('Unrecognized model.');return {model};},
        async prompt(text,events){prompts.push(text);emit=events;events.text('part ');events.tool('Read synthetic file');
          if(text==='approval'){events.permission({id:'ask',title:'Read fixture?',options:[{id:'yes',label:'Allow'}]});return new Promise(r=>{accept=r;});}
          if(text==='wait')return new Promise(r=>{accept=r;});
          events.text('done');return {status:'completed'};},
        answer(request,option){assert.deepEqual([request,option],['ask','yes']);emit.text('allowed');accept({status:'completed'});},
        cancel(){accept({status:'cancelled'});},async close(){}};
    }};
  return {agent,sessions,prompts,reads:()=>catalogReads};
}
test('native plugin inventory preserves unknown status and drops private local fields',()=>{
  assert.deepEqual(pluginInventory('[]'),[]);
  assert.deepEqual(pluginInventory(JSON.stringify([{name:'Example',path:'private',version:'1',enabled:false},{name:'Other'}])),[{name:'Example',version:'1',enabled:false},{name:'Other'}]);
  assert.throws(()=>pluginInventory('{}'));assert.throws(()=>pluginInventory('[{}]'));
});
async function until(read:()=>AgentChatSnapshot|Promise<AgentChatSnapshot>,accept:(s:AgentChatSnapshot)=>boolean){
  for(let i=0;i<100;i++){const snapshot=await read();if(accept(snapshot))return snapshot;await delay(10);}
  assert.fail('Conversation did not reach the expected state.');
}

test('normal Web routes start any registered editor, preserve native links, enforce CSRF and one confirmed model dispatch',async t=>{
  const root=await mkdtemp(join(tmpdir(),'editor-web-')),work=join(root,'work'),dataDir=join(root,'web');await mkdir(work);
  await initializeAuth(dataDir,'isolated-editor-password');
  const runtime=new Runtime({cwd:work,executable:process.execPath}),projects=new Projects(work),f=fixture();
  const native:EditorAgent={id:'codex',label:'Codex',view:'native',available:async()=>true,models:async()=>({models:[]})};
  const app=await buildServer({origin:'http://localhost:3000',projects,runtime,dataDir,editorAgents:[native,f.agent]});
  t.after(async()=>{await app.close();await runtime.close();await rm(root,{recursive:true,force:true});});
  const host={host:'localhost:3000'},token=await app.inject({url:'/api/auth/session',headers:host});
  const headers={...host,origin:'http://localhost:3000','x-csrf-token':token.json().csrfToken,cookie:token.cookies[0].name+'='+token.cookies[0].value};
  const login=await app.inject({method:'POST',url:'/api/auth/login',headers,payload:{password:'isolated-editor-password'}});
  headers.cookie+='; '+login.cookies[0].name+'='+login.cookies[0].value;
  const get=(url:string)=>app.inject({url,headers}),post=(url:string,payload:Record<string,unknown>)=>app.inject({method:'POST',url,headers,payload});
  assert.equal((await app.inject({url:'/api/agents',headers:host})).statusCode,401);
  assert.deepEqual((await get('/api/agents')).json().agents.map((a:{id:string;conversation:boolean})=>[a.id,a.conversation]),
    [['codex',true],['fixture',false]]);
  await Promise.all([get('/api/agents/fixture/models'),get('/api/agents/fixture/models')]);assert.equal(f.reads(),1);
  const body={agentId:'fixture',prompt:'approval',model:'m2',clientRequestId:randomUUID()};
  assert.equal((await app.inject({url:'/api/sessions',method:'POST',headers:{...headers,'x-csrf-token':'wrong'},payload:body})).statusCode,403);
  assert.equal((await post('/api/sessions',{...body,agentId:'missing'})).statusCode,404);
  const creation=await post('/api/sessions',body);assert.equal(creation.statusCode,200,creation.body);
  const created=creation.json(),base='/api'+created.conversationUrl,read=async()=>(await get(base)).json() as AgentChatSnapshot;
  assert.match(base,/^\/api\/agent-conversations\//);
  assert.equal((await post('/api/sessions',body)).json().threadId,created.threadId);
  assert.equal((await post('/api/sessions',{...body,prompt:'wrong reuse'})).statusCode,409);
  const waiting=await until(read,s=>s.turns[0]?.permission?.id==='ask'),turnId=waiting.turns[0].id;
  assert.equal(waiting.turns[0].model,'m2');assert.deepEqual(waiting.turns[0].tools,['Read synthetic file']);
  const answer={turnId,expectedVersion:waiting.version,clientRequestId:randomUUID(),requestId:'ask',optionId:'yes'};
  assert.equal((await post(base+'/permissions',{...answer,optionId:'wrong'})).statusCode,409);
  assert.equal((await post(base+'/permissions',answer)).statusCode,200);
  const done=await until(read,s=>s.turns[0].status==='completed');assert.equal(done.turns[0].reply,'part allowed');
  assert.equal((await post(base+'/permissions',answer)).statusCode,200);
  const next={text:'wait',expectedVersion:done.version,clientRequestId:randomUUID()};
  const [a,b]=await Promise.all([post(base+'/messages',next),post(base+'/messages',next)]);
  assert.deepEqual([a.statusCode,b.statusCode],[200,200]);
  const active=await until(read,s=>!!s.turns[1]?.model);
  assert.equal((await post(base+'/cancel',{turnId:active.turns[0].id,clientRequestId:randomUUID(),expectedVersion:0})).statusCode,409);
  assert.equal((await post(base+'/cancel',{turnId:active.turns[1].id,clientRequestId:randomUUID(),expectedVersion:0})).statusCode,200);
  await until(read,s=>s.turns[1].status==='cancelled');
  await post(base+'/messages',{text:'different',model:'invented',clientRequestId:randomUUID()});
  await until(read,s=>s.turns[2]?.status==='failed');assert.deepEqual(f.prompts,['approval','wait']);
  assert.equal((await get('/api/agent-conversations')).json().conversations.length,1);
  const newProject=await post('/api/projects',{folderName:'another',name:'Another',initialPrompt:'hello',agentId:'fixture',model:'m1',clientRequestId:randomUUID()});
  assert.equal(newProject.statusCode,200,newProject.body);
  const second=await until(async()=>(await get('/api'+newProject.json().session.conversationUrl)).json(),s=>s.turns[0].status==='completed');
  assert.equal(second.projectId,newProject.json().project.id);assert.notEqual(second.id,created.threadId);
  const db=new DatabaseSync(join(dataDir,'agent-conversations.sqlite'));
  try{
    const insert=db.prepare('INSERT INTO turns(id,chat,data,dispatched) VALUES(?,?,?,1)');
    for(let index=0;index<80;index++){
      const id='fixture-history-'+index;
      insert.run(id,created.threadId,JSON.stringify({id,clientRequestId:'history-request-'+index,text:'legacy '+index,reply:'reply '+index,status:'completed',
        acpPrompt:{role:'user',digest:'internal-prompt-fingerprint',bytes:24},acpReplayGap:{fragments:[],limited:true}}));
    }
  }finally{db.close();}
  const window=(await get(base+'?window=latest')).json();
  assert.equal(window.turns.length,40);
  assert.equal(window.turns[0].id,'fixture-history-40');
  const older=await get(base+'?window=latest&before='+encodeURIComponent(window.window.nextCursor));
  assert.equal(older.statusCode,200,older.body);
  assert.equal(older.json().turns.at(-1).id,'fixture-history-39');
  const located=await get(base+'?window=latest&roundId=fixture-history-5');
  assert.equal(located.statusCode,200,located.body);
  assert.equal(located.json().turns.at(-1).id,'fixture-history-5');
  const receipt=(await get(base+'?window=latest&receipt=history-request-5')).json();
  assert.equal(receipt.window.receipt.id,'fixture-history-5');
  const full=await read();
  assert.equal(full.turns.length,83);
  for(const response of [full,window,older.json(),located.json(),receipt]){
    assert.doesNotMatch(JSON.stringify(response),/internal-prompt-fingerprint|acpPrompt|acpReplayGap/);
  }
});

test('opening project CLI history deduplicates the source and forks only once per request',async t=>{
  const root=await mkdtemp(join(tmpdir(),'editor-native-history-'));
  const f=fixture(),owners=new Map<string,string>();
  let forks=0;
  const agent:EditorAgent={...f.agent,id:'antigravity',history:{
    async list(){return {sessions:[{sessionId:'parent',title:'CLI task'}],canFork:true};},
    async read(_cwd,{sessionId,beforeRead,beforeFork,fork}){
      beforeRead(sessionId);
      if(fork){beforeFork?.();sessionId='child-'+(++forks);beforeRead(sessionId);}
      return {sessionId,messages:[{role:'user',text:'Original instruction'},{role:'assistant',text:'Original result'}]};
    },
  }};
  t.after(()=>rm(root,{recursive:true,force:true}));
  const store=new EditorConversations(join(root,'chat.sqlite'),new Projects(root),[agent],undefined,(id,nativeId,operation)=>{
    if(operation==='claim'){assert.equal(owners.has(nativeId),false);owners.set(nativeId,id);}
    else assert.equal(owners.get(nativeId),id);
  },()=>()=>{});
  try{
    const input={sessionId:'parent',fork:false,clientRequestId:randomUUID()};
    const open=(input:Parameters<typeof store.openNativeHistory>[0])=>store.openNativeHistory(input,()=>true);
    const parent=await open(input);
    assert.deepEqual(await open({...input,clientRequestId:randomUUID()}),parent);
    const branch={...input,fork:true,clientRequestId:randomUUID()};
    const child=await open(branch);
    assert.deepEqual(await open(branch),child);
    await assert.rejects(store.openNativeHistory(branch,()=>false),/authorized history view/);
    const imported=await store.conversationTarget(child.conversationUrl.split('/').at(-1)!);
    assert.deepEqual(imported.readImportedGap()?.fragments.map(fragment=>fragment.role),['user','assistant']);
    assert.notEqual(parent.conversationUrl,child.conversationUrl);
    assert.equal(forks,1);
    assert.equal(store.snapshot(child.conversationUrl.split('/').at(-1)!).nativeHistory?.length,2);
    await assert.rejects(open({...input,sessionId:'other-workspace',clientRequestId:randomUUID()}),/workspace/);
    assert.deepEqual(f.prompts,[]);
  }finally{await store.close();}
});

test('Web recovery retains partial output, distinguishes native dispatch, and never resends an uncertain turn',async t=>{
  const root=await mkdtemp(join(tmpdir(),'editor-recover-')),file=join(root,'chat.sqlite'),f=fixture(),projects=new Projects(root);
  t.after(()=>rm(root,{recursive:true,force:true}));
  const first=new EditorConversations(file,projects,[f.agent]);
  const create=()=>first.create({agentId:'fixture',clientRequestId:randomUUID(),prompt:'hello'});
  const a=(await create())!.threadId,b=(await create())!.threadId;
  await Promise.all([a,b].map(id=>until(()=>first.snapshot(id),s=>s.turns[0].status==='completed')));
  await first.close();
  const db=new DatabaseSync(file);
  db.prepare("UPDATE turns SET data=json_set(data,'$.status','running','$.reply','known prefix'), dispatched=CASE chat WHEN ? THEN 1 ELSE 0 END").run(a);db.close();
  const restored=new EditorConversations(file,projects,[f.agent]);
  try{
    assert.equal(restored.snapshot(a).turns[0].status,'unknown');assert.equal(restored.snapshot(a).turns[0].reply,'known prefix');
    assert.equal(restored.snapshot(b).turns[0].status,'failed');
    await assert.rejects(restored.message(a,{text:'duplicate?',clientRequestId:randomUUID()}),/no confirmed/);
    await restored.message(b,{text:'user requested retry',clientRequestId:randomUUID()});
    await until(()=>restored.snapshot(b),s=>s.turns[1].status==='completed');
    assert.deepEqual(f.prompts,['hello','hello','user requested retry']);assert.equal(f.sessions[1],f.sessions[2]);
  }finally{await restored.close();}
});

test('legacy writer release waits for a same-chat catalog connection to exit',async t=>{
  const root=await mkdtemp(join(tmpdir(),'editor-catalog-release-'));
  const f=fixture();
  const entered=Promise.withResolvers<void>(),exited=Promise.withResolvers<void>();
  let probing=false;
  const agent:EditorAgent={...f.agent,async open(cwd,id){
    const session=await f.agent.open!(cwd,id);
    return probing?{...session,disconnect(){entered.resolve();return exited.promise;}}:session;
  }};
  const store=new EditorConversations(join(root,'chat.sqlite'),new Projects(root),[agent]);
  t.after(async()=>{await store.close();await rm(root,{recursive:true,force:true});});
  const {threadId}= (await store.create({agentId:f.agent.id,clientRequestId:randomUUID(),prompt:'original'}))!;
  await until(()=>store.snapshot(threadId),snapshot=>snapshot.turns[0].status==='completed');
  assert.equal(await store.releaseForConversation(threadId),true);
  probing=true;
  const read=store.conversationCatalog(threadId);
  await entered.promise;
  const release=store.releaseForConversation(threadId);
  try{
    assert.equal(await Promise.race([release.then(()=>true),delay(0,false)]),false);
  }finally{exited.resolve();}
  await read;
  assert.equal(await release,true);
  assert.equal(f.sessions.length,2);
});

test('legacy writer release rechecks only the old native connection after an inconclusive close',async t=>{
  const root=await mkdtemp(join(tmpdir(),'editor-late-release-'));
  const f=fixture();
  let confirmed=false,closeCalls=0;
  const agent:EditorAgent={...f.agent,async open(cwd,id){
    const session=await f.agent.open!(cwd,id);
    return {...session,async close(){closeCalls++;throw Error('Cleanup still pending');},
      async closeForRecovery(){return confirmed;}};
  }};
  const store=new EditorConversations(join(root,'chat.sqlite'),new Projects(root),[agent]);
  t.after(async()=>{await store.close();await rm(root,{recursive:true,force:true});});
  const {threadId}= (await store.create({agentId:f.agent.id,clientRequestId:randomUUID(),prompt:'original'}))!;
  await until(()=>store.snapshot(threadId),snapshot=>snapshot.turns[0].status==='completed');
  assert.equal(await store.releaseForConversation(threadId),false);
  assert.equal(closeCalls,1);
  await assert.rejects(store.workspaceAuthority(threadId),{code:'GIT_WORKSPACE_WRITER_UNCONFIRMED'});
  const readOnly=await store.workspaceAuthority(threadId,true);
  assert.equal(readOnly.cwd,root);
  assert.equal(readOnly.writerConfirmed,false);
  confirmed=true;
  assert.equal(await store.releaseForConversation(threadId),true);
  assert.equal((await store.workspaceAuthority(threadId)).writerConfirmed,true);
  assert.equal(closeCalls,1);
  assert.equal(f.sessions.length,1);
});

test('named canvases retain membership per project, survive reopens, and enforce receipts and optimistic versions',async t=>{
  const root=await mkdtemp(join(tmpdir(),'named-canvas-')),file=join(root,'tasks.sqlite'),store=new HarnessStore(file);
  t.after(()=>rm(root,{recursive:true,force:true}));
  const task=store.command('p',{type:'create',expectedVersion:0,commandId:randomUUID(),title:'A'});
  const create={expectedVersion:0,commandId:randomUUID(),name:'Topic',taskIds:[task.id]};
  const canvas=store.saveCanvas('p',create);
  assert.deepEqual(store.saveCanvas('p',create),canvas);
  assert.throws(()=>store.saveCanvas('p',{...create,name:'Changed'}),/reused/);
  assert.throws(()=>store.saveCanvas('another',{...create,commandId:randomUUID()}),/task/);
  assert.throws(()=>store.saveCanvas('another',{...create,id:canvas.id,expectedVersion:1,taskIds:[]}),/Canvas/);
  const updated=store.saveCanvas('p',{...create,id:canvas.id,name:'Renamed',expectedVersion:1,commandId:randomUUID()});
  assert.throws(()=>store.saveCanvas('p',{...create,id:canvas.id,expectedVersion:1,commandId:randomUUID()}),/another client/);
  store.close();const again=new HarnessStore(file);
  try{assert.deepEqual(again.canvases('p'),[updated]);assert.deepEqual(again.canvases('another'),[]);}finally{again.close();}
});
