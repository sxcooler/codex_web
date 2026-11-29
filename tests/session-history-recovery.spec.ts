import {test,expect,type Page} from '@playwright/test';
test.beforeEach(async({page})=>{const errors:string[]=[];page.on('pageerror',error=>errors.push(error.message));(page as any).historyErrors=errors;});
test.afterEach(async({page})=>{expect((page as any).historyErrors).toEqual([]);});

type HistoryTurn={id:string;status:string;items:({id:string;type:string}&Record<string,any>)[];error?:{message:string}};
type Timeline={epoch:string;turns:HistoryTurn[];sequence?:number;revision?:number};

async function resync(page:Page){
 await page.evaluate(()=>(window as any).sources.findLast((stream:any)=>!stream.closed&&stream.url.startsWith('/api/sessions/')).dispatchEvent(new MessageEvent('resync',{data:'{}'})));
}

async function settleTimeline(page:Page){
 await page.evaluate(async()=>{
  await document.fonts.ready;
  await new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())));
 });
}

async function setup(page:Page,notificationTurn?:'generic'|'older',timeline?:Timeline){
 const overload={message:'Selected model is at capacity. Please try a different model.',codexErrorInfo:'serverOverloaded'};
 let snapshotReads=0,historyReads:string[]=[],writes:string[]=[],holdSnapshot=false,holdHistory=false,fresh=false;
 let finishSnapshot=()=>{},finishHistory=()=>{};
 const message=(id:string,text:string)=>({id,type:'agentMessage',phase:'final_answer',text});
 const turns=()=>[{id:'recent',status:'failed',error:overload,items:[{id:'think',type:'reasoning',summary:['thinking'],content:[]},message('latest',fresh?'新快照正文':'最新正文')]},{id:'generic',status:'failed',error:{message:'Other failure',codexErrorInfo:'internalServerError'},items:[{id:'generic-tool',type:'reasoning',summary:[],content:[]}]}];
 await page.addInitScript(()=>{(window as any).sources=[];window.EventSource=class extends EventTarget{
   static CONNECTING=0;static CLOSED=2;
   readyState=1;closed=false;url:string;onerror?:()=>void;
   constructor(url:string){super();this.url=url;(window as any).sources.push(this);queueMicrotask(()=>this.dispatchEvent(new Event('ready')));}
   close(){this.closed=true;this.readyState=2;}
   breakConnection(){this.readyState=0;this.onerror?.();}
 } as any;});
 await page.route('**/api/**',async route=>{
  const request=route.request(),url=new URL(request.url()),path=url.pathname;if(request.method()==='POST'&&path.startsWith('/api/sessions/'))writes.push(path);
  let data:any={};
  if(path==='/api/auth/session'||path==='/api/auth/renew')data={authenticated:true,csrfToken:'test'};
  else if(path==='/api/projects')data={projects:[]};
  else if(path==='/api/project-catalog')data={state:'ready',projects:[],workspaces:[]};
  else if(path==='/api/sessions')data={data:[{id:'history',name:'分页测试'}],nextCursor:null};
  else if(path==='/api/models')data={data:[]};
  else if(path==='/api/last-task-settings')data={revision:0,lastUsed:null};
  else if(path==='/api/permission-modes')data={modes:[],current:'ask'};
  else if(path.endsWith('/status'))data={resync:false};
  else if(path==='/api/sessions/history'){
   snapshotReads++;if(holdSnapshot)await new Promise<void>(resolve=>{finishSnapshot=resolve;});
   const epoch=timeline?.epoch??'history-epoch',recent=timeline?timeline.turns.slice(-3):turns();
   const active=recent.find(turn=>turn.status==='inProgress');
   data={thread:{id:'history',name:'分页测试',cwd:'C:/project',turns:recent},epoch,revision:timeline?.revision??0,syncCursor:epoch+':'+(timeline?.sequence??0),phase:active?'RUNNING':'IDLE',activeTurnId:active?.id??null,pending:[],history:{nextCursor:timeline&&timeline.turns.length<=3?null:recent[0].id},error:timeline?undefined:overload};
  }else if(path.endsWith('/history')){
   const cursor=url.searchParams.get('before')!;historyReads.push(cursor);if(holdHistory)await new Promise<void>(resolve=>{finishHistory=resolve;});
   if(timeline){
    const end=timeline.turns.findIndex(turn=>turn.id===cursor);expect(end).toBeGreaterThanOrEqual(0);
    const start=Math.max(0,end-20);data={turns:timeline.turns.slice(start,end),nextCursor:start?timeline.turns[start].id:null};
   }else data={turns:[{id:cursor==='recent'?'older':'oldest',status:notificationTurn==='older'?'failed':'completed',error:notificationTurn==='older'?{message:'Paged failure'}:undefined,items:[message(cursor+'-message',cursor==='recent'?'更早正文':'最早正文')]}],nextCursor:cursor==='recent'?'older':null};
  }
  await route.fulfill({json:data}).catch(()=>{});
 });
 await page.goto('/sessions/history'+(notificationTurn?'?notification=1&kind=failed&turnId='+notificationTurn:''));
 const initialItem=timeline?.turns.at(-1)!.items[0];
 await expect(page.getByText(initialItem?.text??initialItem?.content?.[0]?.text??'最新正文',{exact:true})).toBeVisible();
 return {get snapshotReads(){return snapshotReads;},historyReads,writes,set holdSnapshot(v:boolean){holdSnapshot=v;},set holdHistory(v:boolean){holdHistory=v;},set fresh(v:boolean){fresh=v;},finishSnapshot:()=>finishSnapshot(),finishHistory:()=>finishHistory()};
}

