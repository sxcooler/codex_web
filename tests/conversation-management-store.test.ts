import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {ConversationManagement} from '../src/orchestration/conversation-management.ts';

test('local management commands have stable receipts and compare revisions',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const store=new ConversationManagement(db);
  const favorite={clientRequestId:'favorite-1',expectedVersion:0,field:'favorite' as const,value:true};
  const result=store.start('platform-a',favorite);
  assert.equal(result.status,'applied');
  assert.deepEqual(result.state,{favorite:true,hidden:false,archived:false,version:1});
  assert.deepEqual(store.start('platform-a',favorite),result);
  assert.throws(()=>store.start('platform-a',{...favorite,value:false}),{code:'CONVERSATION_COMMAND_CONFLICT'});
  assert.throws(()=>store.start('platform-a',{...favorite,clientRequestId:'second-tab',field:'hidden'}),{code:'CONVERSATION_VERSION_CONFLICT'});
  const hidden=store.start('platform-a',{...favorite,clientRequestId:'hide-cur-1',expectedVersion:1,field:'hidden'});
  assert.equal(hidden.state.version,2);
  assert.deepEqual(store.start('platform-a',favorite),result);
  assert.equal(store.read('platform-b').favorite,false);
});

test('an uncertain native archive remains pending after reopen and never dispatches twice',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'conversation-management-')),file=join(dir,'state.sqlite');
  let db=new DatabaseSync(file);
  t.after(async()=>{db.close();await rm(dir,{recursive:true,force:true});});
  let store=new ConversationManagement(db);
  const intent={clientRequestId:'archive-1',expectedVersion:0,field:'archived' as const,value:true};
  assert.equal(store.start('platform',intent,{},true).status,'dispatch');
  db.close();
  db=new DatabaseSync(file);store=new ConversationManagement(db);
  assert.equal(store.read('platform').archived,false);
  assert.equal(store.read('platform').pending?.clientRequestId,intent.clientRequestId);
  assert.equal(store.start('platform',intent,{},true).status,'pending');
  assert.throws(()=>store.start('platform',{...intent,clientRequestId:'other-intent'}, {},true),{code:'CONVERSATION_MANAGEMENT_PENDING'});
  const confirmed=store.complete('platform',intent.clientRequestId);
  assert.deepEqual(confirmed.state,{favorite:false,hidden:false,archived:true,version:1});
  assert.deepEqual(store.start('platform',intent,{},true),confirmed);
  const restore={...intent,clientRequestId:'restore-1',expectedVersion:1,value:false};
  assert.equal(store.start('platform',restore,{},true).status,'dispatch');
  store.reject('platform',restore.clientRequestId,'NATIVE_BUSY',409);
  assert.equal(store.read('platform').archived,true);
  assert.throws(()=>store.start('platform',restore,{},true),{code:'NATIVE_BUSY',statusCode:409});
  assert.equal(store.start('platform',{...restore,clientRequestId:'explicit-retry'}, {},true).status,'dispatch');
});

test('verified legacy flags and native archive observations share the management revision',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const store=new ConversationManagement(db),id='native-platform';
  assert.deepEqual(store.updateLegacyFlags(id,{favorite:true,hidden:true}),{favorite:true,hidden:true,archived:false,version:1});
  assert.equal(store.observeArchive(id,true)?.version,2);
  const restore={clientRequestId:'restore-observed',expectedVersion:2,field:'archived' as const,value:false};
  assert.equal(store.start(id,restore,{},true).status,'dispatch');
  assert.equal(store.observeArchive(id,true),undefined);
  assert.throws(()=>store.updateLegacyFlags(id,{hidden:false}),{code:'CONVERSATION_MANAGEMENT_PENDING'});
  assert.equal(store.observeArchive(id,false)?.archived,false);
  assert.equal(store.start(id,restore,{},true).state.version,3);
});

test('a fresh editor archive checks writer state while confirmed receipts remain replayable',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const store=new ConversationManagement(db);
  const command={clientRequestId:'editor-archive',expectedVersion:0,field:'archived' as const,value:true};
  const blocked=()=>{throw Object.assign(new Error('writer active'),{code:'CONVERSATION_BUSY'});};
  assert.throws(()=>store.start('editor',command,{},false,blocked),{code:'CONVERSATION_BUSY'});
  const archived=store.start('editor',command);
  assert.equal(archived.status,'applied');
  assert.deepEqual(store.start('editor',command,{},false,blocked),archived);
});
