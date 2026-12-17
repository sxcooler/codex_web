import {test,expect,type Page} from '@playwright/test';
test.use({launchOptions:{ignoreDefaultArgs:['--hide-scrollbars']}});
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

async function scrollUp(page:Page){
 const timeline=page.locator('.timeline');
 const box=await timeline.boundingBox();
 await page.mouse.move(box!.x+box!.width/2,box!.y+Math.min(100,box!.height/2));
 await page.mouse.wheel(0,-100000);
}

async function setup(page:Page,notificationTurn?:'generic'|'older',timeline?:Timeline){
 const overload={message:'Selected model is at capacity. Please try a different model.',codexErrorInfo:'serverOverloaded'};
 let snapshotReads=0,historyReads:string[]=[],writes:string[]=[],holdSnapshot=false,holdHistory=false,historyFailures=0,fresh=false;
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
  else if(path==='/api/sessions')data={data:[{id:'history',name:'分页测试'},{id:'other',name:'Separate conversation'}],nextCursor:null};
  else if(path==='/api/models')data={data:[]};
  else if(path==='/api/last-task-settings')data={revision:0,lastUsed:null};
  else if(path==='/api/permission-modes')data={modes:[],current:'ask'};
  else if(path.endsWith('/status'))data={resync:false};
  else if(path==='/api/sessions/history'){
   snapshotReads++;if(holdSnapshot)await new Promise<void>(resolve=>{finishSnapshot=resolve;});
   const epoch=timeline?.epoch??'history-epoch',recent=timeline?timeline.turns.slice(-3):turns();
   const active=recent.find(turn=>turn.status==='inProgress');
   data={thread:{id:'history',name:'分页测试',cwd:'C:/project',turns:recent},epoch,revision:timeline?.revision??0,syncCursor:epoch+':'+(timeline?.sequence??0),phase:active?'RUNNING':'IDLE',activeTurnId:active?.id??null,pending:[],history:{nextCursor:timeline&&timeline.turns.length<=3?null:recent[0].id},error:timeline?undefined:overload};
  }else if(path==='/api/sessions/other')data={thread:{id:'other',name:'Separate conversation',turns:[{id:'other-turn',status:'completed',items:[message('other-message','Separate body')]}]},epoch:'other',revision:0,syncCursor:'other:0',phase:'IDLE',pending:[],history:{nextCursor:null}};
  else if(path==='/api/sessions/history/history'){
   const cursor=url.searchParams.get('before')!;historyReads.push(cursor);if(holdHistory)await new Promise<void>(resolve=>{finishHistory=resolve;});
   if(historyFailures>0){historyFailures--;await route.fulfill({status:503,json:{error:'Fixture history failure'}}).catch(()=>{});return;}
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
 return {get snapshotReads(){return snapshotReads;},historyReads,writes,set holdSnapshot(v:boolean){holdSnapshot=v;},set holdHistory(v:boolean){holdHistory=v;},set historyFailures(v:number){historyFailures=v;},set fresh(v:boolean){fresh=v;},finishSnapshot:()=>finishSnapshot(),finishHistory:()=>finishHistory()};
}

test('a quiet tab return displays the last applied text and resumes from its cursor',async({page})=>{
 const ledger={epoch:'quiet',turns:[{id:'turn',status:'inProgress',items:[{id:'answer',type:'agentMessage',text:'正在回复'}]}]};
 const state=await setup(page,undefined,ledger);
 await page.waitForFunction(()=>(window as any).sources.some((s:any)=>!s.closed&&s.url.includes('/history/events')));
 await page.evaluate(()=>{
   const source=(window as any).sources.findLast((s:any)=>!s.closed&&s.url.includes('/history/events'));
   const update={kind:'delta',id:'quiet:1',threadId:'history',revision:1,patch:{delta:{turnId:'turn',itemId:'answer',field:'text',offset:4,text:'的尾段'}}};
   source.dispatchEvent(new MessageEvent('change',{lastEventId:update.id,data:JSON.stringify(update)}));
   Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});
   document.dispatchEvent(new Event('visibilitychange'));
 });
 await page.evaluate(()=>{
   Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'});
   document.dispatchEvent(new Event('visibilitychange'));
 });
 await expect(page.getByText('正在回复的尾段',{exact:true})).toBeVisible();
 expect(await page.evaluate(()=>new URL((window as any).sources.at(-1).url,location.origin).searchParams.get('cursor'))).toBe('quiet:1');
 expect(state.snapshotReads).toBe(1);
});

