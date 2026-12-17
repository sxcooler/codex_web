import {expect,test,type Page} from '@playwright/test';

import {nativeAgent} from './fixtures/native-agent.ts';
import {openWorkspaceModels} from './fixtures/workspace-picker.mjs';

async function fixture(page:Page,locale='zh-CN',agents:object[]=[nativeAgent]){
  const errors:string[]=[],resets:unknown[]=[];
  let usedPercent=29,updatedAt=Date.now(),holdAll=false;
  let refresh:ReturnType<typeof Promise.withResolvers<{error:string;code:string}|null>>|undefined;
  await page.addInitScript(locale=>{
    localStorage.setItem('codex-web:locale:v1',locale);
    window.EventSource=class extends EventTarget{
      constructor(){super();Object.assign(window,{usageSource:this});queueMicrotask(()=>this.dispatchEvent(new Event('ready')));}
      close(){}
    } as unknown as typeof EventSource;
  },locale);
  page.on('pageerror',error=>errors.push(error.message));
  await page.route('**/api/**',async route=>{
    const url=new URL(route.request().url()),path=url.pathname;
    let json:unknown={};
    if(path==='/api/auth/session')json={authenticated:true,csrfToken:'test'};
    else if(path==='/api/agents')json={agents};
    else if(path==='/api/projects')json={projects:[]};
    else if(path==='/api/project-catalog')json={state:'ready',projects:[],workspaces:[]};
    else if(path==='/api/sessions')json={data:[],nextCursor:null};
    else if(path==='/api/sessions/usage')json={thread:{id:'usage',name:locale==='en'?'Usage session':'用量测试会话',turns:[]},phase:'IDLE',pending:[],epoch:'usage',revision:0,syncCursor:'usage:0'};
    else if(path==='/api/sessions/usage/status')json={epoch:'usage',revision:0,resync:false};
    else if(path==='/api/models')json={data:[]};
    else if(path==='/api/last-task-settings')json={revision:0,lastUsed:null};
    else if(path==='/api/account/usage'){
      const error=(holdAll||url.searchParams.has('refresh'))&&refresh?await refresh.promise:null;
      if(error)return route.fulfill({status:error.code==='ACCOUNT_USAGE_TIMEOUT'?504:503,json:error});
      json={accountId:'a',updatedAt,rateLimits:{limitId:'codex',primary:{usedPercent,windowDurationMins:300,resetsAt:Math.floor(Date.now()/1000)+3600}},resetSupported:true,rateLimitResetCredits:{availableCount:'1',credits:[{id:'credit',title:'Example reset credit',resetType:'codexRateLimits',status:'available',expiresAt:null}]}};
    }else if(path==='/api/account/usage/reset'){
      resets.push(route.request().postDataJSON());json={outcome:'reset'};
    }
    await route.fulfill({json});
  });
  return {errors,resets,hold:(all=false)=>{holdAll=all;refresh=Promise.withResolvers();},finish:(next:number|{error:string;code:string})=>{
    if(typeof next==='number'){usedPercent=next;updatedAt+=1000;}
    refresh?.resolve(typeof next==='number'?null:next);refresh=undefined;
  }};
}

test('native account usage remains available in settings with the older registry',async({page})=>{
  await fixture(page,'en');
  await page.goto('/settings?section=usage');
  await expect(page.locator('.settings-content').getByRole('progressbar')).toHaveAttribute('value','71');
});

test('an explicit native account capability uses the existing quota route',async({page},info)=>{
  await fixture(page,'en',[{...nativeAgent,operations:{...nativeAgent.operations,usage:{state:'supported',source:'native-account'}}}]);
  await page.goto('/sessions/usage');
  const badge=page.getByRole('button',{name:'Account usage, 71% remaining',exact:true});
  await badge.click();
  const dialog=page.getByRole('dialog',{name:'Account usage',exact:true});
  await expect(dialog.getByRole('progressbar')).toHaveAttribute('value','71');
  await page.screenshot({path:info.outputPath('native-account-dialog.png')});
});

test('nonzero ready keeps cold reads and a usage change recovers without a subsequent push',async({page},info)=>{
  await fixture(page);
  const counts=new Map<string,number>();
  let generation=4,account='a',percent=29;
  const responses:Record<string,object>={
    '/api/project-catalog':{state:'ready',projects:[],workspaces:[]},'/api/projects':{projects:[]},'/api/sessions':{data:[],nextCursor:null},
  };
  await page.route('**/api/**',async route=>{
    const path=new URL(route.request().url()).pathname;
    if(!responses[path]&&path!=='/api/account/usage')return route.fallback();
    counts.set(path,(counts.get(path)??0)+1);
    await route.fulfill({headers:{'x-codex-state-instance':'test-versions','x-codex-state-version':String(path==='/api/account/usage'?generation:4)},json:responses[path]??{accountId:account,updatedAt:generation,rateLimits:{limitId:'codex',primary:{usedPercent:percent}}}});
  });
  await page.goto('/');
  const badge=page.locator('.account-usage-button');
  await expect(badge).toHaveAccessibleName(/71%/);
  await expect.poll(()=>counts.size).toBe(4);
  const send=(kind:string,value:unknown)=>page.evaluate(({kind,value})=>(window as any).usageSource.dispatchEvent(new MessageEvent(kind,{data:JSON.stringify(value)})),{kind,value});
  await send('ready',{instance:'test-versions',projectCatalog:4,sessions:4,usage:4});
  percent=58;generation=5;account='b';
  await send('usage-invalidated',{generation});
  await expect(badge).toHaveAccessibleName(/42%/);
  await send('usage-invalidated',{generation});
  expect(Object.fromEntries(counts)).toEqual({'/api/projects':1,'/api/project-catalog':1,'/api/sessions':1,'/api/account/usage':2});
  await page.screenshot({path:info.outputPath('reconciled-usage.png')});
});

