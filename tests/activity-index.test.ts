import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {ConversationIdentities} from '../src/orchestration/conversation-identities.ts';
import {ActivityIndex} from '../src/server/activity-index.ts';
import {createWorkbench} from '../src/server/workbench.ts';
import {WorkbenchHistory} from '../src/server/workbench-history.ts';
import {recentActivityMs,type ActivityFrame} from '../src/shared/workbench.ts';

test('activity coalesces normal writes but immediately publishes requests and removals',t=>{
  let now=1000;
  const index=new ActivityIndex(()=>now++);
  t.after(()=>index.close());
  const frames:ActivityFrame[]=[];
  const stop=index.subscribe(frame=>frames.push(frame));
  const row={id:'one',run:'round',title:'Fixture',agent:'codex',state:'running' as const};
  index.put(row);
  index.put(row);
  assert.equal(index.get(row.id)?.events.length,1);
  for(let i=0;i<80;i++)index.put({...row,kind:'command',eventId:String(i)});
  assert.equal(frames.length,1);
  assert.equal(frames[0].reset,true);
  index.put({...row,state:'input',requestId:'request'});
  assert.equal(frames[1].rows.length,1);
  assert.equal(frames[1].rows[0].events.length,48);
  assert.equal(frames[1].rows[0].state,'input');
  index.put({...row,run:'next',state:'queued'});
  assert.equal(frames[2].rows[0].events.length,1);
  index.remove(row.id);
  assert.deepEqual(frames[3].removed,[row.id]);
  assert.deepEqual(frames.map(f=>f.version),[0,1,2,3]);
  stop();
  index.coverage(true,true);
  assert.equal(frames.length,4);
});

test('a second-precision finish stays after the last millisecond progress in the live index',t=>{
  const index=new ActivityIndex();
  t.after(()=>index.close());
  const frames:ActivityFrame[]=[];
  t.after(index.subscribe(frame=>frames.push(frame)));
  for(const state of ['completed','cancelled','failed'] as const){
    const task={id:state,run:'run',agent:'codex',title:'task'};
    index.put({...task,state:'running',kind:'thinking',at:1120});
    index.put({...task,state:'running',kind:'reply',at:2589});
    index.put({...task,state,at:2000});
    index.put({...task,state:'running',kind:'reply',at:2620});
    const row=frames.at(-1)!.rows[0];
    assert.equal(row.updatedAt,2000);
    assert.deepEqual(row.events.map(e=>[e.kind,e.at]),[['thinking',1120],['reply',2000],[state,2000]]);
  }
});

test('only terminal rows expire, and a new subscriber receives the current snapshot',t=>{
  let now=1234;
  const index=new ActivityIndex(()=>now);
  t.after(()=>index.close());
  for(const state of ['completed','failed','cancelled','queued','unknown','running','review'] as const)
    index.put({id:state,state,run:'round',title:'Fixture',agent:'local'});
  now+=recentActivityMs+1;
  const frames:ActivityFrame[]=[];
  index.subscribe(frame=>frames.push(frame));
  assert.deepEqual(frames[0].rows.map(r=>r.id),['queued','unknown','running','review']);
  index.put({id:'running',state:'completed',run:'round',title:'Fixture',agent:'local'});
  now+=recentActivityMs+1;
  index.expire();
  assert.deepEqual(frames.at(-1)?.removed,['running']);
});

