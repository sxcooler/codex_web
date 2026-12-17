import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test, {type TestContext} from 'node:test';
import {Runtime} from '../src/codex/runtime.ts';
import {Projects} from '../src/projects.ts';
import {buildServer} from '../src/server/app.ts';
import {initializeAuth} from '../src/server/auth.ts';
import type {EditorAgent} from '../src/shared/agents.ts';
import {sessionGroups} from '../src/web/sessionGroups.ts';

type NativeRow = ReturnType<typeof nativeRow>;
const nativeRow=(id:string,time:number,cwd:string,name='Same',recencyAt:number|null=time)=>({
  id,name,cwd,createdAt:time-1,updatedAt:time-1,recencyAt,source:'cli',
});
const unavailable=()=>Object.assign(new Error('fixture source offline'),{code:'RUNTIME_UNAVAILABLE',statusCode:503});

async function fixture(t:TestContext){
  const root=await mkdtemp(join(tmpdir(),'conversation-directory-')),work=join(root,'work'),dataDir=join(root,'web');
  const cwd=join(work,'Example');
  await Promise.all([mkdir(cwd,{recursive:true}),mkdir(join(root,'sessions')),mkdir(join(root,'archived_sessions'))]);
  await initializeAuth(dataDir,'isolated-directory-password');
  const runtime=new Runtime({cwd:work,executable:process.execPath}),projects=new Projects(work);
  (runtime as any).initializeInfo={codexHome:root};
  const native:EditorAgent={id:'codex',label:'Codex',view:'native',available:async()=>true,models:async()=>({models:[]})};
  const editor:EditorAgent={id:'agy',label:'Antigravity',view:'standard',available:async()=>false,models:async()=>({models:[]})};
  const rawPages=new Map<string,{data:NativeRow[];nextCursor:string|null}>();
  const known=new Map<string,{thread:NativeRow;archived:boolean}>();
  let nativeError:Error|undefined, failEditor=false;
  const nativePages: Array<string|undefined>=[];
  const pageErrors=new Map<string,Error>();
  t.mock.method(runtime,'list',async(cursor?:string,archived=false,sortKey='updated_at',searchTerm='')=>{
    nativePages.push(cursor);
    if(nativeError)throw nativeError;
    if(pageErrors.has(cursor??''))throw pageErrors.get(cursor??'');
    const page=rawPages.get(cursor??'')??{data:[],nextCursor:null};
    return {...page,data:page.data.filter(row=>!archived&&row.name.toLowerCase().includes(searchTerm.toLowerCase())).sort((a,b)=>(sortKey==='created_at'?b.createdAt-a.createdAt:(b.recencyAt??b.createdAt)-(a.recencyAt??a.createdAt)))};
  });
  t.mock.method(runtime,'threadHeaderRead',async(id:string)=>{
    if(nativeError)throw nativeError;
    const header=known.get(id);
    if(!header)throw Object.assign(new Error('fixture missing thread'),{code:'RUNTIME_NOT_FOUND',statusCode:404});
    const path=join(root,header.archived?'archived_sessions':'sessions',id+'.jsonl');
    await writeFile(path,'Synthetic thread stub');
    return {...header.thread,path};
  });
  t.mock.method(runtime,'forkListHeader',async(id:string)=>{
    if(nativeError)throw nativeError;
    return known.get(id)??null;
  });
  const app=await buildServer({origin:'http://localhost:3000',projects,runtime,dataDir,editorAgents:[native,editor]});
  const editorDb=new DatabaseSync(join(dataDir,'agent-conversations.sqlite'));
  const metadataDb=new DatabaseSync(join(dataDir,'metadata.sqlite'));
  const original=DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype,'prepare',function(this:DatabaseSync,sql:string){
    if(failEditor&&sql.includes(' FROM chats'))throw new Error('fixture editor source offline');
    return original.call(this,sql);
  });
  t.after(async()=>{editorDb.close();metadataDb.close();await app.close();await rm(root,{recursive:true,force:true});});
  const host={host:'localhost:3000'},token=await app.inject({url:'/api/auth/session',headers:host});
  const headers={...host,origin:'http://localhost:3000','x-csrf-token':token.json().csrfToken,cookie:token.cookies[0].name+'='+token.cookies[0].value};
  const login=await app.inject({method:'POST',url:'/api/auth/login',headers,payload:{password:'isolated-directory-password'}});
  headers.cookie+='; '+login.cookies[0].name+'='+login.cookies[0].value;
  const get=(url:string,extra={})=>app.inject({url,headers:{...headers,...extra}});
  const list=async(query='',extra={})=>{
    const result=await get('/api/sessions?directory=true'+query,extra);
    assert.equal(result.statusCode,200,result.body);
    return result.json();
  };
  const post=(url:string,payload:Record<string,unknown>)=>app.inject({method:'POST',url,headers,payload});
  const project=(await projects.list())[0];
  const insert=(id:string,title:string,time:number,projectId:string|null=null)=>editorDb.prepare(
    'INSERT INTO chats(id,agentId,projectId,cwd,title,updatedAt,createKey,createSig) VALUES(?,?,?,?,?,?,?,?)',
  ).run(id,editor.id,projectId,projectId?cwd:work,title,new Date(time*1000).toISOString(),id,id);
  return {app,host,get,list,post,project,projects,work,cwd,editorDb,metadataDb,rawPages,known,insert,nativePages,pageErrors,
    setNativeError:(error?:Error)=>{nativeError=error;},setEditorOffline:(offline:boolean)=>{failEditor=offline;}};
}

