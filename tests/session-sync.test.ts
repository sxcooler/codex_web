import assert from 'node:assert/strict';
import test from 'node:test';
import * as sync from '../src/web/sessionSync.ts';
const hasActiveTurnConflict=(snapshot:any)=>{assert.equal(typeof sync.hasActiveTurnConflict,'function');return sync.hasActiveTurnConflict(snapshot);};
import {applyChange,mergeSnapshot,prependHistory} from '../src/web/sessionSync.ts';
const baseline=()=>({thread:{id:'thread',turns:[{id:'old',status:'completed',items:[{id:'history',type:'agentMessage',text:'old history'}]},{id:'turn',status:'inProgress',items:[{id:'item',type:'agentMessage',text:'hello'}]}]},epoch:'epoch',revision:5,phase:'RUNNING',activeTurnId:'turn',pending:[]});
const event=(revision=6,patch:any={})=>({id:'epoch:'+revision,threadId:'thread',revision,patch});
const delta=(offset:number,text:string)=>({delta:{turnId:'turn',itemId:'item',field:'text',offset,text}});
test('fresh recent snapshots retain expanded history and its exhausted cursor with fresh state authoritative',()=>{
 const before={...baseline(),history:{nextCursor:null},attachmentPreviews:[{path:'old',url:'old'},{path:'same',url:'stale'}],inputAnswers:{older:{status:'accepted'},same:{status:'old'}}};
 const recent={...baseline(),revision:9,syncCursor:'epoch:9',phase:'IDLE',history:{nextCursor:'turn'},thread:{id:'thread',turns:[{id:'turn',status:'completed',items:[{id:'item',text:'fresh'}]},{id:'new',status:'inProgress',items:[]}]},attachmentPreviews:[{path:'same',url:'fresh'}],inputAnswers:{same:{status:'fresh'}}};
 const next=mergeSnapshot(before,recent);
 assert.deepEqual(next.thread.turns.map((t:any)=>t.id),['old','turn','new']);assert.equal(next.thread.turns[0],before.thread.turns[0]);assert.equal(next.thread.turns[1].items[0].text,'fresh');assert.equal(next.history.nextCursor,null);assert.equal(next.revision,9);assert.equal(next.phase,'IDLE');assert.deepEqual(next.attachmentPreviews,[{path:'old',url:'old'},{path:'same',url:'fresh'}]);assert.deepEqual(next.inputAnswers,{older:{status:'accepted'},same:{status:'fresh'}});
 assert.equal(mergeSnapshot(before,{...recent,epoch:'new'}).thread.turns[0],before.thread.turns[0]);
 assert.equal(mergeSnapshot(before,{...recent,thread:{id:'different',turns:recent.thread.turns}}).thread.turns.length,2);
 assert.equal(mergeSnapshot(before,{...recent,thread:{id:'thread',turns:[{id:'unknown',items:[]}]}}).thread.turns.length,1);
 const complete={...recent,history:undefined};assert.equal(mergeSnapshot(before,complete),complete);
 const shortened={...recent,history:{nextCursor:null}};assert.equal(mergeSnapshot(before,shortened),shortened);
});

test('retained running history is verified across pages without replacing the current snapshot',async()=>{
 const previous:any={...baseline(),history:{nextCursor:null}};previous.thread.turns[0]={id:'old',status:'inProgress',items:[{id:'compact',type:'contextCompaction',status:'inProgress'}]};
 const verified={id:'verified',status:'completed',items:[{id:'historical',text:'already verified'}]};previous.thread.turns.unshift(verified);
 const next:any={...baseline(),revision:10,activeTurnId:'new',history:{nextCursor:'turn'},inputAnswers:{same:'current'},thread:{id:'thread',turns:[{id:'turn',status:'completed',items:[]},{id:'new',status:'inProgress',items:[]}]}};
 const cursors:string[]=[];
 assert.equal(typeof sync.refreshRetainedHistory,'function');
 const result=await sync.refreshRetainedHistory(previous,next,async cursor=>{cursors.push(cursor);return cursor==='turn'?{turns:[{id:'between',status:'completed',items:[]}],nextCursor:'between'}:{turns:[{...verified,items:[]},{id:'old',status:'completed',items:[{id:'answer',type:'agentMessage',text:'verified final'}]}],nextCursor:null,inputAnswers:{same:'older',old:'accepted'}};});
 assert.deepEqual(cursors,['turn','between']);assert.deepEqual(result.thread.turns.map((t:any)=>t.id),['verified','old','turn','new']);assert.equal(result.thread.turns[0],verified);assert.equal(result.thread.turns[1].status,'completed');assert.equal(result.thread.turns[1].items[0].text,'verified final');assert.equal(result.activeTurnId,'new');assert.equal(result.revision,10);assert.equal(result.history.nextCursor,null);assert.deepEqual(result.inputAnswers,{same:'current',old:'accepted'});assert.equal(previous.thread.turns[1].status,'inProgress');
});

