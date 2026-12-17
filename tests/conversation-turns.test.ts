import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {ConversationTurns,type ConversationDriver} from '../src/orchestration/conversation-turns.ts';

const id='a8db1d25-dd38-4826-9722-05b6445b8529';
const resolve=async()=>({cwd:process.cwd(),agentId:'codex' as const,scope:'synthetic-host',nativeSessionId:'root-native'});
const command=(version:number,key:string,agentId:'codex'|'antigravity'='codex')=>({
  expectedVersion:version,clientRequestId:key,agentId,text:'keep the unique branch '+key,
  permissionMode:agentId==='antigravity'?'prompt':'ask',
});
async function waitFor(read:()=>ReturnType<ConversationTurns['read']>,condition:(value:Awaited<ReturnType<typeof read>>)=>boolean){
  for(let i=0;i<80;i++){
    const snapshot=await read();
    if(condition(snapshot))return snapshot;
    await delay(10);
  }
  assert.fail('Conversation did not reach the expected state.');
}

test('one durable idempotent send wins across tabs and unresolved delivery survives a coordinator restart',async()=>{
  const db=new DatabaseSync(':memory:');
  const dispatched:string[]=[];
  const promised=Promise.withResolvers<void>();
  let observed=false;
  const codex:ConversationDriver={
    async validate(){},
    async inspect(){return {scope:'synthetic-host',turns:observed?[{
      nativeTurnId:'native-new',clientRequestId:dispatched[0],text:'same input',reply:'authoritative receipt',status:'completed',
    }]:[]};},
    async open({binding}){return {nativeSessionId:binding.nativeSessionId!,scope:'synthetic-host'};},
    async release(){return true;},
    async run({clientRequestId,events}){
      dispatched.push(clientRequestId);
      events.dispatch();
      await promised.promise;
      return {status:'unknown'};
    },
  };
  const providers={codex,antigravity:codex};
  let turns=new ConversationTurns(db,resolve,providers);
  const initial=await turns.read(id);
  const first=command(initial.version,'request1');
  const results=await Promise.allSettled([turns.send(id,first),turns.send(id,command(initial.version,'request2'))]);
  assert.equal(results[0].status,'fulfilled');
  assert.equal(results[1].status,'rejected');
  assert.equal((await turns.send(id,first)).turns.length,1);
  promised.resolve();
  await waitFor(()=>turns.read(id),s=>s.turns.at(-1)?.status==='unknown');
  await turns.close();
  turns=new ConversationTurns(db,resolve,providers);
  assert.equal((await turns.read(id)).canSend,false);
  await assert.rejects(turns.send(id,command((await turns.read(id)).version,'request3')), {code:'CONVERSATION_TURN_BLOCKED'});
  assert.deepEqual(dispatched,[(await turns.read(id)).turns[0].id]);
  const unknown=await turns.readVersioned(id,()=>false);
  assert.ok(unknown.etag);
  assert.equal((await turns.readVersioned(id,tag=>tag===unknown.etag)).timeline,undefined);
  observed=true;
  const updated=await turns.readVersioned(id,tag=>tag===unknown.etag);
  assert.notEqual(updated.etag,unknown.etag,'read conditions must follow reconciliation');
  const reconciled=updated.timeline!;
  assert.equal(reconciled.turns[0].status,'completed');
  assert.equal(reconciled.turns[0].nativeTurnId,'native-new');
  assert.equal(reconciled.turns[0].reply,'authoritative receipt');
  assert.equal(reconciled.turns[0].text,first.text);
  assert.deepEqual(dispatched,[reconciled.turns[0].id]);
  await turns.close();
  db.close();
});

