import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import type {ProjectMemoryEntry,ProjectMemorySnapshot} from '../src/shared/project-memory.ts';
import {HarnessKnowledge,sha256} from '../src/shared/knowledge.ts';
import {buildConversationHandoff,buildProjectMemoryDelivery} from '../src/orchestration/conversation-handoff.ts';
import {ConversationTurns,type ConversationDriver} from '../src/orchestration/conversation-turns.ts';

const projectId='verified-project';
const id='memory-source';
const entry=(text:string,version:number,memoryId=id):ProjectMemoryEntry=>({
  id:memoryId,version,status:'active',text,source:{kind:'correction',digest:sha256(text)},recordedAt:'2026-12-01T00:00:00Z',
});
const snapshot=(revision:number,...entries:ProjectMemoryEntry[]):ProjectMemorySnapshot=>({revision,entries,brief:''});
const ref=({id,version,source}:ProjectMemoryEntry)=>({id,version,sourceDigest:source.digest});

test('memory delivery preserves the request and prior user originals before optional project memory',()=>{
  const request='当前原始问题';
  const decision=entry('项目决定'.repeat(200),2);
  assert.deepEqual(buildProjectMemoryDelivery(request,snapshot(1)),{prompt:request});
  const handoff=buildConversationHandoff([{id:'turn',agentId:'codex',status:'completed',user:'必需原文'.repeat(40),reply:'短回复'}],request,{
    maxBytes:1000,projectMemory:snapshot(2,decision),
  });
  assert.ok(handoff.prompt.includes('必需原文'.repeat(40)));
  assert.ok(handoff.prompt.endsWith(request));
  assert.equal(handoff.bytes,Buffer.byteLength(handoff.prompt));
  assert.ok(handoff.bytes<=1000);
  assert.deepEqual(handoff.projectMemory?.included,[]);
  assert.deepEqual(handoff.projectMemory?.omitted,[{...ref(decision),reason:'budget'}]);
  const received=buildProjectMemoryDelivery(request,snapshot(2,decision));
  assert.ok(received.prompt.includes(decision.text));
  assert.deepEqual(received.projectMemory?.included,[ref(decision)]);
  assert.throws(()=>buildProjectMemoryDelivery('a'.repeat(150),snapshot(3),{
    maxBytes:150,previous:{revision:2,entries:[ref(decision)]},
  }),{code:'HANDOFF_REQUIRED_CONTENT_TOO_LARGE'});
});