test('clicks on old stop and steer controls cannot write after their native turn finishes',async({page})=>{
 const ledger={epoch:'intent',turns:[{id:'turn',status:'inProgress',items:[{id:'answer',type:'agentMessage',text:'当前回复'}]}]};
 const state=await setup(page,undefined,ledger);
 const draft=page.locator('.composer textarea');
 await draft.fill('保留这条草稿');
 await expect(page.getByRole('button',{name:'中止',exact:true})).toBeEnabled();
 await page.evaluate(()=>{
   const source=(window as any).sources.findLast((s:any)=>!s.closed&&s.url.includes('/history/events'));
   const button=(label:string)=>[...document.querySelectorAll<HTMLButtonElement>('button')].find(item=>item.textContent===label)!;
   const stop=button('中止'),steer=button('插话');
   const change={id:'intent:1',kind:'turn',threadId:'history',revision:1,
     patch:{turn:{id:'turn',status:'completed'},state:{phase:'IDLE',activeTurnId:null,pending:[]}}};
   source.dispatchEvent(new MessageEvent('change',{lastEventId:change.id,data:JSON.stringify(change)}));
   stop.click();steer.click();
 });
 await expect(page.getByRole('button',{name:'中止',exact:true})).toHaveCount(0);
 await expect(draft).toHaveValue('保留这条草稿');expect(state.writes).toEqual([]);
});

test('a replaced approval and a signed-out page cannot submit their old controls',async({page})=>{
 const state=await setup(page,undefined,{epoch:'approvals',turns:[{id:'turn',status:'inProgress',items:[{id:'answer',type:'agentMessage',text:'等待确认'}]}]});
 const replace=(requestId:string,revision:number,clickOld:boolean)=>page.evaluate(({requestId,revision,clickOld})=>{
   const stream=(window as any).sources.findLast((s:any)=>!s.closed&&s.url.includes('/history/events'));
   const old=document.querySelector<HTMLButtonElement>('.approval .primary');
   const pending=[{requestId,method:'item/commandExecution/requestApproval',params:{reason:requestId,command:'example'}}];
   const change={id:'approvals:'+revision,threadId:'history',revision,kind:'state',patch:{state:{phase:'WAITING_APPROVAL',activeTurnId:'turn',pending}}};
   stream.dispatchEvent(new MessageEvent('change',{data:JSON.stringify(change),lastEventId:change.id}));
   if(clickOld)old!.click();
 },{requestId,revision,clickOld});
 const draft=page.locator('.composer textarea');
 await draft.fill('审批期间的草稿');
 await replace('old-request',1,false);
 await expect(page.locator('[data-request-id="old-request"] .primary')).toBeEnabled();
 await replace('current-request',2,true);
 await expect(page.locator('[data-request-id="current-request"] .primary')).toBeEnabled();
 expect(state.writes).toEqual([]);
 await expect(draft).toHaveValue('审批期间的草稿');
 await page.evaluate(()=>{
   const button=document.querySelector<HTMLButtonElement>('.approval .primary')!;
   window.dispatchEvent(new Event('auth-lost'));button.click();
 });
 await expect(page.locator('input[type=password]')).toBeVisible();
 expect(state.writes).toEqual([]);
});