test('unchanged terminal history needs no reads and other threads never inherit history',async()=>{
 assert.equal(typeof sync.refreshRetainedHistory,'function');
 const previous:any={...baseline(),history:{nextCursor:null}},next:any={...baseline(),history:{nextCursor:'turn'},thread:{id:'thread',turns:[{id:'turn',status:'completed',items:[]}]}};
 const unexpected=async()=>{assert.fail('verified history must not be fetched again');};
 const result=await sync.refreshRetainedHistory(previous,next,unexpected);assert.equal(result.thread.turns[0],previous.thread.turns[0]);
 const other={...next,thread:{...next.thread,id:'other'}};assert.equal(await sync.refreshRetainedHistory(previous,other,unexpected),other);
});

test('a replaced runtime reuses the completed prefix and the next unread boundary when the recent window overlaps',async()=>{
 const turn=(id:string,text:string)=>({id,status:'completed',items:[{id:id+'-answer',text}]});
 const previous={...baseline(),history:{nextCursor:'old'},thread:{id:'thread',turns:[turn('old','stale'),turn('turn','stale')]}};
 const next={...previous,epoch:'replacement',revision:0,syncCursor:'replacement:0',history:{nextCursor:'turn'},thread:{id:'thread',turns:[turn('turn','recent')]}};
 const result=await sync.refreshRetainedHistory(previous,next,async()=>assert.fail('overlap must avoid history reads'));
 assert.equal(result.thread.turns[0],previous.thread.turns[0]);assert.equal(result.thread.turns[1],next.thread.turns[0]);
 assert.equal(result.history.nextCursor,'old');assert.equal(result.syncCursor,next.syncCursor);
});

test('a gap larger than the recent window is filled in order up to the oldest visible turn',async()=>{
 const turn=(id:string)=>({id,status:'completed',items:[]});
 const previous={...baseline(),history:{nextCursor:null},thread:{id:'thread',turns:['a','b','c'].map(turn)}};
 const next={...previous,epoch:'replacement',history:{nextCursor:'g'},thread:{id:'thread',turns:['g','h','i'].map(turn)}};
 const cursors:string[]=[];
 const result=await sync.refreshRetainedHistory(previous,next,async cursor=>{
   cursors.push(cursor);return cursor==='g'?{turns:['e','f'].map(turn),nextCursor:'e'}:{turns:['b','c','d'].map(turn),nextCursor:'b'};
 });
 assert.deepEqual(cursors,['g','e']);assert.deepEqual(result.thread.turns,'abcdefghi'.split('').map(turn));assert.equal(result.history.nextCursor,null);
});

test('filling the gap and checking a retained running turn share five reads',async()=>{
 const turn=(id:string,status='completed')=>({id,status,items:[]});
 const previous={...baseline(),activeTurnId:'p2',history:{nextCursor:null},thread:{id:'thread',turns:[turn('p1'),turn('p2','inProgress'),...['p3','p4','p5','p6'].map(id=>turn(id))]}};
 const next={...previous,epoch:'replacement',revision:0,syncCursor:'replacement:0',activeTurnId:'fresh',history:{nextCursor:'fresh'},thread:{id:'thread',turns:[turn('fresh','inProgress')]}};
 const cursors:string[]=[];
 const pages:Record<string,string>={fresh:'g2',g2:'g1',g1:'p6',p6:'p5',p5:'p4',p4:'p3',p3:'p2'};
 const result=await sync.refreshRetainedHistory(previous,next,async cursor=>{
   cursors.push(cursor);const id=pages[cursor];assert.ok(id);return {turns:[turn(id)],nextCursor:id};
 });
 assert.deepEqual(cursors,['fresh','g2','g1','p6','p5']);
 assert.equal(result.activeTurnId,'fresh');assert.equal(result.syncCursor,'replacement:0');assert.equal(hasActiveTurnConflict(result),false);
 assert.equal(result.thread.turns.find((value:any)=>value.id==='p2')?.status,'inProgress');
 assert.equal(result.history.nextCursor,'p4');
 const linked=prependHistory(result,{turns:[turn('p1'),turn('p2','failed'),turn('p3')],nextCursor:null},'p4');
 assert.equal(linked.history.gap,undefined);assert.equal(linked.thread.turns.find((value:any)=>value.id==='p2')?.status,'failed');
 assert.equal(linked.syncCursor,'replacement:0');assert.equal(hasActiveTurnConflict(linked),false);
});

