import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,rm} from 'node:fs/promises';
import {get,type IncomingMessage} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test,{type TestContext} from 'node:test';
import {fileURLToPath} from 'node:url';
import {Runtime} from '../src/codex/runtime.ts';
import {Projects} from '../src/projects.ts';
import {buildServer} from '../src/server/app.ts';
import {initializeAuth} from '../src/server/auth.ts';
import {MetadataStore} from '../src/server/metadata.ts';
import {submissionUnknown} from '../src/web/submission.ts';

const origin='http://localhost:3000',host='localhost:3000',password='last-task-test-password';
const path='/api/last-task-settings';
const empty={revision:0,lastUsed:null};
const first={revision:1,lastUsed:{model:'fixture',effort:'high'}};
const second={revision:2,lastUsed:{model:'actual-text',effort:'low'}};
const taskA={clientRequestId:'task-first',prompt:'early-complete',model:'fixture',effort:'high'};
const taskB={clientRequestId:'task-second',prompt:'early-complete',model:'actual-text',effort:'low'};

async function fixture(t:TestContext,mode='recovery-browser'){
  const dir=await mkdtemp(join(tmpdir(),'last-task-settings-')),dataDir=join(dir,'data');
  const projects=new Projects(join(dir,'work'));
  await mkdir(projects.root);
  await initializeAuth(dataDir,password);
  const metadataPath=join(dataDir,'metadata.sqlite');
  const legacy=new DatabaseSync(metadataPath);
  legacy.exec(`CREATE TABLE session_meta(thread_id TEXT PRIMARY KEY,project_path TEXT,web_title TEXT,last_opened_at INTEGER NOT NULL,created_at INTEGER NOT NULL,favorite INTEGER NOT NULL DEFAULT 0,hidden INTEGER NOT NULL DEFAULT 0,updated_at INTEGER);
    PRAGMA user_version=1;
    INSERT INTO session_meta(thread_id,web_title,last_opened_at,created_at,favorite,hidden) VALUES('legacy','Saved title',1,1,1,1);`);
  legacy.close();
  const start=async()=>{
    const runtime=new Runtime({executable:process.execPath,args:[fileURLToPath(new URL('./fixtures/runtime-server.mjs',import.meta.url)),mode],cwd:dir,idleMs:60_000});
    const app=await buildServer({dataDir,origin,runtime,projects});
    runtime.setViewerCount(1);
    return {app,runtime};
  };
  let server=await start();
  t.after(async()=>{await server.app.close();await rm(dir,{recursive:true,force:true});});
  return {...server,metadataPath,projects,restart:async()=>{
    await server.app.close();server=await start();return server;
  }};
}

async function signin(app:Awaited<ReturnType<typeof buildServer>>){
  const csrf=await app.inject({url:'/api/auth/session',headers:{host}});
  const headers={host,origin,'x-csrf-token':csrf.json().csrfToken,cookie:String(csrf.headers['set-cookie']).split(';')[0]};
  const login=await app.inject({method:'POST',url:'/api/auth/login',headers,payload:{password}});
  assert.equal(login.statusCode,200,login.body);
  headers.cookie+='; '+String(login.headers['set-cookie']).split(';')[0];
  return {
    headers,
    read:async()=>{const reply=await app.inject({url:path,headers});assert.equal(reply.statusCode,200,reply.body);return reply.json();},
    post:(url:string,payload:object)=>app.inject({method:'POST',url,headers,payload}),
    create:(payload:object)=>app.inject({method:'POST',url:'/api/sessions',headers,payload}),
  };
}

async function events(t:TestContext,address:string,headers:Record<string,string>,revision:number){
  const response=await new Promise<IncomingMessage>((resolve,reject)=>get(address+'/api/state/events',{headers,signal:AbortSignal.timeout(8_000)},resolve).on('error',reject));
  t.after(()=>response.destroy());
  const snapshot=Promise.withResolvers<unknown>();
  let buffered='';
  response.setEncoding('utf8');
  response.on('data',chunk=>{
    buffered+=chunk;
    const messages=buffered.split('\n\n');buffered=messages.pop()!;
    for(const message of messages){
      const match=/^event: last-task-settings\ndata: (.*)$/.exec(message);
      if(match){const data=JSON.parse(match[1]);if(data.revision===revision)snapshot.resolve(data);}
    }
  });
  response.once('error',snapshot.reject);
  return snapshot;
}