test('the conditional fast path never materializes history and seeks the latest command through its index',async()=>{
  const db=new DatabaseSync(':memory:');
  const turns=new ConversationTurns(db,resolve,{});
  try{
    const initial=await turns.read(id),binding=initial.bindings[0];
    const insert=db.prepare('INSERT INTO conversation_turn_records VALUES(?,?,?,?,?)');
    for(let n=0;n<200;n++){
      const row={id:'round-'+n,bindingId:binding.id,agentId:'codex',source:'web',status:'completed',
        deliveryState:'received',requested:{},text:'Historical input',reply:'Historical output'};
      insert.run(id,row.id,'client-'+n,'signature',JSON.stringify(row));
    }
    const plan=db.prepare(`EXPLAIN QUERY PLAN SELECT data FROM conversation_turn_records
      WHERE conversationId=? AND clientKey IS NOT NULL ORDER BY rowid DESC LIMIT 1`).all(id);
    assert.match(JSON.stringify(plan),/USING INDEX conversation_turn_latest_web/);
    assert.doesNotMatch(JSON.stringify(plan),/TEMP B-TREE|SCAN conversation_turn_records/);
    const received=await turns.readVersioned(id,()=>false);
    assert.equal(received.timeline?.turns.length,200);
    const prepare=db.prepare.bind(db);
    db.prepare=(sql:string)=>{
      assert.doesNotMatch(sql,/SELECT data FROM conversation_turn_records WHERE conversationId=\? ORDER BY rowid/);
      return prepare(sql);
    };
    assert.deepEqual(await turns.readVersioned(id,tag=>tag===received.etag),{etag:received.etag});
  }finally{await turns.close();db.close();}
});

test('a switch waits for positive release proof before it opens the receiving binding',async()=>{
  const db=new DatabaseSync(':memory:'),opened:string[]=[];
  const make=(agentId:'codex'|'antigravity'):ConversationDriver=>({
    async validate(){},
    async inspect(){return {scope:'synthetic-host',turns:[]};},
    async open(){opened.push(agentId);return {scope:'synthetic-host',nativeSessionId:'binding-for-'+agentId};},
    async release(){return false;},
    async run(){assert.fail('No native prompt is authorized while the writer is held');},
  });
  const turns=new ConversationTurns(db,resolve,{codex:make('codex'),antigravity:make('antigravity')});
  const initial=await turns.read(id);
  const request=command(initial.version,'request3','antigravity');
  await turns.send(id,request);
  const blocked=await waitFor(()=>turns.read(id),s=>s.turns.at(-1)?.status==='failed');
  assert.equal(blocked.turns.at(-1)?.deliveryState,'not-sent');
  assert.equal(blocked.turns.at(-1)?.errorCode,'CONVERSATION_WRITER_HELD');
  assert.deepEqual(opened,[]);
  await turns.close();
  db.close();
});

test('a native thread has one durable owner within the same host scope',async()=>{
  const db=new DatabaseSync(':memory:');
  const other='a8db1d25-dd38-4826-9722-05b6445b8530';
  const independent='a8db1d25-dd38-4826-9722-05b6445b8531';
  const target=async(key:string)=>({...await resolve(),scope:key===independent?'other-host':'synthetic-host'});
  const codex:ConversationDriver={
    async validate(){},
    async inspect({binding}){return {scope:binding.scope,turns:[]};},
    async open({binding}){return {scope:binding.scope,nativeSessionId:binding.nativeSessionId};},
    async release(){return true;},
    async run({events}){events.dispatch();return {status:'completed',received:true};},
  };
  let turns=new ConversationTurns(db,target,{codex});
  assert.equal(turns.mayOwnNative('root-native'),false);
  const original=await turns.read(id);
  const competing=await turns.read(other);
  const independentTimeline=await turns.read(independent);
  assert.equal(turns.mayOwnNative('root-native'),false);
  await turns.send(id,command(original.version,'reply-root'));
  await assert.rejects(turns.send(other,command(competing.version,'competing')), {code:'CONVERSATION_BINDING_CONFLICT'});
  await turns.send(independent,command(independentTimeline.version,'other-home'));
  assert.equal(turns.mayOwnNative('root-native'),true);
  await turns.close();
  turns=new ConversationTurns(db,target,{codex});
  assert.equal(turns.nativeOwner('synthetic-host','root-native'),id);
  assert.equal(turns.nativeOwner('other-host','root-native'),independent);
  assert.equal(turns.nativeOwner('unrecognized-host','root-native'),undefined);
  await turns.close();
  db.close();
});

