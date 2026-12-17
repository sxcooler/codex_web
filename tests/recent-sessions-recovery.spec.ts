import {test,expect,type Page} from '@playwright/test';
const pendingReads=new Set<()=>void>();
test.afterEach(()=>{for(const finish of pendingReads)finish();pendingReads.clear();});

async function setup(page:Page){
  const state={reads:0,fail:false,hold:false,finish:()=>{},posted:0,deferred:false,staleFailure:false,name:'保留当前会话'};
  page.on('close',()=>state.finish());
  await page.addInitScript(()=>{
    (window as any).__sharedSource=null;
    window.EventSource=class extends EventTarget{constructor(){super();(window as any).__sharedSource=this;queueMicrotask(()=>this.dispatchEvent(new Event('ready')));}close(){}} as any;
    AbortSignal.timeout=milliseconds=>{const controller=new AbortController();setTimeout(()=>controller.abort(new DOMException('Timed out','TimeoutError')),milliseconds);return controller.signal;};
  });
  await page.route('**/api/**',async route=>{
    const path=new URL(route.request().url()).pathname;let data:any={};
    if(path==='/api/auth/session')data={authenticated:true,csrfToken:'test'};
    else if(path==='/api/projects')data={projects:[]};
    else if(path==='/api/sessions'){
      state.reads++;
      if(state.hold)await new Promise<void>(resolve=>{state.finish=()=>{pendingReads.delete(state.finish);resolve();};pendingReads.add(state.finish);});
      if(state.fail){await route.abort('failed');return;}
      data={data:[{id:'list-recovery',name:state.name,release:{requested:true,handoffReady:false}}],nextCursor:null,...(state.deferred?{stale:true,deferred:true}:state.staleFailure?{stale:true,error:{code:'SHARED_STATE_UNAVAILABLE',message:'Fixture list sync failed'}}:{})};
    }else if(path==='/api/sessions/list-recovery')data={thread:{id:'list-recovery',name:'保留当前会话',turns:[{id:'done',status:'completed',items:[{type:'agentMessage',id:'answer',text:'已完成的内容仍在这里'}]}]},phase:'IDLE',pending:[],epoch:'test',revision:0,syncCursor:'test:0'};
    else if(path==='/api/models')data={data:[]};
    else if(path==='/api/permission-modes')data={modes:[]};
    else if(path.endsWith('/status'))data={resync:false};
    else if(path.endsWith('/messages'))state.posted++;
    await route.fulfill({json:data}).catch(()=>{});
  });
  return state;
}
async function publishSessions(page:Page){await page.evaluate(()=>(window as any).__sharedSource.dispatchEvent(new MessageEvent('sessions',{data:'{"revision":1}'})));}

for(const width of [1440,390])for(const english of [false,true])test(`deferred cached recent sessions retain rows without an error and real failures recover ${width} ${english?'en':'zh'}`,async({page},info)=>{
  const state=await setup(page),errors:string[]=[];page.on('pageerror',error=>errors.push(error.message));
  await page.setViewportSize({width,height:900});
  await page.addInitScript(locale=>localStorage.setItem('codex-web:locale:v1',locale),english?'en':'zh-CN');
  await page.goto('/sessions/list-recovery');await expect(page).toHaveURL(/\/sessions\/list-recovery$/);await expect(page).toHaveTitle(/Codex/);
  const refresh=page.locator(`[aria-label="${english?'Refresh recent conversations':'刷新最近会话'}"]`),draft=page.locator('#message'),alert=page.locator('.app-notifications [role="alert"]');
  await expect(refresh).toBeEnabled();await expect(page.locator('.timeline')).toContainText('已完成的内容仍在这里');
  await draft.fill('Preserved sleeping draft');await draft.focus();state.deferred=true;state.name='Deferred rows must not replace the current list';
  const before=state.reads;await publishSessions(page);await expect.poll(()=>state.reads).toBeGreaterThan(before);await expect(refresh).toBeEnabled();
  await expect(alert).toHaveCount(0);await expect(page.locator('.recent')).toContainText('保留当前会话');await expect(page.locator('.recent')).not.toContainText(state.name);
  await expect(draft).toHaveValue('Preserved sleeping draft');await expect(draft).toBeFocused();
  if(width===390)await page.locator('[data-panel-toggle="left"]').click();await expect(refresh).toBeVisible();
  await page.screenshot({path:info.outputPath('recent-deferred.png'),fullPage:true});
  state.deferred=false;state.staleFailure=true;state.name='保留当前会话';await publishSessions(page);
  await expect(alert).toContainText('Fixture list sync failed');await expect(alert).toHaveClass(/error/);
  await page.screenshot({path:info.outputPath('recent-real-error.png'),fullPage:true});
  state.staleFailure=false;state.name='Recovered recent conversation';await refresh.focus();await page.keyboard.press('Enter');
  await expect(alert).toHaveCount(0);await expect(page.locator('.recent')).toContainText('Recovered recent conversation');await refresh.focus();await expect(refresh).toBeFocused();
  await expect(draft).toHaveValue('Preserved sleeping draft');await expect(page.locator('.timeline')).toContainText('已完成的内容仍在这里');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);expect(state.posted).toBe(0);expect(errors).toEqual([]);
  await expect(page.locator('vite-error-overlay')).toHaveCount(0);await page.screenshot({path:info.outputPath('recent-recovered.png'),fullPage:true});
});

