import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdir,mkdtemp,readFile,realpath,rename,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {request as httpRequest} from 'node:http';
import {basename,dirname,join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import test,{type TestContext} from 'node:test';
import {openAntigravityEditor} from '../src/adapters/antigravity/interactive.ts';
import {acpConversationDriver} from '../src/adapters/antigravity/conversation-driver.ts';
import {Runtime} from '../src/adapters/codex/runtime.ts';
import type {ConversationAgent,ConversationDriver,ConversationTurn,TurnSettings} from '../src/orchestration/conversation-turns.ts';
import {Projects} from '../src/projects.ts';
import {buildServer} from '../src/server/app.ts';
import {initializeAuth} from '../src/server/auth.ts';
import type {AgentCatalog,ConversationNavigation} from '../src/shared/agents.ts';
import {Diagnostics} from '../src/server/diagnostics.ts';
import type {TurnRecoveryReceipt} from '../src/shared/conversation-turns.ts';
import {sha256} from '../src/shared/knowledge.ts';
import type {ConversationActionReceipt} from '../src/harness.ts';
import {agyPromptBytes,type AgyAttachment} from '../src/shared/agy-attachments.ts';

const peer=fileURLToPath(new URL('./fixtures/conversation-turn-peer.mjs',import.meta.url));
const a='Record CODE-79F2 and keep the independent branch.';
const b='Recall the original code, verify the artifact version, and checksum every later build.';
const c='What is the next step and where did that requirement come from?';
type Snapshot={conversationId:string;version:number;projectId:string;canSend:boolean;turns:ConversationTurn[];
  actions?:ConversationActionReceipt[];
  activeBindingId?:string;recoveryReceipt?:TurnRecoveryReceipt;
  bindings:{id:string;agentId:ConversationAgent;nativeSessionId:string;identity:string;retired?:true}[]};
type PeerEvent={agent:ConversationAgent;method:string;sessionId:string;cwd?:string;prompt?:string;clientRequestId?:string;option?:string;blocks?:AgyAttachment[]};
async function setup(t:TestContext,scenario='normal',extraDrivers:Record<string,ConversationDriver>={},notices?:Array<Record<string,unknown>>,writerProofAllowed=()=>true,
  measure?:{discoverModels?:()=>Promise<AgentCatalog>}){
  const root=await realpath(await mkdtemp(join(tmpdir(),'synthetic-conversation-')));
  let home=join(root,'native');
  const workRoot=join(root,'work'),work=join(workRoot,'project'),journal=join(root,'wire.jsonl'),dataDir=join(root,'web');
  await Promise.all([mkdir(home),mkdir(work,{recursive:true}),writeFile(journal,'')]);
  await writeFile(join(work,'synthetic-build.json'),JSON.stringify({version:'v0.29.7',checksum:'sha256:3f29'}));
  const wire=async()=>String(await readFile(journal)).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line) as PeerEvent);
  const open:typeof openAntigravityEditor=async(cwd,native,options)=>{
    const session=await openAntigravityEditor(cwd,native,{
      ...options,launch:()=>spawn(process.execPath,[peer,'antigravity',journal,scenario],{cwd,stdio:'pipe',windowsHide:true,detached:process.platform!=='win32'}),
    });
    if(scenario==='editor-root-effort-probe-unconfirmed-close'){
      const disconnect=session.disconnect;
      session.disconnect=async()=>{await disconnect();throw new Error('Synthetic process cleanup could not be confirmed.');};
    }
    return session;
  };
  const origin=(notices?'https:':'http:')+'//localhost:3000',host={host:'localhost:3000'},password='isolated-synthetic-conversation-password';
  await initializeAuth(dataDir,password);
  const projects=new Projects(workRoot);
  const projectId=(await projects.list())[0]!.id;
  const diagnostics=measure&&new Diagnostics(dataDir);
  let runtime:Runtime,app:Awaited<ReturnType<typeof buildServer>>,headers:Record<string,string>;
  async function openWeb(){
    runtime=new Runtime({executable:process.execPath,args:[peer,'codex',journal,scenario],cwd:home,idleMs:60_000,
      writerLease:async(_home,threadId)=>({
        released:async()=>writerProofAllowed()&&(await wire()).some(e=>e.agent==='codex'&&e.method==='thread/unsubscribe'&&e.sessionId===threadId),
        close:async()=>{},
      }),
    });
    app=await buildServer({runtime,projects,dataDir,origin,conversationDrivers:extraDrivers,diagnostics,
      pushTransport:notices?{resolve:async()=>['142.250.1.1'],send:async(_subscription:unknown,payload:string)=>{notices.push(JSON.parse(payload));return {statusCode:201};}}:undefined,
      editorAgents:scenario==='builtin-native-usage'?undefined:[
      {id:'codex',label:'Codex',view:'native',...(scenario==='custom-native-usage'&&{nativeSettings:true}),
        available:async()=>true,models:async()=>({models:[]})},
      {id:'antigravity',label:'Antigravity',view:'standard',available:async()=>true,async models(cwd){
        if(!scenario.startsWith('editor-root-effort-probe'))return {models:[]};
        const probe=await open(cwd);
        try{return probe.catalog;}finally{await probe.disconnect();}
      },...(measure?.discoverModels?{discoverModels:measure.discoverModels}:scenario==='editor-root-effort-probe-catalog-discovery'?{discoverModels:async(_cwd:string,_owner:string,refresh?:number)=>({
        models:[{id:'synthetic-gemini',label:refresh===undefined?'Synthetic Gemini':'Refreshed '+refresh,efforts:['low','high']},{id:'stale-variant',label:'Stale variant',efforts:['high']}],
        discovery:{source:'cli' as const,candidates:[{id:'cli-only',label:'CLI only model',availability:'cli-only' as const}]},
      })}:{}),open,
        openOwned:(cwd,id,beforeBind)=>open(cwd,id,{beforeBind}),
        conversation:legacy=>acpConversationDriver({agentId:'antigravity',...legacy,open})},
    ]});
    runtime.setViewerCount(1);
    const auth=await app.inject({url:'/api/auth/session',headers:host});
    headers={...host,origin,'x-csrf-token':auth.json().csrfToken,cookie:auth.cookies.map(c=>c.name+'='+c.value).join('; ')};
    const login=await app.inject({url:'/api/auth/login',method:'POST',headers,payload:{password}});
    assert.equal(login.statusCode,200,login.body);
    headers.cookie+='; '+login.cookies.map(c=>c.name+'='+c.value).join('; ');
    if(notices){
      const subscribed=await app.inject({url:'/api/push/subscriptions',method:'POST',headers,payload:{endpoint:'https://fcm.googleapis.com/synthetic-rounds',
        keys:{p256dh:Buffer.from([4,...Buffer.alloc(64)]).toString('base64url'),auth:Buffer.alloc(16,1).toString('base64url')}}});
      assert.equal(subscribed.statusCode,200,subscribed.body);
    }
  }
  const restart=async(otherHome=false,prepareDatabase?:()=>void)=>{
    await app.close();
    prepareDatabase?.();
    if(otherHome){home=join(root,'other-native');await mkdir(home,{recursive:true});}
    await openWeb();
  };
  t.after(async()=>{
    try{await app?.close();}finally{
      try{await runtime?.close();await diagnostics?.close();}finally{
        await rm(root,{recursive:true,force:true});
      }
    }
  });
  await openWeb();
  const getRoute=(url:string,fields?:Record<string,string>)=>app.inject({url,headers:{...headers,...fields}});
  const postRoute=(url:string,payload:object,fields?:Record<string,string>)=>app.inject({url,method:'POST',payload,headers:{...headers,...fields}});
  const upload=async(name:string,mime:string,data:Buffer)=>{
    const form=new FormData();form.append('file',new Blob([new Uint8Array(data)],{type:mime}),name);
    const request=new Request(origin+'/api/uploads',{method:'POST',body:form});
    const response=await app.inject({method:'POST',url:'/api/uploads',headers:{...headers,'content-type':request.headers.get('content-type')!},payload:Buffer.from(await request.arrayBuffer())});
    assert.equal(response.statusCode,200,response.body);
    return response.json().uploadId as string;
  };
  const postHttp=async(url:string,payload:object)=>{
    const address=app.server.listening?('http://127.0.0.1:'+(app.server.address() as {port:number}).port)
      :await app.listen({host:'127.0.0.1',port:0});
    const body=JSON.stringify(payload);
    return await new Promise<{statusCode:number;body:string}>((resolve,reject)=>{
      const request=httpRequest(address+url,{method:'POST',headers:{...headers,'content-type':'application/json','content-length':Buffer.byteLength(body)},
        signal:AbortSignal.timeout(8000)},response=>{
        response.setEncoding('utf8');
        let data='';
        response.on('data',chunk=>{data+=chunk;});
        response.once('end',()=>resolve({statusCode:response.statusCode??0,body:data}));
        response.once('error',reject);
      });
      request.once('error',reject);
      request.end(body);
    });
  };
  const openGet=async(url:string)=>{
    const address=await app.listen({host:'127.0.0.1',port:0});
    const request=httpRequest(address+url,{headers},response=>response.resume());
    request.on('error',()=>{});request.end();return request;
  };
  const startingAgent=scenario.startsWith('editor-root')?'antigravity':'codex';
  if(scenario!=='editor-root-permission'){
    const catalog=await getRoute('/api/project-catalog');
    assert.equal(catalog.json().state,'ready',catalog.body);
  }
  const create=await postRoute('/api/sessions',{projectId,clientRequestId:randomUUID(),
    ...(startingAgent==='codex'?{permissionMode:'ask'}:{agentId:startingAgent}),
  });
  assert.equal(create.statusCode,200,create.body);
  const original=create.json();
  const nativeSessionId=original.threadId as string;
  const path='/api/conversations/'+original.conversationId;
  const canonical=await getRoute(path);
  assert.equal(canonical.statusCode,200,canonical.body);
  const identity=canonical.json<ConversationNavigation>();
  const get=(suffix:string)=>getRoute(path+suffix);
  const post=(suffix:string,payload:object)=>postRoute(path+suffix,payload);
  const read=async()=>{
    const response=await get('/timeline');
    assert.equal(response.statusCode,200,response.body);
    return response.json<Snapshot>();
  };
  const command=(snapshot:Snapshot,agentId:ConversationAgent,text:string,permissionMode=agentId==='codex'?'ask':'prompt')=>({
    expectedVersion:snapshot.version,clientRequestId:randomUUID(),agentId,text,permissionMode,
    model:agentId==='codex'?'synthetic-codex':'synthetic-gemini',effort:agentId==='codex'?'low':'high',
  });
  const wait=async(condition:(snapshot:Snapshot)=>boolean)=>{
    for(let i=0;i<220;i++){
      const snapshot=await read();
      if(condition(snapshot))return snapshot;
      await delay(25);
    }
    assert.fail((await read()).turns.map(t=>JSON.stringify(t)).join('\n'));
  };
  const accept=async(input:ReturnType<typeof command>)=>{
    const response=await post('/messages',input);
    assert.equal(response.statusCode,200,response.body);
    return response.json<Snapshot>();
  };
  const terminal=(n:number,status:ConversationTurn['status']='completed')=>wait(value=>value.turns.length===n&&value.turns[n-1]?.status===status);
  const externalTurn=async()=>{await (await (runtime as any).getServer()).request('fixture/external-turn',{threadId:nativeSessionId});};
  const fixture=async(method:string,params:object)=>(await (runtime as any).getServer()).request('fixture/'+method,params);
  const changeAccount=(userId:string|null,workspaceId?:string)=>fixture('account',{userId,workspaceId});
  const seedDirectory=(count=0,offline=false)=>fixture('directory',{count,offline,cwd:work});
  const setSourceTime=(recencyAt:number,updatedAt:number)=>fixture('source-time',{threadId:nativeSessionId,recencyAt,updatedAt});
  const withDb=<T>(file:string,read:(db:DatabaseSync)=>T):T=>{
    const db=new DatabaseSync(join(dataDir,file));
    try{return read(db);}finally{db.close();}
  };
  const activity=()=>withDb('metadata.sqlite',db=>db.prepare('SELECT * FROM conversation_activity WHERE conversationId=?').get(identity.conversationId));
  const diagnosticEvents=async()=>{
    await diagnostics?.flush();
    return (await readFile(join(dataDir,'diagnostics.jsonl'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  };
  return {path,identity,nativeSessionId,projectId,read,accept,command,terminal,wait,get,post,wire,getRoute,postRoute,upload,externalTurn,changeAccount,fixture,
    restart,seedDirectory,setSourceTime,activity,withDb,work,projects,diagnosticEvents,runtime:()=>runtime,nativeRunning:()=>runtime.isRunning(),
    releaseModelProbe:()=>writeFile(join(root,'release-probe'),''),
    createWithoutWebReceipt:(input:Parameters<Runtime['create']>[0])=>runtime.create(input),
    nativeScope:()=>runtime.currentConversationScope(),postHttp,openGet,
    unauthenticated:(url:string,fields?:Record<string,string>,payload?:object)=>app.inject({url,headers:{...host,...fields},
      ...(payload&&{method:'POST' as const,payload})})};
}

test('diagnostics separate timeline lock waits, native work, and conditional projections',async t=>{
  const f=await setup(t,'normal',{},undefined,undefined,{});
  await f.accept(f.command(await f.read(),'codex',a+' private-timeline-diagnostic-marker'));
  await f.terminal(1);
  const url=f.path+'/timeline?window=latest',initial=await f.getRoute(url);
  const tag=String(initial.headers.etag);
  assert.match(tag,/^W\//);
  const runtime=f.runtime(),read=runtime.conversationAccount.bind(runtime);
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  let held=false;
  t.mock.method(runtime,'conversationAccount',async(...args:Parameters<Runtime['conversationAccount']>)=>{
    if(!held){held=true;entered.resolve();await release.promise;}
    return read(...args);
  });
  const first=f.getRoute(url).then(value=>value);
  try{
    await Promise.race([entered.promise,delay(3000).then(()=>assert.fail('native target check did not start'))]);
    const conditional=f.getRoute(url,{'if-none-match':tag}).then(value=>value);
    await delay(1150);release.resolve();
    assert.equal((await first).statusCode,200);
    assert.equal((await conditional).statusCode,304);
    const events=await f.diagnosticEvents(),reads=events.filter(event=>event.event==='conversation_read_end');
    const projected=reads.find(event=>event.statusCode===200),unchanged=reads.find(event=>event.statusCode===304);
    assert.ok(projected,JSON.stringify(reads));
    assert.ok(unchanged,JSON.stringify(reads));
    const phase=(event:any,name:string)=>event.phases.find((item:any)=>item.phase===name&&item.attempt===1&&item.branch==='timeline');
    assert.ok(phase(projected,'target').elapsedMs>=1000);
    assert.ok(phase(projected,'reconcile'));
    assert.ok(phase(projected,'projection'));
    assert.ok(phase(unchanged,'lock').elapsedMs>=1000);
    assert.ok(phase(unchanged,'etag'));
    assert.equal(phase(unchanged,'projection'),undefined);
    assert.ok([projected,unchanged].every(event=>events.some(http=>http.event==='http_end'&&http.requestId===event.requestId&&http.statusCode===event.statusCode)));
    assert.doesNotMatch(JSON.stringify(reads),new RegExp('private-timeline-diagnostic-marker|'+f.identity.conversationId+'|'+f.nativeSessionId));
    t.diagnostic(JSON.stringify([projected,unchanged].map(({statusCode,elapsedMs,phases})=>({statusCode,elapsedMs,phases}))));
  }finally{release.resolve();}
});

test('diagnostics time the unlocked catalog read separately from its two workspace checks',async t=>{
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const f=await setup(t,'normal',{},undefined,undefined,{async discoverModels(){
    entered.resolve();await release.promise;return {models:[{id:'fixture-catalog',label:'Catalog'}]};
  }});
  const pending=f.get('/capabilities?agentId=antigravity&mode=discovery').then(value=>value);
  try{
    await Promise.race([entered.promise,delay(3000).then(()=>assert.fail('catalog read did not start'))]);
    assert.equal((await f.get('/capabilities?agentId=codex&mode=controls')).statusCode,200);
    await delay(1050);release.resolve();
    const response=await pending;
    assert.equal(response.statusCode,200,response.body);
    const events=(await f.diagnosticEvents()).filter(event=>event.event==='conversation_read_end');
    const recorded=events.find(event=>event.phases.some((item:any)=>item.branch==='catalog'));
    assert.ok(recorded,JSON.stringify(events));
    assert.deepEqual(recorded.phases.filter((item:any)=>item.phase!=='attempt').map((item:any)=>item.phase),
      ['lock','target','catalog-read','recheck-lock','recheck-target']);
    assert.ok(recorded.phases.find((item:any)=>item.phase==='catalog-read').elapsedMs>=1000);
    assert.ok(recorded.phases.every((item:any)=>item.attempt===1));
    t.diagnostic(JSON.stringify({statusCode:recorded.statusCode,elapsedMs:recorded.elapsedMs,phases:recorded.phases}));
  }finally{release.resolve();}
});

test('catalog diagnostics preserve failure when the native binding changes during the unlocked read',async t=>{
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const f=await setup(t,'normal',{},undefined,undefined,{async discoverModels(){
    entered.resolve();await release.promise;return {models:[{id:'old-account-model',label:'Old account model'}]};
  }});
  const pending=f.get('/capabilities?agentId=antigravity&mode=discovery').then(value=>value);
  try{
    await Promise.race([entered.promise,delay(3000,undefined,{ref:false}).then(()=>assert.fail('catalog read did not start'))]);
    await f.changeAccount('changed-during-discovery');
    await delay(1050);release.resolve();
    const response=await pending;
    assert.equal(response.statusCode,409,response.body);
    assert.doesNotMatch(response.body,/old-account-model/);
    const work=(await f.diagnosticEvents()).findLast(event=>event.event==='conversation_read_end');
    assert.equal(work?.statusCode,409);
    assert.ok(work.phases.some((phase:any)=>phase.phase==='catalog-read'&&phase.outcome==='ok'));
    assert.ok(work.phases.some((phase:any)=>phase.phase==='recheck-target'&&phase.outcome==='failed'));
  }finally{release.resolve();}
});

test('timeline diagnostics record the failed attempt and wait before retrying after native exit',async t=>{
  const f=await setup(t,'normal',{},undefined,undefined,{});
  await f.accept(f.command(await f.read(),'codex',a));
  await f.terminal(1);
  const runtime=f.runtime() as any,peer=await runtime.getServer();
  const finish=runtime.finishServerExit.bind(runtime),account=runtime.conversationAccount.bind(runtime);
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  t.mock.method(runtime,'finishServerExit',async(shutdown:{server:unknown},retry?:boolean)=>{
    if(shutdown.server===peer){entered.resolve();await release.promise;}
    return finish(shutdown,retry);
  });
  let failed=false;
  t.mock.method(runtime,'conversationAccount',async()=>{
    if(!failed){
      failed=true;
      const failure=once(peer,'failure');
      peer.child.kill();
      await failure;
      throw Object.assign(Error('private native failure marker'),{statusCode:503,code:'RUNTIME_UNAVAILABLE'});
    }
    return account();
  });
  const pending=f.get('/timeline').then(value=>value);
  try{
    await Promise.race([entered.promise,delay(3000).then(()=>assert.fail('native cleanup did not start'))]);
    await delay(1150);release.resolve();
    const response=await pending;
    const recorded=(await f.diagnosticEvents()).findLast(v=>v.event==='conversation_read_end'&&v.read==='timeline');
    assert.equal(response.statusCode,200,JSON.stringify({error:response.statusCode!==200?response.json().code:undefined,recorded}));
    assert.ok(recorded);
    assert.deepEqual(recorded.phases.filter((phase:any)=>phase.phase==='attempt').map(({attempt,outcome}:any)=>[attempt,outcome]),[[1,'failed'],[2,'ok']]);
    assert.ok(recorded.phases.some((phase:any)=>phase.phase==='native-exit'&&phase.attempt===1&&phase.elapsedMs>=1000));
    assert.doesNotMatch(JSON.stringify(recorded),/private native failure marker/);
  }finally{release.resolve();}
});

test('driver diagnostics distinguish authentication lost during a slow capability read',async t=>{
  const f=await setup(t,'normal',{},undefined,undefined,{});
  const runtime=f.runtime(),read=runtime.permissionModes.bind(runtime);
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  t.mock.method(runtime,'permissionModes',async(...args:Parameters<Runtime['permissionModes']>)=>{
    entered.resolve();await release.promise;return read(...args);
  });
  const pending=f.get('/capabilities?agentId=codex&mode=discovery').then(value=>value);
  try{
    await Promise.race([entered.promise,delay(3000).then(()=>assert.fail('driver-read did not start'))]);
    assert.equal((await f.postRoute('/api/auth/logout',{})).statusCode,200);
    await delay(1050);release.resolve();
    const response=await pending;
    assert.equal(response.statusCode,401,response.body);
    const events=await f.diagnosticEvents();
    const work=events.find(v=>v.event==='conversation_read_end'&&v.read==='capabilities');
    assert.equal(work?.statusCode,401);
    assert.ok(work.phases.some((phase:any)=>phase.branch==='driver'&&phase.phase==='driver-read'&&phase.elapsedMs>=1000));
    assert.ok(events.some(v=>v.event==='http_end'&&v.requestId===work.requestId&&v.statusCode===401));
  }finally{release.resolve();}
});

test('passive capability deferral agrees with HTTP and never counts as a server error',async t=>{
  const f=await setup(t,'normal',{},undefined,undefined,{});
  const url=f.path+'/capabilities?agentId=codex&mode=controls';
  const passive={'x-codex-read-mode':'passive'};
  let slow=false;
  t.mock.method(f.runtime(),'permissionModes',async()=>{
    if(slow)await delay(1050);
    throw Object.assign(Error('Fixture runtime background read deferred'),{statusCode:503,code:'RUNTIME_BACKGROUND_DEFERRED'});
  });
  const first=(await f.diagnosticEvents()).length;
  const fast=await f.getRoute(url,passive);
  assert.equal(fast.statusCode,200,fast.body);
  assert.deepEqual(fast.json(),{deferred:true});
  assert.ok(!(await f.diagnosticEvents()).slice(first).some(v=>v.event==='conversation_read_end'||v.event==='http_end'),
    'a fast passive deferral must not be logged as a slow or failed request');

  slow=true;
  const slowRead=await f.getRoute(url,passive);
  assert.equal(slowRead.statusCode,200,slowRead.body);
  assert.deepEqual(slowRead.json(),{deferred:true});
  const events=(await f.diagnosticEvents()).slice(first);
  const work=events.find(v=>v.event==='conversation_read_end');
  assert.equal(work?.statusCode,200,JSON.stringify(events));
  assert.equal(work.outcome,'deferred');
  assert.ok(work.phases.some((phase:any)=>phase.phase==='driver-read'&&phase.outcome==='deferred'));
  assert.ok(events.some(v=>v.event==='http_end'&&v.requestId===work.requestId&&v.statusCode===200));

  slow=false;
  const foreground=await f.getRoute(url);
  assert.equal(foreground.statusCode,503,foreground.body);
  const failure=(await f.diagnosticEvents()).findLast(v=>v.event==='conversation_read_end');
  assert.equal(failure?.statusCode,503);
  assert.equal(failure.outcome,'failed');
});

test('an aborted client is recorded separately from the eventual catalog work result',async t=>{
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const f=await setup(t,'normal',{},undefined,undefined,{async discoverModels(){
    entered.resolve();await release.promise;return {models:[]};
  }});
  const request=await f.openGet(f.path+'/capabilities?agentId=antigravity&mode=discovery');
  const event=async(predicate:(row:any)=>boolean)=>{
    for(let retry=0;retry<100;retry++){
      const row=(await f.diagnosticEvents()).find(predicate);if(row)return row;
      await delay(25);
    }
    assert.fail('expected diagnostic did not arrive');
  };
  try{
    await Promise.race([entered.promise,delay(3000).then(()=>assert.fail('catalog read did not start'))]);
    request.destroy();
    const http=await event(row=>row.event==='http_end'&&row.route==='/api/conversations/:id/capabilities'&&row.outcome==='aborted');
    assert.ok(!(await f.diagnosticEvents()).some(row=>row.event==='conversation_read_end'&&row.requestId===http.requestId));
    release.resolve();
    const work=await event(row=>row.event==='conversation_read_end'&&row.requestId===http.requestId);
    assert.equal(work.transportAborted,true);
    assert.equal(work.statusCode,200);
    assert.ok(work.phases.some((phase:any)=>phase.phase==='catalog-read'&&phase.outcome==='ok'));
    const recorded=(await f.diagnosticEvents()).filter(row=>row.requestId===http.requestId);
    assert.equal(recorded.filter(row=>row.event==='http_end').length,1);
    assert.equal(recorded.filter(row=>row.event==='conversation_read_end').length,1);
  }finally{request.destroy();release.resolve();}
});

test('conversation controls read permissions without enumerating models or opening an ACP session',async t=>{
  const f=await setup(t,'controls-on-demand');
  const before=(await f.wire()).length;
  const codex=await f.get('/capabilities?agentId=codex&mode=controls');
  assert.equal(codex.statusCode,200,codex.body);
  assert.deepEqual(codex.json().models,[]);
  assert.ok(codex.json().permissions.some((entry:any)=>entry.id==='ask'&&entry.available));
  assert.ok(codex.json().writeCeilings.includes('read-only'));
  assert.deepEqual(codex.json().operations.attachments,{state:'supported',types:['image','text','file']});
  assert.notEqual(codex.json().operations.models.state,'unsupported');
  const antigravity=await f.get('/capabilities?agentId=antigravity&mode=controls');
  assert.equal(antigravity.statusCode,200,antigravity.body);
  assert.deepEqual(antigravity.json().models,[]);
  assert.equal(antigravity.json().defaultPermissionMode,'auto');
  assert.ok(antigravity.json().permissions.some((entry:any)=>entry.id==='auto'&&entry.available));
  assert.deepEqual((await f.wire()).slice(before).filter(event=>event.method==='model/list'||event.agent==='antigravity'),[]);
  assert.equal((await f.unauthenticated(f.path+'/capabilities?agentId=codex&mode=controls')).statusCode,401);
  const explicit=await f.get('/capabilities?agentId=codex&mode=discovery');
  assert.equal(explicit.statusCode,200,explicit.body);
  assert.ok(explicit.json().models.some((entry:any)=>entry.id==='synthetic-codex'));
  assert.equal((await f.wire()).slice(before).filter(event=>event.method==='model/list').length,1);
});

test('built-in Codex advertises account quota on authenticated agent and conversation routes',async t=>{
  const f=await setup(t,'builtin-native-usage');
  const usageCapability={state:'supported',source:'native-account'};
  const agentList=await f.getRoute('/api/agents');
  assert.equal(agentList.statusCode,200,agentList.body);
  const codex=agentList.json().agents.find(agent=>agent.id==='codex');
  assert.equal(codex.available,true);
  assert.deepEqual(codex.operations.usage,usageCapability);
  for(const url of ['/api/agents/codex/models?projectId='+f.projectId,f.path+'/capabilities?agentId=codex&model=synthetic-codex']){
    const response=await f.getRoute(url);
    assert.equal(response.statusCode,200,response.body);
    assert.deepEqual(response.json().operations.usage,usageCapability);
  }
  assert.equal((await f.unauthenticated('/api/account/usage')).statusCode,401);
  const usage=await f.getRoute('/api/account/usage');
  assert.equal(usage.statusCode,200,usage.body);
  assert.equal(usage.json().rateLimits.primary.usedPercent,10);
  const generic=await f.getRoute('/api/agents/codex/usage');
  assert.equal(generic.statusCode,200,generic.body);
  assert.deepEqual(generic.json(),{agentId:'codex',status:'unavailable',reason:'unsupported'});
});

test('custom native-view Codex registration does not signal account quota',async t=>{
  const f=await setup(t,'custom-native-usage');
  const agentList=await f.getRoute('/api/agents');
  assert.equal(agentList.statusCode,200,agentList.body);
  const codex=agentList.json().agents.find(agent=>agent.id==='codex');
  assert.equal(codex.available,true);
  assert.equal(codex.operations.nativeSettings.state,'supported');
  assert.deepEqual(codex.operations.usage,{state:'unsupported',reason:'native-account-not-managed'});
});

test('a custom conversation driver overrides the built-in Codex account quota capability',async t=>{
  const f=await setup(t,'builtin-native-usage',{codex:{
    inspect:async()=>({turns:[]}),open:async()=>({}),release:async()=>true,run:async()=>({status:'completed'}),
  }});
  const agentList=await f.getRoute('/api/agents');
  assert.equal(agentList.statusCode,200,agentList.body);
  const codex=agentList.json().agents.find(agent=>agent.id==='codex');
  assert.equal(codex.available,true);
  assert.equal(codex.conversation,true);
  assert.deepEqual(codex.operations.usage,{state:'unsupported',reason:'native-account-not-managed'});
});

test('alternate Antigravity model discovery shares a disposable probe across catalog routes',async t=>{
  const f=await setup(t,'editor-root-effort-probe');
  const base='/api'+f.identity.legacyUrl;
  const home='/api/agents/antigravity/models?projectId='+f.projectId;
  const current='/capabilities?agentId=antigravity';
  const routes=[()=>f.getRoute(home+'&model=alternate'),()=>f.getRoute(base+'/models?model=alternate'),()=>f.get(current+'&model=alternate')];
  const before=(await f.wire()).length;
  const results=await Promise.all(routes.map(read=>read()));
  for(const result of results){
    assert.equal(result.statusCode,200,result.body);
    assert.equal(result.json().defaultModel,'alternate');
    assert.equal(result.json().defaultEffort,'deep');
    assert.deepEqual(result.json().models.find((model:{id:string})=>model.id==='alternate')?.efforts,['deep','quick']);
  }
  const probe=(await f.wire()).slice(before).filter(event=>event.agent==='antigravity');
  assert.deepEqual(probe.map(event=>event.method),['session/new','session/set_config_option']);
  assert.equal(probe[0].sessionId,probe[1].sessionId);
  assert.notEqual(probe[0].sessionId,f.nativeSessionId);
  assert.deepEqual(probe[0].cwd,f.work);
  const original=await f.get(current);
  assert.equal(original.json().defaultModel,'synthetic-gemini');
  assert.equal(original.json().permissions[0].id,'ask');
  const fixed=await f.get(current+'&model=fixed-default');
  assert.equal(fixed.statusCode,200,fixed.body);
  assert.equal(fixed.json().defaultModel,'fixed-default');
  assert.equal(fixed.json().models.find((model:{id:string})=>model.id==='fixed-default')?.efforts,undefined);
  assert.equal(fixed.json().defaultEffort,undefined);
  assert.equal((await f.get(current+'&model=%00')).statusCode,400);
  assert.equal((await f.get(current+'&model=alternate&model=fixed-default')).statusCode,400);
  assert.equal((await f.get(current+'&model=missing')).statusCode,409);
  const beforePrompt=(await f.wire()).length;
  await f.accept({...f.command(await f.read(),'antigravity','Send with a model-specific effort.'),model:'alternate',effort:'quick'});
  const sent=await f.terminal(1);
  assert.equal(sent.turns[0].configured?.effort,'quick');
  assert.deepEqual((await f.wire()).slice(beforePrompt).filter(event=>event.agent==='antigravity').map(event=>event.option??event.method),
    ['session/new','model','alternate-thinking','session/prompt']);
  const managed=await f.getRoute(base+'/models?model=fixed-default&webConversation='+f.identity.conversationId);
  assert.equal(managed.statusCode,200,managed.body);
  assert.equal(managed.json().defaultModel,'fixed-default');
  const beforeStale=(await f.wire()).length;
  await f.accept({...f.command(await f.read(),'antigravity','Reject a stale effort before sending.'),model:'alternate',effort:'high'});
  await f.terminal(2,'failed');
  assert.ok(!(await f.wire()).slice(beforeStale).some(event=>event.method==='session/prompt'));
});

test('foreground catalog reads do not create ACP sessions and live selections still gate every prompt',async t=>{
  const f=await setup(t,'editor-root-effort-probe-catalog-discovery');
  const home='/api/agents/antigravity/models?projectId='+f.projectId+'&mode=discovery';
  const legacy='/api'+f.identity.legacyUrl+'/models?mode=discovery';
  const capabilities='/capabilities?agentId=antigravity&mode=discovery';
  const before=(await f.wire()).length;
  const replies=await Promise.all([f.getRoute(home),f.getRoute(legacy),f.get(capabilities)]);
  const revision=Date.now(),refresh='&refresh='+revision;
  const refreshed=await Promise.all([f.getRoute(home+refresh),f.getRoute(legacy+refresh),f.get(capabilities+refresh)]);
  for(const reply of refreshed){
    assert.equal(reply.statusCode,200,reply.body);
    assert.equal(reply.json().models[0].label,'Refreshed '+revision);
  }
  for(const invalid of ['','-1','1.5','1e3','9007199254740992','1&refresh=2']){
    assert.equal((await f.getRoute(home+'&refresh='+invalid)).statusCode,400);
  }
  for(const reply of replies){
    assert.equal(reply.statusCode,200,reply.body);
    assert.deepEqual(reply.json().models.map((model:{id:string})=>model.id),['synthetic-gemini','stale-variant']);
  }
  assert.equal((await f.wire()).slice(before).filter(event=>event.agent==='antigravity').length,0);
  const promptCount=async()=>(await f.wire()).filter(event=>event.agent==='antigravity'&&event.method==='session/prompt').length;
  await f.accept(f.command(await f.read(),'antigravity','Use the permitted model.'));
  await f.terminal(1);
  assert.equal(await promptCount(),1);
  const live=(await f.get(capabilities)).json();
  assert.equal(live.discovery.source,'session');
  assert.equal(live.sessionDetails.mode.selected,'plan');
  assert.deepEqual(live.sessionDetails.commands,[{name:'compact',description:'Compact the synthetic transcript.'}]);
  assert.deepEqual(live.discovery.candidates.map((candidate:{id:string})=>candidate.id),['stale-variant','cli-only']);
  const editor='/api'+f.identity.legacyUrl;
  assert.equal((await f.getRoute(editor)).json().title,'Synthetic native title');
  assert.equal((await f.postRoute(editor+'/name',{name:'Web-only title'})).statusCode,200);
  assert.equal((await f.getRoute(editor)).json().title,'Web-only title');
  assert.equal(f.withDb('agent-conversations.sqlite',db=>db.prepare('SELECT title FROM chats WHERE id=?').get(f.identity.sourceId)).title,
    'Synthetic native title');
  for(const [index,model] of ['cli-only','stale-variant'].entries()){
    await f.accept({...f.command(await f.read(),'antigravity','Use a model the target rejected.'),model});
    await f.terminal(index+2,'failed');
    assert.equal(await promptCount(),1);
  }
});

test('alternate Antigravity discovery rejects a recycled native handle before configuration',async t=>{
  const f=await setup(t,'editor-root-effort-probe-collision');
  await f.accept(f.command(await f.read(),'antigravity','Bind the synthetic session.'));
  await f.terminal(1);
  const before=(await f.wire()).length;
  const legacy='/api'+f.identity.legacyUrl+'/models?model=alternate';
  const result=await f.getRoute(legacy);
  assert.equal(result.statusCode,409,result.body);
  assert.deepEqual((await f.wire()).slice(before).filter(event=>event.agent==='antigravity').map(event=>event.method),['session/new']);
});

test('alternate Antigravity discovery releases the conversation lock and another model can retry',async t=>{
  const f=await setup(t,'editor-root-effort-probe-busy');
  const route='/capabilities?agentId=antigravity&model=';
  const started=f.get(route+'alternate');
  try{
    for(let attempt=0;attempt<100&&!(await f.wire()).some(event=>event.method==='session/set_config_option');attempt++)await delay(25);
    assert.ok((await f.wire()).some(event=>event.method==='session/set_config_option'));
    const competing=await f.get(route+'fixed-default');
    assert.equal(competing.statusCode,409,competing.body);
    assert.equal(competing.json().code,'CONVERSATION_MODEL_PROBE_BUSY');
    assert.equal((await f.get('/timeline')).statusCode,200);
    assert.equal((await f.wire()).filter(event=>event.agent==='antigravity'&&event.method==='session/new').length,1);
  }finally{await f.releaseModelProbe();}
  assert.equal((await started).statusCode,200);
  const retried=await f.get(route+'fixed-default');
  assert.equal(retried.statusCode,200,retried.body);
  assert.equal(retried.json().defaultModel,'fixed-default');
});

test('alternate Antigravity discovery fences a handle after unconfirmed process cleanup',async t=>{
  const f=await setup(t,'editor-root-effort-probe-unconfirmed-close');
  const route='/capabilities?agentId=antigravity&model=';
  const before=(await f.wire()).length;
  assert.equal((await f.get(route+'alternate')).statusCode,503);
  assert.equal((await f.get(route+'fixed-default')).statusCode,409);
  assert.deepEqual((await f.wire()).slice(before).filter(event=>event.agent==='antigravity').map(event=>event.method),
    ['session/new','session/set_config_option']);
  const beforeSend=(await f.wire()).length;
  await f.accept(f.command(await f.read(),'antigravity','Do not write to the fenced handle.'));
  await f.terminal(1,'failed');
  assert.deepEqual((await f.wire()).slice(beforeSend).filter(event=>event.agent==='antigravity').map(event=>event.method),['session/new']);
});

for(const agentId of ['codex','antigravity'] as const){
  test('foreground '+agentId+' only proposes the opted-in current user excerpt after a terminal receipt',async t=>{
    const f=await setup(t,agentId==='codex'?'project-memory-proposal':'editor-root-memory-proposal');
    const quote='Keep the current durable choice.',memory='/api/harness/v1/projects/'+f.projectId+'/memory';
    const list=async()=>(await f.getRoute(memory)).json().entries;
    const latest=async()=>(await f.read()).turns.at(-1)!;
    const send=async(text:string,proposeProjectMemory?:true)=>{
      const request={...f.command(await f.read(),agentId,text),...(proposeProjectMemory&&{proposeProjectMemory})};
      const result=await f.post('/messages',request);
      assert.equal(result.statusCode,200,result.body);
      await f.wait(snapshot=>snapshot.turns.at(-1)?.clientRequestId===request.clientRequestId&&snapshot.turns.at(-1)?.status==='completed');
      return request;
    };
    await send('Historical private text. '+quote);
    assert.deepEqual(await list(),[]);
    await send('FORGE_SOURCE: '+quote,true);
    assert.deepEqual(await list(),[]);
    const request=await send(quote,true);
    const turn=await latest();
    const [entry]=await list();
    assert.equal(turn.text,quote);
    assert.equal(entry.status,'proposed');
    assert.equal(entry.text,quote);
    assert.deepEqual(entry.source,{kind:'conversation',conversationId:(await f.read()).conversationId,turnId:turn.id,role:'user',
      quote,digest:sha256(quote),proposedBy:agentId});
    const wire=await f.wire();
    assert.equal(wire.filter(row=>row.prompt?.includes('project-memory-proposal')).length,2);
    assert.equal((await f.post('/messages',request)).statusCode,200);
    assert.equal((await f.post('/messages',{...request,proposeProjectMemory:undefined})).statusCode,409);
    const cross=await f.post('/messages',{...f.command(await f.read(),agentId==='codex'?'antigravity':'codex',quote),proposeProjectMemory:true});
    assert.equal(cross.statusCode,409,cross.body);
    assert.equal(cross.json().code,'CONVERSATION_MEMORY_PROPOSAL_UNAVAILABLE');
    f.withDb('metadata.sqlite',db=>db.prepare("UPDATE conversation_turn_records SET data=json_remove(data,'$.memoryProposal.processed') WHERE id=?").run(turn.id));
    await f.restart();
    await f.read();
    assert.deepEqual(await list(),[entry]);
    await send(quote);
    assert.deepEqual(await list(),[entry]);
  });
}

test('old Codex creation is recognized by the original first native item only',async t=>{
  const f=await setup(t,'project-memory');
  const {workspaces}= (await f.getRoute('/api/project-catalog')).json();
  const nativeProjectId=workspaces.find((item:{workspaceId:string})=>item.workspaceId===f.projectId).nativeProjectId;
  const clientRequestId=randomUUID();
  const old=await f.createWithoutWebReceipt({cwd:f.work,nativeProjectId,clientRequestId,prompt:'你好'});
  f.withDb('metadata.sqlite',db=>db.prepare('INSERT INTO native_first_project_memory VALUES(?,?,?,?)').run(
    f.nativeScope()!,
    old.threadId,clientRequestId,JSON.stringify({threadId:old.threadId,turnId:old.turnId,status:'completed'}),
  ));
  await f.restart();
  const retry=await f.postRoute('/api/sessions',{projectId:f.projectId,clientRequestId,prompt:'你好'});
  assert.equal(retry.statusCode,409,retry.body);
  assert.equal(retry.json().code,'RUNTIME_LEGACY_CREATION_FOUND');
  assert.deepEqual(retry.json().partial,{threadId:old.threadId,recoveredCreation:true});
  await f.changeAccount('different-user');
  const foreign=await f.postRoute('/api/sessions',{projectId:f.projectId,clientRequestId,prompt:'你好',recoverCreation:true});
  assert.equal(foreign.statusCode,504,foreign.body);
  assert.equal(foreign.json().partial,undefined);
  await f.changeAccount(null);
  const unverifiable=await f.postRoute('/api/sessions',{projectId:f.projectId,clientRequestId,prompt:'你好',recoverCreation:true});
  assert.equal(unverifiable.statusCode,504,unverifiable.body);
  assert.equal(unverifiable.json().partial,undefined);
  const unverified=await f.postRoute('/api/sessions',{
    projectId:f.projectId,clientRequestId:randomUUID(),prompt:'你好',recoverCreation:true,
  });
  assert.equal(unverified.statusCode,504,unverified.body);
  assert.equal(unverified.json().code,'RUNTIME_RESULT_UNKNOWN');
  assert.equal(unverified.json().partial,undefined);
  assert.equal((await f.wire()).filter(event=>event.method==='turn/start').length,1);
});

test('ordinary Codex creation survives Web restart and rejects changed content or native scope',async t=>{
  const f=await setup(t,'project-memory');
  const request={clientRequestId:randomUUID(),prompt:'你好',recoverCreation:false};
  const accepted=await f.postRoute('/api/sessions',request);
  assert.equal(accepted.statusCode,200,accepted.body);
  const first=accepted.json();
  await f.restart();
  const repeated=await f.postRoute('/api/sessions',{...request,recoverCreation:true});
  assert.equal(repeated.statusCode,200,repeated.body);
  assert.equal(repeated.json().recoveredCreation,true);
  assert.equal(repeated.json().threadId,first.threadId);
  assert.equal(repeated.json().turnId,first.turnId);
  const conflict=await f.postRoute('/api/sessions',{...request,prompt:'你好 again'});
  assert.equal(conflict.statusCode,409,conflict.body);
  assert.equal(conflict.json().code,'RUNTIME_IDEMPOTENCY_CONFLICT');
  await f.changeAccount('different-user');
  const changedAccount=await f.postRoute('/api/sessions',{...request,recoverCreation:true});
  assert.equal(changedAccount.statusCode,504,changedAccount.body);
  assert.equal(changedAccount.json().partial,undefined);
  await f.restart(true);
  const changedScope=await f.postRoute('/api/sessions',{...request,recoverCreation:true});
  assert.equal(changedScope.statusCode,504,changedScope.body);
  assert.equal(changedScope.json().partial,undefined);
  assert.equal((await f.wire()).filter(event=>event.method==='turn/start').length,1);
});

test('loopback HTTP recovers a normally posted creation after restart and blocks a login race',async t=>{
  const f=await setup(t,'project-memory');
  const path='/api/sessions',request={clientRequestId:randomUUID(),prompt:'你好',recoverCreation:false};
  const first=await f.postHttp(path,request);
  assert.equal(first.statusCode,200,first.body);
  await f.restart();
  const recovered=await f.postHttp(path,{...request,recoverCreation:true});
  assert.equal(recovered.statusCode,200,recovered.body);
  assert.equal(JSON.parse(recovered.body).threadId,JSON.parse(first.body).threadId);
  await f.fixture('account-race',{});
  const changed=await f.postHttp(path,{...request,clientRequestId:randomUUID()});
  assert.equal(changed.statusCode,504,changed.body);
  assert.equal(JSON.parse(changed.body).partial,undefined);
  assert.equal((await f.wire()).filter(event=>event.method==='turn/start').length,1);
  await f.fixture('account-on-turn',{});
  const changedAfterDispatch=await f.postHttp(path,{...request,clientRequestId:randomUUID()});
  assert.equal(changedAfterDispatch.statusCode,504,changedAfterDispatch.body);
  assert.equal(JSON.parse(changedAfterDispatch.body).partial,undefined);
  assert.equal((await f.wire()).filter(event=>event.method==='turn/start').length,2);
});

test('same-process creation checks read the receipt again when native evidence arrives later',async t=>{
  const f=await setup(t,'project-memory');
  const path='/api/sessions',fresh={clientRequestId:randomUUID(),prompt:'你好',recoverCreation:false};
  const accepted=await f.postRoute(path,fresh);
  assert.equal(accepted.statusCode,200,accepted.body);
  assert.ok(accepted.json().initialSnapshot);
  const checked=await f.postRoute(path,{...fresh,recoverCreation:true});
  assert.equal(checked.statusCode,200,checked.body);
  assert.equal(checked.json().recoveredCreation,true);
  assert.equal(checked.json().threadId,accepted.json().threadId);
  assert.equal(checked.json().initialSnapshot,undefined);
  assert.equal(checked.json().lastTaskSettings,undefined);

  const late={clientRequestId:randomUUID(),prompt:'Synthetic creation has a late native receipt.',recoverCreation:false};
  const unknown=await f.postRoute(path,late);
  assert.equal(unknown.statusCode,504,unknown.body);
  const {threadId}=unknown.json().partial;
  const recheck={...late,recoverCreation:true};
  const before=await f.postRoute(path,recheck);
  assert.equal(before.statusCode,504,before.body);
  assert.equal(before.json().partial.threadId,threadId);
  await f.fixture('complete-creation',{threadId});
  const responses=await Promise.all([f.postRoute(path,recheck),f.postRoute(path,recheck)]);
  for(const result of responses){
    assert.equal(result.statusCode,200,result.body);
    assert.equal(result.json().recoveredCreation,true);
    assert.equal(result.json().threadId,threadId);
    assert.equal(result.json().status,'completed');
  }
  const sends=(await f.wire()).filter(event=>event.method==='turn/start');
  assert.deepEqual(sends.map(event=>event.clientRequestId),[fresh.clientRequestId,late.clientRequestId]);
});

test('a lost native first-turn receipt is reconciled on restart without resending',async t=>{
  const f=await setup(t,'project-memory-receipt');
  const request={clientRequestId:randomUUID(),prompt:'Synthetic native receipt loss.',recoverCreation:false};
  const lost=await f.postRoute('/api/sessions',request);
  assert.equal(lost.statusCode,504,lost.body);
  assert.equal(lost.json().partial,undefined,'the disconnected process cannot attest a current native scope');
  const saved=f.withDb('metadata.sqlite',db=>db.prepare('SELECT threadId FROM native_creation_receipts WHERE clientKey=?').get(request.clientRequestId));
  assert.equal(typeof saved?.threadId,'string');
  await f.restart();
  const recovered=await f.postRoute('/api/sessions',{...request,recoverCreation:true});
  assert.equal(recovered.statusCode,200,recovered.body);
  assert.equal(recovered.json().recoveredCreation,true);
  assert.equal(recovered.json().threadId,saved?.threadId);
  assert.equal(recovered.json().status,'completed');
  assert.equal((await f.wire()).filter(event=>event.method==='turn/start').length,1);
});

test('recovering project creation reuses the existing project and never creates an unverified directory',async t=>{
  const f=await setup(t,'project-memory');
  const input={name:'Recovery project',folderName:'recovery-project',clientRequestId:randomUUID(),initialPrompt:'你好',recoverCreation:false};
  const created=await f.postRoute('/api/projects',input);
  assert.equal(created.statusCode,200,created.body);
  await f.restart();
  const recovered=await f.postRoute('/api/projects',{...input,recoverCreation:true});
  assert.equal(recovered.statusCode,200,recovered.body);
  assert.equal(recovered.json().project.id,created.json().project.id);
  assert.equal(recovered.json().session.threadId,created.json().session.threadId);
  const missing=await f.postRoute('/api/projects',{...input,clientRequestId:randomUUID(),folderName:'not-yet-created',recoverCreation:true});
  assert.equal(missing.statusCode,504,missing.body);
  const workspaces=(await f.getRoute('/api/projects')).json().projects;
  assert.equal(workspaces.some((row:{path:string})=>row.path.endsWith('not-yet-created')),false);
  assert.equal((await f.wire()).filter(event=>event.method==='turn/start').length,1);
});

test('a previous image permits a normal text handoff and blocks only a missing dependency',async t=>{
  const f=await setup(t,'project-memory');
  await f.fixture('external-turn',{threadId:f.nativeSessionId,withImage:true});
  const timeline=await f.read(),source=timeline.turns[0];
  assert.equal(source.unsharedAttachments,true);
  const request=f.command(timeline,'antigravity','The screenshot showed a red button. Use this description.');
  const {clientRequestId,...input}=request;
  const preview=await f.post('/handoff/preview',input);
  assert.equal(preview.statusCode,200,preview.body);
  const omissions=preview.json().omitted.filter((item:{reason:string})=>item.reason==='source-only');
  assert.deepEqual(omissions.map((item:{role:string;turnId:string})=>[item.role,item.turnId]),[['attachment',source.id]]);
  const acpPrompts=async()=>(await f.wire()).filter(item=>item.method==='session/prompt');
  const dependency=f.command(timeline,'antigravity','请看上图并分析内容。');
  assert.equal((await f.post('/messages',dependency)).json().code,'HANDOFF_ATTACHMENT_DEPENDENCY_MISSING');
  assert.deepEqual(await acpPrompts(),[]);
  const handoffSelection={requiredTurnIds:[source.id]};
  const signed=(await f.post('/handoff/preview',{...input,handoffSelection})).json();
  assert.match(signed.selectionDigest,/^[a-f0-9]{64}$/);
  const confirmed={...request,handoffSelection,handoffDigest:signed.selectionDigest};
  assert.equal((await f.post('/messages',{...confirmed,text:'Edited after review'})).json().code,'HANDOFF_SELECTION_CHANGED');
  assert.deepEqual(await acpPrompts(),[]);
  assert.equal((await f.post('/messages',request)).statusCode,200);
  const received=(await f.terminal(2)).turns.at(-1)!;
  assert.ok(received.handoff?.omitted.some(item=>item.turnId===source.id&&item.reason==='source-only'));
  assert.equal(received.handoff?.selectionDigest,undefined);
  assert.equal((await f.post('/messages',request)).statusCode,200);
  const [actual]=await acpPrompts();
  assert.equal((await acpPrompts()).length,1);
  assert.match(actual.prompt!,/attachments.*source/i);
  assert.ok(actual.prompt!.includes(request.text));
  assert.doesNotMatch(JSON.stringify([preview.json(),signed,received,actual]),/synthetic-image-719|U1lOVEhFVElDLTcxOQ/);
  const back=f.command(await f.read(),'codex','Continue here with the original image.');
  assert.equal((await f.post('/messages',back)).statusCode,200);
  const resumed=await f.terminal(3);
  assert.equal(resumed.turns.at(-1)?.nativeSessionId,f.nativeSessionId);
  const replace=await f.post('/topic/replace',{turnId:source.id,expectedVersion:resumed.version,clientRequestId:randomUUID(),
    text:'Retain the checklist from the corrected user message.'});
  assert.equal(replace.statusCode,200,replace.body);
  assert.equal(replace.json<Snapshot>().turns.find(turn=>turn.id===source.id)?.requirementChanges?.at(-1)?.sourceDigest,sha256(source.text));
});

test('a signed selection forwards only topic B and preserves topic A in the Web history across restart',async t=>{
  const f=await setup(t,'project-memory');
  const oldTopic='Closed topic OLD-SCOPE-719 with a separate decision.';
  const currentTopic='Open topic NEW-SCOPE-518 and preserve its build.';
  await f.accept(f.command(await f.read(),'codex',oldTopic));
  await f.accept(f.command(await f.terminal(1),'codex',currentTopic));
  const timeline=await f.terminal(2),[old,latest]=timeline.turns;
  const request=f.command(timeline,'antigravity','What should I do for the selected topic?');
  const {clientRequestId,...input}=request;
  const preferred={requiredTurnIds:[latest.id]},selectedOnly={...preferred,selectedOnly:true};
  const preview=async(handoffSelection:object)=>(await f.post('/handoff/preview',{...input,handoffSelection})).json();
  const a=await preview(preferred),b=await preview(selectedOnly);
  assert.ok(a.included.some((item:{turnId:string})=>item.turnId===old.id));
  assert.deepEqual(b.omitted.filter((item:{reason:string})=>item.reason==='outside-selection').map((item:{turnId:string})=>item.turnId),[old.id]);
  assert.match(b.selectionDigest,/^[a-f0-9]{64}$/);
  const send={...request,handoffSelection:selectedOnly,handoffDigest:b.selectionDigest};
  assert.equal((await f.post('/messages',{...send,handoffSelection:preferred})).json().code,'HANDOFF_SELECTION_CHANGED');
  assert.equal((await f.post('/messages',{...send,handoffDigest:a.selectionDigest})).json().code,'HANDOFF_SELECTION_CHANGED');
  assert.equal((await f.wire()).filter(item=>item.method==='session/prompt').length,0);
  assert.equal((await f.post('/messages',send)).statusCode,200);
  const received=await f.terminal(3);
  assert.equal(received.turns.at(-1)?.handoff?.handoffSelection?.selectedOnly,true);
  await f.restart();
  assert.equal((await f.post('/messages',send)).statusCode,200);
  assert.equal((await f.read()).turns[0].text,oldTopic);
  const prompts=(await f.wire()).filter(item=>item.method==='session/prompt');
  assert.equal(prompts.length,1);
  assert.ok(prompts[0].prompt!.includes(currentTopic));
  assert.ok(!prompts[0].prompt!.includes(oldTopic)&&!prompts[0].prompt!.includes(old.id));
});

test('topic boundaries and requirement changes survive reload and reach each verified binding once',async t=>{
  const f=await setup(t,'project-memory');
  const original='原始要求 TOPIC-B-ORIGINAL，使用粗粒度索引。';
  const replacement='更正 TOPIC-B-REPLACEMENT，逐字保留换行。\n用细粒度索引。';
  const privateA='旧事项私有标记 TOPIC-A-PRIVATE';
  const mutate=(kind:string,snapshot:Snapshot,fields:object={})=>f.post('/topic/'+kind,{
    expectedVersion:snapshot.version,clientRequestId:randomUUID(),...fields,
  });
  const prompts=async()=>(await f.wire()).filter(event=>['turn/start','session/prompt'].includes(event.method));
  await f.accept(f.command(await f.read(),'codex',privateA));
  const old=await f.terminal(1);
  const start={expectedVersion:old.version,clientRequestId:randomUUID(),title:'索引事项'};
  assert.ok([401,403].includes((await f.unauthenticated(f.path+'/topic/start',undefined,start)).statusCode));
  const started=await f.post('/topic/start',start);
  assert.equal(started.statusCode,200,started.body);
  assert.equal((await f.post('/topic/start',start)).json().version,started.json().version);
  assert.equal((await f.post('/topic/start',{...start,title:'另一个事项'})).json().code,'CONVERSATION_REQUEST_CONFLICT');
  const rejected=await mutate('replace',await f.read(),{turnId:old.turns[0].id,text:'禁止跨事项'});
  assert.equal(rejected.json().code,'CONVERSATION_REQUIREMENT_SOURCE_INVALID');
  await f.accept(f.command(await f.read(),'codex',original));
  const current=await f.terminal(2);
  const codexBinding=current.turns[1].nativeSessionId;
  assert.notEqual(codexBinding,f.nativeSessionId);
  assert.doesNotMatch((await prompts()).at(-1)!.prompt!,/TOPIC-A-PRIVATE/);
  const request=f.command(current,'antigravity','先看当前要求。');
  await f.accept(request);
  const switched=await f.terminal(3), source=switched.turns[1];
  const agyBinding=switched.turns[2].nativeSessionId;
  assert.ok((await prompts()).at(-1)!.prompt!.includes(original));
  const back=f.command(switched,'codex','按最新要求继续。');
  const {clientRequestId,...backPreview}=back;
  const selection={requiredTurnIds:[],selectedOnly:true};
  const approved=(await f.post('/handoff/preview',{...backPreview,handoffSelection:selection})).json();
  assert.equal(typeof approved.selectionDigest,'string',JSON.stringify(approved));
  assert.match(approved.selectionDigest,/^[a-f0-9]{64}$/);
  const replaced=await mutate('replace',switched,{turnId:source.id,text:replacement});
  assert.equal(replaced.statusCode,200,replaced.body);
  assert.equal((await f.post('/messages',{...back,handoffSelection:selection,handoffDigest:approved.selectionDigest})).json().code,'CONVERSATION_VERSION_CONFLICT');
  await f.restart();
  const recovered=await f.read();
  assert.equal(recovered.turns[1].text,original);
  assert.equal(recovered.turns[1].requirementChanges?.[0].text,replacement);
  assert.equal(recovered.turns[1].requirementChanges?.[0].sourceDigest,sha256(original));
  const signed={...backPreview,expectedVersion:recovered.version,handoffSelection:selection};
  const proof=(await f.post('/handoff/preview',signed)).json();
  assert.match(proof.selectionDigest,/^[a-f0-9]{64}$/);
  assert.ok(proof.included.some((item:{role:string;turnId:string})=>item.role==='requirement'&&item.turnId===source.id));
  assert.equal((await f.post('/messages',{...signed,clientRequestId,handoffDigest:proof.selectionDigest})).statusCode,200);
  const returned=await f.terminal(4);
  assert.equal(returned.turns[3].nativeSessionId,codexBinding);
  assert.equal((await f.post('/messages',{...signed,clientRequestId,handoffDigest:proof.selectionDigest})).statusCode,200);
  await f.accept(f.command(returned,'antigravity','返回现有绑定并继续。'));
  const updated=await f.terminal(5);
  assert.equal(updated.turns[4].nativeSessionId,agyBinding);
  const transmitted=await prompts();
  assert.equal(transmitted.length,5);
  for(const prompt of transmitted.slice(3).map(event=>event.prompt!)){
    assert.ok(prompt.includes(JSON.stringify(replacement).slice(1,-1)));
    assert.match(prompt,/"kind":"replace"/);
    assert.doesNotMatch(prompt,/TOPIC-A-PRIVATE/);
  }
  await f.accept(f.command(updated,'antigravity','同一绑定普通追问。'));
  const followed=await f.terminal(6);
  assert.doesNotMatch((await prompts()).at(-1)!.prompt!,/TOPIC-B-REPLACEMENT/);
  assert.equal((await mutate('withdraw',followed,{turnId:source.id})).statusCode,200);
  await f.accept(f.command(await f.read(),'antigravity','同一绑定撤销后继续。'));
  const withdrawn=await f.terminal(7);
  assert.match((await prompts()).at(-1)!.prompt!,/"kind":"withdraw"/);
  assert.doesNotMatch((await prompts()).at(-1)!.prompt!,/TOPIC-B-REPLACEMENT/);
  assert.equal(withdrawn.turns[1].requirementChanges?.[1].replaces,withdrawn.turns[1].requirementChanges?.[0].id);
  assert.equal((await mutate('end',withdrawn)).statusCode,200);
  const ended=await f.read();
  assert.equal(ended.canSend,false);
  assert.equal((await f.post('/messages',f.command(ended,'codex','仍在旧范围的请求'))).json().code,'CONVERSATION_TOPIC_CLOSED');
  assert.equal((await mutate('start',ended,{title:'干净事项'})).statusCode,200);
  const audit=f.withDb('metadata.sqlite',db=>db.prepare("SELECT receipt FROM conversation_turn_actions WHERE conversationId=? AND subject='conversation-topic' AND receipt IS NOT NULL ORDER BY rowid").all(f.identity.conversationId));
  assert.deepEqual(audit.map(row=>JSON.parse(String(row.receipt)).kind),['start','end','start']);
  assert.equal(JSON.parse(String(audit[2].receipt)).previousTopic.title,'索引事项');
  await f.accept(f.command(await f.read(),'codex','只看新事项。'));
  const finished=await f.terminal(8);
  assert.notEqual(finished.turns[7].nativeSessionId,codexBinding);
  assert.doesNotMatch((await prompts()).at(-1)!.prompt!,/TOPIC-[AB]-|"kind":"withdraw"/);
  await f.changeAccount('different-topic-account');
  const denied=await mutate('end',finished);
  assert.equal(denied.statusCode,409,denied.body);
  assert.doesNotMatch(denied.body,/TOPIC-[AB]-|索引事项/);
  assert.equal((await prompts()).length,8);
});

test('conditional timeline reads keep authentication, account scope and same-version archive state authoritative',async t=>{
  const f=await setup(t);
  const makeRead=(etag?:string)=>f.getRoute(f.path+'/timeline',etag?{'if-none-match':etag}:{});
  const first=await makeRead();
  assert.equal(first.statusCode,200);
  assert.equal(first.headers.etag,undefined,'unmanaged roots still read live history');
  await f.accept(f.command(await f.read(),'codex',a));
  await f.accept(f.command(await f.terminal(1),'antigravity',b));
  await f.terminal(2);
  const original=await makeRead();
  const tag=String(original.headers.etag);
  assert.match(tag,/^W\/"[a-zA-Z0-9-]+"$/);
  assert.match(original.headers['cache-control'] as string,/no-store/);
  const unchanged=await makeRead(tag);
  assert.equal(unchanged.statusCode,304);
  assert.equal(unchanged.body,'');
  assert.equal(unchanged.headers.etag,tag);
  assert.equal((await makeRead(tag.slice(2))).statusCode,304,'If-None-Match uses weak comparison');
  assert.equal((await makeRead('"different", '+tag)).statusCode,304);
  assert.equal((await makeRead('*')).statusCode,304);
  assert.equal((await makeRead('"stale"')).statusCode,200);
  assert.deepEqual((await makeRead()).json(),original.json(),'the legacy body remains complete');
  assert.equal((await f.unauthenticated(f.path+'/timeline',{'if-none-match':tag})).statusCode,401);
  const management=(await f.get('/management')).json().management;
  const archive=await f.post('/management',{field:'archived',value:true,expectedVersion:management.version,clientRequestId:randomUUID()});
  assert.equal(archive.statusCode,200,archive.body);
  const archived=await makeRead(tag);
  assert.equal(archived.statusCode,200,archived.body);
  assert.notEqual(archived.headers.etag,tag);
  assert.equal(archived.json().version,original.json().version,'archiving has its own version');
  assert.equal(archived.json().canSend,false);
  assert.equal((await makeRead(String(archived.headers.etag))).statusCode,304);
  const archivedManagement=(await f.get('/management')).json().management;
  const restore=await f.post('/management',{field:'archived',value:false,expectedVersion:archivedManagement.version,clientRequestId:randomUUID()});
  assert.equal(restore.statusCode,200,restore.body);
  const restored=await makeRead(String(archived.headers.etag));
  assert.equal(restored.statusCode,200,restored.body);
  assert.equal(restored.json().canSend,true);
  f.withDb('metadata.sqlite',db=>{
    const saved=restored.json().turns[0];
    const insert=db.prepare('INSERT INTO conversation_turn_records VALUES(?,?,?,?,?)');
    for(let index=0;index<41;index++){
      const id='account-window-'+index;
      insert.run(f.identity.conversationId,id,id,'fixture',JSON.stringify({...saved,id,clientRequestId:id}));
    }
    db.prepare('UPDATE conversation_turn_state SET version=version+1 WHERE id=?').run(f.identity.conversationId);
  });
  const windowPath=f.path+'/timeline?window=latest';
  const window=await f.getRoute(windowPath);
  assert.equal(window.statusCode,200,window.body);
  assert.ok(window.json().window.nextCursor);
  await f.changeAccount('another-synthetic-user');
  const blocked=await makeRead(String(restored.headers.etag));
  assert.equal(blocked.statusCode,200,blocked.body);
  assert.deepEqual(blocked.json().restrictedSources,['codex']);
  assert.equal(blocked.json().canSend,false);
  assert.equal(blocked.headers.etag,undefined);
  assert.doesNotMatch(blocked.body,/CODE-79F2/);
  const blockedPage=await f.getRoute(windowPath+'&before='+encodeURIComponent(window.json().window.nextCursor),{'if-none-match':String(window.headers.etag)});
  assert.equal(blockedPage.statusCode,400,blockedPage.body);
  assert.equal(blockedPage.json().code,'REQUEST_VALIDATION_FAILED');
  assert.equal(blockedPage.headers.etag,undefined);
  assert.doesNotMatch(blockedPage.body,/CODE-79F2/);
});

test('a native account with no identity proof never answers a conditional read with 304',async t=>{
  const f=await setup(t,'account-unverified');
  await f.accept(f.command(await f.read(),'codex',a));
  await f.terminal(1);
  for(const condition of ['*','"unverified-prior-account"']){
    const response=await f.getRoute(f.path+'/timeline',{'if-none-match':condition});
    assert.equal(response.statusCode,200,response.body);
    assert.equal(response.headers.etag,undefined);
    assert.equal(response.json().turns.length,1);
  }
});

test('3000-round timeline keeps compatibility and bounds page reads across concurrent changes',async t=>{
  const f=await setup(t,'editor-root');
  await f.read();
  const count=3000,marker=' Updated last receipt 🍃';
  f.withDb('metadata.sqlite',db=>{
    const state=JSON.parse(String(db.prepare('SELECT data FROM conversation_turn_state WHERE id=?').get(f.identity.conversationId)!.data));
    const binding=state.bindings[0],insert=db.prepare('INSERT INTO conversation_turn_records VALUES(?,?,?,?,?)');
    db.exec('BEGIN');
    for(let n=0;n<count;n++){
      const row={id:'benchmark-'+n,bindingId:binding.id,agentId:'antigravity',status:'completed',source:'web',
        clientRequestId:'benchmark-client-'+n,deliveryState:'received',requested:{},
        ...(n===1&&{configured:{model:'prior-model',effort:'high'}}),
        text:'check requirements and the selected build repeatedly. '.repeat(14)+n,reply:'synthetic evidence for the result and its receipt. '.repeat(15)+n};
      insert.run(f.identity.conversationId,row.id,row.clientRequestId,'benchmark',JSON.stringify(row));
    }
    db.prepare('UPDATE conversation_turn_state SET version=1 WHERE id=?').run(f.identity.conversationId);
    db.exec('COMMIT');
  });
  const read=async(etag?:string,query='')=>{
    const start=performance.now();
    const response=await f.getRoute(f.path+'/timeline'+query,etag?{'if-none-match':etag}:{});
    return {response,elapsed:performance.now()-start,bytes:Buffer.byteLength(response.body)};
  };
  const original=await read(),tag=String(original.response.headers.etag);
  assert.equal(original.response.statusCode,200);
  assert.equal(original.response.json().turns.length,count);
  const latestQuery='?window=latest';
  const first=await read(tag,latestQuery);
  assert.equal(first.response.statusCode,200,first.response.body.slice(0,200));
  assert.equal(first.response.json().turns.length,40);
  assert.equal(first.response.json().turns[0].id,'benchmark-2960');
  assert.equal(first.response.json().window.confirmedSettings[0].settings.model,'prior-model');
  assert.ok(first.bytes<90*1024);
  const latestTag=String(first.response.headers.etag),cursor=String(first.response.json().window.nextCursor);
  const earlierQuery=latestQuery+'&before='+encodeURIComponent(cursor);
  const earlier=await read(latestTag,earlierQuery);
  assert.equal(earlier.response.statusCode,200,earlier.response.body.slice(0,200));
  assert.equal(earlier.response.json().turns[0].id,'benchmark-2920');
  assert.equal(earlier.response.json().turns.at(-1).id,'benchmark-2959');
  assert.equal((await read(String(earlier.response.headers.etag),earlierQuery)).response.statusCode,304);
  const receipt=await read(latestTag,latestQuery+'&receipt=benchmark-client-1');
  assert.equal(receipt.response.statusCode,200);
  assert.equal(receipt.response.json().window.receipt.id,'benchmark-1');
  assert.equal(receipt.response.json().turns.length,40);
  assert.equal((await read(latestTag)).response.statusCode,200);
  const other=await f.postRoute('/api/sessions',{projectId:f.projectId,clientRequestId:randomUUID(),agentId:'antigravity'});
  const otherPath='/api/conversations/'+other.json().conversationId;
  assert.equal((await f.getRoute(otherPath+'/timeline'+earlierQuery)).statusCode,400);
  const locatedQuery=latestQuery+'&roundId=benchmark-60';
  const located=await read(latestTag,locatedQuery);
  assert.equal(located.response.statusCode,200);
  assert.equal(located.response.json().turns.length,40);
  assert.equal(located.response.json().turns.at(-1).id,'benchmark-60');
  assert.deepEqual((await f.getRoute(otherPath+'/timeline'+locatedQuery)).json().turns,[]);
  assert.equal((await f.unauthenticated(f.path+'/timeline'+earlierQuery,{'if-none-match':latestTag})).statusCode,401);
  assert.equal((await read(undefined,latestQuery+'&before='+cursor+'a')).response.statusCode,400);
  const full=[],unchanged=[];
  const pages=[],pageHits=[];
  for(let sample=0;sample<8;sample++){
    const hit=await read(tag);
    assert.equal(hit.response.statusCode,304);assert.equal(hit.bytes,0);
    full.push(await read());unchanged.push(hit);
    pages.push(await read(undefined,latestQuery));
    const pageHit=await read(latestTag,latestQuery);
    assert.equal(pageHit.response.statusCode,304);assert.equal(pageHit.bytes,0);
    pageHits.push(pageHit);
  }
  f.withDb('metadata.sqlite',db=>{
    db.exec('BEGIN');
    db.prepare("UPDATE conversation_turn_records SET data=json_set(data,'$.reply',json_extract(data,'$.reply')||?) WHERE conversationId=? AND id=?")
      .run(marker,f.identity.conversationId,'benchmark-'+(count-1));
    db.prepare('UPDATE conversation_turn_state SET version=version+1 WHERE id=?').run(f.identity.conversationId);
    db.exec('COMMIT');
  });
  const updated=await read(tag);
  assert.equal(updated.response.statusCode,200);
  assert.equal(updated.response.json().turns.length,count);
  assert.equal(updated.response.json().turns.at(-1).reply.endsWith(marker),true);
  assert.equal(updated.bytes-original.bytes,Buffer.byteLength(marker));
  const updatedPage=await read(latestTag,latestQuery);
  assert.equal(updatedPage.response.statusCode,200);
  assert.ok(updatedPage.response.json().turns.at(-1).reply.endsWith(marker));
  const changedReads=[updated],changedPages=[updatedPage];
  for(let sample=0;sample<7;sample++){
    changedReads.push(await read(tag));
    changedPages.push(await read(latestTag,latestQuery));
  }
  assert.ok(changedReads.every(value=>value.response.statusCode===200&&value.bytes===updated.bytes));
  assert.ok(changedPages.every(value=>value.response.statusCode===200&&value.bytes===updatedPage.bytes));
  f.withDb('metadata.sqlite',db=>{
    const newRow={...updatedPage.response.json().turns.at(-1),id:'added-after-read',clientRequestId:'added-after-read'};
    db.prepare('INSERT INTO conversation_turn_records VALUES(?,?,?,?,?)').run(f.identity.conversationId,newRow.id,newRow.clientRequestId,'benchmark',JSON.stringify(newRow));
    db.prepare('UPDATE conversation_turn_state SET version=version+1 WHERE id=?').run(f.identity.conversationId);
  });
  const [oldWindow,otherRead]=await Promise.all([read(undefined,earlierQuery),read(undefined,earlierQuery)]);
  assert.deepEqual(oldWindow.response.json().turns,earlier.response.json().turns);
  assert.deepEqual(oldWindow.response.json().turns,otherRead.response.json().turns);
  assert.equal((await read(undefined,latestQuery)).response.json().turns.at(-1).id,'added-after-read');
  const expected=Array.from({length:count},(_,index)=>'benchmark-'+index);
  const ids=first.response.json().turns.map((turn:{id:string})=>turn.id);
  let nextCursor:string|undefined=cursor;
  while(nextCursor){
    const window=await read(undefined,latestQuery+'&before='+encodeURIComponent(nextCursor));
    assert.equal(window.response.statusCode,200);
    const snapshot=window.response.json();
    ids.unshift(...snapshot.turns.map((turn:{id:string})=>turn.id));
    nextCursor=snapshot.window.nextCursor;
  }
  assert.deepEqual(ids,expected);
  f.withDb('metadata.sqlite',db=>{
    db.prepare("UPDATE conversation_turn_records SET data=json_set(data,'$.reply',?) WHERE conversationId=? AND id=?")
      .run('Observed newer evidence for an earlier round',f.identity.conversationId,'benchmark-2940');
    db.prepare('UPDATE conversation_turn_state SET version=version+1 WHERE id=?').run(f.identity.conversationId);
  });
  const reread=await read(String(earlier.response.headers.etag),earlierQuery);
  assert.equal(reread.response.statusCode,200);
  assert.equal(reread.response.json().turns.find((turn:{id:string})=>turn.id==='benchmark-2940')?.reply,
    'Observed newer evidence for an earlier round');
  const turnId='benchmark-2940',replacement='Correction to an earlier page';
  const correction={turnId,text:replacement,expectedVersion:reread.response.json().version,clientRequestId:randomUUID()};
  const latestHeaders={'x-codex-timeline-window':'latest'};
  for(let attempt=0;attempt<2;attempt++){
    const response=await f.postRoute(f.path+'/topic/replace',correction,latestHeaders);
    assert.equal(response.statusCode,200,response.body.slice(0,200));
    const corrected=response.json<Snapshot>();
    assert.equal(corrected.turns.length,40);
    assert.ok(corrected.turns.every(turn=>turn.id!==turnId));
    assert.equal(corrected.window?.requirementSource?.id,turnId);
    assert.equal(corrected.window?.requirementSource?.requirementChanges?.length,1);
    assert.equal(corrected.window?.requirementSource?.requirementChanges?.[0].text,replacement);
  }
  const future=Date.now()+60*60*1000;
  const time=t.mock.method(Date,'now',()=>future);
  try{assert.equal((await read(undefined,earlierQuery)).response.statusCode,410);}
  finally{time.mock.restore();}
  const describe=(sample:typeof original)=>({status:sample.response.statusCode,bytes:sample.bytes,ms:Number(sample.elapsed.toFixed(2))});
  const median=(samples:Array<typeof original>)=>describe(samples.slice().sort((a,b)=>a.elapsed-b.elapsed)[Math.floor(samples.length/2)]);
  t.diagnostic(JSON.stringify({rows:count,first:describe(original),repeatFullMedian:median(full),unchangedMedian:median(unchanged),updated:describe(updated),
    changedFullMedian:median(changedReads),pageFirst:describe(first),pageMedian:median(pages),pageHitMedian:median(pageHits),
    pageUpdated:describe(updatedPage),changedPageMedian:median(changedPages)}));
});

test('empty attention polls validate the selected project without enumerating other workspaces',async t=>{
  const f=await setup(t,'permission'),root=dirname(f.work),outside=join(dirname(root),'moved-project');
  await Promise.all(Array.from({length:24},(_,index)=>mkdir(join(root,'unrelated-'+index))));
  const list=t.mock.method(f.projects,'list'),refresh=t.mock.method(f.projects,'refresh'),resolve=t.mock.method(f.projects,'resolve');
  const calls=()=>[list.mock.callCount(),refresh.mock.callCount(),resolve.mock.callCount()];
  const endpoint='/api/conversation-attention',project=endpoint+'?projectId='+f.projectId;
  for(const url of [endpoint,project]){
    const response=await f.getRoute(url);
    assert.equal(response.statusCode,200,response.body);
    assert.deepEqual(response.json().items,[]);
    assert.equal(response.json().coverage.canonical,'observed');
  }
  assert.deepEqual(calls(),[0,0,1]);
  assert.equal((await f.unauthenticated(project)).statusCode,401);
  assert.deepEqual(calls(),[0,0,1]);
  assert.equal((await f.getRoute(endpoint+'?projectId='+ '0'.repeat(24))).statusCode,404);
  assert.equal(refresh.mock.callCount(),1);
  await rename(f.work,outside);
  assert.equal((await f.getRoute(project)).statusCode,404);
  assert.equal(refresh.mock.callCount(),2);
  await symlink(outside,f.work,process.platform==='win32'?'junction':'dir');
  assert.equal((await f.getRoute(project)).statusCode,404);
  assert.equal(refresh.mock.callCount(),3);
});

test('attention assigns root and project requests by their verified path, including a same-name directory',async t=>{
  const f=await setup(t),root=dirname(f.work),other=join(dirname(root),'outside',basename(f.work));
  await mkdir(other,{recursive:true});
  const first=await f.fixture('external-attention',{cwd:root,suffix:'root'});
  const second=await f.fixture('external-attention',{cwd:f.work,suffix:'project'});
  await f.fixture('external-attention',{cwd:other,suffix:'same-name'});
  const endpoint='/api/conversation-attention';
  const read=async(url=endpoint)=>{
    const response=await f.getRoute(url);
    assert.equal(response.statusCode,200,response.body);return response.json();
  };
  let latest;
  for(let retry=0;retry<55;retry++){
    latest=await read();
    if(latest.items.length===2&&latest.coverage.native==='limited')break;
    await delay(25);
  }
  assert.deepEqual(latest.items.map(({threadId,projectId}:any)=>[threadId,projectId]),[[first.threadId,undefined],[second.threadId,f.projectId]]);
  assert.equal(latest.coverage.native,'limited');
  const refresh=t.mock.method(f.projects,'refresh');
  const filtered=await read(endpoint+'?projectId='+f.projectId);
  assert.deepEqual(filtered.items.map(({threadId}:any)=>threadId),[second.threadId]);
  assert.equal(refresh.mock.callCount(),1);
});

test('attention inbox lists exact canonical requests within their project and drops prior account receipts',async t=>{
  const f=await setup(t,'permission');
  assert.equal((await f.unauthenticated('/api/conversation-attention')).statusCode,401);
  const read=async(project?:string)=>{
    const response=await f.getRoute('/api/conversation-attention'+(project?'?projectId='+project:''));
    assert.equal(response.statusCode,200,response.body);
    return response.json();
  };
  assert.deepEqual((await read()).items,[]);
  await f.accept(f.command(await f.read(),'codex',a));
  await f.accept(f.command(await f.terminal(1),'antigravity',b));
  await f.wait(state=>!!state.turns.at(-1)?.permission);
  const state=await f.read(),round=state.turns.at(-1)!;
  const expected=[{conversationId:f.identity.conversationId,roundId:round.id,requestId:round.permission!.id,
    projectId:f.projectId,agentId:'antigravity',kind:'approval'}];
  const refresh=t.mock.method(f.projects,'refresh');
  const first=await read();
  assert.deepEqual(first.items,expected);
  assert.equal(refresh.mock.callCount(),1);
  assert.doesNotMatch(JSON.stringify(first),/checksum|private-abyss|native-approval|Allow once/);
  assert.ok(round.nativeSessionId&&!JSON.stringify(first).includes(round.nativeSessionId));
  assert.deepEqual((await read(f.projectId)).items,expected);
  assert.equal(refresh.mock.callCount(),2,'filtered candidates share one directory enumeration');
  assert.deepEqual((await read()).items,expected);
  const another=join(dirname(f.work),'other-project');
  await mkdir(another);
  const otherId=(await new Projects(dirname(f.work)).list()).find(project=>project.path===another)!.id;
  assert.deepEqual((await read(otherId)).items,[]);
  await f.changeAccount('another-synthetic-user');
  const changed=await read();
  assert.deepEqual(changed.items,[]);
  assert.equal(changed.coverage.canonical,'limited');
  await f.changeAccount('synthetic-user');
  assert.deepEqual((await read()).items,expected);
  const answer=await f.post('/permissions',{turnId:round.id,requestId:round.permission!.id,optionId:'once',
    clientRequestId:randomUUID(),expectedVersion:(await f.read()).version});
  assert.equal(answer.statusCode,200,answer.body);
  await f.terminal(2);
  assert.deepEqual((await read()).items,[]);
  await f.restart(true);
  assert.equal(f.nativeRunning(),false);
  const before=(await f.wire()).filter(event=>event.agent==='codex').length;
  const cold=await read();
  assert.deepEqual(cold.items,[]);
  assert.equal(cold.coverage.native,'unavailable');
  assert.equal(f.nativeRunning(),false);
  assert.equal((await f.wire()).filter(event=>event.agent==='codex').length,before);
});

test('Antigravity first and continued prompts deliver image and text blocks only after upload validation',async t=>{
  const f=await setup(t,'editor-root-attachments');
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
  const [firstImage,firstText,legacyText,unifiedText,escaped]=await Promise.all([
    f.upload('pixel.png','image/png',png),f.upload('first.md','text/markdown',Buffer.from('合成说明')),
    f.upload('legacy.txt','text/plain',Buffer.from('Legacy attachment')),
    f.upload('unified.json','application/json',Buffer.from('{"fixture":true}')),
    f.upload('escaped.txt','text/plain',Buffer.alloc(600*1024,92)),
  ]);
  const origin={agentId:'antigravity',projectId:f.projectId,clientRequestId:randomUUID(),model:'synthetic-gemini',effort:'high',prompt:'First with attachments',attachmentIds:[firstImage,firstText]};
  const started=await f.postRoute('/api/sessions',origin);
  assert.equal(started.statusCode,200,started.body);
  const firstRoute='/api'+started.json().conversationUrl;
  const waitLegacy=async(path:string,receipt:string)=>{
    for(let attempt=0;attempt<120;attempt++){
      const response=await f.getRoute(path);
      const found=response.json().turns?.find((item:any)=>item.clientRequestId===receipt&&item.attachmentDelivery==='received');
      if(found)return found;
      await delay(15);
    }
    assert.fail('Legacy attachment delivery was not confirmed');
  };
  const firstTurn=await waitLegacy(firstRoute,origin.clientRequestId);
  assert.equal(firstTurn.unsharedAttachments,true);
  assert.deepEqual(firstTurn.attachments.map((file:{name:string})=>file.name),['pixel.png','first.md']);
  const repeat=await f.postRoute('/api/sessions',origin);
  assert.equal(repeat.statusCode,200,repeat.body);
  assert.equal(repeat.json().threadId,started.json().threadId);

  const legacyPath='/api'+f.identity.legacyUrl;
  const oversized={text:'oversize fixture',clientRequestId:randomUUID(),model:'synthetic-gemini',effort:'high',attachmentIds:[escaped]};
  const failed=await f.postRoute(legacyPath+'/messages',oversized);
  assert.equal(failed.statusCode,413,failed.body);
  assert.equal(failed.json().code,'CONVERSATION_ATTACHMENT_LIMIT');
  assert.match(failed.json().error,/escaped\.txt/);
  assert.equal(f.withDb('uploads.sqlite',db=>db.prepare('SELECT claimed_request_id FROM uploads WHERE id=?').get(escaped))?.claimed_request_id,null);
  const more={...oversized,text:'Continue in the editor',clientRequestId:randomUUID(),attachmentIds:[legacyText]};
  const continued=await f.postRoute(legacyPath+'/messages',more);
  assert.equal(continued.statusCode,200,continued.body);
  await waitLegacy(legacyPath,more.clientRequestId);
  const input={...f.command(await f.read(),'antigravity','Unified attachment'),attachmentIds:[unifiedText]};
  const sent=await f.post('/messages',input);
  assert.equal(sent.statusCode,200,sent.body);
  const snapshot=await f.wait(value=>value.turns.some(turn=>turn.clientRequestId===input.clientRequestId&&turn.status==='completed'));
  assert.ok(snapshot.turns.some(turn=>turn.clientRequestId===input.clientRequestId&&turn.unsharedAttachments));
  assert.equal(snapshot.turns.find(turn=>turn.clientRequestId===input.clientRequestId)?.attachments?.[0].name,'unified.json');
  assert.equal((await f.post('/messages',{...input,attachmentIds:[legacyText]})).statusCode,409);
  const events=(await f.wire()).filter(event=>event.agent==='antigravity');
  assert.equal(events.filter(event=>event.method==='session/prompt').length,3);
  const [first,legacy,unified]=events.filter(event=>event.method==='attachment-blocks').map(event=>event.blocks);
  assert.deepEqual(first?.[0],{type:'image',data:png.toString('base64'),mimeType:'image/png'});
  assert.equal(first?.[1]?.type==='resource'&&first[1].resource.text,'合成说明');
  assert.equal(legacy?.[0]?.type==='resource'&&legacy[0].resource.text,'Legacy attachment');
  assert.equal(unified?.[0]?.type==='resource'&&unified[0].resource.mimeType,'application/json');
});

test('attention inbox finds a pending legacy editor request without push and removes it after the answer',async t=>{
  const f=await setup(t,'editor-root-permission');
  assert.equal(f.nativeRunning(),false);
  const legacy='/api'+f.identity.legacyUrl;
  const result=await f.postRoute(legacy+'/messages',{text:'do not expose editor prompt',clientRequestId:randomUUID()});
  assert.equal(result.statusCode,200,result.body);
  let round;
  for(let attempt=0;attempt<50&&!round?.permission;attempt++){
    round=(await f.getRoute(legacy)).json().turns[0];await delay(20);
  }
  assert.ok(round?.permission);
  const refresh=t.mock.method(f.projects,'refresh');
  const first=await f.getRoute('/api/conversation-attention');
  assert.equal(first.statusCode,200,first.body);
  assert.equal(refresh.mock.callCount(),1);
  assert.equal(first.json().coverage.native,'unavailable');
  assert.equal(f.nativeRunning(),false,'observing a legacy editor approval may not wake Codex');
  assert.deepEqual(first.json().items,[{conversationId:f.identity.conversationId,roundId:round.id,requestId:round.permission.id,
    projectId:f.projectId,agentId:'antigravity',kind:'approval'}]);
  const clientRequestId=randomUUID();
  const answer=await f.postRoute(legacy+'/permissions',{turnId:round.id,requestId:round.permission.id,optionId:'once',clientRequestId});
  assert.equal(answer.statusCode,200,answer.body);
  assert.deepEqual((await f.getRoute('/api/conversation-attention')).json().items,[]);
  const activity=answer.json().turns[0].permissionHistory?.[0];
  assert.equal(activity?.request.id,round.permission.id);
  assert.equal(activity?.response,'written');
  assert.equal(activity?.clientRequestId,clientRequestId);
});

test('attention inbox distinguishes native input from a canonical approval and respects a submitted action receipt',async t=>{
  const f=await setup(t);
  f.withDb('metadata.sqlite',db=>{
    for(const name of ['subject','receipt']){
      if(!db.prepare("PRAGMA table_info('conversation_turn_actions')").all().some(row=>row.name===name)){
        db.exec(`ALTER TABLE conversation_turn_actions ADD COLUMN ${name} TEXT`);
      }
    }
  });
  const inbox=async()=>{const response=await f.getRoute('/api/conversation-attention');assert.equal(response.statusCode,200,response.body);return response.json();};
  const wait=async(kind:string)=>{
    for(let retry=0;retry<60;retry++){
      const current=await inbox();
      const item=current.items.find((item:any)=>item.kind===kind);
      if(item){assert.equal(current.items.length,1);return item;}
      await delay(20);
    }
    assert.fail(JSON.stringify(await inbox()));
  };
  const legacy='/api'+f.identity.legacyUrl;
  const sent=await f.postRoute(legacy+'/messages',{text:'Attention input for a private native workflow',clientRequestId:randomUUID(),permissionMode:'ask'});
  assert.equal(sent.statusCode,200,sent.body);
  const input=await wait('input');
  assert.deepEqual(Object.keys(input).sort(),['agentId','conversationId','kind','projectId','requestId','threadId','turnId']);
  assert.equal(input.threadId,f.nativeSessionId);
  assert.equal(input.conversationId,f.identity.conversationId);
  assert.equal(input.projectId,f.projectId);
  assert.equal((await f.getRoute(legacy)).json().pending.length,1);
  assert.deepEqual((await inbox()).items,[input],'repeated inbox reads retain the original address');
  assert.doesNotMatch(JSON.stringify(await inbox()),/Private|choice|attention-synthetic/);
  const answer=await f.postRoute(legacy+'/requests/'+encodeURIComponent(input.requestId)+'/respond',{answer:{answers:{choice:{answers:['Proceed']}}}});
  assert.equal(answer.statusCode,200,answer.body);
  assert.deepEqual((await inbox()).items,[]);

  await f.terminal(1);
  await f.accept(f.command(await f.read(),'codex','Attention approval for a canonical round'));
  const approval=await wait('approval');
  const current=await f.read();
  assert.equal(approval.roundId,current.turns.at(-1)?.id);
  assert.equal(approval.threadId,undefined);
  assert.equal(approval.requestId,current.turns.at(-1)?.pending?.[0]?.id);
  const subject=createHash('sha256').update(JSON.stringify([approval.roundId,'permissions',approval.requestId])).digest('hex');
  const writeReceipt=(status:string)=>f.withDb('metadata.sqlite',db=>{
    db.prepare(`INSERT INTO conversation_turn_actions(conversationId,clientKey,signature,receipt,subject) VALUES(?,?,?,?,?)
      ON CONFLICT(conversationId,clientKey) DO UPDATE SET receipt=excluded.receipt`)
      .run(f.identity.conversationId,'inbox-fixture-action','fixture',JSON.stringify({status}),subject);
  });
  writeReceipt('written');
  assert.deepEqual((await inbox()).items,[]);
  assert.equal((await f.read()).turns.at(-1)?.pending?.[0]?.id,approval.requestId,'projection does not modify the native pending record');
  writeReceipt('rejected');
  assert.deepEqual((await inbox()).items,[approval]);
  const accepted=await f.post('/permissions',{turnId:approval.roundId,requestId:approval.requestId,answer:{decision:'accept'},
    clientRequestId:randomUUID(),expectedVersion:(await f.read()).version});
  assert.equal(accepted.statusCode,200,accepted.body);
  assert.deepEqual((await inbox()).items,[]);
  await f.terminal(2);
  assert.equal((await f.wire()).filter(event=>event.method==='attention/answer').length,2);
});

test('attention inbox and an already saved native request link lose authority after the native account changes',async t=>{
  const f=await setup(t);
  const legacy='/api'+f.identity.legacyUrl;
  const send=await f.postRoute(legacy+'/messages',{text:'Attention input waiting in the original account',clientRequestId:randomUUID(),permissionMode:'ask'});
  assert.equal(send.statusCode,200,send.body);
  let projected;
  for(let retry=0;retry<50&&!projected;retry++){
    projected=(await f.getRoute('/api/conversation-attention')).json().items[0];await delay(20);
  }
  assert.ok(projected);
  await f.changeAccount('synthetic-user','different-workspace');
  assert.deepEqual((await f.getRoute('/api/conversation-attention')).json().items,[]);
  const snapshot=await f.getRoute(legacy);
  assert.equal(snapshot.statusCode,200,snapshot.body);
  assert.deepEqual(snapshot.json().pending,[]);
  assert.doesNotMatch(snapshot.body,/Private exact question/);
  const answer=await f.postRoute(legacy+'/requests/'+encodeURIComponent(projected.requestId)+'/respond',{answer:{answers:{choice:{answers:['Proceed']}}}});
  assert.equal(answer.statusCode,409,answer.body);
  assert.equal((await f.wire()).filter(event=>event.method==='attention/answer').length,0);
});

test('attention inbox only adopts a previously unseen desktop request with live native account proof',async t=>{
  for(const scenario of ['normal','account-unverified']){
    await t.test(scenario,async t=>{
      const f=await setup(t,scenario);
      const path='/api/conversation-attention';
      const lookup=()=>f.getRoute(path).then(response=>response.json());
      const {threadId}=await f.fixture('external-attention',{cwd:f.work});
      let observed;
      for(let retry=0;retry<55;retry++){
        observed=await lookup();
        if(scenario==='normal'?observed.items.length:observed.coverage.native==='limited')break;
        await delay(25);
      }
      assert.doesNotMatch(JSON.stringify(observed),/Private/);
      if(scenario==='normal'){
        assert.equal(observed.items.length,1);
        const entry=observed.items[0];
        assert.equal(entry.threadId,threadId);
        assert.equal(entry.turnId,'desktop-turn');
        assert.equal(entry.projectId,f.projectId);
        assert.equal((await f.getRoute('/api/conversations/'+entry.conversationId)).statusCode,200);
      }else{
        await delay(80);
        observed=await lookup();
        assert.deepEqual(observed.items,[]);
        assert.equal(observed.coverage.native,'limited');
      }
    });
  }
});

async function waitNotice(notices:Array<Record<string,unknown>>,kind:string,roundId:string,native?:{threadId?:string;turnId?:string}){
  for(let index=0;index<50;index++){
    const notice=notices.find(item=>item.kind===kind&&(item.roundId===roundId||
      native?.threadId&&native.turnId&&item.threadId===native.threadId&&item.turnId===native.turnId));
    if(notice)return notice;
    await delay(20);
  }
  assert.fail(`No ${kind} for ${roundId}: ${JSON.stringify(notices)}`);
}

test('a repeated built-in ACP native handle sends and closes nothing for the second root',async t=>{
  const f=await setup(t,'ownership-collision');
  const newCatalog=await f.get('/capabilities?agentId=antigravity');
  assert.equal(newCatalog.statusCode,200,newCatalog.body);
  assert.equal((await f.wire()).filter(event=>event.method==='session/close').length,0);
  const firstCommand=f.command(await f.read(),'antigravity','first root ACP text');
  await f.accept(firstCommand);
  const first=await f.terminal(1);
  const handle=first.bindings.find(binding=>binding.agentId==='antigravity')!.nativeSessionId;
  const configured=(await f.wire()).filter(event=>event.method==='session/set_config_option').length;
  assert.ok(configured>0);
  const other=await f.postRoute('/api/sessions',{projectId:f.projectId,permissionMode:'ask',clientRequestId:randomUUID()});
  const second='/api/conversations/'+other.json().conversationId;
  const secondRead=async()=> (await f.getRoute(second+'/timeline')).json<Snapshot>();
  const input=f.command(await secondRead(),'antigravity','second root ACP secret');
  const submitted=await f.postRoute(second+'/messages',input);
  assert.equal(submitted.statusCode,200,submitted.body);
  let failed:Snapshot|undefined;
  for(let index=0;index<150;index++){
    const value=await secondRead();
    if(value.turns[0]&&!['preparing','dispatching','running'].includes(value.turns[0].status)){failed=value;break;}
    await delay(20);
  }
  assert.equal(failed?.turns[0].deliveryState,'not-sent');
  assert.equal(failed?.turns[0].errorCode,'CONVERSATION_BINDING_CONFLICT');
  const discovery=await f.getRoute(second+'/capabilities?agentId=antigravity');
  assert.equal(discovery.statusCode,409,discovery.body);
  const legacy=await f.postRoute('/api/sessions',{agentId:'antigravity',projectId:f.projectId,prompt:'legacy ACP secret',clientRequestId:randomUUID()});
  assert.equal(legacy.statusCode,200,legacy.body);
  const legacyPath='/api'+legacy.json().conversationUrl;
  let legacyError;
  for(let index=0;index<150;index++){
    const result=await f.getRoute(legacyPath);
    const turn=result.json().turns[0];
    if(turn?.status==='failed'){legacyError=turn.error;break;}
    await delay(20);
  }
  assert.match(legacyError??'',/owner cannot be verified/);
  const observed=await f.wire();
  assert.deepEqual(observed.filter(e=>e.method==='session/prompt').map(e=>e.sessionId),[handle]);
  assert.equal(observed.filter(e=>e.method==='session/close'&&e.sessionId===handle).length,0);
  assert.equal(observed.filter(e=>e.method==='session/set_config_option').length,configured);
  assert.doesNotMatch(JSON.stringify(observed),/second root ACP secret|legacy ACP secret/);
  await f.accept(f.command(first,'antigravity','first root still owns it'));
  const continued=await f.terminal(2);
  assert.equal(continued.turns.at(-1)?.nativeSessionId,handle);
});

test('a live older editor route claims its ACP handle before a unified root can see the same id',async t=>{
  const f=await setup(t,'ownership-collision');
  const legacy=await f.postRoute('/api/sessions',{agentId:'antigravity',projectId:f.projectId,prompt:'first legacy root',clientRequestId:randomUUID()});
  assert.equal(legacy.statusCode,200,legacy.body);
  const path='/api'+legacy.json().conversationUrl;
  for(let index=0;index<150;index++){
    const result=await f.getRoute(path);
    if(result.json().turns[0]?.status==='completed')break;
    if(index===149)assert.fail(result.body);
    await delay(20);
  }
  await f.accept(f.command(await f.read(),'antigravity','unified root must not reuse the native handle'));
  const stopped=await f.terminal(1,'failed');
  assert.equal(stopped.turns[0].deliveryState,'not-sent');
  assert.equal(stopped.turns[0].errorCode,'CONVERSATION_BINDING_CONFLICT');
  const calls=await f.wire();
  assert.equal(calls.filter(event=>event.method==='session/prompt').length,1);
  assert.equal(calls.filter(event=>event.method==='session/close').length,0);
  assert.match(calls.find(event=>event.method==='session/prompt')!.prompt!,/first legacy root/);
});

test('concurrent roots cannot both obtain the same ACP handle',async t=>{
  const f=await setup(t,'ownership-collision');
  const other=await f.postRoute('/api/sessions',{projectId:f.projectId,permissionMode:'ask',clientRequestId:randomUUID()});
  assert.equal(other.statusCode,200,other.body);
  const otherPath='/api/conversations/'+other.json().conversationId;
  const readOther=async()=> (await f.getRoute(otherPath+'/timeline')).json<Snapshot>();
  const [first,second]=await Promise.all([f.read(),readOther()]);
  const accepted=await Promise.all([
    f.post('/messages',f.command(first,'antigravity','concurrent root A')),
    f.postRoute(otherPath+'/messages',f.command(second,'antigravity','concurrent root B')),
  ]);
  for(const result of accepted)assert.equal(result.statusCode,200,result.body);
  const states=[await f.wait(value=>['completed','failed'].includes(value.turns[0]?.status)),await readOther()];
  for(let attempt=0;attempt<150&&!['completed','failed'].includes(states[1].turns[0]?.status);attempt++){
    await delay(20);
    states[1]=await readOther();
  }
  assert.deepEqual(states.map(value=>value.turns[0]?.deliveryState).sort(),['not-sent','received']);
  const wires=await f.wire();
  assert.equal(wires.filter(event=>event.method==='session/prompt').length,1);
  assert.equal(wires.filter(event=>event.method==='session/close').length,0);
});

test('older mixed and editor roots sharing one ACP handle remain readable after upgrade and both refuse writes',async t=>{
  const f=await setup(t,'ownership-collision');
  await f.accept(f.command(await f.read(),'antigravity','keep the mixed root original'));
  const original=await f.terminal(1);
  const handle=original.bindings.find(binding=>binding.agentId==='antigravity')!.nativeSessionId;
  const legacy=await f.postRoute('/api/sessions',{agentId:'antigravity',projectId:f.projectId,clientRequestId:randomUUID()});
  assert.equal(legacy.statusCode,200,legacy.body);
  const editor=legacy.json(),editorPath='/api'+editor.conversationUrl,editorTimeline='/api/conversations/'+editor.conversationId+'/timeline';
  await f.restart(false,()=>{
    f.withDb('metadata.sqlite',db=>{
      db.prepare('DELETE FROM conversation_turn_foreground_owners WHERE sessionId=?').run(handle);
      db.exec('ALTER TABLE conversation_turn_foreground_owners DROP COLUMN contested');
    });
    f.withDb('agent-conversations.sqlite',db=>{
      db.prepare('UPDATE chats SET nativeId=?,writerOpen=0 WHERE id=?').run(handle,editor.threadId);
      db.prepare('INSERT INTO turns(id,chat,data,dispatched) VALUES(?,?,?,1)').run('prior-editor-turn',editor.threadId,JSON.stringify({
        id:'prior-editor-turn',status:'completed',text:'keep the editor root original',reply:'previous editor reply',
      }));
    });
  });
  const before=(await f.wire()).length;
  const oldEditorWrite=await f.postRoute(editorPath+'/messages',{text:'blocked editor text',clientRequestId:randomUUID()});
  assert.equal(oldEditorWrite.statusCode,409,oldEditorWrite.body);
  assert.equal(oldEditorWrite.json().code,'CONVERSATION_BINDING_CONFLICT');
  const editorRead=await f.getRoute(editorPath);
  assert.equal(editorRead.statusCode,200,editorRead.body);
  assert.equal(editorRead.json().turns[0].text,'keep the editor root original');
  const legacyTimeline=await f.getRoute(editorTimeline);
  assert.equal(legacyTimeline.statusCode,200,legacyTimeline.body);
  assert.equal(legacyTimeline.json().canSend,false);
  assert.ok(legacyTimeline.json().turns.some((turn:{text:string})=>turn.text==='keep the editor root original'));
  const mixed=await f.read();
  assert.equal(mixed.canSend,false);
  assert.equal(mixed.turns[0].text,'keep the mixed root original');
  const blocked=await f.post('/messages',f.command(mixed,'codex','blocked mixed text'));
  assert.equal(blocked.statusCode,409,blocked.body);
  const recovery=await f.post('/recovery/verify-release',{turnId:mixed.turns[0].id,expectedVersion:mixed.version,clientRequestId:randomUUID()});
  assert.equal(recovery.statusCode,409,recovery.body);
  assert.equal(recovery.json().code,'CONVERSATION_BINDING_CONFLICT');
  assert.equal((await f.getRoute(editorPath+'/models')).statusCode,409);
  const writes=(await f.wire()).slice(before).filter(event=>event.agent==='antigravity'&&/session\/(prompt|resume|close|cancel)/.test(event.method));
  assert.deepEqual(writes,[]);
  f.withDb('metadata.sqlite',db=>{
    assert.equal(db.prepare('SELECT contested FROM conversation_turn_foreground_owners WHERE sessionId=?').get(handle)?.contested,1);
  });
});

test('legacy Web editor notices use the actual platform round and live request, once each',async t=>{
  const notices:Array<Record<string,unknown>>=[];
  const f=await setup(t,'editor-root-permission',{},notices);
  const legacy='/api'+f.identity.legacyUrl;
  const sent=await f.postRoute(legacy+'/messages',{text:'private legacy user body',clientRequestId:randomUUID()});
  assert.equal(sent.statusCode,200,sent.body);
  const roundId=sent.json().turns[0].id;
  const approval=await waitNotice(notices,'approval',roundId);
  assert.deepEqual(Object.keys(approval).sort(),['conversationId','kind','requestId','roundId','title','url']);
  assert.equal(approval.conversationId,f.identity.conversationId);
  assert.equal(approval.url,f.identity.conversationUrl);
  const pending=(await f.getRoute(legacy)).json().turns[0].permission;
  assert.equal(approval.requestId,pending.id);
  await Promise.all([f.getRoute(legacy),f.get('/timeline'),f.getRoute(legacy)]);
  assert.equal(notices.length,1);
  const answer=await f.postRoute(legacy+'/permissions',{turnId:roundId,requestId:pending.id,optionId:'once',clientRequestId:randomUUID()});
  assert.equal(answer.statusCode,200,answer.body);
  await waitNotice(notices,'complete',roundId);
  await f.restart();
  await f.getRoute(legacy);await f.get('/timeline');
  assert.deepEqual(notices.map(notice=>notice.kind),['approval','complete']);
  assert.ok(!JSON.stringify(notices).includes('private legacy user body'));
});

test('canonical ACP notifications coexist with one native completion and carry no native ID or prose',async t=>{
  const notices:Array<Record<string,unknown>>=[];
  const f=await setup(t,'permission',{},notices);
  await f.accept(f.command(await f.read(),'codex',a));
  const first=await f.terminal(1);
  await f.accept(f.command(first,'antigravity',b));
  const state=await f.wait(value=>!!value.turns.at(-1)?.permission&&!!value.turns.at(-1)?.reply);
  const turn=state.turns.at(-1)!;
  const approval=await waitNotice(notices,'approval',turn.id);
  assert.equal(approval.requestId,turn.permission!.id);
  assert.equal(approval.threadId,undefined);
  const answer=await f.post('/permissions',{turnId:turn.id,requestId:turn.permission!.id,optionId:'once',clientRequestId:randomUUID(),expectedVersion:state.version});
  assert.equal(answer.statusCode,200,answer.body);
  await f.terminal(2);
  await waitNotice(notices,'complete',turn.id);
  await f.read();
  assert.equal(notices.filter(item=>item.kind==='complete'&&item.roundId!==turn.id).length,1);
  assert.deepEqual(notices.filter(item=>item.roundId===turn.id).map(item=>item.kind),['approval','complete']);
  assert.equal(notices.length,3);
  assert.doesNotMatch(JSON.stringify(notices),/private-abyss|native-approval|checksum verification/);
  assert.ok(turn.nativeSessionId&&!JSON.stringify(notices).includes(turn.nativeSessionId));
});

test('busy Antigravity conversations reject speculative steering and keep exactly one dispatch until explicit send',async t=>{
  for(const legacy of [true,false])await t.test(legacy?'legacy editor':'Codex to Antigravity',async t=>{
    const f=await setup(t,legacy?'editor-root-permission':'permission');
    const path=legacy?'/api'+f.identity.legacyUrl:f.path;
    const post=(action:string,body:object)=>f.postRoute(path+'/'+action,body);
    const original=legacy?'Synthetic first instruction':b;
    const draft='Keep this text for the next turn';
    if(legacy)assert.equal((await post('messages',{text:original,clientRequestId:randomUUID()})).statusCode,200);
    else {
      await f.accept(f.command(await f.read(),'codex',a));
      await f.accept(f.command(await f.terminal(1),'antigravity',original));
    }
    async function legacyRound(done=false){
      for(let i=0;i<100;i++){
        const turn=(await f.getRoute(path)).json().turns.at(-1);
        if(done?turn?.status==='completed':turn?.permission)return turn;
        await delay(20);
      }
      assert.fail('legacy turn did not reach the expected state');
    }
    const active=legacy?await legacyRound():(await f.wait(state=>!!state.turns.at(-1)?.permission)).turns.at(-1)!;
    const next=async()=>legacy?{text:draft,clientRequestId:randomUUID(),expectedVersion:(await f.getRoute(path)).json().version}:f.command(await f.read(),'antigravity',draft);
    const prompts=async()=>(await f.wire()).filter(event=>event.method==='session/prompt');
    const steer={expectedTurnId:active.id,text:draft,clientRequestId:randomUUID()};
    for(const attempt of await Promise.all([post('steer',steer),post('steer',steer),post('messages',await next())]))
      assert.ok([404,409].includes(attempt.statusCode),attempt.body);
    assert.equal((await prompts()).length,1);
    const permission={turnId:active.id,requestId:active.permission.id,optionId:'once',clientRequestId:randomUUID()};
    assert.equal((await post('permissions',legacy?permission:{...permission,expectedVersion:(await f.read()).version})).statusCode,200);
    if(legacy)await legacyRound(true);else await f.terminal(2);
    assert.equal((await post('steer',steer)).statusCode,404);
    assert.equal((await prompts()).length,1);
    assert.equal((await post('messages',await next())).statusCode,200);
    for(let i=0;i<100&&(await prompts()).length<2;i++)await delay(20);
    assert.match((await prompts()).at(-1)?.prompt??'',/Keep this text for the next turn/);
    assert.equal((await prompts()).length,2);
    assert.equal((await f.wire()).filter(event=>event.method==='session/cancel').length,0);
  });
});

test('Antigravity queue sends once after the exact prior round completes and honours withdrawal',async t=>{
  const f=await setup(t,'editor-root-permission');
  const legacy='/api'+f.identity.legacyUrl;
  const first=await f.postRoute(legacy+'/messages',{text:'First synthetic task',clientRequestId:randomUUID()});
  assert.equal(first.statusCode,200,first.body);
  const turn=first.json().turns.at(-1);
  let pending;
  for(let i=0;!pending&&i<100;i++){
    pending=(await f.getRoute(legacy)).json().turns.at(-1)?.permission;await delay(20);
  }
  assert.ok(pending);
  const input={expectedTurnId:turn.id,clientRequestId:randomUUID(),text:'Synthetic queued follow-up'};
  const send=()=>f.post('/queue',input);
  const prompts=async()=>(await f.wire()).filter(event=>event.method==='session/prompt');
  for(const receipt of await Promise.all([send(),send()]))assert.equal(receipt.statusCode,200,receipt.body);
  assert.equal((await f.post('/queue',{...input,text:'Different text'})).statusCode,409);
  assert.equal((await f.post('/queue',{...input,clientRequestId:randomUUID()})).statusCode,409);
  assert.equal((await f.read()).queuedTurn?.state,'queued');
  assert.equal((await prompts()).length,1);
  assert.equal((await f.post('/queue/withdraw',{clientRequestId:input.clientRequestId})).statusCode,200);
  assert.equal((await send()).statusCode,200);
  assert.equal((await f.read()).queuedTurn,undefined);
  assert.equal((await f.post('/queue',{...input,clientRequestId:randomUUID()})).statusCode,200);
  const approved=await f.postRoute(legacy+'/permissions',{turnId:turn.id,requestId:pending.id,optionId:'once',clientRequestId:randomUUID()});
  assert.equal(approved.statusCode,200,approved.body);
  await f.wait(state=>state.turns.some(item=>item.text===input.text&&item.status==='running'));
  const dispatched=await prompts();
  assert.deepEqual(dispatched.map(item=>item.prompt),['First synthetic task',input.text]);
  assert.equal(dispatched[0].sessionId,dispatched[1].sessionId);
});

test('Antigravity queue on a unified round holds its text after cancellation',async t=>{
  const f=await setup(t,'permission');
  await f.accept(f.command(await f.read(),'codex',a));
  await f.accept(f.command(await f.terminal(1),'antigravity',b));
  const running=await f.wait(state=>!!state.turns.at(-1)?.permission);
  const expectedTurnId=running.turns.at(-1)!.id,text='Retain this queued draft after cancel';
  const input={expectedTurnId,clientRequestId:randomUUID(),text};
  const approval=(await f.post('/queue',input));
  assert.equal(approval.statusCode,200,approval.body);
  const cancelled=await f.post('/cancel',{turnId:expectedTurnId,clientRequestId:randomUUID(),expectedVersion:approval.json().version});
  assert.equal(cancelled.statusCode,200,cancelled.body);
  const held=await f.wait(state=>state.queuedTurn?.state==='held');
  assert.deepEqual(held.queuedTurn,{...input,state:'held'});
  assert.equal((await f.wire()).filter(item=>item.method==='session/prompt').length,1);
});

test('managed canonical navigation and history recheck the active native home',async t=>{
  const f=await setup(t);
  await f.accept(f.command(await f.read(),'codex',a));
  const done=await f.terminal(1);
  await f.restart(true);
  for(const response of [await f.get(''),await f.get('/timeline'),await f.post('/messages',f.command(done,'antigravity',b))]){
    assert.equal(response.statusCode,409,response.body);
    assert.equal(response.json().code,'CONVERSATION_SCOPE_CHANGED');
    assert.ok(!response.body.includes('CODE-79F2'));
  }
  assert.equal((await f.wire()).filter(e=>e.method==='session/prompt').length,0);
});

test('a correlated ACP prompt reply promotes a native conversation from its third page',async t=>{
  const f=await setup(t,'permission');
  const legacy=await f.postRoute('/api'+f.identity.legacyUrl+'/messages',{text:a,clientRequestId:randomUUID(),permissionMode:'ask'});
  assert.equal(legacy.statusCode,200,legacy.body);
  await f.terminal(1);
  await f.seedDirectory(75);
  f.withDb('agent-conversations.sqlite',db=>{
    for(let index=0;index<5;index++){
      const id='editor-activity-'+index,time=1_600_000_100-index;
      db.prepare('INSERT INTO chats(id,agentId,projectId,cwd,title,updatedAt,createdAt,createKey,createSig) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(id,'antigravity',f.projectId,f.work,'Independent editor '+id,new Date(time*1000).toISOString(),time-1,id,id);
    }
  });
  const list=async(query='')=>{
    const response=await f.getRoute('/api/sessions?directory=true'+query);
    assert.equal(response.statusCode,200,response.body);
    return response.json();
  };
  const walk=async(sort='updated_at')=>{
    const rows:Array<Record<string,any>>=[];
    let cursor:string|null=null,pages=0;
    do{
      const page=await list('&sortKey='+sort+(cursor?'&cursor='+encodeURIComponent(cursor):''));
      rows.push(...page.data);cursor=page.nextCursor;
      assert.ok(++pages<8);
    }while(cursor);
    return {rows,pages};
  };
  const before=await walk();
  assert.equal(before.pages,3);
  assert.equal(before.rows.at(-1)!.conversationId,f.identity.conversationId);
  assert.equal(before.rows.at(-1)!.recencyAt,100);
  for(let index=1;index<before.rows.length;index++){
    const left=before.rows[index-1],right=before.rows[index];
    assert.ok(left.recencyAt>=right.recencyAt);
    if(left.recencyAt===right.recencyAt)assert.ok(left.source+':'+left.id<right.source+':'+right.id);
  }
  const head=await list();
  const send=f.command(await f.read(),'antigravity',b);
  const {clientRequestId:_,...selection}=send;
  assert.equal((await f.post('/handoff/preview',selection)).statusCode,200);
  assert.equal((await list()).data[0].id,head.data[0].id);
  const earliest=Date.now();
  const replies=await Promise.all([f.post('/messages',send),f.post('/messages',send)]);
  assert.deepEqual(replies.map(reply=>reply.statusCode),[200,200]);
  const running=await f.wait(value=>!!value.turns.at(-1)?.permission);
  assert.equal(running.turns.at(-1)?.deliveryState,'possibly-sent');
  assert.notEqual(f.activity()?.agentId,'antigravity');
  assert.equal((await list()).data[0].id,head.data[0].id);
  const permission=running.turns.at(-1)!.permission!;
  const settledPrompt=await f.wait(value=>value.turns.at(-1)?.reply==='Waiting for checksum verification.');
  const answer=await f.post('/permissions',{turnId:running.turns.at(-1)!.id,requestId:permission.id,optionId:'once',
    clientRequestId:randomUUID(),expectedVersion:settledPrompt.version});
  assert.equal(answer.statusCode,200,answer.body);
  await f.terminal(2);
  const receipt=f.activity();
  assert.equal(receipt?.agentId,'antigravity');
  assert.equal(receipt?.turnId,running.turns.at(-1)!.id);
  assert.equal(receipt?.evidence,'dispatch-receipt');
  assert.ok(Number(receipt?.observedAt)>=earliest&&Number(receipt?.observedAt)<=Date.now());
  const after=await walk();
  assert.equal(after.pages,3);
  assert.equal(after.rows.length,81);
  assert.equal(new Set(after.rows.map(row=>row.source+':'+row.id)).size,81);
  assert.equal(after.rows[0].conversationId,f.identity.conversationId);
  assert.equal(after.rows[0].agentId,'antigravity');
  assert.equal(after.rows[0].recencyAt,Math.floor(Number(receipt?.observedAt)/1000));
  assert.equal(after.rows[0].createdAt,100);
  assert.equal((await walk('created_at')).rows.at(-1)!.conversationId,f.identity.conversationId);
  assert.deepEqual(f.activity(),receipt);
  assert.equal((await f.wire()).filter(event=>event.method==='session/prompt').length,1);
  const currentCursor=(await list()).nextCursor;
  await f.changeAccount('synthetic-user','another-live-workspace');
  assert.equal((await f.getRoute('/api/sessions?directory=true&cursor='+encodeURIComponent(currentCursor))).statusCode,400);
  const other=await list('&refresh=true');
  assert.ok(other.data.length>0);
  assert.ok(!other.data.some((row:any)=>row.conversationId===f.identity.conversationId));
  await f.changeAccount('synthetic-user');
  assert.equal((await list('&refresh=true')).data[0].conversationId,f.identity.conversationId);
  const sourceTime=Math.floor(Number(receipt?.observedAt)/1000)+60;
  await f.setSourceTime(sourceTime,sourceTime+300);
  const newerSource=(await list('&refresh=true')).data[0];
  assert.deepEqual([newerSource.conversationId,newerSource.agentId,newerSource.createdAt,newerSource.recencyAt],
    [f.identity.conversationId,'codex',100,sourceTime]);
  assert.deepEqual(f.activity(),receipt);
  await f.setSourceTime(100,sourceTime+300);
  assert.equal((await list('&refresh=true')).data[0].agentId,'antigravity');
  const visible=(await f.get('/management')).json().management;
  const hidden=await f.post('/management',{field:'hidden',value:true,expectedVersion:visible.version,clientRequestId:randomUUID()});
  assert.equal(hidden.statusCode,200,hidden.body);
  assert.ok(!(await list()).data.some((row:any)=>row.conversationId===f.identity.conversationId));
  assert.equal((await list('&includeHidden=true')).data[0].conversationId,f.identity.conversationId);
  assert.equal((await f.post('/management',{field:'archived',value:true,expectedVersion:hidden.json().management.version,clientRequestId:randomUUID()})).statusCode,200);
  const archived=(await f.get('/management')).json().management;
  assert.equal((await f.post('/management',{field:'favorite',value:true,expectedVersion:archived.version,clientRequestId:randomUUID()})).statusCode,200);
  await f.seedDirectory(0,true);
  await f.restart();
  const cached=await list('&archived=true&searchTerm=Synthetic');
  assert.deepEqual(cached.data.map((row:any)=>[row.conversationId,row.agentId,row.management.favorite]),[[f.identity.conversationId,'antigravity',true]]);
  assert.equal(cached.sources.native,'stale');
  assert.deepEqual(f.activity(),receipt);
  await f.changeAccount('synthetic-user','workspace-no-longer-authorized');
  assert.deepEqual((await list('&archived=true&searchTerm=Synthetic&refresh=true')).data,[]);
  await f.changeAccount('another-synthetic-user');
  assert.deepEqual((await list('&archived=true&searchTerm=Synthetic&refresh=true')).data,[]);
  await f.changeAccount(null);
  await f.restart();
  const unknown=await list('&archived=true&searchTerm=Synthetic&refresh=true');
  assert.deepEqual(unknown.data,[]);
  assert.equal(unknown.sources.native,'unavailable');
  await f.restart(true);
  assert.deepEqual((await list('&archived=true&searchTerm=Synthetic&refresh=true')).data,[]);
});

test('an editor-root cross-agent receipt takes part in the SQL page before pagination',async t=>{
  const f=await setup(t,'editor-root');
  const legacy=await f.postRoute('/api'+f.identity.legacyUrl+'/messages',{text:'ACP origin: retain CODE-DD03.',clientRequestId:randomUUID()});
  assert.equal(legacy.statusCode,200,legacy.body);
  await f.terminal(1);
  f.withDb('agent-conversations.sqlite',db=>{
    db.prepare('UPDATE chats SET updatedAt=?,createdAt=? WHERE id=?').run(new Date(100_000).toISOString(),100,f.identity.sourceId);
    for(let index=0;index<72;index++){
      const id='editor-newer-'+index,time=1_600_000_100-Math.floor(index/2);
      db.prepare('INSERT INTO chats(id,agentId,projectId,cwd,title,updatedAt,createdAt,createKey,createSig) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(id,'antigravity',f.projectId,f.work,'Other editor '+id,new Date(time*1000).toISOString(),time-1,id,id);
    }
  });
  const query='/api/sessions?directory=true&refresh=true';
  assert.ok(!(await f.getRoute(query)).json().data.some((row:any)=>row.conversationId===f.identity.conversationId));
  await f.accept(f.command(await f.read(),'codex','Cite the original ACP source.'));
  await f.terminal(2);
  const promoted=(await f.getRoute(query)).json().data[0];
  assert.equal(promoted.conversationId,f.identity.conversationId);
  assert.equal(promoted.agentId,'codex');
  assert.equal(promoted.createdAt,100);
});

test('a pre-activity database survives restart without inventing a timestamp or granting cold fallback',async t=>{
  const f=await setup(t);
  await f.accept(f.command(await f.read(),'codex',a));
  await f.accept(f.command(await f.terminal(1),'antigravity',b));
  await f.terminal(2);
  const state=(await f.get('/management')).json().management;
  assert.equal((await f.post('/management',{field:'archived',value:true,expectedVersion:state.version,clientRequestId:randomUUID()})).statusCode,200);
  await f.seedDirectory(0,true);
  await f.restart(false,()=>f.withDb('metadata.sqlite',db=>db.exec(`
    DROP TABLE conversation_activity;
    ALTER TABLE conversation_native_headers DROP COLUMN account;
    ALTER TABLE conversation_native_headers DROP COLUMN nativeArchived;`)));
  const query='/api/sessions?directory=true&archived=true&searchTerm=Synthetic&refresh=true';
  const unverified=await f.getRoute(query);
  assert.equal(unverified.statusCode,200,unverified.body);
  assert.deepEqual(unverified.json().data,[]);
  assert.equal(unverified.json().sources.native,'unavailable');
  await f.seedDirectory();
  const reverified=(await f.getRoute(query)).json();
  assert.equal(reverified.sources.native,'ready');
  assert.deepEqual(reverified.data.map((row:any)=>[row.conversationId,row.agentId,row.createdAt,row.recencyAt]),
    [[f.identity.conversationId,'antigravity',100,100]]);
  const adopted=f.withDb('metadata.sqlite',db=>db.prepare('SELECT account FROM conversation_native_headers WHERE conversationId=?').get(f.identity.conversationId));
  assert.equal(typeof adopted?.account,'string');
  assert.equal(f.withDb('metadata.sqlite',db=>db.prepare('SELECT COUNT(*) AS count FROM conversation_activity').get()?.count),0);
});

test('an automatic preview gives current multibyte input independent space while a legacy selection keeps its total budget',async t=>{
  const f=await setup(t);
  await f.accept(f.command(await f.read(),'codex',a));
  const done=await f.terminal(1);
  const {clientRequestId,...selection}=f.command(done,'antigravity','字'.repeat(8300));
  const response=await f.post('/handoff/preview',selection);
  assert.equal(response.statusCode,200,response.body);
  assert.ok(response.json().bytes>24*1024);
  assert.ok(response.json().historyBytes<24*1024);
  const legacy=await f.post('/handoff/preview',{...selection,handoffSelection:{requiredTurnIds:[done.turns[0].id]}});
  assert.equal(legacy.statusCode,409,legacy.body);
  assert.equal(legacy.json().code,'HANDOFF_REQUIRED_CONTENT_TOO_LARGE');
  assert.equal((await f.wire()).filter(e=>e.method==='session/prompt').length,0);
});

test('ACP frame sizing combines escaped current text, authorized attachments and selective history before write',async t=>{
  const f=await setup(t,'project-memory-attachments-budget');
  const oldText='PRIOR-SOURCE-FACT '+('历史'.repeat(2000));
  await f.accept(f.command(await f.read(),'codex',oldText));
  const source=await f.terminal(1);
  const uploadId=await f.upload('near-frame-ceiling.txt','text/plain',Buffer.alloc(agyPromptBytes-1024,120));
  const send=async(text:string)=>{
    const request={...f.command(await f.read(),'antigravity',text),attachmentIds:[uploadId]};
    await f.accept(request);
    const snapshot=await f.wait(value=>value.turns.some(turn=>turn.clientRequestId===request.clientRequestId&&['failed','completed'].includes(turn.status)));
    return snapshot.turns.find(turn=>turn.clientRequestId===request.clientRequestId)!;
  };
  const excessive=await send('Check escaped current text '+ '\\'.repeat(512));
  assert.equal(excessive.deliveryState,'not-sent');
  assert.equal(excessive.errorCode,'HANDOFF_REQUIRED_CONTENT_TOO_LARGE');
  assert.equal(excessive.handoffBudget?.limitBytes,agyPromptBytes);
  assert.ok(excessive.handoffBudget!.requiredBytes>agyPromptBytes);
  const explicit=await send('Read [turn:'+source.turns[0].id+'] and continue.');
  assert.equal(explicit.deliveryState,'not-sent');
  assert.ok(explicit.handoffBudget?.missing.some(item=>item.turnId===source.turns[0].id&&item.role==='user'));
  assert.equal((await f.wire()).filter(event=>event.method==='session/prompt').length,0);

  const sent=await send('Continue with this file.');
  assert.equal(sent.deliveryState,'received');
  assert.equal(sent.attachments?.[0].uploadId,uploadId);
  assert.ok(sent.handoff?.omitted.some(item=>item.turnId===source.turns[0].id&&item.reason==='budget'));
  const wire=(await f.wire()).filter(event=>event.method==='session/prompt');
  assert.equal(wire.length,1);
  assert.match(wire[0].prompt!,/Continue with this file\.$/);
  assert.doesNotMatch(wire[0].prompt!,/PRIOR-SOURCE-FACT/);
});

test('mixed native-root archive and restore move the one Web directory row across restart',async t=>{
  const f=await setup(t);
  await f.accept(f.command(await f.read(),'codex',a));
  await f.accept(f.command(await f.terminal(1),'antigravity',b));
  const done=await f.terminal(2);
  const list=async(archived:boolean,search='')=>{
    const response=await f.getRoute('/api/sessions?directory=true&archived='+archived+'&searchTerm='+encodeURIComponent(search));
    assert.equal(response.statusCode,200,response.body);
    return response.json().data.filter((row:{conversationId?:string})=>row.conversationId===done.conversationId);
  };
  assert.equal((await list(false)).length,1);
  const state=(await f.get('/management')).json().management;
  const command={field:'archived',value:true,expectedVersion:state.version,clientRequestId:randomUUID()};
  const archived=await f.post('/management',command);
  assert.equal(archived.statusCode,200,archived.body);
  assert.equal(archived.json().management.archived,true);
  assert.equal((await list(false)).length,0);
  assert.equal((await list(true,'Synthetic conversation')).length,1);
  assert.equal((await list(true,'absent name')).length,0);
  await f.restart();
  assert.equal((await f.get('/management')).json().management.archived,true);
  assert.equal((await f.read()).canSend,false);
  const blocked=await f.post('/messages',f.command(await f.read(),'codex',c));
  assert.equal(blocked.json().code,'CONVERSATION_ARCHIVED',blocked.body);
  assert.equal((await list(true)).length,1);
  const legacy=await f.postRoute('/api/sessions/'+f.nativeSessionId+'/unarchive',{});
  assert.equal(legacy.statusCode,200,legacy.body);
  assert.equal((await f.get('/management')).json().management.archived,false);
  assert.equal((await list(false)).length,1);
  assert.equal((await list(true)).length,0);
  assert.equal((await f.wire()).filter(e=>e.method==='thread/archive'||e.method==='thread/unarchive').length,0);
});

test('an editor-root conversation keeps its independently verified turns when the Codex scope changes',async t=>{
  const notices:Array<Record<string,unknown>>=[];
  const f=await setup(t,'editor-root',{},notices);
  await f.accept(f.command(await f.read(),'antigravity','ACP origin: retain my original note.'));
  await f.accept(f.command(await f.terminal(1),'codex',a));
  const completed=await f.terminal(2),[editor,codex]=completed.turns;
  await waitNotice(notices,'complete',editor.id);
  await waitNotice(notices,'complete',codex.id,{threadId:codex.nativeSessionId,turnId:codex.nativeTurnId});
  await f.restart(true);
  assert.deepEqual(notices.map(notice=>[notice.conversationId,notice.kind]),[
    [f.identity.conversationId,'complete'],[f.identity.conversationId,'complete'],
  ]);
  const timeline=await f.get('/timeline');
  assert.equal(timeline.statusCode,200,timeline.body);
  assert.equal(timeline.json().canSend,false);
  assert.ok(timeline.json().turns.some(turn=>turn.text==='ACP origin: retain my original note.'));
  assert.ok(!timeline.body.includes('CODE-79F2'));
  const navigation=await f.get('');
  assert.equal(navigation.statusCode,200,navigation.body);
  assert.deepEqual(navigation.json().restrictedSources,['codex']);
  for(const url of [f.path+'/management','/api/conversation-aliases/editor/'+f.identity.sourceId]){
    const response=await f.getRoute(url);
    assert.equal(response.statusCode,409,response.body);
    assert.equal(response.json().code,'CONVERSATION_SCOPE_CHANGED');
    assert.ok(!response.body.includes('CODE-79F2'));
  }
});

test('one conversation actually sends Codex → Antigravity → the original Codex thread',async t=>{
  const f=await setup(t);
  const initial=await f.read();
  const caps=await f.get('/capabilities?agentId=antigravity');
  assert.equal(caps.statusCode,200,caps.body);
  assert.deepEqual(caps.json().permissions.map((entry:any)=>entry.id),['ask','accept-edits','auto','full-access']);
  assert.equal((await f.wire()).filter(e=>['turn/start','session/prompt'].includes(e.method)).length,0);
  const first=f.command(initial,'codex',a);
  await f.accept(first);
  const firstDone=await f.terminal(1);
  const failedLimit=await f.post('/messages',f.command(firstDone,'antigravity',b,'read-only'));
  assert.equal(failedLimit.statusCode,409,failedLimit.body);
  assert.equal(failedLimit.json().code,'CONVERSATION_CAPABILITY_UNAVAILABLE');
  const second=f.command(firstDone,'antigravity',b);
  const {clientRequestId:_key,...preview}=second;
  const proof=await f.post('/handoff/preview',preview);
  assert.equal(proof.statusCode,200,proof.body);
  assert.equal(proof.json().included[0].turnId,firstDone.turns[0].id);
  assert.equal((await f.wire()).filter(e=>e.method==='session/prompt').length,0);
  await f.accept(second);
  const secondDone=await f.terminal(2);
  assert.match(secondDone.turns[1].reply,/CODE-79F2.*v0.29.7.*sha256:3f29/);
  assert.equal(secondDone.turns[1].handoff?.digest,proof.json().digest);
  assert.deepEqual(secondDone.turns[1].configured,{model:'synthetic-gemini',effort:'high',permissionMode:'native',writeScope:'unknown'});
  const third=f.command(secondDone,'codex',c);
  await f.accept(third);
  const final=await f.terminal(3);
  assert.equal(final.conversationId,f.identity.conversationId);
  assert.equal(final.projectId,f.projectId);
  assert.equal(final.bindings.length,2);
  const protectedWorkspace=await f.postRoute('/api/sessions/'+f.nativeSessionId+'/cwd',{workspaceId:f.projectId});
  assert.equal(protectedWorkspace.statusCode,409,protectedWorkspace.body);
  assert.equal(protectedWorkspace.json().code,'CONVERSATION_USE_CANONICAL_WRITER');
  assert.deepEqual(final.turns.map(turn=>[turn.agentId,turn.text]),[['codex',a],['antigravity',b],['codex',c]]);
  assert.equal(final.turns[0].nativeSessionId,f.nativeSessionId);
  assert.equal(final.turns[2].nativeSessionId,f.nativeSessionId);
  assert.match(final.turns[2].reply,/independent branch.*checksum every later build.*v0.29.7/);
  assert.ok(final.turns[2].reply.includes(final.turns[1].id));
  assert.ok(final.turns[2].handoff?.included.some(entry=>entry.turnId===final.turns[1].id&&entry.role==='assistant'));
  assert.ok(final.turns[2].handoff?.omitted.some(entry=>entry.turnId===final.turns[0].id&&entry.reason==='already-delivered'));
  const configured:TurnSettings={model:'synthetic-codex',effort:'low',permissionMode:'ask',approval:'per-item',writeScope:'workspace'};
  assert.deepEqual(final.turns[2].configured,configured);
  assert.equal(final.turns[2].actual,undefined);
  await f.accept(third);
  const wire=await f.wire();
  assert.deepEqual(wire.filter(e=>['turn/start','session/prompt'].includes(e.method)).map(e=>e.agent),['codex','antigravity','codex']);
  assert.equal(wire.filter(e=>e.method==='thread/start').length,1);
  assert.ok(wire.some(e=>e.method==='thread/resume'&&e.sessionId===f.nativeSessionId));
  const agyClose=wire.findIndex(e=>e.agent==='antigravity'&&e.method==='session/close'&&wire.indexOf(e)>wire.findIndex(r=>r.method==='session/prompt'));
  assert.equal(wire.filter(event=>event.method==='thread/settings/update').length,0);
  const returned=wire.findLastIndex(e=>e.method==='turn/start');
  assert.ok(agyClose>=0&&agyClose<returned);
});

test('an approval blocks the next agent and only accepts the scoped one-time option',async t=>{
  const f=await setup(t,'permission');
  await f.accept(f.command(await f.read(),'codex',a));
  await f.accept(f.command(await f.terminal(1),'antigravity',b));
  const pending=await f.wait(snapshot=>!!snapshot.turns.at(-1)?.permission);
  const turn=pending.turns[1];
  const options=turn.permission!.options;
  assert.deepEqual(options.map(option=>option.id),['once']);
  assert.equal(pending.canSend,false);
  const blocked=await f.post('/messages',f.command(pending,'codex',c));
  assert.equal(blocked.statusCode,409,blocked.body);
  const approval={turnId:turn.id,requestId:turn.permission!.id,expectedVersion:(await f.read()).version};
  const unsafe=await f.post('/permissions',{...approval,clientRequestId:randomUUID(),optionId:'always'});
  assert.equal(unsafe.statusCode,409,unsafe.body);
  const once={...approval,expectedVersion:(await f.read()).version,clientRequestId:randomUUID(),optionId:'once'};
  const received=await f.post('/permissions',once);
  assert.equal(received.statusCode,200,received.body);
  assert.equal(received.json<Snapshot>().actions?.at(-1)?.status,'written');
  const complete=await f.terminal(2);
  assert.doesNotMatch(JSON.stringify(complete),/private-abyss/);
  assert.equal(complete.turns[1].permissionHistory?.[0]?.request.native?.rpcId,'native-approval');
  assert.equal(complete.turns[1].permissionHistory?.[0]?.response,'written');
  const retry=await f.post('/permissions',once);
  assert.equal(retry.statusCode,200,retry.body);
  const actionRead=await f.get('/actions/'+once.clientRequestId);
  assert.equal(actionRead.statusCode,200,actionRead.body);
  assert.equal(actionRead.json().receipt.status,'written');
  assert.equal((await f.post('/permissions',{...once,clientRequestId:randomUUID()})).json().code,'CONVERSATION_ACTION_ALREADY_SUBMITTED');
  assert.equal((await f.wire()).filter(e=>e.method==='permission/answer').length,1);
});

test('Codex input writes once and native interrupt rejection permits an explicit new decision',async t=>{
  const f=await setup(t,'action-receipts');
  await f.accept(f.command(await f.read(),'codex',a));
  const pending=await f.wait(snapshot=>!!snapshot.turns[0]?.pending?.length);
  const turnId=pending.turns[0].id,requestId=pending.turns[0].pending![0].id;
  const answer={answers:{reason:{answers:['synthetic private answer']}}};
  const input={turnId,requestId,answer,expectedVersion:pending.version,clientRequestId:randomUUID()};
  const [sent,duplicate]=await Promise.all([f.post('/permissions',input),f.post('/permissions',{...input,clientRequestId:randomUUID()})]);
  assert.equal(sent.statusCode,200,sent.body);
  assert.equal(sent.json<Snapshot>().actions?.at(-1)?.status,'written');
  assert.equal(duplicate.statusCode,409,duplicate.body);
  const inputReceipt=(await f.get('/actions/'+input.clientRequestId)).json().receipt;
  assert.deepEqual(inputReceipt,{clientRequestId:input.clientRequestId,turnId,requestId,kind:'input',status:'written',evidence:'local-write'});
  assert.doesNotMatch(JSON.stringify(inputReceipt),/synthetic private/);
  const cancellation=async(clientRequestId:string)=>f.post('/cancel',{turnId,expectedVersion:(await f.read()).version,clientRequestId});
  const rejectKey=randomUUID(),acceptedKey=randomUUID();
  assert.equal((await cancellation(rejectKey)).json<Snapshot>().actions?.at(-1)?.status,'rejected');
  assert.equal((await cancellation(rejectKey)).json<Snapshot>().actions?.at(-1)?.status,'rejected');
  const accepted=await cancellation(acceptedKey);
  assert.equal(accepted.json<Snapshot>().actions?.at(-1)?.status,'accepted');
  assert.equal(accepted.json<Snapshot>().actions?.at(-1)?.evidence,'native-rpc-reply');
  assert.equal(accepted.json<Snapshot>().turns[0].status,'running');
  await f.terminal(1);
  const native=await f.wire();
  assert.equal(native.filter(entry=>entry.method==='input/answer').length,1);
  assert.equal(native.filter(entry=>entry.method==='turn/interrupt').length,2);
  await f.changeAccount('different-user');
  assert.equal((await f.get('/actions/'+acceptedKey)).statusCode,409);
});

test('interrupt after write and transport loss retains unknown and never resends on replay',async t=>{
  const f=await setup(t,'action-receipts-lost');
  await f.accept(f.command(await f.read(),'codex',a));
  const pending=await f.wait(snapshot=>!!snapshot.turns[0]?.pending?.length);
  const body={turnId:pending.turns[0].id,expectedVersion:pending.version,clientRequestId:randomUUID()};
  const outcome=await f.post('/cancel',body);
  assert.equal(outcome.statusCode,200,outcome.body);
  assert.equal(outcome.json<Snapshot>().actions?.at(-1)?.status,'unknown');
  await f.restart();
  assert.equal((await f.get('/actions/'+body.clientRequestId)).json().receipt.status,'unknown');
  assert.equal((await f.post('/cancel',body)).statusCode,200);
  assert.equal((await f.wire()).filter(entry=>entry.method==='turn/interrupt').length,1);
});

test('an ACP disconnect keeps the same request unknown and prevents an automatic retry',async t=>{
  const notices:Array<Record<string,unknown>>=[];
  const f=await setup(t,'disconnect',{},notices);
  await f.accept(f.command(await f.read(),'codex',a));
  const first=await f.terminal(1);
  const prior=f.activity();
  const lost=f.command(first,'antigravity',b);
  await f.accept(lost);
  const unknown=await f.terminal(2,'unknown');
  assert.equal(unknown.turns[1].deliveryState,'possibly-sent');
  assert.equal(unknown.canSend,false);
  await f.accept(lost);
  const next=await f.post('/messages',f.command(unknown,'codex',c));
  assert.equal(next.statusCode,409,next.body);
  assert.equal((await f.wire()).filter(e=>e.method==='session/prompt').length,1);
  assert.deepEqual(f.activity(),prior);
  await f.restart();
  await f.terminal(2,'unknown');
  assert.equal(notices.length,1);
  assert.equal(notices[0].kind,'complete');
  assert.notEqual(notices[0].roundId,unknown.turns[1].id);
});

test('an ACP protocol error without a turn observation cannot promote the conversation',async t=>{
  const f=await setup(t,'prompt-rejected');
  await f.accept(f.command(await f.read(),'codex',a));
  const first=await f.terminal(1),prior=f.activity();
  const rejected=f.command(first,'antigravity',b);
  await f.accept(rejected);
  const done=await f.wait(value=>['unknown','failed'].includes(value.turns.at(-1)?.status??''));
  assert.equal(done.turns.at(-1)!.status,'failed');
  assert.equal(done.turns.at(-1)!.deliveryState,'not-sent');
  await f.accept(rejected);
  assert.deepEqual(f.activity(),prior);
  assert.equal((await f.wire()).filter(e=>e.method==='session/prompt').length,1);
});

test('a graceful Web restart resumes the same ACP binding and retains the Codex writer proof',async t=>{
  const f=await setup(t,'resume-acp');
  await f.accept(f.command(await f.read(),'codex',a));
  const second=f.command(await f.terminal(1),'antigravity',b);
  await f.accept(second);
  const before=await f.terminal(2);
  await f.restart();
  const reopened=await f.read();
  assert.deepEqual(reopened,before);
  await f.accept(second);
  const continued='Continue from the original Antigravity session receipt.';
  await f.accept(f.command(reopened,'antigravity',continued));
  const resumed=await f.terminal(3);
  assert.equal(resumed.turns[2].nativeSessionId,before.turns[1].nativeSessionId);
  assert.equal(resumed.turns[2].handoff,undefined);
  assert.match(resumed.turns[2].reply,/Remembered CODE-79F2 and v0.29.7/);
  const ready=f.command(resumed,'codex',c);
  await f.accept(ready);
  const final=await f.terminal(4);
  assert.equal(final.turns[3].nativeSessionId,f.nativeSessionId);
  assert.deepEqual(final.bindings,before.bindings);
  const wire=await f.wire();
  assert.deepEqual(wire.filter(e=>['turn/start','session/prompt'].includes(e.method)).map(e=>e.agent),['codex','antigravity','antigravity','codex']);
  assert.deepEqual(wire.filter(e=>['session/new','session/resume'].includes(e.method)).map(e=>e.method),['session/new','session/resume']);
});

test('Codex receipt loss reconciles by native turn evidence without repeating the prompt',async t=>{
  const f=await setup(t);
  const lost=f.command(await f.read(),'codex','lose this Codex receipt');
  const earliest=Date.now();
  await f.accept(lost);
  const recovered=await f.terminal(1);
  assert.equal(recovered.turns[0].reply,'Durably written before disconnect');
  assert.equal(recovered.turns[0].nativeTurnId,'synthetic-turn-1');
  const proof=f.activity();
  assert.equal(proof?.evidence,'native-reconciliation');
  assert.equal(proof?.turnId,recovered.turns[0].id);
  assert.ok(Number(proof?.observedAt)>=earliest&&Number(proof?.observedAt)<=Date.now());
  await f.accept(lost);
  await f.read();
  assert.deepEqual(f.activity(),proof);
  assert.equal((await f.wire()).filter(e=>e.method==='turn/start').length,1);
});

test('a returning Codex writer imports a completed desktop turn and sends against that revision',async t=>{
  const f=await setup(t);
  await f.accept(f.command(await f.read(),'codex',a));
  await f.accept(f.command(await f.terminal(1),'antigravity',b));
  const draft=f.command(await f.terminal(2),'codex',c);
  await f.externalTurn();
  await f.accept(draft);
  const final=await f.terminal(4);
  const external=final.turns.find(turn=>turn.nativeTurnId==='native-external-1')!;
  assert.equal(external.source,'native');
  assert.match(external.text,/Desktop follow-up/);
  assert.equal((await f.wire()).filter(e=>e.method==='turn/start').length,2);
  assert.ok(!final.turns[3].handoff?.included.some(entry=>entry.turnId===external.id));
  assert.ok(final.turns[3].handoff?.included.some(entry=>entry.agentId==='antigravity'&&entry.role==='assistant'));
});

test('a native append during resume is recomputed before the wire send',async t=>{
  const f=await setup(t,'external-on-resume');
  await f.accept(f.command(await f.read(),'codex',a));
  await f.accept(f.command(await f.terminal(1),'antigravity',b));
  await f.accept(f.command(await f.terminal(2),'codex',c));
  const updated=await f.wait(value=>value.turns.some(turn=>turn.text===c&&turn.status==='completed'));
  const refused=updated.turns.find(turn=>turn.text===c)!;
  assert.equal(refused.deliveryState,'received');
  assert.ok(updated.turns.some(turn=>turn.nativeTurnId==='native-external-1'));
  assert.equal((await f.wire()).filter(e=>e.method==='turn/start').length,2);
});

test('refusing native close or resume prevents the return prompt while retaining the request text',async t=>{
  for(const scenario of ['close-denied','codex-resume-fails']){
    await t.test(scenario,async child=>{
      const f=await setup(child,scenario);
      await f.accept(f.command(await f.read(),'codex',a));
      await f.accept(f.command(await f.terminal(1),'antigravity',b));
      await f.accept(f.command(await f.terminal(2),'codex',c));
      const failed=await f.terminal(3,'failed');
      assert.equal(failed.turns[2].deliveryState,'not-sent');
      assert.equal(failed.turns[2].text,c);
      assert.equal((await f.wire()).filter(e=>e.method==='turn/start').length,1);
    });
  }
});

test('a registered read-only foreground agent can receive one turn without extending the route schema',async t=>{
  let prompt='';
  const sealed:ConversationDriver={
    async capabilities(){return {models:[{id:'snapshot-review',label:'Snapshot Review'}],permissions:[{
      id:'read-only',available:true,writeScope:'read-only',approval:'none',
    }]};},
    async inspect(){return {scope:'synthetic-review-host',turns:[]};},
    async validate(selection){assert.equal(selection.permissionMode,'read-only');},
    async open(){return {scope:'synthetic-review-host',nativeSessionId:'review-receipt-root'};},
    async release(){return true;},
    async run(input){
      input.events.dispatch();prompt=input.prompt;
      return {status:'completed',received:true,reply:'Verified the synthetic snapshot.',
        actual:{model:'snapshot-review',permissionMode:'read-only',writeScope:'read-only',approval:'none'}};
    },
  };
  const f=await setup(t,'normal',{'snapshot-reviewer':sealed});
  const initial=await f.read();
  const unknown=await f.post('/messages',f.command(initial,'unregistered',c));
  assert.equal(unknown.statusCode,404,unknown.body);
  const options=await f.get('/capabilities?agentId=snapshot-reviewer');
  assert.equal(options.statusCode,200,options.body);
  assert.equal(options.json().permissions[0].writeScope,'read-only');
  assert.equal(prompt,'');
  await f.accept({...f.command(initial,'snapshot-reviewer',c,'read-only'),model:'snapshot-review',effort:'low'});
  const done=await f.terminal(1);
  assert.equal(done.turns[0].agentId,'snapshot-reviewer');
  assert.equal(done.turns[0].actual?.writeScope,'read-only');
  assert.equal(prompt,c);
});

test('an existing editor conversation and its added native thread resolve to one directory row and writer',async t=>{
  const f=await setup(t,'editor-root');
  const legacy='/api'+f.identity.legacyUrl;
  const initialText='ACP origin: preserve CODE-DD03 on the independent branch.';
  const baseline=await f.postRoute(legacy+'/messages',{text:initialText,clientRequestId:randomUUID(),model:'synthetic-gemini',effort:'high'});
  assert.equal(baseline.statusCode,200,baseline.body);
  const initial=await f.wait(value=>value.turns[0]?.status==='completed');
  assert.equal(initial.turns[0].source,'legacy-web');
  assert.ok(initial.turns[0].sourceTurnId);
  assert.equal(initial.turns[0].nativeTurnId,undefined);
  const target=f.command(initial,'codex','Find the original code and cite the editor run.');
  await f.accept(target);
  const final=await f.terminal(2);
  const codex=final.bindings.find(binding=>binding.agentId==='codex')!;
  assert.match(final.turns[1].reply,/CODE-DD03/);
  assert.equal(final.projectId,f.projectId);
  assert.deepEqual(final.bindings.map(binding=>binding.agentId),['antigravity','codex']);
  const nativeAlias=await f.getRoute('/api/conversation-aliases/native/'+codex.nativeSessionId);
  assert.equal(nativeAlias.statusCode,200,nativeAlias.body);
  assert.equal(nativeAlias.json().conversationId,f.identity.conversationId);
  const directory=await f.getRoute('/api/sessions?directory=true&refresh=true');
  assert.equal(directory.statusCode,200,directory.body);
  assert.deepEqual(directory.json().data.map((row:any)=>[row.conversationId,row.agentId]),[[f.identity.conversationId,'codex']]);
  for(const url of [legacy+'/messages','/api/sessions/'+codex.nativeSessionId+'/messages']){
    const bypass=await f.postRoute(url,{text:'unauthorized legacy bypass',clientRequestId:randomUUID()});
    assert.equal(bypass.statusCode,409,bypass.body);
    assert.equal(bypass.json().code,'CONVERSATION_USE_CANONICAL_WRITER');
  }
  assert.deepEqual((await f.wire()).filter(e=>['turn/start','session/prompt'].includes(e.method)).map(e=>e.agent),['antigravity','codex']);
});

test('an editor-origin conversation waits for the legacy ACP writer to confirm closure',async t=>{
  const f=await setup(t,'editor-root-close-denied');
  const initial=await f.postRoute('/api'+f.identity.legacyUrl+'/messages',{
    text:'ACP origin: preserve CODE-DD03.',clientRequestId:randomUUID(),model:'synthetic-gemini',effort:'high',
  });
  assert.equal(initial.statusCode,200,initial.body);
  const previous=await f.terminal(1);
  const command=f.command(previous,'codex','Check the ACP source.');
  await f.accept(command);
  const failed=await f.terminal(2,'failed');
  assert.equal(failed.turns[1].deliveryState,'not-sent');
  assert.equal(failed.turns[1].text,command.text);
  await f.restart();
  await f.accept(f.command(await f.read(),'codex','Recheck the ACP source after Web restart.'));
  assert.equal((await f.terminal(3,'failed')).turns[2].deliveryState,'not-sent');
  const wire=await f.wire();
  assert.ok(wire.some(event=>event.method==='session/close'));
  assert.equal(wire.filter(event=>event.method==='turn/start').length,0);
});

test('a bookmark can start its first Codex turn before native history materializes',async t=>{
  const f=await setup(t,'editor-root-delayed-first-history');
  const source=await f.postRoute('/api'+f.identity.legacyUrl+'/messages',{
    text:'ACP origin: preserve CODE-DD03 on the independent branch.',clientRequestId:randomUUID(),
    model:'synthetic-gemini',effort:'high',
  });
  assert.equal(source.statusCode,200,source.body);
  const original=await f.terminal(1);
  assert.deepEqual(original.bindings.map(binding=>binding.agentId),['antigravity']);
  const input=f.command(original,'codex','Find the original code and cite the editor run.');
  await f.accept(input);
  const timeline=await f.wait(value=>['completed','failed','unknown'].includes(value.turns.find(turn=>turn.clientRequestId===input.clientRequestId)?.status??''));
  const turn=timeline.turns.at(-1)!;
  assert.equal(turn.status,'completed',turn.error);
  assert.match(turn.reply,/CODE-DD03/);
  assert.equal(turn.deliveryState,'received');
  assert.ok(turn.nativeTurnId);
  assert.equal((await f.wire()).filter(item=>item.method==='fixture/first-history-unavailable').length,4);
  await f.restart();
  assert.equal((await f.read()).turns.at(-1)?.nativeTurnId,turn.nativeTurnId);
  await f.accept(input);
  assert.equal((await f.wire()).filter(item=>item.method==='turn/start').length,1);
});

test('an agy session opening failure stays unsent in the unified legacy bookmark',async t=>{
  const f=await setup(t,'editor-root-session-new-denied');
  const response=await f.postRoute('/api'+f.identity.legacyUrl+'/messages',{
    text:'An instruction never sent to the native session.',clientRequestId:randomUUID(),
    model:'synthetic-gemini',effort:'high',
  });
  assert.equal(response.statusCode,200,response.body);
  const timeline=await f.terminal(1,'failed');
  const turn=timeline.turns[0];
  assert.equal(turn.deliveryState,'not-sent');
  assert.match(turn.error!,/ACP request failed/);
  assert.equal((await f.wire()).filter(item=>item.method==='session/prompt').length,0);
  f.withDb('metadata.sqlite',db=>db.prepare(
    "UPDATE conversation_turn_records SET data=json_remove(json_set(data,'$.deliveryState','received'),'$.error') WHERE id=?"
  ).run(turn.id));
  const recovered=await f.read();
  assert.equal(recovered.turns[0].deliveryState,'not-sent');
  assert.equal(recovered.turns[0].error,turn.error);
  const preview=await f.post('/handoff/preview',{agentId:'codex',expectedVersion:recovered.version,text:'Continue independently.'});
  assert.equal(preview.statusCode,200,preview.body);
  assert.equal(preview.json(),null);
});

test('Codex does not claim verified identity from an email alone',async t=>{
  const f=await setup(t,'account-unverified');
  await f.accept(f.command(await f.read(),'codex',a));
  const completed=await f.terminal(1);
  assert.equal(completed.bindings[0].identity,'unknown');
});

test('a different native user ID fences the existing Codex binding even with the same email',async t=>{
  const f=await setup(t);
  await f.accept(f.command(await f.read(),'codex',a));
  const previous=await f.terminal(1);
  assert.equal(previous.bindings[0].identity,'verified');
  await f.changeAccount('another-synthetic-user');
  for(const response of [await f.get(''),await f.get('/timeline'),await f.get('/management'),await f.getRoute('/api'+f.identity.legacyUrl)]){
    assert.equal(response.statusCode,409,response.body);
    assert.equal(response.json().code,'CONVERSATION_BINDING_CHANGED');
    assert.ok(!response.body.includes('CODE-79F2'));
  }
  const blocked=await f.post('/messages',f.command(previous,'antigravity',b));
  assert.equal(blocked.statusCode,409,blocked.body);
  assert.equal(blocked.json().code,'CONVERSATION_BINDING_CHANGED');
  const wire=await f.wire();
  assert.equal(wire.filter(event=>event.method==='turn/start').length,1);
  assert.equal(wire.filter(event=>event.method==='session/prompt').length,0);
});

test('Codex distinguishes verified thread configuration from the routing of this native turn',async t=>{
  const f=await setup(t,'settings-reroute');
  const command={...f.command(await f.read(),'codex',a),model:'synthetic-alt',effort:'high'};
  await f.accept(command);
  const turn=(await f.terminal(1)).turns[0];
  assert.equal(turn.configured?.model,command.model);
  assert.equal(turn.configured?.effort,command.effort);
  assert.equal(turn.configured?.writeScope,'workspace');
  assert.equal(turn.routedModel,'synthetic-routed');
  assert.equal(turn.actual,undefined);
  assert.deepEqual((await f.wire()).filter(event=>['thread/settings/update','turn/start'].includes(event.method)).map(event=>event.method),
    ['thread/settings/update','turn/start']);
});

test('Codex does not dispatch when thread settings do not match the selection',async t=>{
  const f=await setup(t,'settings-mismatch');
  const command={...f.command(await f.read(),'codex',a),model:'synthetic-alt',effort:'high'};
  await f.accept(command);
  const turn=(await f.terminal(1,'failed')).turns[0];
  assert.equal(turn.deliveryState,'not-sent');
  assert.equal(turn.text,command.text);
  assert.equal(turn.configured,undefined);
  assert.equal(f.activity(),undefined);
  assert.equal((await f.wire()).filter(event=>event.method==='turn/start').length,0);
});

test('a real ACP handoff receives a reviewed long Chinese scope once and retains its signed receipt across restart',async t=>{
  const f=await setup(t,'bounded-handoff');
  const long='无关中文长材料。'.repeat(1650);
  const credential='-----BEGIN PRIVATE KEY-----\nsynthetic-only';
  const prior=[a,'旧材料一：'+long,'旧材料二：'+long,credential,'近一轮产物处于等待核对状态。'];
  for(const [index,text] of prior.entries()){
    const current=index===0?await f.read():await f.terminal(index);
    await f.accept(f.command(current,'codex',text));
  }
  const source=await f.terminal(prior.length);
  assert.deepEqual(source.turns.map(turn=>turn.text),prior);
  const {clientRequestId,...input}=f.command(source,'antigravity','请按早期要求处理。 '+b);
  const local=await f.post('/handoff/preview',{...input,agentId:'codex',model:'synthetic-codex',effort:'low',permissionMode:'ask'});
  assert.equal(local.statusCode,200,local.body);
  assert.equal(local.json(),null);
  const full=await f.post('/handoff/preview',input);
  assert.equal(full.statusCode,200,full.body);
  assert.ok(full.json().omitted.some((entry:{reason:string})=>entry.reason==='restricted'));
  const oversized=await f.post('/handoff/preview',{...input,handoffSelection:{requiredTurnIds:[source.turns[1].id]}});
  assert.equal(oversized.statusCode,409,oversized.body);
  assert.equal(oversized.json().code,'HANDOFF_REQUIRED_CONTENT_TOO_LARGE');
  assert.ok(oversized.json().partial.handoffBudget.missing.some((item:{turnId:string})=>item.turnId===source.turns[1].id));
  const invalid=await f.post('/handoff/preview',{...input,handoffSelection:{requiredTurnIds:['an-unrelated-conversation-turn']}});
  assert.equal(invalid.statusCode,409,invalid.body);
  assert.equal(invalid.json().code,'HANDOFF_SELECTION_INVALID');
  const scope={...input,handoffSelection:{requiredTurnIds:[source.turns[0].id]}};
  const preview=await f.post('/handoff/preview',scope);
  assert.equal(preview.statusCode,200,preview.body);
  const old=preview.json();
  assert.ok(old.selectionDigest&&old.bytes<=24*1024);
  assert.equal(old.sourceVersion,source.version);
  assert.ok(old.omitted.some((item:{turnId:string;reason:string})=>item.turnId===source.turns[1].id&&item.reason==='budget'));
  const privateOmission=old.omitted.find((item:{turnId:string;reason:string})=>item.turnId===source.turns[3].id&&item.reason==='restricted');
  assert.ok(privateOmission);
  const {digest,reason,...fields}=privateOmission;
  assert.notEqual(digest,sha256(JSON.stringify({...fields,text:credential})));
  assert.doesNotMatch(preview.body,/PRIVATE KEY/);
  assert.equal((await f.wire()).filter(item=>item.method==='session/prompt').length,0);
  const missing=await f.post('/messages',{...scope,clientRequestId});
  assert.equal(missing.statusCode,409,missing.body);
  assert.equal(missing.json().code,'HANDOFF_DIGEST_REQUIRED');

  const project='/api/harness/v1/projects/'+f.projectId+'/memory/commands';
  const quote='keep the independent branch.';
  const candidate=await f.postRoute(project,{type:'propose',commandId:randomUUID(),expectedVersion:0,source:{
    conversationId:source.conversationId,turnId:source.turns[0].id,role:'user',quote,digest:sha256(quote),
  }});
  assert.equal(candidate.statusCode,202,candidate.body);
  const confirm=await f.postRoute(project,{type:'confirm',commandId:randomUUID(),expectedVersion:1,id:candidate.json().entry.id});
  assert.equal(confirm.statusCode,202,confirm.body);
  const stale=await f.post('/messages',{...scope,clientRequestId,handoffDigest:old.selectionDigest});
  assert.equal(stale.statusCode,409,stale.body);
  assert.equal(stale.json().code,'HANDOFF_SELECTION_CHANGED');
  const latest=(await f.post('/handoff/preview',scope)).json();
  assert.notEqual(latest.selectionDigest,old.selectionDigest);
  assert.ok(latest.memoryRevision>old.memoryRevision);
  assert.equal(latest.projectMemory.included[0].id,confirm.json().entry.id);
  const command={...scope,clientRequestId,handoffDigest:latest.selectionDigest};
  await f.accept(command);
  const received=await f.terminal(prior.length+1);
  assert.deepEqual(received.turns.slice(0,-1).map(turn=>turn.text),prior);
  const final=received.turns.at(-1)!;
  assert.equal(final.text,input.text);
  assert.match(final.reply,/CODE-79F2.*v0.29.7/);
  assert.equal(final.handoff?.selectionDigest,latest.selectionDigest);
  const [wire]= (await f.wire()).filter(item=>item.method==='session/prompt');
  assert.equal(Buffer.byteLength(wire.prompt!),latest.bytes);
  assert.equal(sha256(wire.prompt!),latest.digest);
  assert.match(wire.prompt!,/Record CODE-79F2/);
  assert.doesNotMatch(wire.prompt!,/PRIVATE KEY|旧材料一：|旧材料二：/);
  assert.ok(wire.prompt!.endsWith(input.text));
  await f.restart();
  const replay=await f.accept(command);
  assert.equal(replay.turns.at(-1)?.handoff?.selectionDigest,latest.selectionDigest);
  assert.equal((await f.wire()).filter(item=>item.method==='session/prompt').length,1);
});

test('Codex release uses native writer proof before a new same-Agent binding, preserving the old unknown and late terminal evidence',async t=>{
  let writerProved=false;
  const f=await setup(t,'recover-unknown-codex',{},undefined,()=>writerProved);
  await f.accept(f.command(await f.read(),'codex',a));
  const seed=await f.terminal(1);
  const original=f.command(seed,'codex','RECOVERY_ORIGINAL_ONLY do not reuse this old request.');
  await f.accept(original);
  const unknown=await f.terminal(2,'unknown');
  const turn=unknown.turns[1];
  const operation=(expectedVersion:number)=>({turnId:turn.id,expectedVersion,clientRequestId:randomUUID()});
  const boundaryBeforeRelease={expectedVersion:unknown.version,clientRequestId:randomUUID()};
  assert.equal((await f.post('/topic/end',boundaryBeforeRelease)).json().code,'CONVERSATION_TURN_BLOCKED');
  assert.equal((await f.post('/topic/start',{...boundaryBeforeRelease,title:'Cannot bypass the writer'})).json().code,'CONVERSATION_TURN_BLOCKED');
  const stopKey=operation(unknown.version);
  const premature=await f.post('/recovery/verify-release',stopKey);
  assert.equal(premature.statusCode,409,premature.body);
  assert.equal(premature.json().code,'CONVERSATION_RECOVERY_STOP_REQUIRED');
  const stops=await Promise.all([f.post('/recovery/stop',stopKey),f.post('/recovery/stop',stopKey)]);
  assert.deepEqual(stops.map(response=>response.statusCode),[200,200]);
  const [stopped]=stops.map(response=>response.json<Snapshot>());
  assert.deepEqual(stops[1].json().recoveryReceipt,stopped.recoveryReceipt);
  assert.equal(stopped.turns[1].deliveryState,turn.deliveryState);
  assert.equal(stopped.turns[1].text,original.text);
  assert.equal(stopped.canSend,false);
  assert.equal((await f.post('/topic/end',{expectedVersion:stopped.version,clientRequestId:randomUUID()})).json().code,'CONVERSATION_RECOVERY_RELEASE_REQUIRED');
  const blocked=await f.post('/messages',f.command(stopped,'codex','Trying before proof'));
  assert.equal(blocked.statusCode,409,blocked.body);
  assert.equal(blocked.json().code,'CONVERSATION_RECOVERY_RELEASE_REQUIRED');
  assert.equal((await f.wire()).filter(row=>row.method==='thread/unsubscribe').length,0);

  const pendingReleaseKey=operation(stopped.version);
  const pendingRelease=await f.post('/recovery/verify-release',pendingReleaseKey);
  assert.equal(pendingRelease.statusCode,200,pendingRelease.body);
  assert.equal(pendingRelease.json().recoveryReceipt.release.status,'unverified');
  assert.equal(pendingRelease.json().canSend,false);
  writerProved=true;
  const releaseKey=operation(pendingRelease.json().version);
  const released=await f.post('/recovery/verify-release',releaseKey);
  assert.equal(released.statusCode,200,released.body);
  const ready=released.json<Snapshot>();
  assert.equal(ready.recoveryReceipt?.release?.status,'verified',released.body);
  assert.equal(ready.recoveryReceipt.release.method,'codex-writer');
  assert.equal(ready.canSend,true);
  assert.deepEqual((await f.wire()).filter(row=>row.method==='thread/unsubscribe').map(row=>row.sessionId),[f.nativeSessionId]);
  assert.equal((await f.wire()).filter(row=>row.method==='turn/start').length,2);
  assert.deepEqual((await f.post('/recovery/verify-release',pendingReleaseKey)).json().recoveryReceipt,pendingRelease.json().recoveryReceipt);

  await f.restart();
  await f.accept(original);
  assert.deepEqual((await f.post('/recovery/verify-release',releaseKey)).json().recoveryReceipt,ready.recoveryReceipt);
  const fresh=f.command(await f.read(),'codex','Explicit recovery follow-up on a new native binding.');
  const {clientRequestId,...preview}=fresh;
  const forbidden=await f.post('/handoff/preview',{...preview,handoffSelection:{requiredTurnIds:[turn.id]}});
  assert.equal(forbidden.statusCode,409,forbidden.body);
  assert.equal(forbidden.json().code,'HANDOFF_SELECTION_INVALID');
  await f.accept(fresh);
  const final=await f.wait(value=>value.turns.length===3&&value.turns[2].status==='completed'&&!!value.turns[1].recovery?.lateEvidence);
  assert.equal(final.turns[1].status,'unknown');
  assert.equal(final.turns[1].deliveryState,turn.deliveryState);
  assert.equal(final.turns[1].nativeTurnId,turn.nativeTurnId);
  assert.equal(final.turns[1].recovery!.lateEvidence!.reply,'Late native result for the original Codex turn.');
  assert.notEqual(final.turns[2].nativeSessionId,final.turns[1].nativeSessionId);
  assert.equal(final.activeBindingId,final.turns[2].bindingId);
  assert.equal(final.bindings[0].retired,true);
  const nativeAlias=await f.getRoute('/api/conversation-aliases/native/'+final.turns[2].nativeSessionId);
  assert.equal(nativeAlias.statusCode,200,nativeAlias.body);
  assert.equal(nativeAlias.json().conversationId,f.identity.conversationId);
  const wire=(await f.wire()).filter(row=>row.method==='turn/start');
  assert.equal(wire.length,3);
  assert.match(wire[2].prompt!,/"role":"status".*"status":"unknown"/);
  assert.doesNotMatch(wire[2].prompt!,/RECOVERY_ORIGINAL_ONLY/);
  await f.accept(fresh);
  assert.equal((await f.wire()).filter(row=>row.method==='turn/start').length,3);
});

test('ACP recovery requires the original session close acknowledgement',async t=>{
  for(const scenario of ['disconnect','recover-unknown-acp-no-close','recover-unknown-acp-pending','recover-unknown-acp-close-denied','recover-unknown-acp']){
    await t.test(scenario,async t=>{
      const f=await setup(t,scenario);
      await f.accept(f.command(await f.read(),'codex',a));
      const seed=await f.terminal(1);
      const original=f.command(seed,'antigravity','RECOVERY_ORIGINAL_ONLY');
      await f.accept(original);
      const unknown=await f.terminal(2,'unknown');
      const turn=unknown.turns[1];
      if(scenario==='recover-unknown-acp-pending')assert.equal(turn.deliveryState,'possibly-sent');
      const operation=(expectedVersion:number)=>({turnId:turn.id,expectedVersion,clientRequestId:randomUUID()});
      const stopped=await f.post('/recovery/stop',operation(unknown.version));
      assert.equal(stopped.statusCode,200,stopped.body);
      const checked=await f.post('/recovery/verify-release',operation(stopped.json().version));
      assert.equal(checked.statusCode,200,checked.body);
      const readback=checked.json<Snapshot>();
      const success=scenario==='recover-unknown-acp';
      const release=readback.recoveryReceipt?.release;
      assert.equal(release?.status,success?'verified':'unverified',checked.body);
      const before=await f.wire();
      assert.equal(before.filter(row=>row.method==='session/prompt').length,1);
      assert.equal(before.filter(row=>row.method==='session/cancel').length,0);
      assert.equal(before.filter(row=>row.method==='session/close'&&row.sessionId===turn.nativeSessionId).length,
        scenario==='recover-unknown-acp'||scenario.endsWith('close-denied')?1:0);
      const next=f.command(readback,'antigravity','Send a different explicit recovery request.');
      if(!success){
        const rejected=await f.post('/messages',next);
        assert.equal(rejected.statusCode,409,rejected.body);
        assert.equal(rejected.json().code,'CONVERSATION_RECOVERY_RELEASE_REQUIRED');
        assert.equal((await f.wire()).filter(row=>row.method==='session/prompt').length,1);
        return;
      }
      assert.ok(release?.status==='verified'&&release.method==='acp-close');
      await f.accept(next);
      const final=await f.terminal(3);
      assert.notEqual(final.turns[2].nativeSessionId,turn.nativeSessionId);
      const sent=(await f.wire()).filter(row=>row.method==='session/prompt');
      assert.equal(sent.length,2);
      assert.doesNotMatch(sent[1].prompt!,/RECOVERY_ORIGINAL_ONLY/);
    });
  }
});