test('the directory merges sources, keeps matching original IDs, and preserves unconsumed rows across pages',async t=>{
  const f=await fixture(t);
  f.insert('same','Same',200,f.project.id);
  f.insert('unbound','Solo chat',199);
  const first=Array.from({length:33},(_,i)=>nativeRow('first-'+String(i).padStart(2,'0'),250-i,f.cwd));
  f.rawPages.set('',{data:[...first,nativeRow('same',200,f.cwd)],nextCursor:'second'});
  f.rawPages.set('second',{data:[nativeRow('cross-page',200,f.cwd),nativeRow('old-native',130,f.cwd,'Old Needle')],nextCursor:null});
  f.insert('old-editor','Old Needle',120);
  const page=await f.list();
  assert.deepEqual(page.sources,{native:'ready',editor:'ready'});
  assert.deepEqual(page.data.map((row:any)=>row.id),first.slice(0,30).map(row=>row.id));
  assert.ok(page.nextCursor);
  assert.equal((await f.get('/api/sessions?directory=true&sortKey=created_at&cursor='+page.nextCursor)).statusCode,400);
  const more=await f.list('&cursor='+page.nextCursor);
  assert.deepEqual(more.data.map((row:any)=>[row.source,row.id]),[
    ['native','first-30'],['native','first-31'],['native','first-32'],
    ['editor','same'],['native','cross-page'],['native','same'],['editor','unbound'],['native','old-native'],['editor','old-editor'],
  ]);
  assert.equal(more.nextCursor,null);
  for(const row of more.data.filter((x:any)=>x.id==='same')){
    assert.equal(row.name,'Same');
    assert.equal(row.workspaceId,f.project.id);
    assert.equal(row.recencyAt,200);
    assert.equal(row.agentLabel,row.source==='native'?'Codex':'Antigravity');
    assert.equal(row.agentId,row.source==='native'?'codex':'agy');
    assert.equal(row.conversationUrl,row.source==='native'?'/sessions/same':'/agent-conversations/same');
  }
  assert.equal(more.data.find((row:any)=>row.id==='unbound').workspaceId,null);
  assert.deepEqual((await f.list('&searchTerm=needle')).data.map((row:any)=>row.id),['old-native','old-editor']);
  assert.deepEqual((await f.list('&sortKey=created_at')).data.slice(0,2).map((row:any)=>row.createdAt),[249,248]);
  assert.equal((await f.get('/api/sessions')).json().data[0].source,'cli');
  assert.equal((await f.app.inject({url:'/api/sessions?directory=true',headers:f.host})).statusCode,401);
});

