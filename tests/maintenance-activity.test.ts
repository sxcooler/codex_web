import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EditorConversations} from '../src/orchestration/editor-conversations.ts';
import {Projects} from '../src/projects.ts';
import type {EditorAgent} from '../src/shared/agents.ts';
import { Maintenance } from '../src/server/maintenance.ts';

test('dispatch wins before it has a native handle and may finish after a refused stop', async () => {
  const maintenance=new Maintenance();
  const release=maintenance.admit({source:'antigravity',operationId:'first-message',kind:'writing'});
  await assert.rejects(maintenance.beginMaintenance(),{code:'RUNTIME_THREAD_BUSY'});
  assert.equal((await maintenance.inspectMaintenance()).activities[0].operationId,'first-message');
  release();
  await maintenance.beginMaintenance();
  assert.equal(maintenance.tryAdmit({source:'antigravity',operationId:'next',kind:'writing'}),undefined);
});

test('maintenance fences a queued dispatch or answer during the final native check', async () => {
  const reached=Promise.withResolvers<void>(), finish=Promise.withResolvers<void>();
  const report={checkedAt:'',complete:true,sessions:[],blockers:[],issues:[],canRestart:true,canForce:false,version:'idle'};
  const maintenance=new Maintenance({
    async inspectRestart(){reached.resolve();await finish.promise;return report;},
    async prepareRestart(){},async authorizeRestart(){return undefined;},
  });
  const beginning=maintenance.beginMaintenance();
  await reached.promise;
  for(const operationId of ['queued-turn','approval-answer','harness-claim']){
    assert.throws(()=>maintenance.admit({source:'antigravity',operationId,kind:'writing'}),{code:'RUNTIME_UPDATING'});
  }
  finish.resolve();
  await beginning;
});

test('an admitted native write does not wait for an inspection before it can finish',async ()=>{
  let inspected=false;
  const maintenance=new Maintenance({
    hasMaintenanceWrites:()=>true,
    async inspectRestart(){inspected=true;throw Error('the native write is still in progress');},
    async prepareRestart(){},async authorizeRestart(){return undefined;},
  });
  await assert.rejects(maintenance.beginMaintenance(),{code:'RUNTIME_THREAD_BUSY'});
  assert.equal(inspected,false);
  assert.equal(maintenance.accepting,true);
});

test('pending agent and Harness activity and uncertain outcomes block maintenance', async () => {
  const maintenance=new Maintenance();
  const activities=[
    {source:'antigravity',operationId:'editor-round',kind:'approval'},
    {source:'harness',operationId:'harness-round',kind:'input'},
    {source:'third-party',operationId:'unknown-round',kind:'unknown'},
  ] as const;
  for(const activity of activities){
    const unregister=maintenance.register(()=>[activity]);
    const report=await maintenance.inspectMaintenance();
    assert.deepEqual(report.activities,[{...activity,ownership:'web'}]);
    assert.equal(report.canForce,false);
    await assert.rejects(maintenance.beginMaintenance());
    unregister();
  }
  assert.equal((await maintenance.inspectMaintenance()).canRestart,true);
});

test('a failed final native check restores admission and outdated force approval is refused', async () => {
  let version='first', fail=true;
  const session={threadId:'native-thread',turnId:'native-turn',kind:'running',category:'session'} as const;
  const maintenance=new Maintenance({
    async inspectRestart(){return {checkedAt:'',complete:true,sessions:[session],blockers:[],issues:[],canRestart:false,canForce:true,version};},
    async authorizeRestart(){return {epoch:'native-epoch',sessions:[session]};},
    async prepareRestart(){if(fail)throw Error('native shutdown failed');},
  });
  const first=await maintenance.inspectMaintenance();
  const force=await maintenance.authorizeRestart({mode:'force',version:first.version});
  await assert.rejects(maintenance.beginMaintenance(force),/native shutdown failed/);
  maintenance.admit({source:'antigravity',operationId:'retry',kind:'writing'})();
  version='changed';fail=false;
  await assert.rejects(maintenance.beginMaintenance(force),{code:'RUNTIME_RESTART_CHANGED'});
  await assert.rejects(maintenance.beginMaintenance({epoch:'native-epoch',sessions:[session]}),{code:'RUNTIME_RESTART_CHANGED'});
  const fresh=await maintenance.inspectMaintenance();
  await maintenance.beginMaintenance(await maintenance.authorizeRestart({mode:'force',version:fresh.version}));
});

