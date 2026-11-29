import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import {SharedClientState} from '../src/server/shared-client-state.ts';
import {AccountUsage} from '../src/server/account-usage.ts';
import {ProjectCatalog} from '../src/server/project-catalog.ts';
import {MetadataStore} from '../src/server/metadata.ts';
import {Runtime} from '../src/codex/runtime.ts';
import {fileURLToPath} from 'node:url';

const deferred=()=>Object.assign(Error('sleeping'),{code:'RUNTIME_BACKGROUND_DEFERRED',statusCode:503});
const flush=async()=>{for(let n=0;n<8;n++)await new Promise(resolve=>setImmediate(resolve));};
const query={sortKey:'updated_at' as const,archived:false,includeHidden:false,searchTerm:''};
function nativeFixture(t:any){
 const runtime=new Runtime({executable:process.execPath,args:[fileURLToPath(new URL('./fixtures/runtime-server.mjs',import.meta.url))],cwd:process.cwd()});
 const db=new DatabaseSync(':memory:'),usage=new AccountUsage(runtime,db);
 t.after(async()=>{usage.close();db.close();await runtime.close();});return {runtime,usage};
}
function fixture(t:any){
 const runtime=Object.assign(new EventEmitter(),{running:true,usageReads:0,identityReads:0,lists:0,backgrounds:0,
  isRunning:()=>runtime.running,background:async<T>(fn:()=>Promise<T>)=>{runtime.backgrounds++;return fn();},
  accountIdentity:async()=>{runtime.identityReads++;if(!runtime.running)throw deferred();return {identity:'a',resetProtocol:true};},
  readAccountUsage:async()=>{if(!runtime.running)throw deferred();runtime.usageReads++;return {accountId:'a',rateLimits:{primary:{usedPercent:1}}};}});
 const db=new DatabaseSync(':memory:'),usage=new AccountUsage(runtime as any,db);
 const state=new SharedClientState(runtime as any,usage,async()=>{if(!runtime.running)throw deferred();runtime.lists++;return {data:[{id:'one'}],nextCursor:null};});
 t.after(()=>{state.close();usage.close();db.close();});return {runtime,usage,state};
}
test('zero viewers retain dirty usage and sessions without background RPC or follow-up timers',async t=>{
 t.mock.timers.enable({apis:['setTimeout','setInterval','Date'],now:1800000000000});
 const {runtime,state,usage}=fixture(t);await state.readSessions(query);await usage.read();
 runtime.emit('change',{kind:'name'});runtime.emit('accountChanged',{method:'account/rateLimits/updated'});
 for(let i=0;i<4;i++){t.mock.timers.tick(60000);await flush();}
 assert.equal(runtime.lists,1);assert.equal(runtime.usageReads,1);assert.equal(runtime.backgrounds,0);
 await state.readSessions(query);assert.equal(runtime.lists,2,'foreground restores dirty snapshot');
});
test('SSE subscribe and reconnect alone do not fetch usage or wake a sleeping runtime',async t=>{
 t.mock.timers.enable({apis:['setTimeout','setInterval','Date'],now:1800000000000});
 const {runtime,state}=fixture(t);runtime.running=false;
 const stop=state.subscribe(()=>true,()=>{});await flush();
 assert.equal(runtime.backgrounds,0);assert.equal(runtime.usageReads,0);assert.equal(runtime.identityReads,0);
 t.mock.timers.tick(180000);await flush();stop();assert.equal(runtime.backgrounds,0);
});

test('tab reconnects reuse shared usage and a manual refresh updates every viewer',async t=>{
 t.mock.timers.enable({apis:['setTimeout','setInterval','Date'],now:1800000000000});
 const {runtime,state}=fixture(t),first=await state.readUsage(),events:any[][]=[[],[]];
 for(const rows of events)state.subscribe(()=>true,(kind,data)=>{if(kind==='usage')rows.push(data);});
 t.mock.timers.tick(1000);
 for(let tab=0;tab<3;tab++)assert.deepEqual(await state.readUsage(false,true),first);
 assert.equal(runtime.usageReads,1,'reconnect-ready reads must reuse the shared snapshot');
 assert.equal(runtime.identityReads,2);
 const refreshed=await state.readUsage(true);
 assert.equal(refreshed.updatedAt,1800000001000);assert.equal(runtime.usageReads,2);
 for(const rows of events)assert.deepEqual(rows,[first,refreshed]);
 assert.deepEqual(await state.readUsage(false,true),refreshed);
 assert.deepEqual(await state.readUsage(),refreshed);assert.equal(runtime.usageReads,2);
});