test('workbench isolates account and project scopes and suppresses token updates',async t=>{
  let phase='RUNNING',identity='other',reads=0,hidden=false,online=true;
  const runtime=Object.assign(new EventEmitter(),{
    currentConversationScope:()=>online?'scope':undefined,isRunning:()=>online,
    conversationAttention:()=>({items:[{scope:'scope',threadId:'native',turnId:'turn',requestId:'r1',kind:'input',
      current:()=>true,account:'owner',cwd:'C:/synthetic'}]}),
    activityHeader:()=>{reads++;return {title:'Fixture',scope:'scope',turnId:phase==='EXTERNAL'?undefined:'turn',phase,cwd:'C:/synthetic'};},
    conversationAttentionAccount:async()=>{const who=identity;return {scope:'scope',identity:who,current:()=>online&&who===identity};}
  });
  const turns={managed:()=>false,nativeOwner:()=>undefined,uncertainActivities:()=>[]};
  const metadata={management:{read:()=>({hidden})},nativeHeaderAccount:()=>'owner',
    conversations:{findByAlias:()=>({conversationId:'native-chat'})}};
  const projects={list:async()=>[{id:'p',path:'C:/synthetic'}]};
  const board=createWorkbench(runtime as any,turns as any,metadata as any,projects as any);
  t.after(()=>board.close());
  board.connect({maintenanceActivity:()=>[]} as any);
  const emit=()=>runtime.emit('change',{kind:'request',threadId:'native',patch:{state:{pending:phase==='WAITING_INPUT'?
    [{requestId:'r1',method:'item/tool/requestUserInput',params:{turnId:'turn',prompt:'PRIVATE BODY'}}]:[]}}});
  runtime.emit('change',{kind:'delta',threadId:'native',patch:{delta:'PRIVATE BODY'}});
  assert.equal(reads,0);
  phase='EXTERNAL';emit();
  phase='WAITING_INPUT';emit();
  const frames:ActivityFrame[]=[];
  const stop=board.subscribe(frame=>frames.push(frame));
  await new Promise<void>(resolve=>setImmediate(resolve));
  assert.equal(frames[0].limited,true);
  assert.deepEqual(frames[0].rows,[]);
  identity='owner';runtime.emit('accountChanged',{method:'account/updated'});
  emit();
  await new Promise<void>(resolve=>setImmediate(resolve));
  const current=frames.at(-1)!;
  assert.equal(current.reset,true);
  assert.notEqual(current.visibilityRevision,frames[0].visibilityRevision);
  assert.equal(current.limited,false);
  assert.equal(current.rows.find(r=>r.requestId==='r1')?.projectId,'p');
  hidden=true;board.visibilityChanged('native-chat');
  assert.notEqual(frames.at(-1)?.visibilityRevision,current.visibilityRevision);
  assert.deepEqual(frames.at(-1)?.removed,['conversation:native-chat']);
  hidden=false;board.visibilityChanged('native-chat');
  assert.equal(frames.at(-1)?.rows[0].requestId,'r1');
  online=false;runtime.emit('nativeAccountContextEnded');
  const detached=frames.at(-1)!;
  assert.equal(detached.rows.length,1);
  assert.equal(detached.nativeOffline,true);
  assert.equal(detached.rows[0].requestId,undefined);
  runtime.emit('nativeConversationScopeChanged');
  assert.notEqual(frames.at(-1)?.visibilityRevision,detached.visibilityRevision);
  assert.deepEqual((await board.history(3)).rows,[]);
  assert.ok(!JSON.stringify(frames).includes('PRIVATE BODY'));
  stop();
  board.close();
  assert.equal(runtime.listenerCount('change'),0);
});

