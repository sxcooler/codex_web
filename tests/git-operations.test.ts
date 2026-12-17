import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp,mkdir,readFile,rename,rm,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Projects } from '../src/projects.ts';
import { GitService,type GitAccess } from '../src/server/git/service.ts';
import { gitSupports } from '../src/server/git/state.ts';
import { Maintenance } from '../src/server/maintenance.ts';
import type { GitCommand,GitPreview,GitResult,GitState } from '../src/server/git/contracts.ts';

async function fixture(t:test.TestContext){
  const root=await mkdtemp(join(tmpdir(),'git-web-actions-'));
  const repo=join(root,'repo');
  const git=(...args:string[])=>execFileSync('git',args,{cwd:repo,windowsHide:true,encoding:'utf8',stdio:'pipe'}).trim();
  await mkdir(repo);
  const init=()=>{
    git('init','-b','feature');
    git('config','user.name','Fixture');
    git('config','user.email','user@example.invalid');
    git('config','commit.gpgSign','false');
    git('config','core.autocrlf','false');
  };
  init();
  const projects=new Projects(root),workspaceId=(await projects.list()).find(project=>project.name==='repo')!.id;
  const access:GitAccess={workspaceId,owner:randomUUID(),authorize:async()=>{},busy:()=>false};
  const maintenance=new Maintenance(),events:string[]=[];
  const open=()=>new GitService(projects,root,maintenance,(_id,_path,version)=>events.push(version));
  let service=open();
  const restart=()=>{service.close();service=open();};
  t.after(async()=>{service.close();await rm(root,{recursive:true,force:true});});
  const request=async(body:object,as=access)=>service.request(as,{workspaceId,repository:'',...body});
  const state=async()=>await request({mode:'state'}) as GitState;
  const plan=async(command:GitCommand,snapshot?:GitState)=>{
    const {version,identity}=snapshot??await state();
    const parameters={command,version,identity};
    const preview=await request({...parameters,mode:'preview'}) as GitPreview;
    return {...parameters,mode:'execute',token:preview.token,operationId:randomUUID()};
  };
  const run=async(command:GitCommand)=>await request(await plan(command)) as GitResult;
  const write=(file:string,text:string)=>writeFile(join(repo,file),text);
  return {git,repo,root,init,write,request,state,plan,run,restart,access,events,maintenance,projects};
}

test('semantic Git minimums accept later minor, major and double-digit patch versions',()=>{
  for(const [key,min] of [['write',30],['push',31],['rebase',45]] as const){
    assert.equal(gitSupports('2.'+(min-1)+'.99',key),false);
    for(const version of ['2.'+min+'.0','2.'+min+'.10','2.100.0','3.0.0'])assert.ok(gitSupports(version,key));
    for(const version of ['2.9.0','2.'+min+'.0-rc.1','unknown'])assert.equal(gitSupports(version,key),false);
  }
});

test('first commit, preview revalidation, operation replay, amend and recovery survive a restart',async t=>{
  const f=await fixture(t);
  await f.write('note.txt','first\n');
  const stage=await f.plan({action:'stage',paths:['note.txt']});
  await f.write('note.txt','newer\n');
  await assert.rejects(f.request(stage),/changed/);
  assert.equal(f.git('diff','--cached','--name-only'),'');
  await f.run({action:'stage',paths:['note.txt']});
  const commit=await f.plan({action:'commit',message:'首个提交'});
  await assert.rejects(f.request({...commit,operationId:randomUUID(),command:{...commit.command,message:'tamper'}}),/Preview changed/);
  const receipt=await f.request(commit) as GitResult;
  assert.equal(receipt.status,'success');
  assert.equal((await f.request(commit) as GitResult).head,receipt.head);
  assert.equal(f.git('rev-list','--count','HEAD'),'1');
  await assert.rejects(f.request({...commit,command:{action:'commit',message:'different'}}),/different request/);
  f.git('tag','draft-local');
  const original=await f.state();
  const amendPreview=await f.request({mode:'preview',command:{action:'amend',message:'只修改说明'},
    version:original.version,identity:original.identity}) as GitPreview;
  assert.match(amendPreview.detail!,/refs\/tags\/draft-local/);
  await f.run({action:'amend',message:'只修改说明'});
  assert.equal(f.git('rev-parse','draft-local'),receipt.head);
  f.restart();
  const state=await f.state();
  assert.equal(state.recovery.length,1);
  assert.equal(state.recovery[0].head,receipt.head);
  assert.equal(state.subject,'只修改说明');
  const ref=state.recovery[0].id;
  await f.run({action:'recover',ref,name:'rescue'});
  assert.equal(f.git('rev-parse','rescue'),receipt.head);
  await f.run({action:'clearRecovery',ref});
  assert.deepEqual((await f.state()).recovery,[]);
  assert.equal(f.events.length,5);
});

test('snapshot protects replaced directories, concurrent writes, busy tasks and late permission loss',async t=>{
  const f=await fixture(t);
  await f.write('a','content');
  const first=await f.plan({action:'stage',paths:['a']});
  const second={...first,operationId:randomUUID()};
  const replies=await Promise.allSettled([f.request(first),f.request(second)]);
  assert.equal(replies.filter(r=>r.status==='fulfilled').length,1);
  await f.run({action:'commit',message:'base'});
  await f.write('a','approved');
  let checksDuringWrite=0;
  await assert.rejects(f.request(await f.plan({action:'stage',paths:['a']}),{...f.access,authorize:async()=>{
    if(++checksDuringWrite===3)await f.write('a','unapproved');
  }}),/changed/);
  assert.equal(f.git('diff','--cached','--name-only'),'');
  await f.write('a','content');
  const create=await f.plan({action:'create',name:'scratch'});
  await assert.rejects(f.request(create,{...f.access,busy:()=>true}),/task/);
  let checks=0;
  await assert.rejects(f.request({...create,operationId:randomUUID()},{...f.access,authorize:async()=>{if(++checks>1)throw Error('revoked');}}),/revoked/);
  assert.equal(f.git('branch','--show-current'),'feature');
  await rename(join(f.repo,'.git'),join(f.root,'old'));
  f.init();
  await assert.rejects(f.request({...create,operationId:randomUUID()}),/Repository changed/);
});

