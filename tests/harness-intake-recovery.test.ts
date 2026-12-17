import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {Projects} from '../src/projects.ts';
import {HarnessDispatcher} from '../src/orchestration/dispatcher.ts';
import {receiveLocalEvent} from '../src/orchestration/local-intake.ts';
import {HarnessStore} from '../src/orchestration/store.ts';
import {HarnessKnowledge} from '../src/shared/knowledge.ts';
import {HarnessGateway} from '../src/shared/gateway.ts';
import {readBoundConversation} from '../src/adapters/codex/index.ts';
import type {Runtime} from '../src/codex/runtime.ts';

test('committed local rules deduplicate CI, timer and local events and enforce cooldown, scope and backlog',async t=>{
  const root=await mkdtemp(join(tmpdir(),'harness-local-')),store=new HarnessStore(':memory:'),projects=new Projects(root);
  t.after(async()=>{store.close();await rm(root,{recursive:true,force:true});});
  const project=await projects.create({name:'QA',folderName:'qa'}),cwd=project.path;
  const git=(...args:string[])=>execFileSync('git',args,{cwd,windowsHide:true,encoding:'utf8'}).trim();
  git('init','-q');git('-c','user.name=QA','-c','user.email=q@example.invalid','commit','--allow-empty','-qm','start');
  await mkdir(join(cwd,'.agents'));
  const file=join(cwd,'.agents','intake-rules.json'),events=['ci','timer','local'];
  await writeFile(file,JSON.stringify({version:1,rules:events.map(source=>({source,id:source+'-qa',title:'Inspect '+source,text:'Inspect the preapproved fixture.',maxPending:3,cooldownSeconds:600}))}));
  const local={source:'local',ruleId:'local-qa',windowKey:'w1'} as const;
  await assert.rejects(receiveLocalEvent(store,projects,project.id,local),{statusCode:403});
  git('add','.agents/intake-rules.json');git('-c','user.name=QA','-c','user.email=q@example.invalid','commit','-qm','enable rules');
  const commit=git('rev-parse','HEAD');
  const [one,replay]=await Promise.all([1,2].map(()=>receiveLocalEvent(store,projects,project.id,local)));
  assert.equal(one.id,replay.id);assert.equal(one.intake?.policyCommit,commit);assert.equal(one.intake?.key,'w1');
  const receipt=store.intakeItem(project.id,one.id);
  assert.ok(receipt.available);assert.equal(receipt.raw.text,'Inspect the preapproved fixture.');assert.equal(receipt.taskId,one.id);
  await assert.rejects(receiveLocalEvent(store,projects,project.id,{...local,windowKey:'w2'}),{statusCode:429});
  await assert.rejects(receiveLocalEvent(store,projects,project.id,{source:'ci',ruleId:'ci-qa',commitSha:'0'.repeat(40)}),{statusCode:409});
  const ci={source:'ci',ruleId:'ci-qa',commitSha:commit} as const;
  await receiveLocalEvent(store,projects,project.id,ci);
  await receiveLocalEvent(store,projects,project.id,{source:'timer',ruleId:'timer-qa',windowKey:'20261130T09'});
  git('-c','user.name=QA','-c','user.email=q@example.invalid','commit','--allow-empty','-qm','advance');
  assert.equal((await receiveLocalEvent(store,projects,project.id,ci)).intake?.key,commit);
  assert.equal(store.snapshot(project.id).tasks.length,3);
});