test('equal ACP handles have independent durable owners in different verified host scopes',async()=>{
  const db=new DatabaseSync(':memory:');
  const other='a8db1d25-dd38-4826-9722-05b6445b8599';
  const target=async(key:string)=>({cwd:process.cwd(),agentId:'antigravity',scope:key===id?'host-a':'host-b'});
  const driver:ConversationDriver={
    uniqueNativeHandle:true,
    async inspect({target}){return {scope:target.scope,turns:[]};},
    async open({target,claimNativeHandle}){
      claimNativeHandle?.('same-acp-id',target.scope!);
      return {scope:target.scope,nativeSessionId:'same-acp-id'};
    },
    async release(){return true;},
    async run({events}){events.dispatch();return {status:'completed',received:true};},
  };
  let turns=new ConversationTurns(db,target,{antigravity:driver});
  try{
    for(const key of [id,other]){
      const page=await turns.read(key);
      await turns.send(key,{agentId:'antigravity',expectedVersion:page.version,clientRequestId:key,text:'hello'});
      const terminal=await waitFor(()=>turns.read(key),state=>state.turns[0]?.status==='completed');
      assert.equal(terminal.bindings[0].nativeSessionId,'same-acp-id');
    }
    await turns.close();turns=new ConversationTurns(db,target,{antigravity:driver});
    turns.verifyAcpOwner(id,'antigravity','host-a','same-acp-id');
    turns.verifyAcpOwner(other,'antigravity','host-b','same-acp-id');
    assert.throws(()=>turns.verifyAcpOwner(id,'antigravity','host-b','same-acp-id'),{code:'CONVERSATION_BINDING_CONFLICT'});
  }finally{await turns.close();db.close();}
});

test('viewing an early alias never claims an auxiliary writer, while an explicit send competes atomically',async t=>{
  for(const competing of ['read','send','legacy-send']){
    await t.test(competing,async()=>{
      const db=new DatabaseSync(':memory:');
      const root='a8db1d25-dd38-4826-9722-05b6445b8532';
      const admitted=Promise.withResolvers<void>(),open=Promise.withResolvers<void>();
      const nativeStarts:string[]=[];
      const target=async(key:string)=>key===root?{cwd:process.cwd(),agentId:'antigravity',scope:'synthetic-editor'}
        :{cwd:process.cwd(),agentId:'codex',scope:'synthetic-host',nativeSessionId:'new-codex-binding'};
      const codex:ConversationDriver={
        async validate(){},
        async inspect(){return {scope:'synthetic-host',turns:[]};},
        async open({binding}){
          if(!binding.nativeSessionId){admitted.resolve();await open.promise;}
          return {scope:'synthetic-host',nativeSessionId:'new-codex-binding'};
        },
        async release(){return true;},
        async run({events,prompt}){events.dispatch();nativeStarts.push(prompt);return {status:'completed',received:true};},
      };
      const antigravity:ConversationDriver={...codex,async inspect(){return {scope:'synthetic-editor',turns:[]};}};
      const turns=new ConversationTurns(db,target,{codex,antigravity});
      try{
        const first=command((await turns.read(root)).version,'managed-root');
        await turns.send(root,first);
        await admitted.promise;
        const other=await turns.read(id);
        assert.equal(turns.nativeOwner('synthetic-host','new-codex-binding'),undefined);
        if(competing==='send')await turns.send(id,command(other.version,'competing-tab'));
        if(competing==='legacy-send'){
          await turns.legacyWrite(id,async()=>{nativeStarts.push('raw legacy send');},{
            scope:'synthetic-host',nativeSessionId:'new-codex-binding',
          });
        }
        open.resolve();
        const competingSend=competing!=='read';
        const terminal=await waitFor(()=>turns.read(root),s=>['completed','failed'].includes(s.turns[0]?.status));
        assert.equal(terminal.turns[0].status,competingSend?'failed':'completed');
        assert.equal(turns.nativeOwner('synthetic-host','new-codex-binding'),competingSend?id:root);
        assert.deepEqual(nativeStarts,[competing==='send'?'keep the unique branch competing-tab'
          :competing==='legacy-send'?'raw legacy send':first.text]);
      }finally{
        open.resolve();
        await turns.close();
        db.close();
      }
    });
  }
});
