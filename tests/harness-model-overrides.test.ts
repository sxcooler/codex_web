import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createCodexExecutor } from '../src/adapters/codex/index.ts';
import { Runtime } from '../src/adapters/codex/runtime.ts';
import type { AdapterInput, Binding } from '../src/harness.ts';
import { Projects } from '../src/projects.ts';
import { buildServer } from '../src/server/app.ts';
import { initializeAuth } from '../src/server/auth.ts';

const now='2026-11-30T00:00:00Z';
const chosen='fixture-specified';
const fallback='fixture-default';
const models=[
  {model:chosen,supportedReasoningEfforts:[{reasoningEffort:'high'},{reasoningEffort:'low'}]},
  {model:fallback,supportedReasoningEfforts:[{reasoningEffort:'low'}]},
];

function fixture(model?:string,effort?:string,echo:{model?:string;reasoningEffort?:string}={model:chosen,reasoningEffort:'high'}){
  const calls: {method:string;params?:object}[]=[];
  const bindings:Binding[]=[];
  const runtime=Object.assign(new EventEmitter(),{
    models:async()=>{calls.push({method:'model/list'});return {data:models};},
    create:async(params:object)=>{calls.push({method:'thread/start',params});return {threadId:'native',epoch:'fixture',...echo};},
    send:async(_id:string,params:object)=>{
      assert.equal(bindings.at(-1)?.nativeSessionId,'native');
      calls.push({method:'turn/start',params});return {threadId:'native',turnId:'turn',status:'completed'};
    },
    configurationHome:async()=>null,
    accountIdentity:async()=>({}),
    snapshot:async()=>({epoch:'fixture',thread:{id:'native',turns:[{id:'turn',status:'completed',items:[
      {type:'agentMessage',phase:'final_answer',text:'confirmed artifact'},
    ]}]}}),
  });
  const run = {id:'run',conversationId:'conversation',step:'spec' as const,adapter:'codex' as const,round:0,status:'running' as const,startedAt:now,manifest:{model,effort}};
  const input:AdapterInput = {run,task:{id:'task',projectId:'project',title:'fixture',model,effort,version:1,
    status:'running',step:'spec',round:0,updatedAt:now,runs:[run],findings:[],responses:[]},
  cwd:'.',prompt:'write a specification',signal:new AbortController().signal,onBinding:binding=>bindings.push(binding)};
  return {input,calls,bindings,runtime,execute:createCodexExecutor(runtime as unknown as Runtime)};
}

test('explicit Codex model and effort are offered by the native catalog and sent on both native requests',async()=>{
  const f=fixture(chosen,'high');
  assert.deepEqual(await f.execute(f.input),{status:'succeeded',output:'confirmed artifact'});
  assert.deepEqual(f.calls.map(call=>call.method),['model/list','thread/start','turn/start']);
  for(const call of f.calls.slice(1)) {
    assert.equal((call.params as any).model,chosen);
    assert.equal((call.params as any).effort,'high');
  }
  assert.equal(f.bindings.at(-1)?.turnId,'turn');
});

test('an unavailable model or incompatible effort blocks before a native thread or prompt',async()=>{
  for(const [model,effort] of [['not-in-catalog','high'],[fallback,'high']]){
    const f=fixture(model,effort);
    assert.equal((await f.execute(f.input)).status,'blocked');
    assert.deepEqual(f.calls.map(call=>call.method),['model/list']);
    assert.equal(f.bindings.length,0);
  }
});

test('a different or unconfirmed native selection blocks before sending a paid prompt',async()=>{
  for(const echo of [{model:fallback,reasoningEffort:'high'},{model:chosen,reasoningEffort:'low'},{model:chosen}]){
    const f=fixture(chosen,'high',echo);
    assert.equal((await f.execute(f.input)).status,'blocked');
    assert.equal(f.calls.some(call=>call.method==='turn/start'),false);
    assert.equal(f.bindings.at(-1)?.nativeSessionId,'native');
  }
});

