import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { AdapterInput, AgentExecutor, HarnessCommand } from '../src/harness.ts';
import { HarnessDispatcher } from '../src/orchestration/dispatcher.ts';
import { HarnessStore } from '../src/orchestration/store.ts';
import { freezeWorkflowTemplate, listWorkflowTemplates } from '../src/orchestration/templates.ts';
import { applySuccess } from '../src/orchestration/workflow.ts';
import { Projects } from '../src/projects.ts';
import { HarnessGateway } from '../src/shared/gateway.ts';
import { HarnessKnowledge } from '../src/shared/knowledge.ts';

const base = 'a'.repeat(40);

test('step selections freeze on claim and retry, with independent same-agent conversations and inherited fork settings', t => {
  const store = new HarnessStore(':memory:');
  t.after(() => store.close());
  let sequence = 0;
  const command = (input: Omit<HarnessCommand, 'commandId'>) =>
    store.command('project', {commandId: 'command-' + ++sequence, ...input});
  const selections = {
    spec: {agent:'codex', model:'author-model'},
    review: {agent:'codex', model:'review-model', effort:'high'},
    respond: {agent:'antigravity', model:'response-model'},
    plan: {agent:'antigravity', model:'plan-model'},
  } as const;
  const task = command({type:'create', expectedVersion:0, title:'Selected agents', model:'legacy-model', selections});
  assert.deepEqual(task.selections,selections);
  const spec = store.claim('project',task.id,{baseCommit:base})!;
  assert.deepEqual([spec.adapter,spec.manifest.model],['codex','author-model']);
  store.finish('project',task.id,spec.id,{status:'succeeded',output:'A concrete specification'});
  const review = store.claim('project',task.id,{})!;
  assert.notEqual(review.conversationId,spec.conversationId);
  assert.equal(review.binding,undefined);
  assert.deepEqual([review.adapter,review.manifest.model,review.manifest.effort],['codex','review-model','high']);
  const blocked = store.finish('project',task.id,review.id,{status:'blocked'});
  assert.throws(()=>command({type:'retry',taskId:task.id,expectedVersion:blocked.version,
    selections:{review:{agent:'antigravity'}}}),/creating or forking/);
  command({type:'retry',taskId:task.id,expectedVersion:blocked.version});
  const retry = store.claim('project',task.id,{model:'injected'})!;
  assert.notEqual(retry.conversationId,review.conversationId);
  assert.deepEqual(retry.manifest.selection,review.manifest.selection);
  assert.equal(retry.manifest.model,'review-model');
  const gate=store.finish('project',task.id,retry.id,{status:'succeeded',output:'{"findings":[]}'});
  assert.equal(gate.gate,'before_plan');
  const fork=command({type:'fork',expectedVersion:gate.version,taskId:task.id,title:'Alternate plan',
    selections:{plan:{agent:'codex',model:'alternate-model'},respond:null}});
  assert.equal(fork.selections?.review?.model,'review-model');
  assert.equal(fork.selections?.respond,undefined);
  assert.equal(store.get('project',task.id).selections?.plan?.model,'plan-model');
  command({type:'approve',expectedVersion:fork.version,taskId:fork.id});
  const plan=store.claim('project',fork.id,{})!;
  assert.deepEqual([plan.adapter,plan.manifest.model],['codex','alternate-model']);
});

test('legacy task settings retain author overrides and native review defaults',t=>{
  const store=new HarnessStore(':memory:');
  t.after(()=>store.close());
  const task=store.command('project',{type:'create',commandId:'create-legacy',expectedVersion:0,title:'Legacy',model:'legacy',effort:'low'});
  const spec=store.claim('project',task.id,{})!;
  assert.deepEqual([spec.adapter,spec.manifest.model,spec.manifest.effort],['codex','legacy','low']);
  store.finish('project',task.id,spec.id,{status:'succeeded',output:'Legacy specification'});
  const review=store.claim('project',task.id,{})!;
  assert.deepEqual([review.adapter,review.manifest.model,review.manifest.effort],['antigravity',undefined,undefined]);
  assert.throws(()=>store.command('project',{type:'create',commandId:'bad-verify',expectedVersion:0,title:'Invalid',
    selections:{verify:{agent:'codex'}} as never}),/Invalid workflow step/);
});