for(const standard of [false,true])for(const narrow of [false,true])test(
 `return to latest follows new messages in ${standard?'standard':'native'} conversation at ${narrow?390:1440}px`,async({page},info)=>{
  await page.setViewportSize({width:narrow?390:1440,height:900});
  if(narrow)await page.addInitScript(()=>localStorage.setItem('codex-web:locale:v1','en'));
  const message=(n:number)=>`Reply ${n}\n\n`+'A paragraph in the conversation.\n\n'.repeat(16);
  const native={epoch:'jump',turns:[1,2,3].map(n=>({id:'jump-turn-'+n,status:'completed',items:[{id:'jump-item-'+n,type:'agentMessage',phase:'final_answer',text:message(n)}]}))};
  let latest=3;
  let update:()=>Promise<void>;
  if(standard){
   await page.addInitScript(()=>{
    window.EventSource=class extends EventTarget{
     constructor(url:string){super();if(url.includes('/agent-conversations/jump/'))(window as any).jumpStream=this;}
     close(){}
    } as any;
   });
   await page.route('**/api/**',async route=>{
    const path=new URL(route.request().url()).pathname;
    const data=path==='/api/auth/session'||path==='/api/auth/renew'?{authenticated:true,csrfToken:'test'}
     :path==='/api/agents'?{agents:[{id:'fixture',label:'Fixture Agent',available:true,view:'standard'}]}
     :path==='/api/agent-conversations/jump'?{
      id:'jump',title:'Return to latest fixture',agentId:'fixture',version:latest,model:'fixture-model',
      catalog:{models:[{id:'fixture-model',label:'Fixture model'}],defaultModel:'fixture-model'},
      turns:Array.from({length:latest},(_,i)=>({id:'jump-turn-'+(i+1),text:'Request '+(i+1),reply:message(i+1),status:'completed'})),
     }:path==='/api/sessions'?{data:[]}:path==='/api/projects'?{projects:[]}
     :path==='/api/project-catalog'?{state:'ready',projects:[],workspaces:[]}:{};
    await route.fulfill({json:data});
   });
   await page.goto('/agent-conversations/jump');
   update=async()=>{latest++;await page.evaluate(()=>(window as any).jumpStream.dispatchEvent(new Event('change')));};
  }else{
   await setup(page,undefined,native);
   update=async()=>{
    latest++;
    native.turns.at(-1)!.items.push({id:'jump-item-'+latest,type:'agentMessage',phase:'final_answer',text:message(latest)});
    await resync(page);
   };
  }
  const timeline=page.locator('.timeline'),composer=page.locator('.composer'),button=page.getByRole('button',{name:narrow?'Jump to latest':'回到最新消息',exact:true});
  const remaining=()=>timeline.evaluate(el=>el.scrollHeight-el.clientHeight-el.scrollTop);
  const position=()=>timeline.evaluate(el=>el.scrollTop);
  await expect(timeline.getByText('Reply 3',{exact:true})).toBeVisible();
  await expect.poll(remaining).toBeLessThanOrEqual(1);
  await expect(button).toHaveCount(0);
  const before=await composer.boundingBox();
  const bounds=(await timeline.boundingBox())!;
  await page.mouse.move(bounds.x+bounds.width/2,bounds.y+bounds.height/2);
  await page.mouse.wheel(0,-360);
  await expect(button).toBeVisible({timeout:3500});
  expect(await composer.boundingBox()).toEqual(before);
  const buttonBounds=(await button.boundingBox())!;
  expect(before!.y-buttonBounds.y-buttonBounds.height).toBeGreaterThanOrEqual(8);
  if(narrow){
   expect(buttonBounds.width).toBeGreaterThanOrEqual(44);
   expect(buttonBounds.height).toBeGreaterThanOrEqual(44);
  }
  const reading=await position();
  await update();
  await expect(timeline.getByText('Reply 4',{exact:true})).toBeVisible();
  await settleTimeline(page);
  expect(await position()).toBeCloseTo(reading,0);
  await expect(button).toBeVisible();
  if(narrow){
   await page.screenshot({path:info.outputPath('reading.png')});
   const touch=await page.context().newCDPSession(page);
   await touch.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:buttonBounds.x+buttonBounds.width/2,y:buttonBounds.y+buttonBounds.height/2}]});
   await touch.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
   await touch.detach();
  }else{
   await composer.locator('textarea').focus();
   for(let i=0;i<5&&!await button.evaluate(el=>el===document.activeElement);i++)await page.keyboard.press('Shift+Tab');
   await expect(button).toBeFocused();
   await page.screenshot({path:info.outputPath('keyboard-focus.png')});
   await page.keyboard.press('Enter');
   await expect(timeline).toBeFocused();
  }
  await expect.poll(remaining).toBeLessThanOrEqual(1);
  await expect(button).toHaveCount(0);
  await expect(composer.locator('textarea')).not.toBeFocused();
  await update();
  await expect(timeline.getByText('Reply 5',{exact:true})).toBeVisible();
  await expect.poll(remaining).toBeLessThanOrEqual(1);
  await expect(button).toHaveCount(0);
  if(narrow)await page.screenshot({path:info.outputPath('following.png')});
 });

test('returning to latest wins over an earlier history page in flight',async({page})=>{
 const turns=Array.from({length:4},(_,i)=>({
  id:'pending-turn-'+i,status:'completed',
  items:[{id:'pending-item-'+i,type:'agentMessage',phase:'final_answer',text:`Reply ${i}\n\n`+'A paragraph in the conversation.\n\n'.repeat(16)}],
 }));
 const state=await setup(page,undefined,{epoch:'pending-jump',turns});
 const timeline=page.locator('.timeline'),button=page.getByRole('button',{name:'回到最新消息',exact:true});
 state.holdHistory=true;
 await timeline.focus();
 await page.keyboard.press('Home');
 await expect.poll(()=>state.historyReads).toEqual(['pending-turn-1']);
 await button.click();
 state.finishHistory();
 await expect(timeline.locator('[data-turn-id="pending-turn-0"]')).toHaveCount(1);
 await settleTimeline(page);
 await expect.poll(()=>timeline.evaluate(el=>el.scrollHeight-el.clientHeight-el.scrollTop)).toBeLessThanOrEqual(1);
 await expect(button).toHaveCount(0);
});