test('overload explains a past interruption without relabeling other failures',async({page})=>{
 await setup(page);
 await expect(page.locator('.execution-process .execution-status')).toHaveCount(0);
 await expect(page.locator('#turn-outcome-recent')).toContainText('模型服务过载，本轮曾中断');
 await expect(page.locator('#turn-outcome-generic')).toContainText('Other failure');
 await expect(page.locator('.turn-outcome')).toHaveCount(2);
 await expect(page.locator('.timeline .notice.error').filter({hasText:'模型服务过载，本轮曾中断'})).toHaveCount(1);
});

test('one click during foreground snapshot loading queues the history request',async({page})=>{
 const state=await setup(page);state.holdSnapshot=true;
 await resync(page);await expect.poll(()=>state.snapshotReads).toBe(2);
 const button=page.getByRole('button',{name:'加载更早消息',exact:true});await expect(button).toBeEnabled();await button.click();
 await expect(page.getByRole('button',{name:'正在加载更早消息…'})).toBeDisabled();expect(state.historyReads).toEqual([]);
 state.holdSnapshot=false;state.finishSnapshot();await expect(page.getByText('更早正文',{exact:true})).toBeVisible();expect(state.historyReads).toEqual(['recent']);expect(state.writes).toEqual([]);
});

test('loaded pages and exhausted cursor survive foreground and stream resync',async({page},info)=>{
 const state=await setup(page);
 await page.getByRole('button',{name:'加载更早消息',exact:true}).click();await expect(page.getByText('更早正文',{exact:true})).toBeVisible();
 await page.getByRole('button',{name:'加载更早消息',exact:true}).click();await expect(page.getByText('最早正文',{exact:true})).toBeVisible();await expect(page.locator('.history-loader')).toHaveCount(0);
 state.fresh=true;await resync(page);await expect(page.getByText('新快照正文',{exact:true})).toBeVisible();
 await expect(page.getByText('最早正文',{exact:true})).toBeVisible();await expect(page.locator('.history-loader')).toHaveCount(0);
 const previous=state.snapshotReads;await page.evaluate(()=>{(window as any).sources.findLast((s:any)=>!s.closed).dispatchEvent(new MessageEvent('resync',{data:JSON.stringify({id:'history-epoch:1'})}));});await expect.poll(()=>state.snapshotReads).toBeGreaterThan(previous);
 await expect(page.getByText('最早正文',{exact:true})).toBeVisible();await expect(page.locator('.history-loader')).toHaveCount(0);expect(state.historyReads).toEqual(['recent','older']);expect(state.writes).toEqual([]);
 await page.screenshot({path:info.outputPath('history-expanded-desktop.png')});
 await page.setViewportSize({width:390,height:844});await expect(page.getByText('最早正文',{exact:true})).toBeVisible();expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);await page.screenshot({path:info.outputPath('history-expanded-mobile.png')});
});