for(const locale of ['zh-CN','en'])for(const width of [1440,390])test(`usage remains visible through refresh and failure in ${locale} at ${width}px`,async({page},testInfo)=>{
  const state=await fixture(page,locale),english=locale==='en';
  const timeout=english?'Codex usage read timed out.':'读取 Codex 用量超时';
  await page.setViewportSize({width,height:900});
  await page.goto('/sessions/usage');
  const badge=page.locator('.account-usage-button'),headline=badge.locator('.usage-headline');
  const dialog=page.getByRole('dialog',{name:english?'Account usage':'账户用量',exact:true});
  const refresh=dialog.getByRole('button',{name:english?'Refresh':'刷新',exact:true});
  await expect(headline).toBeVisible();
  await expect(headline).toContainText('71%');
  await expect(badge).toHaveAccessibleName(/71%/);
  await badge.focus();
  await page.keyboard.press('Enter');
  await expect(dialog).toBeVisible();
  await expect(refresh).toBeEnabled();
  const lastSuccess=await dialog.locator('.usage-heading .muted').textContent();
  state.hold();
  await refresh.click();
  await expect(dialog.getByRole('button',{name:english?'Refreshing…':'刷新中…',exact:true})).toBeDisabled();
  await expect(headline).toContainText('71%');
  state.finish({code:'ACCOUNT_USAGE_TIMEOUT',error:'Fixture quota read failed'});
  await expect(dialog.getByRole('alert')).toContainText(timeout);
  await expect(dialog.locator('.usage-heading .muted')).toHaveText(lastSuccess!);
  await expect(dialog.getByRole('button',{name:english?'Use':'使用',exact:true})).toBeDisabled();
  await page.screenshot({path:testInfo.outputPath('usage-detail.png')});
  await page.keyboard.press('Escape');
  await expect(badge).toBeFocused();
  await expect(badge).toHaveAttribute('data-status','current');
  await expect(headline).toBeVisible();
  await expect(headline).toContainText('71%');
  await expect(badge).toHaveAccessibleName(/71%/);
  await expect(badge).toBeFocused();
  expect(await badge.evaluate(element=>{
    const style=getComputedStyle(element);
    return element.getBoundingClientRect().top-parseFloat(style.outlineWidth)-parseFloat(style.outlineOffset);
  })).toBeGreaterThanOrEqual(0);
  await expect.poll(()=>badge.evaluate(element=>{
    const current=element.getBoundingClientRect(),next=element.nextElementSibling!.getBoundingClientRect(),previous=element.previousElementSibling!.getBoundingClientRect();
    return Math.min(current.left-previous.right,next.left-current.right);
  })).toBeGreaterThanOrEqual(0);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  await page.screenshot({path:testInfo.outputPath('usage-toolbar.png')});

  state.hold(true);
  await page.keyboard.press('Enter');
  await expect(dialog.getByRole('alert')).toContainText(timeout);
  state.finish(40);
  await expect(headline).toContainText('60%');
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await expect(dialog.locator('.usage-heading .muted')).not.toHaveText(lastSuccess!);

  state.hold();
  await refresh.click();
  state.finish({code:'ACCOUNT_IDENTITY_UNVERIFIED',error:'Fixture account identity could not be verified'});
  await expect(badge).toHaveAttribute('data-status','unknown');
  await expect(headline).toHaveText('');
  await expect(dialog.getByRole('alert')).toContainText(english?'The Codex account could not be verified.':'暂时无法核实 Codex 账户');
  await expect(dialog.getByText('Example reset credit')).toHaveCount(0);
  expect(state.resets).toEqual([]);
  expect(state.errors).toEqual([]);
});

