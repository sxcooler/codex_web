import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {ConversationTurns,type ConversationDriver} from '../src/orchestration/conversation-turns.ts';

const id='a8db1d25-dd38-4826-9722-05b6445b8529';

test('one action records its own wire evidence and fences the corresponding native request',async()=>{
  const db=new DatabaseSync(':memory:'),done=Promise.withResolvers<void>(),ready=Promise.withResolvers<void>();
  let wire=0,scope='old-scope';
  let outcome:'not-sent'|'rejected'|'unknown'|'written'|'accepted'='not-sent';
  const resolve=async()=>({cwd:process.cwd(),agentId:'codex',scope,nativeSessionId:'native-root'});
  const driver:ConversationDriver={
    input:true,
    async inspect(){return {scope,turns:[]};},
    async open(){return {scope,nativeSessionId:'native-root'};},
    async release(){return true;},
    async run({events}){
      events.dispatch();
      events.receive({nativeTurnId:'native-turn',pending:[{id:'input-priv',kind:'input',method:'item/tool/requestUserInput',data:{secretTool:'do not audit'}}]});
      ready.resolve();await done.promise;return {status:'completed',received:true};
    },
    async answer({beforeWrite}){
      if(outcome==='not-sent')throw new Error('Disconnected before write.');
      beforeWrite();wire++;
      if(outcome==='unknown')throw new Error('Lost the wire outcome.');
      return outcome;
    },
    async cancel({beforeWrite}){beforeWrite();return 'accepted';},
  };
  let turns=new ConversationTurns(db,resolve,{codex:driver});
  try{
    const initial=await turns.read(id);
    await turns.send(id,{agentId:'codex',text:'synthetic prompt',clientRequestId:'send-key',expectedVersion:initial.version});
    await ready.promise;
    const live=await turns.read(id),turnId=live.turns[0].id;
    const action=async(clientRequestId:string,answer={value:'do not audit user answer'})=>turns.action(id,'permissions',{
      turnId,requestId:'input-priv',expectedVersion:(await turns.read(id)).version,clientRequestId,answer,
    });
    const failed=await action('prewrite');
    assert.equal(failed.actions?.at(-1)?.status,'not-sent');
    assert.equal((await action('prewrite')).actions?.at(-1)?.status,'not-sent');
    assert.equal(wire,0);
    outcome='rejected';
    assert.equal((await action('rejected')).actions?.at(-1)?.status,'rejected');
    outcome='unknown';
    const unknown=await action('wire-lost');
    assert.equal(unknown.actions?.at(-1)?.status,'unknown');
    await action('wire-lost');
    await assert.rejects(action('wire-lost',{value:'different'}),{code:'CONVERSATION_REQUEST_CONFLICT'});
    await assert.rejects(action('another-key'),{code:'CONVERSATION_ACTION_ALREADY_SUBMITTED'});
    assert.equal(wire,2);
    const cancel=await turns.action(id,'cancel',{turnId,expectedVersion:(await turns.read(id)).version,clientRequestId:'cancel-key'});
    assert.equal(cancel.actions?.at(-1)?.status,'accepted');
    assert.equal(cancel.turns[0].status,'running');
    assert.ok(!JSON.stringify(db.prepare('SELECT * FROM conversation_turn_actions').all()).includes('do not audit'));
    done.resolve();await turns.close();
    const interrupted=db.prepare(`INSERT INTO conversation_turn_actions(conversationId,clientKey,signature,receipt,bindingProof,subject)
      SELECT conversationId,?,signature,json_set(receipt,'$.clientRequestId',?,'$.status',?),bindingProof,subject
      FROM conversation_turn_actions WHERE conversationId=? AND clientKey='wire-lost'`);
    interrupted.run('crash-before-write','crash-before-write','reserved',id);
    interrupted.run('crash-during-write','crash-during-write','dispatching',id);
    turns=new ConversationTurns(db,resolve,{codex:driver});
    assert.equal((await turns.actionReceipt(id,'crash-before-write')).status,'not-sent');
    assert.equal((await turns.actionReceipt(id,'crash-during-write')).status,'unknown');
    assert.equal((await turns.actionReceipt(id,'wire-lost')).status,'unknown');
    assert.equal((await turns.actionReceipt(id,'cancel-key')).status,'accepted');
    await assert.rejects(turns.actionReceipt(id,'cancel-key',()=>false),{code:'AUTH_REQUIRED'});
    scope='new-scope';
    await assert.rejects(turns.actionReceipt(id,'cancel-key'),{code:'CONVERSATION_BINDING_CHANGED'});
    assert.equal(wire,2);
  }finally{done.resolve();await turns.close();db.close();}
});

test('legacy keys never imply native acceptance after upgrading the action table',async()=>{
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE conversation_turn_actions(conversationId TEXT NOT NULL,clientKey TEXT NOT NULL,signature TEXT NOT NULL,PRIMARY KEY(conversationId,clientKey)) STRICT;');
  const sig=createHash('sha256').update(JSON.stringify(['cancel','old-turn',undefined,undefined,undefined])).digest('hex');
  db.prepare('INSERT INTO conversation_turn_actions VALUES(?,?,?)').run(id,'legacy-key',sig);
  const turns=new ConversationTurns(db,async()=>({cwd:process.cwd(),agentId:'codex',scope:'legacy-scope'}),{});
  try{
    assert.deepEqual(await turns.actionReceipt(id,'legacy-key'),{clientRequestId:'legacy-key',status:'unknown',legacy:true});
    const replay=await turns.action(id,'cancel',{turnId:'old-turn',clientRequestId:'legacy-key',expectedVersion:0});
    assert.equal(replay.actions?.[0].status,'unknown');
    await assert.rejects(turns.action(id,'cancel',{turnId:'different',clientRequestId:'legacy-key',expectedVersion:0}),{code:'CONVERSATION_REQUEST_CONFLICT'});
  }finally{await turns.close();db.close();}
});