const tick=()=>new Promise<void>(resolve=>setImmediate(resolve));
function workbenchFixture(t:any,runtime?:EventEmitter){
  const db=new DatabaseSync(':memory:');
  const conversations=new ConversationIdentities(db),hidden=new Set<string>();
  const chatInfo=new Map<string,{id:string;agentId:string;title:string;projectId:string;cwd:string}>();
  const turnsById=new Map<string,any>(),managedById=new Map<string,any>(),oldEditor:any[]=[];
  const editor={conversationScope:'editor-home',agents:new Map(),maintenanceActivity:()=>[],activityHistory:()=>oldEditor,
    activityDetails:(id:string)=>{const row=chatInfo.get(id);if(!row)throw new Error('deleted');return row;},activityTurn:(id:string)=>turnsById.get(id),
    onActivity:undefined as undefined|((id:string,turn:any)=>void)};
  const turns={managed:(id:string)=>managedById.has(id),nativeOwner:()=>undefined,uncertainActivities:()=>[],
    activityDetails:(id:string)=>managedById.has(id)?{cwd:'C:/synthetic',projectId:'p',bindings:[],title:chatInfo.get('editor-a')?.title}:undefined,
    activityTurn:(id:string)=>managedById.get(id),onActivity:undefined as undefined|((id:string,turn:any)=>void)};
  const metadata={db,conversations,nativeHeaderAccount:()=>undefined,management:{read:(id:string)=>({hidden:hidden.has(id)})}};
  let reads=0;
  const projects={root:'C:/synthetic',list:async()=>{reads++;return [{id:'p',path:'C:/synthetic'}];}};
  const board=createWorkbench(runtime as any,turns as any,metadata as any,projects as any);
  board.connect(editor as any);
  t.after(()=>{board.close();db.close();});
  const fixture={db,hidden,board,editor,turns,chatInfo,turnsById,managedById,oldEditor,projectReads:()=>reads,
    bind:(sourceId:string)=>conversations.bindBatch([{source:'editor',sourceId,scope:editor.conversationScope,agentId:'antigravity'}])[0].conversationId,
    chat:(id:string,title:string)=>chatInfo.set(id,{id,agentId:'antigravity',title,projectId:'p',cwd:'C:/synthetic'}),
    emit:(id:string,turn:any)=>{turnsById.set(id,turn);editor.onActivity?.(id,turn);}};
  return fixture;
}

test('agy binding and rename move the old row, preserve milestones, and ignore stale callbacks',async t=>{
  const f=workbenchFixture(t);
  const seen=new Map<string,any>();
  const frames:ActivityFrame[]=[];
  const stop=f.board.subscribe(frame=>{
    frames.push(frame);
    if(frame.reset)seen.clear();
    for(const id of frame.removed)seen.delete(id);
    for(const row of frame.rows)seen.set(row.id,row);
  });
  t.after(stop);
  await tick();
  f.chat('editor-a','');
  const turn={id:'round-1',text:'prompt',reply:'',status:'running',pending:[{id:'ask-1',kind:'input'}]};
  f.emit('editor-a',turn);
  const started=seen.get('editor:editor-a').startedAt;
  f.chat('editor-a','Same title');
  const conversation='conversation:'+f.bind('editor-a');
  await tick();
  assert.deepEqual([...seen.keys()],[conversation]);
  assert.equal(seen.get(conversation).startedAt,started);
  assert.equal(seen.get(conversation).requestId,'ask-1');
  assert.equal(seen.get(conversation).title,'Same title');
  assert.ok(frames.some(frame=>frame.removed.includes('editor:editor-a')&&frame.rows.some(row=>row.id===conversation)));
  f.emit('editor-a',{...turn,status:'completed',pending:[]});
  f.emit('editor-a',{...turn,id:'round-2',status:'running'});
  f.editor.onActivity?.('editor-a',{...turn,status:'completed',pending:[]});
  assert.equal(seen.get(conversation).roundId,'round-2');
  f.chat('editor-b','Same title');
  const second='conversation:'+f.bind('editor-b');
  f.emit('editor-b',{...turn,id:'round-b'});
  assert.deepEqual([...seen.keys()].sort(),[conversation,second].sort());
  const managed={...turn,id:'managed-1',clientRequestId:'requested',agentId:'antigravity',status:'completed',pending:[]};
  f.managedById.set(conversation.slice('conversation:'.length),managed);
  f.turns.onActivity?.(conversation.slice('conversation:'.length),managed);
  f.editor.onActivity?.('editor-a',turn);
  assert.equal(seen.get(conversation).roundId,'managed-1');
  assert.equal(seen.get(conversation).state,'completed');
  const result=await f.board.history(7,undefined,false);
  assert.equal(result.rows.length,2);
});

