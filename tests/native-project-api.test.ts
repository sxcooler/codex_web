import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,readFile,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import Fastify from 'fastify';
import {Runtime} from '../src/codex/runtime.ts';
import {Projects} from '../src/projects.ts';
import {registerApi} from '../src/server/api.ts';
import {MetadataStore} from '../src/server/metadata.ts';
import {sha256} from '../src/shared/knowledge.ts';
import type {ProjectMemorySnapshot,ProjectMemorySnapshotReader} from '../src/shared/project-memory.ts';

async function fixture(t:any,mode='normal',projectMemorySnapshot?:ProjectMemorySnapshotReader){
  const dir=await mkdtemp(join(tmpdir(),'native-project-')),root=join(dir,'work');await mkdir(root);await mkdir(join(root,'one'));await mkdir(join(root,'two'));
  const projects=new Projects(root),workspaces=await projects.list();
  let runtime:Runtime,app:ReturnType<typeof Fastify>,api:ReturnType<typeof registerApi>;
  const start=()=>{
    runtime=new Runtime({executable:process.execPath,args:[fileURLToPath(new URL('./fixtures/runtime-server.mjs',import.meta.url)),mode],cwd:dir,idleMs:60_000});
    app=Fastify();
    app.setErrorHandler((error:any,_request,reply)=>reply.code(error.statusCode??500).send({error:error.message,code:error.code,partial:error.partial}));
    api=registerApi(app,{dataDir:dir,runtime,projects,authenticated:()=>()=>true,projectMemorySnapshot});
    runtime.setViewerCount(1);
  };
  start();
  t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true});});
  const rpc=async(method:string,params:any={})=>(await (runtime as any).getServer()).request(method,params);
  const post=(url:string,payload:any)=>app.inject({method:'POST',url,payload});
  return {get runtime(){return runtime;},get app(){return app;},get api(){return api;},
    restart:async()=>{await app.close();start();},projects,workspaces,rpc,post,root,metadataPath:join(dir,'metadata.sqlite')};
}
test('catalog startup, read-only GET, legacy/new client identities and projectless creation',async t=>{
  const f=await fixture(t);await f.app.ready();await f.post('/api/projects/refresh',{});
  const catalog=(await f.app.inject('/api/project-catalog')).json();assert.equal(catalog.state,'ready');assert.equal(catalog.projects.length,2);
  const before=await f.rpc('fixture/stats');await f.app.inject('/api/project-catalog');assert.equal((await f.rpc('fixture/stats')).projectLists,before.projectLists);
  assert.equal(before.initializeParams.capabilities.experimentalApi,true);
  const legacy=await f.post('/api/sessions',{projectId:f.workspaces[0].id,clientRequestId:'legacy-create'});assert.equal(legacy.statusCode,200,legacy.body);
  const stats=await f.rpc('fixture/stats');assert.equal(stats.lastThread.cwd,f.workspaces[0].path);assert.ok(stats.lastThread.projectId);
  const snapshot=(await f.app.inject('/api/sessions/'+legacy.json().threadId)).json();assert.equal(snapshot.thread.projectId,stats.lastThread.projectId);
  assert.equal((await f.app.inject('/api/sessions')).json().data[0].projectId,stats.lastThread.projectId);
  const explicit=await f.post('/api/sessions',{projectId:f.workspaces[0].id,nativeProjectId:stats.lastThread.projectId,clientRequestId:'explicit-create'});assert.equal(explicit.statusCode,200,explicit.body);
  assert.equal((await f.post('/api/sessions',{clientRequestId:'projectless-create'})).statusCode,200);assert.equal((await f.rpc('fixture/stats')).lastThread.projectId,undefined);
  const outside=await f.post('/api/sessions',{nativeProjectId:'outside',clientRequestId:'outside-create'});assert.notEqual(outside.statusCode,200);
});
test('manual project assignment endpoints are retired without changing native membership or cwd',async t=>{
  const f=await fixture(t);await f.post('/api/projects/refresh',{});
  const created=await f.post('/api/sessions',{projectId:f.workspaces[0].id,clientRequestId:'membership-create'}),id=created.json().threadId;
  const projectId=(await f.rpc('fixture/stats')).lastThread.projectId;
  assert.equal((await f.post('/api/sessions/'+id+'/project',{nativeProjectId:null})).statusCode,404);
  assert.equal((await f.post('/api/sessions/'+id+'/project',{nativeProjectId:projectId})).statusCode,404);
  assert.equal((await f.post('/api/sessions/'+id+'/project',{nativeProjectId:'missing'})).statusCode,404);
  assert.equal((await f.rpc('fixture/stats')).lastMetadata,undefined);const snapshot=(await f.app.inject('/api/sessions/'+id)).json();assert.equal(snapshot.thread.projectId,projectId);assert.equal(snapshot.thread.cwd,f.workspaces[0].path);
  await f.rpc('fixture/native-thread',{threadId:'external',status:{type:'active'},thread:{projectId}});assert.equal((await f.post('/api/sessions/external/project',{nativeProjectId:null})).statusCode,404);
  await f.rpc('fixture/native-thread',{threadId:'internal',status:{type:'idle'},thread:{parentThreadId:'parent'}});assert.equal((await f.post('/api/sessions/internal/project',{nativeProjectId:null})).statusCode,404);
});

