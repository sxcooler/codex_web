import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as wait} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {Runtime} from '../src/codex/runtime.ts';

const cwd=fileURLToPath(new URL('..',import.meta.url));
const fixture=fileURLToPath(new URL('./fixtures/runtime-server.mjs',import.meta.url));
function runtimeFixture(t:any,idleMs=60_000,mode='normal'){
 const runtime=new Runtime({executable:process.execPath,args:[fixture,mode],cwd,idleMs});
 t.after(()=>runtime.close().catch(()=>{}));return runtime;
}
async function until(check:()=>boolean){for(let i=0;i<100&&!check();i++)await wait(10);assert.ok(check());}

test('sleeping background callbacks can read cache but cannot start native work',async t=>{
 const runtime=runtimeFixture(t);
 assert.equal(runtime.isRunning(),false);
 assert.equal(await runtime.background(async()=>42),42);
 await assert.rejects(runtime.background(()=>runtime.list()),{code:'RUNTIME_BACKGROUND_DEFERRED'});
 assert.equal(runtime.isRunning(),false);
 await runtime.models();assert.equal(runtime.isRunning(),true);
});

test('passive reads and repeated idle notifications keep the original monotonic deadline',async t=>{
 const runtime=runtimeFixture(t,140);await runtime.models();
 const deadline=(runtime as any).idleDeadline;assert.equal(typeof deadline,'number');
 for(let i=0;i<3;i++){await wait(25);await runtime.background(()=>runtime.list());(runtime as any).scheduleIdle();assert.equal((runtime as any).idleDeadline,deadline);}
 await until(()=>!runtime.isRunning());
 for(let i=0;i<3;i++)await assert.rejects(runtime.background(()=>runtime.list()),{code:'RUNTIME_BACKGROUND_DEFERRED'});
 await runtime.models();assert.equal(runtime.isRunning(),true);
});

test('no viewers triggers immediate safe reclamation and no account identity invalidation',async t=>{
 const runtime=runtimeFixture(t);await runtime.models();let accountChanges=0;runtime.on('accountChanged',()=>accountChanges++);
 runtime.setViewerCount(0);await until(()=>!runtime.isRunning());assert.equal(accountChanges,0);
});

test('a route handoff keeps its native process and a sustained departure still reclaims it', async t => {
 const runtime=runtimeFixture(t);
 runtime.setViewerCount(1);
 await runtime.models();
 const pid=runtime.diagnosticState().native?.nativePid;
 runtime.setViewerCount(0);
 await wait(100);
 runtime.setViewerCount(1);
 assert.ok(runtime.isRunning());
 assert.equal(runtime.diagnosticState().native?.nativePid,pid);
 runtime.setViewerCount(0);
 const end=Date.now()+5_000;
 while(runtime.isRunning()&&Date.now()<end)await wait(25);
 assert.equal(runtime.isRunning(),false);
});

test('a returning viewer cancels unattended inspection and preserves the ordinary deadline',async t=>{
 const runtime=runtimeFixture(t);await runtime.models();const deadline=(runtime as any).idleDeadline,server=(runtime as any).server,request=server.request.bind(server),started=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();let held=false;
 t.mock.method(server,'request',async(method:string,...args:any[])=>{if(method==='thread/loaded/list'&&!held){held=true;started.resolve();await release.promise;}return request(method,...args);});
 runtime.setViewerCount(0);await started.promise;runtime.setViewerCount(1);release.resolve();
 await until(()=>!(runtime as any).reclaiming);assert.equal(runtime.isRunning(),true);assert.equal((runtime as any).idleDeadline,deadline);
});