test('registering a project immediately reassigns live activity and history without a second directory scan',async t=>{
  const f=workbenchFixture(t),frames:ActivityFrame[]=[],reconnected:ActivityFrame[]=[];
  t.after(f.board.subscribe(frame=>frames.push(frame)));
  await tick();
  const project={id:'fresh',path:'C:/new-directory',name:'Fresh'};
  f.chat('new-chat','Started while registering');
  Object.assign(f.chatInfo.get('new-chat')!,{cwd:project.path,projectId:undefined});
  f.bind('new-chat');
  f.emit('new-chat',{id:'round-1',status:'running',text:'',reply:''});
  await tick();
  assert.equal((await f.board.history(1,undefined,false)).rows[0]?.projectId,undefined);
  await f.board.projectCreated(project);
  t.after(f.board.subscribe(frame=>reconnected.push(frame)));
  await tick();
  for(const data of [frames.at(-1),reconnected.at(-1),await f.board.history(1,undefined,false)]){
    assert.deepEqual(data?.rows.map(row=>row.projectId),['fresh']);
  }
  f.emit('new-chat',{id:'round-1',status:'completed',text:'',reply:'done'});
  assert.deepEqual((await f.board.history(1,undefined,false)).rows.map(row=>[row.projectId,row.state]),[['fresh','completed']]);
  assert.equal(f.projectReads(),1);
});

test('an in-flight directory read cannot replace a refresh or a project registered during that read',async t=>{
  const f=workbenchFixture(t);
  const projects=['refreshed','created'].map(id=>({id,path:'C:/'+id,name:id}));
  const stale=f.board.history(1,undefined,false);
  assert.equal(f.projectReads(),1);
  f.board.projectsChanged([projects[0]]);
  await Promise.all([stale,f.board.projectCreated(projects[1])]);
  for(const project of projects){
    f.chat(project.id,project.name);
    Object.assign(f.chatInfo.get(project.id)!,{cwd:project.path,projectId:undefined});
    f.bind(project.id);
    f.emit(project.id,{id:'round-'+project.id,status:'running',text:'',reply:''});
  }
  const history=await f.board.history(1,undefined,false);
  assert.deepEqual(history.rows.map(row=>row.projectId).sort(),['created','refreshed']);
  assert.equal(f.projectReads(),1);
});

test('50 activities share one project enumeration across concurrent history reads and subscribers',async t=>{
  const f=workbenchFixture(t);
  for(let n=0;n<50;n++){
    const id='chat-'+n;
    f.chat(id,'Title '+n);
    f.bind(id);
    f.emit(id,{id:'round-'+n,status:'running',text:'',reply:''});
  }
  const first:ActivityFrame[]=[],second:ActivityFrame[]=[];
  t.after(f.board.subscribe(frame=>first.push(frame)));
  t.after(f.board.subscribe(frame=>second.push(frame)));
  const histories=await Promise.all([f.board.history(7,undefined,false),f.board.history(7,undefined,false)]);
  await tick();
  assert.equal(first.at(-1)?.rows.length,50);
  assert.equal(second.at(-1)?.rows.length,50);
  assert.deepEqual(histories.map(history=>history.rows.length),[50,50]);
  assert.equal(f.projectReads(),1);
});