for(const locale of ['zh-CN','en'] as const)for(const narrow of [false,true])test('short timeline starts on reader intent and retries only by button '+locale+' '+(narrow?390:1440),async({page},info)=>{
 const english=locale==='en';
 await page.setViewportSize({width:narrow?390:1440,height:1080});
 if(english)await page.addInitScript(()=>localStorage.setItem('codex-web:locale:v1','en'));
 const makeTurn=(n:number)=>({id:'t'+n,status:'completed',items:[{id:'m'+n,type:'agentMessage',phase:'final_answer',text:'Message '+n}]});
 const state=await setup(page,undefined,{epoch:'short',turns:Array.from({length:50},(_,i)=>makeTurn(i+1))});
 const timeline=page.locator('.timeline'),anchor=timeline.locator('[data-item-id="m48"]'),button=page.getByRole('button',{name:english?'Load earlier messages':'加载更早消息',exact:true});
 const relativeTop=()=>anchor.evaluate(el=>el.getBoundingClientRect().top-el.closest('.timeline')!.getBoundingClientRect().top);
 // This case starts from a fully rendered short page. The delayed Markdown case holds the import explicitly.
 await expect(timeline.locator('.markdown-message .message-actions')).toHaveCount(3);
 await settleTimeline(page);
 expect(await timeline.evaluate(el=>el.scrollHeight-el.clientHeight)).toBe(0);
 expect(state.historyReads).toEqual([]);await expect(button).toHaveCount(0);
 const top=await relativeTop();
 state.holdHistory=true;
 await timeline.focus();
 if(narrow)await page.keyboard.press('PageUp');else await scrollUp(page);
 await expect.poll(()=>state.historyReads.slice()).toEqual(['t48']);
 await expect(timeline.getByRole('status',{name:''}).filter({hasText:english?'Loading earlier messages…':'正在加载更早消息…'})).toBeVisible();
 await scrollUp(page);await page.keyboard.press('Home');expect(state.historyReads).toEqual(['t48']);
 await page.screenshot({path:info.outputPath('history-loading-'+locale+'.png')});
 state.holdHistory=false;state.finishHistory();
 await expect(timeline.locator('[data-turn-id]')).toHaveCount(23);
 await settleTimeline(page);
 expect(Math.abs(await relativeTop()-top)).toBeLessThanOrEqual(1);
 await expect(timeline).toBeFocused();
 await page.screenshot({path:info.outputPath('history-anchored-'+locale+'.png')});
 state.historyFailures=2;
 await scrollUp(page);await expect(timeline.getByRole('alert')).toContainText('Fixture history failure');
 await expect(button).toBeEnabled();await scrollUp(page);
 await resync(page);await expect.poll(()=>state.snapshotReads).toBe(2);
 await scrollUp(page);expect(state.historyReads).toEqual(['t48','t28']);
 await button.focus();await page.keyboard.press('Tab');await page.keyboard.press('Shift+Tab');await expect(button).toBeFocused();
 await page.screenshot({path:info.outputPath('history-retry-focus-'+locale+'.png')});
 await page.keyboard.press('Enter');await expect.poll(()=>state.historyReads.length).toBe(3);
 await expect(button).toBeEnabled();await expect(button).toBeFocused();
 await page.keyboard.press('Enter');await expect(timeline.locator('[data-turn-id]')).toHaveCount(43);
 await expect(button).toHaveCount(0);await expect(timeline).toBeFocused();
 await scrollUp(page);await expect(timeline.locator('[data-turn-id]')).toHaveCount(50);
 await scrollUp(page);await page.keyboard.press('Home');expect(state.historyReads).toEqual(['t48','t28','t28','t28','t8']);
 expect(state.writes).toEqual([]);
});