test('favorites outrank recent editor rows while hidden, archived and unknown creation time remain distinct',async t=>{
  const f=await fixture(t);
  const favorite=nativeRow('favorite',20,f.cwd),hidden=nativeRow('hidden',150,f.cwd);
  const archived=nativeRow('archived',10,f.cwd);
  f.known.set('favorite',{thread:favorite,archived:false});
  f.known.set('archived',{thread:archived,archived:true});
  f.rawPages.set('',{data:[hidden],nextCursor:'second'});
  f.rawPages.set('second',{data:[favorite],nextCursor:null});
  f.insert('old-editor','Old legacy chat',220);
  for(const [id,input] of [['favorite',{favorite:true}],['hidden',{hidden:true}],['archived',{favorite:true}]] as const){
    assert.equal((await f.post('/api/sessions/'+id+'/metadata',input)).statusCode,200);
  }
  const ids=(page:any)=>page.data.map((row:any)=>row.id);
  assert.deepEqual(ids(await f.list()),['favorite','old-editor']);
  assert.deepEqual(ids(await f.list('&includeHidden=true')),['favorite','old-editor','hidden']);
  assert.deepEqual(ids(await f.list('&archived=true')),['archived']);
  const made=await f.post('/api/sessions',{agentId:'agy',projectId:f.project.id,clientRequestId:randomUUID()});
  assert.equal(made.statusCode,200,made.body);
  const id=made.json().threadId;
  const sorted=(await f.list('&sortKey=created_at')).data;
  assert.deepEqual(sorted.map((row:any)=>row.id),['favorite',id,'old-editor']);
  assert.equal(sorted[2].createdAt,null);
  assert.equal(sorted[1].createdAt,Math.trunc(Date.parse(f.editorDb.prepare('SELECT updatedAt FROM chats WHERE id=?').get(id)!.updatedAt as string)/1000));
});

test('each source keeps its known rows on refresh failure and reports recovery independently',async t=>{
  const f=await fixture(t);
  f.insert('known-editor','Editor row',100);
  f.rawPages.set('',{data:[nativeRow('known-native',200,f.cwd)],nextCursor:null});
  f.setNativeError(unavailable());
  const partial=await f.list();
  assert.deepEqual(partial.sources,{native:'unavailable',editor:'ready'});
  assert.deepEqual(partial.data.map((row:any)=>row.id),['known-editor']);
  f.setNativeError();
  assert.deepEqual((await f.list('&refresh=true')).sources,{native:'ready',editor:'ready'});
  f.setNativeError(unavailable());
  f.insert('new-editor','Live editor row',300);
  const stale=await f.list('&refresh=true');
  assert.deepEqual(stale.sources,{native:'stale',editor:'ready'});
  assert.deepEqual(stale.data.map((row:any)=>row.id),['new-editor','known-native','known-editor']);
  f.setNativeError();
  f.setEditorOffline(true);
  const editorStale=await f.list('&refresh=true');
  assert.deepEqual(editorStale.sources,{native:'ready',editor:'stale'});
  assert.deepEqual(editorStale.data.map((row:any)=>row.id),['new-editor','known-native','known-editor']);
  f.setEditorOffline(false);
  assert.deepEqual((await f.list('&refresh=true')).sources,{native:'ready',editor:'ready'});
  f.setNativeError(Object.assign(new Error('fixture forbidden'),{statusCode:403,code:'RUNTIME_FORBIDDEN'}));
  assert.equal((await f.get('/api/sessions?directory=true&refresh=true')).statusCode,403);
  assert.equal((await f.get('/api/sessions?directory=true')).statusCode,403);
  assert.equal((await f.get('/api/sessions?directory=true&cursor=bogus',{'x-codex-read-mode':'passive'})).statusCode,400);
});

test('one refresh can fail after reading part of the native list and retain already known rows',async t=>{
  const f=await fixture(t);
  f.rawPages.set('',{data:[nativeRow('first',200,f.cwd)],nextCursor:'after-first'});
  f.rawPages.set('after-first',{data:[nativeRow('second',100,f.cwd)],nextCursor:null});
  assert.deepEqual((await f.list()).data.map((row:any)=>row.id),['first','second']);
  f.pageErrors.set('after-first',unavailable());
  const failed=await f.list('&refresh=true');
  assert.equal(failed.sources.native,'stale');
  assert.deepEqual(failed.data.map((row:any)=>row.id),['first','second']);
});