test('unattended interruption reclaims when the terminal event arrives before the abort promise settles',{timeout:6_000},async t=>{
 const runtime=runtimeFixture(t);
 const created=await runtime.create({cwd,clientRequestId:'unattended',prompt:'hold'});
 const completion=Promise.withResolvers<string>();
 runtime.on('notification',event=>{if(event.kind==='complete')completion.resolve(event.turnId);});
 const server=(runtime as any).server,request=server.request.bind(server);
 t.mock.method(server,'request',async(method:string,...args:any[])=>{
   const result=await request(method,...args);
   if(method==='turn/interrupt')await completion.promise;
   return result;
 });
 runtime.setViewerCount(0);
 assert.equal(runtime.isRunning(),true);
 await runtime.abort(created.threadId);
 assert.equal(await completion.promise,created.turnId);
 await until(()=>!runtime.isRunning());
});

test('a naturally completed unattended task reclaims after its terminal event and keeps the result',async t=>{
 const runtime=runtimeFixture(t),internal=runtime as any,onNotification=internal.onNotification.bind(runtime);let terminal:any,completion:any;
 t.mock.method(internal,'onNotification',(message:any)=>{if(message.method==='turn/completed')terminal=message;else onNotification(message);});
 runtime.on('notification',(event:any)=>{if(event.kind==='complete')completion=event;});
 const created=await runtime.create({cwd,clientRequestId:'natural-unattended',prompt:'stream-complete'});await until(()=>!!terminal);
 runtime.setViewerCount(0);assert.equal(internal.state(created.threadId).activeTurnId,created.turnId);assert.equal(runtime.isRunning(),true);
 await runtime.background(async()=>onNotification(terminal));await until(()=>!runtime.isRunning());
 assert.equal(terminal.params.turn.status,'completed');assert.equal(terminal.params.turn.items[0].text,'final');assert.equal(completion?.turnId,created.turnId);
});

test('a passive read crossing unattended inspection is drained and rechecked without a retry delay',async t=>{
 const runtime=runtimeFixture(t);await runtime.models();const server=(runtime as any).server,request=server.request.bind(server),started=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
 t.mock.method(server,'request',async(method:string,...args:any[])=>{if(method==='thread/list'){started.resolve();await release.promise;}return request(method,...args);});
 const read=runtime.background(()=>runtime.list());await started.promise;runtime.setViewerCount(0);
 await until(()=>(runtime as any).idleWaitingForReads);assert.equal(runtime.isRunning(),true);
 release.resolve();await read;await until(()=>!runtime.isRunning());
});

test('new foreground work renews the deadline before its first native await',async t=>{
 const runtime=runtimeFixture(t);await runtime.models();const deadline=(runtime as any).idleDeadline;
 await wait(10);await runtime.list();assert.ok((runtime as any).idleDeadline>deadline);
});

test('a cached foreground model read also renews the scheduled deadline',async t=>{
 const runtime=runtimeFixture(t,140);await runtime.models();await wait(90);await runtime.models();
 await wait(75);assert.equal(runtime.isRunning(),true);await until(()=>!runtime.isRunning());
});

test('foreground cache touch renews only an existing available instance',async t=>{
 const runtime=runtimeFixture(t);runtime.touch();assert.equal(runtime.isRunning(),false);assert.equal((runtime as any).idleDeadline,undefined);
 await runtime.models();const original=(runtime as any).idleDeadline;
 await runtime.background(async()=>runtime.touch());assert.equal((runtime as any).idleDeadline,original);
 await wait(5);runtime.touch();assert.ok((runtime as any).idleDeadline>original);
 assert.equal((await runtime.reclaim()).outcome,'stopped');const stopped=(runtime as any).idleDeadline;runtime.touch();assert.equal((runtime as any).idleDeadline,stopped);assert.equal(runtime.isRunning(),false);
});

for(const status of [{type:'active',activeFlags:['waitingOnApproval']},{type:'unknown'}])test(`loaded external child ${status.type} prevents reclamation`,async t=>{
 const runtime=runtimeFixture(t);await runtime.models();
 await (runtime as any).call('fixture/native-thread',{threadId:'external-child',thread:{parentThreadId:'external-parent',turns:[{id:'live',status:'inProgress',items:[]}]},status});
 const result=await runtime.reclaim();assert.equal(result.outcome,status.type==='unknown'?'unverified':'blocked');assert.equal(runtime.isRunning(),true);
});