test('authenticated clients share confirmed task settings through GET and events, including after restart',{timeout:10_000},async t=>{
  const f=await fixture(t);
  assert.equal((await f.app.inject({url:path,headers:{host}})).statusCode,401);
  const a=await signin(f.app),b=await signin(f.app);
  assert.notEqual(a.headers.cookie,b.headers.cookie);
  assert.deepEqual(await a.read(),empty);
  const address=await f.app.listen({host:'127.0.0.1',port:0});
  const [onA,onB]=await Promise.all([events(t,address,a.headers,1),events(t,address,b.headers,1)]);
  const created=await a.create(taskA);
  assert.equal(created.statusCode,200,created.body);
  assert.deepEqual(created.json().lastTaskSettings,first);
  assert.deepEqual(await onA.promise,first);
  assert.deepEqual(await onB.promise,first);
  assert.deepEqual(await b.read(),first);
  const restarted=await f.restart();
  assert.deepEqual(await (await signin(restarted.app)).read(),first);
  const upgraded=new MetadataStore(f.metadataPath);
  try{assert.equal(upgraded.get('legacy')?.web_title,'Saved title');assert.equal(upgraded.get('legacy')?.favorite,true);}
  finally{upgraded.close();}
});

test('a delayed and replayed create receipt keeps its original revision and cannot replace a later task',async t=>{
  const f=await fixture(t),entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  f.app.addHook('onSend',async(request,_reply,payload)=>{
    if((request.body as any)?.clientRequestId===taskA.clientRequestId){entered.resolve();await release.promise;}
    return payload;
  });
  const a=await signin(f.app),b=await signin(f.app);
  const delayed=a.create(taskA);
  try{
    await entered.promise;
    assert.deepEqual(await b.read(),first,'confirmation must precede response delivery');
    const later=await b.create(taskB);
    assert.equal(later.statusCode,200,later.body);
    assert.deepEqual(later.json().lastTaskSettings,second);
  }finally{release.resolve();}
  const original=(await delayed).json();
  assert.deepEqual(original.lastTaskSettings,first);
  const retry=(await b.create(taskA)).json();
  assert.equal(retry.threadId,original.threadId);
  assert.deepEqual(retry.lastTaskSettings,first);
  assert.deepEqual(await a.read(),second);
  assert.equal((await (f.runtime as any).call('fixture/stats',{})).turnStarts,2);
});

test('new project and clone record initial turns while empty creation, rejected or unknown starts, replies, and forks do not',async t=>{
  const f=await fixture(t);
  const createProject=f.projects.create.bind(f.projects);
  // Keep the clone HTTP handler real while avoiding network Git in this fixture.
  t.mock.method(f.projects,'create',({name,folderName})=>createProject({name,folderName}));
  const a=await signin(f.app);
  const project=await a.post('/api/projects',{name:'New',folderName:'new',clientRequestId:taskA.clientRequestId,initialPrompt:taskA.prompt,model:taskA.model,effort:taskA.effort});
  assert.equal(project.statusCode,200,project.body);
  assert.deepEqual(project.json().session.lastTaskSettings,first);
  const clone=await a.post('/api/projects/clone',{name:'Clone',folderName:'cloned',repoUrl:'https://example.org/repo.git',clientRequestId:taskB.clientRequestId,initialPrompt:taskB.prompt,model:taskB.model,effort:taskB.effort});
  assert.equal(clone.statusCode,200,clone.body);
  assert.deepEqual(clone.json().session.lastTaskSettings,second);
  const id=clone.json().session.threadId,turn=clone.json().session.turnId;
  const blank=await a.create({...taskA,clientRequestId:'task-blank',prompt:'  '});
  assert.equal(blank.statusCode,200,blank.body);
  assert.equal(blank.json().turnId,undefined);
  const reply=await a.post('/api/sessions/'+id+'/messages',{clientRequestId:'task-reply',text:'early-complete',model:taskA.model,effort:taskA.effort});
  assert.equal(reply.statusCode,200,reply.body);
  const fork=await a.post('/api/sessions/'+id+'/fork',{clientRequestId:'task-fork',lastTurnId:turn});
  assert.equal(fork.statusCode,200,fork.body);
  const rejected=await a.create({...taskA,clientRequestId:'task-invalid',prompt:'fixture:reject-first'});
  assert.ok(rejected.statusCode>=400,rejected.body);
  assert.ok(rejected.json().partial?.threadId,rejected.body);
  assert.deepEqual(await a.read(),second);
  const unknown=await a.create({...taskA,clientRequestId:'task-unknown',prompt:'exit-unknown'});
  assert.equal(unknown.statusCode,504,unknown.body);
  assert.deepEqual(await a.read(),second);
});

