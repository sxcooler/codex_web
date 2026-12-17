import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createLocalRunner} from '../src/adapters/local/index.ts';
import {freezeWorkflowTemplate} from '../src/orchestration/templates.ts';
import {Projects} from '../src/projects.ts';
import type {AdapterInput} from '../src/harness.ts';

test('committed templates freeze allowlisted script checks and require test',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'harness-script-template-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const projects=new Projects(dir),project=await projects.create({name:'QA scripts',folderName:'qa-scripts'});
  const git=(...args:string[])=>execFileSync('git',args,{cwd:project.path});
  git('init','-q');
  const path=join(project.path,'.agents','workflows');
  await mkdir(path,{recursive:true});
  const yaml='version: 2\nworkflow: spec-review-implement\n';
  await writeFile(join(path,'default.yaml'),yaml+'scriptChecks: [test, typecheck, build]\n');
  await writeFile(join(path,'invalid.yaml'),yaml+'scriptChecks: [build, deploy]\n');
  git('add','--','.agents/workflows');
  git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','fixture');
  const frozen=await freezeWorkflowTemplate(projects,project.id);
  assert.deepEqual(frozen.template.scriptChecks,['test','typecheck','build']);
  assert.deepEqual((await freezeWorkflowTemplate(projects,project.id,'spec-review-implement')).template.scriptChecks,['test']);
  await writeFile(join(path,'default.yaml'),yaml+'scriptChecks: [test]\n');
  assert.deepEqual((await freezeWorkflowTemplate(projects,project.id)).template.scriptChecks,frozen.template.scriptChecks);
  await assert.rejects(freezeWorkflowTemplate(projects,project.id,'invalid'),/verification script checks/);
});

test('script checks preserve independent missing, failed and successful receipts',async t=>{
  const cwd=await mkdtemp(join(tmpdir(),'harness-script-checks-'));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  const git=(...args:string[])=>execFileSync('git',args,{cwd});
  git('init','-q');
  await writeFile(join(cwd,'package.json'),JSON.stringify({scripts:{test:'ignored fixture',build:'ignored fixture'}}));
  git('add','package.json');
  git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','fixture');
  const fake=join(cwd,'container-peer.cjs');
  await writeFile(fake,`
    const assert=require('node:assert/strict');
    const args=process.argv.slice(2);
    assert.equal(args[0],'run');
    assert.ok(args.includes('--network=none') && args.includes('--read-only'));
    assert.ok(args.some(arg=>arg.endsWith(',dst=/workspace,readonly')));
    if(args.includes('--entrypoint=npm')){
      assert.deepEqual(args.slice(-2),['test','--ignore-scripts']);
      console.log('test fixture evidence'); process.exitCode=7;
    }else{
      assert.ok(args.includes('--entrypoint=node'));
      assert.deepEqual(args.slice(-3),['run','build','--ignore-scripts']);
      console.log('build fixture evidence');
    }
  `);
  const run={step:'verify',manifest:{scriptChecks:['test','typecheck','build']}};
  const input={cwd,run,task:{},signal:new AbortController().signal,onBinding() {}} as unknown as AdapterInput;
  const result=await createLocalRunner({image:'sha256:'+'1'.repeat(64),executable:process.execPath,args:[fake]})(input);
  assert.equal(result.status,'failed');
  assert.match(result.output!,/npm test --ignore-scripts \[container\] failed \(exit 7\)/);
  assert.match(result.output!,/npm run typecheck --ignore-scripts \[not started\] blocked \(exit unavailable\)/);
  assert.match(result.output!,/npm run build --ignore-scripts \[container\] succeeded \(exit 0\)/);
  assert.match(result.output!,/test fixture evidence/);
  assert.match(result.output!,/build fixture evidence/);
});
