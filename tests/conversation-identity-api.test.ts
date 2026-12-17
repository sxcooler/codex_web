import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {request as httpRequest} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test,{type TestContext} from 'node:test';
import {fileURLToPath} from 'node:url';
import sharp from 'sharp';
import {Runtime,nativeConversationScope} from '../src/codex/runtime.ts';
import {AppServer} from '../src/adapters/codex/app-server.ts';
import {Projects} from '../src/projects.ts';
import {buildServer} from '../src/server/app.ts';
import {initializeAuth} from '../src/server/auth.ts';

const origin='http://localhost:3000',host={host:'localhost:3000'},password='isolated-identity-password';
const fixture=fileURLToPath(new URL('./fixtures/runtime-server.mjs',import.meta.url));
const native={id:'codex',label:'Codex',view:'native',available:async()=>true,models:async()=>({models:[]})} as const;
const editor={id:'agy',label:'Antigravity',view:'standard',available:async()=>true,models:async()=>({models:[]})} as const;

async function identityFixture(t:TestContext){
  const root=await mkdtemp(join(tmpdir(),'conversation-identity-api-'));
  const work=join(root,'work'),dataDir=join(root,'web'),distDir=join(root,'dist');
  await Promise.all([mkdir(work),mkdir(distDir)]);
  await writeFile(join(distDir,'index.html'),'<main>Identity SPA</main>');
  await initializeAuth(dataDir,password);
  let app:Awaited<ReturnType<typeof buildServer>>|undefined;
  t.after(async()=>{try{await app?.close();}finally{await rm(root,{recursive:true,force:true});}});
  const open=async(scope='native-a',mode='normal',options:{viewer?:boolean}={})=>{
    await app?.close();
    app=undefined;
    const cwd=join(root,scope);
    await mkdir(cwd,{recursive:true});
    const runtime=new Runtime({executable:process.execPath,args:[fixture,mode],cwd,idleMs:60_000});
    const server=app=await buildServer({origin,projects:new Projects(work),runtime,dataDir,distDir,editorAgents:[native,editor]});
    if(options.viewer)runtime.setViewerCount(1);
    const token=await server.inject({url:'/api/auth/session',headers:host});
    const headers={...host,origin,'x-csrf-token':token.json().csrfToken,cookie:token.cookies.map(c=>c.name+'='+c.value).join('; ')};
    const login=await server.inject({url:'/api/auth/login',method:'POST',headers,payload:{password}});
    assert.equal(login.statusCode,200,login.body);
    headers.cookie+='; '+login.cookies.map(c=>c.name+'='+c.value).join('; ');
    const get=(url:string,extra={})=>server.inject({url,headers:{...headers,...extra}});
    const read=async(url:string,extra={})=>{const reply=await get(url,extra);assert.equal(reply.statusCode,200,reply.body);return reply.json();};
    const post=(url:string,payload:Record<string,unknown>,extra={})=>server.inject({url,method:'POST',headers:{...headers,...extra},payload});
    const postHttp=async(url:string,payload:Record<string,unknown>)=>{
      const address=server.server.listening?'http://127.0.0.1:'+(server.server.address() as {port:number}).port
        :await server.listen({host:'127.0.0.1',port:0});
      const body=JSON.stringify(payload);
      return await new Promise<{statusCode:number;body:string;json:()=>any}>((resolve,reject)=>{
        const request=httpRequest(address+url,{method:'POST',headers:{...headers,'content-type':'application/json','content-length':Buffer.byteLength(body)},
          signal:AbortSignal.timeout(8000)},response=>{
          response.setEncoding('utf8');
          let data='';
          response.on('data',chunk=>{data+=chunk;});
          response.once('end',()=>resolve({statusCode:response.statusCode??0,body:data,json:()=>JSON.parse(data)}));
          response.once('error',reject);
        });
        request.once('error',reject);
        request.end(body);
      });
    };
    const rpc=async(method:string,params={})=>(await (runtime as any).getServer()).request(method,params);
    const upload=async(name:string,contents:string)=>{
      const boundary='fixture-identity-upload',body=`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: text/plain\r\n\r\n${contents}\r\n--${boundary}--\r\n`;
      const result=await server.inject({method:'POST',url:'/api/uploads',headers:{...headers,'content-type':'multipart/form-data; boundary='+boundary},payload:body});
      assert.equal(result.statusCode,200,result.body);
      return result.json().uploadId as string;
    };
    return {server,runtime,get,read,post,postHttp,rpc,upload};
  };
  const importEditor=(sourceId:string)=>{
    const db=new DatabaseSync(join(dataDir,'agent-conversations.sqlite'));
    try{db.prepare('INSERT INTO chats(id,agentId,cwd,title,updatedAt,createKey,createSig) VALUES(?,?,?,?,?,?,?)')
      .run(sourceId,editor.id,work,'Editor fixture',new Date(1000).toISOString(),sourceId,sourceId);}
    finally{db.close();}
  };
  return {open,importEditor,dataDir,root};
}

