import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test,{type TestContext} from 'node:test';
import {fileURLToPath} from 'node:url';
import {Runtime} from '../src/codex/runtime.ts';
import {Projects,pathKey} from '../src/projects.ts';
import {buildServer} from '../src/server/app.ts';
import {initializeAuth} from '../src/server/auth.ts';
import type {EditorAgent} from '../src/shared/agents.ts';

const origin='http://localhost:3000',host={host:'localhost:3000'},password='isolated-management-password';
const peer=fileURLToPath(new URL('./fixtures/runtime-server.mjs',import.meta.url));
const managementPeer=fileURLToPath(new URL('./fixtures/conversation-management-peer.mjs',import.meta.url));
const agents=[{id:'codex',label:'Codex',view:'native',available:async()=>true,models:async()=>({models:[]})},
  {id:'agy',label:'Antigravity',view:'standard',available:async()=>true,models:async()=>({models:[]})}] as const;

async function fixture(t:TestContext,editor:EditorAgent=agents[1]){
  const root=await mkdtemp(join(tmpdir(),'conversation-management-'));
  const work=join(root,'work'),dataDir=join(root,'web');
  await mkdir(work);
  await initializeAuth(dataDir,password);
  let app:Awaited<ReturnType<typeof buildServer>>|undefined;
  t.after(async()=>{try{await app?.close();}finally{await rm(root,{recursive:true,force:true});}});
  const open=async(home='native-a',mode='normal')=>{
    await app?.close();
    const cwd=join(root,home);
    await mkdir(cwd,{recursive:true});
    const runtime=new Runtime({executable:process.execPath,args:[mode.startsWith('management')?managementPeer:peer,mode],cwd,idleMs:60_000});
    const server=app=await buildServer({origin,projects:new Projects(work),runtime,dataDir,editorAgents:[agents[0],editor]});
    runtime.setViewerCount(1);
    const auth=await server.inject({url:'/api/auth/session',headers:host});
    const headers={...host,origin,'x-csrf-token':auth.json().csrfToken,cookie:auth.cookies.map(c=>c.name+'='+c.value).join('; ')};
    const login=await server.inject({url:'/api/auth/login',method:'POST',headers,payload:{password}});
    assert.equal(login.statusCode,200,login.body);
    headers.cookie+='; '+login.cookies.map(c=>c.name+'='+c.value).join('; ');
    const get=(url:string,extra={})=>server.inject({url,headers:{...headers,...extra}});
    const read=async(url:string,extra={})=>{const reply=await get(url,extra);assert.equal(reply.statusCode,200,reply.body);return reply.json();};
    const post=(url:string,payload:Record<string,unknown>,extra={})=>server.inject({url,method:'POST',headers:{...headers,...extra},payload});
    const rpc=async(method:string,params={})=>(await (runtime as any).getServer()).request(method,params);
    return {server,runtime,get,read,post,rpc};
  };
  const importEditors=(rows:Array<{id:string;time:number;title?:string}>)=>{
    const db=new DatabaseSync(join(dataDir,'agent-conversations.sqlite'));
    try{
      const insert=db.prepare('INSERT INTO chats(id,agentId,cwd,title,updatedAt,createdAt,createKey,createSig) VALUES(?,?,?,?,?,?,?,?)');
      for(const {id,time,title} of rows)insert.run(id,'agy',work,title??id,new Date(time*1000).toISOString(),time,id,id);
    }finally{db.close();}
  };
  return {open,importEditors,dataDir,root};
}

const newCommand=(field:'favorite'|'hidden'|'archived',value:boolean,expectedVersion:number)=>({field,value,expectedVersion,clientRequestId:randomUUID()});
const defaults={favorite:false,hidden:false,archived:false,version:0};
const directory='/api/sessions?directory=true&refresh=true';

