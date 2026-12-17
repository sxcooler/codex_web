import assert from 'node:assert/strict';
import test from 'node:test';
import {buildConversationHandoff,type HandoffTurn} from '../src/orchestration/conversation-handoff.ts';
import {nativeHandoffTurns} from '../src/adapters/codex/conversation-driver.ts';
import {sha256} from '../src/shared/knowledge.ts';

const a:HandoffTurn={id:'a',agentId:'codex',status:'completed',user:'代号松柏-41。保留独立分支。',reply:'已记录。'};
const b:HandoffTurn={id:'b',agentId:'antigravity',status:'completed',user:'新要求雪鹭-82，先复验再提交。',reply:'已核对 build-v17，产物 SHA 为 synthetic-17。'};
test('a returning agent receives new evidence and exact user constraints with attributable outcomes',()=>{
  const request='按最新要求，下一步是什么？';
  const first=buildConversationHandoff([a],request);
  const result=buildConversationHandoff([a,b],request,{known:new Set(first.included.map(item=>item.digest))});
  assert.ok(result.prompt.includes(a.user));
  assert.ok(result.prompt.includes(b.user));
  assert.ok(result.prompt.includes(b.reply));
  assert.ok(!result.prompt.includes(a.reply));
  assert.ok(result.prompt.endsWith(request));
  assert.deepEqual(result.included.map(x=>[x.turnId,x.role]),[['a','user'],['b','user'],['b','assistant']]);
  assert.deepEqual(result.omitted.map(x=>[x.turnId,x.role,x.reason]),[['a','assistant','already-delivered']]);
  assert.equal(result.bytes,Buffer.byteLength(result.prompt));
  assert.equal(buildConversationHandoff([a,b],request,{known:new Set(first.included.map(x=>x.digest))}).digest,result.digest);
});

test('byte budgets preserve required originals, status and omissions without silent truncation',()=>{
  const long={...a,reply:'中'.repeat(2000),status:'failed' as const};
  const res=buildConversationHandoff([long,b],'继续',{maxBytes:1500});
  assert.ok(res.bytes<=1500);
  assert.ok(res.prompt.includes('"status":"failed"'));
  assert.ok(res.prompt.includes(a.user));
  assert.ok(res.prompt.includes(b.reply));
  assert.deepEqual(res.omitted.map(x=>[x.turnId,x.reason]),[['a','budget']]);
  assert.throws(()=>buildConversationHandoff([a], '原'.repeat(600),{maxBytes:500}),{code:'HANDOFF_REQUIRED_CONTENT_TOO_LARGE'});
  assert.throws(()=>buildConversationHandoff([{...a,user:'原'.repeat(600)}],'继续',{maxBytes:500}),{code:'HANDOFF_REQUIRED_CONTENT_TOO_LARGE'});
  const secret='sk-'+'a'.repeat(48);
  const filtered=buildConversationHandoff([{...a,reply:secret}], '继续');
  assert.ok(!JSON.stringify(filtered).includes(secret));
  assert.equal(filtered.omitted[0].reason,'restricted');
  assert.throws(()=>buildConversationHandoff([{...a,user:secret}],'继续'),{code:'HANDOFF_RESTRICTED_CONTENT'});
  assert.throws(()=>buildConversationHandoff([{...a,status:'running'}],'继续'),{code:'HANDOFF_SOURCE_BUSY'});
});

test('native normalization includes only visible text and retains unknown outcomes and unsupported inputs',()=>{
  const tid='native-a';
  const normalized=nativeHandoffTurns([{id:tid,status:'interrupted',items:[
    {type:'userMessage',content:[{type:'text',text:'原指令'}]},
    {type:'reasoning',summary:['private reason']},{type:'commandExecution',aggregatedOutput:'private log'},
    {type:'agentMessage',text:'private interim',phase:'commentary'},
    {type:'agentMessage',text:'private future channel',phase:'analysis'},
    {type:'agentMessage',text:'已确认的部分',phase:'final_answer'},
  ]}],'binding-a');
  assert.equal(normalized[0].user,'原指令');
  assert.equal(normalized[0].reply,'已确认的部分');
  assert.equal(normalized[0].status,'cancelled');
  assert.ok(!JSON.stringify(normalized).includes('private'));
  const [attached]=nativeHandoffTurns([{id:'im',items:[{type:'userMessage',content:[
    {type:'text',text:'Image description'}, {type:'image',url:'data:private'}, {type:'localImage',path:'private.png'},
  ]}]}],'binding-a');
  assert.equal(attached.user,'Image description');
  assert.equal(attached.unsharedAttachments,true);
  const [unknown]=nativeHandoffTurns([{id:'unknown',items:[{type:'userMessage',content:[{type:'unverified'}]}]}],'binding-a');
  assert.deepEqual(unknown.sourceAttachments,[{kind:'unknown'}]);
  const [missing]=nativeHandoffTurns([{id:'missing',itemsView:'notLoaded',items:[]}],'binding-a');
  assert.equal(missing.historyIncomplete,true);
  assert.ok(buildConversationHandoff([missing],'继续',{automatic:true}).omitted.some(item=>item.reason==='history-incomplete'));
});