test('canonical and old links identify same-source records and keep native and editor twins distinct',async t=>{
  const f=await identityFixture(t),web=await f.open('native-a','normal',{viewer:true});
  f.importEditor('twin');
  await web.rpc('fixture/native-thread',{threadId:'twin',status:{type:'active',activeFlags:[]}});
  const native=await web.read('/api/conversation-aliases/native/twin');
  const editor=await web.read('/api/conversation-aliases/editor/twin');
  for(const [binding,source,agentId,legacyUrl] of [[native,'native','codex','/sessions/twin'],[editor,'editor','agy','/agent-conversations/twin']]){
    assert.match(binding.conversationId,/^[0-9a-f-]{36}$/);
    assert.deepEqual(binding,{source,agentId,sourceId:'twin',conversationId:binding.conversationId,conversationUrl:'/conversations/'+binding.conversationId,legacyUrl});
    assert.deepEqual(await web.read('/api'+binding.conversationUrl),binding);
    assert.match((await web.get(binding.conversationUrl)).body,/Identity SPA/);
  }
  assert.notEqual(native.conversationId,editor.conversationId);
  assert.equal((await web.get('/api/sessions/twin/status',{'X-Web-Conversation':editor.conversationId})).statusCode,404);
  assert.equal((await web.get('/api/agent-conversations/twin?webConversation='+native.conversationId)).statusCode,404);
  assert.equal((await web.get('/api/sessions/twin/status?webConversation='+native.conversationId)).statusCode,200);
  assert.equal((await web.get('/api/agent-conversations/twin?webConversation='+editor.conversationId)).statusCode,200);
  assert.equal((await web.get('/api/sessions/twin/status?webConversation='+native.conversationId+'&webConversation='+native.conversationId)).statusCode,400);
  const directory=await web.read('/api/sessions?directory=true&refresh=true');
  assert.deepEqual(new Set(directory.data.map((row:any)=>row.conversationId)),new Set([native.conversationId,editor.conversationId]));
  const nativeRow=directory.data.find((row:any)=>row.source==='native');
  assert.equal(nativeRow.conversationUrl,native.legacyUrl);
  assert.equal(nativeRow.canonicalUrl,native.conversationUrl);
  await web.rpc('thread/archive',{threadId:'twin'});
  const archive=await web.read('/api/sessions?directory=true&archived=true&refresh=true');
  assert.equal(archive.data[0].conversationId,native.conversationId);
  assert.deepEqual(await web.read('/api'+native.conversationUrl),native);
  const archivedProof={'X-Web-Conversation':native.conversationId};
  assert.equal((await web.read('/api'+native.legacyUrl,archivedProof)).archived,true);
  for(const [path,payload] of [['/open',{}],['/messages',{text:'do not reopen',clientRequestId:randomUUID()}]] as const){
    const write=await web.post('/api'+native.legacyUrl+path,payload,archivedProof);
    assert.equal(write.statusCode,409,write.body);
    assert.equal(write.json().code,'CONVERSATION_ARCHIVED');
  }
  const stats=await web.rpc('fixture/stats');
  assert.equal(stats.resumes,0);
  assert.equal(stats.turnStarts,0);
  assert.equal(stats.fullTurnLists,0);
});

test('authentication, bad IDs, and editor resolution leave a sleeping native peer alone',async t=>{
  const f=await identityFixture(t),web=await f.open();
  f.importEditor('old-editor');
  assert.equal((await web.server.inject({url:'/api/auth/session',headers:host})).json().conversationIdentity,true);
  assert.equal((await web.server.inject({url:'/api/conversation-aliases/editor/old-editor',headers:host})).statusCode,401);
  assert.equal((await web.get('/api/conversation-aliases/unknown/old-editor')).statusCode,400);
  assert.equal((await web.get('/api/conversation-aliases/editor/%2Fetc')).statusCode,400);
  assert.equal((await web.get('/api/conversations/old-editor')).statusCode,400);
  assert.equal((await web.get('/api/conversations/'+randomUUID())).statusCode,404);
  assert.equal((await web.get('/api/conversation-aliases/editor/missing')).statusCode,404);
  const existing=await web.read('/api/conversation-aliases/editor/old-editor');
  assert.deepEqual(await web.read('/api'+existing.conversationUrl),existing);
  const creation=await web.post('/api/sessions',{agentId:'agy',clientRequestId:randomUUID()});
  assert.equal(creation.statusCode,200,creation.body);
  const created=creation.json();
  assert.equal(created.conversationUrl,'/agent-conversations/'+created.threadId);
  assert.equal((await web.read('/api'+created.canonicalUrl)).conversationId,created.conversationId);
  await web.read('/api/sessions?directory=true',{'x-codex-read-mode':'passive'});
  assert.equal(web.runtime.isRunning(),false);
});