test('native timestamp ties crossing the work limit continue without unstable rank or lost rows',async t=>{
  const f=await fixture(t);
  for(let i=0;i<6;i++){
    f.rawPages.set(i===0?'':'tie-page-'+i,{
      data:[nativeRow('native-'+(6-i),200,f.cwd)],
      nextCursor:i<5?'tie-page-'+(i+1):null,
    });
  }
  f.insert('old-editor','Old editor row',100);
  const first=await f.list();
  assert.deepEqual(first.data,[]);
  assert.equal(f.nativePages.length,5);
  assert.ok(first.nextCursor);
  const second=await f.list('&cursor='+first.nextCursor);
  assert.deepEqual(second.data.map((row:any)=>row.id),[
    'native-1','native-2','native-3','native-4','native-5','native-6','old-editor',
  ]);
  assert.equal(second.nextCursor,null);
});

test('a favorite outside the scanned native pages still reaches the top immediately',async t=>{
  const f=await fixture(t);
  const recent=Array.from({length:35},(_,i)=>nativeRow('recent-'+i,250-i,f.cwd));
  f.rawPages.set('',{data:recent,nextCursor:'ancient'});
  f.known.set('favorite',{thread:nativeRow('favorite',10,f.cwd),archived:false});
  const response=await f.post('/api/sessions/favorite/metadata',{favorite:true});
  assert.equal(response.statusCode,200,response.body);
  f.insert('editor','Editor row',800);
  const page=await f.list();
  assert.deepEqual(page.data.slice(0,3).map((row:any)=>row.id),['favorite','editor','recent-0']);
  assert.deepEqual(f.nativePages,[undefined]);
  f.rawPages.set('ancient',{data:[nativeRow('favorite',10,f.cwd)],nextCursor:null});
  assert.ok(!(await f.list('&cursor='+page.nextCursor)).data.some((row:any)=>row.id==='favorite'));
});

test('passive reads give editor history without waking a stopped native source',async t=>{
  const f=await fixture(t);
  f.insert('stored-editor','Stored editor row',100);
  const passive=await f.list('',{'x-codex-read-mode':'passive'});
  assert.deepEqual(passive.sources,{native:'pending',editor:'ready'});
  assert.deepEqual(passive.data.map((row:any)=>row.id),['stored-editor']);
  assert.deepEqual(f.nativePages,[]);
});

test('an editor outage keeps fetched but undisplayed editor rows in its next directory page',async t=>{
  const f=await fixture(t);
  f.rawPages.set('',{data:[nativeRow('native',300,f.cwd)],nextCursor:null});
  for(let i=0;i<35;i++)f.insert('editor-'+i,'Editor row',200-i);
  const first=await f.list();
  assert.equal(first.data.length,30);
  assert.equal(first.data.at(-1).id,'editor-28');
  f.setEditorOffline(true);
  const second=await f.list('&cursor='+first.nextCursor);
  assert.deepEqual(second.sources,{native:'ready',editor:'stale'});
  assert.deepEqual(second.data.map((row:any)=>row.id),['editor-29','editor-30']);
});

test('recent directory sorting falls back to native creation time when dialogue activity is unknown',async t=>{
  const f=await fixture(t);
  f.rawPages.set('',{data:[{...nativeRow('legacy',51,f.cwd,'Older dialogue',null),updatedAt:9000}],nextCursor:null});
  f.insert('editor','Editor dialogue',60);
  const page=await f.list();
  assert.deepEqual(page.data.map((row:any)=>[row.id,row.recencyAt]),[['editor',60],['legacy',50]]);
});

test('a stale continuation recovers native coverage and preserves the unread tail of an equal-time run',async t=>{
  const f=await fixture(t);
  f.rawPages.set('',{data:[nativeRow('head',500,f.cwd)],nextCursor:'tie-0'});
  f.pageErrors.set('tie-0',unavailable());
  for(let i=0;i<35;i++)f.insert('editor-'+i,'Editor row',250-i);
  for(let i=0;i<6;i++)f.rawPages.set('tie-'+i,{
    data:[nativeRow('native-'+(6-i),400,f.cwd)],nextCursor:i<5?'tie-'+(i+1):null,
  });
  const stale=await f.list();
  assert.equal(stale.sources.native,'stale');
  assert.ok(stale.nextCursor);
  f.pageErrors.clear();
  const resumed=await f.list('&cursor='+stale.nextCursor);
  assert.equal(resumed.sources.native,'ready');
  assert.deepEqual(resumed.data,[]);
  assert.ok(resumed.nextCursor);
  const complete=await f.list('&cursor='+resumed.nextCursor);
  assert.equal(complete.sources.native,'ready');
  assert.deepEqual(complete.data.map((row:any)=>row.id),[
    'native-1','native-2','native-3','native-4','native-5','native-6',
    'editor-29','editor-30','editor-31','editor-32','editor-33','editor-34',
  ]);
  assert.equal(complete.nextCursor,null);
});