test('effort-only settings use the confirmed native default model and empty settings avoid catalog reads',async()=>{
  const defaultEffort=fixture(undefined,'low',{model:fallback,reasoningEffort:'low'});
  assert.equal((await defaultEffort.execute(defaultEffort.input)).status,'succeeded');
  assert.ok(defaultEffort.calls.slice(1).every(call=>!Object.hasOwn(call.params!,'model')));
  const mismatched=fixture(undefined,'high',{model:fallback,reasoningEffort:'high'});
  assert.equal((await mismatched.execute(mismatched.input)).status,'blocked');
  assert.equal(mismatched.calls.some(call=>call.method==='turn/start'),false);
  const inherited=fixture(undefined,undefined,{});
  assert.equal((await inherited.execute(inherited.input)).status,'succeeded');
  assert.deepEqual(inherited.calls.map(call=>call.method),['thread/start','turn/start']);
  assert.ok(inherited.calls.every(call=>!Object.hasOwn(call.params!,'model')&&!Object.hasOwn(call.params!,'effort')));
});

test('the command API preserves explicit values and accepts null for native defaults',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'harness-model-'));
  const work=join(dir,'projects'),dataDir=join(dir,'data'),password='synthetic-harness-model-test';
  await mkdir(work);
  await initializeAuth(dataDir,password);
  const projects=new Projects(work);
  const project=await projects.create({name:'Fixture',folderName:'Fixture'});
  const runtime=new Runtime({executable:process.execPath,cwd:work});
  const fail=async()=>{assert.fail('A project without a Git repository must not dispatch a model');};
  const origin='http://localhost:3000',host={host:'localhost:3000'};
  const app=await buildServer({dataDir,origin,projects,runtime,harnessExecutors:{codex:fail,antigravity:fail,local:fail}});
  t.after(async()=>{await app.close();await runtime.close();await rm(dir,{recursive:true,force:true});});
  const session=await app.inject({url:'/api/auth/session',headers:host});
  const headers={...host,origin,'x-csrf-token':session.json().csrfToken,cookie:session.cookies[0].name+'='+session.cookies[0].value};
  const login=await app.inject({method:'POST',url:'/api/auth/login',headers,payload:{password}});
  headers.cookie+='; '+login.cookies[0].name+'='+login.cookies[0].value;
  const command=(payload:object)=>app.inject({method:'POST',url:'/api/harness/v1/projects/'+project.id+'/commands',headers,payload});
  const create={commandId:randomUUID(),expectedVersion:0,type:'create',title:'Change model',model:chosen,effort:'high'};
  const response=await command(create);
  assert.equal(response.statusCode,202,response.body);
  assert.deepEqual([response.json().model,response.json().effort],[chosen,'high']);
  assert.equal((await command({...create,model:fallback})).statusCode,409);
  const defaults=await command({...create,commandId:randomUUID(),model:null,effort:null});
  assert.equal(defaults.statusCode,202,defaults.body);
  assert.deepEqual([defaults.json().model,defaults.json().effort],[undefined,undefined]);
  const bad=await command({...create,commandId:randomUUID(),model:'x'.repeat(121)});
  assert.equal(bad.statusCode,400,bad.body);
});

test('the Runtime sends the overrides on the native wire and rejects a different thread model before turn/start',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'harness-model-wire-'));
  const runtimes:Runtime[]=[];
  t.after(async()=>{
    for(const runtime of runtimes)await runtime.close();
    await rm(dir,{recursive:true,force:true});
  });
  for(const reportsFallback of [false,true]){
    const runtime=new Runtime({executable:process.execPath,args:[
      fileURLToPath(new URL('./fixtures/runtime-server.mjs',import.meta.url)),reportsFallback?'harness-model-fallback':'harness-model-confirm',
    ],cwd:dir});
    runtimes.push(runtime);
    const {input}=fixture('actual-text','low');
    input.cwd=dir;
    input.prompt='stream-complete';
    input.signal=AbortSignal.timeout(8_000);
    input.gateway={url:'http://127.0.0.1:43123/mcp',token:'synthetic-gateway-only'};
    const result=await createCodexExecutor(runtime)(input);
    const stats=await (runtime as any).call('fixture/stats',{});
    assert.equal(stats.lastThread.model,'actual-text');
    assert.equal(stats.lastThread.config.model_reasoning_effort,'low');
    if(reportsFallback){
      assert.equal(result.status,'blocked',result.error);
      assert.equal(stats.turnStarts,0);
    }else{
      assert.equal(result.status,'succeeded',result.error);
      assert.equal(result.output,'final');
      assert.equal(stats.turnStarts,1);
      assert.deepEqual([stats.lastTurn.model,stats.lastTurn.effort],['actual-text','low']);
    }
  }
});