test('verified child threads contribute read-only progress to their root while unverified and temporary rows stay out',async t=>{
  const headers=new Map<string,any>();
  let verifies=0;
  const runtime=Object.assign(new EventEmitter(),{isRunning:()=>true,currentConversationScope:()=>'native-home',
    activityHeader:(id:string)=>headers.get(id),verifyActivityThread:async()=>{verifies++;return undefined;}});
  const {board}=workbenchFixture(t,runtime);
  const emit=(threadId:string,kind:string,patch:any)=>runtime.emit('change',{threadId,kind,patch});
  const root={scope:'native-home',title:'Root',phase:'RUNNING',turnId:'root-turn',cwd:'C:/synthetic',visibility:'user',branch:'feature'};
  headers.set('root',root);
  headers.set('child-1',{...root,title:'Reviewer',turnId:'review',visibility:'child',parentThreadId:'root'});
  headers.set('child-2',{...root,title:'Worker',turnId:'work',visibility:'child',parentThreadId:'child-1'});
  headers.set('unverified',{...root,visibility:'unverified'});
  emit('root','turn',{turn:{id:'root-turn',status:'inProgress'}});
  emit('child-1','item',{item:{turnId:'review',item:{type:'agentMessage',text:'Reviewing tests'}}});
  emit('child-2','turn',{turn:{id:'work',status:'inProgress'}});
  emit('unverified','turn',{turn:{id:'root-turn',status:'inProgress'}});
  emit('temporary','turn',{turn:{id:'internal',status:'inProgress'}});
  let result=await board.history(7,undefined,false);
  assert.equal(verifies,1);
  assert.equal(result.rows.length,1);
  assert.equal(result.rows[0].branch,'feature');
  assert.deepEqual(result.rows[0].runningSubagents?.map(row=>[row.id,row.label]),[['child-1','Reviewing tests'],['child-2',undefined]]);
  headers.set('child-2',{...headers.get('child-2'),phase:'IDLE',turnId:undefined});
  emit('child-2','turn',{turn:{id:'work',status:'completed'}});
  result=await board.history(7,undefined,false);
  assert.equal(result.rows[0].runningSubagents?.length,1);
  headers.set('child-1',{...headers.get('child-1'),phase:'IDLE',turnId:undefined});
  emit('child-1','turn',{turn:{id:'review',status:'completed'}});
  headers.set('fork',{...root,title:'Human fork',turnId:'fork-turn',forkedFromId:'root'});
  emit('fork','turn',{turn:{id:'fork-turn',status:'inProgress'}});
  result=await board.history(7,undefined,false);
  assert.deepEqual(result.rows.find(row=>row.threadId==='root')?.runningSubagents,[]);
  assert.ok(result.rows.some(row=>row.threadId==='fork'));
});

test('a temporary history read failure does not permanently mark live activity as incomplete',async t=>{
  let attempts=0;
  const runtime=Object.assign(new EventEmitter(),{isRunning:()=>true,currentConversationScope:()=>'native-home',
    conversationAttentionAccount:async()=>({scope:'native-home',identity:'owner',current:()=>true}),
    activityHistory:async()=>{
      if(++attempts===1)throw Error('temporary');
      return {complete:true,known:new Set(),rows:[]};
    }});
  const {board}=workbenchFixture(t,runtime),frames:ActivityFrame[]=[];
  t.after(board.subscribe(frame=>frames.push(frame)));
  await board.history(3,undefined,false);
  await tick();
  const uncertain=await board.history(3,undefined,false);
  assert.equal(uncertain.limited,true);
  assert.equal(uncertain.limitedByStartOnly,false);
  await tick();
  const recovered=await board.history(3,undefined,false);
  assert.equal(attempts,2);
  assert.equal(recovered.limited,true);
  assert.equal(recovered.limitedByStartOnly,true);
  assert.equal(frames.at(-1)?.limited,false);
});

test('restart merges persisted rounds in execution order without adding idle time to the latest turn',async t=>{
  const f=workbenchFixture(t),history=new WorkbenchHistory(f.db,Date.now());
  const editorId='resume',end=Date.now()-60_000;
  f.chat(editorId,'Resume after restart');
  const conversationId=f.bind(editorId);
  for(const [roundId,at] of [['older',end-900_000],['latest',end]] as const){
    history.record({access:{scope:'editor:editor-home'},row:{
      id:'conversation:'+conversationId,conversationId,editorId,roundId,title:'Resume',agent:'antigravity',
      startedAt:at-5000,updatedAt:at,state:'completed',events:[
        {kind:'thinking',at:at-3500,state:'running'},
        {kind:'reply',at:at+398,state:'running'},
        {kind:'completed',at,state:'completed'},
      ],
    }});
  }
  for(const days of [3,7] as const){
    const {rows}=await f.board.history(days,undefined,false);
    assert.equal(rows.length,1);
    const row=rows[0];
    assert.equal(row.roundId,'latest');
    assert.deepEqual(row.events.map(e=>e.kind),['thinking','reply','completed','thinking','reply','completed']);
    assert.ok(row.events.every((e,i)=>e.at<=end&&(!i||row.events[i-1].at<=e.at)));
    assert.equal(row.updatedAt-row.startedAt,5000);
  }
  f.emit(editorId,{id:'next',text:'',reply:'',status:'running'});
  const running=(await f.board.history(3,undefined,false)).rows[0];
  assert.equal(running.events.at(-1)?.kind,'running');
  assert.equal(running.events.filter(e=>e.kind==='completed').length,2);
  f.emit(editorId,{id:'next',text:'',reply:'done',status:'completed'});
  const completed=(await f.board.history(3,undefined,false)).rows[0];
  assert.equal(completed.events.at(-1)?.kind,'completed');
  assert.equal(completed.events.filter(e=>e.kind==='completed').length,3);
});

