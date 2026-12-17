import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {Runtime} from '../src/codex/runtime.ts';
import {Projects} from '../src/projects.ts';
import {buildServer} from '../src/server/app.ts';
import {initializeAuth} from '../src/server/auth.ts';
import type {ConversationTimeline} from '../src/harness.ts';
import {openAntigravityEditor} from '../src/adapters/antigravity/interactive.ts';
import {acpFingerprint,mergeAcpReplayGap,observeAcpReplay,reconcileAcpReplayGap} from '../src/orchestration/acp-replay.ts';

test('a registered ACP replay gap is durable, deduplicated and travels as a partial history receipt',async t=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'foreground-agents-')));
  const dataDir=join(root,'web'),native=join(root,'native'),workRoot=join(root,'work'),project=join(workRoot,'project');
  const peer=join(dataDir,'paper-kite.mjs'),journal=join(root,'kite.jsonl'),nativeLog=join(root,'codex.jsonl');
  const origin='http://localhost:3000',host={host:'localhost:3000'},password='synthetic-foreground-passphrase';
  await Promise.all([mkdir(dataDir),mkdir(native),mkdir(project,{recursive:true}),writeFile(journal,''),writeFile(nativeLog,'')]);
  await writeFile(peer,await readFile(fileURLToPath(new URL('./fixtures/foreground-acp-replay-peer.mjs',import.meta.url))));
  const configured={id:'paper-kite',label:'Paper Kite',command:process.execPath,args:[peer,journal]};
  const broken={...configured,id:'missing-kite',label:'Missing Kite',command:join(root,'missing.exe')};
  const basic={...configured,id:'basic-kite',label:'Basic Kite',args:[peer,journal,'limited']};
  await writeFile(join(dataDir,'foreground-agents.json'),JSON.stringify({agents:[configured,broken,basic,{...configured,id:'codex'},
    {...configured,id:'conflict'},{...configured,id:'conflict'},{...configured,id:'relative',command:'node'},
    {...configured,id:'relative-script',args:['from-project.mjs',journal]}]}));
  await writeFile(join(project,'foreground-agents.json'),JSON.stringify({agents:[{...configured,id:'project-kite'}]}));
  await initializeAuth(dataDir,password);
  const projects=new Projects(workRoot),projectId=(await projects.list())[0]!.id;
  let app:Awaited<ReturnType<typeof buildServer>>|undefined,headers:Record<string,string>,runtime:Runtime;
  const close=async()=>{await app?.close();app=undefined;await runtime?.close();};
  t.after(async()=>{try{await close();}finally{await rm(root,{recursive:true,force:true});}});
  const open=async()=>{
    const codexPeer=fileURLToPath(new URL('./fixtures/conversation-turn-peer.mjs',import.meta.url));
    runtime=new Runtime({executable:process.execPath,args:[codexPeer,'codex',nativeLog,'foreground-registry'],cwd:native,
      writerLease:async(_home,id)=>({released:async()=>(await readFile(nativeLog,'utf8')).includes('"method":"thread/unsubscribe","sessionId":"'+id+'"'),close:async()=>{}}),
    });
    app=await buildServer({runtime,projects,dataDir,origin});
    runtime.setViewerCount(1);
    const auth=await app.inject({url:'/api/auth/session',headers:host});
    headers={...host,origin,'x-csrf-token':auth.json().csrfToken,cookie:auth.cookies.map(c=>c.name+'='+c.value).join('; ')};
    const login=await app.inject({url:'/api/auth/login',method:'POST',headers,payload:{password}});
    assert.equal(login.statusCode,200,login.body);
    headers.cookie+='; '+login.cookies.map(c=>c.name+'='+c.value).join('; ');
  };
  const get=(url:string)=>app!.inject({url,headers});
  const post=(url:string,payload:object)=>app!.inject({url,method:'POST',headers,payload});
  await open();
  const agents=(await get('/api/agents')).json().agents;
  assert.ok(agents.some((a:{id:string;available:boolean})=>a.id==='paper-kite'&&a.available),'configured agent is advertised');
  assert.ok(agents.some((a:{id:string;available:boolean})=>a.id==='missing-kite'&&!a.available),'missing executable is isolated');
  assert.ok(!agents.some((a:{id:string})=>['project-kite','relative','relative-script','conflict'].includes(a.id)));
  assert.equal(agents.filter((a:{id:string})=>a.id==='codex').length,1);
  assert.ok(!JSON.stringify(agents).includes(peer));
  assert.equal(await readFile(journal,'utf8'),'');
  const catalog=await get('/api/agents/paper-kite/models?projectId='+projectId);
  assert.equal(catalog.statusCode,200,catalog.body);
  assert.equal(catalog.json().defaultModel,'fixture-model');
  const first={agentId:'paper-kite',projectId,clientRequestId:randomUUID(),prompt:'你好'};
  const created=await post('/api/sessions',first);
  assert.equal(created.statusCode,200,created.body);
  const url='/api/conversations/'+created.json().conversationId;
  const read=async()=>{
    const response=await get(url+'/timeline');assert.equal(response.statusCode,200,response.body);
    return response.json<ConversationTimeline>();
  };
  const terminal=async(n:number)=>{
    for(let i=0;i<160;i++){
      const snapshot=await read();
      const last=snapshot.turns.at(-1);
      if(snapshot.turns.length===n&&last&&['completed','failed','unknown'].includes(last.status)){
        assert.equal(last.status,'completed',last.error);
        return snapshot;
      }
      await delay(25);
    }
    assert.fail(JSON.stringify(await read()));
  };
  const initial=await terminal(1);
  const replay=await post('/api/sessions',first);
  assert.equal(replay.statusCode,200,replay.body);
  assert.equal(replay.json().conversationId,initial.conversationId);
  assert.equal(initial.projectId,projectId);
  assert.match(initial.turns[0].reply,/Paper Kite/);
  const quote=initial.turns[0].reply;
  const memory='/api/harness/v1/projects/'+projectId+'/memory/commands';
  const proposed=await post(memory,{type:'propose',commandId:randomUUID(),expectedVersion:0,source:{
    conversationId:initial.conversationId,turnId:initial.turns[0].id,role:'assistant',quote,
    digest:createHash('sha256').update(quote).digest('hex'),
  }});
  assert.equal(proposed.statusCode,202,proposed.body);
  const entry=proposed.json().entry;
  const confirmed=await post(memory,{type:'confirm',commandId:randomUUID(),expectedVersion:entry.version,id:entry.id});
  assert.equal(confirmed.statusCode,202,confirmed.body);
  const replacedPolicy=await post(url+'/messages',{agentId:'paper-kite',text:'never sent',expectedVersion:initial.version,
    clientRequestId:randomUUID(),permissionMode:'full-access'});
  assert.equal(replacedPolicy.statusCode,409,replacedPolicy.body);
  const send=async(snapshot:ConversationTimeline,agentId:string)=>post(url+'/messages',{agentId,text:'你好',expectedVersion:snapshot.version,
    clientRequestId:randomUUID(),permissionMode:agentId==='codex'?'ask':'prompt'});
  const toNative=await send(initial,'codex');assert.equal(toNative.statusCode,200,toNative.body);
  const switched=await terminal(2);
  assert.equal(switched.bindings.length,2);
  const external='ABI-EXTERNAL-0721 is required on every output.';
  await writeFile(journal+'.native-update',external);
  await close();await open();
  const back=await send(await read(),'paper-kite');assert.equal(back.statusCode,200,back.body);
  const resumed=await terminal(3);
  assert.equal(resumed.bindings.find(x=>x.agentId==='paper-kite')?.nativeSessionId,initial.bindings[0].nativeSessionId);
  const wire=(await readFile(journal,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  assert.ok(wire.some(e=>e.method==='session/load'&&e.params.cwd===project));
  assert.ok(wire.filter(e=>e.workingDirectory).every(e=>e.workingDirectory===dataDir));
  assert.equal(wire.filter(e=>e.method==='session/prompt').length,2);
  assert.match(wire.filter(e=>e.method==='session/prompt')[1].params.prompt[0].text,/Approved project memory/);
  assert.ok(wire.some(e=>e.method==='fixture/external-history-replayed'&&e.text===external));
  const versioned=(snapshot:ConversationTimeline,ack=false)=>({agentId:'codex',permissionMode:'ask',text:'你好',
    expectedVersion:snapshot.version,...(ack&&{handoffSelection:{requiredTurnIds:[initial.turns[0].id],acknowledgeAcpReplay:true}})});
  const coverage=await post(url+'/handoff/preview',versioned(resumed));
  assert.equal(coverage.statusCode,200,coverage.body);
  const proof=coverage.json().acpReplayGaps;
  const digest=(text:string)=>createHash('sha256').update(text).digest('hex');
  assert.deepEqual(proof.flatMap((entry:any)=>entry.fragments.map((part:any)=>part.digest)),[digest(external),digest('acknowledged external constraint')]);
  assert.doesNotMatch(coverage.body,/ABI-EXTERNAL|Foreign session|After response|acknowledged external constraint/);
  const unresolvedReference=await post(url+'/messages',{...versioned(resumed),text:'Read [turn:unknown-replay-item]',clientRequestId:randomUUID()});
  assert.equal(unresolvedReference.statusCode,409,unresolvedReference.body);
  assert.equal(unresolvedReference.json().code,'HANDOFF_DEPENDENCY_MISSING');
  const signed=await post(url+'/handoff/preview',versioned(resumed,true));
  assert.equal(signed.statusCode,200,signed.body);
  const staleToken=signed.json().selectionDigest;
  assert.match(staleToken,/^[a-f0-9]{64}$/);
  await close();await open();
  assert.deepEqual((await read()).acpReplayGaps,proof);
  assert.equal((await send(await read(),'paper-kite')).statusCode,200);
  const repeated=await terminal(4);
  assert.deepEqual(repeated.acpReplayGaps,proof,'known Web prompt replays and duplicate external fragments do not increase the gap');
  await writeFile(journal+'.native-update','NEW ABI EXTERNAL constraint');
  await close();await open();
  assert.equal((await send(await read(),'paper-kite')).statusCode,200);
  const updated=await terminal(5);
  assert.equal(updated.acpReplayGaps?.[0]?.fragments.length,3);
  const stale=await post(url+'/messages',{...versioned(updated,true),clientRequestId:randomUUID(),handoffDigest:staleToken});
  assert.equal(stale.statusCode,409,stale.body);
  assert.equal(stale.json().code,'HANDOFF_SELECTION_CHANGED');
  const beforeAccount=await post(url+'/handoff/preview',versioned(updated,true));
  assert.equal(beforeAccount.statusCode,200,beforeAccount.body);
  const changeAccount=(userId:string,workspaceId?:string)=>runtime.withConversationScope(undefined,async()=>
    (await (runtime as any).getServer()).request('fixture/account',{userId,workspaceId}));
  await changeAccount('synthetic-user','unexpected-workspace');
  const wrongAccount=await post(url+'/messages',{...versioned(updated,true),clientRequestId:randomUUID(),handoffDigest:beforeAccount.json().selectionDigest});
  assert.equal(wrongAccount.statusCode,409,wrongAccount.body);
  assert.equal(wrongAccount.json().code,'CONVERSATION_BINDING_CHANGED');
  await changeAccount('synthetic-user');
  const reviewed=await post(url+'/handoff/preview',versioned(updated,true));
  assert.equal(reviewed.statusCode,200,reviewed.body);
  const changedRequest=await post(url+'/messages',{...versioned(updated,true),text:'The request changed after review.',
    clientRequestId:randomUUID(),handoffDigest:reviewed.json().selectionDigest});
  assert.equal(changedRequest.statusCode,409,changedRequest.body);
  assert.equal(changedRequest.json().code,'HANDOFF_SELECTION_CHANGED');
  const command={...versioned(updated,true),clientRequestId:randomUUID(),handoffDigest:reviewed.json().selectionDigest};
  const responses=await Promise.all([post(url+'/messages',command),post(url+'/messages',command)]);
  assert.deepEqual(responses.map(response=>response.statusCode),[200,200]);
  const transferred=await terminal(6);
  const nativeRequests=(await readFile(nativeLog,'utf8')).trim().split('\n').map(line=>JSON.parse(line)).filter(e=>e.method==='turn/start');
  assert.equal(nativeRequests.length,2);
  assert.ok(nativeRequests[1].prompt.includes('你好，来自 Paper Kite。'));
  assert.ok(!nativeRequests[1].prompt.includes('ABI-EXTERNAL-0721'));
  assert.ok(!nativeRequests[1].prompt.includes('NEW ABI EXTERNAL'));
  assert.ok(!transferred.turns.some(turn=>turn.text===external));
  assert.deepEqual(transferred.turns.at(-1)?.handoff?.acpReplayGaps,reviewed.json().acpReplayGaps);
  assert.equal(transferred.turns.at(-1)?.handoff?.handoffSelection?.acknowledgeAcpReplay,true);
  await close();await open();
  const saved=await read();
  assert.deepEqual(saved.turns.at(-1)?.handoff?.acpReplayGaps,reviewed.json().acpReplayGaps);
  const automatic=await post(url+'/messages',{...versioned(saved),text:'继续核对已经送达的内容。',clientRequestId:randomUUID()});
  assert.equal(automatic.statusCode,200,automatic.body);
  const afterAutomatic=await terminal(7);
  assert.equal(afterAutomatic.turns.at(-1)?.handoff?.selectionDigest,undefined);
  assert.deepEqual(afterAutomatic.turns.at(-1)?.handoff?.acpReplayGaps,reviewed.json().acpReplayGaps);
  const delivered=(await readFile(nativeLog,'utf8')).trim().split('\n').map(line=>JSON.parse(line)).filter(e=>e.method==='turn/start');
  assert.equal(delivered.length,3);
  assert.match(delivered[2].prompt,/Missing fragments: 3\./);
  assert.doesNotMatch(delivered[2].prompt,/Paper Kite|ABI-EXTERNAL|NEW ABI EXTERNAL/);
  await close();
  await writeFile(join(dataDir,'foreground-agents.json'),JSON.stringify({agents:[{...configured,args:[peer,journal,'full']}]}));
  await open();
  assert.equal((await get(url+'/timeline')).statusCode,409);
  const wrongCommand=await send(saved,'paper-kite');
  assert.equal(wrongCommand.statusCode,409,wrongCommand.body);
  assert.equal(wrongCommand.json().code,'CONVERSATION_BINDING_CHANGED');
  assert.equal((await readFile(journal,'utf8')).trim().split('\n').map(line=>JSON.parse(line)).filter(e=>e.method==='session/prompt').length,4);
});