test('one-round review escalates remaining high-priority findings without dispatching another round',()=>{
  const task:Parameters<typeof applySuccess>[0]={
    id:'task',projectId:'project',title:'bounded review',version:1,step:'review',status:'running',round:1,updatedAt:'',
    template:{id:'short',version:1,revision:'a'.repeat(64),defaults:{},workflow:'spec-review-only',reviewRounds:1},
    runs:[],findings:[],responses:[],
  };
  applySuccess(task,JSON.stringify({findings:[{findingId:'F1',severity:'major',location:'Scope',evidence:'Missing guard',suggestion:'Add guard'}]}));
  assert.equal(task.step,'respond');
  applySuccess(task,JSON.stringify({spec:'Revised scope',responses:[{findingId:'F1',disposition:'accept',reason:'Added guard'}]}));
  assert.equal(task.status,'needs_you');
  assert.equal(task.gate,'disagreement');
  assert.equal(task.round,1);
});

test('committed YAML role defaults and step overrides freeze before dispatch, with capabilities enforced',async t=>{
  const root=await mkdtemp(join(tmpdir(),'harness routing ')), work=join(root,'work');
  await mkdir(work);
  const projects=new Projects(work), project=await projects.create({name:'Fixture',folderName:'Fixture'});
  const git=(args:string[])=>execFileSync('git',args,{cwd:project.path,encoding:'utf8',windowsHide:true}).trim();
  git(['init','-q']);
  const config=join(project.path,'.agents','workflows');
  await mkdir(config,{recursive:true});
  const template=(version:number,review:string)=>`version: ${version}
workflow: spec-review-implement
roleDefaults:
  author:
    agent: antigravity
    model: author-a
  independent_reviewer:
    agent: codex
    model: ${review}
stepDefaults:
  plan:
    agent: antigravity
    model: planner-a
`;
  const commit=()=>{git(['add','.']);git(['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','fixture']);};
  await writeFile(join(config,'default.yaml'),template(1,'review-c'));
  await writeFile(join(config,'opt-in.yml'),template(3,'review-other'));
  await writeFile(join(config,'short.yml'),'version: 7\nworkflow: spec-review-only\nreviewLoop:\n  maxRounds: 1\n');
  commit();
  const head=git(['rev-parse','HEAD']);
  await mkdir(join(root,'data'));
  const knowledge=new HarnessKnowledge(join(root,'data')),gateway=new HarnessGateway(knowledge);
  const store=new HarnessStore(':memory:');
  let dispatcher:HarnessDispatcher|undefined;
  t.after(async()=>{await dispatcher?.close();await gateway.close();knowledge.close();store.close();await rm(root,{recursive:true,force:true});});
  const listed=await listWorkflowTemplates(projects,project.id);
  assert.equal(listed.defaultId,'default');
  assert.deepEqual(listed.templates.map(({id,version})=>[id,version]),[['spec-review-implement',1],['default',1],['opt-in',3],['short',7]]);
  assert.equal((await freezeWorkflowTemplate(projects,project.id,'opt-in')).template.defaults.review?.model,'review-other');
  const short=await freezeWorkflowTemplate(projects,project.id,'short');
  assert.equal(short.template.workflow,'spec-review-only');
  assert.equal(short.template.reviewRounds,1);
  const initial=await freezeWorkflowTemplate(projects,project.id);
  assert.equal(initial.baseCommit,head);
  assert.deepEqual(initial.template.defaults.respond,{agent:'antigravity',model:'author-a'});
  await writeFile(join(config,'default.yaml'),template(2,'review-new'));
  assert.equal((await freezeWorkflowTemplate(projects,project.id)).template.revision,initial.template.revision);
  commit();
  await assert.rejects(freezeWorkflowTemplate(projects,project.id,'default',initial.template.revision),/template changed/);
  await writeFile(join(config,'alias.yaml'),'version: 1\nworkflow: spec-review-implement\nroleDefaults: &roles {}\nstepDefaults: *roles\n');
  await writeFile(join(config,'bypass.yaml'),'version: 1\nworkflow: spec-review-implement\nhumanGate:\n  beforePlan: false\n');
  commit();
  await assert.rejects(freezeWorkflowTemplate(projects,project.id,'alias'),/Invalid workflow template YAML/);
  await assert.rejects(freezeWorkflowTemplate(projects,project.id,'bypass'),/cannot disable/);

  let sequence=0;
  const command=(input:Omit<HarnessCommand,'commandId'>,workflow?:typeof initial)=>
    store.command(project.id,{commandId:'command-'+ ++sequence,...input},workflow);
  const source=command({type:'create',expectedVersion:0,title:'Independent reviewer'},initial);
  const calls:{agent:string;input:AdapterInput}[]=[];
  let foreground=false,exhausted=false;
  const codexStarted=Promise.withResolvers<void>(), releaseCodex=Promise.withResolvers<void>();
  const parallelCompleted=Promise.withResolvers<void>();
  const execute=(agent:string):AgentExecutor=>async input=>{
    calls.push({agent,input});
    input.onBinding({nativeSessionId:'native-'+input.run.id});
    if (input.task.title==='Waiting Codex'&&input.run.step==='spec') {
      codexStarted.resolve();
      input.signal.addEventListener('abort',()=>releaseCodex.resolve(),{once:true});
      await releaseCodex.promise;
    }
    if (input.task.title==='Concurrent Antigravity'&&input.run.step==='review') parallelCompleted.resolve();
    if (input.task.title==='Unconfirmed') return {status:'unknown',error:'Fixture stopped observing'};
    if (input.run.step==='review') return {status:'succeeded',output:'{"findings":[]}'};
    if (input.run.step==='implement') await writeFile(join(input.cwd,'implementation.txt'),'implemented');
    return {status:'succeeded',output:'Synthetic '+input.run.step};
  };
  dispatcher=new HarnessDispatcher({dir:join(root,'data'),projects,store,gateway,knowledge,
    foregroundBusy:()=>foreground,quota:async adapter=>({quota:adapter==='codex'&&exhausted?'exhausted':'available',account:adapter}),
    executors:{codex:execute('codex'),antigravity:execute('antigravity'),local:execute('local')}});
  await dispatcher.settled();
  const gate=store.get(project.id,source.id);
  assert.equal(gate.gate,'before_plan',gate.note);
  assert.deepEqual(calls.map(({agent,input})=>[agent,input.run.step,input.run.manifest.model]),[
    ['antigravity','spec','author-a'],['codex','review','review-c'],
  ]);
  assert.notEqual(calls[0].input.cwd,calls[1].input.cwd);
  assert.notEqual(gate.runs[0].binding?.nativeSessionId,gate.runs[1].binding?.nativeSessionId);
  assert.match(calls[1].input.prompt,/Synthetic spec/);
  assert.equal(gate.runs[1].manifest.baseCommit,head);
  assert.deepEqual(gate.runs[1].manifest.template,{id:'default',version:1,revision:initial.template.revision});
  const branch=command({type:'fork',taskId:gate.id,expectedVersion:gate.version,title:'Capability denied',
    selections:{implement:{agent:'antigravity',model:'cannot-write'}}});
  command({type:'approve',taskId:branch.id,expectedVersion:branch.version});
  await dispatcher.settled();
  const blocked=store.get(project.id,branch.id);
  assert.equal(blocked.status,'blocked');
  assert.equal(blocked.step,'implement');
  assert.match(blocked.note!,/does not enforce isolated workspace writes/);
  assert.equal(blocked.runs.at(-1)?.binding,undefined);
  assert.deepEqual(calls.slice(2).map(({agent,input})=>[agent,input.run.step]),[['antigravity','plan']]);
  command({type:'approve',taskId:gate.id,expectedVersion:gate.version});
  await dispatcher.settled();
  const ready=store.get(project.id,gate.id);
  assert.equal(ready.status,'ready',ready.note);
  assert.deepEqual(calls.slice(-3).map(({agent,input})=>[agent,input.run.step,input.run.manifest.model]),[
    ['antigravity','plan','planner-a'],['codex','implement',undefined],['local','verify',undefined],
  ]);
  assert.equal(ready.runs.at(-1)?.manifest.selection,undefined);
  const reviewed=command({type:'create',expectedVersion:0,title:'Review and report only'},short);
  await dispatcher.settled();
  const reviewGate=store.get(project.id,reviewed.id);
  assert.equal(reviewGate.gate,'review_complete');
  assert.deepEqual(reviewGate.runs.map(run=>run.step),['spec','review']);
  assert.ok(reviewGate.runs.every(run=>run.manifest.reviewRounds===1));
  const stopped=command({type:'approve',taskId:reviewed.id,expectedVersion:reviewGate.version});
  assert.equal(stopped.status,'completed');
  assert.deepEqual(stopped.runs.map(run=>run.step),['spec','review']);

  foreground=true;
  const queued=command({type:'create',expectedVersion:0,title:'Waiting Codex'});
  const agyBoth={spec:{agent:'antigravity' as const},review:{agent:'antigravity' as const}};
  const foregroundAgy=command({type:'create',expectedVersion:0,title:'Independent of foreground Codex',selections:agyBoth});
  await dispatcher.settled();
  assert.equal(store.get(project.id,queued.id).status,'queued');
  assert.equal(store.get(project.id,foregroundAgy.id).status,'needs_you');
  assert.equal(dispatcher.capacity().find(item=>item.adapter==='codex')?.reason,'foreground');
  foreground=false;
  exhausted=true;
  dispatcher.wake();
  await dispatcher.settled();
  assert.equal(store.get(project.id,queued.id).status,'queued');
  assert.equal(dispatcher.capacity().find(item=>item.adapter==='codex')?.reason,'quota');
  exhausted=false;
  dispatcher.wake();
  await codexStarted.promise;
  const parallel=command({type:'create',expectedVersion:0,title:'Concurrent Antigravity',selections:agyBoth});
  try {
    await Promise.race([parallelCompleted.promise,delay(5000,undefined,{ref:false})]);
    assert.ok(calls.some(({input})=>input.task.title==='Concurrent Antigravity'&&input.run.step==='review'));
    assert.equal(store.get(project.id,queued.id).status,'running');
  } finally {releaseCodex.resolve();}
  await dispatcher.settled();
  assert.equal(store.get(project.id,parallel.id).status,'needs_you');
  const unconfirmed=command({type:'create',expectedVersion:0,title:'Unconfirmed'});
  await dispatcher.settled();
  assert.equal(store.get(project.id,unconfirmed.id).status,'unknown');
  const held=command({type:'create',expectedVersion:0,title:'Held by unresolved account'});
  await dispatcher.settled();
  assert.equal(store.get(project.id,held.id).status,'queued');
  assert.equal(dispatcher.capacity().find(item=>item.adapter==='codex')?.reason,'uncertain');
});