test('a shared quota read failure after confirmation opens blocks reset submission',async({page})=>{
  const state=await fixture(page);
  await page.goto('/settings?section=usage');
  const panel=page.locator('.settings-section');
  await panel.getByRole('button',{name:'使用',exact:true}).click();
  const confirmation=page.getByRole('dialog',{name:'使用重置机会？'});
  await expect(confirmation).toBeVisible();
  await page.evaluate(()=>{
    const source=(window as Window&{usageSource?:EventTarget}).usageSource;
    source?.dispatchEvent(new MessageEvent('usage-error',{data:JSON.stringify({code:'ACCOUNT_USAGE_UNAVAILABLE',message:'Fixture shared quota read failed'})}));
  });
  await expect(panel.locator('.notice.error')).toContainText('暂时无法读取 Codex 用量');
  await confirmation.getByRole('button',{name:'确认消耗 1 次',exact:true}).click();
  await expect(confirmation).not.toBeVisible();
  await expect(panel.getByText('账户或机会状态已变化，请重新选择。',{exact:true})).toBeVisible();
  expect(state.resets).toEqual([]);
});

for(const locale of ['zh-CN','en'])for(const width of [1440,390])test(`the released session recovers a missing catalog model in ${locale} at ${width}px`,async({page},testInfo)=>{
  await fixture(page,locale);await page.setViewportSize({width,height:900});
  const nativeModel='session-model', recoveredModel='another-current-model';
  const model=(id:string)=>({id,model:id,displayName:id,supportedReasoningEfforts:[{reasoningEffort:'high'}],defaultReasoningEffort:'high'});
  const catalog=(revision:number,ids:string[])=>({instance:'history-web',revision,data:ids.map(model),nextCursor:null,source:{readAt:Date.now(),remote:'unknown'}});
  const response=Promise.withResolvers<void>();let reads=0,refreshes=0,opens=0;
  await page.route('**/api/sessions/usage',route=>route.fulfill({json:{thread:{id:'usage',name:'History',status:{type:'notLoaded'},model:nativeModel,reasoningEffort:'high',turns:[]},model:nativeModel,reasoningEffort:'high',phase:'RELEASED',release:{requested:true,handoffReady:true,inProgress:false},pending:[],epoch:'usage',revision:0,syncCursor:'usage:0'}}));
  await page.route('**/api/sessions/usage/open',async route=>{opens++;await route.fulfill({json:{}});});
  await page.route('**/api/models*',async route=>{
    const forced=new URL(route.request().url()).searchParams.has('refresh');
    reads++;
    if(forced){refreshes++;await response.promise;}
    await route.fulfill({json:catalog(forced?2:1,forced&&width===1440?[nativeModel,recoveredModel]:['bundled-model'])});
  });
  await page.goto('/sessions/usage');
  const picker=page.locator('[data-next-turn-trigger="model"]'),effort=page.locator('[data-next-turn-trigger="effort"]');
  const permission=page.locator('[data-next-turn-trigger="permission"]');
  const expand=page.locator('.composer-expand');if(await expand.isVisible())await expand.click();
  await expect(page.getByText(locale==='en'?'Browsing history':'历史浏览',{exact:true})).toBeVisible();
  await expect(picker).toBeVisible();await expect(picker).toContainText(nativeModel);await expect(effort).toHaveText('high');
  expect(reads).toBe(0);
  const list=await openWorkspaceModels(page);
  await expect(list.locator('[data-model="bundled-model"]')).toBeVisible();
  expect(refreshes).toBe(0);
  await list.locator('[data-catalog="refresh"]').press('Enter');
  await expect.poll(()=>refreshes).toBe(1);
  await page.keyboard.press('Escape');
  const status=page.locator('.codex-turn-options [role=status]').filter({hasText:nativeModel});await expect(status).toBeVisible();
  const badge=page.locator('.account-usage-button');await expect(badge).toHaveAccessibleName(/71%/);
  const event=(kind:string,value:any)=>page.evaluate(({kind,value})=>(window as any).usageSource.dispatchEvent(new MessageEvent(kind,{data:JSON.stringify(value)})),{kind,value});
  await event('usage-invalidated',{});await expect(badge).toHaveAttribute('data-status','unknown');
  await event('usage',{accountId:'a',updatedAt:Date.now()-120000,stale:true,rateLimits:{limitId:'codex',primary:{usedPercent:29}}});await expect(badge).toHaveAccessibleName(/71%/);
  await picker.focus();await page.keyboard.press('Tab');await expect(permission).toBeFocused();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  const first=await picker.boundingBox(),next=await effort.boundingBox();expect(first&&next&&(first.x+first.width<=next.x||first.y+first.height<=next.y)).toBeTruthy();
  await page.screenshot({path:testInfo.outputPath('history-stale.png')});
  response.resolve();
  if(width===390){
    await event('models',catalog(3,['bundled-model']));await expect(status).toBeVisible();
    await event('models',catalog(4,[nativeModel,recoveredModel]));
  }
  await expect(status).toHaveCount(0);
  await expect(picker).toContainText(nativeModel);await expect(effort).toHaveText('high');await expect(permission).toBeFocused();
  await picker.press('Enter');
  await expect(page.locator('.next-turn-models [role=menuitemradio]').filter({hasText:recoveredModel})).toHaveCount(1);
  await page.keyboard.press('Escape');
  await page.screenshot({path:testInfo.outputPath('history-recovered.png')});expect(refreshes).toBe(1);expect(opens).toBe(0);
});