test('untouched submissions inherit the current shared pair once and explicit choices still win',async t=>{
  const f=await fixture(t),a=await signin(f.app),b=await signin(f.app);
  assert.deepEqual((await a.create(taskA)).json().lastTaskSettings,first);
  assert.deepEqual((await b.create(taskB)).json().lastTaskSettings,second);
  const follow={clientRequestId:'task-follow',prompt:'early-complete',useLastTaskSettings:true};
  const inherited=await a.create(follow);
  assert.equal(inherited.statusCode,200,inherited.body);
  const inheritedSettings={revision:3,lastUsed:second.lastUsed};
  assert.deepEqual(inherited.json().lastTaskSettings,inheritedSettings);
  const explicit=await b.create({...taskA,clientRequestId:'task-explicit',useLastTaskSettings:true});
  assert.deepEqual(explicit.json().lastTaskSettings,{revision:4,lastUsed:first.lastUsed});
  const retried=await a.create(follow);
  assert.equal(retried.json().threadId,inherited.json().threadId);
  assert.deepEqual(retried.json().lastTaskSettings,inheritedSettings);
  assert.deepEqual(await b.read(),{revision:4,lastUsed:first.lastUsed});
});

test('following the last task preserves both values when the fresh directory omits them',async t=>{
  const f=await fixture(t),a=await signin(f.app);
  assert.deepEqual((await a.create(taskB)).json().lastTaskSettings,{...second,revision:1});
  const native=await (f.runtime as any).getServer(),original=native.request.bind(native);
  t.mock.method(native,'request',async(method:string,params:any,timeout?:number)=>{
    const result=await original(method,params,timeout);
    if(method==='model/list')result.data=result.data.filter((entry:any)=>entry.model!=='actual-text');
    return result;
  });
  const catalog=await f.runtime.models(true);
  assert.ok(!catalog.data.some(model=>model.model==='actual-text'));
  const result=await a.create({clientRequestId:'task-follow-hidden',prompt:'early-complete',useLastTaskSettings:true});
  assert.equal(result.statusCode,200,result.body);
  assert.deepEqual(result.json().lastTaskSettings,second);
  const stats=await (f.runtime as any).call('fixture/stats',{});
  assert.equal(stats.lastThread.model,'actual-text');
  assert.equal(stats.lastTurn.model,'actual-text');
  assert.equal(stats.lastTurn.effort,'low');
  assert.equal(stats.turnStarts,2);
  assert.equal(stats.modelLists,1);
});