test('sleeping passive sessions preserve cached rows as deferred and foreground restores them',async t=>{
 const {runtime,state}=fixture(t);const cached=await state.readSessions(query);runtime.running=false;
 const passive=await state.readSessions(query,false,true,undefined,true);
 assert.deepEqual(passive,{...cached,stale:true,deferred:true});assert.equal(passive.error,undefined);
 assert.equal(runtime.lists,1);assert.equal(runtime.backgrounds,0);
 runtime.running=true;assert.deepEqual(await state.readSessions(query),cached);assert.equal(runtime.lists,2);
 assert.deepEqual(await state.readSessions(query),cached);assert.equal(runtime.lists,2);
});

test('passive sessions during foreground cold startup do not wake runtime or replace its shared job',async t=>{
 const {runtime,usage}=fixture(t),gate=Promise.withResolvers<void>();let loads=0;runtime.running=false;
 const state=new SharedClientState(runtime as any,usage,async()=>{loads++;await gate.promise;runtime.running=true;return {data:[{id:'started'}],nextCursor:null};});t.after(()=>state.close());
 const first=state.readSessions(query);assert.equal(loads,1);
 assert.deepEqual(await state.readSessions(query,false,true,undefined,true),{deferred:true});assert.equal(runtime.backgrounds,0);assert.equal(runtime.running,false);
 const second=state.readSessions(query);gate.resolve();
 for(const result of await Promise.all([first,second]))assert.deepEqual(result,{data:[{id:'started'}],nextCursor:null});
 assert.equal(loads,1);assert.deepEqual(await state.readSessions(query),{data:[{id:'started'}],nextCursor:null});assert.equal(loads,1);
});

test('runtime deferral during passive sessions keeps cached rows and foreground refreshes once',async t=>{
 const {runtime,usage}=fixture(t);let loads=0;
 const state=new SharedClientState(runtime as any,usage,async()=>{if(++loads===2)throw deferred();return {data:[{id:`ready-${loads}`}],nextCursor:null};});t.after(()=>state.close());
 const cached=await state.readSessions(query);
 assert.deepEqual(await state.readSessions(query,true,false,undefined,true),{...cached,stale:true,deferred:true});
 assert.equal(runtime.backgrounds,1);assert.equal(loads,2);
 assert.deepEqual(await state.readSessions(query),{data:[{id:'ready-3'}],nextCursor:null});assert.equal(loads,3);
});

test('real passive sessions failures remain errors with cached rows and permit foreground recovery',async t=>{
 const {runtime,usage}=fixture(t);let loads=0;
 const state=new SharedClientState(runtime as any,usage,async()=>{if(++loads===2)throw Object.assign(Error('private upstream failure'),{code:'UPSTREAM_FAILED'});return {data:[{id:`ready-${loads}`}],nextCursor:null};});t.after(()=>state.close());
 await state.readSessions(query);await assert.rejects(state.readSessions(query,true,false,undefined,true),{code:'UPSTREAM_FAILED'});
 const stale=await state.readSessions(query,false,true,undefined,true);
 assert.equal(stale.stale,true);assert.equal(stale.deferred,undefined);assert.equal(stale.data[0].id,'ready-1');assert.equal(stale.error.code,'UPSTREAM_FAILED');assert.doesNotMatch(stale.error.message,/private/);assert.equal(loads,2);
 assert.deepEqual(await state.readSessions(query,true),{data:[{id:'ready-3'}],nextCursor:null});assert.equal(loads,3);
});