test('the same five-second deadline cancels a hanging page and excludes a late reply',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const turn=(id:string)=>({id,status:'completed',items:[]});
 const previous={...baseline(),phase:'IDLE',activeTurnId:null,history:{nextCursor:null},thread:{id:'thread',turns:[turn('old')]}};
 const next={...previous,epoch:'replacement',syncCursor:'replacement:0',history:{nextCursor:'fresh'},thread:{id:'thread',turns:[turn('fresh')]}};
 const started=Promise.withResolvers<AbortSignal>(),late=Promise.withResolvers<any>();
 const cursors:string[]=[];
 const pending=sync.refreshRetainedHistory(previous,next,async(cursor,signal)=>{
   cursors.push(cursor);
   if(cursor==='fresh')return {turns:[turn('bridge')],nextCursor:'bridge'};
   started.resolve(signal);return late.promise;
 });
 const signal=await started.promise;t.mock.timers.tick(4999);assert.equal(signal.aborted,false);
 t.mock.timers.tick(1);const partial=await pending;
 assert.equal(signal.aborted,true);assert.deepEqual(cursors,['fresh','bridge']);
 assert.deepEqual(partial.thread.turns.map((value:any)=>value.id),['old','bridge','fresh']);
 assert.equal(partial.history.nextCursor,'bridge');assert.equal(partial.syncCursor,'replacement:0');
 late.resolve({turns:[turn('late'),turn('old')],nextCursor:null});await late.promise;
 assert.equal(partial.thread.turns.some((value:any)=>value.id==='late'),false);
});

test('suspending history recovery propagates cancellation and discards late pages',async()=>{
 const turn=(id:string)=>({id,status:'completed',items:[]});
 const previous={...baseline(),history:{nextCursor:null},thread:{id:'thread',turns:[turn('old')]}};
 const next={...previous,history:{nextCursor:'fresh'},thread:{id:'thread',turns:[turn('fresh')]}};
 const started=Promise.withResolvers<AbortSignal>(),late=Promise.withResolvers<any>(),controller=new AbortController();
 const result=sync.refreshRetainedHistory(previous,next,async(_cursor,signal)=>{started.resolve(signal);return late.promise;},controller.signal);
 const signal=await started.promise;controller.abort();
 await assert.rejects(result,{name:'AbortError'});assert.equal(signal.aborted,true);
 late.resolve({turns:[turn('old')],nextCursor:null});await late.promise;
 assert.deepEqual(next.thread.turns,[turn('fresh')]);
});

test('fresh history can end before the old boundary and a failed restore never mutates either snapshot',async()=>{
 const previous={...baseline(),history:{nextCursor:null}};
 const turn={id:'replacement-turn',status:'completed',items:[]};
 const next={...previous,epoch:'replacement',thread:{id:'thread',turns:[turn]},history:{nextCursor:turn.id}};
 const pages=[{turns:[{...turn,id:'earlier'}],nextCursor:'earlier'},{turns:[{...turn,id:'first'}],nextCursor:null}];
 await assert.rejects(sync.refreshRetainedHistory(previous,next,async cursor=>{
   if(cursor==='earlier')throw Error('read interrupted');return pages[0];
 }),/read interrupted/);
 assert.deepEqual(next.thread.turns,[turn]);assert.equal(previous.thread.turns[0].id,'old');
 const result=await sync.refreshRetainedHistory(previous,next,async cursor=>pages[cursor==='earlier'?1:0]);
 assert.deepEqual(result.thread.turns.map((t:any)=>t.id),['first','earlier',turn.id]);assert.equal(result.history.nextCursor,null);
});