test('management revisions and receipts belong to the Web ID and survive an isolated Web restart',async t=>{
  const f=await fixture(t),web=await f.open();
  f.importEditors([{id:'twin',time:1}]);
  await web.rpc('fixture/native-thread',{threadId:'twin',status:{type:'notLoaded'}});
  const native=await web.read('/api/conversation-aliases/native/twin');
  const editor=await web.read('/api/conversation-aliases/editor/twin');
  const api='/api'+editor.conversationUrl+'/management';
  assert.equal((await web.server.inject({url:api,headers:host})).statusCode,401);
  assert.deepEqual((await web.read(api)).management,defaults);
  const command=newCommand('favorite',true,0);
  const favorite=await web.post(api,command);
  assert.equal(favorite.statusCode,200,favorite.body);
  assert.deepEqual(favorite.json(),{status:'applied',management:{...defaults,favorite:true,version:1}});
  assert.deepEqual((await web.read('/api'+native.conversationUrl+'/management')).management,defaults);
  const stale=await web.post(api,newCommand('hidden',true,0));
  assert.equal(stale.statusCode,409,stale.body);
  assert.equal(stale.json().code,'CONVERSATION_VERSION_CONFLICT');
  assert.equal(stale.json().management.version,1);
  const invalid=await web.post(api,{...newCommand('hidden',true,1),value:'true'});
  assert.equal(invalid.statusCode,400,invalid.body);
  const archived=await web.post(api,newCommand('archived',true,1));
  assert.equal(archived.statusCode,200,archived.body);
  const beforeRestart=await web.read('/api/agent-conversations/twin');
  assert.equal(beforeRestart.archived,true);
  const restarted=await f.open();
  assert.deepEqual((await restarted.read(api)).management,{...defaults,favorite:true,archived:true,version:2});
  assert.deepEqual((await restarted.post(api,command)).json(),favorite.json());
  const legacy='/api/agent-conversations/twin';
  assert.deepEqual((await restarted.read(legacy)).turns,beforeRestart.turns);
  const blocked=await restarted.post(legacy+'/messages',{text:'archive must block this',clientRequestId:randomUUID()});
  assert.equal(blocked.statusCode,409,blocked.body);
  assert.equal(blocked.json().code,'CONVERSATION_ARCHIVED');
  const restored=await restarted.post(api,newCommand('archived',false,2));
  assert.equal(restored.statusCode,200,restored.body);
  assert.equal(restored.json().management.archived,false);
  assert.equal(restarted.runtime.isRunning(),false);
});

test('editor management gates and favorite rank run before the search cursor and limit',async t=>{
  const f=await fixture(t),web=await f.open();
  f.importEditors(Array.from({length:75},(_,index)=>({id:'editor-'+String(index).padStart(2,'0'),time:index+1,title:'search result '+index})));
  const change=async(id:string,field:'favorite'|'hidden'|'archived')=>{
    const {conversationUrl}=await web.read('/api/conversation-aliases/editor/'+id);
    const reply=await web.post('/api'+conversationUrl+'/management',newCommand(field,true,0));
    assert.equal(reply.statusCode,200,reply.body);
  };
  await change('editor-00','favorite');
  await change('editor-01','favorite');
  await change('editor-74','hidden');
  await change('editor-73','archived');
  const query=directory+'&searchTerm=search';
  const first=await web.read(query);
  assert.deepEqual(first.data.slice(0,3).map((row:{id:string})=>row.id),['editor-01','editor-00','editor-72']);
  assert.equal(first.data[0].management.favorite,true);
  assert.equal(first.data.length,30);
  const ids=first.data.map((row:{id:string})=>row.id);
  let cursor=first.nextCursor;
  while(cursor){
    const page=await web.read(query+'&cursor='+encodeURIComponent(cursor));
    ids.push(...page.data.map((row:{id:string})=>row.id));
    cursor=page.nextCursor;
  }
  assert.equal(ids.length,73);
  assert.equal(new Set(ids).size,73);
  assert.ok(!ids.includes('editor-74')&&!ids.includes('editor-73'));
  assert.equal((await web.read(query+'&includeHidden=true')).data[2].id,'editor-74');
  assert.deepEqual((await web.read(query+'&archived=true')).data.map((row:{id:string})=>row.id),['editor-73']);
});