test('the accepted memory revision is frozen and only native receipts advance a binding',async t=>{
  const db=new DatabaseSync(':memory:'),opening=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>();
  const first=entry('M5_ORIGINAL 保留独立分支',2),second=entry('M5_CORRECTED 改用临时工作树',3);
  let memory=snapshot(2,first),lookups=0,opened=0;
  const native:{nativeTurnId:string;clientRequestId:string;text:string;reply:string;status:'completed'}[]=[];
  const codex:ConversationDriver={
    async inspect(){return {scope:'verified-scope',turns:native};},
    async open(){
      if(opened++===0){opening.resolve();await resume.promise;}
      return {scope:'verified-scope',nativeSessionId:'canonical'};
    },
    async release(){return true;},
    async run({events,prompt,clientRequestId}){
      events.dispatch();
      native.push({nativeTurnId:'round-'+(native.length+1),clientRequestId,text:prompt,reply:'checked',status:'completed'});
      return {status:'completed',received:true};
    },
  };
  const turns=new ConversationTurns(db,async()=>({agentId:'codex',cwd:process.cwd(),scope:'verified-scope',nativeSessionId:'canonical',projectId}),
    {codex},()=>{},selected=>{assert.equal(selected,projectId);lookups++;return memory;});
  t.after(async()=>{resume.resolve();await turns.close();db.close();});
  const send=async(text:string,key:string)=>turns.send('conversation',{agentId:'codex',text,clientRequestId:key,expectedVersion:(await turns.read('conversation')).version});
  async function received(count:number) {
    for(let i=0;i<80;i++){
      const value=await turns.read('conversation');
      if(value.turns.length===count&&value.turns.at(-1)?.deliveryState==='received')return value;
      await delay(10);
    }
    assert.fail('The canonical turn did not reach a native receipt');
  }
  const original='原始用户请求';
  const accepted=await send(original,'start-memory');
  await opening.promise;
  assert.equal(accepted.turns[0].deliveryState,'reserved');
  assert.deepEqual(accepted.turns[0].projectMemory?.included,[ref(first)]);
  assert.equal(native.length,0);
  memory=snapshot(3,second);
  const duplicate=await send(original,'start-memory');
  assert.deepEqual(duplicate.turns[0].projectMemory,accepted.turns[0].projectMemory);
  assert.equal(lookups,1);
  resume.resolve();
  const originalReceipt=await received(1);
  assert.equal(originalReceipt.turns[0].text,original);
  assert.match(native[0].text,/M5_ORIGINAL/);
  assert.doesNotMatch(native[0].text,/M5_CORRECTED/);

  await send('同端继续', 'corrected-memory');
  const replacement=await received(2);
  assert.equal(replacement.turns.length,2);
  assert.deepEqual(replacement.turns[1].projectMemory,{revision:3,replacesPrevious:true,included:[ref(second)],omitted:[],withdrawn:[ref(first)]});
  assert.match(native[1].text,/Replace all previously supplied project memory/);
  assert.match(native[1].text,/M5_CORRECTED/);
  assert.doesNotMatch(native[1].text,/M5_ORIGINAL/);

  memory=snapshot(4);
  await send('撤销后的同端续聊','revoked-memory');
  const revoked=await received(3);
  assert.deepEqual(revoked.turns[2].projectMemory,{revision:4,replacesPrevious:true,included:[],omitted:[],withdrawn:[ref(second)]});
  assert.match(native[2].text,/Replace all previously supplied project memory/);
  assert.doesNotMatch(native[2].text,/M5_ORIGINAL|M5_CORRECTED/);

  await send('无活跃项目决定','empty-memory');
  const noMemory=await received(4);
  assert.equal(noMemory.turns[3].projectMemory,undefined);
  assert.equal(native[3].text,'无活跃项目决定');
});

test('a prepared projection that never reaches the wire is retried as unread on the next turn',async t=>{
  const db=new DatabaseSync(':memory:');
  const approved=entry('待送达的项目决定',5),sent:string[]=[];
  let failOpen=true;
  const codex:ConversationDriver={
    async inspect(){return {scope:'scope',turns:[]};},
    async open(){
      if(failOpen)throw new Error('Synthetic open failure before dispatch');
      return {scope:'scope',nativeSessionId:'existing-thread'};
    },
    async release(){return true;},
    async run({prompt,events}){
      events.dispatch();
      sent.push(prompt);
      return {status:'completed',received:true};
    },
  };
  const turns=new ConversationTurns(db,async()=>({agentId:'codex',cwd:process.cwd(),scope:'scope',nativeSessionId:'existing-thread',projectId}),
    {codex},()=>{},()=>snapshot(5,approved));
  t.after(async()=>{await turns.close();db.close();});
  const send=async(clientRequestId:string)=>turns.send('conversation',{agentId:'codex',text:'继续',clientRequestId,expectedVersion:(await turns.read('conversation')).version});
  await send('before-failure');
  const failed=(await turns.read('conversation')).turns.at(-1)!;
  assert.equal(failed.deliveryState,'not-sent');
  assert.deepEqual(failed.projectMemory?.included,[ref(approved)]);
  assert.deepEqual(sent,[]);
  failOpen=false;
  await send('after-failure');
  for(let i=0;i<80;i++){
    const received=(await turns.read('conversation')).turns.at(-1)!;
    if(received.deliveryState==='received'){
      assert.deepEqual(received.projectMemory?.included,[ref(approved)]);
      assert.match(sent[0],/待送达的项目决定/);
      return;
    }
    await delay(10);
  }
  assert.fail('The retried decision did not reach a native receipt');
});