test('foreground project refresh upgrades directory-based history, including archives and missing Web metadata, without loading model turns',async t=>{
 const f=await fixture(t),store=new MetadataStore(f.metadataPath);try{
 for(const [id,cwd] of [['legacy-web',f.root+'/dated/502'],['legacy-vscode',f.workspaces[1].path],['legacy-archive',f.workspaces[0].path],['internal',f.workspaces[0].path],['temporary',f.workspaces[0].path]])await f.rpc('fixture/native-thread',{threadId:id,status:{type:'notLoaded'},thread:{cwd,projectId:null,...(id==='internal'?{parentThreadId:'parent'}:{}),...(id==='temporary'?{ephemeral:true}:{})}});
 store.save('legacy-web',f.workspaces[0].path,'Legacy title');store.update('legacy-web',{favorite:true,hidden:true});const saved=store.get('legacy-web');
 await f.rpc('thread/archive',{threadId:'legacy-archive'});
 const ids=['legacy-vscode','legacy-archive'],read=(id:string)=>f.rpc('thread/read',{threadId:id,includeTurns:false});
 const before=await Promise.all(ids.map(read));await f.app.inject({method:'POST',url:'/api/projects/refresh',payload:{}});
 let current:any[]=[];const deadline=Date.now()+5000;
 do{current=await Promise.all(ids.map(read));if(current.every(row=>row.thread.projectId))break;await new Promise(r=>setTimeout(r,20));}while(Date.now()<deadline);
 assert.ok(current.every(row=>typeof row.thread.projectId==='string'),'Foreground refresh fills all eligible legacy memberships');
 const catalog=(await f.app.inject('/api/project-catalog')).json();
 for(let i=0;i<ids.length;i++){const expected=catalog.workspaces.find((row:any)=>row.workspaceId===f.workspaces[1-i].id).nativeProjectId;assert.equal(current[i].thread.projectId,expected);assert.equal(current[i].thread.cwd,before[i].thread.cwd);assert.equal(current[i].thread.name,before[i].thread.name);}
 assert.equal((await read('legacy-web')).thread.projectId,null,'Unverified Web project metadata cannot change native project ownership');
 assert.deepEqual(store.get('legacy-web'),saved);assert.equal((await read('internal')).thread.projectId,null);assert.equal((await read('temporary')).thread.projectId,null);
 assert.ok((await f.runtime.list(undefined,true)).data.some(row=>row.id==='legacy-archive'));
 const stats=await f.rpc('fixture/stats');assert.equal(stats.turnStarts,0);assert.equal(stats.resumes,0);assert.equal(stats.fullTurnLists,0);
 }finally{store.close();}
});
test('cwd selection uses current project roots, changes only cwd, rejects outside/projectless/occupied states',async t=>{
  const f=await fixture(t);await f.post('/api/projects/refresh',{});
  const created=await f.post('/api/sessions',{projectId:f.workspaces[0].id,clientRequestId:'cwd-create'}),id=created.json().threadId;
  const projectId=(await f.rpc('fixture/stats')).lastThread.projectId;
  assert.equal((await f.post('/api/sessions/'+id+'/cwd',{workspaceId:f.workspaces[1].id})).statusCode,409);
  await f.rpc('fixture/projects',{data:[{id:projectId,name:'Ordered',roots:f.workspaces.map(p=>({path:p.path}))}]});
  const moved=await f.post('/api/sessions/'+id+'/cwd',{workspaceId:f.workspaces[1].id});assert.equal(moved.statusCode,200,moved.body);assert.deepEqual(moved.json(),{cwd:f.workspaces[1].path,workspaceId:f.workspaces[1].id,nativeProjectId:projectId});assert.deepEqual((await f.rpc('fixture/stats')).lastSettings,{threadId:id,cwd:f.workspaces[1].path});
  const blocked=await f.post('/api/sessions/'+id+'/messages',{text:'must open first',clientRequestId:'cwd-before-open'});assert.equal(blocked.statusCode,409,blocked.body);assert.equal((await f.rpc('fixture/stats')).turnStarts,0);
  const opened=await f.post('/api/sessions/'+id+'/open',{});assert.equal(opened.statusCode,200,opened.body);assert.equal(opened.json().phase,'IDLE');assert.equal((f.runtime as any).state(id).cwd,f.workspaces[1].path);
  assert.equal((await f.post('/api/sessions/'+id+'/cwd',{workspaceId:'unsafe'})).statusCode,404);
  assert.equal((await f.post('/api/sessions/'+id+'/cwd',{cwd:'/outside'})).statusCode,400);
  const blank=(await f.post('/api/sessions',{clientRequestId:'blank-cwd'})).json();assert.equal((await f.post('/api/sessions/'+blank.threadId+'/cwd',{workspaceId:f.workspaces[0].id})).statusCode,409);
  (f.runtime as any).state(id).externalWriter=true;assert.equal((await f.post('/api/sessions/'+id+'/cwd',{workspaceId:f.workspaces[0].id})).statusCode,409);
});

