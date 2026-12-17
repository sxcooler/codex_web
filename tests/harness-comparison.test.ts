import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Runtime } from '../src/codex/runtime.ts';
import type { HarnessCheckpoint, HarnessRun, HarnessTask } from '../src/harness.ts';
import { compareHarnessBranches } from '../src/orchestration/comparison.ts';
import { HarnessStore } from '../src/orchestration/store.ts';
import { Projects } from '../src/projects.ts';
import { buildServer } from '../src/server/app.ts';
import { initializeAuth } from '../src/server/auth.ts';

const spec = 'Frozen test specification';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const now = '2026-11-30T00:00:00Z';
const checkpoint: HarnessCheckpoint = {
  taskId:'source',runId:'spec',reviewRunId:'review',baseCommit:'a'.repeat(40),specDigest:hash(spec),
};
const specRun: HarnessRun = {
  id:'spec',conversationId:'spec-session',step:'spec',adapter:'codex',round:0,status:'succeeded',
  startedAt:now,endedAt:now,output:spec,digest:hash(spec),manifest:{baseCommit:checkpoint.baseCommit},
};
const verifyRun: HarnessRun = {
  id:'verified',conversationId:'verification-session',step:'verify',adapter:'local',round:1,status:'succeeded',
  startedAt:now,endedAt:now,output:'checks passed',digest:hash('checks passed'),
  manifest:{baseCommit:checkpoint.baseCommit,verifiedDiff:{digest:hash('verified diff'),files:['result.txt']}},
};
function task(id: string, data: Partial<HarnessTask> = {}): HarnessTask {
  return {id,projectId:'project',title:id,version:5,status:'needs_you',step:'review',round:1,updatedAt:now,
    runs:[],findings:[],responses:[],...data};
}
const source=task('source',{runs:[specRun]});
const branch=(id:string,data:Partial<HarnessTask>={})=>task(id,{forkedFrom:checkpoint,...data});
const view=(selected:HarnessTask,tasks:HarnessTask[],strategy?:string)=>compareHarnessBranches(selected,{cursor:42,tasks},strategy);

test('all_success requires current verification with a frozen diff and leaves acceptance independent',()=>{
  const ready=task('source',{status:'ready',step:'verify',runs:[specRun,verifyRun]});
  const delivered=branch('b',{status:'completed',step:'verify',runs:[{...verifyRun,id:'verify-b'}]});
  const result=view(ready,[delivered,ready],'all_success');
  assert.equal(result.cursor,42);
  const [group]=result.groups;
  assert.equal(group.status,'succeeded');
  assert.deepEqual(group.branches.map(entry=>[entry.taskId,entry.outcome,entry.accepted]),
    [['source','verified',false],['b','verified',true]]);
  assert.equal(group.branches[0].verification?.diffDigest,hash('verified diff'));
  const stale=branch('b',{status:'queued',step:'implement',runs:[verifyRun]});
  const pending=view(stale,[ready,stale],'all_success').groups[0];
  assert.equal(pending.status,'pending');
  assert.equal(pending.branches[1].verification?.current,false);
  const noProof=branch('b',{status:'ready',step:'verify',runs:[{...verifyRun,manifest:{}}]});
  assert.equal(view(ready,[ready,noProof],'all_success').groups[0].status,'blocked');
  const manual=branch('b',{status:'ready',step:'verify',runs:[{...verifyRun,reconciliation:{outcome:'succeeded',evidence:'operator report'}}]});
  assert.equal(view(ready,[ready,manual],'all_success').groups[0].status,'blocked');
});

