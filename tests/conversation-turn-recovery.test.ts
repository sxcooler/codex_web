import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {ConversationTurns,type ConversationDriver} from '../src/orchestration/conversation-turns.ts';

test('stopping an unknown turn preserves the record and requires independent writer proof before a new binding',async t=>{
  const db=new DatabaseSync(':memory:');
  const sends:{session:string;prompt:string;key:string}[]=[];
  let scans=0,checks=0,proved=false,reported=false;
  const opening=Promise.withResolvers<void>(),finish=Promise.withResolvers<void>();
  const codex:ConversationDriver={
    async inspect({binding}){
      scans++;
      return {scope:'scope',account:'fixture',turns:reported&&binding.nativeSessionId==='old-native'?[
        {nativeTurnId:'original-native-turn',clientRequestId:sends[0].key,status:'completed',text:'ORIGINAL_PRIVATE_PAYLOAD',reply:'Late verified result'},
      ]:[]};
    },
    async open({binding}){
      if(!binding.nativeSessionId){assert.equal(binding.scope,'scope');assert.equal(binding.account,'fixture');}
      return {scope:'scope',account:'fixture',nativeSessionId:binding.nativeSessionId??'new-native'};
    },
    async release(){assert.fail('The abandoned binding must not be released automatically');},
    async proveRecoveryRelease(){checks++;return proved?'codex-writer':undefined;},
    async cancel(){assert.fail('Recovery must not cancel a possibly completed prompt');},
    async run({binding,clientRequestId,prompt,events}){
      events.dispatch();
      const session=binding.nativeSessionId!;
      sends.push({session,prompt,key:clientRequestId});
      if(session==='old-native')return {status:'unknown'};
      if(session==='other-native'){events.receive();return {status:'completed'};}
      events.receive({nativeTurnId:'new-native-turn'});
      opening.resolve();
      await finish.promise;
      return {status:'completed',reply:'New explicit result'};
    },
  };
  const coordinator=()=>new ConversationTurns(db,async id=>({agentId:'codex',cwd:process.cwd(),
    nativeSessionId:id==='other-conversation'?'other-native':'old-native',scope:'scope'}),{codex});
  let service=coordinator();
  t.after(async()=>{finish.resolve();await service.close();db.close();});
  const id='conversation';
  const initial=await service.read(id),old={text:'ORIGINAL_PRIVATE_PAYLOAD',agentId:'codex',expectedVersion:initial.version,clientRequestId:'original-key'};
  await service.send(id,old);
  const status=async(value:string,n=1)=>{
    for(let i=0;i<100;i++){
      const observed=await service.read(id);
      if(observed.turns.length===n&&observed.turns.at(-1)?.status===value)return observed;
      await delay(10);
    }
    assert.fail('Turn did not reach '+value);
  };
  const unknown=await status('unknown'),original=unknown.turns[0];
  assert.equal(original.deliveryState,'possibly-sent');
  const stop={expectedVersion:unknown.version,clientRequestId:'stop-original',turnId:original.id};
  await assert.rejects(service.recover(id,'verify-release',stop),{code:'CONVERSATION_RECOVERY_STOP_REQUIRED'});
  const stopped=await service.recover(id,'stop',stop);
  assert.equal(stopped.turns[0].status,'unknown');
  assert.equal(stopped.turns[0].deliveryState,'possibly-sent');
  assert.equal(stopped.turns[0].recovery?.tracking,'stopped');
  assert.equal(stopped.canSend,false);
  const beforeRepeatedReads=scans;
  await service.read(id);await service.read(id);
  assert.equal(scans,beforeRepeatedReads);
  assert.deepEqual((await service.recover(id,'stop',stop)).recoveryReceipt,stopped.recoveryReceipt);
  await assert.rejects(service.action(id,'cancel',{...stop,clientRequestId:'dont-cancel',expectedVersion:stopped.version}),{code:'CONVERSATION_TURN_BLOCKED'});
  const deniedKey={expectedVersion:stopped.version,clientRequestId:'verify-unproved',turnId:original.id};
  const denied=await service.recover(id,'verify-release',deniedKey);
  assert.equal(denied.recoveryReceipt?.release?.status,'unverified');
  await assert.rejects(service.send(id,{...old,clientRequestId:'new-unproved',expectedVersion:denied.version}),{code:'CONVERSATION_RECOVERY_RELEASE_REQUIRED'});
  assert.equal(sends.length,1);
  assert.equal(checks,1);
  const other='other-conversation';
  await service.send(other,{agentId:'codex',expectedVersion:(await service.read(other)).version,clientRequestId:'independent',text:'An unrelated conversation can proceed.'});
  for(let i=0;i<80&&(await service.read(other)).turns.at(-1)?.status!=='completed';i++)await delay(10);
  assert.equal((await service.read(other)).turns[0].status,'completed');

  proved=true;
  const after=await service.recover(id,'verify-release',{...deniedKey,clientRequestId:'verify-proof',expectedVersion:denied.version});
  assert.equal(after.recoveryReceipt?.release?.method,'codex-writer');
  assert.equal(after.canSend,true);
  assert.equal(after.turns[0].status,'unknown');
  assert.equal(sends.filter(row=>row.session!=='other-native').length,1);
  const replayFailure=await service.recover(id,'verify-release',deniedKey);
  assert.equal(replayFailure.recoveryReceipt?.release?.status,'unverified');
  await service.close();
  service=coordinator();
  const stored=await service.send(id,old);
  assert.equal(stored.turns[0].text,old.text);
  assert.equal(stored.turns[0].id,original.id);
  const newInput={...old,clientRequestId:'explicit-new',text:'A different explicit request',expectedVersion:stored.version};
  await service.send(id,newInput);
  await opening.promise;
  reported=true;
  await service.noteNativeTerminal('old-native');
  const withLate=await service.read(id);
  assert.equal(withLate.turns[0].status,'unknown');
  assert.equal(withLate.turns[0].deliveryState,'possibly-sent');
  assert.equal(withLate.turns[0].recovery?.lateEvidence?.status,'completed');
  assert.equal(withLate.turns[1].status,'running');
  finish.resolve();
  const final=await status('completed',2);
  assert.deepEqual(final.bindings.map(binding=>binding.nativeSessionId),['old-native','new-native']);
  assert.equal(service.nativeOwner('scope','old-native'),id);
  assert.equal(service.nativeOwner('scope','new-native'),id);
  assert.match(sends.at(-1)!.prompt,/"role":"status".*"status":"unknown"/);
  assert.doesNotMatch(sends.at(-1)!.prompt,/ORIGINAL_PRIVATE_PAYLOAD/);
  await service.send(id,newInput);
  assert.equal(sends.length,3);
});