test('older Markdown can resize after insertion without moving the reading anchor',async({page})=>{
 await page.setViewportSize({width:1440,height:1150});
 const gate=Promise.withResolvers<void>();let markdownRequested=false;
 await page.route(/\/(?:Markdown\.tsx|Markdown-[\w-]+\.js)(?:\?.*)?$/,async route=>{
  markdownRequested=true;await gate.promise;await route.continue().catch(()=>{});
 });
 try{
  const turns=Array.from({length:30},(_,i)=>({id:'t'+(i+1),status:'completed',items:[{id:'m'+(i+1),type:'agentMessage',phase:'final_answer',text:'Message '+(i+1)}]}));
  const state=await setup(page,undefined,{epoch:'markdown',turns});
  const timeline=page.locator('.timeline'),anchor=timeline.locator('[data-item-id="m28"]'),older=timeline.locator('[data-item-id="m8"]');
  const relativeTop=()=>anchor.evaluate(el=>el.getBoundingClientRect().top-el.closest('.timeline')!.getBoundingClientRect().top);
  await expect.poll(()=>markdownRequested).toBe(true);
  // The browser may lose its native anchor when Suspense replaces the fallback nodes.
  await page.addStyleTag({content:'.timeline { overflow-anchor: none !important; }'});
  await settleTimeline(page);
  const top=await relativeTop();
  state.holdHistory=true;
  await scrollUp(page);
  await expect(timeline.getByText('正在加载更早消息…',{exact:true})).toBeVisible();
  await expect.poll(()=>state.historyReads.slice()).toEqual(['t28']);
  expect(Math.abs(await relativeTop()-top)).toBeLessThanOrEqual(1);
  state.holdHistory=false;state.finishHistory();
  await expect(older).toHaveCount(1);
  await settleTimeline(page);
  expect(Math.abs(await relativeTop()-top)).toBeLessThanOrEqual(1);
  const placeholderHeight=await older.evaluate(el=>el.getBoundingClientRect().height);
  gate.resolve();
  await expect(older.getByRole('button',{name:'复制 Markdown',exact:true})).toHaveCount(1);
  await settleTimeline(page);
  expect(await older.evaluate(el=>el.getBoundingClientRect().height)).toBeGreaterThan(placeholderHeight+1);
  expect(Math.abs(await relativeTop()-top)).toBeLessThanOrEqual(1);
  const scrollTop=await timeline.evaluate(el=>el.scrollTop);
  await page.mouse.wheel(0,-60);
  await expect.poll(()=>timeline.evaluate(el=>el.scrollTop)).toBeLessThan(scrollTop-30);
  const movedTop=await timeline.evaluate(el=>el.scrollTop);
  await older.evaluate(el=>{el.style.paddingTop='50px';});
  await settleTimeline(page);
  expect(Math.abs(await timeline.evaluate(el=>el.scrollTop)-movedTop)).toBeLessThanOrEqual(1);
  const spacer=timeline.locator('.timeline-page-space');
  expect(await spacer.evaluate(el=>el.getBoundingClientRect().height)).toBeGreaterThan(0);
  await page.mouse.wheel(0,100000);
  await expect.poll(()=>spacer.evaluate(el=>el.getBoundingClientRect().height)).toBe(0);
  await expect.poll(()=>timeline.evaluate(el=>el.scrollHeight-el.clientHeight-el.scrollTop)).toBeLessThanOrEqual(1);
  expect(state.historyReads).toEqual(['t28']);expect(state.writes).toEqual([]);
 }finally{gate.resolve();}
});

test('Home reaches the older page when the following timeline grows during the keystroke',async({page})=>{
 const turns=Array.from({length:5},(_,i)=>({id:'t'+(i+1),status:'completed',items:[{id:'m'+(i+1),type:'agentMessage',phase:'final_answer',text:'Message '+(i+1)+'\n\n'+'Wrapped Markdown paragraph.\n\n'.repeat(12)}]}));
 const state=await setup(page,undefined,{epoch:'home',turns});
 const timeline=page.locator('.timeline');
 await expect(timeline.getByRole('button',{name:'复制 Markdown',exact:true})).toHaveCount(3);
 await expect.poll(()=>timeline.evaluate(el=>el.scrollTop)).toBeGreaterThan(100);
 await timeline.evaluate(el=>{
  el.addEventListener('keydown',event=>{
   if((event as KeyboardEvent).key!=='Home')return;
   queueMicrotask(()=>{
    (el.querySelector('[data-item-id="m5"]') as HTMLElement).style.paddingBottom='650px';
   });
  },{once:true});
 });
 await timeline.press('Home');
 await expect.poll(()=>state.historyReads.slice()).toEqual(['t3']);
 await expect(timeline.locator('[data-turn-id]')).toHaveCount(5);
 await expect(timeline).toBeFocused();
 expect(state.writes).toEqual([]);
});

