import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {ConversationTurns} from '../src/orchestration/conversation-turns.ts';
import type {ConversationDriver} from '../src/shared/conversation-turn-driver.ts';
import type {ConversationTimeline} from '../src/shared/conversation-turns.ts';
import {initializeAuth} from '../src/server/auth.ts';
import {buildServer} from '../src/server/app.ts';
import {Projects} from '../src/projects.ts';
import {AgentRegistry} from '../src/shared/agent-registry.ts';

test('a broken provider probe leaves other providers available',async()=>{
  const common={label:'Test',view:'standard' as const,models:async()=>({models:[]})};
  const registry=new AgentRegistry([
    {...common,id:'broken',available:()=>{throw Error('fixture probe failed');}},
    {...common,id:'healthy',available:async()=>true},
  ]);
  assert.deepEqual((await registry.list()).map(({id,available})=>[id,available]),[['broken',false],['healthy',true]]);
});

test('an arbitrary foreground driver exposes declared operations and negotiated target evidence',async t=>{
  const root=await mkdtemp(join(tmpdir(),'provider-capability-'));
  const db=new DatabaseSync(join(root,'state.sqlite'));
  const driver:ConversationDriver={
    attachments:true,queue:{permissionMode:'prompt'},inspect:async()=>({turns:[]}),
    capabilities:async()=>({models:[{id:'model-a',label:'A'}],permissions:[],attachmentTypes:['image'],sessionCapabilities:{resume:true,close:false}}),
    open:async()=>({}),run:async()=>({status:'completed'}),release:async()=>true,
  };
  const turns=new ConversationTurns(db,async()=>({agentId:'paper-kite',cwd:root,scope:'synthetic'}),{'paper-kite':driver},()=>{});
  t.after(async()=>{await turns.close();db.close();await rm(root,{recursive:true,force:true});});
  const caps=await turns.capabilities('synthetic','paper-kite');
  assert.equal(caps.operations?.models.state,'supported');
  assert.equal(caps.operations?.efforts.state,'unsupported');
  assert.deepEqual(caps.operations?.attachments,{state:'supported',types:['image']});
  assert.equal(caps.operations?.queue.state,'supported');
  assert.equal(caps.operations?.steer.state,'unsupported');
  assert.equal(caps.operations?.resume.state,'supported');
  assert.equal(caps.operations?.writeCeiling.state,'unsupported');
});

test('a model discovery finishing during shutdown does not reopen conversation storage',async()=>{
  const db=new DatabaseSync(':memory:');
  const started=Promise.withResolvers<void>(),finish=Promise.withResolvers<{models:[]}>();
  const catalog=async()=>({models:[]});
  const agent={id:'paper-kite',label:'Paper Kite',view:'standard' as const,available:async()=>true,discoverModels:catalog,models:catalog};
  const driver:ConversationDriver={inspect:async()=>({turns:[]}),open:async()=>({}),run:async()=>({status:'completed'}),release:async()=>true};
  const turns=new ConversationTurns(db,async()=>({agentId:agent.id,cwd:process.cwd(),scope:'synthetic'}),{[agent.id]:driver},
    undefined,undefined,undefined,undefined,{get:()=>agent,read:()=>{started.resolve();return finish.promise;}});
  const pending=turns.capabilities('synthetic',agent.id,{mode:'discovery'});
  await started.promise;
  await turns.close();
  db.close();
  finish.resolve({models:[]});
  await assert.rejects(pending,{code:'CONVERSATION_CAPABILITY_UNAVAILABLE'});
});