test('the same home recovers its binding, and a different native home cannot open its canonical ID',async t=>{
  const f=await identityFixture(t),first=await f.open();
  const creation=await first.post('/api/sessions',{clientRequestId:randomUUID()});
  assert.equal(creation.statusCode,200,creation.body);
  const created=creation.json();
  assert.equal((await first.read('/api'+created.canonicalUrl)).conversationId,created.conversationId);
  f.importEditor(created.threadId);
  const editor=await first.read('/api/conversation-aliases/editor/'+created.threadId);
  const different=await f.open('native-b');
  await different.rpc('fixture/native-thread',{threadId:created.threadId,status:{type:'notLoaded'}});
  assert.equal((await different.get('/api'+created.canonicalUrl)).statusCode,409);
  const protectedRequest={'X-Web-Conversation':created.conversationId};
  assert.equal((await different.get('/api/sessions/'+created.threadId+'/status',protectedRequest)).statusCode,409);
  const refused=await different.post('/api/sessions/'+created.threadId+'/messages',{text:'must not reach the new home',clientRequestId:randomUUID()},protectedRequest);
  assert.equal(refused.statusCode,409,refused.body);
  assert.equal((await different.rpc('fixture/stats')).turnStarts,0);
  assert.equal((await different.rpc('fixture/stats')).resumes,0);
  const other=await different.read('/api/conversation-aliases/native/'+created.threadId);
  assert.notEqual(other.conversationId,created.conversationId);
  assert.deepEqual(await different.read('/api'+editor.conversationUrl),editor);
  const recovered=await f.open('native-a');
  await recovered.rpc('fixture/native-thread',{threadId:created.threadId,status:{type:'notLoaded'}});
  assert.equal((await recovered.read('/api'+created.canonicalUrl)).conversationId,created.conversationId);
  assert.equal((await recovered.get('/api'+other.conversationUrl)).statusCode,409);
  assert.equal((await recovered.get('/api/sessions/'+created.threadId+'/status',protectedRequest)).statusCode,200);
  const resumed=await recovered.post('/api/sessions/'+created.threadId+'/messages',{text:'done',clientRequestId:randomUUID()},protectedRequest);
  assert.equal(resumed.statusCode,200,resumed.body);
  assert.equal((await recovered.rpc('fixture/stats')).turnStarts,1);
});

test('a native write admitted to one peer cannot move across an in-flight peer replacement',async t=>{
  const f=await identityFixture(t),web=await f.open();
  const id='exchange';
  await web.rpc('fixture/native-thread',{threadId:id,status:{type:'notLoaded'}});
  const binding=await web.read('/api/conversation-aliases/native/'+id);
  const runtime=web.runtime as any,peer=runtime.server;
  const entered=Promise.withResolvers<void>(),proceed=Promise.withResolvers<void>();
  const send=web.runtime.send.bind(web.runtime);
  t.mock.method(web.runtime,'send',async(...args:Parameters<Runtime['send']>)=>{
    entered.resolve();await proceed.promise;return send(...args);
  });
  const request=web.post('/api/sessions/'+id+'/messages',{text:'done',clientRequestId:randomUUID()},{'X-Web-Conversation':binding.conversationId});
  try{
    await Promise.race([entered.promise,request.then(result=>assert.fail('Write did not reach admission: '+result.body))]);
    await runtime.shutdownServer(peer);
    await web.rpc('fixture/native-thread',{threadId:id,status:{type:'notLoaded'}});
    assert.notEqual(runtime.server,peer);
  }finally{proceed.resolve();}
  const result=await request;
  assert.equal(result.statusCode,503,result.body);
  assert.equal(result.json().code,'RUNTIME_SYNC_RESTARTED');
  const state=await web.rpc('fixture/stats');
  assert.equal(state.resumes,0);
  assert.equal(state.turnStarts,0);
  assert.equal((await web.read('/api'+binding.conversationUrl)).conversationId,binding.conversationId);
});

test('a conversation event stream never forwards changes from a replacement peer',async t=>{
  const f=await identityFixture(t),web=await f.open();
  const id='event-test',runtime=web.runtime as any;
  await web.rpc('fixture/native-thread',{threadId:id,status:{type:'notLoaded'}});
  const binding=await web.read('/api/conversation-aliases/native/'+id),peer=runtime.server;
  const attached=Promise.withResolvers<void>();
  const scope=web.runtime.withConversationScope.bind(web.runtime);
  t.mock.method(web.runtime,'withConversationScope',async(expected:string,operation:Parameters<Runtime['withConversationScope']>[1])=>
    scope(expected,async(...args)=>{const result=await operation(...args);attached.resolve();return result;}));
  const stream=web.get('/api/sessions/'+id+'/events?webConversation='+binding.conversationId);
  await Promise.race([attached.promise,stream.then(reply=>assert.fail('Event stream failed to attach: '+reply.body))]);
  runtime.change(id,'thread',{thread:{name:'origin-peer'}});
  await runtime.shutdownServer(peer);
  await web.rpc('fixture/native-thread',{threadId:id,status:{type:'notLoaded'}});
  runtime.change(id,'thread',{thread:{name:'replacement-peer'}});
  const reply=await stream;
  assert.equal(reply.statusCode,200,reply.body);
  assert.match(reply.body,/origin-peer/);
  assert.doesNotMatch(reply.body,/replacement-peer/);
});