test('a verified legacy cwd move updates the canonical conversation and fences earlier requests',async t=>{
  const f=await fixture(t,'workspace-move');await f.post('/api/projects/refresh',{});
  const [previous,destination]=f.workspaces;
  const created=await f.post('/api/sessions',{projectId:previous.id,clientRequestId:'verified-cwd-create'});
  assert.equal(created.statusCode,200,created.body);
  const {threadId,conversationId}=created.json(),native='/api/sessions/'+threadId,canonical='/api/conversations/'+conversationId;
  const timeline=()=>f.app.inject(canonical+'/timeline');
  const initial=(await timeline()).json();
  assert.equal(initial.projectId,previous.id);
  assert.equal(initial.managed,false);
  const lookup='/api/conversations/'+conversationId;
  const flags=await f.app.inject(lookup+'/management');
  assert.equal((await f.post(lookup+'/management',{field:'favorite',value:true,expectedVersion:flags.json().management.version,clientRequestId:'move-favorite'})).statusCode,200);
  const nativeProjectId=(await f.rpc('fixture/stats')).lastThread.projectId;
  await f.rpc('fixture/projects',{data:[{id:nativeProjectId,name:'Two roots',roots:f.workspaces.map(p=>({path:p.path}))}]});
  await writeFile(join(previous.path,'note.txt'),'old workspace');
  await writeFile(join(destination.path,'note.txt'),'new workspace');
  const file=(workspaceId:string)=>f.post(native+'/files/create',{workspaceId,directory:'',name:'from-editor.txt',type:'file'});
  const moved=await f.post(native+'/cwd',{workspaceId:destination.id});
  assert.equal(moved.statusCode,200,moved.body);
  assert.deepEqual((await f.post(native+'/cwd',{workspaceId:destination.id})).json(),moved.json());
  assert.equal((await f.rpc('fixture/stats')).workspaceMoves,1);
  const current=(await timeline()).json();
  assert.equal(current.conversationId,conversationId);
  assert.equal(current.projectId,destination.id);
  assert.ok(current.version>initial.version);
  assert.equal(current.canSend,true,current.blockReason);
  const alias=await f.app.inject('/api/conversation-aliases/native/'+threadId);
  assert.equal(alias.statusCode,200,alias.body);
  assert.equal(alias.json().conversationId,conversationId);
  const grouped=(await f.app.inject('/api/sessions?directory=true')).json().data.find((row:any)=>row.conversationId===conversationId);
  assert.equal(grouped.workspaceId,destination.id);
  assert.equal(grouped.management.favorite,true);
  assert.equal((await file(previous.id)).statusCode,409);
  assert.equal((await file(destination.id)).statusCode,200);
  const currentFile=await f.app.inject(native+'/files/content?path=note.txt');
  assert.match(currentFile.body,/new workspace/);
  assert.doesNotMatch(currentFile.body,/old workspace/);
  const command={agentId:'codex',text:'early-complete',clientRequestId:'verified-next-round',expectedVersion:initial.version};
  const stale=await f.post(canonical+'/messages',command);
  assert.equal(stale.statusCode,409,stale.body);
  assert.equal(stale.json().code,'CONVERSATION_VERSION_CONFLICT');
  assert.equal((await f.rpc('fixture/stats')).turnStarts,0);
  const next={...command,expectedVersion:current.version};
  assert.equal((await f.post(canonical+'/messages',next)).statusCode,200);
  const deadline=Date.now()+5000;
  let final:any;
  do{
    final=(await timeline()).json();
    if(final.turns?.at(-1)?.status==='completed')break;
    await new Promise(resolve=>setTimeout(resolve,25));
  }while(Date.now()<deadline);
  assert.equal(final.turns.at(-1).status,'completed',JSON.stringify(final));
  assert.equal((await f.post(canonical+'/messages',next)).statusCode,200);
  const stats=await f.rpc('fixture/stats');
  assert.equal(stats.turnStarts,1);
  assert.equal(stats.lastResume.threadId,threadId);
  assert.deepEqual(stats.lastTurn.sandboxPolicy.writableRoots,[destination.path]);
  assert.equal((await f.post(native+'/cwd',{workspaceId:previous.id})).statusCode,409);
  assert.equal(await readFile(join(previous.path,'note.txt'),'utf8'),'old workspace');
});