test('a directory read failure allows following the remembered pair or inheriting native configuration',async t=>{
  const f=await fixture(t),a=await signin(f.app);
  assert.deepEqual((await a.create(taskA)).json().lastTaskSettings,first);
  const native=await (f.runtime as any).getServer(),original=native.request.bind(native);
  let reads=0;
  t.mock.method(native,'request',async(method:string,params:any,timeout?:number)=>{
    if(method==='model/list'){reads++;throw Error('catalog temporarily unavailable');}
    return original(method,params,timeout);
  });
  await assert.rejects(f.runtime.models(true),{code:'RUNTIME_UNAVAILABLE'});
  const result=await a.create({clientRequestId:'task-catalog-error',prompt:'early-complete',useLastTaskSettings:true});
  assert.equal(result.statusCode,200,result.body);
  assert.deepEqual(result.json().lastTaskSettings,{...first,revision:2});
  const stats=()=> (f.runtime as any).call('fixture/stats',{});
  assert.equal((await stats()).lastTurn.effort,'high');
  const inherit=await a.create({clientRequestId:'task-inherit-config',prompt:'early-complete',useLastTaskSettings:false});
  assert.equal(inherit.statusCode,200,inherit.body);
  const after=await stats();
  assert.equal(after.lastThread.model,undefined);
  assert.equal(after.lastTurn.model,undefined);
  assert.equal(after.lastTurn.effort,undefined);
  assert.equal(after.turnStarts,3);
  assert.equal(reads,1);
});

test('a native input rejection keeps the attachment and new task settings available for an explicit retry',async t=>{
  const f=await fixture(t),a=await signin(f.app);
  const remembered={...second,revision:1};
  assert.deepEqual((await a.create(taskB)).json().lastTaskSettings,remembered);
  const image=await readFile(new URL('../public/assets/icon-mobile-v1-192.png',import.meta.url));
  const upload=await f.app.inject({method:'POST',url:'/api/uploads',headers:{...a.headers,'content-type':'multipart/form-data; boundary=fixture'},payload:Buffer.concat([
    Buffer.from('--fixture\r\nContent-Disposition: form-data; name="file"; filename="draft.png"\r\nContent-Type: image/png\r\n\r\n'),image,Buffer.from('\r\n--fixture--\r\n'),
  ])});
  assert.equal(upload.statusCode,200,upload.body);
  const attachmentIds=[upload.json().uploadId];
  const input={clientRequestId:'task-image-invalid',prompt:'fixture:reject-input',attachmentIds,model:'unlisted-model',effort:'xhigh'};
  const result=await a.create(input);
  assert.equal(result.statusCode,400,result.body);
  const error=result.json(),threadId=error.partial?.threadId;
  assert.equal(error.code,'RUNTIME_TURN_REJECTED');
  assert.equal(error.nativeReason,'inputTooLarge');
  assert.ok(threadId,result.body);
  assert.equal(submissionUnknown({status:result.statusCode,data:error}),false);
  assert.deepEqual(await a.read(),remembered);
  const stats=()=> (f.runtime as any).call('fixture/stats',{});
  const rejected=await stats();
  assert.equal(rejected.turnStarts,2);
  assert.equal(rejected.lastTurn.model,'unlisted-model');
  assert.equal(rejected.lastTurn.effort,'xhigh');
  assert.equal(rejected.lastTurn.input[0].text,input.prompt);
  assert.equal(rejected.lastTurn.input.at(-1).type,'localImage');
  const manual=await a.post('/api/sessions/'+threadId+'/messages',{clientRequestId:'task-image-retry',text:'early-complete',model:'fixture',effort:'high',attachmentIds});
  assert.equal(manual.statusCode,200,manual.body);
  assert.deepEqual(await a.read(),remembered);
  const retried=await stats();
  assert.equal(retried.turnStarts,3);
  assert.equal(retried.lastTurn.threadId,threadId);
  assert.equal(retried.lastTurn.effort,'high');
  assert.deepEqual(retried.lastTurn.input.at(-1),rejected.lastTurn.input.at(-1));
});