test('verified legacy Codex flags share the management revision and an old deep favorite is in the first page',async t=>{
  const f=await fixture(t),web=await f.open('native-a','management');
  const threadId='deep-favorite';
  await web.rpc('fixture/management-thread',{threadId,time:1});
  for(let i=0;i<45;i++)await web.rpc('fixture/management-thread',{threadId:'recent-'+i,time:100+i});
  const binding=await web.read('/api/conversation-aliases/native/'+threadId);
  const proof={'x-web-conversation':binding.conversationId};
  const url='/api'+binding.conversationUrl+'/management';
  const legacy='/api/sessions/'+threadId+'/metadata';
  const metadata=new DatabaseSync(join(f.dataDir,'metadata.sqlite'));
  try{
    const flags=metadata.prepare('INSERT INTO session_meta(thread_id,last_opened_at,created_at,favorite,hidden) VALUES(?,0,0,1,?)');
    flags.run('web:'+binding.conversationId,0);
    flags.run(threadId,1);
  }finally{metadata.close();}
  assert.deepEqual((await web.read(url)).management,{...defaults,favorite:true});
  const first=await web.read(directory);
  assert.equal(first.data[0].id,threadId);
  assert.equal(first.data[0].management.favorite,true);
  const cursor=first.nextCursor;
  assert.ok(cursor);
  const hidden=await web.post(legacy,{hidden:true},proof);
  assert.equal(hidden.statusCode,200,hidden.body);
  assert.deepEqual((await web.read(url)).management,{...defaults,favorite:true,hidden:true,version:1});
  const unfavorite=await web.post(url,newCommand('favorite',false,1));
  assert.equal(unfavorite.statusCode,200,unfavorite.body);
  assert.equal((await web.get(directory+'&cursor='+encodeURIComponent(cursor))).statusCode,400);
  const legacyView=await web.read('/api/sessions/'+threadId,proof);
  assert.equal(legacyView.metadata.favorite,false);
  assert.equal((await web.read('/api/sessions/'+threadId)).metadata.favorite,false);
  const restarted=await f.open('native-a','management');
  assert.equal(restarted.runtime.isRunning(),false);
  const oldArchive=await restarted.post('/api/sessions/'+threadId+'/archive',{});
  assert.equal(oldArchive.statusCode,200,oldArchive.body);
  assert.deepEqual((await restarted.read(url)).management,{...defaults,hidden:true,archived:true,version:3});
  const other=await f.open('native-b','management');
  await other.rpc('fixture/management-thread',{threadId,time:1});
  assert.equal((await other.get(url)).statusCode,409);
  const twin=await other.read('/api/conversation-aliases/native/'+threadId);
  assert.notEqual(twin.conversationId,binding.conversationId);
  assert.deepEqual((await other.read('/api'+twin.conversationUrl+'/management')).management,defaults);
});