test('a new home never inherits previous native directory rows, receipts or legacy Web metadata',async t=>{
  const f=await identityFixture(t),web=await f.open('native-a','normal',{viewer:true});
  const runtime=web.runtime as any,sourceId='same-scope-source',local='/api/sessions/'+sourceId;
  await web.rpc('fixture/native-thread',{threadId:sourceId,status:{type:'notLoaded'}});
  const a=await web.read('/api/conversation-aliases/native/'+sourceId);
  const proofA={'X-Web-Conversation':a.conversationId},message={clientRequestId:randomUUID(),text:'done'};
  const notified=Promise.withResolvers<{threadId:string}>();
  web.runtime.once('notification',notified.resolve);
  const firstMessage=await web.post(local+'/messages',message,proofA);
  assert.equal(firstMessage.statusCode,200,firstMessage.body);
  assert.equal((await web.post(local+'/metadata',{favorite:true},proofA)).statusCode,200);
  const peer=runtime.server,original=peer.request.bind(peer);
  t.mock.method(peer,'request',async(method:string,request:any,...args:any[])=>{
    const result=await original(method,request,...args);
    if(method==='thread/list'&&!request.cursor){
      const [thread]=result.data;
      return {data:[thread,...Array.from({length:42},(_,index)=>({...thread,id:'old-row-'+index,recencyAt:3000-index}))],nextCursor:null};
    }
    return result;
  });
  const first=await web.read('/api/sessions?directory=true&refresh=true');
  assert.ok(first.nextCursor);
  assert.equal(first.data.find((row:any)=>row.id===sourceId).metadata.favorite,true);

  const nextHome=join(f.root,'native-b');
  await mkdir(nextHome);
  runtime.options.cwd=nextHome;
  await runtime.shutdownServer(peer);
  await web.rpc('fixture/native-thread',{threadId:sourceId,status:{type:'notLoaded'}});
  const continued=await web.get('/api/sessions?directory=true&cursor='+encodeURIComponent(first.nextCursor));
  assert.equal(continued.statusCode,400,continued.body);
  const b=await web.read('/api/conversation-aliases/native/'+sourceId);
  assert.notEqual(b.conversationId,a.conversationId);
  const notification=await notified.promise;
  assert.equal(notification.threadId,sourceId);
  const receiptDb=new DatabaseSync(join(f.dataDir,'metadata.sqlite'));
  try{
    const scope=nativeConversationScope(notification);
    assert.equal(receiptDb.prepare("SELECT conversationId FROM conversation_identities WHERE source='native' AND scope=? AND sourceId=?")
      .get(scope??null,sourceId)?.conversationId,a.conversationId);
    assert.ok(!Object.hasOwn(notification,'scope'));
    assert.equal(nativeConversationScope({threadId:sourceId}),undefined);
  }finally{receiptDb.close();}
  const proofB={'X-Web-Conversation':b.conversationId};
  const second=await web.read('/api/sessions?directory=true&refresh=true');
  assert.equal(second.data.length,1);
  assert.equal(second.data[0].conversationId,b.conversationId);
  assert.equal(second.data[0].metadata,null);
  assert.equal((await web.read(local,proofB)).metadata,null);
  assert.equal((await web.post(local+'/metadata',{hidden:true},proofB)).statusCode,200);
  assert.equal((await web.post(local+'/messages',message,proofB)).statusCode,200);
  assert.equal((await web.rpc('fixture/stats')).turnStarts,1,'the home B peer must handle the request instead of returning home A receipt');
  await runtime.shutdownServer(runtime.server);
  runtime.options.cwd=join(f.root,'native-a');
  await web.rpc('fixture/native-thread',{threadId:sourceId,status:{type:'notLoaded'}});
  const recovered=await web.read(local,proofA);
  assert.equal(recovered.metadata.favorite,true);
  assert.equal(recovered.metadata.hidden,false);
  assert.equal((await web.read('/api/sessions?directory=true&refresh=true')).data[0].metadata.favorite,true);
  assert.deepEqual((await web.post(local+'/messages',message,proofA)).json(),firstMessage.json());
  assert.equal((await web.rpc('fixture/stats')).turnStarts,0,'the verified home A receipt survives the switch');
});