test('foreground tabs upgrade one deferred passive sessions job after the native epoch closes',async t=>{
 const {runtime,usage}=nativeFixture(t);await runtime.models();const entered=Promise.withResolvers<void>(),gate=Promise.withResolvers<void>();let loads=0;
 const state=new SharedClientState(runtime,usage,async()=>{if(++loads===1){entered.resolve();await gate.promise;}return runtime.list();});t.after(()=>state.close());
 const passive=state.readSessions(query,true,false,undefined,true);await entered.promise;assert.equal((await runtime.reclaim()).outcome,'stopped');
 const foreground=[state.readSessions(query),state.readSessions(query)];gate.resolve();assert.equal((await passive).deferred,true);
 for(const result of await Promise.all(foreground)){assert.equal(result.deferred,undefined);assert.ok(Array.isArray(result.data));}
 assert.equal(loads,2,'concurrent foreground tabs share one recovery');assert.equal(runtime.isRunning(),true);
});

test('foreground usage recovers once after joining an old passive identity read',async t=>{
 const {runtime,usage}=nativeFixture(t);await runtime.models();const entered=Promise.withResolvers<void>(),gate=Promise.withResolvers<void>();let identities=0,reads=0;
 t.mock.method(runtime,'accountIdentity',async()=>{if(++identities===1){entered.resolve();await gate.promise;}await runtime.list();return {identity:'a',resetProtocol:true};});
 t.mock.method(runtime,'readAccountUsage',async()=>{reads++;return {accountId:'a',rateLimits:{primary:{usedPercent:1}}};});
 const state=new SharedClientState(runtime,usage,async()=>({data:[],nextCursor:null}));t.after(()=>state.close());
 const passive=state.readUsage(true,true);await entered.promise;assert.equal((await runtime.reclaim()).outcome,'stopped');
 const foreground=state.readUsage();gate.resolve();assert.equal((await passive).deferred,true);
 const result=await foreground;assert.equal(result.rateLimits.primary.usedPercent,1);assert.equal(reads,1);assert.equal(runtime.isRunning(),true);
});