test('cold upgrade restores legacy native flags before the first directory page and never lends them to another account or home',async t=>{
  const f=await fixture(t);
  const cwd=join(f.root,'work','original-project'),home=join(f.root,'native-a'),otherHome=join(f.root,'native-b');
  await Promise.all([mkdir(cwd),mkdir(home),mkdir(otherHome)]);
  const projects=new Projects(join(f.root,'work')),[project]=await projects.list();
  const nativeProjectId='original-native-project',favorite='deep-legacy-favorite',hidden='legacy-hidden',other='different-creator',unowned='unowned-legacy';
  const db=new DatabaseSync(join(f.dataDir,'metadata.sqlite'));
  try{
    db.exec(`CREATE TABLE session_meta(thread_id TEXT PRIMARY KEY,project_path TEXT,web_title TEXT,last_opened_at INTEGER NOT NULL,created_at INTEGER NOT NULL,favorite INTEGER NOT NULL DEFAULT 0,hidden INTEGER NOT NULL DEFAULT 0,updated_at INTEGER);
      CREATE TABLE project_sync(native_home TEXT NOT NULL,workspace_id TEXT NOT NULL,native_project_id TEXT,idempotency_key TEXT NOT NULL,suppressed INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(native_home,workspace_id));
      PRAGMA user_version=1;`);
    db.prepare('INSERT INTO project_sync VALUES(?,?,?,?,0)').run(pathKey(await realpath(home)),project.id,nativeProjectId,'legacy-project-creation');
    const insert=db.prepare('INSERT INTO session_meta VALUES(?,?,?,?,?,?,?,?)'),now=Date.now();
    insert.run(favorite,project.path,'Unverified title',now,now,1,0,now);
    insert.run(hidden,project.path,'Confirmed name',now,now,0,1,now);
    insert.run(other,project.path,'Unverified other account title',now,now,1,1,now);
    insert.run(unowned,project.path,'Unverified old title',now,now,1,0,now);
  }finally{db.close();}
  const b=await f.open('native-b','management');
  await b.rpc('fixture/management-thread',{threadId:favorite,time:1,cwd,projectId:nativeProjectId});
  const unrelated=(await b.read(directory)).data.find((row:any)=>row.id===favorite);
  assert.equal(unrelated.management.favorite,false);
  assert.equal(unrelated.legacyPreferenceRecovery,undefined);
  const otherHomeMetadata=(await b.read('/api/sessions/'+favorite)).metadata;

  const a=await f.open('native-a','management-old-list');
  const seed=(threadId:string,time:number,options={})=>a.rpc('fixture/management-thread',{threadId,time,cwd,projectId:nativeProjectId,...options});
  await seed(favorite,1);
  await seed(hidden,60,{name:'Confirmed name'});
  await seed(other,59,{owner:'another-account'});
  await seed(unowned,58,{owner:null});
  for(let i=0;i<45;i++)await seed('current-'+i,10+i);
  await a.rpc('fixture/management-account',{account:'unrelated-before-migration'});
  const unrelatedAccount=(await a.read(directory)).data.find((row:any)=>row.id===hidden);
  assert.equal(unrelatedAccount.management.hidden,false);
  assert.equal(unrelatedAccount.legacyPreferenceRecovery,undefined);
  assert.equal((await a.read('/api/sessions/'+hidden)).metadata?.web_title??null,null);
  await a.rpc('fixture/management-account',{account:'legacy-owner'});
  const feed=await a.read(directory);
  assert.equal(feed.data[0].id,favorite);
  assert.equal(feed.data[0].management.favorite,true);
  assert.equal(otherHomeMetadata?.favorite??false,false);
  assert.equal(feed.data[0].metadata.web_title,null);
  assert.ok(!feed.data.some((row:any)=>row.id===hidden));
  const all=await a.read(directory+'&includeHidden=true');
  assert.equal(all.data.find((row:any)=>row.id===hidden).management.hidden,true);
  assert.equal(all.data.find((row:any)=>row.id===hidden).metadata.web_title,'Confirmed name');
  assert.equal(all.data.find((row:any)=>row.id===other).management.favorite,false);
  assert.equal((await a.read('/api/sessions/'+other)).metadata?.web_title??null,null);
  const old=all.data.find((row:any)=>row.id===unowned);
  assert.equal(old.management.favorite,false,'unowned history is visible to every account');
  assert.match(old.legacyPreferenceRecovery,/^[a-f0-9]{64}$/);
  const recovery='/api'+old.canonicalUrl+'/legacy-preferences';

  const canonical='/api'+feed.data[0].canonicalUrl+'/management',legacy='/api/sessions/'+favorite;
  assert.deepEqual((await a.read(canonical)).management,{...defaults,favorite:true});
  assert.equal((await a.read(legacy)).metadata.favorite,true);
  await a.rpc('fixture/management-account',{account:'new-account'});
  assert.equal((await a.get(canonical)).statusCode,409);
  assert.equal((await a.get(legacy)).statusCode,409);
  assert.equal((await a.get(legacy+'/history?before=old-turn')).statusCode,409);
  assert.equal((await a.get(legacy+'/events')).statusCode,409);
  assert.equal((await a.post(recovery,{confirmation:old.legacyPreferenceRecovery})).statusCode,409,'confirmation must not survive a login switch');
  assert.equal((await a.post(legacy+'/metadata',{favorite:false})).statusCode,409);
  assert.ok(!(await a.read(directory)).data.some((row:any)=>row.id===favorite));

  const restarted=await f.open('native-a','management');
  assert.equal((await restarted.read(canonical)).management.favorite,true);
  const pending=(await restarted.read(directory)).data.find((row:any)=>row.id===unowned);
  const confirmation={confirmation:pending.legacyPreferenceRecovery};
  const [recovered,concurrent]=await Promise.all([restarted.post(recovery,confirmation),restarted.post(recovery,confirmation)]);
  assert.equal(recovered.statusCode,200,recovered.body);
  assert.equal(recovered.json().management.favorite,true);
  assert.deepEqual(concurrent.json(),recovered.json());
  assert.equal((await restarted.read('/api/sessions/'+unowned)).metadata.web_title,null);
  const manualManagement='/api'+old.canonicalUrl+'/management';
  const removed=await restarted.post(manualManagement,newCommand('favorite',false,0));
  assert.equal(removed.statusCode,200,removed.body);
  const nowHidden=await restarted.post(manualManagement,newCommand('hidden',true,1));
  assert.equal(nowHidden.statusCode,200,nowHidden.body);
  assert.deepEqual((await restarted.post(recovery,{confirmation:pending.legacyPreferenceRecovery})).json().management,
    {...defaults,hidden:true,version:2});
  const cleared=await restarted.post(legacy+'/metadata/clear',{});
  assert.equal(cleared.statusCode,200,cleared.body);
  const reopened=await f.open('native-a','management');
  assert.equal((await reopened.read(canonical)).management.favorite,false);
  assert.equal((await reopened.read(legacy)).metadata?.favorite??false,false);
});