test('exact anonymous fragments can reproduce a Web prompt while replayed foreign roles remain unattributed',()=>{
  const text='Approved project memory 🎋',known=[acpFingerprint('user',text)];
  const split=text.indexOf('🎋')+1;
  const chunks=[{role:'user' as const,text:text.slice(0,split)},{role:'user' as const,text:text.slice(split)}];
  assert.equal(observeAcpReplay({chunks},known),undefined);
  const extra={role:'assistant' as const,text};
  const gap=observeAcpReplay({chunks:[...chunks,extra,extra]},known);
  assert.deepEqual(gap,{fragments:[acpFingerprint('assistant',text)]});
  assert.deepEqual(mergeAcpReplayGap(gap,gap),gap);
  assert.equal(reconcileAcpReplayGap(gap,[acpFingerprint('assistant',text)]),undefined);
  assert.deepEqual(reconcileAcpReplayGap(gap,[acpFingerprint('user',text)]),gap);
});

test('ACP replay limits are reported without retaining oversized text and a wrong native response rejects the binding',async t=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'acp-replay-bounds-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const peer=fileURLToPath(new URL('./fixtures/foreground-acp-replay-peer.mjs',import.meta.url));
  const open=(mode:string)=>openAntigravityEditor(root,'synthetic-antigravity-session',{
    configuredAgent:'Paper Kite',launch:()=>spawn(process.execPath,[peer,join(root,mode+'.jsonl'),mode],
      {cwd:root,stdio:'pipe',windowsHide:true,detached:process.platform!=='win32'}),
  });
  const limited=await open('overflow');
  try{
    assert.deepEqual(limited.takeReplay?.(),{chunks:[],limited:true});
    assert.equal(limited.takeReplay?.(),undefined);
  }finally{await limited.close(false);}
  await assert.rejects(open('wrong-binding'),/did not confirm the expected native session/);
});