test('native thumbnail reuse checks the current thread item through deletion, login change, and Home change',async t=>{
  const f=await identityFixture(t),web=await f.open('native-a','workspace-move-images',{viewer:true});
  const runtime=web.runtime as any,threadId='native-image-twin',turnId='turn-image';
  const encoded=(await sharp({create:{width:10,height:10,channels:3,background:'green'}}).png().toBuffer()).toString('base64');
  const imageId=createHash('sha256').update(encoded).digest('hex'),base='/api/sessions/'+threadId;
  const url=(itemId:string)=>base+'/turns/'+turnId+'/items/'+itemId+'/images/'+imageId;
  const seed=(...ids:string[])=>web.rpc('fixture/native-thread',{threadId,status:{type:'notLoaded'},thread:{turns:[
    {id:turnId,status:'completed',itemsView:'full',items:ids.map(id=>({type:'imageGeneration',id,result:encoded}))},
  ]}});
  await seed('preview','race-item');
  const binding=await web.read('/api/conversation-aliases/native/'+threadId),proof={'X-Web-Conversation':binding.conversationId};
  const resize=sharp.prototype.resize;
  const decodes=t.mock.method(sharp.prototype,'resize',function(this:ReturnType<typeof sharp>,...args:Parameters<typeof resize>){return resize.apply(this,args);});
  for(const headers of [{},proof]){
    const first=await web.get(url('preview'),headers);
    assert.equal(first.statusCode,200,first.body);
    assert.equal(first.headers['content-type'],'image/webp');
  }
  await seed('race-item');
  assert.equal((await web.get(url('preview'))).statusCode,404);
  assert.equal((await web.get(url('preview'),proof)).statusCode,404);
  assert.equal((await web.get(url('preview')+'?size=original',proof)).statusCode,404);

  const ready=Promise.withResolvers<void>(),finish=Promise.withResolvers<void>(),peer=runtime.server;
  const request=peer.request.bind(peer);
  let hold=true;
  t.mock.method(peer,'request',async(method:string,...args:unknown[])=>{
    const result=await request(method,...args);
    if(method==='thread/items/list'&&hold){hold=false;ready.resolve();await finish.promise;}
    return result;
  });
  const old=web.get(url('race-item'));
  await ready.promise;
  try{
    await web.rpc('fixture/workspace-account',{userId:'replacement-user'});
    await seed('visible-with-identical-image');
    assert.equal((await web.get(url('race-item'))).statusCode,404);
  }finally{finish.resolve();}
  assert.equal((await old).statusCode,409);
  const same=await web.get(url('visible-with-identical-image'));
  assert.equal(same.statusCode,200,same.body);
  assert.equal(decodes.mock.callCount(),1,'Only authorized copies of the same raster should share its thumbnail decode');

  const destination=join(f.root,'native-b');
  await mkdir(destination);
  await runtime.shutdownServer(peer);
  runtime.options.cwd=destination;
  await seed();
  assert.equal((await web.get(url('visible-with-identical-image'))).statusCode,404);
  assert.equal((await web.get(url('visible-with-identical-image'),proof)).statusCode,409);
});

