import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import test,{type TestContext} from 'node:test';
import {openAntigravityEditor} from '../src/adapters/antigravity/interactive.ts';
import {acpConversationDriver} from '../src/adapters/antigravity/conversation-driver.ts';
import {Runtime} from '../src/adapters/codex/runtime.ts';
import {Projects} from '../src/projects.ts';
import {buildServer} from '../src/server/app.ts';
import {initializeAuth} from '../src/server/auth.ts';
import type {ConversationTimeline} from '../src/shared/conversation-turns.ts';
import {sha256} from '../src/shared/knowledge.ts';

const peer=fileURLToPath(new URL('./fixtures/conversation-turn-peer.mjs',import.meta.url));
const old='保留独立分支 M5_ORIGINAL_BRANCH。';
const revised='改为临时工作树 M5_REVISED_BRANCH。';
const secret='PRIVATE_SOURCE_M5_ONLY';
type Event={agent:string;method:string;sessionId:string;prompt?:string;clientRequestId?:string;input?:{type:string;text?:string;path?:string}[]};

async function fixture(t:TestContext,scenario='project-memory-new-task'){
  const root=await realpath(await mkdtemp(join(tmpdir(),'first-project-memory-')));
  const home=join(root,'native'),work=join(root,'work'),journal=join(root,'wire.jsonl'),dataDir=join(root,'web');
  await Promise.all([mkdir(home),mkdir(work),writeFile(journal,'')]);
  const projects=new Projects(work);
  const alpha=await projects.create({name:'Alpha',folderName:'alpha'});
  const beta=await projects.create({name:'Beta',folderName:'beta'});
  const origin='http://localhost:3000',host={host:'localhost:3000'},password='isolated-project-memory-password';
  await initializeAuth(dataDir,password);
  const wire=async()=>String(await readFile(journal)).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line) as Event);
  const open:typeof openAntigravityEditor=(cwd,native,options)=>openAntigravityEditor(cwd,native,{
    ...options,launch:()=>spawn(process.execPath,[peer,'antigravity',journal,scenario],{cwd,stdio:'pipe',windowsHide:true,detached:process.platform!=='win32'}),
  });
  let app:Awaited<ReturnType<typeof buildServer>>,runtime:Runtime,headers:Record<string,string>;
  async function openWeb(){
    runtime=new Runtime({executable:process.execPath,args:[peer,'codex',journal,scenario],cwd:home,idleMs:60_000,
      writerLease:async(_home,threadId)=>({released:async()=>(await wire()).some(e=>e.method==='thread/unsubscribe'&&e.sessionId===threadId),close:async()=>{}})});
    app=await buildServer({runtime,projects,dataDir,origin,editorAgents:[
      {id:'codex',label:'Codex',view:'native',available:async()=>true,models:async()=>({models:[]})},
      {id:'antigravity',label:'Antigravity',view:'standard',
        openOwned:(cwd,id,beforeBind)=>open(cwd,id,{beforeBind}),
        conversation:legacy=>acpConversationDriver({agentId:'antigravity',...legacy,open}),available:async()=>true,models:async()=>({models:[]}),open},
    ]});
    runtime.setViewerCount(1);
    const auth=await app.inject({url:'/api/auth/session',headers:host});
    headers={...host,origin,'x-csrf-token':auth.json().csrfToken,cookie:auth.cookies.map(c=>c.name+'='+c.value).join('; ')};
    const login=await app.inject({url:'/api/auth/login',method:'POST',headers,payload:{password}});
    assert.equal(login.statusCode,200,login.body);
    headers.cookie+='; '+login.cookies.map(c=>c.name+'='+c.value).join('; ');
  }
  t.after(async()=>{
    try{await app?.close();}finally{try{await runtime?.close();}finally{await rm(root,{recursive:true,force:true});}}
  });
  await openWeb();
  const restart=async()=>{await app.close();await openWeb();};
  const request=(url:string,payload?:object)=>app.inject({url,method:payload?'POST':'GET',payload,headers});
  async function call(url:string,payload?:object,status=200) {
    const response=await request(url,payload);
    assert.equal(response.statusCode,status,response.body);
    return response.json();
  }
  async function timeline(conversationId:string,count=1):Promise<ConversationTimeline>{
    const url='/api/conversations/'+conversationId+'/timeline';
    for(let i=0;i<160;i++){
      const value=await call(url) as ConversationTimeline;
      if(value.turns.length===count&&value.turns.at(-1)?.status==='completed')return value;
      await delay(20);
    }
    assert.fail(JSON.stringify(await call(url)));
  }
  const create=(prompt:string,projectId=alpha.id)=>({prompt,projectId,clientRequestId:randomUUID(),permissionMode:'ask'});
  const memoryRoute='/api/harness/v1/projects/'+alpha.id+'/memory/commands';
  async function confirm(){
    const original=await call('/api/sessions',create(old+'\n'+secret));
    const proof=await timeline(original.conversationId);
    const source={conversationId:original.conversationId,turnId:proof.turns[0].id,role:'user',quote:old,digest:sha256(old)};
    const proposed=await call(memoryRoute,{type:'propose',commandId:randomUUID(),expectedVersion:0,source},202);
    return (await call(memoryRoute,{type:'confirm',id:proposed.entry.id,commandId:randomUUID(),expectedVersion:1},202)).entry;
  }
  async function uploadImage(){
    const boundary='synthetic-boundary';
    const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
    const payload=Buffer.concat([Buffer.from('--'+boundary+'\r\nContent-Disposition: form-data; name="file"; filename="reference.png"\r\nContent-Type: image/png\r\n\r\n'),image,Buffer.from('\r\n--'+boundary+'--\r\n')]);
    const response=await app.inject({url:'/api/uploads',method:'POST',headers:{...headers,'content-type':'multipart/form-data; boundary='+boundary},payload});
    assert.equal(response.statusCode,200,response.body);
    return response.json().uploadId as string;
  }
  const catalog=await call('/api/project-catalog');
  assert.equal(catalog.state,'ready',JSON.stringify(catalog));
  return {alpha,beta,request,call,create,timeline,wire,confirm,memoryRoute,uploadImage,restart};
}