test('restricted status and conflicts stay out of ordinary file lists, owned resolution can continue after reconnect',async t=>{
  const f=await fixture(t);
  await f.write('.env','secret');
  await f.write('a.txt','base\n');
  f.git('add','.env','a.txt');
  const before=await f.state();
  assert.equal(before.restrictedStaged,1);
  assert.ok(!JSON.stringify(before).includes('.env'));
  await assert.rejects(f.plan({action:'commit',message:'blocked'}));
  f.git('rm','--cached','.env');
  f.git('commit','-m','base');
  f.git('switch','-c','side');
  await f.write('a.txt','theirs\n');f.git('commit','-am','theirs');
  f.git('switch','feature');
  await f.write('a.txt','ours\n');f.git('commit','-am','ours');
  assert.equal((await f.run({action:'merge',ref:'refs/heads/side'})).status,'paused');
  f.restart();
  const state=await f.state();
  assert.deepEqual(state.conflicts,['a.txt']);assert.ok(state.progress?.owned);
  assert.equal((await f.projects.gitFileGroups(f.access.workspaceId)).count,0);
  const outsider=await f.request({mode:'state'},{...f.access,owner:'another'}) as GitState;
  assert.equal(outsider.progress?.owned,false);
  const query:GitCommand={action:'resolve',paths:['a.txt']};
  const preview=await f.request({mode:'preview',version:state.version,identity:state.identity,command:query}) as GitPreview;
  await f.run({...query,side:'theirs',sourceVersion:preview.sourceVersion});
  await f.write('other.txt','unrelated');f.git('add','other.txt');
  await assert.rejects(f.plan({action:'continue'}),/staged|resolution/);
  f.git('restore','--staged','other.txt');
  await f.run({action:'continue'});
  assert.equal((await f.state()).progress,undefined);
  assert.equal((await readFile(join(f.repo,'a.txt'),'utf8')).trim(),'theirs');
});

test('shared tag-only publications and deleted remote tips block rewrite, even with no upstream',async t=>{
  const f=await fixture(t);
  await f.write('a','first');
  f.git('add','a');f.git('commit','-m','base');
  const remote=join(f.root,'remote.git');
  f.git('init','--bare','-b','main',remote);
  f.git('remote','add','origin',remote);
  f.git('push','origin','HEAD:refs/heads/main');
  await f.write('a','next');f.git('commit','-am','next');
  await assert.rejects(f.plan({action:'amend',message:'edit'}),/Fetch/);
  const first=await f.run({action:'fetch',remote:'origin'});
  assert.equal(first.remotes?.[0]?.status,'updated');
  await f.plan({action:'amend',message:'edit'});
  f.git('tag','-a','release','-m','release');f.git('push','origin','refs/tags/release');
  f.git('tag','-d','release');
  assert.equal((await f.run({action:'fetch'})).status,'success');
  assert.equal(f.git('tag'),'');
  await assert.rejects(f.plan({action:'amend',message:'edit'}),/already shared/);
  f.git('push','origin',':refs/tags/release');
  await f.run({action:'fetch'});
  await assert.rejects(f.plan({action:'amend',message:'edit'}),/already shared/);
});

test('generation is text-only, validates current selection and refuses stale index or busy tasks',async t=>{
  const f=await fixture(t);
  await f.write('file','approved text');
  f.git('add','file');
  await f.write('file','private unstaged');
  const q:GitCommand={action:'generate',model:'fixture'};
  await assert.rejects(f.plan(q),/unavailable/);
  const seen:string[]=[];
  f.access.ai={agent:'fake',model:'fixture',generate:async text=>{seen.push(text);return 'suggestion';}};
  f.access.busy=()=>true;
  await assert.rejects(f.plan(q),/task/);
  f.access.busy=()=>false;
  const plan=await f.plan(q);
  assert.equal((await f.request(plan) as GitResult).message,'suggestion');
  assert.equal((await f.request(plan) as GitResult).message,undefined);
  assert.match(seen[0],/approved text/);
  assert.ok(!seen[0].includes('private unstaged'));
  f.access.ai.generate=async()=>{f.git('add','file');return 'stale';};
  await assert.rejects(f.run(q),/out of date/);
});

test('a separately restarted local merge cannot inherit a web pause for the same commits',async t=>{
  const f=await fixture(t);
  await f.write('a','base');f.git('add','a');f.git('commit','-m','base');
  f.git('switch','-c','side');await f.write('a','side');f.git('commit','-am','side');
  f.git('switch','feature');await f.write('a','local');f.git('commit','-am','local');
  assert.equal((await f.run({action:'merge',ref:'refs/heads/side'})).status,'paused');
  f.git('merge','--abort');
  assert.throws(()=>f.git('merge','--no-edit','side'));
  assert.equal((await f.state()).progress?.owned,false);
  await assert.rejects(f.plan({action:'abort'}),/original workspace/);
});