test('cold upgrade keeps unverified raw metadata, answers and attachment bytes out of the new binding',async t=>{
  const f=await identityFixture(t),old=await f.open('native-a'),id='legacy-twin';
  const raw='/api/sessions/'+id,oldUpload=await old.upload('home-a.txt','old A attachment');
  const metadata=new DatabaseSync(join(f.dataDir,'metadata.sqlite')),uploads=new DatabaseSync(join(f.dataDir,'uploads.sqlite'));
  try{
    metadata.prepare('INSERT INTO session_meta(thread_id,web_title,last_opened_at,created_at,favorite,hidden) VALUES(?,?,1,1,1,1)').run(id,'A private title');
    metadata.prepare('INSERT INTO input_answers VALUES(?,?,?,?,?,?)').run(id,'same-turn','same-item','old-a-receipt','["old"]','accepted');
    assert.equal(metadata.prepare('SELECT count(*) AS n FROM conversation_identities').get()?.n,0);
    uploads.prepare('UPDATE uploads SET claimed_thread_id=?,claimed_request_id=?,accepted_at=1 WHERE id=?').run(id,'old-a-upload-request',oldUpload);
  }finally{metadata.close();uploads.close();}

  const b=await f.open('native-b','normal',{viewer:true});
  await b.rpc('fixture/native-thread',{threadId:id,status:{type:'notLoaded'},thread:{turns:[
    {id:'same-turn',status:'completed',itemsView:'full',items:[{id:'same-item',type:'agentMessage',text:'Current native B history'}]},
  ]}});
  const binding=await b.read('/api/conversation-aliases/native/'+id),proof={'X-Web-Conversation':binding.conversationId};
  const snapshot=await b.read(raw,proof);
  assert.match(JSON.stringify(snapshot.thread.turns),/Current native B history/);
  assert.equal(snapshot.metadata,null);
  assert.deepEqual(snapshot.attachmentPreviews,[]);
  assert.deepEqual(snapshot.inputAnswers,{'same-turn:same-item':{status:'unknown'}});
  assert.match(snapshot.warning,/could not be verified/);
  const answer=await b.post(raw+'/turns/same-turn/items/same-item/answer',{answers:['old'],clientRequestId:randomUUID()},proof);
  assert.equal(answer.statusCode,409,answer.body);
  assert.equal((await b.rpc('fixture/stats')).turnStarts,0);
  const row=(await b.read('/api/sessions?directory=true&refresh=true')).data.find((entry:any)=>entry.id===id);
  assert.ok(row,'the cold upgrade still shows the current native thread');
  assert.equal(row.metadata,null);
  assert.notEqual(row.name,'A private title');

  const oldSnapshot=await b.read(raw);
  assert.equal(oldSnapshot.metadata,null);
  assert.equal(oldSnapshot.inputAnswers['same-turn:same-item'].status,'unknown');
  assert.deepEqual(oldSnapshot.attachmentPreviews,[]);
  const oldAnswer=await b.post(raw+'/turns/same-turn/items/same-item/answer',{answers:['old'],clientRequestId:randomUUID()});
  assert.equal(oldAnswer.statusCode,409,oldAnswer.body);
  assert.equal((await b.get('/api/uploads/'+oldUpload)).body,'old A attachment');
  await b.rpc('fixture/native-thread',{threadId:id,status:{type:'notLoaded'},thread:{turns:[
    {id:'same-turn',status:'completed',itemsView:'full',items:[{id:'same-item',type:'agentMessage',text:'Current native B history'}]},
    {id:'native-receipt',status:'completed',itemsView:'full',items:[{id:'reply',type:'userMessage',clientId:'old-a-receipt',content:[]}]},
  ]}});
  assert.equal((await b.read(raw,proof)).inputAnswers['same-turn:same-item'].status,'unknown','a reused request ID alone cannot prove the old answer');
  const question={type:'agentMessage',id:'same-item',delivery:'async',questions:[{title:'Continue?'}],text:'Current native B question'};
  const nativeAnswer=(text:string)=>b.rpc('fixture/native-thread',{threadId:id,status:{type:'notLoaded'},thread:{turns:[
    {id:'same-turn',status:'completed',itemsView:'full',items:[question]},
    {id:'native-receipt',status:'completed',itemsView:'full',items:[{id:'reply',type:'userMessage',clientId:'old-a-receipt',content:[{type:'text',text}]}]},
  ]}});
  await nativeAnswer('关于你的提问：\n1. Continue?\n回答：different');
  assert.equal((await b.read(raw)).inputAnswers['same-turn:same-item'].status,'unknown');
  assert.equal((await b.post(raw+'/turns/same-turn/items/same-item/answer',{answers:['old'],clientRequestId:randomUUID()},proof)).statusCode,409);
  await nativeAnswer('关于你的提问：\n1. Continue?\n回答：old');
  assert.equal((await b.read(raw,proof)).inputAnswers['same-turn:same-item'].status,'accepted');
  assert.equal((await b.read(raw)).inputAnswers['same-turn:same-item'].status,'accepted');
  const reconciled=await b.post(raw+'/turns/same-turn/items/same-item/answer',{answers:['old'],clientRequestId:randomUUID()},proof);
  assert.deepEqual(reconciled.json(),{status:'accepted'});
  assert.equal((await b.rpc('fixture/stats')).turnStarts,0);
  const newUpload=await b.upload('home-b.txt','new B attachment');
  assert.equal((await b.post(raw+'/messages',{text:'done',attachmentIds:[newUpload],clientRequestId:randomUUID()},proof)).statusCode,200);
  assert.deepEqual((await b.read(raw,proof)).attachmentPreviews.map((item:any)=>item.uploadId),[newUpload]);
  assert.equal((await b.get('/api/uploads/'+newUpload)).body,'new B attachment');
});

test('cold peer return verifies the home before reusing native request receipts',async t=>{
  const f=await identityFixture(t),web=await f.open(),runtime=web.runtime as any;
  const pathA=join(f.root,'native-a'),pathB=join(f.root,'native-b'),unknown=join(f.root,'unknown');
  await Promise.all([mkdir(pathB),mkdir(unknown)]);
  const original=AppServer.prototype.initialize;
  let hideHome=false;
  t.mock.method(AppServer.prototype,'initialize',async function(this:AppServer){
    const result=await original.call(this) as Record<string,unknown>;
    if(!hideHome)return result;
    const {codexHome,...unverified}=result;
    return unverified;
  });
  const input={clientRequestId:randomUUID()};
  const a=(await web.post('/api/sessions',input)).json();
  await runtime.shutdownServer(runtime.server);
  runtime.options.cwd=pathB;
  const b=(await web.post('/api/sessions',input)).json();
  assert.notEqual(b.conversationId,a.conversationId);
  assert.equal(web.runtime.isRunning(),true);

  const alias='/api/conversation-aliases/native/twin',raw='/api/sessions/twin';
  await runtime.shutdownServer(runtime.server);
  runtime.options.cwd=unknown;hideHome=true;
  await web.rpc('fixture/native-thread',{threadId:'twin',status:{type:'notLoaded'}});
  const message={clientRequestId:randomUUID(),text:'done'};
  assert.equal((await web.post(raw+'/messages',message)).statusCode,200);
  assert.equal((await web.get(alias)).statusCode,503);
  assert.equal((await web.rpc('fixture/stats')).turnStarts,1);
  await runtime.shutdownServer(runtime.server);
  runtime.options.cwd=pathA;hideHome=false;
  await web.rpc('fixture/native-thread',{threadId:'twin',status:{type:'notLoaded'}});
  const binding=await web.read(alias);
  assert.equal((await web.post(raw+'/messages',message,{'X-Web-Conversation':binding.conversationId})).statusCode,200);
  assert.equal((await web.rpc('fixture/stats')).turnStarts,1);
  assert.equal((await web.post('/api/sessions',input)).json().conversationId,a.conversationId);
});