test('restoring visible text from the first project-memory turn still verifies every later content block',()=>{
  const base={threadId:'thread',turnId:'first',projectId:'project',clientRequestId:'request',signature:'signature',text:'Visible task',
    promptDigest:sha256('Approved synthetic memory and task'),projectMemory:{revision:1,replacesPrevious:false,included:[],omitted:[]}};
  const read=(tail:Record<string,unknown>)=>nativeHandoffTurns([{id:'first',status:'completed',items:[{type:'userMessage',clientId:'request',
    content:[{type:'text',text:'Approved synthetic memory and task'},tail]}]}],'source',base)[0];
  assert.equal(read({type:'text',text:'Additional instruction'}).user,'Visible task\nAdditional instruction');
  assert.equal(read({type:'localImage',path:'private.png'}).unsharedAttachments,true);
  assert.deepEqual(read({type:'new-native-type'}).sourceAttachments,[{kind:'unknown'}]);
});

test('a textless failure or unconfirmed attempt carries its source and outcome across a handoff',()=>{
  const turns=nativeHandoffTurns([{id:'lost',items:[],status:'unconfirmed'},{id:'stopped',items:[],status:'interrupted'}],'b');
  const result=buildConversationHandoff(turns,'继续');
  assert.deepEqual(result.included.map(item=>[item.turnId,item.role,item.status]),[['b/lost','status','unknown'],['b/stopped','status','cancelled']]);
  assert.ok(result.prompt.includes('"status":"unknown"'));
  assert.ok(result.prompt.includes('"status":"cancelled"'));
});

test('automatic handoff fits recent complete exchanges in an independent history budget',()=>{
  const request='问'.repeat(8192);
  const early={...a,user:'旧'.repeat(8200)};
  const result=buildConversationHandoff([early,b],request,{automatic:true});
  assert.ok(result.bytes>24*1024);
  assert.ok(result.prompt.includes(b.user)&&result.prompt.includes(b.reply));
  assert.ok(result.prompt.endsWith(request));
  assert.ok(result.omitted.some(item=>item.turnId===early.id&&item.reason==='budget'));
  assert.ok(result.historyBytes!<=24*1024);
  assert.equal(result.bytes,Buffer.byteLength(result.prompt));
});

test('the encoded prompt hard limit drops optional pairs and reports required input',()=>{
  const request='a\\b'.repeat(150);
  const promptBudget={limitBytes:850,bytes:(prompt:string)=>200+Buffer.byteLength(JSON.stringify(prompt))};
  const result=buildConversationHandoff([a,b],request,{automatic:true,promptBudget});
  assert.ok(promptBudget.bytes(result.prompt)<=promptBudget.limitBytes);
  assert.ok(result.omitted.some(item=>item.reason==='budget'));
  assert.throws(()=>buildConversationHandoff([a],request.repeat(3),{automatic:true,promptBudget}),{
    code:'HANDOFF_REQUIRED_CONTENT_TOO_LARGE',
  });
});

test('automatic handoff does not resend proved material and can fill sparse older holes',()=>{
  const first=buildConversationHandoff([a,b],'继续',{automatic:true});
  const known=new Set(first.included.filter(item=>item.turnId===b.id).map(item=>item.digest));
  const result=buildConversationHandoff([a,b],'继续',{automatic:true,known});
  assert.deepEqual(result.included.map(item=>[item.turnId,item.role]),[[a.id,'user'],[a.id,'assistant']]);
  assert.equal(result.omitted.filter(item=>item.turnId===b.id&&item.reason==='already-delivered').length,2);
  const empty=buildConversationHandoff([a,b],'',{automatic:true,known});
  assert.doesNotMatch(empty.prompt,/Current user request/);
});
