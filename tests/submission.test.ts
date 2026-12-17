import test from 'node:test';
import assert from 'node:assert/strict';
import { submissionId, reconcileMessages, appendOutgoing, mergeOutgoing, submissionUnknown, type Outgoing, type Submission } from '../src/web/submission.ts';
test('native admission blocks permit editing while lost and malformed receipts remain unconfirmed',()=>{
  for(const code of ['RUNTIME_EXIT_UNCONFIRMED','RUNTIME_CLEANUP_PENDING','RUNTIME_UPDATING'])assert.equal(submissionUnknown({status:503,data:{code}}),false);
  assert.equal(submissionUnknown({status:409,data:{code:'RUNTIME_RESULT_UNKNOWN'}}),true);
  assert.equal(submissionUnknown({status:400,i18n:{key:'api.submit.invalidJson'}}),true);
  assert.equal(submissionUnknown({status:502}),true);assert.equal(submissionUnknown({}),true);
  assert.equal(submissionUnknown({status:503,data:{code:'RUNTIME_PROJECT_SYNC_FAILED',dispatch:'not-started'}}),false);
  assert.equal(submissionUnknown({status:503,data:{code:'RUNTIME_PROJECT_SYNC_FAILED'}}),true);
});
test('an ambiguous submission keeps its identity; an edited or confirmed new intent gets a new id',()=>{
  const ref:Submission={current:null};
  const first=submissionId(ref,{text:'task'});
  assert.equal(submissionId(ref,{text:'task'}),first);
  assert.notEqual(submissionId(ref,{text:'edited task'}),first);
  ref.current=null;
  assert.notEqual(submissionId(ref,{text:'task'}),first);
});
test('optimistic messages reconcile by native client id, never by repeated text',()=>{
  const messages:Outgoing[]=['first','second'].map(id=>({id,text:'same text',settings:{},attachments:[],status:'sending'}));
  assert.equal(reconcileMessages(messages,[{type:'agentMessage',clientId:'first'}]),messages);
  assert.equal(reconcileMessages(messages,[{type:'userMessage',clientId:null}]),messages);
  assert.deepEqual(reconcileMessages(messages,[{type:'userMessage',clientId:'first'}]),[messages[1]]);
});

const outgoing=(id:string):Outgoing=>({id,text:'same text',settings:{},attachments:[],status:'failed'});
const native=(id:string,clientId?:string)=>({id,type:clientId?'userMessage':'agentMessage',clientId});
const order=(turns:any[],messages:Outgoing[])=>mergeOutgoing(turns,messages).flatMap(entry=>entry.message?[entry.message.id]:(entry.turn.items??[]).map((item:any)=>item.message?.id??item.id));
test('failed submissions stay after the observed item and before confirmed successors',()=>{
  const before={id:'old',items:[native('old-user'),native('old-reply')]};
  let messages=appendOutgoing([],outgoing('A'),[before]);
  messages=appendOutgoing(messages,outgoing('B'),[before]);
  assert.deepEqual(order([before,{id:'next',items:[native('B-native','B'),native('reply')]}],messages),['old-user','old-reply','A','B-native','reply']);
  assert.deepEqual(messages[0].position,{turnId:'old',itemId:'old-reply',followingIds:['B']});
  assert.deepEqual(order([before],messages),['old-user','old-reply','A','B']);
});
test('first submissions, multiple failures, legacy records and repeated text keep local order',()=>{
  let messages=appendOutgoing([],outgoing('A'),[]);
  messages=appendOutgoing(messages,outgoing('A2'),[]);
  messages=appendOutgoing(messages,outgoing('B'),[]);
  assert.deepEqual(order([{id:'next',items:[native('B-native','B'),native('reply')]}],messages),['A','A2','B-native','reply']);
  assert.deepEqual(order([],messages),['A','A2','B']);
  assert.deepEqual(order([{id:'legacy',items:[native('old')]}],[outgoing('unanchored')]),['old','unanchored']);
  const legacy={id:'legacy',items:[native('old')]};
  assert.deepEqual(order([legacy],appendOutgoing([outgoing('unanchored')],outgoing('new'),[legacy])),['old','unanchored','new']);
});
test('steering submissions stay inside the original turn; missing pages use known successors',()=>{
  const before={id:'running',items:[native('prompt'),native('progress')]};
  let messages=appendOutgoing([],outgoing('A'),[before]);
  messages=appendOutgoing(messages,outgoing('B'),[before]);
  const next={id:'running',items:[...before.items,native('later-progress'),native('B-native','B'),native('reply')]};
  assert.deepEqual(order([next],messages),['prompt','progress','A','later-progress','B-native','reply']);
  const missing={id:'running',items:[native('B-native','B'),native('reply')]};
  assert.deepEqual(order([missing],messages),['A','B-native','reply']);
  assert.deepEqual(order([{id:'older',items:[native('earlier')]},next],messages),['earlier','prompt','progress','A','later-progress','B-native','reply']);
});