test('native archive preserves rejection, reconciles a lost receipt after restart, and dispatches once',async t=>{
  const f=await fixture(t),web=await f.open('native-a','management-receipt-loss');
  await web.rpc('fixture/management-thread',{threadId:'busy',time:2,active:true});
  await web.rpc('fixture/management-thread',{threadId:'native-refuses',time:3,rejectArchive:true});
  await web.rpc('fixture/management-thread',{threadId:'archive-preflight-failed',time:4,failArchivePreflight:true});
  await web.rpc('fixture/management-thread',{threadId:'lost-receipt',time:1});
  const management=async(id:string)=>'/api'+(await web.read('/api/conversation-aliases/native/'+id)).conversationUrl+'/management';
  const busyUrl=await management('busy');
  const refused=await web.post(busyUrl,newCommand('archived',true,0));
  assert.equal(refused.statusCode,409,refused.body);
  assert.equal(refused.json().management.archived,false);
  const rejectedUrl=await management('native-refuses'),rejectedCommand=newCommand('archived',true,0);
  const rejected=await web.post(rejectedUrl,rejectedCommand);
  assert.equal(rejected.statusCode,409,rejected.body);
  assert.equal(rejected.json().code,'RUNTIME_ARCHIVE_REJECTED');
  assert.equal(rejected.json().managementRejected,true);
  assert.deepEqual((await web.post(rejectedUrl,rejectedCommand)).json(),rejected.json());
  const preflightUrl=await management('archive-preflight-failed'),preflightCommand=newCommand('archived',true,0);
  const preflight=await web.post(preflightUrl,preflightCommand);
  assert.equal(preflight.statusCode,503,preflight.body);
  assert.equal(preflight.json().managementRejected,true);
  assert.deepEqual((await web.post(preflightUrl,preflightCommand)).json(),preflight.json());
  const url=await management('lost-receipt'),archive=newCommand('archived',true,0);
  const pending=await web.post(url,archive);
  assert.equal(pending.statusCode,202,pending.body);
  assert.deepEqual(pending.json(),{status:'pending',management:{...defaults,pending:{clientRequestId:archive.clientRequestId,field:'archived',value:true}}});
  const restarted=await f.open('native-a','management-receipt-loss');
  const retained=(await restarted.read(directory)).data.find((row:{id:string})=>row.id==='lost-receipt');
  assert.equal(retained.management.pending.clientRequestId,archive.clientRequestId);
  assert.equal((await restarted.read(directory+'&archived=true')).data.some((row:{id:string})=>row.id==='lost-receipt'),false);
  assert.deepEqual((await restarted.read(url)).management,{...defaults,archived:true,version:1});
  const repeated=await restarted.post(url,archive);
  assert.equal(repeated.statusCode,200,repeated.body);
  assert.deepEqual(repeated.json(),{status:'applied',management:{...defaults,archived:true,version:1}});
  assert.equal((await restarted.read(directory)).data.some((row:{id:string})=>row.id==='lost-receipt'),false);
  assert.ok((await restarted.read(directory+'&archived=true')).data.some((row:{id:string})=>row.id==='lost-receipt'));
  assert.equal((await readFile(join(f.root,'native-a','management-archive-receipts'),'utf8')).trim(),'lost-receipt');
  const restore=await restarted.post(url,newCommand('archived',false,1));
  assert.equal(restore.statusCode,200,restore.body);
  assert.equal(restore.json().management.archived,false);
  assert.ok((await restarted.read(directory)).data.some((row:{id:string})=>row.id==='lost-receipt'));
});