for(const trigger of ['return','scroll'] as const)test('expanded long conversation survives '+trigger,async({page},info)=>{
 let releaseMarkdown=()=>{},markdownRequested=false;
 if(trigger==='scroll'){
  const pendingMarkdown=new Promise<void>(resolve=>{releaseMarkdown=resolve;});
  await page.route(/\/(?:Markdown\.tsx|Markdown-[\w-]+\.js)(?:\?.*)?$/,async route=>{
   markdownRequested=true;
   await pendingMarkdown;
   await route.continue();
  });
 }
 const makeTurn=(n:number)=>({id:'t'+n,status:'completed',items:[{id:'m'+n,type:'agentMessage',phase:'final_answer',text:'Message '+n}]});
 const ledger={epoch:'first',turns:Array.from({length:30},(_,i)=>makeTurn(i+1))};
 const state=await setup(page,undefined,ledger);
 const timeline=page.locator('.timeline'),rows=timeline.locator('[data-turn-id]'),more=timeline.locator('.history-loader button');
 const ids=()=>rows.evaluateAll(nodes=>nodes.map(node=>node.getAttribute('data-turn-id')));
 const position=()=>timeline.evaluate(el=>el.scrollTop);
 const atBottom=()=>timeline.evaluate(el=>el.scrollHeight-el.clientHeight-el.scrollTop<2);
 await more.click();await expect(rows).toHaveCount(23);
 if(trigger==='return'){await more.click();await expect(rows).toHaveCount(30);}
 const previous=await ids();
 await rows.nth(8).evaluate(el=>el.scrollIntoView({block:'center'}));await expect.poll(position).toBeGreaterThan(10);
 const top=await position(),readsBefore=state.historyReads.slice();
 if(trigger==='return'){
  await page.evaluate(()=>window.dispatchEvent(new Event('pagehide')));
  await expect.poll(()=>page.evaluate(()=>(window as any).sources.every((s:any)=>s.closed))).toBe(true);
  ledger.epoch='replacement';ledger.turns[0].items[0].text='Rewritten history must stay out of the cached prefix';
  await page.evaluate(()=>window.dispatchEvent(new Event('pageshow')));
  await expect.poll(()=>page.evaluate(()=>(window as any).sources.some((s:any)=>!s.closed&&s.url.includes('/sessions/history/events')))).toBe(true);
 }else{
  const box=await timeline.boundingBox();await page.mouse.move(box!.x+box!.width/2,box!.y+box!.height/2);
  await page.mouse.wheel(0,10000);await expect.poll(atBottom).toBe(true);
  await settleTimeline(page);
  expect(await ids()).toEqual(previous);expect(state.historyReads).toEqual(readsBefore);expect(state.snapshotReads).toBe(1);
  expect(markdownRequested).toBe(true);
  await timeline.evaluate(el=>{
   const observer=new MutationObserver(()=>{
    if(!el.querySelector('.message-actions'))return;
    observer.disconnect();
    // Flush the expanded transcript before the next ResizeObserver delivery.
    void el.scrollTop;
   });
   observer.observe(el,{childList:true,subtree:true});
  });
  releaseMarkdown();
  await expect(timeline.getByRole('button',{name:'复制 Markdown',exact:true}).last()).toBeVisible();
  await settleTimeline(page);
  await expect.poll(atBottom).toBe(true);
  ledger.turns.push(...Array.from({length:5},(_,i)=>makeTurn(i+31)));
 }
 await resync(page);
 await expect.poll(()=>state.snapshotReads).toBe(2);
 if(trigger==='return'){
  await expect.poll(()=>page.evaluate(()=>(window as any).sources.findLast((s:any)=>!s.closed).url)).toContain('cursor=replacement%3A0');
  await expect(page.getByText('Message 1',{exact:true})).toHaveCount(1);
  expect(await ids()).toEqual(previous);await expect(more).toHaveCount(0);
  expect(Math.abs(await position()-top)).toBeLessThanOrEqual(2);
  expect(state.historyReads).toEqual(readsBefore);
 }else{
  await expect(rows.last()).toHaveAttribute('data-turn-id','t35');
  expect(await ids()).toEqual([...previous,'t31','t32','t33','t34','t35']);
  expect(state.historyReads.slice(readsBefore.length)).toEqual(['t33']);
  await expect.poll(atBottom).toBe(true);
  await page.screenshot({path:info.outputPath('history-scroll-bottom.png')});
  const bottomTop=await position();
  await page.mouse.wheel(0,-900);
  await expect.poll(position).toBeLessThan(bottomTop-300);
  await settleTimeline(page);
  const readingTop=await position();
  ledger.turns.push(makeTurn(36));
  await resync(page);
  await expect(rows.last()).toHaveAttribute('data-turn-id','t36');
  await settleTimeline(page);
  expect(Math.abs(await position()-readingTop)).toBeLessThanOrEqual(2);
  expect(state.historyReads.slice(readsBefore.length)).toEqual(['t33']);
  await page.screenshot({path:info.outputPath('history-scroll-reading.png')});
  await more.scrollIntoViewIfNeeded();await more.focus();await expect(more).toBeFocused();await page.keyboard.press('Enter');
  await expect(rows.first()).toHaveAttribute('data-turn-id','t1');await expect(rows).toHaveCount(36);await expect(more).toHaveCount(0);
 }
 expect(state.writes).toEqual([]);await page.screenshot({path:info.outputPath('history-'+trigger+'.png')});
});