test('day history combines yesterday with live activity and shares sourced project summaries across tabs',async t=>{
  let calls=0,fail=false;
  const runtime=Object.assign(new EventEmitter(),{isRunning:()=>false,summarizeActivity:async(_cwd:string,prompt:string)=>{
    calls++;
    assert.deepEqual(JSON.parse(prompt).map((evidence:any)=>evidence.title).sort(),['Finished A','Finished B']);
    return fail?null:[{text:'Two tasks completed.',evidence:[1,2]}];
  }});
  const f=workbenchFixture(t,runtime);
  const date=new Date();date.setHours(0,0,0,0);
  const yesterday=Number(date)-3_600_000;
  for(const [id,title] of [['old-a','Finished A'],['old-b','Finished B']]){
    f.chat(id,title);f.bind(id);
    f.oldEditor.push({id,at:yesterday,turn:{id:'round-'+id,text:'',reply:'Offline checks passed',status:'completed'}});
  }
  f.chat('editor-a','Working now');f.bind('editor-a');
  f.emit('editor-a',{id:'live',text:'',reply:'',status:'running'});
  assert.equal((await f.board.history(1,undefined,false)).rows.length,1);
  assert.equal((await f.board.history(7,undefined,false)).rows.length,3);
  assert.equal(calls,0);
  const waitForUpdate=async()=>{
    let version:number|undefined;
    const update=Promise.withResolvers<void>();
    const deadline=setTimeout(()=>update.reject(new Error('Summary update was not published')),4500);
    const stop=f.board.subscribe(frame=>{
      if(version===undefined)version=frame.summaryRevision;
      else if(frame.summaryRevision!==version){clearTimeout(deadline);update.resolve();}
    });
    await tick();
    t.after(()=>{clearTimeout(deadline);stop();});
    return {updated:update.promise,stop};
  };
  const first=await waitForUpdate();
  const pending=await Promise.all([f.board.history(7),f.board.history(7)]);
  assert.deepEqual(pending.map(frame=>frame.summaries.p?.status),['pending','pending']);
  await first.updated;
  first.stop();
  assert.equal(calls,1);
  const stored=await f.board.history(7);
  assert.equal(stored.summaries.p.text,'Two tasks completed.');
  assert.equal(stored.summaries.p.sources.length,2);
  assert.equal(stored.summaries.p.sources[0].at,yesterday);
  fail=true;
  const second=await waitForUpdate();
  await f.board.history(7,{projectId:'p'});
  await second.updated;
  second.stop();
  assert.equal(calls,2);
  assert.deepEqual((await f.board.history(7)).summaries.p,{...stored.summaries.p,status:'failed'});
  const hidden=f.bind('old-a');
  f.hidden.add(hidden);f.board.visibilityChanged(hidden);
  const changed=await f.board.history(7);
  assert.equal(changed.rows.length,2);
  assert.equal(changed.summaries.p.text,'');
});

