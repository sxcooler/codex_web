import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import Fastify from 'fastify';
import { Runtime } from '../src/codex/runtime.ts';
import type {AgentExecutor,GatewayAccess,HarnessTask} from '../src/harness.ts';
import { Projects } from '../src/projects.ts';
import { registerHarness } from '../src/server/harness.ts';
import { HarnessGateway } from '../src/shared/gateway.ts';
import { HarnessKnowledge, sha256 } from '../src/shared/knowledge.ts';

async function rpc(grant:GatewayAccess,name:string,args:object={}) {
  const reply=await mcp(grant,'tools/call',{name,arguments:args});
  assert.equal(reply.status,200);
  return (await reply.json()).result;
}

function mcp(grant:GatewayAccess,method:string,params?:object) {
  return fetch(grant.url,{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+grant.token},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
}

test('explicitly confirmed project decisions preserve provenance and each gateway revision', async t=>{
  const dir=await mkdtemp(join(tmpdir(),'project-memory-'));
  const dataDir=join(dir,'data'),work=join(dir,'work');
  await Promise.all([mkdir(dataDir),mkdir(work)]);
  const projects=new Projects(work);
  const project=await projects.create({name:'Alpha',folderName:'alpha'}),other=await projects.create({name:'Beta',folderName:'beta'});
  const legacy=new DatabaseSync(join(dataDir,'harness-knowledge.sqlite'));
  legacy.exec(`CREATE TABLE decisions(project TEXT NOT NULL,id TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(project,id));
    CREATE VIRTUAL TABLE decision_fts USING fts5(project UNINDEXED,id UNINDEXED,body);`);
  for(const table of ['decisions','decision_fts']) {
    legacy.prepare(`INSERT INTO ${table} VALUES(?,?,?)`).run(project.id,'legacy','Earlier published decision');
  }
  legacy.close();
  const runtime=new Runtime({executable:process.execPath,cwd:work});
  const app=Fastify({ajv:{customOptions:{removeAdditional:false,coerceTypes:false}}});
  const quote='保留独立分支。',privateText='PRIVATE_AUTHOR_UNIQUE_SOURCE',otherText='保留独立分支。此条属于 Beta';
  let sourceAvailable=true;
  const harness=registerHarness(app,{dataDir,projects,runtime,authenticated:req=>req.headers.authorization==='test-auth',notify:()=>{},
    verifyProjectMemorySource:async(_projectId,selection)=>{
      if (!sourceAvailable || selection.role!=='user' || selection.turnId!=='turn-1') return undefined;
      if (selection.conversationId==='author-chat') return {projectId:project.id,conversationId:'author-chat',turnId:'turn-1',role:'user',text:privateText+'\n'+quote};
      if (selection.conversationId==='other-chat') return {projectId:other.id,conversationId:'other-chat',turnId:'turn-1',role:'user',text:otherText};
      return undefined;
    }});
  const knowledge=new HarnessKnowledge(dataDir),gateway=new HarnessGateway(knowledge);
  t.after(async()=>{await app.close();await gateway.close();knowledge.close();await runtime.close();await rm(dir,{recursive:true,force:true});});
  const url=(projectId=project.id)=>`/api/harness/v1/projects/${projectId}/memory`;
  const headers={authorization:'test-auth'};
  const command=(payload:Record<string,unknown>,projectId=project.id)=>app.inject({method:'POST',url:url(projectId)+'/commands',headers,payload});
  const proposal={type:'propose',commandId:'propose-alpha',expectedVersion:0,source:{conversationId:'author-chat',turnId:'turn-1',role:'user',quote,digest:sha256(quote)}};
  assert.equal((await app.inject({url:url()})).statusCode,401);
  assert.match(knowledge.memory(project.id,'legacy')!,/Earlier published decision/);
  assert.equal(knowledge.search(project.id,'published')[0].id,'legacy');
  const proposed=await command(proposal);
  assert.equal(proposed.statusCode,202,proposed.body);
  const entry=proposed.json().entry;
  assert.equal(entry.status,'proposed');
  assert.equal(entry.version,1);
  assert.equal(entry.text,quote);
  assert.deepEqual(entry.source,{kind:'conversation',...proposal.source});
  assert.deepEqual((await command(proposal)).json().entry,entry);
  assert.deepEqual((await app.inject({url:url(),headers})).json().entries,[entry]);
  assert.deepEqual(knowledge.search(project.id,'独立分支'),[]);
  assert.deepEqual(harness.projectMemorySnapshot(project.id).entries,[]);
  assert.equal((await command({...proposal,commandId:'propose-invalid',source:{...proposal.source,quote:'虚构原文',digest:sha256('虚构原文')}})).statusCode,409);
  assert.equal((await command({...proposal,commandId:'propose-digest',source:{...proposal.source,digest:sha256('other')}})).statusCode,409);
  assert.equal((await command({...proposal,commandId:'propose-role',source:{...proposal.source,role:'assistant'}})).statusCode,404);
  assert.equal((await command({...proposal,commandId:'propose-tool',source:{...proposal.source,role:'tool'}})).statusCode,400);
  assert.equal((await command({...proposal,commandId:'propose-foreign'},other.id)).statusCode,404);
  const issue=(runId:string,projectId=project.id)=>{
    const memoryRevision=knowledge.memoryRevision(projectId);
    return gateway.issue({projectId,runId,step:'review',brief:knowledge.brief(projectId,memoryRevision),memoryRevision,artifacts:{}});
  };
  const before=await issue('before-confirmation');
  const confirm={type:'confirm',commandId:'confirm-alpha',expectedVersion:1,id:entry.id};
  const confirmed=await command(confirm);
  assert.equal(confirmed.statusCode,202,confirmed.body);
  const active=confirmed.json().entry;
  assert.equal(active.status,'active');
  assert.equal(active.version,2);
  assert.equal((await rpc(before,'memory_get',{id:entry.id})).isError,true);
  const old=await issue('before-correction');
  assert.deepEqual(harness.projectMemorySnapshot(project.id).entries,[active]);
  const oldSearch=await rpc(old,'memory_search',{query:'独立分支'});
  const [hit]=JSON.parse(oldSearch.content[0].text);
  assert.equal(hit.id,entry.id);
  assert.equal(hit.source.version,2);
  assert.doesNotMatch(JSON.stringify(hit),/PRIVATE_AUTHOR_UNIQUE_SOURCE/);
  assert.match((await rpc(old,'project_brief')).content[0].text,/保留独立分支/);
  assert.doesNotMatch((await rpc(old,'project_brief')).content[0].text,/PRIVATE_AUTHOR_UNIQUE_SOURCE/);

  const otherProposal=await command({...proposal,commandId:'propose-other',source:{...proposal.source,conversationId:'other-chat',quote:otherText,digest:sha256(otherText)}},other.id);
  assert.equal(otherProposal.statusCode,202,otherProposal.body);
  const otherEntry=otherProposal.json().entry;
  assert.equal((await command({...confirm,id:otherEntry.id},other.id)).statusCode,202);
  const otherGrant=await issue('other',other.id);
  assert.deepEqual(JSON.parse((await rpc(otherGrant,'memory_search',{query:'独立分支'})).content[0].text).map((result:{id:string})=>result.id),[otherEntry.id]);
  assert.equal((await rpc(otherGrant,'memory_get',{id:entry.id})).isError,true);

  const correct={type:'correct',commandId:'correct-alpha',expectedVersion:2,id:entry.id,text:'改用临时工作树。'};
  assert.equal((await command({...correct,commandId:'correct-secret',text:'-----BEGIN PRIVATE KEY-----\nsecret-value'})).statusCode,422);
  const edits=await Promise.all([command(correct),command({...correct,commandId:'correct-alpha-parallel'})]);
  assert.deepEqual(edits.map(r=>r.statusCode).sort(),[202,409]);
  const corrected=edits.find(r=>r.statusCode===202)!.json().entry;
  assert.equal(corrected.version,3);
  assert.equal(corrected.supersedesVersion,2);
  const current=await issue('after-correction');
  assert.deepEqual(JSON.parse((await rpc(current,'memory_search',{query:'独立分支'})).content[0].text),[]);
  assert.match((await rpc(current,'project_brief')).content[0].text,/临时工作树/);
  assert.equal(JSON.parse((await rpc(old,'memory_get',{id:entry.id})).content[0].text).source.version,2);
  assert.equal(JSON.parse((await rpc(current,'memory_get',{id:entry.id})).content[0].text).source.version,3);
  const revoked=await command({type:'revoke',id:entry.id,expectedVersion:3,commandId:'revoke-alpha'});
  assert.equal(revoked.statusCode,202,revoked.body);
  assert.equal(revoked.json().entry.status,'revoked');
  const next=await issue('after-revoke');
  assert.equal((await rpc(next,'memory_get',{id:entry.id})).isError,true);
  assert.doesNotMatch((await rpc(next,'project_brief')).content[0].text,/临时工作树/);
  assert.match((await rpc(current,'project_brief')).content[0].text,/临时工作树/);
  assert.equal(knowledge.search(project.id,privateText).length,0);
  assert.deepEqual((await app.inject({url:url()+'/'+entry.id,headers})).json().entries.map((row:{version:number})=>row.version),[4,3,2,1]);
  assert.equal((await app.inject({url:url(other.id)+'/'+entry.id,headers})).statusCode,404);
  sourceAvailable=false;
  assert.deepEqual((await command(proposal)).json().entry,entry);
  assert.deepEqual((await command(confirm)).json().entry,active);
  assert.equal((await command({...confirm,id:otherEntry.id})).statusCode,409);
  assert.match(knowledge.memory(project.id,'legacy')!,/Earlier published decision/);
});

test('a later independent workflow review receives a private marker only after project confirmation',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'project-memory-review-'));
  const dataDir=join(dir,'data'),work=join(dir,'work');
  await Promise.all([mkdir(dataDir),mkdir(work)]);
  const projects=new Projects(work),project=await projects.create({name:'QA',folderName:'project'});
  const git=(...args:string[])=>execFileSync('git',args,{cwd:project.path,windowsHide:true});
  git('init','-q');
  await writeFile(join(project.path,'README.md'),'# Synthetic repository\n');
  git('add','README.md');
  git('-c','user.name=Fixture','-c','user.email=qa@example.invalid','commit','-qm','Fixture');
  const runtime=new Runtime({executable:process.execPath,cwd:work});
  t.mock.method(runtime,'foregroundBusy',()=>false);
  const app=Fastify({ajv:{customOptions:{removeAdditional:false,coerceTypes:false}}});
  t.after(async()=>{await app.close();await runtime.close();await rm(dir,{recursive:true,force:true});});
  const quote='WORKFLOW_ONCE_ONLY_457822 Keep the fixture branch.';
  const marker='WORKFLOW_ONCE_ONLY_457822',reviews=new Map<string,{prompt:string;hits:unknown[];brief:string;revision:unknown}>();
  const candidate='用独立工作树验证交付。', candidateTitle='Agent proposal example. '+candidate;
  const evidence='用正式回执查找对应的运行。';
  const longArtifact=evidence+'\n'+'Fixture evidence paragraph.\n'.repeat(3100);
  let proposalRun:GatewayAccess|undefined,proposalResults:any[]=[];
  const codex:AgentExecutor=async({task,run,prompt,gateway})=>{
    if(task.title===candidateTitle&&gateway){
      if(run.step==='spec'){
        proposalRun=gateway;
        const inventory=await (await mcp(gateway,'tools/list')).json();
        const denied=await (await mcp(gateway,'tools/call',{name:'memory_confirm',arguments:{}})).json();
        const valid={name:'memory_propose',arguments:{quote:candidate}};
        const receipts=await Promise.all([valid,valid,
          {name:'memory_propose',arguments:{quote:marker,artifactId:'fixture'}},
          {name:'memory_propose',arguments:{quote:marker}},
          {name:'memory_propose',arguments:{quote:candidate,projectId:'not-this-project'}},
          {name:'memory_propose',arguments:{quote:candidate,status:'active'}},
        ].map(async params=>await (await mcp(gateway,'tools/call',params)).json()));
        proposalResults=[inventory,denied,...receipts];
      }
      if(run.step==='plan'){
        const artifactId=task.runs.find(row=>row.step==='spec')!.id;
        assert.equal(JSON.parse(prompt).artifacts.find((source:{id:string})=>source.id===artifactId).content,undefined);
        const result=await rpc(gateway,'memory_propose',{artifactId,quote:evidence});
        assert.equal(result.isError,undefined);
      }
    }
    return run.step==='spec'?{status:'succeeded',output:task.title===candidateTitle?longArtifact:'Clean project-specific fixture specification.'}
      :{status:'blocked',error:'Synthetic test stops before work begins'};
  };
  const antigravity:AgentExecutor=async({task,run,prompt,gateway})=>{
    assert.ok(gateway);
    assert.ok(!gateway.tools?.includes('memory_propose'));
    const brief=(await rpc(gateway,'project_brief')).content[0].text;
    const hits=JSON.parse((await rpc(gateway,'memory_search',{query:marker})).content[0].text);
    reviews.set(task.id,{prompt,hits,brief,revision:run.manifest.memoryRevision});
    return {status:'succeeded',output:'{"findings":[]}'};
  };
  const harness=registerHarness(app,{dataDir,projects,runtime,authenticated:()=>true,notify:()=>{},
    executors:{codex,antigravity,local:codex},verifyProjectMemorySource:async(projectId,selection)=>
      projectId===project.id && selection.conversationId==='fixture' && selection.turnId==='source-turn' && selection.role==='user'
        ? {projectId,conversationId:'fixture',turnId:'source-turn',role:'user',text:quote}:undefined});
  const route='/api/harness/v1/projects/'+project.id;
  const send=async(path:string,payload:Record<string,unknown>)=>{
    const reply=await app.inject({method:'POST',url:route+path,payload});
    assert.equal(reply.statusCode,202,reply.body);
    return reply.json();
  };
  const review=async(title:string)=>{
    const task=await send('/commands',{type:'create',expectedVersion:0,commandId:randomUUID(),title}) as HarnessTask;
    for(let count=0;count<200;count++){
      const {tasks}=await app.inject({url:route+'/snapshot'}).then(response=>response.json()) as {tasks:HarnessTask[]};
      const latest=tasks.find(candidate=>candidate.id===task.id)!;
      if(latest.status==='needs_you'){
        assert.ok(reviews.has(latest.id));
        return latest;
      }
      if(['failed','blocked','unknown'].includes(latest.status))assert.fail(JSON.stringify({status:latest.status,note:latest.note}));
      await new Promise(resolve=>setTimeout(resolve,20));
    }
    assert.fail('Synthetic review did not reach its user gate');
  };
  const first=await review('Owner task');
  const approved=await send('/commands',{type:'approve',commandId:randomUUID(),expectedVersion:first.version,taskId:first.id,text:quote});
  assert.match(approved.note,/WORKFLOW_ONCE_ONLY_457822/);
  const unshared=await review('Independent review before project confirmation');
  const before=reviews.get(unshared.id)!;
  assert.deepEqual(before.hits,[]);
  assert.doesNotMatch(before.prompt,/WORKFLOW_ONCE_ONLY_457822/);
  assert.doesNotMatch(before.brief,/WORKFLOW_ONCE_ONLY_457822/);
  const {entry}=await send('/memory/commands',{type:'propose',commandId:randomUUID(),expectedVersion:0,
    source:{conversationId:'fixture',turnId:'source-turn',role:'user',quote,digest:sha256(quote)}});
  await send('/memory/commands',{type:'confirm',commandId:randomUUID(),expectedVersion:entry.version,id:entry.id});
  const shared=await review('Independent review after project confirmation');
  const after=reviews.get(shared.id)!;
  assert.match(after.prompt,/WORKFLOW_ONCE_ONLY_457822/);
  assert.match(after.brief,/WORKFLOW_ONCE_ONLY_457822/);
  assert.equal(after.hits.length,1);
  assert.ok(Number(after.revision)>Number(before.revision));

  const origin=await review(candidateTitle);
  assert.ok(proposalRun);
  assert.ok(proposalResults[0].result.tools.some((tool:{name:string})=>tool.name==='memory_propose'));
  assert.equal(proposalResults[1].error.code,-32602);
  assert.deepEqual(proposalResults[2].result,proposalResults[3].result);
  for(const rejected of proposalResults.slice(4))assert.equal(rejected.result.isError,true);
  const list=async()=>await app.inject({url:route+'/memory'}).then(response=>response.json().entries);
  const pending=(await list()).filter((row:{status:string})=>row.status==='proposed');
  assert.equal(pending.length,1);
  const candidateEntry=pending[0],originRun=origin.runs.find(row=>row.step==='spec')!;
  assert.deepEqual(candidateEntry.source,{kind:'harness',taskId:origin.id,runId:originRun.id,
    handoffDigest:originRun.manifest.handoffDigest,digest:sha256(candidate)});
  assert.equal(candidateEntry.text,candidate);
  assert.equal((await mcp(proposalRun,'tools/call',{name:'memory_propose',arguments:{quote:candidate}})).status,401);
  assert.deepEqual((await app.inject({url:route+'/tasks/'+origin.id+'/runs/'+originRun.id+'/gateway-audit'})).json().records
    .filter((row:{tool:string;outcome:string})=>row.tool==='memory_propose'&&row.outcome==='allowed')
    .map((row:{source:string})=>row.source),[sha256(candidate),sha256(candidate)]);
  assert.equal((await app.inject({method:'POST',url:route+'/memory/commands',payload:{type:'propose',commandId:randomUUID(),
    expectedVersion:0,source:candidateEntry.source}})).statusCode,400);
  await send('/commands',{type:'approve',commandId:randomUUID(),expectedVersion:origin.version,taskId:origin.id,text:'Continue with plan'});
  for(let count=0;count<200&&(await list()).length<3;count++)await new Promise(resolve=>setTimeout(resolve,20));
  const actualEvidence=(await list()).find((row:{text:string})=>row.text===evidence);
  assert.deepEqual(actualEvidence?.source.artifact,{id:originRun.id,digest:originRun.digest});
  assert.equal(actualEvidence.status,'proposed');
  const sourceResponse=await app.inject({url:route+'/memory/'+actualEvidence.id+'/1/evidence'});
  assert.equal(sourceResponse.statusCode,200);
  assert.equal(sourceResponse.body,longArtifact);
  assert.equal((await app.inject({url:route+'/memory/'+actualEvidence.id+'/2/evidence'})).statusCode,404);
  assert.ok(!registerSnapshot().some(row=>row.id===candidateEntry.id));
  const action=(type:string,expectedVersion:number,text?:string)=>send('/memory/commands',{type,id:candidateEntry.id,expectedVersion,commandId:randomUUID(),...(text&&{text})});
  await action('confirm',1);
  assert.equal(registerSnapshot().find(row=>row.id===candidateEntry.id)?.text,candidate);
  await action('correct',2,'采用修订后的持久规则。');
  assert.equal(registerSnapshot().find(row=>row.id===candidateEntry.id)?.text,'采用修订后的持久规则。');
  await action('revoke',3);
  assert.ok(!registerSnapshot().some(row=>row.id===candidateEntry.id));
  const history=await app.inject({url:route+'/memory/'+candidateEntry.id}).then(response=>response.json().entries);
  assert.deepEqual(history.map((row:{status:string})=>row.status),['revoked','active','active','proposed']);
  assert.deepEqual(history.at(-1).source,candidateEntry.source);
  function registerSnapshot(){
    return harness.projectMemorySnapshot(project.id).entries;
  }
});