for(const outcome of ['completed','failed','interrupted'] as const)test('one long turn replays steering and preserves manual process details after '+outcome,async({page},info)=>{
 const narrow=outcome==='interrupted';
 if(narrow){
  await page.setViewportSize({width:390,height:844});
  await page.addInitScript(()=>localStorage.setItem('codex-web:locale:v1','en'));
 }
 const user=(id:string,text:string)=>({id,type:'userMessage',content:[{type:'text',text}]});
 const reason=(id:string,text:string)=>({id,type:'reasoning',summary:[text],content:[]});
 const response=(text:string)=>({id:'answer',type:'agentMessage',phase:'final_answer',text});
 const turn:HistoryTurn={id:'long-turn',status:'inProgress',items:[user('first','Initial task'),reason('first-process','First work detail')]};
 const ledger:Timeline={epoch:'first',sequence:101,revision:4,turns:[
  ...Array.from({length:29},(_,i)=>({id:'t'+(i+1),status:'completed',items:[{id:'m'+i,type:'agentMessage',phase:'final_answer',text:'History message '+(i+1)}]})),turn,
 ]};
 const state=await setup(page,undefined,ledger);
 const timeline=page.locator('.timeline'),older=timeline.locator('[data-turn-id="t15"]');
 const active=timeline.locator('[data-turn-id="long-turn"]'),processes=active.locator('.execution-process');
 const firstSummary=processes.first().locator('summary').first();
 await expect(page.locator('html')).toHaveAttribute('lang',narrow?'en':'zh-CN');
 await expect(processes.first()).toHaveAttribute('open','');
 await firstSummary.focus();
 await expect(firstSummary).toBeFocused();
 await page.keyboard.press('Enter');
 await expect(processes.first()).not.toHaveAttribute('open','');
 await page.keyboard.press('Enter');
 await expect(processes.first()).toHaveAttribute('open','');
 await page.screenshot({path:info.outputPath('active-keyboard.png')});
 await page.getByRole('button',{name:narrow?'Load earlier messages':'加载更早消息',exact:true}).click();
 await older.evaluate(el=>{el.scrollIntoView({block:'center'});(window as any).historyAnchor=el;});
 await settleTimeline(page);
 await active.evaluate(el=>{(window as any).activeTurnElement=el;});
 const anchorTop=await older.evaluate(el=>el.getBoundingClientRect().top);
 const readsBefore=state.historyReads.slice();
 const latestStream=()=>page.evaluate(()=>(window as any).sources.findLast((stream:any)=>!stream.closed&&stream.url.startsWith('/api/sessions/'))?.url);
 const frame=(sequence:number,revision:number,patch:object)=>({id:'first:'+sequence,revision,threadId:'history',patch});
 const steer1=user('steer-1','First steering message'),steer2=user('steer-2','Second steering message');
 const newProcess=reason('second-process','Second work detail');
 const item=(value:object)=>({item:{turnId:turn.id,item:value,completed:true}});
 const overlap=frame(111,10,{delta:{turnId:turn.id,itemId:'answer',field:'text',offset:4,text:'ial reply'}});
 await page.evaluate(()=>window.dispatchEvent(new Event('pagehide')));
 await expect.poll(latestStream).toBeUndefined();
 await page.evaluate(()=>window.dispatchEvent(new Event('pageshow')));
 await expect.poll(latestStream).toContain('cursor=first%3A101');
 const frames=[
   frame(104,5,item(steer1)),frame(105,6,item(newProcess)),frame(107,7,item(steer2)),
   frame(109,8,{item:{turnId:turn.id,item:response('Partial'),completed:false}}),
   frame(110,9,{delta:{turnId:turn.id,itemId:'answer',field:'text',offset:7,text:' reply'}}),overlap,overlap,
 ];
 await page.evaluate(events=>{
  const stream=(window as any).sources.findLast((s:any)=>!s.closed&&s.url.startsWith('/api/sessions/'));
  for(const data of events)stream.dispatchEvent(new MessageEvent('change',{data:JSON.stringify(data),lastEventId:data.id}));
 },frames);
 await expect(active.getByText('First steering message',{exact:true})).toHaveCount(1);
 await expect(active.getByText('Second steering message',{exact:true})).toHaveCount(1);
 await expect(active.getByText('Partial reply',{exact:true})).toHaveCount(1);
 await expect(processes.nth(1)).toHaveAttribute('open','');
 expect(state.snapshotReads).toBe(1);expect(state.historyReads).toEqual(readsBefore);
 expect(await older.evaluate(el=>el===(window as any).historyAnchor)).toBe(true);
 expect(Math.abs(await older.evaluate(el=>el.getBoundingClientRect().top)-anchorTop)).toBeLessThanOrEqual(2);

 // Do not hand the native EventSource retry an event ID the reducer rejected.
 state.holdSnapshot=true;
 await page.evaluate(data=>{
  const stream=(window as any).sources.findLast((s:any)=>!s.closed&&s.url.startsWith('/api/sessions/'));
  (window as any).brokenSource=stream;
  stream.dispatchEvent(new MessageEvent('change',{data:JSON.stringify(data),lastEventId:data.id}));
  stream.breakConnection();
 },outcome==='failed'?frame(120,11,{
  turn:{id:'unexpected-active',status:'inProgress',items:[user('unexpected','Rejected second active turn')]},
  state:{phase:'RUNNING',activeTurnId:'unexpected-active'},
 }):frame(120,12,item(response('Lost intermediate change'))));
 await expect.poll(()=>state.snapshotReads).toBe(2);
 await expect(timeline.locator('[data-turn-id="unexpected-active"]')).toHaveCount(0);
 await expect.poll(latestStream).toContain('cursor=first%3A111');
 await page.evaluate(data=>{
  const old=(window as any).brokenSource;
  old.dispatchEvent(new MessageEvent('change',{data:JSON.stringify(data),lastEventId:data.id}));
 },frame(121,11,item(user('stale-stream','Stale stream message'))));
 ledger.epoch='replacement';ledger.sequence=5;ledger.revision=2;
 turn.status=outcome;
 turn.items.push(steer1,newProcess,steer2,response('Native terminal reply'));
 if(outcome!=='completed')turn.error={message:'Native '+outcome+' explanation'};
 state.holdSnapshot=false;
 state.finishSnapshot();
 await expect(active.getByText('Native terminal reply',{exact:true})).toHaveCount(1);
 await expect(active.getByText('Stale stream message',{exact:true})).toHaveCount(0);
 await expect(processes.first()).toHaveAttribute('open','');
 await expect(processes.nth(1)).not.toHaveAttribute('open','');
 if(turn.error)await expect(active.getByText(turn.error.message,{exact:true})).toHaveCount(1);
 await expect.poll(latestStream).toContain('cursor=replacement%3A5');
 expect(state.historyReads).toEqual(readsBefore);
 expect(await active.evaluate(el=>el===(window as any).activeTurnElement)).toBe(true);
 expect(Math.abs(await older.evaluate(el=>el.getBoundingClientRect().top)-anchorTop)).toBeLessThanOrEqual(2);
 expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
 await active.evaluate(el=>el.closest('.timeline')!.scrollTo(0,100000));
 await page.screenshot({path:info.outputPath('terminal-details.png')});
 expect(state.writes).toEqual([]);
});

