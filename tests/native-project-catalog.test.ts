import test from 'node:test';
import assert from 'node:assert/strict';
import {MetadataStore} from '../src/server/metadata.ts';
import {ProjectCatalog,rootKey} from '../src/server/project-catalog.ts';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer,get} from 'node:http';
import {mkdir} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {Runtime} from '../src/codex/runtime.ts';
import {Projects} from '../src/projects.ts';
import {initializeAuth} from '../src/server/auth.ts';
import {buildServer} from '../src/server/app.ts';

const workspace=(id:string,path='/work/'+id,name=id)=>({id,path,name});
const native=(id:string,path:string,name=id)=>({id,name,roots:[{path}]});
function fixture(workspaces=[workspace('one')],initial:any[]=[]){
  const metadata=new MetadataStore(':memory:');let rows=initial,home='/native/one',fail=false,active=0,maxActive=0;
  const calls:any[]=[];
  const runtime:any={projectContext:async()=>({home,epoch:home}),assertProjectContext:(context:any)=>{if(context.home!==home)throw Object.assign(Error('changed'),{code:'RUNTIME_SYNC_RESTARTED'});},configurationHome:async()=>home,listProjects:async()=>{if(fail)throw Error('incomplete list');return structuredClone(rows);},createProject:async(input:any)=>{
    calls.push(input);active++;maxActive=Math.max(active,maxActive);await new Promise(resolve=>setTimeout(resolve,2));active--;
    const project=native('created-'+input.name,input.roots[0].path,input.name);rows.push(project);return project;
  }};
  const projects:any={list:async()=>workspaces,resolve:async(id:string)=>{const item=workspaces.find(p=>p.id===id);if(!item)throw Error('unsafe workspace');return item;}};
  const catalog=new ProjectCatalog(runtime,projects,metadata,()=>{});
  return {catalog,metadata,calls,runtime,workspaces,setRows:(value:any[])=>rows=value,setHome:(value:string)=>home=value,setFail:(value:boolean)=>fail=value,max:()=>maxActive};
}
test('root matching reuses official names and ordered roots; same names at other roots are distinct',async()=>{
  const f=fixture([workspace('one')],[{id:'official',name:'Renamed',roots:[{path:'/outside'},{path:'/work/one'}]},native('other','/elsewhere','one')]);
  try{await f.catalog.sync();assert.equal(f.calls.length,0);assert.equal(await f.catalog.resolve('one'),'official');assert.deepEqual(f.catalog.snapshot().projects[0].roots,[{path:'/outside',workspaceId:null,available:false},{path:'/work/one',workspaceId:'one',available:true}]);
    f.workspaces.push(workspace('two','/work/two','one'));await f.catalog.sync();assert.equal(f.calls.length,1);
  }finally{f.metadata.close();}
});
test('Windows extended drive and UNC aliases normalize without collapsing different roots',()=>{
  assert.equal(rootKey('\\\\?\\C:\\Work\\Repo\\','win32'),rootKey('c:/work/repo','win32'));
  assert.equal(rootKey('\\\\?\\UNC\\HOST\\Share\\Repo','win32'),rootKey('\\\\host\\share\\repo\\','win32'));
  assert.notEqual(rootKey('C:\\Work\\A','win32'),rootKey('C:\\Work\\B','win32'));
});
test('shared sync registers at most two concurrently and merges in-flight callers',async()=>{
  const f=fixture(Array.from({length:6},(_,i)=>workspace('w'+i)));
  try{await Promise.all([f.catalog.sync(),f.catalog.sync(),f.catalog.resolve('w0')]);assert.equal(f.calls.length,6);assert.equal(f.max(),2);await f.catalog.sync();assert.equal(f.calls.length,6);}finally{f.metadata.close();}
});
test('incomplete catalog retains stale snapshot and does not create or suppress missing objects',async()=>{
  const f=fixture([workspace('one')],[native('official','/work/one')]);
  try{await f.catalog.sync();f.setFail(true);f.workspaces.push(workspace('two'));await f.catalog.sync();assert.equal(f.calls.length,0);assert.equal(f.catalog.snapshot().state,'unavailable');assert.equal(f.catalog.snapshot().projects[0].id,'official');assert.ok(f.catalog.snapshot().updatedAt);f.setFail(false);await f.catalog.sync();assert.equal(await f.catalog.resolve('one'),'official');}finally{f.metadata.close();}
});
test('official deletion persists suppression until explicit retry and isolates native homes',async()=>{
  const f=fixture([workspace('one')],[native('official','/work/one')]);
  try{await f.catalog.sync();f.setRows([]);await f.catalog.sync();assert.equal(f.catalog.snapshot().workspaces[0].status,'removed');await f.catalog.sync();assert.equal(f.calls.length,0);await assert.rejects(f.catalog.resolve('one'),/移除/);
    const restored=new ProjectCatalog(f.runtime,{list:async()=>f.workspaces,resolve:async()=>f.workspaces[0]} as any,f.metadata,()=>{});await restored.sync();assert.equal(restored.snapshot().workspaces[0].status,'removed');await restored.retry('one');assert.equal(f.calls.length,1);
    f.setHome('/native/two');f.setRows([]);await f.catalog.sync();assert.equal(f.calls.length,2);assert.notEqual(f.calls[0].idempotencyKey,f.calls[1].idempotencyKey);
  }finally{f.metadata.close();}
});
test('failed response reuses persistent idempotency key and recovered native result',async()=>{
  const f=fixture();let first=true;
  f.runtime.createProject=async(input:any)=>{f.calls.push(input);if(first){first=false;throw Error('response lost');}return native('created','/work/one');};
  try{await f.catalog.sync();assert.equal(f.catalog.snapshot().workspaces[0].status,'failed');await f.catalog.sync();assert.equal(f.calls.length,2);assert.equal(f.calls[0].idempotencyKey,f.calls[1].idempotencyKey);
    f.setRows([native('created','/work/one')]);await f.catalog.sync();assert.equal(await f.catalog.resolve('one'),'created');assert.equal(f.calls.length,2);
  }finally{f.metadata.close();}
});
test('ambiguous roots require an explicit matching identity; outside roots never become cwd',async()=>{
  const f=fixture([workspace('one')],[native('a','/work/one'),native('b','/work/one'),native('outside','/outside')]);
  try{await f.catalog.sync();assert.equal(f.calls.length,0);assert.equal(f.catalog.snapshot().workspaces[0].status,'ambiguous');await assert.rejects(f.catalog.resolve('one'),/多个/);assert.equal(await f.catalog.resolve('one','b'),'b');await assert.rejects(f.catalog.resolve('one','outside'),/目录/);await assert.rejects(f.catalog.resolve(undefined,'outside'),/目录/);}finally{f.metadata.close();}
});
test('changing native home with a failed list cannot expose another homes cached projects',async()=>{
  const f=fixture([workspace('one')],[native('official','/work/one')]);
  try{await f.catalog.sync();f.setHome('/native/other');f.setFail(true);await f.catalog.sync();assert.equal(f.catalog.snapshot().state,'unavailable');assert.deepEqual(f.catalog.snapshot().projects,[]);assert.equal(f.catalog.snapshot().updatedAt,null);}finally{f.metadata.close();}
});
test('a workspace discovered during registration is synchronized by the same shared job',async()=>{
  const f=fixture();const gate=Promise.withResolvers<void>(),started=Promise.withResolvers<void>(),create=f.runtime.createProject;
  f.runtime.createProject=async(input:any)=>{started.resolve();await gate.promise;return create(input);};
  try{const first=f.catalog.sync();await started.promise;f.workspaces.push(workspace('two'));const second=f.catalog.sync();gate.resolve();await Promise.all([first,second]);assert.equal(f.calls.length,2);assert.equal(f.catalog.snapshot().workspaces.length,2);}finally{f.metadata.close();}
});
test('native change notification during a catalog read is picked up by the next read without viewers',async()=>{
  const f=fixture(),gate=Promise.withResolvers<void>(),started=Promise.withResolvers<void>();let lists=0;
  f.runtime.listProjects=async()=>{if(++lists===1){started.resolve();await gate.promise;return [native('official','/work/one','Old')];}return [native('official','/work/one','New')];};
  try{
    const initial=f.catalog.read();await started.promise;f.catalog.invalidate();gate.resolve();
    const stale=await initial;assert.equal(stale.projects[0].name,'Old');assert.equal(stale.stale,true);assert.equal(lists,1);
    const verified=await f.catalog.read();assert.equal(verified.projects[0].name,'New');assert.equal(verified.stale,false);assert.equal(lists,2);assert.equal(f.calls.length,0);
  }finally{gate.resolve();await f.catalog.close();f.metadata.close();}
});
test('metadata mapping, suppression and idempotency persist across reopen without changing historical sessions',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'project-sync-store-')),path=join(dir,'metadata.sqlite');let store=new MetadataStore(path);
  try{const history=store.save('historical','/historical','Old'),record=store.projectSync('/home','workspace');record.native_project_id='native';record.suppressed=true;store.saveProjectSync('/home','workspace',record);store.close();store=new MetadataStore(path);assert.deepEqual(store.projectSync('/home','workspace'),record);assert.deepEqual(store.get('historical'),history);assert.notEqual(store.projectSync('/other-home','workspace').idempotency_key,record.idempotency_key);}finally{store.close();await rm(dir,{recursive:true,force:true});}
});

