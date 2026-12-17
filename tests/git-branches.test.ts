import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {GitService} from '../src/server/git/service.ts';
import {Projects} from '../src/projects.ts';
import type {GitCommand,GitPreview,GitResult,GitState} from '../src/server/git/contracts.ts';

async function fixture(){
  const root=await mkdtemp(join(tmpdir(),'codex-web-git-branches-'));
  const work=join(root,'work'),data=join(root,'data');
  await mkdir(work);await mkdir(data);
  const projects=new Projects(work),project=await projects.create({name:'Example',folderName:'example'});
  const git=(...args:string[])=>execFileSync('git',args,{cwd:project.path,windowsHide:true,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  git('init','--initial-branch=main');
  git('symbolic-ref','HEAD','refs/heads/main');
  git('config','user.name','Git Test');git('config','user.email','git@example.invalid');
  git('config','commit.gpgsign','false');git('config','core.hooksPath',join(root,'hooks'));
  git('config','core.autocrlf','false');
  const write=(file:string,content:string|Buffer)=>writeFile(join(project.path,file),content);
  const read=(file:string)=>readFile(join(project.path,file),'utf8');
  const commit=async(file:string,content:string,message:string)=>{
    await write(file,content);git('add','--',file);git('commit','-m',message);return git('rev-parse','HEAD');
  };
  const base=await commit('file.txt','base\n','Base');
  const access={workspaceId:project.id,owner:'branch-test',authorize:async()=>{},busy:()=>false};
  const service=new GitService(projects,data),repo={workspaceId:project.id,repository:''};
  const state=()=>service.request(access,{...repo,mode:'state'}) as Promise<GitState>;
  const prepare=async(command:GitCommand)=>{
    const {identity,version}=await state();
    const request={...repo,identity,version,command};
    const preview=await service.request(access,{...request,mode:'preview'}) as GitPreview;
    return {preview,execute:()=>service.request(access,{...request,mode:'execute',token:preview.token,operationId:randomUUID()}) as Promise<GitResult>};
  };
  return {path:project.path,root,git,write,read,commit,base,state,prepare,run:async(command:GitCommand)=>(await prepare(command)).execute(),
    close:async()=>{service.close();await rm(root,{recursive:true,force:true});}};
}

test('branch creation, tracking, switching and safe local management',async t=>{
  const r=await fixture();t.after(r.close);
  r.git('branch','spare');r.git('tag','v1');
  assert.equal((await r.run({action:'create',name:'feature/中文',ref:r.base})).status,'success');
  assert.equal((await r.state()).branch,'feature/中文');
  assert.equal((await r.run({action:'rename',ref:'refs/heads/feature/中文',name:'feature/new'})).status,'success');
  assert.equal((await r.state()).branch,'feature/new');
  await assert.rejects(r.prepare({action:'delete',ref:'refs/heads/main'}),/protected/);
  const linked=join(r.root,'linked');r.git('worktree','add',linked,'spare');
  await assert.rejects(r.prepare({action:'switch',ref:'refs/heads/spare'}),/another worktree/);
  await assert.rejects(r.prepare({action:'delete',ref:'refs/heads/spare'}),/checked out/);
  r.git('worktree','remove',linked);
  await r.run({action:'delete',ref:'refs/heads/spare'});
  assert.equal((await r.state()).refs.some(ref=>ref.name==='spare'),false);
  await r.run({action:'switch',ref:'refs/tags/v1'});
  assert.equal((await r.state()).branch,'');
  assert.equal((await r.state()).head,r.base);
  r.git('remote','add','origin',r.path);
  r.git('update-ref','refs/remotes/origin/main',r.base);
  await r.run({action:'create',name:'tracking',ref:'refs/remotes/origin/main',track:true});
  assert.equal((await r.state()).upstreamRef,'refs/remotes/origin/main');
});

test('switch and integration protect ignored paths and restricted history',async t=>{
  const r=await fixture();t.after(r.close);
  await r.commit('.gitignore','ignored.txt\n','Ignore local files');
  r.git('switch','-c','target');
  await r.write('ignored.txt','target\n');r.git('add','-f','ignored.txt');r.git('commit','-m','Target file');
  r.git('switch','main');await r.write('ignored.txt','local\n');
  await assert.rejects(r.prepare({action:'switch',ref:'refs/heads/target'}),/Untracked or ignored/);
  await assert.rejects(r.prepare({action:'merge',ref:'refs/heads/target',ffOnly:true}),/Untracked or ignored/);
  assert.equal(await r.read('ignored.txt'),'local\n');
  r.git('switch','-c','assumed');await r.commit('file.txt','incoming\n','Tracked file update');r.git('switch','main');
  r.git('update-index','--assume-unchanged','file.txt');
  await assert.rejects(r.prepare({action:'switch',ref:'refs/heads/assumed'}),/hidden working tree entries/);
  r.git('update-index','--no-assume-unchanged','file.txt');
  r.git('switch','-c','hidden');await r.commit('.env.private','secret\n','Restricted change');r.git('switch','main');
  const compare=(await r.prepare({action:'compare',ref:'refs/heads/hidden'})).preview;
  assert.match(compare.detail??'',/1 changed paths are restricted/);
  assert.doesNotMatch(JSON.stringify(compare),/\.env\.private|secret/);
  await assert.rejects(r.prepare({action:'switch',ref:'refs/heads/hidden'}),/restricted paths/);
  await assert.rejects(r.prepare({action:'merge',ref:'refs/heads/hidden'}),/restricted paths/);
});

test('fast-forward preview, stale reference rejection, and squash commit',async t=>{
  const r=await fixture();t.after(r.close);
  r.git('switch','-c','topic');
  const first=await r.commit('new.txt','first\n','First');
  r.git('switch','main');
  const plan=await r.prepare({action:'merge',ref:'refs/heads/topic',ffOnly:true});
  assert.deepEqual(plan.preview.incoming?.map(commit=>commit.id),[first]);
  r.git('switch','topic');const second=await r.commit('new.txt','second\n','Second');r.git('switch','main');
  await assert.rejects(plan.execute(),/Repository changed|Preview changed/);
  await r.run({action:'merge',ref:'refs/heads/topic',ffOnly:true});
  assert.equal(r.git('rev-parse','HEAD'),second);
  r.git('switch','topic');await r.commit('new.txt','third\n','Third');const tip=await r.commit('new.txt','fourth\n','Fourth');r.git('switch','main');
  assert.equal((await r.run({action:'squashMerge',ref:'refs/heads/topic'})).status,'success');
  assert.equal(r.git('rev-parse','HEAD^'),second);
  assert.equal(r.git('rev-parse','topic'),tip);
  assert.equal(await r.read('new.txt'),'fourth\n');
});

test('stash limits the captured paths, successful pop removes the stash, conflicted pop retains it',async t=>{
  const r=await fixture();t.after(r.close);
  await r.write('file.txt','stashed\n');await r.write('untracked.txt','include me\n');await r.write('.env','keep me\n');
  const save=await r.prepare({action:'stash',includeUntracked:true,message:'Save selected'});
  assert.deepEqual(save.preview.files?.sort(),['file.txt','untracked.txt']);
  await save.execute();
  const saved=(await r.state()).stashes[0].oid;
  assert.equal(await r.read('.env'),'keep me\n');
  await assert.rejects(r.read('untracked.txt'),{code:'ENOENT'});
  assert.equal((await r.run({action:'pop',ref:saved})).status,'success');
  assert.equal((await r.state()).stashes.length,0);
  assert.equal(await r.read('file.txt'),'stashed\n');
  assert.equal(await r.read('untracked.txt'),'include me\n');
  await r.run({action:'stash'});
  const conflicting=(await r.state()).stashes[0].oid;
  await r.commit('file.txt','committed\n','Other edit');
  assert.equal((await r.run({action:'pop',ref:conflicting})).status,'paused');
  const paused=await r.state();
  assert.equal(paused.progress?.kind,'stash');assert.equal(paused.progress?.owned,true);
  const {preview}=await r.prepare({action:'resolve',paths:['file.txt']});
  await r.run({action:'resolve',paths:['file.txt'],side:'theirs',sourceVersion:preview.sourceVersion!});
  assert.deepEqual((await r.state()).conflicts,[]);
  assert.equal((await r.state()).stashes[0].oid,conflicting);
  await r.run({action:'dropStash',ref:conflicting});
  assert.equal((await r.state()).stashes.length,0);
});

test('web-owned merge blocks stale conflict drafts, stages only the selected path and continues',async t=>{
  const r=await fixture();t.after(r.close);
  r.git('switch','-c','topic');await r.commit('file.txt','theirs\n','Theirs');
  r.git('switch','main');await r.commit('file.txt','ours\n','Ours');
  assert.equal((await r.run({action:'merge',ref:'refs/heads/topic'})).status,'paused');
  assert.equal((await r.state()).progress?.owned,true);
  const {preview}=await r.prepare({action:'resolve',paths:['file.txt']});
  assert.equal(preview.base,'base\n');assert.equal(preview.ours,'ours\n');assert.equal(preview.theirs,'theirs\n');
  await assert.rejects(r.prepare({action:'resolve',paths:['file.txt'],side:'manual',content:preview.result!,sourceVersion:preview.sourceVersion!}),/unresolved conflict markers/);
  await r.write('file.txt',Buffer.from('\uFEFF'+(preview.result+'external change\n').replaceAll('\n','\r\n'),'utf16le'));
  await assert.rejects(r.prepare({action:'resolve',paths:['file.txt'],side:'manual',content:'stale\n',sourceVersion:preview.sourceVersion!}),/changed/);
  const fresh=(await r.prepare({action:'resolve',paths:['file.txt']})).preview;
  await r.write('untracked.txt','preserve\n');
  const resolution=await r.prepare({action:'resolve',paths:['file.txt'],side:'manual',content:'ours\ntheirs\n',sourceVersion:fresh.sourceVersion!});
  assert.equal(resolution.preview.result,'ours\ntheirs\n');
  await resolution.execute();
  assert.equal(r.git('diff','--cached','--name-only'),'file.txt');
  r.git('add','--','untracked.txt');
  await assert.rejects(r.prepare({action:'continue'}),/staged paths cannot be verified/);
  r.git('restore','--staged','--','untracked.txt');
  assert.equal((await r.run({action:'continue'})).status,'success');
  assert.equal(r.git('rev-list','--parents','-1','HEAD').split(' ').length,3);
  assert.deepEqual(await readFile(join(r.path,'file.txt')),Buffer.from('\uFEFFours\r\ntheirs\r\n','utf16le'));
  assert.equal(await r.read('untracked.txt'),'preserve\n');
});

test('rebase pauses more than once, can skip a replay and continue from actual Git state',async t=>{
  const r=await fixture();t.after(r.close);
  await r.commit('other.txt','base\n','Other base');
  r.git('switch','-c','topic');
  const first=await r.commit('file.txt','topic first\n','Topic first');
  const second=await r.commit('other.txt','topic second\n','Topic second');
  r.git('switch','main');await r.commit('file.txt','main first\n','Main first');await r.commit('other.txt','main second\n','Main second');
  r.git('switch','topic');
  assert.equal((await r.run({action:'rebase',ref:'refs/heads/main'})).status,'paused');
  let state=await r.state();assert.equal(state.progress?.current,first);assert.equal(state.progress?.owned,true);
  assert.equal((await r.run({action:'skip'})).status,'paused');
  state=await r.state();assert.equal(state.progress?.current,second);assert.equal(state.progress?.owned,true);
  const {preview}=await r.prepare({action:'resolve',paths:['other.txt']});
  assert.equal(preview.ours,'main second\n');assert.equal(preview.theirs,'topic second\n');
  await r.run({action:'resolve',paths:['other.txt'],side:'theirs',sourceVersion:preview.sourceVersion!});
  assert.equal((await r.run({action:'continue'})).status,'success');
  state=await r.state();assert.equal(state.progress,undefined);assert.equal(state.branch,'topic');
  assert.equal(r.git('rev-list','--count','main..topic'),'1');
  assert.equal(state.recovery.some(recovery=>recovery.action==='rebase'),true);
});

test('squash conflicts expose continuation and targeted abort without disturbing untracked files',async t=>{
  const r=await fixture();t.after(r.close);
  r.git('switch','-c','topic');await r.commit('file.txt','topic\n','Topic edit');
  await r.commit('only.txt','automatically staged\n','Uncontested addition');
  r.git('switch','main');const head=await r.commit('file.txt','main\n','Main edit');
  await r.write('untracked.txt','untouched\n');
  assert.equal((await r.run({action:'squashMerge',ref:'refs/heads/topic'})).status,'paused');
  assert.equal((await r.state()).progress?.squash,true);
  assert.equal((await r.run({action:'abort'})).status,'success');
  assert.equal((await r.state()).progress,undefined);
  assert.equal(await r.read('file.txt'),'main\n');assert.equal(await r.read('untracked.txt'),'untouched\n');
  await assert.rejects(r.read('only.txt'),{code:'ENOENT'});
  assert.equal(r.git('rev-parse','HEAD'),head);
  await r.run({action:'squashMerge',ref:'refs/heads/topic'});
  const {preview}=await r.prepare({action:'resolve',paths:['file.txt']});
  await r.run({action:'resolve',paths:['file.txt'],side:'theirs',sourceVersion:preview.sourceVersion!});
  assert.equal((await r.run({action:'continue'})).status,'success');
  assert.equal(r.git('rev-parse','HEAD^'),head);
  assert.equal(await r.read('file.txt'),'topic\n');
});