async function movableConversation(t:any,mode='workspace-move',memory?:ProjectMemorySnapshotReader,prompt?:string){
  const f=await fixture(t,mode,memory);await f.post('/api/projects/refresh',{});
  const [previous,destination]=f.workspaces;
  const created=await f.post('/api/sessions',{projectId:previous.id,clientRequestId:'fixture-workspace-move',prompt});
  assert.equal(created.statusCode,200,created.body);
  const {threadId,conversationId}=created.json(),native='/api/sessions/'+threadId,canonical='/api/conversations/'+conversationId;
  const nativeProjectId=(await f.rpc('fixture/stats')).lastThread.projectId;
  await f.rpc('fixture/projects',{data:[{id:nativeProjectId,name:'Two roots',roots:f.workspaces.map(p=>({path:p.path}))}]});
  const timeline=()=>f.app.inject(canonical+'/timeline');
  const move=()=>f.post(native+'/cwd',{workspaceId:destination.id});
  const send=(expectedVersion:number,clientRequestId='workspace-next-request')=>f.post(canonical+'/messages',{
    agentId:'codex',text:'early-complete',clientRequestId,expectedVersion,
  });
  return {f,previous,destination,threadId,conversationId,native,canonical,nativeProjectId,move,send,timeline};
}

test('workspace changes serialize old legacy and canonical commands with the same conversation',async t=>{
  const x=await movableConversation(t);
  const initial=(await x.timeline()).json();
  await x.f.rpc('fixture/workspace-move',{mode:'hold'});
  const moving=x.move();
  for(let i=0;i<120&&(await x.f.rpc('fixture/stats')).workspaceMoves!==1;i++)await delay(15);
  assert.equal((await x.f.rpc('fixture/stats')).workspaceMoves,1);
  const oldOpen=x.f.post(x.native+'/open',{});
  const oldRaw=x.f.post(x.native+'/messages',{text:'old workspace request',clientRequestId:'old-raw-workspace'});
  const oldFile=x.f.post(x.native+'/files/create',{workspaceId:x.previous.id,directory:'',name:'queued.txt',type:'file'});
  const oldRead=x.f.app.inject(x.native+'/files/content?path=note.txt');
  const oldVersion=x.send(initial.version);
  await delay(50);
  assert.equal((await x.f.rpc('fixture/stats')).turnStarts,0);
  await x.f.rpc('fixture/workspace-move-finish');
  assert.equal((await moving).statusCode,200);
  for(const pending of [oldOpen,oldRaw,oldFile,oldRead]){
    const rejected=await pending;
    assert.equal(rejected.statusCode,409,rejected.body);
    assert.equal(rejected.json().code,'CONVERSATION_WORKSPACE_CHANGED');
  }
  assert.equal((await oldVersion).json().code,'CONVERSATION_VERSION_CONFLICT');
  assert.equal((await x.f.rpc('fixture/stats')).turnStarts,0);
});