test('disconnecting one HTTP reader leaves the shared native job available to another reader',async()=>{
  const f=fixture(),gate=Promise.withResolvers<void>(),started=Promise.withResolvers<void>(),both=Promise.withResolvers<void>();let readers=0,lists=0;
  f.runtime.listProjects=async()=>{lists++;started.resolve();await gate.promise;return [];};
  const server=createServer(async(_request,response)=>{if(++readers===2)both.resolve();const value=await f.catalog.read();if(!response.destroyed){response.writeHead(200,{'content-type':'application/json'});response.end(JSON.stringify(value));}});
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',()=>{server.off('error',reject);resolve();});});const origin='http://127.0.0.1:'+(server.address() as any).port,controller=new AbortController();
  try{
    const read=(signal?:AbortSignal)=>new Promise<any>((resolve,reject)=>{get(origin,{signal},response=>{let body='';response.setEncoding('utf8');response.on('data',chunk=>body+=chunk);response.on('end',()=>resolve(JSON.parse(body)));response.on('error',reject);}).on('error',reject);});
    const first=read(controller.signal);await Promise.race([started.promise,first.then(()=>{throw Error('first reader ended before native job started');})]);
    const second=read();await Promise.race([both.promise,second.then(()=>{throw Error('second reader ended before both readers arrived');})]);controller.abort();await assert.rejects(first,error=>(error as Error).name==='AbortError');
    assert.equal(lists,1);assert.equal(f.calls.length,0,'one detached reader cannot restart or advance the native job');gate.resolve();
    const result=await second;assert.equal(result.state,'ready');assert.equal(result.workspaces[0].status,'synced');assert.equal(lists,1);assert.equal(f.calls.length,1);assert.ok(f.calls[0].idempotencyKey);
  }finally{gate.resolve();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await f.catalog.close();f.metadata.close();}
});