test('collect_all preserves failed, unstarted and unresolved verification evidence',()=>{
  const ready=task('source',{status:'ready',step:'verify',runs:[specRun,verifyRun]});
  const failed=branch('b',{status:'blocked',step:'verify',runs:[{
    ...verifyRun,id:'verify-failed',status:'failed',output:'x'.repeat(5000),error:'check failed',
  }]});
  const unknown=branch('c',{status:'unknown',step:'verify',runs:[{...verifyRun,id:'lost',status:'unknown'}]});
  const unstarted=branch('d');
  const complete=view(ready,[ready,failed]);
  assert.equal(complete.strategy,'collect_all');
  assert.equal(complete.groups[0].status,'collected');
  assert.equal(complete.groups[0].branches[1].outcome,'blocked');
  assert.equal(complete.groups[0].branches[1].verification?.error,'check failed');
  assert.equal(complete.groups[0].branches[1].verification?.output?.length,4096);
  assert.equal(complete.groups[0].branches[1].verification?.outputTruncated,true);
  assert.equal(view(ready,[ready,failed],'all_success').groups[0].status,'blocked');
  const partial=view(unknown,[ready,failed,unknown,unstarted]).groups[0];
  assert.equal(partial.status,'pending');
  assert.equal(partial.branches[2].outcome,'unknown');
  assert.equal(partial.branches[3].verification,undefined);
});

test('comparison separates exact checkpoints and rejects unrelated projects and divergent Spec as success',()=>{
  const b=branch('b');
  const revised=branch('c',{status:'ready',step:'verify',runs:[{...specRun,id:'changed',output:'Different Spec'},verifyRun]});
  const otherCheckpoint=branch('d',{forkedFrom:{...checkpoint,reviewRunId:'another-review'}});
  const foreign=branch('e',{projectId:'other-project'});
  const groups=view(source,[source,foreign,otherCheckpoint,revised,b],'all_success').groups;
  assert.equal(groups.length,2);
  const exact=groups.find(group=>group.checkpoint.reviewRunId==='review')!;
  assert.deepEqual(exact.branches.map(entry=>entry.taskId),['source','b','c']);
  assert.equal(exact.branches[2].outcome,'scope_changed');
  assert.equal(exact.branches[2].comparable,false);
  assert.equal(exact.status,'blocked');
  assert.equal(view(b,[source,b,otherCheckpoint]).groups.length,1);
  assert.deepEqual(view(source,[source]).groups,[]);
  const advanced={...source,runs:[specRun,{...specRun,id:'revision',output:'Updated source spec'}]};
  assert.equal(view(b,[advanced,b]).groups[0].status,'insufficient');
  assert.throws(()=>view(source,[source],'any_success'),{statusCode:400});
});

test('comparison route authenticates, validates strategy and queries SQLite without dispatching a task',async t=>{
  const root=await mkdtemp(join(tmpdir(),'harness-compare-'));
  const dataDir=join(root,'data'),work=join(root,'work');
  await mkdir(work);
  await initializeAuth(dataDir,'synthetic-comparison-password');
  const projects=new Projects(work);
  const project=await projects.create({name:'Comparison',folderName:'Comparison'});
  const other=await projects.create({name:'Other',folderName:'Other'});
  const fixture=new HarnessStore(join(dataDir,'harness.sqlite'));
  let originTask:HarnessTask;
  try{
    let current=fixture.command(project.id,{commandId:randomUUID(),expectedVersion:0,type:'create',title:'Source'});
    const writeSpec=fixture.claim(project.id,current.id,{baseCommit:checkpoint.baseCommit})!;
    current=fixture.finish(project.id,current.id,writeSpec.id,{status:'succeeded',output:spec});
    const review=fixture.claim(project.id,current.id,{})!;
    originTask=fixture.finish(project.id,current.id,review.id,{status:'succeeded',output:'{"findings":[]}'});
    fixture.command(project.id,{commandId:randomUUID(),expectedVersion:originTask.version,type:'fork',title:'Variant B',taskId:originTask.id});
  }finally{fixture.close();}
  const runtime=new Runtime({executable:process.execPath,cwd:work});
  let dispatches=0;
  const fail=async()=>{dispatches++;throw new Error('Comparison unexpectedly dispatched a run');};
  const origin='http://localhost:3000';
  const app=await buildServer({dataDir,origin,projects,runtime,harnessExecutors:{codex:fail,antigravity:fail,local:fail}});
  t.after(async()=>{await app.close();await runtime.close();await rm(root,{recursive:true,force:true});});
  const path=(id:string)=>'/api/harness/v1/projects/'+id+'/tasks/'+originTask.id+'/comparison';
  const headers={host:'localhost:3000',origin};
  assert.equal((await app.inject({url:path(project.id),headers})).statusCode,401);
  const session=await app.inject({url:'/api/auth/session',headers});
  const login=await app.inject({
    url:'/api/auth/login',method:'POST',payload:{password:'synthetic-comparison-password'},
    headers:{...headers,cookie:session.cookies[0].name+'='+session.cookies[0].value,'x-csrf-token':session.json().csrfToken},
  });
  const signedIn={...headers,cookie:login.cookies[0].name+'='+login.cookies[0].value};
  const response=await app.inject({url:path(project.id)+'?strategy=all_success',headers:signedIn});
  assert.equal(response.statusCode,200,response.body);
  assert.equal(response.json().strategy,'all_success');
  assert.equal(response.json().groups[0].status,'pending');
  assert.equal(response.json().groups[0].branches.length,2);
  assert.equal((await app.inject({url:path(project.id)+'?strategy=unknown',headers:signedIn})).statusCode,400);
  assert.equal((await app.inject({url:path(other.id),headers:signedIn})).statusCode,410);
  assert.equal(dispatches,0);
});