test('nested scrolling and wheel zoom do not load a short timeline',async({page})=>{
 const turns=Array.from({length:4},(_,i)=>({id:'t'+(i+1),status:'completed',items:[{id:'m'+(i+1),type:'agentMessage',phase:'final_answer',text:'Message '+(i+1)}]}));
 const state=await setup(page,undefined,{epoch:'nested-scroll',turns});
 const timeline=page.locator('.timeline');
 await timeline.evaluate(el=>{
  const scroller=document.createElement('div'),content=document.createElement('div');
  scroller.id='nested-vertical-scroll';
  scroller.style.cssText='position:absolute;top:140px;left:320px;width:80px;height:40px;overflow:auto;overscroll-behavior:contain';
  content.style.height='200px';
  scroller.append(content);el.append(scroller);scroller.scrollTop=40;
 });
 const scroller=page.locator('#nested-vertical-scroll');
 await scroller.hover();await page.mouse.wheel(0,-80);
 await expect.poll(()=>scroller.evaluate(el=>el.scrollTop)).toBe(0);
 await timeline.dispatchEvent('wheel',{deltaY:-100,ctrlKey:true,bubbles:true});
 await settleTimeline(page);
 expect(state.historyReads).toEqual([]);
 await timeline.press('Home');await expect.poll(()=>state.historyReads.slice()).toEqual(['t2']);
});

test('a short 390px conversation loads from an upward touch gesture',async({page})=>{
 await page.setViewportSize({width:390,height:844});
 const turns=Array.from({length:4},(_,i)=>({id:'t'+(i+1),status:'completed',items:[{id:'m'+(i+1),type:'agentMessage',phase:'final_answer',text:'Message '+(i+1)}]}));
 const state=await setup(page,undefined,{epoch:'touch',turns});
 const timeline=page.locator('.timeline'),box=(await timeline.boundingBox())!;
 expect(await timeline.evaluate(el=>el.scrollHeight-el.clientHeight)).toBe(0);
 const cdp=await page.context().newCDPSession(page);
 const point={x:box.x+box.width/2,y:box.y+100};
 await cdp.send('Emulation.setTouchEmulationEnabled',{enabled:true});
 await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});
 await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{...point,y:point.y+55}]});
 await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
 await expect(page.getByText('Message 1',{exact:true})).toBeVisible();
 expect(state.historyReads).toEqual(['t2']);expect(state.writes).toEqual([]);
});

test('dragging the main scrollbar to the top loads one page',async({page})=>{
 const makeTurn=(n:number)=>({id:'t'+n,status:'completed',items:[{id:'m'+n,type:'agentMessage',phase:'final_answer',text:'Long message '+n+'\n\n'+'A separate line for manual reading.\n\n'.repeat(25)}]});
 const state=await setup(page,undefined,{epoch:'scrollbar',turns:Array.from({length:7},(_,i)=>makeTurn(i+1))});
 const timeline=page.locator('.timeline'),box=(await timeline.boundingBox())!;
 await settleTimeline(page);
 const geometry=await timeline.evaluate(el=>({top:el.scrollTop,gutter:el.offsetWidth-el.clientWidth}));
 expect(geometry.top).toBeGreaterThan(0);expect(geometry.gutter).toBeGreaterThan(0);
 const x=box.x+box.width-geometry.gutter/2;
 await page.mouse.move(x,box.y+box.height-20);
 await page.mouse.down();await page.mouse.move(x,box.y+3,{steps:12});await page.mouse.up();
 await expect.poll(()=>state.historyReads.slice()).toEqual(['t5']);
 await expect(timeline.locator('[data-turn-id]')).toHaveCount(7);
 expect(state.writes).toEqual([]);
});

test('overload explains a past interruption without relabeling other failures',async({page})=>{
 await setup(page);
 await expect(page.locator('.execution-process .execution-status')).toHaveCount(0);
 await expect(page.locator('#turn-outcome-recent')).toContainText('模型服务过载，本轮曾中断');
 await expect(page.locator('#turn-outcome-generic')).toContainText('Other failure');
 await expect(page.locator('.turn-outcome')).toHaveCount(2);
 await expect(page.locator('.timeline .notice.error').filter({hasText:'模型服务过载，本轮曾中断'})).toHaveCount(1);
});

test('one scroll gesture during foreground snapshot loading queues the history request',async({page})=>{
 const state=await setup(page);state.holdSnapshot=true;
 await resync(page);await expect.poll(()=>state.snapshotReads).toBe(2);
 await scrollUp(page);
 await expect(page.getByText('正在加载更早消息…',{exact:true})).toBeVisible();expect(state.historyReads).toEqual([]);
 state.holdSnapshot=false;state.finishSnapshot();await expect(page.getByText('更早正文',{exact:true})).toBeVisible();expect(state.historyReads).toEqual(['recent']);expect(state.writes).toEqual([]);
});