test('formal first Codex and ACP tasks receive the correct project memory and preserve original content',async t=>{
  const f=await fixture(t);
  const confirmed=await f.confirm();
  const codexRaw='第一条真正的新任务，使用原生图片。';
  const upload=await f.uploadImage();
  const withAttachment={...f.create(codexRaw),attachmentIds:[upload],useLastTaskSettings:true};
  const codex=await f.call('/api/sessions',withAttachment);
  const first=await f.timeline(codex.conversationId);
  assert.ok(first.managed);
  assert.equal(first.turns[0].text,codexRaw);
  assert.equal(first.turns[0].deliveryState,'received');
  assert.equal(first.turns[0].projectMemory?.included[0].version,2);
  const codexWire=(await f.wire()).find(event=>event.clientRequestId===withAttachment.clientRequestId)!;
  assert.match(codexWire.prompt!,/M5_ORIGINAL_BRANCH/);
  assert.doesNotMatch(codexWire.prompt!,new RegExp(secret));
  assert.ok(codexWire.prompt!.endsWith(codexRaw));
  assert.equal(codexWire.input?.[1].type,'localImage');
  assert.ok(codex.lastTaskSettings.lastUsed.model);
  const native=await f.call('/api/sessions/'+codex.threadId);
  const content=native.thread.turns[0].items.find((item:{type:string})=>item.type==='userMessage').content;
  assert.equal(content[0].text,codexRaw);
  assert.equal(content[1].type,'localImage');
  assert.equal(native.attachmentPreviews[0].uploadId,upload);
  const bogus=(await f.request(f.memoryRoute,{type:'propose',commandId:randomUUID(),expectedVersion:0,source:{
    conversationId:codex.conversationId,turnId:first.turns[0].id,role:'user',quote:old,digest:sha256(old),
  }}));
  assert.equal(bogus.statusCode,409,bogus.body);

  const corrected=await f.call(f.memoryRoute,{type:'correct',id:confirmed.id,commandId:randomUUID(),expectedVersion:2,text:revised},202);
  const acpRaw='首条 Antigravity 任务原文。';
  const acpInput={agentId:'antigravity',projectId:f.alpha.id,clientRequestId:randomUUID(),prompt:acpRaw,model:'synthetic-gemini',effort:'high'};
  const [acp,duplicate]=await Promise.all([f.call('/api/sessions',acpInput),f.call('/api/sessions',acpInput)]);
  assert.equal(acp.conversationId,duplicate.conversationId);
  const editor=await f.call('/api/agent-conversations/'+acp.threadId);
  assert.equal(editor.title,acpRaw);
  assert.equal(editor.turns[0].text,acpRaw);
  const acpTimeline=await f.timeline(acp.conversationId);
  assert.equal(acpTimeline.turns[0].projectMemory?.included[0].version,3);
  const acpWire=(await f.wire()).filter(event=>event.method==='session/prompt');
  assert.equal(acpWire.length,1);
  assert.match(acpWire[0].prompt!,/M5_REVISED_BRANCH/);
  assert.doesNotMatch(acpWire[0].prompt!,/M5_ORIGINAL_BRANCH/);
  assert.ok(acpWire[0].prompt!.endsWith(acpRaw));

  const otherInput=f.create('独立项目原文。',f.beta.id);
  const [other,otherRetry]=await Promise.all([f.call('/api/sessions',otherInput),f.call('/api/sessions',otherInput)]);
  assert.equal(other.threadId,otherRetry.threadId);
  const otherWire=(await f.wire()).filter(event=>event.clientRequestId===otherInput.clientRequestId);
  assert.deepEqual(otherWire.map(event=>event.prompt),[otherInput.prompt]);
  assert.equal((await f.timeline(other.conversationId)).turns[0].projectMemory,undefined);

  await f.call(f.memoryRoute,{type:'revoke',id:confirmed.id,commandId:randomUUID(),expectedVersion:corrected.entry.version},202);
  const legacy=await f.request('/api/sessions/'+codex.threadId+'/messages',{clientRequestId:randomUUID(),text:'old send entry'});
  assert.equal(legacy.statusCode,409,legacy.body);
  assert.equal(legacy.json().code,'CONVERSATION_USE_CANONICAL_WRITER');
  const next='撤销后的同端任务。';
  await f.call('/api/conversations/'+codex.conversationId+'/messages',{clientRequestId:randomUUID(),expectedVersion:first.version,
    agentId:'codex',text:next,permissionMode:'ask'});
  const later=await f.timeline(codex.conversationId,2);
  assert.equal(later.turns[1].text,next);
  assert.equal(later.turns[1].projectMemory?.replacesPrevious,true);
  const continuation=(await f.wire()).filter(item=>item.sessionId===codex.threadId&&item.method==='turn/start').at(-1)!;
  assert.match(continuation.prompt!,/Replace all previously supplied project memory/);
  assert.doesNotMatch(continuation.prompt!,/M5_ORIGINAL_BRANCH|M5_REVISED_BRANCH/);
});