test('a foreground refresh waits for an in-flight history page instead of aborting it',async({page})=>{
 const state=await setup(page);state.holdHistory=true;await page.getByRole('button',{name:'加载更早消息',exact:true}).click();await expect.poll(()=>state.historyReads.length).toBe(1);
 await resync(page);await page.waitForTimeout(300);expect(state.snapshotReads).toBe(1);
 state.holdHistory=false;state.finishHistory();await expect(page.getByText('更早正文',{exact:true})).toBeVisible();await expect.poll(()=>state.snapshotReads).toBe(2);await expect(page.getByText('更早正文',{exact:true})).toBeVisible();expect(state.historyReads).toEqual(['recent']);expect(state.writes).toEqual([]);
});

test('leaving while history is queued does not load the abandoned conversation',async({page})=>{
 const state=await setup(page);state.holdSnapshot=true;await resync(page);await expect.poll(()=>state.snapshotReads).toBe(2);
 await page.getByRole('button',{name:'加载更早消息',exact:true}).click();await expect(page.getByRole('button',{name:'正在加载更早消息…'})).toBeDisabled();
 await page.goto('/');state.holdSnapshot=false;state.finishSnapshot();await expect(page.getByLabel('任务',{exact:true})).toBeVisible();expect(state.historyReads).toEqual([]);expect(state.writes).toEqual([]);
});

for(const target of ['generic','older'] as const)test('failed notification locates the result card '+target,async({page})=>{
 const state=await setup(page,target);const card=page.locator('#turn-outcome-'+target);
 await expect(card).toBeFocused();await expect(card).toHaveClass(/notification-target/);
 expect(state.historyReads).toEqual(target==='older'?['recent']:[]);expect(state.writes).toEqual([]);
});