test('read recovery after a lost native creation receipt reuses persisted key and adds only one actual project',async()=>{
  const f=fixture(),accepted=new Map<string,any>();let lost=true,actual=0;
  f.runtime.createProject=async(input:any)=>{f.calls.push(input);if(!accepted.has(input.idempotencyKey)){actual++;accepted.set(input.idempotencyKey,native('accepted','/work/one'));}if(lost){lost=false;throw Error('native receipt lost');}return accepted.get(input.idempotencyKey);};
  try{
    await f.catalog.read();assert.equal(f.catalog.snapshot().workspaces[0].status,'failed');assert.equal(actual,1);
    const reopened=new ProjectCatalog(f.runtime,{list:async()=>f.workspaces,resolve:async()=>f.workspaces[0]} as any,f.metadata,()=>{});
    const result=await reopened.read();assert.equal(result.workspaces[0].status,'synced');assert.equal(f.calls.length,2);assert.equal(f.calls[0].idempotencyKey,f.calls[1].idempotencyKey);assert.equal(actual,1);
    await reopened.read();assert.equal(f.calls.length,2,'an already synchronized catalog performs no native creation');await reopened.close();
  }finally{await f.catalog.close();f.metadata.close();}
});

for(const boundary of ['list','write'] as const)test(`account change during association ${boundary} defers the pass and rereads safely`,async()=>{
  const f=fixture([workspace('one')],[native('official','/work/one')]);
  const projectContext=f.runtime.projectContext,assertProjectContext=f.runtime.assertProjectContext;
  let revision=0;
  const verifiedWrites:number[]=[];
  f.runtime.projectContext=async()=>({...await projectContext(),accountRevision:revision});
  f.runtime.assertProjectContext=(context:any)=>{
    assertProjectContext(context);
    if(context.accountRevision!==revision)throw Object.assign(Error('account changed'),{code:'RUNTIME_SYNC_RESTARTED',statusCode:503});
  };
  f.runtime.list=async(_cursor:unknown,archived:boolean)=>{
    if(boundary==='list'&&revision===0)revision++;
    return {data:archived?[]:[{id:'existing',projectId:null,cwd:'/work/one'}],nextCursor:null};
  };
  f.runtime.setThreadProject=async(_id:string,_projectId:string,{context}:any)=>{
    if(boundary==='write'&&revision===0)revision++;
    f.runtime.assertProjectContext(context);
    verifiedWrites.push(revision);
  };
  try{
    await f.catalog.maintain();
    assert.equal(f.catalog.snapshot().sessionSync?.failed??0,0);
    assert.deepEqual(verifiedWrites,[]);
    await f.catalog.maintain();
    assert.deepEqual(verifiedWrites,[1]);
    assert.deepEqual(f.catalog.snapshot().sessionSync,{pending:0,failed:0});
  }finally{await f.catalog.close();f.metadata.close();}
});