test('a lost native cwd write receipt is reconciled after a cold Web restart without resending',async t=>{
  const x=await movableConversation(t);
  const before=(await x.timeline()).json();
  assert.equal(before.bindings[0].identity,'verified');
  await x.f.rpc('fixture/workspace-move',{mode:'lose-receipt'});
  const missing=await x.move();
  assert.ok(missing.statusCode>=500,missing.body);
  await x.f.restart();
  await x.f.rpc('fixture/workspace-account',{userId:'another-workspace-fixture-user'});
  const wrong=await x.timeline();
  assert.equal(wrong.statusCode,409,wrong.body);
  assert.equal(wrong.json().code,'CONVERSATION_BINDING_CHANGED');
  const wrongFiles=await x.f.app.inject(x.native+'/files/content?path=note.txt');
  assert.equal(wrongFiles.statusCode,409,wrongFiles.body);
  assert.equal(wrongFiles.json().code,'CONVERSATION_BINDING_CHANGED');
  const wrongAlias=await x.f.app.inject('/api/conversation-aliases/native/'+x.threadId);
  assert.equal(wrongAlias.statusCode,409,wrongAlias.body);
  assert.equal(wrongAlias.json().code,'CONVERSATION_BINDING_CHANGED');
  await x.f.rpc('fixture/workspace-account',{userId:'workspace-fixture-user'});
  const next=await x.timeline();
  assert.equal(next.statusCode,200,next.body);
  assert.equal(next.json().projectId,x.destination.id);
  assert.ok(next.json().version>before.version);
  assert.equal(next.json().canSend,true,next.body);
  assert.equal((await x.move()).statusCode,200);
  assert.equal((await x.f.rpc('fixture/stats')).workspaceMoves,1);
  assert.equal((await x.send(before.version)).json().code,'CONVERSATION_VERSION_CONFLICT');
  assert.equal((await x.send(next.json().version)).statusCode,200);
  for(let i=0;i<120&&(await x.f.rpc('fixture/stats')).turnStarts===0;i++)await delay(15);
  const stats=await x.f.rpc('fixture/stats');
  assert.equal(stats.turnStarts,1);
  assert.deepEqual(stats.lastTurn.sandboxPolicy.writableRoots,[x.destination.path]);
});

