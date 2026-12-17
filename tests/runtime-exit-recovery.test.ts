import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {setTimeout as wait} from 'node:timers/promises';
import {Runtime} from '../src/codex/runtime.ts';
import {AppServer} from '../src/codex/app-server.ts';
import {Maintenance} from '../src/server/maintenance.ts';

const fixture=fileURLToPath(new URL('./fixtures/runtime-server.mjs',import.meta.url));
async function setup(t:any,start=true){
 const base=fileURLToPath(new URL('../.local/runtime-exit-tests/',import.meta.url));await mkdir(base,{recursive:true});
 const cwd=await mkdtemp(base+'/owned-');const events:any[]=[],oldHome=process.env.CODEX_HOME;
 process.env.CODEX_HOME=cwd;
 const runtime=new Runtime({executable:process.execPath,args:[fixture,'normal'],cwd,idleMs:60_000,diagnostic:event=>events.push(event)});
 t.after(async()=>{for(const release of t.exitGates??[])release();await runtime.close().catch(()=>{});if(oldHome===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=oldHome;await rm(cwd,{recursive:true,force:true});});
 if(start)await runtime.models();return {runtime,internal:runtime as any,cwd,starts:()=>events.filter(event=>event.event==='native_start').length};
}
function holdExit(t:any,server:any){
 const child=server.child,emit=child.emit.bind(child),arrived=Promise.withResolvers<void>();let close:any[]|undefined,released=false;
 t.mock.method(child,'emit',(name:string,...args:any[])=>{if(name==='close'&&!released){close=args;arrived.resolve();return true;}return emit(name,...args);});
 const release=()=>{released=true;if(close){const args=close;close=undefined;emit('close',...args);}};
 (t.exitGates??=[]).push(release);return {arrived:arrived.promise,release};
}
async function until(check:()=>boolean){for(let i=0;i<200&&!check();i++)await wait(5);assert.ok(check(),'condition should settle');}

test('late owned close after the real 5+2 deadline restores idle reads without unknown operations',{timeout:12_000},async t=>{
 const {runtime,internal,cwd,starts}=await setup(t),created=await runtime.create({cwd,clientRequestId:'idle'}),server=internal.server,gate=holdExit(t,server);
 const result=await runtime.reclaim();assert.equal(result.outcome,'unverified');await gate.arrived;
 assert.equal(starts(),1);await Promise.all([assert.rejects(runtime.list(),{statusCode:503,code:'RUNTIME_EXIT_UNCONFIRMED'}),assert.rejects(runtime.models(),{statusCode:503,code:'RUNTIME_EXIT_UNCONFIRMED'})]);
 await assert.rejects(runtime.send('previously-unopened',{text:'not dispatched',clientRequestId:'held-before-read'}),{code:'RUNTIME_EXIT_UNCONFIRMED'});
 assert.ok(!internal.state('previously-unopened').recoverOnIdle,'rejecting admission before a thread read must not create an unknown write');
 assert.equal(starts(),1);assert.equal(internal.state(created.threadId).recoverOnIdle,undefined,'a verified idle close is not an unknown write');
 const report=await runtime.inspectRestart();assert.equal(report.complete,false);assert.ok(report.blockers.includes('runtimeExit'));assert.equal(report.issues[0].code,'RUNTIME_EXIT_UNCONFIRMED');
 gate.release();await until(()=>!internal.server);
 assert.equal(starts(),1,'exit confirmation alone leaves native sleeping');assert.equal((await runtime.inspectRestart()).canRestart,true);
 await Promise.all([runtime.list(),runtime.models()]);assert.equal(starts(),2);assert.notStrictEqual(internal.server,server);
 const stats=await internal.call('fixture/stats',{});assert.equal(stats.turnStarts,0);assert.equal(stats.interrupts,0);
});

test('an unsolicited transport failure retains its owned child until close and concurrent reads wake once',async t=>{
 const {runtime,internal,starts}=await setup(t),server=internal.server,gate=holdExit(t,server);
 server.child.stdout.emit('error',Error('broken transport'));await gate.arrived;
 await Promise.all([assert.rejects(runtime.list(),{code:'RUNTIME_EXIT_UNCONFIRMED'}),assert.rejects(runtime.models(),{code:'RUNTIME_EXIT_UNCONFIRMED'})]);assert.equal(starts(),1);
 gate.release();await server.whenExited();await Promise.all([runtime.list(),runtime.models()]);assert.equal(starts(),2);
 server.emit('failure',Error('late old failure'));server.child.emit('close',0,null);assert.equal(starts(),2);assert.ok((await runtime.models()).data.length);
});

test('transport failure preserves affected unknown sessions while leaving idle sessions readable',async t=>{
 const {runtime,internal,cwd}=await setup(t),idle=await runtime.create({cwd,clientRequestId:'idle'}),active=await runtime.create({cwd,clientRequestId:'active',prompt:'hold'}),server=internal.server,gate=holdExit(t,server);
 server.child.stdout.emit('error',Error('broken transport'));await gate.arrived;gate.release();await until(()=>!internal.server);
 const report=await runtime.inspectRestart();assert.equal(report.complete,false);assert.deepEqual(report.sessions.map((session:any)=>[session.threadId,session.kind]),[[active.threadId,'unknown']]);
 assert.equal(internal.state(idle.threadId).recoverOnIdle,undefined);assert.equal(internal.state(active.threadId).recoverOnIdle,true);
 await runtime.list();assert.equal((await internal.call('fixture/stats',{})).turnStarts,0);
});

test('failed exit cleanup retries only once for concurrent foreground reads and keeps old writer ownership',async t=>{
 const {runtime,internal,cwd,starts}=await setup(t),created=await runtime.create({cwd,clientRequestId:'cleanup'}),state=internal.state(created.threadId),server=internal.server,gate=holdExit(t,server);
 const real=internal.discardWriterLease.bind(runtime),entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();let cleanups=0,fail=true;
 t.mock.method(internal,'discardWriterLease',async(value:any)=>{if(value===state){cleanups++;if(fail)throw Error('cleanup temporarily unavailable');entered.resolve();await release.promise;}return real(value);});
 const reclaim=runtime.reclaim();await gate.arrived;gate.release();assert.equal((await reclaim).outcome,'unverified');assert.equal(starts(),1);
 const report=await runtime.inspectRestart();assert.equal(report.complete,false);assert.ok(report.blockers.includes('runtimeCleanup'));assert.equal(report.issues[0].code,'RUNTIME_CLEANUP_PENDING');assert.match(report.issues[0].message,/Error: cleanup temporarily unavailable/);assert.ok(report.issues[0].message.length<=2000);
 fail=false;const reads=Promise.all([runtime.list(),runtime.models()]);await entered.promise;assert.equal(cleanups,2);assert.equal(starts(),1);release.resolve();await reads;assert.equal(starts(),2);
 const current=internal.server,newLease={close:async()=>{throw Error('new writer must not be closed');}};state.writerLease=newLease;state.writerLeaseServer=current;
 server.emit('failure',Error('stale'));server.child.emit('close',0,null);await wait(10);assert.strictEqual(state.writerLease,newLease);state.writerLease=undefined;
});

for(const intent of ['update','restart','close'])test(`late failure exit cannot release a later ${intent} stop intent`,async t=>{
 const {runtime,internal,starts}=await setup(t),server=internal.server,gate=holdExit(t,server);
 const maintenance=new Maintenance(runtime);
 if(intent==='update')await maintenance.beginMaintenance(undefined,'update');else if(intent==='restart')await runtime.prepareRestart();
 server.child.stdout.emit('error',Error('broken during maintenance'));await gate.arrived;
 const closing=intent==='close'?runtime.close():undefined;gate.release();await closing;await until(()=>!internal.server);
 await assert.rejects(runtime.list(),{code:intent==='close'?'RUNTIME_UNAVAILABLE':'RUNTIME_UPDATING'});assert.equal(starts(),1);
 if(intent==='update')assert.throws(()=>maintenance.admit({source:'codex',kind:'writing',operationId:'late'}),{code:'RUNTIME_UPDATING'});
});

test('an in-flight write becomes unknown but a blocked write has not reached native transport',async t=>{
 const {runtime,internal}=await setup(t),server=internal.server,gate=holdExit(t,server),request=server.request.bind(server),sent=Promise.withResolvers<void>();
 t.mock.method(server,'request',async(method:string,...args:any[])=>{if(method==='thread/name/set'){const result=request('fixture/ignore',...args);sent.resolve();return result;}return request(method,...args);});
 const write=assert.rejects(internal.mutation('thread/name/set',{threadId:'existing',name:'pending'}),{code:'RUNTIME_RESULT_UNKNOWN'});await sent.promise;
 server.child.stdout.emit('error',Error('transport lost'));await write;await gate.arrived;
 await assert.rejects(internal.mutation('thread/name/set',{threadId:'existing',name:'never sent'}),{code:'RUNTIME_EXIT_UNCONFIRMED'});gate.release();
});

for(const force of [false,true])test(`late exit ends only its ${force?'forced':'ordinary'} model reload and never replays interrupts`,async t=>{
 const {runtime,internal,cwd,starts}=await setup(t);
 if(force)await runtime.create({cwd,clientRequestId:'running-reload',prompt:'hold'});
 const server=internal.server,gate=holdExit(t,server),close=server.close.bind(server),request=server.request.bind(server);let interrupts=0;
 t.mock.method(server,'request',(method:string,...args:any[])=>{if(method==='turn/interrupt')interrupts++;return request(method,...args);});
 t.mock.method(server,'close',async(force:boolean)=>{void close(force).catch(()=>{});await gate.arrived;throw Error('reload exit not confirmed');});
 const report=await runtime.inspectRestart();await assert.rejects(runtime.reloadModels(force?{mode:'force',version:report.version}:{}),/reload exit not confirmed/);
 assert.equal(starts(),1);await assert.rejects(runtime.models(),{code:'RUNTIME_EXIT_UNCONFIRMED'});assert.equal(interrupts,force?1:0);
 gate.release();await until(()=>!internal.server);assert.equal((await runtime.inspectRestart()).canRestart,true);
 await Promise.all([runtime.models(),runtime.list()]);assert.equal(starts(),2);assert.equal(interrupts,force?1:0);
});

test('late startup-cleanup exit allows one fresh initialization without opening a second owned process',async t=>{
 const {runtime,internal,starts}=await setup(t,false),initialize=AppServer.prototype.initialize,close=AppServer.prototype.close;let server:any,gate:any,first=true;
 t.mock.method(AppServer.prototype,'initialize',async function(this:AppServer){const result=await initialize.call(this);if(first){first=false;server=this;gate=holdExit(t,server);throw Error('initialize result unusable');}return result;});
 t.mock.method(AppServer.prototype,'close',async function(this:AppServer,force:boolean){if(this===server){void close.call(this,force).catch(()=>{});await gate.arrived;throw Error('startup exit not confirmed');}return close.call(this,force);});
 await assert.rejects(runtime.models(),{code:'RUNTIME_UNAVAILABLE'});assert.strictEqual(internal.server,server);await assert.rejects(runtime.list(),{code:'RUNTIME_EXIT_UNCONFIRMED'});assert.equal(starts(),1);
 gate.release();await until(()=>!internal.server);await Promise.all([runtime.models(),runtime.list()]);assert.equal(starts(),2);
});

test('a cleanup failure retains the exact writer handle and retries only remaining owned cleanup',async t=>{
 const {runtime,internal,cwd,starts}=await setup(t),a=await runtime.create({cwd,clientRequestId:'writer-a'}),b=await runtime.create({cwd,clientRequestId:'writer-b'}),server=internal.server;
 let first=0,second=0,fail=true;const one={close:async()=>{first++;}},two={close:async()=>{second++;if(fail)throw Error('writer cleanup temporary failure');}};
 const left=internal.state(a.threadId),right=internal.state(b.threadId);left.writerLease=one;left.writerLeaseServer=server;right.writerLease=two;right.writerLeaseServer=server;
 t.mock.method(console,'error',()=>{});
 assert.equal((await runtime.reclaim()).outcome,'unverified');assert.strictEqual(right.writerLease,two);assert.equal(left.writerLease,undefined);assert.equal(first,1);assert.equal(second,1);
 await assert.rejects(runtime.models(),{code:'RUNTIME_CLEANUP_PENDING'});assert.equal(starts(),1);assert.equal(second,2);fail=false;
 await Promise.all([runtime.models(),runtime.list()]);assert.equal(first,1);assert.equal(second,3);assert.equal(starts(),2);assert.equal(right.writerLease,undefined);
});

test('a definite first-turn rejection leaves the created thread idle and permits the next explicit send',async t=>{
 const {runtime,internal,cwd}=await setup(t),server=internal.server,request=server.request.bind(server);let attempts=0;
 t.mock.method(server,'request',async(method:string,...args:any[])=>{if(method==='turn/start'&&attempts++===0)throw Object.assign(Error('invalid turn parameters'),{code:-32602});return request(method,...args);});
 await assert.rejects(runtime.create({cwd,clientRequestId:'rejected-first',prompt:'first'}),(error:any)=>{assert.equal(error.code,'RUNTIME_TURN_REJECTED');assert.equal(error.statusCode,400);assert.equal(error.partial.threadId,'thread-1');return true;});
 const state=internal.state('thread-1');assert.equal(state.reserved,false);assert.equal(state.waiter,undefined);assert.equal(state.completion,undefined);
 assert.equal((await runtime.snapshot('thread-1')).phase,'IDLE');
 await runtime.send('thread-1',{text:'hold',clientRequestId:'next-explicit'});assert.equal((await internal.call('fixture/stats',{})).turnStarts,1);assert.equal(attempts,2);
});

for(const outcome of ['timeout','incomplete-receipt','internal-error','server-error'])test(`an unknown first-turn ${outcome} cannot be unlocked by empty or unrelated history`,async t=>{
 const {runtime,internal,cwd}=await setup(t),server=internal.server,request=server.request.bind(server);let attempts=0;
 t.mock.method(server,'request',async(method:string,...args:any[])=>{if(method==='turn/start'){attempts++;if(outcome==='timeout')throw Error('RPC turn/start timed out; outcome is uncertain');if(outcome==='internal-error'||outcome==='server-error')throw Object.assign(Error('native execution failed'),{code:outcome==='internal-error'?-32603:-32000});return {};}return request(method,...args);});
 await assert.rejects(runtime.create({cwd,clientRequestId:'unknown-first',prompt:'first'}),(error:any)=>{assert.equal(error.code,'RUNTIME_RESULT_UNKNOWN');assert.equal(error.partial.threadId,'thread-1');return true;});
 assert.equal(internal.state('thread-1').reserved,false);
 for(const turns of [[],[{id:'unrelated',status:'completed',items:[]}],[{id:'partial',status:'completed',itemsView:'notLoaded',items:[]}]]){
  await internal.call('fixture/native-thread',{threadId:'thread-1',thread:{turns},status:{type:'idle'}});await runtime.snapshot('thread-1');await runtime.open('thread-1');
  await assert.rejects(runtime.send('thread-1',{text:'must block',clientRequestId:'blocked-'+turns.length+'-'+turns[0]?.id}),{code:'RUNTIME_THREAD_BUSY'});assert.equal(attempts,1);
 }
 const turns=[{id:'accepted-original',status:'inProgress',itemsView:'full',items:[{type:'userMessage',id:'accepted-user',clientId:'unknown-first',content:[{type:'text',text:'first'}]}]}];
 await internal.call('fixture/native-thread',{threadId:'thread-1',thread:{turns},status:{type:'active',activeFlags:[]}});await runtime.snapshot('thread-1');
 await assert.rejects(runtime.send('thread-1',{text:'still running',clientRequestId:'blocked-accepted'}),{code:'RUNTIME_THREAD_BUSY'});assert.equal(attempts,1);
 turns[0].status='completed';
 await internal.call('fixture/native-thread',{threadId:'thread-1',thread:{turns},status:{type:'idle'}});assert.equal((await runtime.snapshot('thread-1')).phase,'IDLE');
 t.mock.restoreAll();await runtime.send('thread-1',{text:'hold',clientRequestId:'after-history'});assert.equal((await internal.call('fixture/stats',{})).turnStarts,1);
});

test('an activity event before a rejected first-turn receipt remains busy until that same turn is terminal',async t=>{
 const {runtime,internal,cwd}=await setup(t),server=internal.server,request=server.request.bind(server);
 t.mock.method(server,'request',async(method:string,params:any,...args:any[])=>{if(method==='turn/start'){internal.onNotification({method:'turn/started',params:{threadId:params.threadId,turn:{id:'accepted-before-error',status:'inProgress',items:[]}}});throw Object.assign(Error('contradictory rejected receipt'),{code:-32602});}return request(method,params,...args);});
 await assert.rejects(runtime.create({cwd,clientRequestId:'event-before-error',prompt:'first'}),{code:'RUNTIME_RESULT_UNKNOWN'});
 assert.equal(internal.state('thread-1').activeTurnId,'accepted-before-error');await assert.rejects(runtime.send('thread-1',{text:'must block',clientRequestId:'blocked-event'}),{code:'RUNTIME_THREAD_BUSY'});
 await internal.call('fixture/native-thread',{threadId:'thread-1',thread:{turns:[{id:'accepted-before-error',status:'completed',items:[]}]},status:{type:'idle'}});
 assert.equal((await runtime.snapshot('thread-1')).phase,'IDLE');
});

for(const eventId of [undefined,'partial-turn','other-active-turn'])test(`an incomplete first-turn receipt retains its known ID without accepting conflicting activity: ${eventId??'no event'}`,async t=>{
 const {runtime,internal,cwd}=await setup(t),server=internal.server,request=server.request.bind(server);
 t.mock.method(server,'request',async(method:string,params:any,...args:any[])=>{if(method==='turn/start'){if(eventId)internal.onNotification({method:'turn/started',params:{threadId:params.threadId,turn:{id:eventId,status:'inProgress',items:[]}}});return {turn:{id:'partial-turn'}};}return request(method,params,...args);});
 await assert.rejects(runtime.create({cwd,clientRequestId:'partial-id',prompt:'first'}),{code:'RUNTIME_RESULT_UNKNOWN'});
 const turns=[...new Set(['partial-turn',eventId].filter(Boolean))].map(id=>({id,status:'completed',itemsView:'full',items:[]}));
 await internal.call('fixture/native-thread',{threadId:'thread-1',thread:{turns},status:{type:'idle'}});
 assert.equal((await runtime.snapshot('thread-1')).phase,eventId==='other-active-turn'?'UNKNOWN':'IDLE');
 if(eventId==='other-active-turn')await assert.rejects(runtime.send('thread-1',{text:'must block',clientRequestId:'conflicting-send'}),{code:'RUNTIME_THREAD_BUSY'});
});
