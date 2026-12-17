import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {createAntigravityExecutor} from '../src/adapters/antigravity/index.ts';
import {installReviewHook} from '../src/adapters/antigravity/managed.ts';
import { writeNativeProjection } from '../src/adapters/native-projection.ts';
import { loadRunCapabilities } from '../src/shared/capabilities.ts';
import { HarnessGateway } from '../src/shared/gateway.ts';
import { HarnessKnowledge, sha256 } from '../src/shared/knowledge.ts';
import type { HarnessTask, HarnessRun, NativeProjection } from '../src/harness.ts';

const skill = (name: string, compat: string) => `---\nname: ${name}\ndescription: Synthetic QA skill\ncompat: ${compat}\n---\nRecord the receipt.\n`;
const acceptedTask: HarnessTask = {id:'qa-task',title:'Synthetic search',projectId:'qa',version:3,
  updatedAt:'2026-06-23T12:00:00.000Z',status:'needs_you',step:'review',round:1,runs:[],findings:[],responses:[]};

test('isolated native projections preserve signed-off bytes and exclude the other vendor and disabled packages', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-native-projection-'));
  t.after(() => rm(cwd, {recursive:true,force:true}));
  const project = join(cwd, 'project');
  const dataDir = join(cwd, 'data');
  for (const name of [dataDir,project]) await mkdir(name);
  const put = async (file: string, contents: string) => {
    await mkdir(dirname(file), {recursive:true});
    await writeFile(file, contents);
  };
  await put(join(project, 'AGENTS.md'), 'Frozen project rule.\n');
  for (const [name, compat] of [['shared', 'portable'], ['codex-qa', 'codex_only'], ['agy-qa', 'agy_only']]) {
    await put(join(project, '.agents', 'skills', name, 'SKILL.md'), skill(name, compat));
  }
  const policyPath = join(dataDir,'harness-capabilities','policy.json');
  const policy = {version:1,global:['review-kit'],packages:{'review-kit':{kind:'portable',rules:['review'],skills:['checks']}}};
  await put(policyPath, JSON.stringify(policy));
  await put(join(dataDir,'harness-capabilities','rules','review.md'), 'Keep the review independent.');
  await put(join(dataDir,'harness-capabilities','skills','checks','SKILL.md'),skill('checks','portable'));

  for (const [adapter, included, excluded] of [['codex','codex-qa','agy-qa'],['antigravity','agy-qa','codex-qa']] as const) {
    const projection = await loadRunCapabilities({dataDir,cwd:project,projectId:'qa',step:'review',adapter});
    const launchCwd = join(cwd,adapter);
    await mkdir(launchCwd);
    await writeNativeProjection(launchCwd,projection.nativeProjection,adapter);
    assert.equal(await readFile(join(launchCwd,'AGENTS.md'),'utf8'),'Frozen project rule.\n');
    for (const name of ['shared', included, 'checks']) {
      const projected = await readFile(join(launchCwd,'.agents','skills',name,'SKILL.md'),'utf8');
      assert.equal(sha256(projected),projection.skills.find(item=>item.name===name)?.digest);
    }
    await assert.rejects(readFile(join(launchCwd,'.agents','skills',excluded,'SKILL.md')), {code:'ENOENT'});
    if (adapter==='antigravity') assert.match(await readFile(join(launchCwd,'.agents','rules','harness-review.md'),'utf8'), /trigger: always_on\n---\nKeep the review independent/);
    assert.equal(await projection.policyCurrent(),true);
    await put(policyPath,JSON.stringify({...policy,disablePackages:['review-kit']}));
    assert.equal(await projection.policyCurrent(),false);
    const disabled = await loadRunCapabilities({dataDir,cwd:project,projectId:'qa',step:'review',adapter});
    assert.deepEqual(disabled.manifest.packages.map(({name,status})=>[name,status]),[['review-kit','disabled']]);
    assert.ok(!disabled.skills.some(item=>item.name==='checks'));
    await put(policyPath,JSON.stringify(policy));
  }
  await assert.rejects(readFile(join(project,'.agents','skills','checks','SKILL.md')),{code:'ENOENT'});
});