test('restart reclaims the proven unsent run ID and never repeats a possibly delivered request',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'harness-reclaim-')),file=join(dir,'tasks.sqlite'),old=new HarnessStore(file);
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const add=()=>old.command('p',{type:'create',title:'Task',commandId:randomUUID(),expectedVersion:0}).id;
  const unsent=add(),sent=add(),switched=add(),bound=add(),boundSent=add(),manifest={dispatchPhase:'not_sent',dispatch:{account:'owner'}};
  const a=old.claim('p',unsent,manifest)!,b=old.claim('p',sent,manifest)!,c=old.claim('p',switched,manifest)!;
  const d=old.claim('p',bound,manifest)!,e=old.claim('p',boundSent,manifest)!;
  old.bind('p',bound,d.id,{nativeSessionId:'empty-thread',scope:'account-scope',epoch:'old'});
  old.bind('p',boundSent,e.id,{nativeSessionId:'possibly-sent-thread',scope:'account-scope',epoch:'old'});
  old.recordDispatch('p',boundSent,e.id);
  old.prepare('p',unsent,a.id,{handoffDigest:'same evidence'});old.recordDispatch('p',sent,b.id);old.close();
  const store=new HarnessStore(file);
  try{
    assert.equal(store.get('p',sent).status,'unknown');assert.equal(store.claim('p',sent,manifest),undefined);
    assert.equal(store.get('p',boundSent).status,'unknown');assert.equal(store.claim('p',boundSent,manifest),undefined);
    const reuse=store.claim('p',bound,manifest)!;
    assert.equal(reuse.id,d.id);
    assert.equal(reuse.manifest.dispatchPhase,'bound_not_sent');
    assert.equal(reuse.binding?.nativeSessionId,'empty-thread');
    store.bind('p',bound,d.id,{nativeSessionId:'empty-thread',scope:'account-scope',epoch:'new'});
    assert.equal(store.get('p',bound).runs.at(-1)?.binding?.epoch,'new');
    assert.equal(store.get('p',unsent).status,'queued');const resumed=store.claim('p',unsent,manifest)!;
    assert.equal(resumed.id,a.id);assert.equal(resumed.conversationId,a.conversationId);assert.equal(resumed.manifest.handoffDigest,'same evidence');
    assert.notEqual(resumed.manifest.writerEpoch,a.manifest.writerEpoch);
    store.recordDispatch('p',unsent,a.id);assert.throws(()=>store.recordDispatch('p',unsent,a.id),{statusCode:409});
    assert.equal(store.claim('p',switched,{...manifest,dispatch:{account:'other'}}),undefined);
    assert.equal(store.get('p',switched).runs.at(-1)?.id,c.id);assert.equal(store.get('p',switched).status,'blocked');
  }finally{store.close();}
});

test('after restart a positively identified active turn stays under observation until a terminal native receipt',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'harness-observe-')),file=join(dir,'tasks.sqlite'),prior=new HarnessStore(file);
  const task=prior.command('p',{type:'create',title:'Observe only',expectedVersion:0,commandId:randomUUID()});
  const run=prior.claim('p',task.id,{dispatchPhase:'not_sent'})!;prior.recordDispatch('p',task.id,run.id);
  prior.bind('p',task.id,run.id,{nativeSessionId:'thread',turnId:'turn'});prior.close();
  const store=new HarnessStore(file),knowledge=new HarnessKnowledge(dir),gateway=new HarnessGateway(knowledge);
  let reads=0,dispatches=0;
  const never=async()=>{dispatches++;throw Error('Duplicate dispatch');};
  const dispatcher=new HarnessDispatcher({dir,projects:new Projects(dir),store,knowledge,gateway,
    executors:{codex:never,antigravity:never,local:never},observationIntervalMs:10,
    inspect:async r=>{assert.equal(r.binding?.turnId,'turn');return ++reads===1?{status:'observing'}:{status:'failed',error:'Native worker stopped.'};}});
  try{
    for(let i=0;i<150&&store.get('p',task.id).status==='unknown';i++)await delay(10);
    assert.equal(reads,2);assert.equal(dispatches,0);assert.equal(store.get('p',task.id).status,'blocked');
  }finally{await dispatcher.close();await gateway.close();knowledge.close();store.close();await rm(dir,{recursive:true,force:true});}
});