test('overview reads only the trusted project directory, with no dispatch or native catalog synchronization',async t=>{
  const root=await mkdtemp(join(tmpdir(),'harness-overview-')),work=join(root,'work'),dataDir=join(root,'data');
  await mkdir(work);
  const password='synthetic-overview-password',projects=new Projects(work);
  await initializeAuth(dataDir,password);
  const first=await projects.create({name:'First',folderName:'First'});
  const second=await projects.create({name:'Second',folderName:'Second'});
  const removed=await projects.create({name:'Removed',folderName:'Removed'});
  const hidden='c'.repeat(24);
  const seed=new HarnessStore(join(dataDir,'harness.sqlite'));
  try{
    for (const [projectId,title] of [[first.id,'First pending decision'],[second.id,'Second pending decision'],[removed.id,'Removed private task'],[hidden,'Outside project root']]) {
      const task=seed.command(projectId,{commandId:randomUUID(),expectedVersion:0,type:'create',title,text:'Synthetic private requirements'},
        {template:{id:'fixture-defaults',version:1,revision:'d'.repeat(64),defaults:{respond:{agent:'codex',model:'fixture-model',effort:'low'}}}});
      const run=seed.claim(projectId,task.id,{worktree:'Synthetic private workspace'})!;
      if (projectId===first.id) {
        seed.finish(projectId,task.id,run.id,{status:'succeeded',output:'Synthetic private specification'});
        const review=seed.claim(projectId,task.id,{})!;
        seed.finish(projectId,task.id,review.id,{status:'succeeded',output:JSON.stringify({findings:[
          {findingId:'F1',severity:'major',location:'Synthetic private location',evidence:'Synthetic private finding',suggestion:'Synthetic private suggestion'},
        ]})});
        const response=seed.claim(projectId,task.id,{branch:'harness/fixture',handoffDigest:'Synthetic private handoff',projection:{tools:['Synthetic private tool']}})!;
        seed.bind(projectId,task.id,response.id,{nativeSessionId:'Synthetic private native binding',turnId:'synthetic-confirmed-turn'});
        seed.finish(projectId,task.id,response.id,{status:'blocked',error:'Synthetic private diagnostic'});
      } else if (projectId===second.id) {
        seed.finish(projectId,task.id,run.id,{status:'succeeded',output:'Synthetic private specification'});
        const review=seed.claim(projectId,task.id,{})!;
        const current=seed.finish(projectId,task.id,review.id,{status:'succeeded',output:'{"findings":[]}'});
        seed.command(projectId,{type:'approve',commandId:randomUUID(),taskId:task.id,expectedVersion:current.version,text:'Synthetic private approval'});
        for (const label of ['plan','implementation','verification']) {
          const step=seed.claim(projectId,task.id,{})!;
          seed.finish(projectId,task.id,step.id,{status:'succeeded',output:'Synthetic private '+label});
        }
      } else seed.finish(projectId,task.id,run.id,{status:'blocked'});
    }
  }finally{seed.close();}
  await rename(removed.path,join(root,'detached'));
  const runtime=new Runtime({executable:process.execPath,cwd:work});
  let dispatches=0,nativeReads=0;
  t.mock.method(runtime,'listProjects',async()=>{nativeReads++;throw new Error('Unexpected native catalog read');});
  const fail=async()=>{dispatches++;throw new Error('The overview may not dispatch');};
  const origin='http://localhost:3000',headers={host:'localhost:3000',origin};
  const app=await buildServer({dataDir,origin,projects,runtime,harnessExecutors:{codex:fail,antigravity:fail,local:fail}});
  t.after(async()=>{await app.close();await runtime.close();await rm(root,{recursive:true,force:true});});
  const url='/api/harness/v1/overview';
  assert.equal((await app.inject({url,headers})).statusCode,401);
  const session=await app.inject({url:'/api/auth/session',headers});
  const login=await app.inject({url:'/api/auth/login',method:'POST',payload:{password},
    headers:{...headers,cookie:session.cookies[0].name+'='+session.cookies[0].value,'x-csrf-token':session.json().csrfToken}});
  const cookie={...headers,cookie:login.cookies[0].name+'='+login.cookies[0].value};
  const get=(route=url)=>app.inject({url:route,headers:cookie});
  const response=await get(url+'?projectId='+hidden);
  assert.equal(response.statusCode,200,response.body);
  assert.equal(response.headers['cache-control'],'no-store');
  assert.deepEqual(response.json().projects.map(({projectId,tasks}: {projectId:string;tasks:HarnessTask[]})=>[projectId,tasks.map(task=>task.title)]),[
    [first.id,['First pending decision']],[second.id,['Second pending decision']],
  ]);
  assert.doesNotMatch(response.body,/Removed private task|Outside project root/);
  assert.doesNotMatch(response.body,/Synthetic private/);
  const [firstCard,secondCard]=response.json().projects.map((entry:{tasks:HarnessTask[]})=>entry.tasks[0]);
  assert.equal(firstCard.runs.length,2);
  assert.deepEqual(firstCard.runs.at(-1).manifest,{branch:'harness/fixture',selection:{agent:'codex',model:'fixture-model',effort:'low'},
    model:'fixture-model',effort:'low',modelConfirmed:true});
  assert.deepEqual(firstCard.selections,{respond:{agent:'codex',model:'fixture-model',effort:'low'}});
  assert.equal(firstCard.template,undefined);
  assert.deepEqual(firstCard.intake,{source:'web'});
  assert.equal(firstCard.runs[0].step,'review');
  assert.ok(firstCard.runs[0].digest&&firstCard.runs[0].endedAt);
  assert.deepEqual(firstCard.findings,[]);
  assert.deepEqual(firstCard.responses,[]);
  assert.equal(secondCard.runs.at(-1).step,'verify');
  assert.equal(secondCard.runs.at(-1).status,'succeeded');
  const detail=await get('/api/harness/v1/projects/'+first.id+'/snapshot');
  assert.match(detail.body,/Synthetic private requirements/);
  const list=projects.list.bind(projects);
  const change=t.mock.method(projects,'list',async()=>{
    const visible=await list();
    await rename(second.path,join(root,'detached-during-read'));
    return visible;
  });
  const partial=await get();
  assert.equal(partial.statusCode,200,partial.body);
  assert.deepEqual(partial.json().projects.find((item:{projectId:string})=>item.projectId===second.id),{projectId:second.id,unavailable:true});
  assert.doesNotMatch(partial.body,/Second pending decision/);
  change.mock.restore();
  await rename(work,join(root,'catalog-offline'));
  assert.equal((await get()).statusCode,500);
  assert.equal(nativeReads,0);
  assert.equal(dispatches,0);
});
