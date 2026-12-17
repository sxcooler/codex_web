import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {buildConversationHandoff,type HandoffTurn} from '../src/orchestration/conversation-handoff.ts';
import {ConversationTurns,type ConversationDriver} from '../src/orchestration/conversation-turns.ts';
import {resolveHandoffDependencies} from '../src/orchestration/handoff-selection.ts';
import type {ConversationTurn} from '../src/shared/conversation-turns.ts';
import type {ProjectMemorySnapshot} from '../src/shared/project-memory.ts';

const short='仍须保留独立分支，禁止合并默认分支。';
const long='无关的中文长文'.repeat(3500);
const request='只问当前要做的下一步。';
const turn=(id:string,user:string,reply='',status:HandoffTurn['status']='completed'):HandoffTurn=>({id,agentId:'codex',user,reply,status});
const source=[turn('branch',short),turn('long-old',long),turn('mid','中途操作失败',long,'failed'),
  turn('new','最近完成了构建。','构建哈希已核对。')];

test('an exact handoff starts topic B without relaying the completed topic A, even with spare budget',()=>{
  const old={...turn('a','TASK-A-ORIGINAL-452','TASK-A-PRIVATE-RESULT-819','failed'),sourceOnlyAttachments:true};
  const latest=turn('b','TASK-B-ORIGINAL-628','TASK-B-RESULT-736');
  const status=turn('status','','','unknown');
  const history=[old,latest,status];
  const preferred=buildConversationHandoff(history,request,{requiredTurnIds:['b']});
  assert.ok(preferred.prompt.includes(old.user));
  assert.doesNotMatch(buildConversationHandoff(history,request,{requiredTurnIds:['b'],selectedOnly:true}).prompt,/TASK-A-/);
  const exact=buildConversationHandoff(history,request,{requiredTurnIds:['b','status'],selectedOnly:true});
  assert.ok(exact.prompt.includes(latest.user)&&exact.prompt.includes(latest.reply));
  assert.ok(exact.prompt.includes('"status":"unknown"')&&exact.prompt.endsWith(request));
  assert.doesNotMatch(exact.prompt,/TASK-A-|attachments|[\"]turnId[\"]:[\"]a[\"]/);
  assert.deepEqual(exact.omitted.map(item=>[item.turnId,item.role,item.reason]),[['a','turn','outside-selection']]);
  assert.ok(!JSON.stringify(exact.omitted).includes('TASK-A-'));
  const empty=buildConversationHandoff(history,request,{requiredTurnIds:[],selectedOnly:true});
  assert.deepEqual(empty.included,[]);
  assert.equal(empty.omitted.length,3);
  assert.throws(()=>buildConversationHandoff(history,request,{requiredTurnIds:['another-conversation'],selectedOnly:true}),{code:'HANDOFF_SELECTION_INVALID'});
});

test('explicitly selecting early originals fits long Chinese history and preserves cited outcomes',()=>{
  assert.throws(()=>buildConversationHandoff(source,request),{code:'HANDOFF_REQUIRED_CONTENT_TOO_LARGE'});
  const result=buildConversationHandoff(source,request,{requiredTurnIds:['branch']});
  assert.ok(result.bytes<=24*1024);
  assert.equal(result.bytes,Buffer.byteLength(result.prompt));
  assert.ok(result.prompt.includes(short));
  assert.ok(result.prompt.endsWith(request));
  assert.ok(result.prompt.includes('最近完成了构建。'));
  assert.ok(!result.prompt.includes(long));
  assert.ok(result.included.some(item=>item.turnId==='mid'&&item.role==='status'&&item.status==='failed'));
  assert.ok(result.omitted.some(item=>item.turnId==='long-old'&&item.role==='user'&&item.reason==='budget'&&/^[a-f0-9]{64}$/.test(item.digest)));
  assert.throws(()=>buildConversationHandoff(source,request,{requiredTurnIds:['long-old']}),(error:any)=>{
    assert.equal(error.code,'HANDOFF_REQUIRED_CONTENT_TOO_LARGE');
    const budget=error.partial.handoffBudget;
    assert.equal(budget.limitBytes,24*1024);
    assert.ok(budget.requiredBytes>budget.limitBytes);
    assert.ok(budget.missing.some((item:{turnId:string;role:string})=>item.turnId==='long-old'&&item.role==='user'));
    return true;
  });
  assert.throws(()=>buildConversationHandoff(source,request,{requiredTurnIds:['another-project-turn']}),{code:'HANDOFF_SELECTION_INVALID'});
});

test('restricted optional material is omitted with source and remains blocked as a required original',()=>{
  const credential='-----BEGIN PRIVATE KEY-----\nfixture';
  const entries=[...source,turn('secret',credential,credential)];
  const result=buildConversationHandoff(entries,request,{requiredTurnIds:['branch']});
  assert.doesNotMatch(result.prompt,/PRIVATE KEY/);
  assert.deepEqual(result.omitted.filter(item=>item.turnId==='secret').map(item=>[item.role,item.reason]),[
    ['user','restricted'],['assistant','restricted'],
  ]);
  assert.throws(()=>buildConversationHandoff(entries,request,{requiredTurnIds:['secret']}),{code:'HANDOFF_RESTRICTED_CONTENT'});
});

test('a saved correction stays required within an exact handoff, with its earlier text limited to known recipients',()=>{
  const user='Old service requirement SOURCE-PRIVATE-711';
  const replacement='更正为'+('新要求。'.repeat(150));
  const change={id:'user-correction',kind:'replace' as const,sourceDigest:'original-digest',recordedAt:'2026-12-01T00:00:00Z',text:replacement};
  const corrected={...turn('source',user,'Assistant reply REPLY-PRIVATE-578'),requirementChange:change};
  const selected={requiredTurnIds:[],selectedOnly:true as const};
  const fresh=buildConversationHandoff([corrected],request,selected);
  assert.ok(fresh.prompt.includes(replacement));
  assert.doesNotMatch(fresh.prompt,/SOURCE-PRIVATE-711|REPLY-PRIVATE-578/);
  assert.equal(fresh.included[0].role,'requirement');
  const existing=buildConversationHandoff([{...corrected,ownBinding:true}],request,selected);
  assert.match(existing.prompt,/SOURCE-PRIVATE-711/);
  const bounded=buildConversationHandoff([{...corrected,ownBinding:true}],request,{...selected,maxBytes:fresh.bytes});
  assert.equal(bounded.bytes,Buffer.byteLength(bounded.prompt));
  assert.doesNotMatch(bounded.prompt,/SOURCE-PRIVATE-711/);
  assert.ok(bounded.omitted.some(item=>item.role==='superseded-original'&&item.reason==='budget'));
  assert.throws(()=>buildConversationHandoff([corrected],request,{...selected,maxBytes:fresh.bytes-1}),(error:any)=>{
    assert.equal(error.code,'HANDOFF_REQUIRED_CONTENT_TOO_LARGE');
    assert.deepEqual(error.partial.handoffBudget.missing.map((item:{role:string})=>item.role),['requirement']);
    return true;
  });
});

test('a scope receipt binds read-only preview to source revision, settings, project memory and idempotent send',async t=>{
  const db=new DatabaseSync(':memory:');
  const id='bounded-dialogue',target={cwd:process.cwd(),agentId:'codex',scope:'codex-scope',nativeSessionId:'native-codex',projectId:'project'};
  const sent:string[]=[];
  const imported=source.map(({id,user,reply,status})=>({nativeTurnId:id,text:user,reply,status}));
  let memory:ProjectMemorySnapshot={revision:8,entries:[],brief:''};
  const codex:ConversationDriver={
    async inspect(){return {scope:'codex-scope',turns:imported};},
    async open(){return {scope:'codex-scope',nativeSessionId:'native-codex'};},
    async release(){return true;},
    async validate(){},
    async run(){assert.fail('This fixture only dispatches to the selected receiving agent');},
  };
  const antigravity:ConversationDriver={
    ...codex,async inspect(){return {scope:'agy-scope',turns:[]};},
    async open(){return {scope:'agy-scope',nativeSessionId:'native-agy'};},
    async run({events,prompt}){
      events.dispatch();
      sent.push(prompt);
      return {status:'completed',received:true,reply:'交接已收到。'};
    },
  };
  const coordinator=()=>new ConversationTurns(db,async()=>target,{codex,antigravity},()=>{},()=>memory);
  let service=coordinator();
  t.after(async()=>{await service.close();db.close();});
  const timeline=await service.read(id);
  assert.deepEqual(timeline.turns.map(row=>row.text),source.map(row=>row.user));
  const selection={requiredTurnIds:[timeline.turns[0].id]};
  const input={expectedVersion:timeline.version,agentId:'antigravity',text:request,model:'fixture-agy',permissionMode:'prompt',handoffSelection:selection};
  assert.equal(await service.preview(id,{...input,agentId:'codex',handoffSelection:undefined}),null);
  const preview=await service.preview(id,input);
  assert.ok(preview?.selectionDigest&&/^[a-f0-9]{64}$/.test(preview.selectionDigest));
  assert.deepEqual(preview?.handoffSelection,selection);
  assert.equal(preview?.memoryRevision,8);
  assert.equal((await service.read(id)).version,timeline.version);
  await assert.rejects(service.send(id,{...input,clientRequestId:'missing-digest'}),{code:'HANDOFF_DIGEST_REQUIRED'});
  await assert.rejects(service.send(id,{...input,model:'other',clientRequestId:'wrong-model',handoffDigest:preview.selectionDigest}),{code:'HANDOFF_SELECTION_CHANGED'});
  memory={...memory,revision:9};
  await assert.rejects(service.send(id,{...input,clientRequestId:'changed-revision',handoffDigest:preview.selectionDigest}),{code:'HANDOFF_SELECTION_CHANGED'});
  assert.deepEqual(sent,[]);

  const fresh=await service.preview(id,input);
  assert.notEqual(fresh?.selectionDigest,preview.selectionDigest);
  imported.push({nativeTurnId:'intervening',text:'预览后又新增了一回合。',reply:'好的。',status:'completed'});
  await assert.rejects(service.send(id,{...input,clientRequestId:'changed-input-version',handoffDigest:fresh?.selectionDigest}),{code:'CONVERSATION_VERSION_CONFLICT'});
  assert.deepEqual(sent,[]);
  const newInput={...input,expectedVersion:(await service.read(id)).version};
  const current=await service.preview(id,newInput);
  assert.ok(current?.selectionDigest);
  const command={...newInput,clientRequestId:'user-scope',handoffDigest:current.selectionDigest};
  await service.send(id,command);
  for(let i=0;i<80&&(await service.read(id)).turns.at(-1)?.status!=='completed';i++)await delay(10);
  await service.close();
  service=coordinator();
  const replay=await service.send(id,command);
  const last=replay.turns.at(-1)!;
  assert.equal(last.status,'completed');
  assert.equal(last.deliveryState,'received');
  assert.equal(last.handoff?.selectionDigest,command.handoffDigest);
  assert.ok(last.handoff?.included.some(item=>item.turnId===selection.requiredTurnIds[0]&&item.role==='user'));
  await assert.rejects(service.send(id,{...command,handoffSelection:{requiredTurnIds:[]}}),{code:'CONVERSATION_REQUEST_CONFLICT'});
  assert.equal(sent.length,1);
  assert.ok(sent[0].includes(short));
  assert.ok(sent[0].endsWith(request));
});

test('an unconfirmed prompt leaves delivery sparse and a later confirmed prompt fills the older hole',async t=>{
  const db=new DatabaseSync(':memory:');
  const oldText='Older material. '+'旧'.repeat(4600),recentText='Recent answer. '+'新'.repeat(4600);
  const prompts:string[]=[];
  const codex:ConversationDriver={
    async inspect(){return {scope:'codex-scope',turns:[
      {nativeTurnId:'older',text:oldText,reply:'Older verified outcome.',status:'completed'},
      {nativeTurnId:'recent',text:recentText,reply:'Recent verified outcome.',status:'completed'},
    ]};},
    async open(){return {scope:'codex-scope',nativeSessionId:'native-codex'};},
    async release(){return true;},
    async run(){assert.fail('Only the receiving agent may dispatch');},
  };
  const antigravity:ConversationDriver={
    ...codex,async inspect(){return {scope:'agy-scope',turns:[]};},
    async open(){return {scope:'agy-scope',nativeSessionId:'native-agy'};},
    async validate(){},
    async run({events,prompt,selection}){
      events.dispatch();
      prompts.push(prompt);
      if(prompts.length===1){
        events.update({reply:'An unattributed session notification.'});
        return {status:'failed',received:false};
      }
      return {status:'completed',received:true,reply:'Received.',configured:selection};
    },
  };
  const id='sparse-delivery',target={cwd:process.cwd(),agentId:'codex',scope:'codex-scope',nativeSessionId:'native-codex'};
  const service=new ConversationTurns(db,async()=>target,{codex,antigravity},()=>{});
  t.after(async()=>{await service.close();db.close();});
  const send=async(clientRequestId:string,model='baseline')=>{
    const {version}=await service.read(id);
    const request={expectedVersion:version,agentId:'antigravity',text:'Continue.',model,clientRequestId};
    await service.send(id,request);
    for(let i=0;i<80;i++){
      const {turns}=await service.read(id);
      const receipt=turns.find(turn=>turn.clientRequestId===clientRequestId)!;
      if(['completed','failed'].includes(receipt.status))return receipt;
      await delay(10);
    }
    assert.fail('No terminal receipt');
  };
  const rejected=await send('unconfirmed-prompt');
  assert.equal(rejected.deliveryState,'not-sent');
  const confirmed=await send('confirmed-prompt');
  assert.equal(confirmed.deliveryState,'received');
  assert.ok(prompts[0].includes(recentText)&&prompts[1].includes(recentText));
  assert.ok(!prompts[0].includes(oldText)&&!prompts[1].includes(oldText));
  const tuned=await send('same-binding-model-change','different-model');
  assert.equal(tuned.handoff,undefined);
  assert.equal(prompts[2],'Continue.');
  const filled=await send('fill-older-hole','different-model');
  assert.match(prompts[3],/Older verified outcome/);
  assert.doesNotMatch(prompts[3],/Recent verified outcome|unattributed session notification/);
  assert.ok(filled.handoff?.omitted.some(entry=>entry.reason==='already-delivered'&&entry.role==='user'));
});

test('historical dependencies require a verified receiver copy or an explicit current attachment',()=>{
  const uploaded={uploadId:'dd10c222-2740-62b1-82fd-7bb0e8b8762c',kind:'image' as const,name:'comparison.png'};
  const source:ConversationTurn={id:'original',nativeTurnId:'native-round',agentId:'codex',bindingId:'source-binding',
    source:'native',text:'Original text',reply:'Original reply',status:'completed',deliveryState:'received',
    requested:{},attachments:[uploaded]};
  assert.deepEqual([...resolveHandoffDependencies('Continue from [turn:original].',[source],'receiver')],['original']);
  assert.deepEqual([...resolveHandoffDependencies('message: describe the normal payload.',[source],'receiver')],[]);
  assert.throws(()=>resolveHandoffDependencies('[turn:outside-current-topic]',[source],'receiver'),{code:'HANDOFF_DEPENDENCY_MISSING'});
  assert.throws(()=>resolveHandoffDependencies('请看上图',[source],'receiver'),{code:'HANDOFF_ATTACHMENT_DEPENDENCY_MISSING'});
  assert.throws(()=>resolveHandoffDependencies('请分析 comparison.png.',[source],'receiver'),{code:'HANDOFF_ATTACHMENT_DEPENDENCY_MISSING'});
  assert.throws(()=>resolveHandoffDependencies('Analyze [attachment:'+uploaded.uploadId+']',[source],'receiver'),{code:'HANDOFF_ATTACHMENT_DEPENDENCY_MISSING'});
  const verifiedCopy={...source,id:'copy',bindingId:'receiver',attachments:undefined,sourceAttachments:[uploaded]};
  assert.doesNotThrow(()=>resolveHandoffDependencies('Analyze [attachment:'+uploaded.uploadId+']',[source,verifiedCopy],'receiver'));
  assert.doesNotThrow(()=>resolveHandoffDependencies('请看上图',[source],'source-binding'));
  assert.doesNotThrow(()=>resolveHandoffDependencies('请分析 comparison.png',[source],'receiver',[{...uploaded,uploadId:'another-claim'}]));
  assert.throws(()=>resolveHandoffDependencies('请看上图',[{...source,attachments:[uploaded,{...uploaded,name:'other.png'}]}],'source-binding'),
    {code:'HANDOFF_ATTACHMENT_DEPENDENCY_MISSING'});
});
