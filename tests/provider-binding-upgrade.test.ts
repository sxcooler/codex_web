import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {appendFile,mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {configuredForegroundAgents} from '../src/adapters/foreground-acp.ts';
import {ConversationIdentities} from '../src/orchestration/conversation-identities.ts';
import {ConversationTurns,conversationTurnError} from '../src/orchestration/conversation-turns.ts';
import type {ConversationBinding,ConversationDriver} from '../src/shared/conversation-turn-driver.ts';
import type {ConversationTurn} from '../src/shared/conversation-turns.ts';

test('third-party scopes ignore unrelated Codex profiles and preserve explicitly declared legacy identities',async t=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'provider-binding-')));
  const entry=join(root,'peer.mjs'),home=join(root,'home'),other=join(root,'other');
  const config=join(root,'foreground-agents.json');
  const previous=process.env.CODEX_HOME,previousSqlite=process.env.CODEX_SQLITE_HOME;
  t.after(async()=>{
    if(previous===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=previous;
    if(previousSqlite===undefined)delete process.env.CODEX_SQLITE_HOME;else process.env.CODEX_SQLITE_HOME=previousSqlite;
    await rm(root,{recursive:true,force:true});
  });
  await Promise.all([mkdir(home),mkdir(other),writeFile(entry,'// synthetic ACP entry')]);
  const row={id:'provider-test',label:'Provider test',command:process.execPath,args:[entry]};
  const load=async(configured:object)=>{
    await writeFile(config,JSON.stringify({agents:[configured]}));
    return configuredForegroundAgents(root,new Set(),()=>{})[0]!;
  };
  const file=async(path:string)=>({canonical:await realpath(path),digest:createHash('sha256').update(await readFile(path)).digest('hex')});
  const parts=[row.id,await file(row.command),row.args,[await file(entry)]];
  const oldScope=(profile?:object)=>createHash('sha256').update(JSON.stringify(profile?[...parts,profile]:parts)).digest('hex');
  process.env.CODEX_HOME=home;delete process.env.CODEX_SQLITE_HOME;
  const independent=await load(row),scope=independent.commandIdentity!();
  assert.equal(scope,oldScope());
  assert.notEqual(scope,oldScope({CODEX_HOME:home}));
  process.env.CODEX_HOME=other;
  assert.equal(independent.commandIdentity!(),scope);
  assert.equal((await load(row)).commandIdentity!(),scope);
  process.env.CODEX_HOME=home;
  const compatible=await load({...row,identityConfig:'codex-profile'});
  assert.equal(compatible.commandIdentity!(),oldScope({CODEX_HOME:home}));
  process.env.CODEX_HOME=other;
  assert.equal(compatible.commandIdentity!(),undefined);
  await appendFile(entry,'\n// changed launch file');
  assert.equal(independent.commandIdentity!(),undefined);
});