test('a definitive rejection permits the original scope while an unconfirmed move with the old cwd bars dispatch',async t=>{
  const x=await movableConversation(t);
  const before=(await x.timeline()).json();
  await x.f.rpc('fixture/workspace-move',{mode:'reject'});
  const rejected=await x.move();
  assert.equal(rejected.statusCode,409,rejected.body);
  assert.equal(rejected.json().code,'RUNTIME_CWD_REJECTED');
  assert.equal((await x.timeline()).json().projectId,x.previous.id);
  assert.equal((await x.timeline()).json().version,before.version);
  await x.f.rpc('fixture/workspace-move',{mode:'unknown-old'});
  const uncertain=await x.move();
  assert.equal(uncertain.statusCode,504,uncertain.body);
  assert.equal((await x.f.rpc('thread/read',{threadId:x.threadId})).thread.cwd,x.previous.path);
  for(const blocked of [await x.timeline(),await x.move(),await x.send(before.version),await x.f.post(x.native+'/open',{}),
    await x.f.app.inject(x.native+'/files/content?path=note.txt')]){
    assert.equal(blocked.statusCode,409,blocked.body);
    assert.equal(blocked.json().code,'CONVERSATION_WORKSPACE_MOVE_UNCONFIRMED');
  }
  assert.equal((await x.f.rpc('fixture/stats')).workspaceMoves,2);
  assert.equal((await x.f.rpc('fixture/stats')).turnStarts,0);
});

test('a stale older projection is repaired only within its verified native project',async t=>{
  const x=await movableConversation(t);
  const before=(await x.timeline()).json();
  const seed=(cwd:string,projectId:string)=>x.f.rpc('fixture/native-thread',{threadId:x.threadId,thread:{cwd,projectId},status:{type:'idle'}});
  await seed(x.destination.path,'different-native-project');
  assert.equal((await x.timeline()).statusCode,409);
  assert.equal((await x.send(before.version)).statusCode,409);
  await seed(x.destination.path,x.nativeProjectId);
  const repaired=await x.timeline();
  assert.equal(repaired.statusCode,200,repaired.body);
  assert.equal(repaired.json().projectId,x.destination.id);
  assert.ok(repaired.json().version>before.version);
  assert.equal((await x.f.rpc('fixture/stats')).workspaceMoves,0);
});

function projectMemory(token:string):ProjectMemorySnapshot{
  return {revision:1,brief:token,entries:[{id:token,version:1,status:'active',text:token,
    source:{kind:'correction',digest:sha256(token)},recordedAt:'2026-12-02T00:00:00Z'}]};
}