test('foreground catalog retries a deferred shared passive sync after sleep',async t=>{
 const {runtime}=nativeFixture(t);await runtime.models();const entered=Promise.withResolvers<void>(),gate=Promise.withResolvers<void>();let lists=0;
 t.mock.method(runtime,'listProjects',async()=>{if(++lists===1){entered.resolve();await gate.promise;}await runtime.list();return [];});
 const metadata=new MetadataStore(':memory:'),catalog=new ProjectCatalog(runtime,{list:async()=>[]} as any,metadata,()=>{});t.after(async()=>{await catalog.close();metadata.close();});
 const passive=runtime.background(()=>catalog.read(true));const expected=assert.rejects(passive,{code:'RUNTIME_BACKGROUND_DEFERRED'});
 await entered.promise;assert.equal((await runtime.reclaim()).outcome,'stopped');const foreground=catalog.read();gate.resolve();await expected;
 assert.equal((await foreground).state,'ready');assert.equal(lists,2);assert.equal(runtime.isRunning(),true);
});
test('two viewers share one passive cycle and last departure stops dirty completion follow-ups',async t=>{
 t.mock.timers.enable({apis:['setTimeout','setInterval','Date'],now:1800000000000});
 const {runtime,state,usage}=fixture(t);await state.readSessions(query);await usage.read();
 const changes:number[]=[];(state as any).setViewerListener((n:number)=>changes.push(n));
 const first=state.subscribe(()=>true,()=>{}),second=state.subscribe(()=>true,()=>{});
 t.mock.timers.tick(60000);await flush();assert.equal(runtime.usageReads,2);assert.equal(runtime.lists,2);assert.ok(runtime.backgrounds>0);
 first();t.mock.timers.tick(60000);await flush();assert.equal(runtime.usageReads,3);
 second();runtime.emit('change',{kind:'turn',patch:{turn:{status:'completed'}}});runtime.emit('accountChanged',{method:'account/rateLimits/updated'});
 t.mock.timers.tick(180000);await flush();assert.equal(runtime.usageReads,3);assert.equal(runtime.lists,3);assert.deepEqual(changes,[0,1,2,1,0]);
});
test('last viewer can leave during a read without chaining dirty retries',async t=>{
 t.mock.timers.enable({apis:['setTimeout','setInterval','Date'],now:1800000000000});
 const {runtime,usage}=fixture(t),gate=Promise.withResolvers<void>();let reads=0;
 const state=new SharedClientState(runtime as any,usage,async()=>{reads++;await gate.promise;return {data:[],nextCursor:null};});t.after(()=>state.close());
 const stop=state.subscribe(()=>true,()=>{}),pending=state.readSessions(query);await flush();stop();state.refreshSessions();gate.resolve();await pending;
 t.mock.timers.tick(180000);await flush();assert.equal(reads,1);
});
test('passive deferred usage preserves reliable identity and original successful timestamp',async t=>{
 const {runtime,usage,state}=fixture(t);const snapshot=await usage.read();runtime.running=false;
 const result=await state.readUsage(true,true);assert.equal(result.updatedAt,snapshot.updatedAt);assert.equal(result.stale,true);assert.equal(usage.snapshot()?.accountId,snapshot.accountId);
 usage.invalidate(false);assert.deepEqual(await state.readUsage(false,true),{deferred:true});assert.equal(usage.snapshot(),undefined);
});
test('catalog startup and events do not maintain without viewers; foreground still synchronizes',async t=>{
 t.mock.timers.enable({apis:['setTimeout','setInterval','Date'],now:1800000000000});
 let reads=0;const metadata=new MetadataStore(':memory:');
 const runtime:any={isRunning:()=>true,background:async(fn:any)=>fn(),projectContext:async()=>({home:'/home',epoch:'a'}),assertProjectContext:()=>{},listProjects:async()=>{reads++;return [];},list:async()=>({data:[],nextCursor:null})};
 const catalog=new ProjectCatalog(runtime,{list:async()=>[]} as any,metadata,()=>{});
 t.after(async()=>{await catalog.close();metadata.close();});catalog.start();await flush();t.mock.timers.tick(180000);await flush();assert.equal(reads,0);
 await catalog.sync();assert.equal(reads,1);catalog.setViewers(1);t.mock.timers.tick(60000);await flush();assert.equal(reads,2);
 catalog.setViewers(0);catalog.invalidate();t.mock.timers.tick(180000);await flush();assert.equal(reads,2);
});
test('last departure fences the retry after a hard invalidation and foreground can finish it',async t=>{
 const {runtime,usage}=fixture(t),gate=Promise.withResolvers<void>();let reads=0;
 const state=new SharedClientState(runtime as any,usage,async()=>{if(++reads===1)await gate.promise;return {data:[{id:'current'}],nextCursor:null};});t.after(()=>state.close());
 const stop=state.subscribe(()=>true,()=>{}),pending=state.readSessions(query,true,false,undefined,true);await flush();stop();state.invalidateSessions('name');gate.resolve();
 assert.equal((await pending).deferred,true);assert.equal(reads,1);
 assert.equal((await state.readSessions(query)).data[0].id,'current');assert.equal(reads,2);
});
test('catalog invalidation during a blocked read remains dirty until the next foreground read',async t=>{
 const gate=Promise.withResolvers<void>(),started=Promise.withResolvers<void>(),metadata=new MetadataStore(':memory:');let reads=0;
 const runtime:any={projectContext:async()=>({home:'/home',epoch:'a'}),assertProjectContext:()=>{},listProjects:async()=>{if(++reads===1){started.resolve();await gate.promise;return [{id:'p',name:'old',roots:[]}];}return [{id:'p',name:'new',roots:[]}];}};
 const catalog=new ProjectCatalog(runtime,{list:async()=>[]} as any,metadata,()=>{});t.after(async()=>{await catalog.close();metadata.close();});
 const pending=catalog.sync();await started.promise;catalog.invalidate();gate.resolve();await pending;
 assert.equal((await catalog.read()).projects[0].name,'new');assert.equal(reads,2);
});