test('the candidate count and budget never withdraw a still-approved decision outside the recent sample',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'project-memory-sample-'));
  const knowledge=new HarnessKnowledge(dir);
  t.after(async()=>{knowledge.close();await rm(dir,{recursive:true,force:true});});
  let command=0;
  function save(text:string){
    const proposed=knowledge.writeProjectMemory(projectId,{type:'propose',commandId:'propose-'+(++command),expectedVersion:0,
      source:{conversationId:'fixture',turnId:'turn-'+command,role:'user',quote:text,digest:sha256(text)}});
    return knowledge.writeProjectMemory(projectId,{type:'confirm',commandId:'confirm-'+command,expectedVersion:1,id:proposed.id});
  }
  const old=save('AN_OLDER_ACTIVE_RULE'),stable=save('ANOTHER_ACTIVE_RULE');
  const initial=buildProjectMemoryDelivery('initial',knowledge.projectMemorySnapshot(projectId)).projectMemory!;
  const previous={revision:initial.revision,entries:initial.included};
  for(let i=0;i<12;i++)save('long-'+i+' '+'x'.repeat(1900));
  const sampled=knowledge.projectMemorySnapshot(projectId,previous.entries);
  assert.ok(sampled.entries.length<12);
  assert.equal(sampled.outsideCandidateCount,14-sampled.entries.length);
  assert.deepEqual(sampled.retained?.map(item=>item.id).sort(),[old.id,stable.id].sort());
  const followup=buildProjectMemoryDelivery('followup',sampled,{previous});
  assert.equal(followup.projectMemory?.replacesPrevious,false);
  assert.equal(followup.projectMemory?.outsideCandidateCount,sampled.outsideCandidateCount);
  assert.equal(followup.projectMemory?.omitted.find(item=>item.id===old.id)?.reason,'candidate-limit');
  assert.doesNotMatch(followup.prompt,/AN_OLDER_ACTIVE_RULE|ANOTHER_ACTIVE_RULE|Replace|Withdraw/);

  const changed=knowledge.writeProjectMemory(projectId,{type:'correct',id:old.id,commandId:'correct-old',expectedVersion:old.version,text:'CORRECTED_RULE'});
  const correction=buildProjectMemoryDelivery('use correction',knowledge.projectMemorySnapshot(projectId,previous.entries),{previous});
  assert.deepEqual(correction.projectMemory?.withdrawn,[ref(old)]);
  assert.ok(correction.projectMemory?.included.some(item=>item.id===changed.id&&item.version===changed.version));
  assert.match(correction.prompt,/Withdraw only/);
  assert.ok(correction.prompt.includes(old.id));
  assert.ok(!correction.prompt.includes(stable.id));
  assert.doesNotMatch(correction.prompt,/AN_OLDER_ACTIVE_RULE/);

  knowledge.writeProjectMemory(projectId,{type:'revoke',id:stable.id,commandId:'revoke-stable',expectedVersion:stable.version});
  const previousAfterCorrection={revision:correction.projectMemory!.revision,entries:[ref(changed),ref(stable)]};
  const revoke=buildProjectMemoryDelivery('use revoke',knowledge.projectMemorySnapshot(projectId,previousAfterCorrection.entries),{previous:previousAfterCorrection});
  assert.deepEqual(revoke.projectMemory?.withdrawn,[ref(stable)]);
  assert.ok(revoke.prompt.includes(stable.id));
  assert.ok(!revoke.prompt.includes(changed.id));
  assert.doesNotMatch(revoke.prompt,/ANOTHER_ACTIVE_RULE/);
});