test('sleep keeps verified Codex history alongside agy and refreshes on wake without a foreground request',async t=>{
  let awake=true,owner='one',scans=0,checks=0,fail=false,generations=0;
  const at=Date.now()-5*3600_000;
  const runtime=Object.assign(new EventEmitter(),{
    isRunning:()=>awake,currentConversationScope:()=>awake?'home':undefined,
    conversationAttentionAccount:async()=>{
      checks++;
      const identity=owner;
      return {scope:'home',identity,current:()=>awake&&identity===owner};
    },
    activityHistory:async()=>{
      scans++;
      if(fail)throw Error('temporary');
      return {complete:true,known:new Set(['persisted','scan']),rows:[{thread:{id:'scan',name:'scan-'+owner,cwd:'C:/synthetic'},
        turn:{id:'latest',status:'completed',startedAt:at-1000,completedAt:at}}]};
    },
    summarizeActivity:async()=>{generations++;return null;},
  });
  const f=workbenchFixture(t,runtime),frames:ActivityFrame[]=[];
  const journal=new WorkbenchHistory(f.db,Date.now());
  journal.record({access:{scope:'native:home',account:'one'},row:{id:'native:persisted',threadId:'persisted',turnId:'old',
    title:'record',agent:'codex',projectId:'p',startedAt:at-1000,updatedAt:at,state:'completed',events:[{at,state:'completed',kind:'completed'}]}});
  f.chat('agy','local');f.bind('agy');
  f.oldEditor.push({id:'agy',at,turn:{id:'a',text:'',reply:'',status:'completed'}});
  const read=()=>f.board.history(3,undefined,false);
  const titles=async()=>(await read()).rows.map(row=>row.title).sort();
  const subscribe=()=>f.board.subscribe(frame=>frames.push(frame));
  const stop=subscribe();
  await read();await tick();
  const expected=['local','record','scan-one'];
  assert.deepEqual(await titles(),expected);
  const before=frames.at(-1)!;
  stop();
  awake=false;runtime.emit('nativeAccountContextEnded');
  t.after(subscribe());await tick();
  assert.equal(frames.at(-1)?.nativeOffline,true);
  assert.equal(frames.at(-1)?.visibilityRevision,before.visibilityRevision);
  assert.equal((await read()).nativeStale,true);
  assert.deepEqual(await titles(),expected);
  const resting=await f.board.history(7);
  assert.equal(resting.rows.length,3);
  assert.equal(resting.limitedByStartOnly,false);
  assert.deepEqual(Object.keys(resting.summaries),[]);
  assert.deepEqual([scans,checks,generations],[1,1,0]);
  runtime.emit('nativeAccountContextStarted');
  assert.deepEqual(await titles(),expected);
  const prior=frames.at(-1)!;
  awake=true;fail=true;runtime.emit('nativeAccountContextReady');
  // The native peer announces the existing login while the first account/read is in flight.
  runtime.emit('accountChanged',{method:'account/updated'});
  assert.equal(frames.at(-1)?.visibilityRevision,before.visibilityRevision);
  await tick();
  assert.equal(frames.at(-1)?.nativeOffline,false);
  assert.notEqual(frames.at(-1)?.summaryRevision,prior.summaryRevision);
  assert.deepEqual(await titles(),expected);
  await tick();
  fail=false;
  assert.deepEqual(await titles(),expected);
  await tick();
  assert.equal(scans,3);
  assert.equal((await read()).nativeStale,false);
  runtime.emit('nativeThreadVisibilityChanged','scan');
  awake=false;runtime.emit('nativeAccountContextEnded');
  assert.deepEqual(await titles(),['local','record']);
  owner='two';runtime.emit('nativeAccountContextStarted');awake=true;runtime.emit('nativeAccountContextReady');
  await tick();
  assert.deepEqual(await titles(),['local']);
  await tick();
  assert.deepEqual(await titles(),['local','scan-two']);
  awake=false;runtime.emit('accountChanged',{method:'account/updated',signedOut:true});
  assert.deepEqual(await titles(),['local']);
});

