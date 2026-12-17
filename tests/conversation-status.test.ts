import assert from 'node:assert/strict';
import test from 'node:test';
import type {ConversationTimeline,ConversationTurn} from '../src/harness.ts';
import {conversationStatus,executionLabel,executionState} from '../src/web/conversationStatus.ts';

const turn=(change:Partial<ConversationTurn>={}):ConversationTurn=>({
  id:'platform-turn',bindingId:'binding',agentId:'antigravity',text:'user request',reply:'',requested:{model:'requested-model'},
  status:'running',deliveryState:'received',source:'web',...change,
});
const timeline=(...turns:ConversationTurn[]):ConversationTimeline=>({
  conversationId:'conversation',version:4,managed:true,canSend:true,activeAgentId:'codex',turns,bindings:[],
});

test('the platform receipt identifies the executor and the pending request',()=>{
  const before=turn({agentId:'codex',status:'completed'});
  const permission=turn({permission:{id:'acp-approval',title:'Confirm operation',options:[]}});
  const input=turn({agentId:'codex',pending:[{id:'codex-question',kind:'input',method:'item/tool/requestUserInput',data:{}}]});
  assert.deepEqual(conversationStatus(timeline(before,permission)),{
    state:'approval',agentId:'antigravity',confirmed:true,turn:permission,requestId:'acp-approval',model:undefined,
  });
  const pendingReceipt=turn({deliveryState:'possibly-sent',permission:permission.permission,configured:{model:'requested'}});
  assert.deepEqual(conversationStatus(timeline(pendingReceipt)),{
    state:'approval',agentId:'antigravity',confirmed:false,turn:pendingReceipt,requestId:'acp-approval',model:undefined,
  });
  assert.deepEqual(conversationStatus(timeline(permission,input)),{
    state:'input',agentId:'codex',confirmed:true,turn:input,requestId:'codex-question',model:undefined,
  });
});

test('the requested settings never become execution evidence',()=>{
  const preparing=turn({status:'preparing',deliveryState:'reserved'});
  const unknown=turn({status:'unknown',deliveryState:'possibly-sent',configured:{model:'unconfirmed-config',effort:'high'}});
  const rejected=turn({status:'failed',deliveryState:'not-sent'});
  const interrupted=turn({status:'cancelled'});
  assert.equal(conversationStatus(timeline(preparing)).state,'connecting');
  const uncertain=conversationStatus(timeline(unknown));
  assert.equal(uncertain.state,'unknown');
  assert.equal(uncertain.confirmed,false);
  assert.equal(uncertain.model,undefined);
  assert.equal(conversationStatus(timeline(rejected)).state,'not-sent');
  assert.equal(conversationStatus(timeline(interrupted)).state,'cancelled');
  assert.equal(conversationStatus(timeline(turn({status:'failed'}))).state,'failed');
});

test('the latest platform result distinguishes routed, reported and configured models',()=>{
  const routed=turn({status:'completed',agentId:'codex',routedModel:'actual-route',configured:{model:'configured-model',effort:'high'}});
  assert.deepEqual(conversationStatus(timeline(routed)).model,{name:'actual-route',evidence:'routed',effort:undefined});
  assert.deepEqual(conversationStatus(timeline(turn({actual:{model:'received-model',effort:'low'}}))).model,
    {name:'received-model',evidence:'reported',effort:'low'});
  assert.deepEqual(conversationStatus(timeline(turn({configured:{model:'configured-model',effort:'medium'}}))).model,
    {name:'configured-model',evidence:'configured',effort:'medium'});
});

test('unavailable status cannot borrow earlier execution or assert a late result',()=>{
  const completed=turn({status:'completed',actual:{model:'old-model'}});
  const stopped=turn({status:'unknown',recovery:{tracking:'stopped',stoppedAt:'time',
    lateEvidence:{status:'completed',nativeTurnId:'old-native-id',recordedAt:'later',reply:'late reply'}}});
  assert.equal(conversationStatus(timeline(completed,stopped)).state,'unknown');
  assert.deepEqual(conversationStatus(timeline(completed),true),{state:'unavailable',turn:completed});
  assert.equal(conversationStatus(undefined).state,'checking');
  assert.equal(conversationStatus(timeline()).state,'empty');
});

const running:ConversationTurn={
  id:'current',bindingId:'agy',agentId:'antigravity',text:'prompt',reply:'',requested:{},
  status:'running',deliveryState:'possibly-sent',source:'web',configured:{model:'gemini'},
};

function receipt(turn:Partial<ConversationTurn>){
  const timeline:ConversationTimeline={conversationId:'fixture',version:1,canSend:false,managed:true,bindings:[],turns:[{...running,...turn}]};
  return conversationStatus(timeline);
}

test('ACP agy progression is displayed without confirming delivery or model',()=>{
  for(const status of ['preparing','dispatching','running'] as const)assert.equal(receipt({status}).state,'connecting');
  for(const progress of [{reply:'Partial reply'},{toolSteps:[{id:'tool',title:'Tool message'}]}]){
    const value=receipt(progress);
    assert.equal(value.state,'running');
    assert.equal(value.confirmed,false);
    assert.equal(value.model,undefined);
  }
  assert.equal(executionState({...running,tools:['Legacy tool event']},'antigravity'),'running');
  assert.deepEqual(receipt({status:'completed',deliveryState:'received'}).model,{name:'gemini',evidence:'configured',effort:undefined});
});

test('ACP agy keeps genuine uncertainty and gives live approval and input requests priority',()=>{
  const permit=receipt({permission:{id:'permission',title:'Permit',options:[]}});
  assert.equal(permit.state,'approval');
  assert.equal(permit.requestId,'permission');
  const question=receipt({pending:[{kind:'input',id:'question',method:'input',data:{}}],reply:'Wait for answer'});
  assert.equal(question.state,'input');
  assert.equal(question.requestId,'question');
  const uncertain=receipt({status:'unknown',reply:'Partial result'});
  assert.equal(executionLabel(uncertain.state,uncertain.agentId),'agents.executionUnknown');
  assert.equal(uncertain.confirmed,false);
  assert.equal(receipt({status:'failed',deliveryState:'not-sent'}).state,'not-sent');
  assert.equal(receipt({agentId:'codex'}).state,'unknown');
});