test('a lost first attachment receipt cannot be claimed by an exact history mirror in another Home',async t=>{
  const f=await identityFixture(t),web=await f.open('native-a','workspace-move-attachment-recovery',{viewer:true}),runtime=web.runtime as any;
  await web.rpc('fixture/stats');
  const peer=runtime.server,request=peer.request.bind(peer);
  const attachmentIds=await Promise.all([web.upload('one.txt','first synthetic attachment'),web.upload('two.txt','second synthetic attachment')]);
  const clientRequestId=randomUUID();
  t.mock.method(peer,'request',async(method:string,params:any,...args:unknown[])=>{
    const response=await request(method,params,...args);
    if(method==='turn/start'&&params.clientUserMessageId===clientRequestId)throw new Error('First native response was lost');
    return response;
  });
  const lost=await web.post('/api/sessions',{clientRequestId,attachmentIds,prompt:'early-complete',recoverCreation:false});
  assert.equal(lost.statusCode,504,lost.body);
  const {threadId}=lost.json().partial,raw='/api/sessions/'+threadId;
  const homeA=web.runtime.currentConversationScope();
  assert.ok(homeA);
  const {thread}=await web.rpc('thread/read',{threadId,includeTurns:true});
  assert.equal(thread.turns[0].items.find((item:any)=>item.type==='userMessage').clientId,clientRequestId);
  const origin=await web.read('/api/conversation-aliases/native/'+threadId);
  function uploadsDb<T>(read:(database:DatabaseSync)=>T){
    const database=new DatabaseSync(join(f.dataDir,'uploads.sqlite'));
    try{return read(database);}finally{database.close();}
  }
  const claims=()=>uploadsDb(database=>database.prepare('SELECT claimed_thread_id AS thread,accepted_at AS accepted FROM uploads WHERE claimed_request_id=? ORDER BY id')
    .all(clientRequestId).map(row=>({...row})));
  const settled=claims();
  // Emulate the previous Web version leaving the group at the raw native route.
  uploadsDb(database=>database.prepare('UPDATE uploads SET claimed_thread_id=? WHERE claimed_request_id=?').run(threadId,clientRequestId));
  await web.rpc('fixture/workspace-account',{userId:'different-current-user'});
  assert.deepEqual((await web.read(raw)).attachmentPreviews,[]);
  await web.rpc('fixture/workspace-account',{userId:'workspace-fixture-user'});

  async function importOldGroup(rawId:string){
    const clientId=randomUUID(),uploadId=await web.upload('old.txt','old synthetic attachment');
    const path=uploadsDb(database=>{
      database.prepare('UPDATE uploads SET claimed_thread_id=?,claimed_request_id=?,accepted_at=1 WHERE id=?').run(rawId,clientId,uploadId);
      return join(f.dataDir,'uploads',String(database.prepare('SELECT relative_path FROM uploads WHERE id=?').get(uploadId)?.relative_path));
    });
    const text=`Attached file "old.txt" is stored at ${JSON.stringify(path)}. Read it only if needed for this request.`;
    return {uploadId,item:{id:'older-input',type:'userMessage',clientId,content:[{type:'text',text}]}};
  }
  const old=await importOldGroup(threadId),frozenId='frozen-upload-origin',frozen=await importOldGroup(frozenId);
  thread.turns[0].items.push(old.item);
  const metadata=new DatabaseSync(join(f.dataDir,'metadata.sqlite'));
  try{metadata.prepare('INSERT INTO legacy_native_metadata(threadId,scope,createdAt) VALUES(?,?,1)').run(frozenId,homeA);}
  finally{metadata.close();}
  const homeB=join(f.root,'native-b');
  await mkdir(homeB);
  await runtime.shutdownServer(peer);
  runtime.options.cwd=homeB;
  const mirror=()=>web.rpc('fixture/native-thread',{threadId,thread,status:{type:'notLoaded'}});
  await mirror();
  const duplicate=await web.read('/api/conversation-aliases/native/'+threadId);
  assert.notEqual(duplicate.conversationId,origin.conversationId);
  assert.deepEqual((await web.read(raw,{'X-Web-Conversation':duplicate.conversationId})).attachmentPreviews,[]);
  await web.rpc('fixture/native-thread',{threadId:frozenId,status:{type:'notLoaded'},thread:{turns:[
    {id:'frozen-turn',status:'completed',itemsView:'full',items:[frozen.item]},
  ]}});
  assert.deepEqual((await web.read('/api/sessions/'+frozenId)).attachmentPreviews,[],'A frozen Home defeats an exact mirror even before the original alias is present');
  assert.deepEqual(claims(),attachmentIds.map(()=>({thread:threadId,accepted:null})));
  assert.deepEqual(settled,attachmentIds.map(()=>({thread:'web:'+origin.conversationId,accepted:null})));

  await runtime.shutdownServer(runtime.server);
  runtime.options.cwd=join(f.root,'native-a');
  await mirror();
  const unmatched=structuredClone(thread);
  const user=unmatched.turns[0].items.find((item:any)=>item.type==='userMessage');
  user.content.pop();
  await web.rpc('fixture/native-thread',{threadId,thread:unmatched,status:{type:'notLoaded'}});
  assert.deepEqual((await web.read(raw)).attachmentPreviews,[]);
  assert.ok(claims().every(row=>row.accepted===null));
  await mirror();
  const recovered=await web.read(raw,{'X-Web-Conversation':origin.conversationId});
  assert.deepEqual(recovered.attachmentPreviews.map((upload:any)=>upload.uploadId).sort(),attachmentIds.sort());
  assert.ok(claims().every(row=>row.thread==='web:'+origin.conversationId&&typeof row.accepted==='number'));
  assert.equal(uploadsDb(database=>database.prepare('SELECT claimed_thread_id FROM uploads WHERE id=?').get(old.uploadId)?.claimed_thread_id),threadId,
    'A pre-receipt group stays unresolved while two native aliases claim the same source ID');
  await web.rpc('fixture/workspace-account',{userId:'different-current-user'});
  assert.deepEqual((await web.read(raw)).attachmentPreviews,[],'accepted attachments remain scoped to the creating account');
  assert.equal((await web.rpc('fixture/stats')).turnStarts,0);
});