test('missing, cyclic or failed history verification preserves the previous content',async()=>{
 assert.equal(typeof sync.refreshRetainedHistory,'function');
 const previous:any={...baseline(),history:{nextCursor:null}};previous.thread.turns[0].status='inProgress';
 const next:any={...baseline(),history:{nextCursor:'turn'},thread:{id:'thread',turns:[{id:'turn',status:'completed',items:[]}]}};
 for(const page of [{turns:[],nextCursor:null},{turns:[],nextCursor:'turn'},{turns:[{id:'old'}],nextCursor:null},{turns:[{...previous.thread.turns[0],status:'invalid'}],nextCursor:null}])await assert.rejects(sync.refreshRetainedHistory(previous,next,async()=>page));
 const unavailable=Error('history temporarily unavailable');await assert.rejects(sync.refreshRetainedHistory(previous,next,async()=>{throw unavailable;}),error=>error===unavailable);
 assert.equal(previous.thread.turns[0].status,'inProgress');assert.equal(previous.thread.turns[0].items[0].text,'old history');
});

test('history verification rejects duplicate ids and longer cursor cycles while preserving deferred state',async()=>{
 const previous:any={...baseline(),history:{nextCursor:null}};previous.thread.turns[0].status='inProgress';
 const next:any={...baseline(),history:{nextCursor:'turn'},thread:{id:'thread',turns:[{id:'turn',status:'completed',items:[]}]}};
 const old={id:'old',status:'completed',items:[]};
 await assert.rejects(sync.refreshRetainedHistory(previous,next,async()=>({turns:[old,old],nextCursor:null})));
 const cursors:string[]=[];await assert.rejects(sync.refreshRetainedHistory(previous,next,async cursor=>{cursors.push(cursor);return {turns:[],nextCursor:cursor==='turn'?'between':'turn'};}));assert.deepEqual(cursors,['turn','between']);
 await assert.rejects(sync.refreshRetainedHistory(previous,next,async()=>({deferred:true})),(error:any)=>error.code==='RUNTIME_BACKGROUND_DEFERRED');
 assert.equal(previous.thread.turns[0].status,'inProgress');assert.equal(previous.thread.turns[0].items[0].text,'old history');
});
test('delta keeps unchanged history identity and rejects missing or conflicting bytes',()=>{const before=baseline(),next=applyChange(before,event(6,delta(5,' world')))!;assert.equal(next.thread.turns[1].items[0].text,'hello world');assert.equal(next.thread.turns[0],before.thread.turns[0]);assert.equal(before.thread.turns[1].items[0].text,'hello');assert.equal(applyChange(before,event(6,delta(10,'missing'))),null);assert.equal(applyChange(before,event(6,delta(1,'wrong'))),null);});
test('snapshot overlap and repeated events do not duplicate text; gaps and restarts resync',()=>{const before=baseline();assert.equal(applyChange(before,event(6,delta(0,'hello')))?.thread.turns[1].items[0].text,'hello');assert.equal(applyChange(before,event(6,delta(3,'lo!')))?.thread.turns[1].items[0].text,'hello!');assert.equal(applyChange(before,event(5,delta(5,'duplicate'))),before);assert.equal(applyChange(before,event(7,delta(5,'gap'))),null);assert.equal(applyChange(before,{...event(),id:'restart:1'}),null);});
test('SSE sequence advances independently of thread revision and only applied frames update the cursor',()=>{
 const before={...baseline(),syncCursor:'epoch:101'};
 const next=applyChange(before,{...event(6,delta(3,'lo world')),id:'epoch:104'})!;
 assert.equal(next.syncCursor,'epoch:104');
 assert.equal(next.thread.turns[1].items[0].text,'hello world');
 assert.equal(applyChange(next,{...event(6,delta(3,'lo world')),id:'epoch:104'}),next);
 for(const frame of [
   {...event(7,delta(11,'!')),id:'epoch:103'},
   {...event(7,delta(11,'!')),id:'epoch:invalid'},
   {...event(8,delta(11,'!')),id:'epoch:105'},
   {...event(7,delta(11,'!')),id:'epoch:106',threadId:'other'},
   {...event(7,{thread:{id:'other'}}),id:'epoch:107'},
 ])assert.equal(applyChange(next,frame),null);
 assert.equal(next.syncCursor,'epoch:104');
});
test('authoritative item completion replaces text; late deltas cannot modify it',()=>{const finished=applyChange(baseline(),event(6,{item:{turnId:'turn',item:{id:'item',type:'agentMessage',text:'Final corrected'},completed:true}}))!;assert.equal(finished.thread.turns[1].items[0].text,'Final corrected');const late=applyChange(finished,event(7,delta(15,' late')))!;assert.equal(late.thread.turns[1].items[0].text,'Final corrected');const completed=applyChange(late,event(8,{turn:{id:'turn',status:'completed',items:[]},state:{phase:'IDLE',activeTurnId:null,pending:[],error:null}}))!;assert.equal(completed.thread.turns[1].items.length,1);assert.equal(completed.phase,'IDLE');assert.equal(completed.activeTurnId,null);});
test('new turn and command output merge by id after the previous terminal; malformed events require baseline',()=>{const before=baseline();before.thread.turns[1].status='completed';const next=applyChange(before,event(6,{delta:{turnId:'new',itemId:'cmd',field:'aggregatedOutput',offset:0,text:'output'},state:{phase:'RUNNING',activeTurnId:'new'}}))!;assert.equal(next.thread.turns[2].items[0].aggregatedOutput,'output');assert.equal(next.thread.turns[2].items[0].type,'commandExecution');assert.equal(applyChange(before,event(6)),null);assert.equal(applyChange(before,event(6,{delta:{turnId:'turn',itemId:'item',field:'evil',offset:0,text:'x'}})),null);});
test('a different active turn requires repair until the known active turn is terminal',()=>{
 const before={...baseline(),syncCursor:'epoch:5'},state={phase:'RUNNING',activeTurnId:'new'};
 const second={id:'new',status:'inProgress',items:[]};
 for(const patch of [
  {state},
  {turn:second,state},
  {turn:second},
  {item:{turnId:'new',item:{id:'command',type:'commandExecution'},completed:false},state},
  {delta:{turnId:'new',itemId:'command',field:'aggregatedOutput',offset:0,text:'output'},state},
 ])assert.equal(applyChange(before,event(6,patch)),null);
 assert.equal(before.syncCursor,'epoch:5');
 const steered=applyChange(before,event(6,{item:{turnId:'turn',item:{id:'steer',type:'userMessage'},completed:true}}))!;
 assert.deepEqual(steered.thread.turns.map((turn:any)=>turn.id),['old','turn']);
 const completed=applyChange(steered,event(7,{turn:{id:'turn',status:'completed',items:[]},state:{phase:'IDLE',activeTurnId:null}}))!;
 assert.equal(applyChange(completed,event(8,{turn:second,state}))?.activeTurnId,'new');
});