test('a top read that times out in the snapshot queue preserves the retry action',async({page})=>{
 const state=await setup(page);state.holdSnapshot=true;
 await resync(page);await expect.poll(()=>state.snapshotReads).toBe(2);
 await page.evaluate(()=>{
   const timeout=AbortSignal.timeout.bind(AbortSignal);
   AbortSignal.timeout=delay=>{if(delay!==30000)return timeout(delay);AbortSignal.timeout=timeout;return timeout(30);};
 });
 await scrollUp(page);
 const retry=page.getByRole('button',{name:'加载更早消息',exact:true});
 await expect(retry).toBeVisible();expect(state.historyReads).toEqual([]);
 state.holdSnapshot=false;state.finishSnapshot();
 await scrollUp(page);expect(state.historyReads).toEqual([]);
 await retry.click();await expect(page.getByText('更早正文',{exact:true})).toBeVisible();
 expect(state.historyReads).toEqual(['recent']);
});

test('loaded pages and exhausted cursor survive foreground and stream resync',async({page},info)=>{
 const state=await setup(page);
 await scrollUp(page);await expect(page.getByText('更早正文',{exact:true})).toBeVisible();
 await scrollUp(page);await expect(page.getByText('最早正文',{exact:true})).toBeVisible();await expect(page.locator('.history-loader')).toHaveCount(0);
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
 await scrollUp(page);await expect(rows).toHaveCount(23);
 if(trigger==='return'){await scrollUp(page);await expect(rows).toHaveCount(30);}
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
  await timeline.focus();await expect(timeline).toBeFocused();await page.keyboard.press('Home');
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
 // Load history before choosing a reading anchor, without leaving wheel input queued.
 await timeline.focus();
 await page.keyboard.press('Home');
 await expect(older.locator('.markdown-message')).toBeVisible();
 await expect(timeline.locator('.turn-messages:not([data-turn-id="long-turn"]) .message-body > .prose')).toHaveCount(0);
 await older.evaluate(el=>{el.scrollIntoView({block:'center'});(window as any).historyAnchor=el;});
 await settleTimeline(page);
 await expect(older).toBeInViewport({ratio:0.9});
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
 const state=await setup(page);state.holdHistory=true;await scrollUp(page);await expect.poll(()=>state.historyReads.length).toBe(1);
 await resync(page);await page.waitForTimeout(300);expect(state.snapshotReads).toBe(1);
 state.holdHistory=false;state.finishHistory();await expect(page.getByText('更早正文',{exact:true})).toBeVisible();await expect.poll(()=>state.snapshotReads).toBe(2);await expect(page.getByText('更早正文',{exact:true})).toBeVisible();expect(state.historyReads).toEqual(['recent']);expect(state.writes).toEqual([]);
});

test('leaving while history is queued does not load the abandoned conversation',async({page})=>{
 const state=await setup(page);state.holdSnapshot=true;await resync(page);await expect.poll(()=>state.snapshotReads).toBe(2);
 await scrollUp(page);await expect(page.getByText('正在加载更早消息…',{exact:true})).toBeVisible();
 await page.goto('/');state.holdSnapshot=false;state.finishSnapshot();await expect(page.getByLabel('任务',{exact:true})).toBeVisible();expect(state.historyReads).toEqual([]);expect(state.writes).toEqual([]);
});

test('a late earlier page after switching conversations stays with the abandoned view',async({page})=>{
 const state=await setup(page);state.holdHistory=true;
 await scrollUp(page);await expect.poll(()=>state.historyReads.length).toBe(1);
 await page.getByRole('link',{name:'Separate conversation',exact:true}).click();
 await expect(page.getByText('Separate body',{exact:true})).toBeVisible();
 state.holdHistory=false;state.finishHistory();
 await expect(page.getByText('更早正文',{exact:true})).toHaveCount(0);
 await expect(page.locator('.history-loader,.history-loading')).toHaveCount(0);
 await page.getByRole('link',{name:'分页测试',exact:true}).click();
 await expect(page.getByText('最新正文',{exact:true})).toBeVisible();
 await expect(page.getByText('更早正文',{exact:true})).toHaveCount(0);
 expect(state.historyReads).toEqual(['recent']);expect(state.writes).toEqual([]);
});

test('a runtime replacement aborts an earlier page before accepting the fresh window',async({page})=>{
 const turn=(n:number)=>({id:'t'+n,status:'completed',items:[{id:'m'+n,type:'agentMessage',phase:'final_answer',text:'Message '+n}]});
 const ledger:Timeline={epoch:'before',turns:Array.from({length:25},(_,i)=>turn(i+1))};
 const state=await setup(page,undefined,ledger);state.holdHistory=true;
 await scrollUp(page);await expect.poll(()=>state.historyReads.slice()).toEqual(['t23']);
 ledger.epoch='after';ledger.turns.at(-1)!.items[0].text='Fresh runtime message';
 await page.evaluate(()=>(window as any).sources.findLast((s:any)=>!s.closed&&s.url.startsWith('/api/sessions/')).dispatchEvent(new MessageEvent('resync',{data:JSON.stringify({id:'after:0',revision:0})})));
 await expect(page.getByText('Fresh runtime message',{exact:true})).toBeVisible();
 state.holdHistory=false;state.finishHistory();
 await settleTimeline(page);
 await expect(page.locator('.timeline [data-turn-id]')).toHaveCount(3);
 await expect(page.locator('.history-loader,.history-loading')).toHaveCount(0);
 expect(state.historyReads).toEqual(['t23']);expect(state.writes).toEqual([]);
});