test('partial reads keep only listed Codex threads until a complete replacement arrives',async t=>{
  const at=Date.now()-3600_000;
  const entry=(id:string)=>({thread:{id,cwd:'C:/synthetic'},turn:{id:'last',status:'completed',completedAt:at}});
  let result={complete:true,known:new Set(['kept','excluded']),rows:[entry('kept'),entry('excluded')]};
  const runtime=Object.assign(new EventEmitter(),{isRunning:()=>true,currentConversationScope:()=>'home',
    conversationAttentionAccount:async()=>({scope:'home',identity:'same',current:()=>true}),
    activityHistory:async()=>result});
  const {board}=workbenchFixture(t,runtime);
  const read=async()=>(await board.history(3,undefined,false)).rows.map(row=>row.threadId).sort();
  await read();await tick();
  assert.deepEqual(await read(),['excluded','kept']);
  result={complete:false,known:new Set(['kept']),rows:[]};
  runtime.emit('nativeAccountContextEnded');
  await read();await tick();
  assert.deepEqual(await read(),['kept']);
  result={complete:true,known:new Set(),rows:[]};
  runtime.emit('nativeAccountContextEnded');
  await read();await tick();
  assert.deepEqual(await read(),[]);
});

test('a late native history response cannot bring back a revoked thread',async t=>{
  let finish!:()=>void;
  const pending=new Promise<void>(resolve=>{finish=resolve;});
  let scans=0;
  const runtime=Object.assign(new EventEmitter(),{isRunning:()=>true,currentConversationScope:()=>'home',
    conversationAttentionAccount:async()=>({scope:'home',identity:'same',current:()=>true}),
    activityHistory:async()=>{
      if(++scans===2)await pending;
      return {complete:true,known:new Set(['gone']),rows:[{thread:{id:'gone',cwd:'C:/synthetic'},
        turn:{id:'last',status:'completed',completedAt:Date.now()-3600_000}}]};
    }});
  const {board}=workbenchFixture(t,runtime);
  await board.history(3,undefined,false);await tick();
  assert.equal((await board.history(7,undefined,false)).rows.length,1);
  assert.equal(scans,2);
  runtime.emit('nativeThreadVisibilityChanged','gone');
  finish();await tick();
  assert.deepEqual((await board.history(7,undefined,false)).rows,[]);
});

test('native backfill and prior native activity stay inside the verified account after reconnect',async t=>{
  let identity='owner-a';
  const current=()=>identity;
  const before=Date.now()-86_400_000;
  const headers=new Map<string,any>();
  const runtime=Object.assign(new EventEmitter(),{isRunning:()=>true,currentConversationScope:()=>'native-home',
    activityHeader:(id:string)=>headers.get(id),
    conversationAttentionAccount:async()=>{const captured=current();return {scope:'native-home',identity:captured,current:()=>current()===captured};},
    activityHistory:async(_before:number,proof:{identity:string})=>{
      const id='thread-'+proof.identity;
      return {complete:true,known:new Set([id]),rows:[{thread:{id,name:proof.identity,cwd:'C:/synthetic'},
        turn:{id:'round-'+id,status:'completed',startedAt:before-1500,completedAt:before}}]};
    }});
  const {board}=workbenchFixture(t,runtime);
  await board.history(7,undefined,false);
  await tick();
  assert.deepEqual((await board.history(7,undefined,false)).rows.map(row=>row.title),['owner-a']);
  headers.set('old-live',{scope:'native-home',phase:'RUNNING',turnId:'live-turn',title:'owner-a live',visibility:'user',cwd:'C:/synthetic'});
  runtime.emit('change',{kind:'turn',threadId:'old-live',patch:{turn:{id:'live-turn',status:'inProgress'}}});
  assert.ok((await board.history(7,undefined,false)).rows.some(row=>row.title==='owner-a live'));
  identity='owner-b';runtime.emit('accountChanged',{method:'account/updated'});
  assert.deepEqual((await board.history(7,undefined,false)).rows,[]);
  await tick();
  headers.set('old-live',{...headers.get('old-live'),phase:'IDLE',turnId:undefined});
  runtime.emit('change',{kind:'turn',threadId:'old-live',patch:{turn:{id:'live-turn',status:'completed'}}});
  assert.deepEqual((await board.history(7,undefined,false)).rows.map(row=>row.title),['owner-b']);
});
