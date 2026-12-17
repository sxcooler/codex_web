import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {appendFile,copyFile,link,mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {Runtime} from '../src/codex/runtime.ts';
import {Projects} from '../src/projects.ts';
import {buildServer} from '../src/server/app.ts';
import {initializeAuth} from '../src/server/auth.ts';
import {configuredForegroundAgents} from '../src/adapters/foreground-acp.ts';
import type {ConversationTimeline} from '../src/harness.ts';

test('only a registered agy executable receives the Web auto-update override',async t=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'acp-update-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const agy=join(root,process.platform==='win32'?'agy.exe':'agy');
  await link(process.execPath,agy).catch(()=>copyFile(process.execPath,agy));
  const entry=join(root,'env.mjs'),probe=join(root,'env.json');
  const peer=await readFile(new URL('./fixtures/foreground-acp-peer.mjs',import.meta.url),'utf8');
  await writeFile(entry,"import {writeFileSync} from 'node:fs';\nwriteFileSync("+JSON.stringify(probe)+",JSON.stringify(process.env.AGY_CLI_DISABLE_AUTO_UPDATE??null));\n"+peer);
  for(const [command,expected] of [[agy,'true'],[process.execPath,null]] as const){
    await writeFile(join(root,'foreground-agents.json'),JSON.stringify({agents:[{id:'custom',label:'Custom',command,args:[entry,join(root,'wire.jsonl')]}]}));
    const [agent]=configuredForegroundAgents(root,new Set(),()=>{});
    await agent.models(root);
    assert.equal(JSON.parse(await readFile(probe,'utf8')),expected);
  }
});

test('a configured ACP process inherits its explicit native directories and cannot resume after they change',async t=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'acp-profile-')));
  const home=join(root,'home'),other=join(root,'other'),sqlite=join(root,'sqlite');
  const entry=join(root,'profile.mjs'),probe=join(root,'profile.json');
  const environment=['CODEX_HOME','CODEX_SQLITE_HOME'] as const;
  const before=environment.map(key=>process.env[key]);
  t.after(async()=>{
    for(const [i,key] of environment.entries())if(before[i]===undefined)delete process.env[key];else process.env[key]=before[i];
    await rm(root,{recursive:true,force:true});
  });
  await Promise.all([home,other,sqlite].map(path=>mkdir(path)));
  const fixture=fileURLToPath(new URL('./fixtures/foreground-acp-peer.mjs',import.meta.url));
  const source=await readFile(fixture,'utf8');
  await writeFile(entry,"import { writeFileSync } from 'node:fs';\nwriteFileSync("+JSON.stringify(probe)+", JSON.stringify([process.env.CODEX_HOME,process.env.CODEX_SQLITE_HOME]));\n"+source);
  const declared={id:'profile-test',label:'Profile',command:process.execPath,args:[entry,join(root,'wire.jsonl')],identityConfig:'codex-profile'};
  await writeFile(join(root,'foreground-agents.json'),JSON.stringify({agents:[declared]}));
  const load=()=>configuredForegroundAgents(root,new Set(),()=>{})[0];
  process.env.CODEX_HOME=home;process.env.CODEX_SQLITE_HOME=sqlite;
  const agent=load(),scope=agent.commandIdentity!();
  await agent.models(root);
  assert.deepEqual(JSON.parse(await readFile(probe,'utf8')),[home,sqlite]);
  assert.ok(scope);
  process.env.CODEX_HOME=other;
  assert.equal(agent.commandIdentity!(),undefined);
  assert.notEqual(load().commandIdentity!(),scope);
});