test('third-party model refresh, attachments and queue use the registered capability on authenticated routes',async t=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'provider-capability-wire-')));
  const dataDir=join(root,'web'),workRoot=join(root,'work'),journal=join(root,'wire.jsonl'),disabledJournal=join(root,'disabled.jsonl');
  await Promise.all([mkdir(dataDir),mkdir(join(workRoot,'project'),{recursive:true}),writeFile(journal,''),writeFile(disabledJournal,'')]);
  const peer=fileURLToPath(new URL('./fixtures/foreground-acp-peer.mjs',import.meta.url));
  const agent={id:'paper-kite',label:'Paper Kite',command:process.execPath,args:[peer,journal,'attachments'],capabilities:{attachments:true,queue:true}};
  await writeFile(join(dataDir,'foreground-agents.json'),JSON.stringify({agents:[agent,{
    ...agent,id:'plain-kite',args:[peer,disabledJournal,'attachments'],capabilities:{attachments:false,queue:false},
  }]}));
  const password='synthetic-provider-capability-passphrase',origin='http://localhost:3000';
  await initializeAuth(dataDir,password);
  const projects=new Projects(workRoot),projectId=(await projects.list())[0].id;
  const app=await buildServer({dataDir,projects,origin});
  t.after(async()=>{try{await app.close();}finally{await rm(root,{recursive:true,force:true});}});
  const signIn=async()=>{
    const host={host:'localhost:3000'};
    const auth=await app.inject({url:'/api/auth/session',headers:host});
    const headers={...host,origin,'x-csrf-token':auth.json().csrfToken,cookie:auth.cookies.map(c=>c.name+'='+c.value).join('; ')};
    const login=await app.inject({url:'/api/auth/login',method:'POST',headers,payload:{password}});
    assert.equal(login.statusCode,200,login.body);
    headers.cookie+='; '+login.cookies.map(c=>c.name+'='+c.value).join('; ');
    return headers;
  };
  const headers=await signIn();
  const get=(url:string)=>app.inject({url,headers});
  const post=(url:string,payload:object)=>app.inject({url,headers,payload,method:'POST'});
  const wire=async(path=journal)=>(await readFile(path,'utf8')).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));
  const global=(await get('/api/agents')).json().agents;
  assert.equal(global.find(entry=>entry.id==='paper-kite').operations.queue.state,'supported');
  assert.equal(global.find(entry=>entry.id==='plain-kite').operations.attachments.state,'unsupported');
  const modelUrl='/api/agents/paper-kite/models?projectId='+projectId;
  for(const url of [modelUrl,modelUrl+'&refresh=1']){
    const result=await get(url);
    assert.equal(result.statusCode,200,result.body);
    assert.equal(result.json().defaultModel,'fixture-model');
    assert.deepEqual(result.json().operations.attachments.types,['image','text']);
  }
  assert.equal((await wire()).filter(event=>event.method==='initialize').length,2);
  const upload=async(name:string,text:string,type:string,session=headers)=>{
    const form=new FormData();form.set('file',new Blob([text],{type}),name);
    const request=new Request(origin+'/api/uploads',{method:'POST',body:form});
    const response=await app.inject({method:'POST',url:'/api/uploads',headers:{...session,'content-type':request.headers.get('content-type')!},
      payload:Buffer.from(await request.arrayBuffer())});
    assert.equal(response.statusCode,200,response.body);
    return response.json().uploadId as string;
  };
  const description=await upload('description.txt','synthetic description','text/plain');
  const start=(agentId:string,attachmentIds?:string[])=>post('/api/sessions',{agentId,projectId,clientRequestId:randomUUID(),
    prompt:'Request a synthetic approval.',attachmentIds});
  const denied=await start('plain-kite',[description]);
  assert.equal(denied.statusCode,415,denied.body);
  assert.equal((await wire(disabledJournal)).filter(event=>event.method==='session/prompt').length,0);
  const foreign=await upload('foreign.txt','separate owner','text/plain');
  const uploadDb=new DatabaseSync(join(dataDir,'uploads.sqlite'));
  try{uploadDb.prepare('UPDATE uploads SET owner_id=? WHERE id=?').run('synthetic-other-owner',foreign);}
  finally{uploadDb.close();}
  assert.equal((await start('paper-kite',[foreign])).statusCode,404);
  const pdf=await upload('document.pdf','%PDF-1.7\n','application/pdf');
  assert.equal((await start('paper-kite',[pdf])).statusCode,415);
  const created=await start('paper-kite',[description]);
  assert.equal(created.statusCode,200,created.body);
  const path='/api/conversations/'+created.json().conversationId;
  const until=async(check:(snapshot:ConversationTimeline)=>boolean)=>{
    for(let attempt=0;attempt<120;attempt++){
      const result=await get(path+'/timeline');assert.equal(result.statusCode,200,result.body);
      const snapshot=result.json<ConversationTimeline>();
      if(check(snapshot))return snapshot;
      await delay(25);
    }
    assert.fail('The requested state was not observed in the timeline');
  };
  const pending=await until(snapshot=>!!snapshot.turns[0]?.permission);
  assert.equal(pending.queueAvailable,true);
  const active=pending.turns[0];
  const queue={clientRequestId:randomUUID(),expectedTurnId:active.id,text:'queued precisely once'};
  const queued=await post(path+'/queue',queue);
  assert.equal(queued.statusCode,200,queued.body);
  assert.equal((await post(path+'/queue',queue)).statusCode,200);
  assert.equal((await wire()).filter(event=>event.method==='session/prompt').length,1);
  const answered=await post(path+'/permissions',{expectedVersion:queued.json().version,turnId:active.id,requestId:active.permission!.id,
    optionId:'once',clientRequestId:randomUUID()});
  assert.equal(answered.statusCode,200,answered.body);
  const complete=await until(snapshot=>snapshot.turns.length===2&&snapshot.turns[1].status==='completed');
  assert.ok(complete.turns.every(turn=>turn.agentId==='paper-kite'));
  const prompts=(await wire()).filter(event=>event.method==='session/prompt');
  assert.equal(prompts.length,2);
  assert.equal(prompts[0].params.prompt.find(block=>block.type==='resource').resource.text,'synthetic description');
  assert.equal(prompts[1].params.prompt[0].text,'queued precisely once');
  assert.equal((await start('paper-kite',[description])).statusCode,409);
  assert.equal((await wire()).filter(event=>event.method==='session/prompt').length,2);
});