test('a live disconnect with an exact bound turn automatically inspects it and does not dispatch a replacement',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'harness-live-observe-')),store=new HarnessStore(':memory:');
  const projects=new Projects(dir),project=await projects.create({name:'Recovery',folderName:'recovery'});
  const git=(...args:string[])=>execFileSync('git',args,{cwd:project.path,windowsHide:true});
  git('init','-q');
  git('-c','user.name=QA','-c','user.email=qa@example.invalid','commit','--allow-empty','-qm','base');
  const task=store.command(project.id,{type:'create',title:'Observe online',expectedVersion:0,commandId:randomUUID()});
  const knowledge=new HarnessKnowledge(dir),gateway=new HarnessGateway(knowledge);
  const sendCalls:string[]=[],inspectionCalls:string[]=[];
  const dispatcher=new HarnessDispatcher({dir,projects,store,knowledge,gateway,observationIntervalMs:10,
    executors:{
      codex:async ({run,onBinding})=>{
        assert.equal(store.get(project.id,task.id).runs.at(-1)?.manifest.dispatchPhase,'possibly_sent');
        sendCalls.push(run.id);
        onBinding({nativeSessionId:'native-bound',turnId:'turn-bound'});
        return {status:'unknown',error:'Fixture disconnect after turn acknowledgement'};
      },
      antigravity:async()=>({status:'blocked',error:'End fixture after the recovered Spec'}),local:async()=>{throw new Error('Unexpected local dispatch');},
    },
    inspect:async run=>{
      inspectionCalls.push(run.id);
      assert.equal(run.binding?.nativeSessionId,'native-bound');
      assert.equal(run.binding?.turnId,'turn-bound');
      return inspectionCalls.length===1?{status:'observing'}:{status:'succeeded',output:'Recovered exact Spec'};
    },
  });
  t.after(async()=>{await dispatcher.close();await gateway.close();knowledge.close();store.close();await rm(dir,{recursive:true,force:true});});
  for (let attempt=0;attempt<300&&store.get(project.id,task.id).step!=='review';attempt++) await delay(10);
  const recovered=store.get(project.id,task.id);
  assert.equal(recovered.runs[0]?.reconciliation?.outcome,'succeeded');
  assert.equal(recovered.runs[0]?.output,'Recovered exact Spec');
  assert.deepEqual(inspectionCalls,[recovered.runs[0].id,recovered.runs[0].id]);
  assert.deepEqual(sendCalls,[recovered.runs[0].id]);
});

test('a canvas previews only the receipted native turn, checks child provenance and removes credential-bearing messages',async t=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'harness-transcript-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  let identity='owner';
  const scope=createHash('sha256').update(root).update('\0').update(identity).digest('hex');
  const binding={nativeSessionId:'parent',turnId:'original',scope};
  const runtime={configurationHome:async()=>root,accountIdentity:async()=>({quotaAccountId:'account',identity}),
    threadHeaderRead:async(id:string)=>({id,cwd:root}),snapshot:async()=>({thread:{id:'parent',cwd:root,turns:[
      {id:'original',items:[{type:'agentMessage',id:'answer',text:'Run result'},
        {type:'agentMessage',id:'secret',text:'harness_run_'+'A'.repeat(43)},
        {type:'collabAgentToolCall',tool:'spawnAgent',senderThreadId:'parent',receiverThreadIds:['child']}]},
      {id:'later',items:[{type:'agentMessage',id:'personal',text:'Private follow-up.'}]}]}})} as unknown as Runtime;
  const result=await readBoundConversation(runtime,binding,root);
  assert.deepEqual(result.messages?.map(m=>m.id),['answer','secret']);
  assert.doesNotMatch(JSON.stringify(result),/Private follow-up|harness_run_/);
  assert.equal((await readBoundConversation(runtime,binding,root,'child')).conversationUrl,'/sessions/child');
  assert.equal((await readBoundConversation(runtime,binding,root,'unrelated')).conversationUrl,undefined);
  assert.equal((await readBoundConversation(runtime,{...binding,turnId:'missing'},root)).conversationUrl,undefined);
  identity='different';
  assert.equal((await readBoundConversation(runtime,binding,root)).conversationUrl,undefined);
});