test('an unobserved native archive keeps its original placement and blocks new intents',async t=>{
  const f=await fixture(t),web=await f.open('native-a','management-no-move');
  await web.rpc('fixture/management-thread',{threadId:'unconfirmed',time:1});
  const {conversationUrl}=await web.read('/api/conversation-aliases/native/unconfirmed');
  const url='/api'+conversationUrl+'/management',archive=newCommand('archived',true,0);
  const first=await web.post(url,archive);
  assert.equal(first.statusCode,202,first.body);
  const restarted=await f.open('native-a','management-no-move');
  const replay=await restarted.post(url,archive);
  assert.equal(replay.statusCode,202,replay.body);
  assert.deepEqual(replay.json(),first.json());
  const collision=await restarted.post(url,newCommand('favorite',true,0));
  assert.equal(collision.statusCode,409,collision.body);
  assert.equal(collision.json().code,'CONVERSATION_MANAGEMENT_PENDING');
  assert.equal(collision.json().management.pending.clientRequestId,archive.clientRequestId);
  assert.ok((await restarted.read(directory)).data.some((row:{id:string})=>row.id==='unconfirmed'));
  assert.equal((await restarted.read(directory+'&archived=true')).data.some((row:{id:string})=>row.id==='unconfirmed'),false);
  assert.equal((await readFile(join(f.root,'native-a','management-archive-receipts'),'utf8')).trim(),'unconfirmed');
});

test('a native error after archive movement waits for readback evidence',async t=>{
  const f=await fixture(t),web=await f.open('native-a','management');
  await web.rpc('fixture/management-thread',{threadId:'archive-index-failure',time:1,failArchiveAfterMove:true});
  const {conversationUrl}=await web.read('/api/conversation-aliases/native/archive-index-failure');
  const url='/api'+conversationUrl+'/management',archive=newCommand('archived',true,0);
  const first=await web.post(url,archive);
  assert.equal(first.statusCode,202,first.body);
  const management=(await web.read(url)).management;
  assert.deepEqual(management,{...defaults,archived:true,version:1});
  assert.deepEqual((await web.post(url,archive)).json(),{management,status:'applied'});
  assert.equal((await readFile(join(f.root,'native-a','management-archive-receipts'),'utf8')).trim(),'archive-index-failure');
});

test('an editor may archive only after its active approval and turn finish',async t=>{
  const entered=Promise.withResolvers<void>(),settled=Promise.withResolvers<{status:'completed'}>();
  const f=await fixture(t,{...agents[1],open:async()=>({nativeSessionId:'permission-fixture',catalog:{models:[]},
    select:async()=>({model:'fixture'}),
    prompt:async(_text,events)=>{
      events.permission({id:'approval-fixture',title:'Review changes',options:[{id:'allow',label:'Allow'}]});
      entered.resolve();
      return settled.promise;
    },
    answer:()=>settled.resolve({status:'completed'}),cancel:()=>settled.resolve({status:'completed'}),close:async()=>{},
  })});
  const web=await f.open();
  f.importEditors([{id:'approval-chat',time:1}]);
  const {conversationUrl}=await web.read('/api/conversation-aliases/editor/approval-chat');
  const management='/api'+conversationUrl+'/management',legacy='/api/agent-conversations/approval-chat';
  const sent=await web.post(legacy+'/messages',{text:'wait for permission',clientRequestId:randomUUID()});
  assert.equal(sent.statusCode,200,sent.body);
  await entered.promise;
  const command=newCommand('archived',true,0);
  const busy=await web.post(management,command);
  assert.equal(busy.statusCode,409,busy.body);
  assert.equal(busy.json().code,'CONVERSATION_BUSY');
  assert.deepEqual(busy.json().management,defaults);
  const {turns}=await web.read(legacy);
  assert.equal(turns[0].permission.id,'approval-fixture');
  const response=await web.post(legacy+'/permissions',{
    clientRequestId:randomUUID(),turnId:turns[0].id,requestId:'approval-fixture',optionId:'allow',
  });
  assert.equal(response.statusCode,200,response.body);
  assert.equal((await web.read(legacy)).turns[0].status,'completed');
  const archived=await web.post(management,command);
  assert.equal(archived.statusCode,200,archived.body);
  assert.equal(archived.json().management.archived,true);
});