test('one trusted ACP registration authorizes real foreground routes',async t=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'foreground-agents-')));
  const dataDir=join(root,'web'),native=join(root,'native'),workRoot=join(root,'work'),project=join(workRoot,'project');
  const peer=join(dataDir,'paper-kite.mjs'),journal=join(root,'kite.jsonl'),nativeLog=join(root,'codex.jsonl');
  const origin='http://localhost:3000',host={host:'localhost:3000'},password='synthetic-foreground-passphrase';
  await Promise.all([mkdir(dataDir),mkdir(native),mkdir(project,{recursive:true}),writeFile(journal,''),writeFile(nativeLog,'')]);
  await writeFile(peer,await readFile(fileURLToPath(new URL('./fixtures/foreground-acp-peer.mjs',import.meta.url))));
  const configured={id:'paper-kite',label:'Paper Kite',command:process.execPath,args:[peer,journal]};
  const broken={...configured,id:'missing-kite',label:'Missing Kite',command:join(root,'missing.exe')};
  const basic={...configured,id:'basic-kite',label:'Basic Kite',args:[peer,journal,'limited']};
  await writeFile(join(dataDir,'foreground-agents.json'),JSON.stringify({agents:[configured,broken,basic,{...configured,id:'codex'},
    {...configured,id:'conflict'},{...configured,id:'conflict'},{...configured,id:'relative',command:'node'},
    {...configured,id:'relative-script',args:['from-project.mjs',journal]}]}));
  await writeFile(join(project,'foreground-agents.json'),JSON.stringify({agents:[{...configured,id:'project-kite'}]}));
  await initializeAuth(dataDir,password);
  const projects=new Projects(workRoot),projectId=(await projects.list())[0]!.id;
  let app:Awaited<ReturnType<typeof buildServer>>|undefined,headers:Record<string,string>;
  t.after(async()=>{try{await app?.close();}finally{await rm(root,{recursive:true,force:true});}});
  const open=async()=>{
    const codexPeer=fileURLToPath(new URL('./fixtures/conversation-turn-peer.mjs',import.meta.url));
    const runtime=new Runtime({executable:process.execPath,args:[codexPeer,'codex',nativeLog,'foreground-registry'],cwd:native,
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
      if(snapshot.turns.length===n&&snapshot.turns.at(-1)?.status==='completed')return snapshot;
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
  const replacedPolicy=await post(url+'/messages',{agentId:'paper-kite',text:'never sent',expectedVersion:initial.version,
    clientRequestId:randomUUID(),permissionMode:'full-access'});
  assert.equal(replacedPolicy.statusCode,409,replacedPolicy.body);
  const send=async(snapshot:ConversationTimeline,agentId:string)=>post(url+'/messages',{agentId,text:'你好',expectedVersion:snapshot.version,
    clientRequestId:randomUUID(),permissionMode:agentId==='codex'?'ask':'prompt'});
  const toNative=await send(initial,'codex');assert.equal(toNative.statusCode,200,toNative.body);
  const switched=await terminal(2);
  assert.equal(switched.bindings.length,2);
  await app!.close();app=undefined;await open();
  const back=await send(await read(),'paper-kite');assert.equal(back.statusCode,200,back.body);
  const resumed=await terminal(3);
  assert.equal(resumed.bindings.find(x=>x.agentId==='paper-kite')?.nativeSessionId,initial.bindings[0].nativeSessionId);
  const wire=(await readFile(journal,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  assert.ok(wire.some(e=>e.method==='session/load'&&e.params.cwd===project));
  assert.ok(wire.every(e=>e.workingDirectory===dataDir));
  assert.equal(wire.filter(e=>e.method==='session/prompt').length,2);
  const other=await post('/api/sessions',{agentId:'basic-kite',projectId,clientRequestId:randomUUID(),prompt:'你好'});
  assert.equal(other.statusCode,200,other.body);
  const otherPath='/api/conversations/'+other.json().conversationId;
  const settled=async(path:string)=>{
    for(let index=0;index<120;index++){
      const response=await get(path+'/timeline');assert.equal(response.statusCode,200,response.body);
      const value=response.json<ConversationTimeline>();
      if(['completed','failed'].includes(value.turns.at(-1)?.status??''))return value;
      await delay(25);
    }
    assert.fail('No terminal fixture turn');
  };
  const basicTurn=await settled(otherPath);
  assert.equal(basicTurn.turns[0].status,'completed');
  assert.equal(basicTurn.turns[0].configured?.model,undefined);
  assert.equal(basicTurn.bindings[0].nativeSessionId,initial.bindings[0].nativeSessionId);
  assert.ok(basicTurn.bindings[0].id!==initial.bindings[0].id);
  const basicCaps=await get(otherPath+'/capabilities?agentId=basic-kite');
  assert.deepEqual(basicCaps.json().sessionCapabilities,{resume:false,close:false});
  const failedSwitch=await post(otherPath+'/messages',{agentId:'codex',text:'never sent',expectedVersion:basicTurn.version,
    clientRequestId:randomUUID(),permissionMode:'ask'});
  assert.equal(failedSwitch.statusCode,200,failedSwitch.body);
  const afterFailed=(await settled(otherPath)).turns.at(-1);
  assert.equal(afterFailed?.errorCode,'CONVERSATION_WRITER_HELD');
  assert.equal(afterFailed?.deliveryState,'not-sent');
  const collision=await post('/api/sessions',{agentId:'paper-kite',projectId,clientRequestId:randomUUID(),prompt:'never sent'});
  assert.equal(collision.statusCode,200,collision.body);
  const duplicate=(await settled('/api/conversations/'+collision.json().conversationId)).turns.at(-1);
  assert.equal(duplicate?.errorCode,'CONVERSATION_BINDING_CONFLICT');
  assert.equal(duplicate?.deliveryState,'not-sent');
  const lastWire=(await readFile(journal,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  assert.equal(lastWire.at(-1).method,'session/new');
  assert.equal(lastWire.filter(e=>e.method==='session/prompt').length,3);
  await app!.close();app=undefined;await open();
  const probeStart=(await readFile(journal,'utf8')).length;
  const unavailableResume=await get(otherPath+'/capabilities?agentId=basic-kite');
  assert.equal(unavailableResume.statusCode,409,unavailableResume.body);
  assert.equal(unavailableResume.json().code,'CONVERSATION_CAPABILITY_UNAVAILABLE');
  assert.doesNotMatch((await readFile(journal,'utf8')).slice(probeStart),/session\/(load|resume|prompt)/);
  const waiting=await post(url+'/messages',{agentId:'paper-kite',text:'Request a synthetic approval.',expectedVersion:(await read()).version,
    clientRequestId:randomUUID(),permissionMode:'prompt'});
  assert.equal(waiting.statusCode,200,waiting.body);
  for(let attempt=0;!(await read()).turns.at(-1)?.permission;attempt++){
    assert.ok(attempt<100,'No approval reached the conversation');await delay(20);
  }
  const attention=()=>get('/api/conversation-attention?projectId='+projectId);
  const observed=await attention();
  assert.equal(observed.statusCode,200,observed.body);
  assert.ok(observed.json().items.some(item=>item.conversationId===initial.conversationId&&item.kind==='approval'));
  await appendFile(peer,'\n// different command identity\n');
  const replaced=await attention();
  assert.equal(replaced.statusCode,200,replaced.body);
  assert.ok(!replaced.json().items.some(item=>item.conversationId===initial.conversationId),'Replaced command must not expose the old request');
  assert.equal(replaced.json().coverage.canonical,'limited');
  const before=(await readFile(journal,'utf8'));
  const changed=await get(url+'/capabilities?agentId=paper-kite');
  assert.equal(changed.statusCode,409,changed.body);
  assert.equal(await readFile(journal,'utf8'),before);
  await app!.close();app=undefined;await open();
  assert.ok((await get('/api/agents')).json().agents.some((a:{id:string;available:boolean})=>a.id==='paper-kite'&&a.available));
  const afterRestart=await readFile(journal,'utf8');
  assert.equal((await get(url+'/capabilities?agentId=paper-kite')).statusCode,409);
  assert.equal(await readFile(journal,'utf8'),afterRestart);
});