test('a saved project path keeps precedence when the execution directory belongs to another registered workspace',async t=>{
  const f=await fixture(t),savedPath=join(f.work,'Original');
  f.rawPages.set('',{data:[nativeRow('native',100,f.cwd)],nextCursor:null});
  f.metadataDb.prepare('INSERT INTO session_meta(thread_id,project_path,last_opened_at,created_at) VALUES(?,?,?,?)').run('native',savedPath,1,1);
  const page=await f.list();
  const [group]=sessionGroups(page.data,[f.project],f.work,null);
  assert.equal(group.path,savedPath);
  assert.equal(page.data[0].workspaceId,null);
  assert.equal(page.data[0].metadata.project_path,savedPath);
  assert.equal(page.data[0].cwd,f.cwd);
});

test('a project lookup failure preserves both sources and recovers their workspace projection',async t=>{
  const f=await fixture(t);
  f.rawPages.set('',{data:[nativeRow('native',100,f.cwd)],nextCursor:null});
  f.insert('editor','Editor row',80,f.project.id);
  const listProjects=f.projects.list.bind(f.projects);
  let offline=true;
  t.mock.method(f.projects,'list',()=>{
    if(offline)throw new Error('fixture project directory unavailable');
    return listProjects();
  });
  const partial=await f.list();
  assert.deepEqual(partial.sources,{native:'stale',editor:'ready'});
  assert.deepEqual(partial.data.map((row:any)=>[row.id,row.workspaceId]),[['native',null],['editor',f.project.id]]);
  const [group]=sessionGroups(partial.data,[f.project],f.work,null);
  assert.equal(group.path,f.cwd);
  assert.deepEqual(group.items.map(row=>row.id),['native','editor']);
  offline=false;
  const recovered=await f.list('&refresh=true');
  assert.deepEqual(recovered.sources,{native:'ready',editor:'ready'});
  assert.equal(recovered.data[0].workspaceId,f.project.id);
});

test('a manual first-page refresh retries the failed continuation of that directory query',async t=>{
  const f=await fixture(t);
  const recent=Array.from({length:35},(_,i)=>nativeRow('recent-'+i,250-i,f.cwd));
  f.rawPages.set('',{data:recent,nextCursor:'after'});
  f.rawPages.set('after',{data:[nativeRow('old',100,f.cwd)],nextCursor:null});
  const head=await f.list();
  const search=await f.list('&searchTerm=Same');
  const continuation='/api/sessions?directory=true&cursor='+head.nextCursor;
  const searchContinuation='/api/sessions?directory=true&searchTerm=Same&cursor='+search.nextCursor;
  f.pageErrors.set('after',Object.assign(new Error('fixture forbidden'),{statusCode:403,code:'RUNTIME_FORBIDDEN'}));
  for(const url of [continuation,searchContinuation]){
    const denied=await f.get(url);
    assert.equal(denied.statusCode,403);
    assert.equal(denied.json().code,'RUNTIME_FORBIDDEN');
  }
  f.pageErrors.delete('after');
  assert.equal((await f.get(continuation)).statusCode,403);
  const fresh=await f.list('&refresh=true');
  assert.equal(fresh.nextCursor,head.nextCursor);
  const recovered=await f.get(continuation);
  assert.equal(recovered.statusCode,200,recovered.body);
  assert.deepEqual(recovered.json().data.map((row:any)=>row.id),['recent-30','recent-31','recent-32','recent-33','recent-34','old']);
  assert.equal((await f.get(searchContinuation)).statusCode,403);
});