test('the moved conversation reads new project memory and keeps old native originals out of that project',async t=>{
  const decisions=new Map<string,ProjectMemorySnapshot>();
  const x=await movableConversation(t,'workspace-move',projectId=>decisions.get(projectId)??{revision:0,entries:[],brief:''});
  decisions.set(x.previous.id,projectMemory('OLD-WORKSPACE-MEMORY-ONLY'));
  decisions.set(x.destination.id,projectMemory('NEW-WORKSPACE-MEMORY-ONLY'));
  const nativeFirst=await x.f.post(x.native+'/messages',{text:'early-complete',clientRequestId:'old-original-before-move'});
  assert.equal(nativeFirst.statusCode,200,nativeFirst.body);
  const before=(await x.timeline()).json();
  const old=before.turns[0];
  const source={conversationId:x.conversationId,turnId:old.id,role:'user' as const};
  assert.equal((await x.f.api.verifyProjectMemorySource(x.previous.id,source))?.text,'early-complete');
  assert.equal((await x.move()).statusCode,200);
  const moved=(await x.timeline()).json();
  assert.equal(moved.turns[0].id,old.id);
  assert.equal(await x.f.api.verifyProjectMemorySource(x.destination.id,source),undefined);
  const opened=await x.f.post(x.native+'/open',{});
  assert.equal(opened.statusCode,200,opened.body);
  const legacy=await x.f.post(x.native+'/messages',{text:'old alias must not bypass new memory',clientRequestId:'raw-new-workspace-memory'});
  assert.equal(legacy.statusCode,409,legacy.body);
  assert.equal(legacy.json().code,'CONVERSATION_USE_CANONICAL_WRITER');
  assert.equal((await x.f.rpc('fixture/stats')).turnStarts,1);
  assert.equal((await x.send(moved.version)).statusCode,200);
  let written:any;
  for(let i=0;i<150;i++){
    written=(await x.timeline()).json().turns.find((turn:any)=>turn.clientRequestId==='workspace-next-request');
    if(written&&['completed','failed','unknown'].includes(written.status))break;
    await delay(20);
  }
  assert.equal(written?.source,'web');
  assert.equal(written.status,'completed',JSON.stringify(written));
  assert.equal(written.projectMemory.included[0].id,'NEW-WORKSPACE-MEMORY-ONLY');
  const prompt=(await x.f.rpc('fixture/stats')).lastTurn.input[0].text;
  assert.match(prompt,/NEW-WORKSPACE-MEMORY-ONLY/);
  assert.doesNotMatch(prompt,/OLD-WORKSPACE-MEMORY-ONLY/);
  assert.equal((await x.f.api.verifyProjectMemorySource(x.destination.id,{...source,turnId:written.id}))?.text,'early-complete');
});