test('lost Codex first result recovers the existing turn by request key after Web restart',async t=>{
  const f=await fixture(t,'project-memory-receipt');
  await f.confirm();
  const input=f.create('Synthetic native receipt loss.');
  const lost=await f.request('/api/sessions',input);
  assert.equal(lost.statusCode,504,lost.body);
  assert.equal(lost.json().code,'RUNTIME_RESULT_UNKNOWN');
  const wireBefore=(await f.wire()).filter(event=>event.clientRequestId===input.clientRequestId);
  assert.equal(wireBefore.length,1);
  await f.restart();
  const recovered=await f.call('/api/sessions',input);
  assert.equal(recovered.threadId,wireBefore[0].sessionId);
  assert.equal((await f.timeline(recovered.conversationId)).turns[0].text,input.prompt);
  assert.equal((await f.wire()).filter(event=>event.clientRequestId===input.clientRequestId).length,1);
});

test('a pre-existing plain thread keeps its legacy send and can read memory through the unified entry',async t=>{
  const f=await fixture(t);
  const existing=await f.call('/api/sessions',f.create('A pure text conversation before project approval.'));
  assert.equal((await f.timeline(existing.conversationId)).managed,false);
  await f.confirm();
  const legacy={text:'Use the old same-agent message entry.',clientRequestId:randomUUID(),permissionMode:'ask'};
  await f.call('/api/sessions/'+existing.threadId+'/messages',legacy);
  const afterLegacy=await f.timeline(existing.conversationId,2);
  assert.equal(afterLegacy.turns[1].projectMemory,undefined);
  assert.deepEqual((await f.wire()).filter(event=>event.clientRequestId===legacy.clientRequestId).map(event=>event.prompt),[legacy.text]);

  await f.call('/api/conversations/'+existing.conversationId+'/messages',{expectedVersion:afterLegacy.version,
    agentId:'codex',text:'Use the unified same-agent entry.',clientRequestId:randomUUID(),permissionMode:'ask'});
  const afterUnified=await f.timeline(existing.conversationId,3);
  assert.equal(afterUnified.turns[2].projectMemory?.included[0].version,2);
  const sent=(await f.wire()).filter(event=>event.sessionId===existing.threadId&&event.method==='turn/start');
  assert.equal(sent.length,3);
  assert.match(sent[2].prompt!,/M5_ORIGINAL_BRANCH/);
});