test('limited recovery keeps the old reading position, live reply and draft until the reader fills the gap',async({page},info)=>{
 const turn=(n:number)=>({id:'t'+n,status:'completed',items:[{id:'m'+n,type:'agentMessage',phase:'final_answer',text:'Message '+n}]});
 const ledger:Timeline={epoch:'gap',turns:Array.from({length:25},(_,i)=>turn(i+1))};
 const state=await setup(page,undefined,ledger);
 const timeline=page.locator('.timeline'),draft=page.locator('.composer textarea'),gap=timeline.getByText('部分旧消息尚未恢复。可向上翻阅继续加载。',{exact:true});
 await scrollUp(page);await expect(timeline.locator('[data-turn-id]')).toHaveCount(23);
 await expect(timeline.getByRole('button',{name:'复制 Markdown',exact:true})).toHaveCount(23);
 await draft.fill('Keep this draft');await timeline.evaluate(el=>el.focus({preventScroll:true}));
 await timeline.locator('[data-item-id="m10"]').evaluate(el=>el.scrollIntoView({block:'center'}));await settleTimeline(page);
 const visibleItem=await timeline.evaluate(el=>{
   const bounds=el.getBoundingClientRect();
   return [...el.querySelectorAll('[data-item-id]')].find(item=>{const rect=item.getBoundingClientRect();return rect.bottom>bounds.top&&rect.top<bounds.bottom;})?.getAttribute('data-item-id');
 });
 const anchor=timeline.locator(`[data-item-id="${visibleItem}"]`);
 const relativeTop=()=>anchor.evaluate(el=>el.getBoundingClientRect().top-el.closest('.timeline')!.getBoundingClientRect().top);
 const geometry=()=>timeline.evaluate(el=>({top:el.scrollTop,height:el.clientHeight}));
 const top=await relativeTop(),before=await geometry();
 ledger.turns.push(...Array.from({length:130},(_,i)=>turn(i+26)));
 ledger.turns.at(-1)!.status='inProgress';ledger.sequence=1;ledger.revision=1;
 state.holdHistory=true;await resync(page);
 await expect.poll(()=>state.historyReads.at(-1)).toBe('t153');
 await page.evaluate(()=>{
   const stream=(window as any).sources.findLast((s:any)=>!s.closed&&s.url.startsWith('/api/sessions/'));
   const change={id:'gap:2',threadId:'history',revision:2,patch:{delta:{turnId:'t155',itemId:'m155',field:'text',offset:11,text:' live update'}}};
   stream.dispatchEvent(new MessageEvent('change',{data:JSON.stringify(change),lastEventId:change.id}));
 });
 const afterEvent=await geometry();
 state.holdHistory=false;state.finishHistory();
 await expect(gap).toHaveCount(1);
 await expect(timeline.getByText('Message 155 live update',{exact:true})).toHaveCount(1);
 await expect(draft).toHaveValue('Keep this draft');await expect(page.getByRole('button',{name:'插话',exact:true})).toBeEnabled();
 const after=await geometry(),newTop=await relativeTop();
 expect(Math.abs(newTop-top),JSON.stringify({before,afterEvent,after,top,newTop})).toBeLessThanOrEqual(1);
 expect(state.historyReads).toEqual(['t23','t153','t133','t113','t93','t73']);
 for(const cursor of ['t53','t33','t13']){
  await scrollUp(page);await expect.poll(()=>state.historyReads.at(-1)).toBe(cursor);
 }
 await expect(gap).toHaveCount(0);await expect(timeline.locator('[data-turn-id]')).toHaveCount(155);
 await expect(draft).toHaveValue('Keep this draft');expect(state.writes).toEqual([]);
 await page.screenshot({path:info.outputPath('history-gap-filled.png')});
});

for(const target of ['generic','older'] as const)test('failed notification locates the result card '+target,async({page})=>{
 const state=await setup(page,target);const card=page.locator('#turn-outcome-'+target);
 await expect(card).toBeFocused();await expect(card).toHaveClass(/notification-target/);
 expect(state.historyReads).toEqual(target==='older'?['recent']:[]);expect(state.writes).toEqual([]);
});