test('session release cannot close an untracked active native child',async t=>{
 const runtime=runtimeFixture(t),session=await runtime.create({cwd,clientRequestId:'release-with-child'});
 await (runtime as any).call('fixture/native-thread',{threadId:'external-child',thread:{parentThreadId:'external-parent',turns:[{id:'live',status:'inProgress',items:[]}]},status:{type:'active',activeFlags:[]}});
 assert.equal((await runtime.inspectRestart()).canRestart,false);
 const result=await runtime.release(session.threadId);assert.equal(result.runtimeStopped,false);assert.equal(result.handoffReady,false);assert.equal(runtime.isRunning(),true);
 (runtime as any).scheduleIdle();await until(()=>!(runtime as any).releaseQueued);assert.equal(runtime.isRunning(),true);assert.equal((runtime as any).state(session.threadId).handoffReady,false);
});

test('loaded pagination failure never closes an apparently idle native process',async t=>{
 const runtime=runtimeFixture(t,60_000,'loaded-bad-cursor');await runtime.models();
 const result=await runtime.reclaim();assert.equal(result.outcome,'unverified');assert.equal(result.inspection?.complete,false);assert.equal(runtime.isRunning(),true);
});

test('foreground admission during inspection invalidates its final close decision',async t=>{
 const runtime=runtimeFixture(t);await runtime.models();const server=(runtime as any).server,request=server.request.bind(server),started=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();let held=false;
 t.mock.method(server,'request',async(method:string,...args:any[])=>{if(method==='thread/loaded/list'&&!held){held=true;started.resolve();await release.promise;}return request(method,...args);});
 const reclaim=runtime.reclaim();await started.promise;await runtime.list();release.resolve();
 assert.equal((await reclaim).outcome,'blocked');assert.equal(runtime.isRunning(),true);
});

test('concurrent reclamation shares one shutdown and retains ownership on close failure',async t=>{
 const runtime=runtimeFixture(t);await runtime.models();const server=(runtime as any).server,shutdown=server.shutdown.bind(server);let attempts=0;
 t.mock.method(server,'shutdown',async(force:boolean)=>{attempts++;throw Error('exit unconfirmed');});
 const results=await Promise.all([runtime.reclaim(),runtime.reclaim()]);assert.ok(results.every(r=>r.outcome==='unverified'));assert.equal(attempts,1);assert.strictEqual((runtime as any).server,server);
 await assert.rejects(runtime.models(),{code:'RUNTIME_EXIT_UNCONFIRMED'});t.mock.restoreAll();await shutdown(true);
});

test('idle reclamation recovers after its slow owned child confirms exit',{timeout:12_000},async t=>{
 const runtime=runtimeFixture(t);await runtime.models();const server=(runtime as any).server,child=server.child;
 t.mock.method(child.stdin,'end',()=>child.stdin);
 assert.equal((await runtime.reclaim()).outcome,'stopped');
 assert.ok(child.exitCode!==null||child.signalCode!==null);
 assert.ok((await runtime.models()).data.length,'foreground APIs recover instead of remaining RUNTIME_UPDATING');
 assert.notStrictEqual((runtime as any).server,server);
});

test('a background chain spanning sleep and foreground recovery cannot address the new epoch',async t=>{
 const runtime=runtimeFixture(t);await runtime.models();const started=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
 const read=runtime.background(async()=>{started.resolve();await release.promise;return runtime.list();});await started.promise;
 assert.equal((await runtime.reclaim()).outcome,'stopped');await runtime.models();release.resolve();
 await assert.rejects(read,{code:'RUNTIME_BACKGROUND_DEFERRED'});assert.equal(runtime.isRunning(),true);
});