test('knowledge snapshots expose accepted source versions and expire or revoke their live grants', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'harness-knowledge-scope-'));
  const knowledge = new HarnessKnowledge(dir);
  let now = Date.now();
  const gateway = new HarnessGateway(knowledge, () => now);
  t.after(async()=>{await gateway.close();knowledge.close();await rm(dir,{recursive:true,force:true});});
  const task = acceptedTask;
  const decisionText='Accepted search · 保留独立分支并用 dist 打包';
  knowledge.indexDecisions('qa',[{commandId:'accepted',type:'approve',reason:decisionText,task},
    {commandId:'draft',type:'manual_review',reason:decisionText,task}]);
  knowledge.indexDecisions('other',[{commandId:'foreign',type:'approve',reason:decisionText,task:{...task,projectId:'other'}}]);
  const snapshot = await gateway.issue({projectId:'qa',step:'review',runId:'run-one',brief:'First brief',artifacts:{},policyCurrent: async()=>true});
  knowledge.indexDecisions('qa',[{commandId:'newer',type:'accept',reason:decisionText,task:{...task,version:4}}]);
  const call = (grant:typeof snapshot, name:string, args:object) => fetch(grant.url,{
    method:'POST',headers:{authorization:'Bearer '+grant.token,'content-type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}}),
  });
  const list=await (await call(snapshot,'memory_search',{query:'search'})).json();
  assert.deepEqual(JSON.parse(list.result.content[0].text).map(({id,source}:any)=>[id,source.taskId,source.taskVersion]),[['accepted','qa-task',3]]);
  for(const query of ['独立分支','分支','DIST 独立分支']){
    const reply=await (await call(snapshot,'memory_search',{query})).json();
    const matches=JSON.parse(reply.result.content[0].text);
    assert.deepEqual(matches.map((row:any)=>[row.id,row.source.taskVersion]),[['accepted',3]],query);
    assert.ok(matches[0].text.includes(decisionText));
  }
  assert.deepEqual(knowledge.search('qa','不要并入主线'),[]);
  assert.deepEqual(knowledge.search('qa','UNKNOWN 独立分支'),[]);
  assert.deepEqual(knowledge.search('qa','！'),[]);
  assert.equal((await (await call(snapshot,'memory_get',{id:'draft'})).json()).result.isError,true);
  const entry=await (await call(snapshot,'memory_get',{id:'accepted'})).json();
  assert.equal(entry.result._meta.source.kind,'approve');
  assert.equal(entry.result._meta.source.recordedAt,task.updatedAt);
  now += 31*60_000;
  assert.equal((await call(snapshot,'memory_get',{id:'accepted'})).status,401);

  let enabled=true;
  const fresh=await gateway.issue({projectId:'qa',step:'spec',runId:'run-two',brief:'Second brief',artifacts:{},policyCurrent:async()=>enabled});
  assert.equal((await call(fresh,'memory_get',{id:'newer'})).status,200);
  enabled=false;
  assert.equal((await call(fresh,'memory_get',{id:'newer'})).status,401);
  const audit=knowledge.auditForRun('qa','run-one');
  assert.ok(audit.some(row=>row.tool==='memory_get'&&row.outcome==='allowed'&&row.source===sha256('accepted')));
  assert.ok(audit.some(row=>row.outcome==='expired'));
  assert.ok(knowledge.auditForRun('qa','run-two').some(row=>row.outcome==='policy_changed'));
  assert.deepEqual(knowledge.auditForRun('other-project','run-one'),[]);
  assert.ok(!JSON.stringify(audit).includes(fresh.token));
});

test('managed ACP peer observes the generated native layout and reads the project-scoped MCP tools',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'harness-acy-projection-')),cwd=join(dir,'worker');
  await mkdir(cwd);
  const knowledge=new HarnessKnowledge(dir),gateway=new HarnessGateway(knowledge);
  t.after(async()=>{await gateway.close();knowledge.close();await rm(dir,{recursive:true,force:true});});
  const task={...acceptedTask,id:'synthetic-task',title:'Synthetic scope',version:8};
  knowledge.indexDecisions('qa',[{commandId:'host-approved',type:'approve',reason:'Preserve scope',task}]);
  const spec='Shared synthetic spec',digest=sha256(spec);
  await knowledge.archive(digest,spec);
  const grant=await gateway.issue({projectId:'qa',runId:'managed-fixture',step:'review',brief:'Synthetic project brief',artifacts:{spec:digest}});
  const text=skill('reviewer','agy_only');
  const projection:NativeProjection={projectRules:'Bound the review to synthetic sources.',managedRules:[{name:'review',text:'Keep the review independent.'}],
    skills:[{name:'reviewer',text,digest:sha256(text),compat:'agy_only',scope:'managed'}]};
  const execute=createAntigravityExecutor({async open(input){
    await installReviewHook(input.cwd,input.projection);
    const fixture=fileURLToPath(new URL('./fixtures/harness-projection-acp.mjs',import.meta.url));
    const child=spawn(process.execPath,[fixture,...(input.run.step==='plan'?['propose']:[])],{cwd:input.cwd,stdio:'pipe',windowsHide:true});
    const closed=new Promise<boolean>(resolve=>child.once('close',code=>resolve(code===0)));
    return {child,cwd:input.cwd,authorize:async()=>({identity:'oauth-business',readOnly:true,isolated:true,noFallback:true,bounded:true}),
      stop:()=>{child.stdin.end();return closed;}};
  }});
  const result=await execute({task,run:{id:'managed-fixture',step:'review',adapter:'antigravity',manifest:{}} as HarnessRun,cwd,
    gateway:grant,projection,prompt:'Review the frozen materials',signal:AbortSignal.timeout(5000),onBinding:binding=>assert.equal(binding.nativeSessionId,'synthetic-projected-acp')});
  assert.deepEqual(result,{status:'succeeded',output:'Projection inspected'});
  const audit=knowledge.auditForRun('qa','managed-fixture');
  assert.deepEqual(audit.map(row=>[row.tool,row.outcome]),[['tools/list','allowed'],['memory_get','allowed'],['artifact_read','allowed']]);
  const handoff=JSON.stringify({task:task.title,artifacts:[{id:'spec',sha256:digest}]});
  const handoffDigest=sha256(handoff);
  await knowledge.archive(handoffDigest,handoff);
  const planGrant=await gateway.issue({projectId:'qa',runId:'managed-plan',step:'plan',brief:'Synthetic project brief',artifacts:{spec:digest},
    memoryProposal:{taskId:task.id,handoffDigest}});
  const planCwd=join(dir,'plan');
  await mkdir(planCwd);
  const plan=await execute({task,run:{id:'managed-plan',step:'plan',adapter:'antigravity',manifest:{}} as HarnessRun,cwd:planCwd,
    gateway:planGrant,projection,prompt:handoff,signal:AbortSignal.timeout(5000),onBinding:()=>{}});
  assert.deepEqual(plan,result);
  const [pending]=knowledge.projectMemoryEntries('qa');
  assert.equal(pending.status,'proposed');
  assert.equal(pending.text,spec);
  assert.deepEqual(pending.source,{kind:'harness',taskId:task.id,runId:'managed-plan',handoffDigest,digest,
    artifact:{id:'spec',digest}});
});
