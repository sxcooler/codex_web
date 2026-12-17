import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Runtime } from '../src/codex/runtime.ts';
import type { AgentExecutor, HarnessSnapshot, HarnessTask } from '../src/harness.ts';
import { Projects } from '../src/projects.ts';
import { buildServer } from '../src/server/app.ts';
import { initializeAuth } from '../src/server/auth.ts';
import { sha256 } from '../src/shared/knowledge.ts';

test('authenticated workspace runs spec, manual fallback, gate, isolated implementation and acceptance', async t=>{
  const dir=await mkdtemp(join(tmpdir(),'harness journey ')), work=join(dir,'work'), dataDir=join(dir,'web');
  await mkdir(work);
  const projects=new Projects(work), project=await projects.create({name:'QA',folderName:'QA project'});
  const git=(args:string[])=>execFileSync('git',args,{cwd:project.path,encoding:'utf8',windowsHide:true});
  git(['init','-q']);
  await writeFile(join(project.path,'README.md'),'# Synthetic fixture\n');
  await mkdir(join(project.path,'.agents'));
  await writeFile(join(project.path,'.agents','project-brief.md'),'Never replace the existing public API.\n');
  git(['add','README.md','.agents/project-brief.md']);
  git(['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','fixture']);
  const head=git(['rev-parse','HEAD']).trim();
  const {id:projectId}=project, runtime=new Runtime({executable:process.execPath,cwd:work});
  let foregroundBusy=true;
  t.mock.method(runtime,'foregroundBusy',()=>foregroundBusy);
  const calls:string[]=[];
  const codex:AgentExecutor=async input=>{
    calls.push(input.run.step);
    if (input.task.forkedFrom) assert.equal(JSON.parse(input.prompt).variant,'Keep alternative B bounded');
    input.onBinding({nativeSessionId:'synthetic-'+input.run.id});
    if (input.task.title==='Ambiguous dispatch') return {status:'unknown',output:'x'.repeat(128*1024),error:'Native exit unconfirmed'};
    if (input.task.title==='Large offline review') {
      if (input.task.gate) await writeFile(join(dataDir,'harness-capabilities','policy.json'),'invalid policy');
      return {status:'succeeded',output:'A'.repeat(84*1024)+'END OF FROZEN SPEC'};
    }
    if (input.run.step==='implement') {
      await writeFile(join(input.cwd,'result.txt'),'tested artifact\n');
      return {status:'succeeded',output:'Created result.txt'};
    }
    assert.notEqual(input.cwd,input.run.manifest.worktree);
    if (input.run.step==='respond') return {status:'succeeded',output:JSON.stringify({spec:'Revised fixture specification',responses:[
      {findingId:'F1',disposition:'accept',reason:'Added acceptance check'},
    ]})};
    return {status:'succeeded',output:input.run.step==='spec'?'First fixture specification':'Plan from the approved specification'};
  };
  let reviewCalls=0;
  const antigravity:AgentExecutor=async input=>{
    calls.push('review');
    if (!reviewCalls++) return {status:'succeeded',output:JSON.stringify({findings:[{
      findingId:'F1',severity:'major',location:'Acceptance',evidence:'Missing check',suggestion:'Add the check',
    }]})};
    assert.match(input.prompt,/Revised fixture specification/);
    assert.doesNotMatch(input.prompt,/Added acceptance check|Missing check/);
    assert.equal(JSON.parse(input.prompt).requirements,'Preserve the fixture requirement across all reviews');
    return {status:'blocked',error:'Existing login cannot be used for automated review'};
  };
  const local:AgentExecutor=async input=>{
    calls.push('verify');assert.equal(await readFile(join(input.cwd,'result.txt'),'utf8'),'tested artifact\n');
    return {status:'succeeded',output:'Synthetic verification passed'};
  };
  await initializeAuth(dataDir,'isolated-harness-passphrase');
  const app=await buildServer({dataDir,origin:'http://localhost:3000',runtime,projects,harnessExecutors:{codex,antigravity,local}});
  t.after(async()=>{await app.close();await runtime.close();await rm(dir,{recursive:true,force:true});});
  const base='/api/harness/v1/projects/'+projectId, host={host:'localhost:3000'};
  assert.equal((await app.inject({url:base+'/snapshot',headers:host})).statusCode,401);
  const csrf=await app.inject({url:'/api/auth/session',headers:host});
  const headers={...host,origin:'http://localhost:3000','x-csrf-token':csrf.json().csrfToken,cookie:csrf.cookies[0].name+'='+csrf.cookies[0].value};
  const login=await app.inject({method:'POST',url:'/api/auth/login',headers,payload:{password:'isolated-harness-passphrase'}});
  headers.cookie+='; '+login.cookies[0].name+'='+login.cookies[0].value;
  const command=(payload:Record<string,unknown>)=>app.inject({method:'POST',url:base+'/commands',headers,payload});
  const creation={type:'create',commandId:randomUUID(),expectedVersion:0,title:'Generate the fixture artifact',text:'Preserve the fixture requirement across all reviews'};
  assert.equal((await app.inject({method:'POST',url:base+'/commands',headers:{...headers,'x-csrf-token':'wrong'},payload:creation})).statusCode,403);
  const created=await command(creation);
  assert.equal(created.statusCode,202,created.body);
  const intake=created.json().intake;
  assert.equal(intake.source,'web');
  assert.equal(intake.key,creation.commandId);
  assert.equal(intake.digest,sha256(JSON.stringify({title:creation.title,text:creation.text})));
  assert.ok(Number.isFinite(Date.parse(intake.receivedAt)));
  const taskId=created.json().id;
  assert.equal((await command(creation)).json().id,taskId);
  assert.deepEqual((await command({...creation,intakeSource:'cli'})).json().intake,intake);
  const queued=(await app.inject({url:base+'/snapshot',headers})).json().tasks[0];
  assert.equal(queued.status,'queued');assert.equal(queued.runs.length,0);assert.deepEqual(calls,[]);
  foregroundBusy=false;
  const wait=async(status:string,selected=taskId)=>{
    for(let i=0;i<300;i++){
      const response=await app.inject({url:base+'/snapshot',headers});
      assert.equal(response.statusCode,200,response.body);
      const task=(response.json() as HarnessSnapshot).tasks.find(task=>task.id===selected)!;
      if(task.status===status) return task;
      if(i===299) assert.fail(JSON.stringify({expected:status,actual:task.status,step:task.step,note:task.note}));
      await new Promise(done=>setTimeout(done,20));
    }
    throw new Error('unreachable');
  };
  const action=(task:HarnessTask,type:string,text?:string)=>command({commandId:randomUUID(),expectedVersion:task.version,taskId,type,text});
  const blocked=await wait('blocked');
  assert.equal(blocked.step,'review');
  const packet=await app.inject({url:base+'/tasks/'+taskId+'/handoff',headers});
  assert.equal(packet.statusCode,200,packet.body);assert.match(packet.json().text,/Revised fixture specification/);
  assert.match(JSON.parse(packet.json().text).brief,/Never replace the existing public API/);
  assert.match(await readFile(join(dataDir,'artifacts',String(blocked.runs.at(-1)!.manifest.briefRevision)),'utf8'),/Never replace the existing public API/);
  const fallback=await action(blocked,'manual_review','{"findings":[]}');
  assert.equal(fallback.statusCode,202,fallback.body);
  const gate=await wait('needs_you');
  assert.equal(gate.gate,'before_plan');assert.equal(gate.runs.at(-1)?.adapter,'human');
  assert.equal(calls.includes('plan'),false);
  const fork=await command({commandId:randomUUID(),expectedVersion:gate.version,taskId,type:'fork',title:'Alternate fixture',text:'Keep alternative B bounded'});
  assert.equal(fork.statusCode,202,fork.body);
  const alternate=fork.json() as HarnessTask;
  assert.equal(alternate.gate,'before_plan');assert.equal(alternate.runs.length,0);
  assert.equal((await action(blocked,'approve')).statusCode,409);
  assert.equal((await action(gate,'approve')).statusCode,202);
  const ready=await wait('ready');
  assert.deepEqual(calls,['spec','review','respond','review','plan','implement','verify']);
  assert.equal(ready.runs.at(-1)?.manifest.baseCommit,head);
  assert.equal(ready.runs[0].manifest.workflowVersion,1);
  const fetchArtifact=(runId:string,name:string)=>app.inject({url:base+'/tasks/'+taskId+'/runs/'+runId+'/artifacts/'+name,headers});
  const output=(step:string)=>ready.runs.findLast(run=>run.step===step&&run.status==='succeeded')!;
  const audit=base+'/tasks/'+taskId+'/runs/'+output('spec').id+'/gateway-audit';
  assert.equal((await app.inject({url:audit,headers:host})).statusCode,401);
  const access=await app.inject({url:audit,headers});
  assert.equal(access.statusCode,200,access.body);
  assert.equal(access.headers['cache-control'],'no-store');
  assert.ok(access.json().records.some((row:any)=>row.tool==='grant'&&row.step==='spec'&&row.outcome==='revoked'&&row.source===null));
  assert.equal((await app.inject({url:audit.replace('/tasks/'+taskId,'/tasks/'+alternate.id),headers})).statusCode,410);
  for (const [step,name] of [['spec','spec.md'],['review','review-r2.json'],['plan','plan.md'],['verify','verification.txt']]) {
    const read=await fetchArtifact(output(step).id,name);
    assert.equal(read.statusCode,200,read.body);
    assert.equal(read.headers['content-disposition'],`attachment; filename="${name}"`);
    assert.equal(read.body,output(step).output);
  }
  assert.match((await fetchArtifact(output('implement').id,'worktree.diff')).body,/\+tested artifact/);
  assert.equal((await fetchArtifact(output('spec').id,'plan.md')).statusCode,404);
  assert.equal((await app.inject({url:base+'/tasks/'+taskId+'/diff',headers})).json().patch.includes('+tested artifact'),true);
  assert.equal(git(['status','--porcelain']),'');
  const changed=join(String(ready.runs.at(-1)!.manifest.worktree),'result.txt');
  await writeFile(changed,'changed since verification\n');
  assert.equal((await action(ready,'accept')).statusCode,409);
  assert.match((await app.inject({url:base+'/tasks/'+taskId+'/diff',headers})).json().patch,/tested artifact/);
  await writeFile(changed,'tested artifact\n');
  assert.equal((await action(ready,'accept')).json().status,'completed');
  assert.equal((await app.inject({url:'/api/harness/v1/conversations/synthetic-'+ready.runs[0].id,headers})).json().taskId,taskId);
  assert.equal((await app.inject({url:'/api/harness/v1/conversations/legacy-id',headers})).json().kind,'legacy_native');
  assert.equal((await command({type:'approve',commandId:randomUUID(),taskId:alternate.id,expectedVersion:alternate.version})).statusCode,202);
  const other=await wait('ready',alternate.id);
  assert.equal(other.runs[0].manifest.baseCommit,head);assert.notEqual(other.runs[0].manifest.worktree,ready.runs[0].manifest.worktree);
  assert.equal((await app.inject({url:base+'/events?after=99999',headers})).statusCode,410);
  const uncertain=await command({...creation,title:'Ambiguous dispatch',commandId:randomUUID()});
  const unknown=await wait('unknown',uncertain.json().id);
  assert.equal(unknown.runs.length,1);assert.equal(unknown.runs[0].output,undefined);
  assert.equal((await command({type:'retry',commandId:randomUUID(),taskId:unknown.id,expectedVersion:unknown.version})).statusCode,409);
  await mkdir(join(dataDir,'harness-capabilities'),{recursive:true});
  await writeFile(join(dataDir,'harness-capabilities','policy.json'),JSON.stringify({version:1,disableTools:['artifact_read']}));
  const offline=await command({...creation,title:'Large offline review',commandId:randomUUID()});
  const limited=await wait('blocked',offline.json().id);
  assert.equal(limited.step,'review');assert.match(limited.note!,/artifact_read/);
  const exported=await app.inject({url:base+'/tasks/'+limited.id+'/handoff',headers});
  assert.equal(exported.statusCode,200,exported.body.slice(0,256));
  assert.equal(JSON.parse(exported.json().text).artifacts[0].content,'A'.repeat(84*1024)+'END OF FROZEN SPEC');
  const applyManual=await command({type:'manual_review',commandId:randomUUID(),taskId:limited.id,expectedVersion:limited.version,text:'{"findings":[]}'});
  assert.equal(applyManual.statusCode,202);
  await writeFile(join(dataDir,'harness-capabilities','policy.json'),JSON.stringify({version:1}));
  const back=await command({type:'revise',commandId:randomUUID(),taskId:limited.id,expectedVersion:applyManual.json().version,text:'Recheck the revised scope'});
  assert.equal(back.statusCode,202);
  const unprepared=await wait('blocked',limited.id);
  assert.equal(unprepared.step,'review');
  assert.equal((await app.inject({url:base+'/tasks/'+limited.id+'/handoff',headers})).statusCode,410);
  assert.equal((await command({type:'manual_review',commandId:randomUUID(),taskId:limited.id,expectedVersion:unprepared.version,text:'{"findings":[]}'})).statusCode,409);
});