for (const strategy of ['all_success','collect_all'] as const) {
  test(`frozen ${strategy} join requires terminal evidence from precisely its selected branches`,t=>{
    const store=new HarnessStore(':memory:');
    t.after(()=>store.close());
    const project='project';
    let number=0;
    const command=(input:Omit<HarnessCommand,'commandId'>)=>store.command(project,{commandId:'command-'+ ++number,...input},{
      template:{id:'join-example',version:1,revision:'a'.repeat(64),defaults:{},parallelJoin:strategy},baseCommit:base,
    });
    const create=command({type:'create',expectedVersion:0,title:'Source branch'});
    const finish=(id:string,output:string,manifest:Record<string,unknown>={})=>{
      const run=store.claim(project,id,manifest)!;
      return store.finish(project,id,run.id,{status:'succeeded',output});
    };
    finish(create.id,'Spec for fixed source',{baseCommit:base});
    const gate=finish(create.id,'{"findings":[]}');
    const fork=(title:string)=>command({type:'fork',taskId:gate.id,expectedVersion:gate.version,title});
    const candidate=fork('Candidate'), ignored=fork('Outside frozen join');
    const frozen=command({type:'freeze_join',taskId:gate.id,expectedVersion:gate.version,join:{name:'First results',branchIds:[gate.id,candidate.id]}});
    const joinId=frozen.joins![0].id;
    assert.equal(frozen.joins![0].strategy,strategy);
    assert.deepEqual(frozen.joins![0].branchIds,[gate.id,candidate.id].sort());
    for (const task of [frozen,candidate]) {
      command({type:'approve',taskId:task.id,expectedVersion:task.version});
      finish(task.id,'Confirmed plan');
      finish(task.id,'Implementation');
    }
    const ready=finish(gate.id,'Passed tests',{baseCommit:base,verifiedDiff:{digest:'d'.repeat(64),files:['synthetic.txt']}});
    const late=command({type:'fork',taskId:ready.id,expectedVersion:ready.version,title:'Late reviewed branch'});
    assert.equal(late.status,'needs_you');
    assert.equal(late.gate,'before_plan');
    assert.equal(late.forkedFrom?.specDigest,frozen.joins![0].checkpoint.specDigest);
    assert.ok(!frozen.joins![0].branchIds.includes(late.id));
    const run=store.claim(project,candidate.id,{baseCommit:base})!;
    const timeout=store.finish(project,candidate.id,run.id,{status:'unknown',error:'No confirmed verifier terminal receipt'});
    const resolve=()=>command({type:'resolve_join',taskId:gate.id,expectedVersion:ready.version,joinId});
    const accept=(version:number)=>command({type:'accept',taskId:gate.id,expectedVersion:version});
    assert.throws(resolve,/pending or unconfirmed/);
    assert.throws(()=>accept(ready.version),/resolved join/);
    command({type:'reconcile',taskId:candidate.id,expectedVersion:timeout.version,
      text:JSON.stringify({outcome:'stopped',evidence:'Confirmed the test child process exited'})});
    const resolved=resolve();
    const joined=resolved.joins![0];
    assert.equal(joined.status,strategy==='all_success'?'blocked':'collected');
    assert.equal(joined.evidence?.find(item=>item.taskId===candidate.id)?.runId,run.id);
    assert.ok(!joined.evidence?.some(item=>item.taskId===ignored.id));
    assert.throws(()=>command({type:'resolve_join',taskId:gate.id,expectedVersion:resolved.version,joinId}),/not open/);
    if(strategy==='all_success') {
      assert.throws(()=>accept(resolved.version),/resolved join/);
      const retry=store.get(project,candidate.id);
      command({type:'retry',taskId:candidate.id,expectedVersion:retry.version});
      finish(candidate.id,'Passed candidate tests',{baseCommit:base,verifiedDiff:{digest:'b'.repeat(64),files:['candidate.txt']}});
      const updated=command({type:'freeze_join',taskId:gate.id,expectedVersion:resolved.version,
        join:{name:'Verified retry',branchIds:[gate.id,candidate.id]}});
      const second=command({type:'resolve_join',taskId:gate.id,expectedVersion:updated.version,joinId:updated.joins![1].id});
      assert.equal(second.joins![0].status,'blocked');
      assert.equal(second.joins![1].status,'succeeded');
      assert.equal(accept(second.version).status,'completed');
    } else assert.equal(accept(resolved.version).status,'completed');
  });
}