test('late item start cannot overwrite completed snapshot history',()=>{const before=baseline();before.thread.turns[1].status='completed';before.activeTurnId='new';const next=applyChange(before,event(6,{item:{turnId:'turn',item:{id:'item',type:'agentMessage',text:''},completed:false}}))!;assert.equal(next.thread.turns[1].items[0].text,'hello');});

test('reasoning parts keep independent offsets, immutable snapshots and terminal text',()=>{
 const patch=(index:number,offset:number,text:string)=>({delta:{turnId:'turn',itemId:'reason',field:'summary',index,offset,text}});
 const before=baseline(),first=applyChange(before,event(6,patch(1,0,'summary')))!;
 assert.deepEqual(first.thread.turns[1].items[1].summary,['','summary']);assert.equal(before.thread.turns[1].items.length,1);
 const next=applyChange(first,event(7,patch(1,4,'ary!')))!;assert.deepEqual(next.thread.turns[1].items[1].summary,['','summary!']);assert.equal(first.thread.turns[1].items[1].summary[1],'summary');
 assert.equal(applyChange(next,event(7,patch(1,0,'repeat'))),next);
 for(const p of [patch(-1,0,'bad'),patch(10001,0,'bad'),patch(1,20,'gap'),patch(1,0,'conflict')])assert.equal(applyChange(first,event(7,p)),null);
 const completed=applyChange(next,event(8,{item:{turnId:'turn',completed:true,item:{id:'reason',type:'reasoning',summary:['final'],content:[]}}}))!;
 assert.deepEqual(applyChange(completed,event(9,patch(0,5,' late')))!.thread.turns[1].items[1].summary,['final']);
});