test('first native memory and a fixed ceiling independently fence a legacy cwd move',async t=>{
  await t.test('the initial native receipt protects memory before the canonical timeline is opened',async t=>{
    const x=await movableConversation(t,'workspace-move',()=>projectMemory('RECEIVED-BEFORE-ADOPTION'),'early-complete');
    const rejected=await x.move();
    assert.equal(rejected.statusCode,409,rejected.body);
    assert.equal(rejected.json().code,'CONVERSATION_USE_CANONICAL_WRITER');
    const stats=await x.f.rpc('fixture/stats');
    assert.equal(stats.workspaceMoves,0);
    assert.match(stats.lastTurn.input[0].text,/RECEIVED-BEFORE-ADOPTION/);
    assert.equal((await x.timeline()).json().projectId,x.previous.id);
  });
  await t.test('a fixed ceiling retains the canonical writer',async t=>{
    const x=await movableConversation(t);
    const before=(await x.timeline()).json();
    const fixed=await x.f.post(x.canonical+'/write-ceiling',{mode:'workspace',expectedVersion:before.version,clientRequestId:'workspace-write-ceiling'});
    assert.equal(fixed.statusCode,200,fixed.body);
    const rejected=await x.move();
    assert.equal(rejected.statusCode,409,rejected.body);
    assert.equal(rejected.json().code,'CONVERSATION_USE_CANONICAL_WRITER');
    assert.equal((await x.f.rpc('fixture/stats')).workspaceMoves,0);
  });
});
for(const mode of ['projects-partial','projects-loop','projects-unavailable','projects-create-fail'])test(mode+' stops session creation before thread/start and model turns',async t=>{
  const f=await fixture(t,mode);const result=await f.post('/api/sessions',{projectId:f.workspaces[0].id,clientRequestId:'failed-create',prompt:'never send'});assert.equal(result.statusCode,503,result.body);
  const stats=await f.rpc('fixture/stats');assert.equal(stats.lastThread,undefined);assert.equal(stats.turnStarts,0);if(mode!=='projects-create-fail')assert.equal(stats.projectCreates,0);
});
test('cwd verification failure reports error without claiming success',async t=>{
  const f=await fixture(t,'cwd-mismatch');await f.post('/api/projects/refresh',{});
  const id=(await f.post('/api/sessions',{projectId:f.workspaces[0].id,clientRequestId:'cwd-bad-create'})).json().threadId,projectId=(await f.rpc('fixture/stats')).lastThread.projectId;
  await f.rpc('fixture/projects',{data:[{id:projectId,name:'one',roots:f.workspaces.map(p=>({path:p.path}))}]});
  assert.equal((await f.post('/api/sessions/'+id+'/cwd',{workspaceId:f.workspaces[1].id})).statusCode,503);
});
test('native ignored identity preserves partial thread and never sends prompt',async t=>{
  const f=await fixture(t,'projects-ignore-identity');
  const result=await f.post('/api/sessions',{projectId:f.workspaces[0].id,clientRequestId:'ignored-identity',prompt:'never send'});
  assert.equal(result.statusCode,503,result.body);assert.ok(result.json().partial.threadId);assert.equal((await f.rpc('fixture/stats')).turnStarts,0);
});
test('project create without a session registers its directory; failed registration retains directory and retry state',async t=>{
  const f=await fixture(t,'projects-create-fail');
  const created=await f.post('/api/projects',{name:'New',folderName:'new'});assert.equal(created.statusCode,200,created.body);assert.ok(created.json().project.id);
  assert.equal(created.json().native.state,'unavailable');assert.equal(created.json().nativeProjectId,null);
  assert.equal((await f.projects.resolve(created.json().project.id)).name,'New');
  const status=(await f.app.inject('/api/project-catalog')).json();assert.equal(status.workspaces.find((row:any)=>row.workspaceId===created.json().project.id).status,'failed');assert.equal((await f.rpc('fixture/stats')).turnStarts,0);
});
test('runtime native project pagination accepts all pages and bounds malformed/endless reads',async t=>{
  const runtime=new Runtime({executable:'unused',cwd:process.cwd()});t.after(()=>runtime.close());let calls=0;
  t.mock.method(runtime,'projectContext',async()=>({home:process.cwd(),epoch:'fixture'}));t.mock.method(runtime,'assertProjectContext',()=>{});
  t.mock.method(runtime as any,'call',async(_method:string,input:any)=>{calls++;return {data:[{id:'p'+calls,name:'Name',roots:[{path:process.cwd()}]}],...(input.cursor?{}:{nextCursor:'last'})};});
  assert.equal((await runtime.listProjects()).length,2);assert.equal(calls,2);
  t.mock.method(runtime as any,'call',async()=>({data:[],nextCursor:String(++calls)}));await assert.rejects(runtime.listProjects(),/page limit/);assert.equal(calls,102);
});
test('runtime project and settings notifications preserve identity/cwd and publish catalog invalidation',async t=>{
  const runtime=new Runtime({executable:'unused',cwd:process.cwd()});t.after(()=>runtime.close());const changes:any[]=[];let catalogs=0;
  runtime.on('change',event=>changes.push(event));runtime.on('projectCatalogChanged',()=>catalogs++);
  (runtime as any).onNotification({method:'project/changed',params:{changeType:'updated',projectId:'p'}});
  (runtime as any).onNotification({method:'thread/project/updated',params:{threadId:'one',projectId:null}});
  (runtime as any).onNotification({method:'thread/settings/updated',params:{threadId:'one',threadSettings:{cwd:process.cwd(),model:'fixture',effort:'high'}}});
  assert.equal(catalogs,2);assert.equal(changes[0].patch.thread.projectId,null);assert.equal(changes.at(-1).patch.thread.cwd,process.cwd());
});
test('identity mutations refuse activity arriving while their fresh header is read',async t=>{
  const runtime=new Runtime({executable:'unused',cwd:process.cwd()});t.after(()=>runtime.close());let writes=0;
  t.mock.method(runtime,'assertProjectContext',()=>{});
  t.mock.method(runtime,'threadHeaderRead',async()=>{(runtime as any).state('one').activeTurnId='active';return {id:'one',cwd:process.cwd(),status:{type:'idle'},projectId:'p'};});
  t.mock.method(runtime as any,'mutation',async()=>{writes++;});
  await assert.rejects(runtime.setThreadProject('one','p',{cwd:process.cwd(),context:{home:process.cwd(),epoch:'fixture'}}),/active/);assert.equal(writes,0);
});