test('a failed ownership repair preserves old aliases and receipts and reopening is idempotent',async()=>{
  const db=new DatabaseSync(':memory:');
  const aliases=new ConversationIdentities(db);
  const identities=aliases.bindBatch([
    {source:'native',scope:'codex-home-a',sourceId:'same-native',agentId:'codex'},
    {source:'native',scope:'codex-home-b',sourceId:'same-native',agentId:'codex'},
    {source:'editor',scope:'web-editor-scope',sourceId:'pure-editor',agentId:'antigravity'},
    {source:'editor',scope:'web-editor-scope',sourceId:'mixed-editor',agentId:'antigravity'},
  ]);
  const projectId='synthetic-project',cwd=process.cwd();
  let writes=0;
  const driver:ConversationDriver={
    inspect:async({binding})=>({scope:binding.scope,account:binding.account,turns:[]}),
    open:async()=>{writes++;return {};},run:async()=>{writes++;return {status:'failed'};},release:async()=>false,
  };
  const provider={codex:driver,antigravity:{...driver,uniqueNativeHandle:true as const}};
  const open=()=>new ConversationTurns(db,async(id,_stored,partialRead)=>{
    const identity=aliases.findById(id)!;
    if(identity.sourceId==='mixed-editor'&&!partialRead)
      throw conversationTurnError(409,'CONVERSATION_BINDING_CHANGED','Native account proof is unavailable.');
    return {agentId:identity.agentId,scope:identity.scope,cwd,projectId,nativeSessionId:identity.sourceId,
      restrictedNative:identity.sourceId==='mixed-editor'?true:undefined};
  },provider);
  let coordinator:ConversationTurns|undefined;
  try{
    await open().close();
    const claim=db.prepare('INSERT INTO conversation_turn_state VALUES(?,?,?)');
    const insertTurn=db.prepare('INSERT INTO conversation_turn_records VALUES(?,?,?,?,?)');
    const [nativeA,nativeB,pureEditor,mixedEditor]=identities;
    const bindings:ConversationBinding[]=identities.map((identity,index)=>({
      id:'binding-'+index,agentId:identity.agentId,scope:identity.scope,nativeSessionId:identity.sourceId,
      account:identity.source==='native'?'account-'+index:undefined,delivered:['old-delivery'],
    }));
    const secondary={id:'hidden-binding',agentId:'codex',scope:'codex-home-a',account:'account-0',nativeSessionId:'mixed-native',delivered:['old-delivery']};
    const attachment={uploadId:'old-upload',name:'note.txt',kind:'file' as const};
    const turn=(binding:ConversationBinding,id:string,status:ConversationTurn['status'],deliveryState:ConversationTurn['deliveryState']):ConversationTurn=>
      ({id,bindingId:binding.id,agentId:binding.agentId,nativeSessionId:binding.nativeSessionId,clientRequestId:'key-'+id,
        text:id,reply:'reply-'+id,source:'web',requested:{},status,deliveryState,attachments:[attachment]});
    for(let index=0;index<identities.length;index++){
      const {conversationId}=identities[index],binding=bindings[index],mixed=index===3;
      claim.run(conversationId,4,JSON.stringify({cwd,projectId,bindings:mixed?[binding,secondary]:[binding],writerId:mixed?secondary.id:binding.id}));
      const record=turn(binding,'visible-'+index,index===0?'dispatching':'completed',index===0?'possibly-sent':'received');
      insertTurn.run(conversationId,record.id,record.clientRequestId!,null,JSON.stringify(record));
    }
    const hidden=turn(secondary,'protected-native-turn','running','received');
    hidden.pending=[{id:'old-request',kind:'input',method:'synthetic',data:{secret:'protected pending input'}}];
    insertTurn.run(mixedEditor.conversationId,hidden.id,hidden.clientRequestId!,null,JSON.stringify(hidden));
    db.prepare('INSERT INTO conversation_turn_actions VALUES(?,?,?,?,?,?)')
      .run(mixedEditor.conversationId,'old-action','signature','{"clientRequestId":"old-action","status":"dispatching"}',null,null);
    db.exec("CREATE TRIGGER fail_owner_check BEFORE INSERT ON conversation_turn_native_owners BEGIN SELECT RAISE(ABORT,'synthetic upgrade failure'); END");
    assert.throws(open,/synthetic upgrade failure/);
    assert.equal(db.prepare("SELECT json_extract(receipt,'$.status') AS status FROM conversation_turn_actions").get()?.status,'dispatching');
    assert.equal(db.prepare("SELECT json_extract(data,'$.status') AS status FROM conversation_turn_records WHERE id='visible-0'").get()?.status,'dispatching');
    db.exec('DROP TRIGGER fail_owner_check');
    for(let attempt=0;attempt<2;attempt++){
      coordinator=open();
      assert.deepEqual(aliases.findByAlias('native','codex-home-a','same-native'),nativeA);
      assert.deepEqual(aliases.findByAlias('native','codex-home-b','same-native'),nativeB);
      assert.equal(coordinator.nativeOwner('codex-home-a','same-native'),nativeA.conversationId);
      assert.equal(coordinator.nativeOwner('codex-home-b','same-native'),nativeB.conversationId);
      const pure=await coordinator.read(pureEditor.conversationId);
      assert.deepEqual(pure.turns[0].attachments,[attachment]);
      const mixed=await coordinator.read(mixedEditor.conversationId);
      assert.deepEqual(mixed.restrictedSources,['codex']);
      assert.deepEqual(mixed.turns.map(turn=>turn.id),['visible-3']);
      assert.equal(mixed.canSend,false);
      await assert.rejects(coordinator.actionReceipt(mixedEditor.conversationId,'old-action'),{code:'CONVERSATION_BINDING_CHANGED'});
      assert.equal(db.prepare("SELECT json_extract(receipt,'$.status') AS status FROM conversation_turn_actions").get()?.status,'unknown');
      assert.equal(db.prepare("SELECT json_extract(data,'$.deliveryState') AS delivery FROM conversation_turn_records WHERE id='visible-0'").get()?.delivery,'possibly-sent');
      await coordinator.close();coordinator=undefined;
    }
    assert.equal(writes,0);
  }finally{await coordinator?.close();db.close();}
});