test('history prepend keeps newer live messages, cursor and attachment references authoritative',()=>{
  const before={...baseline(),history:{nextCursor:'old'},syncCursor:'epoch:5',attachmentPreviews:[{path:'image',url:'current'}]};
  const page={turns:[{id:'older',status:'completed',items:[]},{id:'old',items:[]},{id:'turn',items:[]}],nextCursor:'older',inputAnswers:{'old:question':{status:'accepted'}},attachmentPreviews:[{path:'image',url:'stale'},{path:'old-image',url:'older'}]};
  const next=prependHistory(before,page,'old');assert.deepEqual(next.thread.turns.map((t:any)=>t.id),['older','old','turn']);
  assert.equal(next.inputAnswers['old:question'].status,'accepted');
  assert.equal(next.thread.turns[2],before.thread.turns[1]);assert.equal(next.syncCursor,before.syncCursor);assert.equal(next.phase,before.phase);assert.equal(next.attachmentPreviews[0].url,'current');assert.equal(next.attachmentPreviews.length,2);
  assert.equal(prependHistory(before,page,'expired'),before);assert.throws(()=>prependHistory(before,{...page,nextCursor:'old'},'old'),/历史分页无效/);
});


test('same-turn terminal and fresh active evidence require resync without advancing the baseline',()=>{
 for(const status of ['completed','interrupted','failed']){
  const before:any=baseline();before.thread.turns[1].status=status;before.activeTurnId=null;before.phase='IDLE';
  for(const patch of [
   {turn:{id:'turn',status:'inProgress',items:[]},state:{phase:'RUNNING',activeTurnId:'turn'}},
   {state:{phase:'RUNNING',activeTurnId:'turn'}},
   {...delta(5,' new'),state:{phase:'RUNNING',activeTurnId:'turn'}},
  ])assert.equal(applyChange(before,event(6,patch)),null);
  assert.equal(before.revision,5);assert.equal(before.thread.turns[1].status,status);
 }
});
test('full snapshots detect current terminal conflict but allow a different active turn',()=>{
 const before:any=baseline();before.thread.turns[1].status='interrupted';
 assert.equal(hasActiveTurnConflict(before),true);
 assert.equal(hasActiveTurnConflict({...before,activeTurnId:'new'}),false);
 assert.equal(hasActiveTurnConflict({...before,activeTurnId:null,phase:'IDLE'}),false);
 assert.equal(hasActiveTurnConflict({...baseline(),syncConflict:true}),true);
});
test('unfinished earlier turns allow ordered content updates while the snapshot stays conflicted',()=>{
 const before=baseline();
 before.thread.turns[0].status='inProgress';
 assert.equal(sync.activeTurnConflict(before),'unfinished');
 assert.equal(sync.activeTurnConflict({...before,syncConflict:true}),'unverified');
 const next=applyChange(before,event(6,delta(5,' world')))!;
 assert.equal(next.thread.turns[1].items[0].text,'hello world');
 assert.equal(hasActiveTurnConflict(next),true);
 assert.equal(applyChange(before,event(7,delta(5,' gap'))),null);
 const finished=applyChange(next,event(7,{turn:{id:'turn',status:'completed'},state:{activeTurnId:null,phase:'IDLE'}}))!;
 assert.equal(sync.activeTurnConflict(finished),'unfinished');
 finished.thread.turns[0]={...finished.thread.turns[0],status:'interrupted'};
 assert.equal(hasActiveTurnConflict(finished),false);
});
test('a verified older page keeps an unfinished turn readable when the current window moves on',async()=>{
 const previous={...baseline(),history:{nextCursor:null}};
 previous.thread.turns[0].status='inProgress';
 const recent={...previous,revision:9,history:{nextCursor:'turn'},unfinishedEarlierTurnId:'old',
   thread:{id:'thread',turns:previous.thread.turns.slice(1)}};
 assert.equal(sync.activeTurnConflict(recent),'unfinished');
 const expanded=await sync.refreshRetainedHistory(previous,recent,async()=>({turns:[previous.thread.turns[0]],nextCursor:null}));
 assert.deepEqual(expanded.thread.turns,previous.thread.turns);
 assert.equal(sync.activeTurnConflict(expanded),'unfinished');
});
test('confirmed historical terminals resist late starts and deltas while newer turns keep streaming',()=>{
 for(const status of ['completed','interrupted','failed']){
  const before:any=baseline();before.thread.turns[0].status=status;
  const next=applyChange(before,event(6,{turn:{id:'old',status:'inProgress',items:[]}}))!;
  assert.equal(next.thread.turns[0].status,status);
  const late=applyChange(next,event(7,{delta:{turnId:'old',itemId:'history',field:'text',offset:11,text:' late'}}))!;
  assert.equal(late.thread.turns[0].items[0].text,'old history');
  assert.equal(applyChange(late,event(8,delta(5,' next')))!.thread.turns[1].items[0].text,'hello next');
 }
});