test('implicit task settings keep unresolved effort empty and metadata failure preserves native success',async t=>{
  const f=await fixture(t);
  const a=await signin(f.app);
  const implicit=await a.create({clientRequestId:'task-implicit',prompt:'early-complete'});
  assert.equal(implicit.statusCode,200,implicit.body);
  assert.deepEqual(implicit.json().lastTaskSettings,{revision:1,lastUsed:{model:'fixture',effort:null}});
  const db=new DatabaseSync(f.metadataPath);
  try{db.exec("CREATE TRIGGER test_fail_task_settings BEFORE UPDATE ON last_task_settings BEGIN SELECT RAISE(ABORT,'disk failure'); END");}
  finally{db.close();}
  const next=await a.create(taskA);
  assert.equal(next.statusCode,200,next.body);
  assert.ok(next.json().turnId,next.body);
  assert.equal(next.json().lastTaskSettings,undefined);
  assert.equal((await a.create(taskA)).json().threadId,next.json().threadId);
  assert.equal((await a.read()).revision,1);
  assert.equal((await (f.runtime as any).call('fixture/stats',{})).turnStarts,2);
});

test('an unreadable shared pair blocks creation until storage can return the remembered settings',async t=>{
  const f=await fixture(t),a=await signin(f.app);
  const remembered={...second,revision:1};
  assert.deepEqual((await a.create(taskB)).json().lastTaskSettings,remembered);
  const native=await (f.runtime as any).getServer(),original=native.request.bind(native);
  let starts=0;
  t.mock.method(native,'request',async(method:string,params:any,timeout?:number)=>{
    if(method==='thread/start'&&!params.ephemeral)starts++;
    return original(method,params,timeout);
  });
  const broken=t.mock.method(MetadataStore.prototype,'lastTaskSettings',()=>{throw Error('fixture database read failed');});
  const input={prompt:'early-complete',useLastTaskSettings:true};
  const blocked=await a.create({...input,clientRequestId:'task-storage-offline'});
  assert.equal(blocked.statusCode,503,blocked.body);
  assert.equal(blocked.json().code,'SHARED_STATE_UNAVAILABLE');
  assert.equal(blocked.json().partial,undefined);
  assert.equal(submissionUnknown({status:blocked.statusCode,data:blocked.json()}),false);
  assert.equal(starts,0);
  broken.mock.restore();
  assert.deepEqual(await a.read(),remembered);
  const recovered=await a.create({...input,clientRequestId:'task-storage-recovered'});
  assert.equal(recovered.statusCode,200,recovered.body);
  assert.deepEqual(recovered.json().lastTaskSettings,second);
  assert.equal(starts,1);
});

test('native default writeback rechecks the task revision at dispatch and retains native version checks',async t=>{
  const f=await fixture(t,'settings-conflict'),a=await signin(f.app),b=await signin(f.app);
  const configRead=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const native=await (f.runtime as any).getServer(),original=native.request.bind(native);
  let blockRead=false,writes=0;
  t.mock.method(native,'request',async(method:string,params:any,timeout?:number)=>{
    if(method==='config/read'&&blockRead){blockRead=false;configRead.resolve();await release.promise;}
    if(method==='config/batchWrite'){writes++;assert.equal(params.expectedVersion,'user-v1');}
    return original(method,params,timeout);
  });
  assert.deepEqual((await a.create(taskA)).json().lastTaskSettings,first);
  blockRead=true;
  const payload={model:'fixture',effort:'high',expectedVersion:'user-v1'};
  const attempt=a.post('/api/model-defaults',{...payload,lastTaskRevision:1});
  try{
    await Promise.race([configRead.promise,attempt]);
    assert.deepEqual((await b.create(taskB)).json().lastTaskSettings,second);
  }finally{release.resolve();}
  const stale=await attempt;
  assert.equal(stale.statusCode,409,stale.body);
  assert.equal(stale.json().code,'SETTINGS_LAST_TASK_SUPERSEDED');
  assert.equal(writes,0);
  const explicit=await a.post('/api/model-defaults',payload);
  assert.equal(explicit.statusCode,409,explicit.body);
  assert.equal(explicit.json().code,'SETTINGS_CONFLICT');
  const current=await b.post('/api/model-defaults',{...payload,model:'actual-text',effort:'low',lastTaskRevision:2});
  assert.equal(current.statusCode,409,current.body);
  assert.equal(current.json().code,'SETTINGS_CONFLICT');
  assert.equal(writes,2);
});