test('an actual editor round blocks maintenance before native open and while waiting for approval',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'maintenance-editor-'));
  const reached=Promise.withResolvers<void>(),open=Promise.withResolvers<void>(),approval=Promise.withResolvers<void>();
  const completed=Promise.withResolvers<{status:'completed'}>();
  const catalog={models:[{id:'fixture-model',label:'Fixture'}],defaultModel:'fixture-model'};
  const agent:EditorAgent={id:'antigravity',label:'Fixture',view:'standard',available:async()=>true,models:async()=>catalog,
    async open(){
      reached.resolve();await open.promise;
      return {nativeSessionId:'isolated-thread',catalog,select:async()=>({model:'fixture-model'}),
        async prompt(_text,events){
          events.permission({id:'allow',title:'Test approval',options:[{id:'yes',label:'Allow'}]});
          approval.resolve();
          return completed.promise;
        },
        answer(){completed.resolve({status:'completed'});},
        cancel(){completed.resolve({status:'completed'});},async close(){}};
    }};
  const maintenance=new Maintenance();
  const chats=new EditorConversations(join(dir,'editor.sqlite'),new Projects(dir),[agent],undefined,undefined,undefined,maintenance);
  t.after(async()=>{open.resolve();completed.resolve({status:'completed'});await chats.close();await rm(dir,{recursive:true,force:true});});
  const created=await chats.create({agentId:agent.id,clientRequestId:randomUUID(),prompt:'fixture'});
  assert.ok(created);
  await reached.promise;
  await assert.rejects(maintenance.beginMaintenance(),{code:'RUNTIME_THREAD_BUSY'});
  const starting=(await maintenance.inspectMaintenance()).activities[0];
  assert.equal(starting.nativeSessionId,undefined);
  assert.equal(starting.kind,'writing');
  open.resolve();
  await approval.promise;
  const blocked=(await maintenance.inspectMaintenance()).activities[0];
  assert.equal(blocked.kind,'approval');
  assert.equal(blocked.nativeSessionId,'isolated-thread');
  await assert.rejects(maintenance.beginMaintenance(),{code:'RUNTIME_THREAD_BUSY'});
  const turn=chats.snapshot(created.threadId).turns[0];
  const persisted=Promise.withResolvers<void>();
  chats.changes.on(created.threadId,()=>{if(chats.snapshot(created.threadId).turns[0].status==='completed')persisted.resolve();});
  await chats.action(created.threadId,'permissions',{turnId:turn.id,requestId:'allow',optionId:'yes',clientRequestId:randomUUID()});
  await persisted.promise;
  assert.equal(chats.snapshot(created.threadId).turns[0].status,'completed');
  await maintenance.beginMaintenance();
  await assert.rejects(chats.message(created.threadId,{text:'too late',clientRequestId:randomUUID(),model:'fixture-model'}),{code:'RUNTIME_UPDATING'});
});

test('an independent terminal does not need to stop when no Web-managed work exists',async ()=>{
  const maintenance=new Maintenance();
  maintenance.register(()=>[{source:'codex',operationId:'external-terminal',kind:'running',ownership:'external'}]);
  const inspection=await maintenance.inspectMaintenance();
  assert.equal(inspection.activities[0].ownership,'external');
  assert.equal(inspection.canRestart,true);
  await maintenance.beginMaintenance();
});

test('abandoning an update reopens admission and an accepted shutdown keeps the gate closed',async ()=>{
  const maintenance=new Maintenance();
  await maintenance.beginMaintenance(undefined,'update');
  assert.equal((await maintenance.inspectMaintenance()).canRestart,false);
  maintenance.cancelUpdate();
  maintenance.admit({source:'antigravity',operationId:'after-update',kind:'writing'})();
  await maintenance.beginMaintenance(undefined,'update');
  await maintenance.beginMaintenance();
  maintenance.cancelUpdate();
  assert.equal(maintenance.accepting,false);
});