for(const width of [1280,390])test(`shared list updates keep the error and layout stable until success at ${width}px`,async({page})=>{
  const state=await setup(page);await page.setViewportSize({width,height:900});await page.clock.install();
  await page.goto('/sessions/list-recovery');
  await expect(page.locator('.timeline')).toContainText('已完成的内容仍在这里');
  await expect(page.locator('[aria-label="刷新最近会话"]')).toBeEnabled();state.fail=true;await publishSessions(page);
  const alert=page.locator('.app-notifications [role="alert"]');
  await expect(alert).toContainText('无法连接服务器');
  await page.getByRole('textbox',{name:'继续这个会话'}).fill('保留草稿');
  const top=await page.locator('.session-layout').evaluate(element=>element.getBoundingClientRect().top);
  state.hold=true;const before=state.reads;
  await publishSessions(page);await expect.poll(()=>state.reads).toBeGreaterThan(before);
  await expect(alert).toBeVisible();
  expect(await page.locator('.session-layout').evaluate(element=>element.getBoundingClientRect().top)).toBe(top);
  await page.screenshot({path:`.local/connection-retry-${width}.png`});
  state.hold=false;state.finish();await expect(page.locator('[aria-label="刷新最近会话"]')).toBeEnabled();
  await expect(alert).toBeVisible();
  state.fail=false;await publishSessions(page);await expect(alert).toHaveCount(0);
  await expect(page.getByRole('textbox',{name:'继续这个会话'})).toHaveValue('保留草稿');
  expect(state.posted).toBe(0);
});

test('a hung shared list read times out and the next update recovers without a page reload',async({page})=>{
  const state=await setup(page);await page.clock.install();await page.goto('/sessions/list-recovery');
  await expect(page.locator('.timeline')).toContainText('已完成的内容仍在这里');
  await expect(page.locator('[aria-label="刷新最近会话"]')).toBeEnabled();
  const initial=state.reads;
  state.hold=true;await publishSessions(page);
  await expect.poll(()=>state.reads).toBeGreaterThan(initial);
  await expect(page.locator('[aria-label="刷新最近会话"]')).toBeDisabled();
  const before=state.reads;await page.clock.runFor(41_000);
  await expect(page.locator('.app-notifications [role="alert"]')).toContainText('读取超时');
  expect(state.reads).toBe(before);
  state.hold=false;state.finish();await publishSessions(page);
  await expect(page.locator('[aria-label="刷新最近会话"]')).toBeEnabled();
  await expect(page.locator('.app-notifications [role="alert"]')).toHaveCount(0);
  expect(state.reads).toBeGreaterThan(before);expect(state.posted).toBe(0);
});

test('changing the list filter cancels a stuck old request without displaying its cancellation',async({page})=>{
  const state=await setup(page),failed:string[]=[];
  page.on('requestfailed',request=>failed.push(request.url()));
  await page.goto('/sessions/list-recovery');await expect(page.locator('.timeline')).toContainText('已完成的内容仍在这里');
  await expect(page.locator('[aria-label="刷新最近会话"]')).toBeEnabled();
  const before=state.reads;state.hold=true;await publishSessions(page);
  await expect.poll(()=>state.reads).toBeGreaterThan(before);
  state.hold=false;
  await page.getByRole('button',{name:'筛选会话',exact:true}).click();
  await page.getByRole('checkbox',{name:'显示已隐藏会话',exact:true}).check();
  await expect.poll(()=>failed.some(url=>new URL(url).pathname==='/api/sessions')).toBe(true);
  await expect(page.locator('[aria-label="刷新最近会话"]')).toBeEnabled();state.finish();
  await expect(page.locator('.app-notifications [role="alert"]')).toHaveCount(0);expect(state.posted).toBe(0);
});

test('session sort persists, reorders loaded dates with favorites first and cancels old pagination',async({page})=>{
  const state=await setup(page),queries:string[]=[];let finishOld=()=>{};
  await page.route('**/api/sessions?**',async route=>{
    const query=new URL(route.request().url()).searchParams;queries.push(query.toString());
    if(query.has('cursor')){await new Promise<void>(resolve=>{finishOld=resolve;pendingReads.add(resolve);});await route.fulfill({json:{data:[{id:'stale',name:'过期分页'}],nextCursor:null}}).catch(()=>{});return;}
    await route.fulfill({json:{data:[{id:'updated',name:'更新较新',createdAt:10,updatedAt:40,recencyAt:40},{id:'created',name:'创建较新',createdAt:30,updatedAt:20,recencyAt:20},{id:'star',name:'收藏会话',createdAt:1,updatedAt:1,metadata:{favorite:true}}],nextCursor:'old-page'}});
  });
  await page.goto('/sessions/list-recovery');
  const names=()=>page.locator('.recent .session-link').allTextContents();
  await expect.poll(names).toEqual(['★ 收藏会话','更新较新','创建较新']);
  await page.getByRole('button',{name:'加载更多'}).click();await expect.poll(()=>queries.some(query=>query.includes('cursor=old-page'))).toBe(true);
  await page.evaluate(async()=>{const prefs=await import('/src/web/preferences.ts');prefs.writeSessionSort('created_at');});
  await expect.poll(names).toEqual(['★ 收藏会话','创建较新','更新较新']);finishOld();
  await expect(page.locator('.recent')).not.toContainText('过期分页');
  expect(new URLSearchParams(queries.at(-1)).get('sortKey')).toBe('created_at');
  await page.reload();await expect.poll(names).toEqual(['★ 收藏会话','创建较新','更新较新']);
  await page.evaluate(()=>{localStorage.setItem('codex-web:session-sort:v1','updated_at');window.dispatchEvent(new StorageEvent('storage',{key:'codex-web:session-sort:v1',newValue:'updated_at'}));});
  await expect.poll(names).toEqual(['★ 收藏会话','更新较新','创建较新']);expect(state.posted).toBe(0);
});