for(const scenario of ['foreground-catalog','cold','replacement','new-home','exhaustion','concurrent'] as const)test(`Codex first creation preserves the dispatch boundary with ${scenario} directory resolution`,async t=>{
  const root=await mkdtemp(join(tmpdir(),'creation-directory-')),work=join(root,'work'),dataDir=join(root,'web'),alternate=join(root,'other-home');
  await Promise.all([work,dataDir,alternate].map(path=>mkdir(path)));
  const projects=new Projects(work),project=await projects.create({name:'Creation directory',folderName:'fixture'});
  const peer=fileURLToPath(new URL('./fixtures/runtime-server.mjs',import.meta.url));
  const runtime=new Runtime({executable:process.execPath,args:[peer,'project-restart'],cwd:work,idleMs:60_000}),internal=runtime as any;
  const password='isolated-first-creation-password',origin='http://localhost:3000';
  await initializeAuth(dataDir,password);
  const app=await buildServer({dataDir,origin,runtime,projects});
  t.after(async()=>{await app.close();await rm(root,{recursive:true,force:true});});
  assert.equal(runtime.isRunning(),false);
  const csrf=await app.inject({url:'/api/auth/session',headers:{host:'localhost:3000'}});
  const headers={host:'localhost:3000',origin,'x-csrf-token':csrf.json().csrfToken,cookie:csrf.cookies.map(c=>c.name+'='+c.value).join('; ')};
  const login=await app.inject({url:'/api/auth/login',method:'POST',headers,payload:{password}});
  assert.equal(login.statusCode,200);
  headers.cookie+='; '+login.cookies.map(c=>c.name+'='+c.value).join('; ');
  const attachmentIds:string[]=[];
  if(scenario==='exhaustion'){
    const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
    const form=new FormData();form.append('file',new Blob([new Uint8Array(png)],{type:'image/png'}),'first-turn.png');
    const request=new Request(origin+'/api/uploads',{method:'POST',body:form});
    const upload=await app.inject({method:'POST',url:'/api/uploads',headers:{...headers,'content-type':request.headers.get('content-type')!},payload:Buffer.from(await request.arrayBuffer())});
    assert.equal(upload.statusCode,200,upload.body);
    attachmentIds.push(upload.json().uploadId);
  }
  const input={projectId:project.id,clientRequestId:randomUUID(),prompt:'Fixture first task.',recoverCreation:false,attachmentIds};
  const post=()=>app.inject({url:'/api/sessions',method:'POST',headers,payload:input});
  const listProjects=runtime.listProjects.bind(runtime),create=runtime.create.bind(runtime),createProject=runtime.createProject.bind(runtime);
  const keys:string[]=[];
  runtime.createProject=(...args)=>{keys.push(args[0].idempotencyKey);return createProject(...args);};
  let held=0,replace=scenario==='exhaustion'?3:scenario==='replacement'||scenario==='new-home'?1:0;
  runtime.listProjects=async(...args)=>{
    const rows=await listProjects(...args);
    assert.equal((await runtime.reclaim('manual')).outcome,'blocked');
    held++;
    return rows;
  };
  runtime.create=async(...args)=>{
    if(replace>0){
      replace--;
      assert.equal((await internal.server.request('fixture/stats',{})).turnStarts,0);
      if(scenario==='new-home')internal.options.cwd=alternate;
      await internal.shutdownServer(internal.server);
    }
    return create(...args);
  };
  if(scenario==='foreground-catalog'){
    const passive=await app.inject({url:'/api/project-catalog',headers:{...headers,'x-codex-read-mode':'passive'}});
    assert.equal(passive.json().stale,true);
    assert.equal(runtime.isRunning(),false);
    const foreground=await app.inject({url:'/api/project-catalog',headers});
    assert.equal(foreground.json().state,'ready',foreground.body);
    assert.equal(foreground.json().workspaces[0].status,'synced');
    const retry=await app.inject({url:'/api/project-catalog/'+project.id+'/retry',method:'POST',headers,payload:{}});
    assert.equal(retry.statusCode,200,retry.body);
    assert.equal(retry.json().state,'ready');
    assert.equal(retry.json().workspaces[0].status,'synced');
  }
  const responses=await Promise.all([post(),...(scenario==='concurrent'?[post()]:[])]);
  if(scenario==='exhaustion'){
    assert.equal(responses[0].statusCode,503,responses[0].body);
    assert.equal(responses[0].json().dispatch,'not-started');
    assert.equal(responses[0].json().code,'RUNTIME_PROJECT_SYNC_FAILED');
    responses.push(await post());
  }
  for(const response of responses.slice(scenario==='exhaustion'?1:0)){
    assert.equal(response.statusCode,200,response.body);
    assert.equal(response.json().threadId,responses.at(-1)!.json().threadId);
  }
  const stats=await internal.server.request('fixture/stats',{});
  assert.equal(stats.turnStarts,1);
  assert.equal(stats.lastTurn.input[0].text,input.prompt);
  if(scenario==='exhaustion')assert.deepEqual(stats.lastTurn.input.slice(1).map((item:any)=>item.type),['localImage']);
  assert.ok(held>=1);
  assert.equal(new Set(keys).size,scenario==='new-home'?2:1);
});