test('a scoped attachment creation retry cannot dispatch to another native home or expose an internal key',async t=>{
  for(const [mode,verified] of [['normal',false],['workspace-move',true]] as const)await t.test(mode,async sub=>{
    const f=await identityFixture(sub),web=await f.open('native-a',mode,{viewer:true}),runtime=web.runtime as any;
    const uploadId=await web.upload('scoped.txt','A scoped attachment');
    // The legacy API caller sends the same body without the new recovery marker.
    const input={attachmentIds:[uploadId],clientRequestId:randomUUID(),prompt:'early-complete'};
    const response=await web.postHttp('/api/sessions',input);
    assert.equal(response.statusCode,200,response.body);
    const first=response.json();
    const second=await web.postHttp('/api/sessions',input);
    assert.equal(second.statusCode,200,second.body);
    assert.equal(second.json().conversationId,first.conversationId);
    assert.equal((await web.rpc('fixture/stats')).turnStarts,1);
    const assertNoIdentity=(reply:typeof response)=>{
      assert.equal(reply.json().partial,undefined);
      for(const id of [first.threadId,first.conversationId,'web:'])assert.equal(reply.body.includes(id),false,reply.body);
    };
    await runtime.shutdownServer(runtime.server);
    const nextHome=join(f.root,'native-b');await mkdir(nextHome);
    runtime.options.cwd=nextHome;
    const rejected=await web.postHttp('/api/sessions',input);
    assert.equal(rejected.statusCode,409,rejected.body);
    assert.equal(rejected.json().code,'CONVERSATION_SCOPE_CHANGED');
    assertNoIdentity(rejected);
    assert.equal((await web.rpc('fixture/stats')).turnStarts,0);
    const reopened=await f.open('native-a',mode,{viewer:true});
    const prior=await reopened.postHttp('/api/sessions',input);
    if(verified){
      assert.equal(prior.statusCode,200,prior.body);
      const {threadId,conversationId,canonicalUrl,turnId,recoveredCreation}=prior.json();
      assert.deepEqual({threadId,conversationId,canonicalUrl,turnId,recoveredCreation},{
        threadId:first.threadId,conversationId:first.conversationId,canonicalUrl:first.canonicalUrl,turnId:first.turnId,recoveredCreation:true,
      });
      assert.equal(prior.body.includes('web:'),false,prior.body);
    }else{
      assert.equal(prior.statusCode,504,prior.body);
      assert.equal(prior.json().code,'RUNTIME_RESULT_UNKNOWN');
      assertNoIdentity(prior);
    }
    assert.equal((await reopened.rpc('fixture/stats')).turnStarts,0);
  });
});

test('missing native records never establish a conversation identity',async t=>{
  const f=await identityFixture(t),web=await f.open('native-a','notfound');
  assert.equal((await web.get('/api/conversation-aliases/native/missing')).statusCode,404);
  const db=new DatabaseSync(join(f.dataDir,'metadata.sqlite'));
  try{assert.equal(db.prepare('SELECT count(*) AS n FROM conversation_identities').get()?.n,0);}
  finally{db.close();}
});
