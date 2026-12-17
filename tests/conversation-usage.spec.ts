import {expect,test,type Page} from '@playwright/test';
import type {AgentUsage} from '../src/shared/agent-usage.ts';

const reading=(model:string|undefined,scope:'account'|'read'|'view'='account',accountKey='account-a'):AgentUsage=>({
  agentId:scope==='view'?'antigravity':'fixture',model,status:'ready',source:'antigravity-cli',scope,...(scope==='account'?{accountKey}:{}),
  readAt:Date.now(),group:{id:'group-'+model,label:'Group '+model,expectedWindows:2,windows:[
    {remainingPercent:68,durationMinutes:300,resetsAt:Math.floor(Date.now()/1000)+3600},
    {remainingPercent:82,durationMinutes:10080,resetsAt:Math.floor(Date.now()/1000)+86_400},
  ]},
});
const select=(page:Page,model?:string,phase?:string,agentId?:string)=>page.evaluate(({model,phase,agentId})=>(window as any).setUsageTarget(model,phase,agentId),{model,phase,agentId});

test('returning to the window retires a one-time read that started before leaving',async({page})=>{
  const first=Promise.withResolvers<void>(),held=Promise.withResolvers<void>(),next=Promise.withResolvers<void>();
  let reads=0;
  await page.route('**/api/**',async route=>{
    const model=new URL(route.request().url()).searchParams.get('model')??undefined;
    if(!model)return route.fulfill({json:{accountId:null}});
    if(route.request().headers()['x-codex-read-mode']==='passive')
      return route.fulfill({json:{agentId:'fixture',model,status:'unavailable',reason:'requires-detail'}});
    const index=++reads;
    if(index===1){first.resolve();await held.promise;}else await next.promise;
    const reply=reading(model,'read');
    return route.fulfill({json:{...reply,group:{...reply.group,label:index===1?'Former login':'Current login'}}});
  });
  await page.goto('/tests/conversation-usage.html');
  await select(page,'gemini');
  await page.locator('.account-usage-button').click();
  await first.promise;
  await page.evaluate(()=>{
    window.dispatchEvent(new Event('blur'));
    window.dispatchEvent(new Event('focus'));
  });
  const dialog=page.locator('dialog[open]');
  held.resolve();
  try{
    await expect.poll(()=>reads).toBe(2);
    await expect(dialog).not.toContainText('Former login');
  }finally{next.resolve();}
  await expect(dialog).toContainText('Current login');
});

test('account and model switch retire late reads and publish the tightest valid window',async({page})=>{
  const hold=Promise.withResolvers<void>(),started=Promise.withResolvers<void>();
  let reply=reading('gemini');
  await page.route('**/api/**',async route=>{
    const url=new URL(route.request().url()),model=url.searchParams.get('model');
    if(url.pathname==='/api/account/usage'){
      await route.fulfill({json:{accountId:'codex-a',updatedAt:Date.now(),rateLimits:{limitId:'codex',primary:{usedPercent:21}}}});
    }else if(model==='older'){
      started.resolve();await hold.promise;
      await route.fulfill({json:reading(model)}).catch(()=>{});
    }else await route.fulfill({json:reply});
  });
  await page.goto('/tests/conversation-usage.html');
  const badge=page.locator('.account-usage-button');
  await expect(badge).toContainText('79%');
  await select(page,'older');
  await started.promise;
  await select(page,'gemini','active');
  await expect(badge).toContainText('68%');
  hold.resolve();
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('shared-state',{detail:{kind:'usage',value:{
    accountId:'codex-a',updatedAt:Date.now(),rateLimits:{limitId:'codex',primary:{usedPercent:1}},
  }}})));
  await expect(badge).toContainText('68%');
  await page.setViewportSize({width:390,height:900});
  await expect(badge.locator('.usage-badge-name')).toBeVisible();
  expect(await page.locator('.session-toolbar').evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
  await badge.click();
  const dialog=page.locator('dialog[open]');
  await expect(dialog).toContainText('当前回合 · Fixture adapter · gemini');
  await expect(dialog).toContainText('Group gemini');
  await expect(dialog).toContainText('68%');
  await expect(dialog).toContainText('82%');
  reply={...reading('gemini','account','account-b'),group:{id:'free',label:'Account B',windows:[{remainingPercent:0}]}};
  await dialog.getByRole('button',{name:'刷新',exact:true}).click();
  await expect(badge).toContainText('0%');
  await expect(dialog).toContainText('Account B');
  await expect(dialog).not.toContainText('Group gemini');
  reply={...reading('gemini','account','account-b'),group:{id:'partial',label:'Partial group',expectedWindows:2,windows:[{remainingPercent:68}]}};
  await dialog.getByRole('button',{name:'刷新',exact:true}).click();
  await expect(dialog).toContainText('68%');
  await expect(badge).not.toContainText('%');
  reply={...reading('gemini','account','account-b'),expiresAt:Date.now()-1000};
  await dialog.getByRole('button',{name:'刷新',exact:true}).click();
  await expect(badge).not.toContainText('%');
  await expect(dialog).toContainText(/过期/);
});

for(const locale of ['zh-CN','en'])for(const width of [390,1440])test(`one-time usage is scoped to the open details in ${locale} at ${width}px`,async({page},info)=>{
  const calls:string[]=[];
  const model='gemini-4-hydrogen';
  const refreshReply=Promise.withResolvers<void>();
  let available=false;
  const pageErrors:string[]=[];
  page.on('pageerror',error=>pageErrors.push(error.message));
  await page.setViewportSize({width,height:900});
  await page.addInitScript(locale=>localStorage.setItem('codex-web:locale:v1',locale),locale);
  await page.route('**/api/**',async route=>{
    const url=new URL(route.request().url());
    if(url.pathname==='/api/account/usage')return route.fulfill({json:{accountId:null}});
    const model=url.searchParams.get('model')!,mode=route.request().headers()['x-codex-read-mode']??'foreground';
    calls.push(mode);
    if(calls.length===3)await refreshReply.promise;
    await route.fulfill({json:mode==='passive'||!available?{agentId:'fixture',model,status:'unavailable',source:'antigravity-cli',
      reason:mode==='passive'?'requires-detail':'read-failed'}:reading(model,'read')});
  });
  await page.goto('/tests/conversation-usage.html');
  await expect(page).toHaveTitle('Conversation usage fixture');
  await expect(page.locator('.account-usage-button')).toBeVisible();
  await select(page,model);
  const badge=page.locator('.account-usage-button');
  await expect.poll(()=>calls).toContain('passive');
  await badge.focus();
  await page.keyboard.press('Enter');
  const dialog=page.locator('dialog[open]');
  await expect(dialog.getByRole('alert')).toBeVisible();
  available=true;
  await dialog.getByRole('button',{name:locale==='en'?'Refresh':'刷新',exact:true}).click();
  try{
    await expect(dialog.getByRole('status')).toBeVisible();
    await page.screenshot({path:info.outputPath('usage-refreshing.png')});
  }finally{refreshReply.resolve();}
  await expect(dialog).toContainText('68%');
  const readTime=await dialog.getByText(locale==='en'?/^Read at:/:/^读取时间：/).innerText();
  await page.screenshot({path:info.outputPath('usage-refreshed.png')});
  await page.evaluate(()=>window.dispatchEvent(new Event('blur')));
  await expect(dialog).toContainText('68%');
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await select(page,model);
  await select(page,model,'active');
  await expect(dialog).toContainText((locale==='en'?'Current turn':'当前回合')+' · Fixture adapter · '+model);
  await expect(dialog).toContainText(readTime);
  await expect(dialog).toContainText('68%');
  await expect(dialog.getByRole('status')).toHaveCount(0);
  expect(calls).toEqual(['passive','foreground','foreground']);
  await expect(dialog.getByRole('button',{name:/reset|重置/i})).toHaveCount(0);
  await expect(badge).not.toContainText('%');
  expect(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
  await page.screenshot({path:info.outputPath('one-time-usage.png')});
  await page.keyboard.press('Escape');
  await expect(badge).toBeFocused();
  expect(await badge.evaluate(el=>{
    const box=el.getBoundingClientRect(),toolbar=el.closest('.session-toolbar')!.getBoundingClientRect();
    return box.width>=44&&box.height>=44&&box.left>=toolbar.left&&box.right<=toolbar.right;
  })).toBe(true);
  await page.screenshot({path:info.outputPath('usage-focus.png')});
  await expect(dialog).toHaveCount(0);
  available=false;
  await badge.click();
  await expect(dialog.getByRole('alert')).toBeVisible();
  await expect(dialog).not.toContainText('68%');
  expect(calls.filter(mode=>mode==='foreground')).toHaveLength(3);
  available=true;
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await expect(dialog).toContainText('68%');
  expect(calls.filter(mode=>mode==='foreground')).toHaveLength(4);
  await page.evaluate(()=>{
    Object.defineProperty(document,'hidden',{configurable:true,value:true});
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(dialog).not.toContainText('68%');
  expect(calls).toEqual(['passive','foreground','foreground','foreground','foreground']);
  await page.evaluate(()=>{
    Reflect.deleteProperty(document,'hidden');
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(dialog).toContainText('68%');
  await select(page,'flash');
  await expect(dialog).toHaveCount(0);
  await expect.poll(()=>calls).toEqual(['passive','foreground','foreground','foreground','foreground','foreground','passive']);
  await expect(page.getByRole('textbox',{name:'Draft'})).toHaveValue('Unsent draft');
  expect(pageErrors).toEqual([]);
});

test('Antigravity samples before opening details and keeps the focused view through detail close',async({page},info)=>{
  const calls:{model:string|null;fresh:boolean;passive:boolean}[]=[];
  await page.setViewportSize({width:390,height:900});
  await page.addInitScript(()=>localStorage.setItem('codex-web:locale:v1','en'));
  await page.route('**/api/agents/antigravity/usage*',async route=>{
    const query=new URL(route.request().url()).searchParams,model=query.get('model');
    calls.push({model,fresh:query.get('fresh')==='true',passive:route.request().headers()['x-codex-read-mode']==='passive'});
    const sample=reading(model??undefined,'view');
    const gemini={...sample.group!,id:'gemini',label:'Gemini Models',shortLabel:'Gemini'};
    const other={...gemini,id:'3p',label:'Claude and GPT models',shortLabel:'Claude/GPT',windows:[{remainingPercent:30}]};
    await route.fulfill({json:model?{...sample,group:{...gemini,windows:[{remainingPercent:0},{remainingPercent:70}]}}:{...sample,group:undefined,groups:[gemini,other]}});
  });
  await page.goto('/tests/conversation-usage.html');
  await page.bringToFront();
  await select(page,undefined,'next','antigravity');
  const badge=page.locator('[data-conversation-usage]');
  await expect(badge).toContainText('Gemini 68% · Claude/GPT unknown');
  await expect(badge).toHaveAccessibleName(/Gemini Models 68% · Claude and GPT models unknown/);
  expect(calls).toEqual([{model:null,fresh:false,passive:true}]);
  await badge.focus();
  await page.screenshot({path:info.outputPath('antigravity-summary-focus.png')});
  await page.keyboard.press('Enter');
  const dialog=page.getByRole('dialog');
  await expect(dialog).toContainText('CLI quota sample for this page');
  await expect(dialog).toContainText('The source returned only some of the quota windows.');
  expect(calls).toHaveLength(1);
  await page.keyboard.press('Escape');
  await expect(badge).toBeFocused();
  await expect(badge).toContainText('68%');
  await select(page,'gemini-4-neon','next','antigravity');
  await expect(badge).toContainText('0%');
  await badge.click();
  await dialog.getByRole('button',{name:'Refresh',exact:true}).click();
  await expect.poll(()=>calls).toEqual([{model:null,fresh:false,passive:true},{model:'gemini-4-neon',fresh:false,passive:true},{model:'gemini-4-neon',fresh:true,passive:false}]);
  await expect(dialog).toContainText('0%');
});

test('Antigravity retires pre-focus reads, expires and retries only while observed',async({page},info)=>{
  await page.clock.install();
  const first=Promise.withResolvers<void>(),afterReset=Promise.withResolvers<void>(),pendingLogout=Promise.withResolvers<void>();
  const calls:boolean[]=[];
  const initial=Date.now();
  await page.route('**/api/agents/antigravity/usage*',async route=>{
    const query=new URL(route.request().url()).searchParams,model=query.get('model')!;
    const count=calls.push(query.get('fresh')==='true'),sample=reading(model,'view');
    if(count===1){await first.promise;await route.fulfill({json:{...sample,group:{...sample.group,label:'Previous window'}}}).catch(()=>{});return;}
    if(count===2){await route.fulfill({json:{...sample,expiresAt:initial+10_000}});return;}
    if(count===3){await afterReset.promise;await route.fulfill({json:{agentId:'antigravity',model,status:'unavailable',reason:'network-failed'}});return;}
    if(count===5)await pendingLogout.promise;
    await route.fulfill({json:{...sample,readAt:initial+30_000}}).catch(()=>{});
  });
  await page.goto('/tests/conversation-usage.html');
  await page.bringToFront();
  await select(page,'gemini-4-neon','next','antigravity');
  await expect.poll(()=>calls).toEqual([false]);
  await page.evaluate(()=>window.dispatchEvent(new Event('blur')));
  await page.clock.fastForward(1000);
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await expect.poll(()=>calls).toEqual([false,true]);
  first.resolve();
  const badge=page.locator('[data-conversation-usage]');
  await expect(badge).toContainText('68%');
  await page.clock.fastForward(10_000);
  await expect(badge).toContainText('已过期');
  await expect.poll(()=>calls).toEqual([false,true,false]);
  await badge.click();
  const dialog=page.getByRole('dialog');
  await expect(dialog).not.toContainText('Previous window');
  afterReset.resolve();
  await expect(dialog.getByRole('alert')).toContainText('连接额度服务失败');
  await page.screenshot({path:info.outputPath('antigravity-network-failed.png')});
  await page.clock.fastForward(14_000);
  expect(calls).toHaveLength(3);
  await page.clock.fastForward(1000);
  await expect.poll(()=>calls).toHaveLength(4);
  await expect(dialog).toContainText('68%');
  await dialog.getByRole('button',{name:'刷新',exact:true}).click();
  await expect.poll(()=>calls).toHaveLength(5);
  await page.evaluate(()=>window.dispatchEvent(new Event('auth-lost')));
  pendingLogout.resolve();
  await expect(dialog).toHaveCount(0);
  await page.clock.fastForward(60_000);
  await expect(badge).not.toContainText('%');
  expect(calls).toHaveLength(5);
});

for(const [width,locale] of [[1440,'zh-CN'],[390,'en']] as const)test(`Antigravity usage on the new task and history at ${width}px in ${locale}`,async({page},info)=>{
  const errors:string[]=[],usageRequests:string[]=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.setViewportSize({width,height:900});
  await page.addInitScript(locale=>{
    localStorage.setItem('codex-web:locale:v1',locale);
    localStorage.setItem('codex-web.agent','antigravity');
    window.EventSource=class extends EventTarget{close(){}} as unknown as typeof EventSource;
  },locale);
  await page.route('**/api/**',async route=>{
    const url=new URL(route.request().url()),model=url.searchParams.get('model')??undefined;
    const catalog={models:[{id:'gemini-4-neon',label:'Neon'}]};
    let json:object={data:[],files:[],nextCursor:null};
    if(url.pathname.endsWith('/usage'))usageRequests.push(url.pathname);
    if(url.pathname==='/api/auth/session')json={authenticated:true,csrfToken:'fixture'};
    if(url.pathname==='/api/projects')json={projects:[],workRoot:'C:/isolated'};
    if(url.pathname==='/api/project-catalog')json={state:'ready',projects:[],workspaces:[]};
    if(url.pathname==='/api/agents')json={agents:[{id:'antigravity',label:'Antigravity',view:'standard',available:true,conversation:true}]};
    if(url.pathname==='/api/agent-conversations/usage-fixture')json={id:'usage-fixture',agentId:'antigravity',title:'Fixture history',model:'gemini-4-neon',version:1,turns:[],window:{positions:[]},catalog};
    if(url.pathname.endsWith('/models'))json=catalog;
    if(url.pathname==='/api/account/usage')json={accountId:null};
    if(url.pathname==='/api/agents/antigravity/usage'){
      const now=Math.floor(Date.now()/1000),sample=reading(model,'view');
      const windows=(remainingPercent:number)=>[{remainingPercent,durationMinutes:300,resetsAt:now+3600},{remainingPercent:95,durationMinutes:10080,resetsAt:now+86_400}];
      const gemini={id:'gemini',label:'Gemini Models',shortLabel:'Gemini',windows:windows(83)};
      const other={id:'3p',label:'Claude and GPT models',shortLabel:'Claude/GPT',windows:windows(27)};
      json={...sample,group:model?gemini:undefined,groups:[gemini,other]};
    }
    await route.fulfill({json});
  });
  await page.goto('/',{waitUntil:'domcontentloaded'});
  await page.bringToFront();
  const badge=page.locator('[data-conversation-usage]');
  await expect(page.locator('.home textarea')).toBeVisible();
  await expect(badge).toContainText('Gemini 83% · Claude/GPT 27%');
  const box=await badge.evaluate(element=>({button:element.getBoundingClientRect().width,toolbar:element.parentElement!.scrollWidth,width:element.parentElement!.clientWidth,
    clipped:element.querySelector('.usage-headline')!.scrollWidth>element.querySelector('.usage-headline')!.clientWidth}));
  expect(box).toMatchObject({clipped:false});
  expect(box.toolbar).toBeLessThanOrEqual(box.width);
  expect(box.button).toBeGreaterThanOrEqual(44);
  await badge.focus();
  await page.screenshot({path:info.outputPath('agy-new-task-groups.png')});
  await page.keyboard.press('Enter');
  const dialog=page.getByRole('dialog');
  await expect(dialog).toContainText('Gemini Models');
  await expect(dialog).toContainText('Claude and GPT models');
  await page.keyboard.press('Escape');
  await expect(badge).toBeFocused();
  await page.goto('/agent-conversations/usage-fixture',{waitUntil:'domcontentloaded'});
  await expect(page.getByRole('heading',{name:'Fixture history'})).toBeVisible();
  await expect(badge).toContainText('83%');
  await badge.click();
  await expect(dialog).toContainText('Antigravity · gemini-4-neon');
  await expect(dialog.locator('.usage-group').filter({hasText:'Gemini Models'})).toContainText(locale==='zh-CN'?'当前模型':'Current model');
  await expect(dialog).toContainText('Claude and GPT models');
  await expect(dialog).toContainText('27%');
  await expect(dialog.getByText(locale==='zh-CN'?'5 小时':'5 hours',{exact:true})).toHaveCount(2);
  await expect(dialog.getByText(locale==='zh-CN'?'每周':'Weekly',{exact:true})).toHaveCount(2);
  await page.screenshot({path:info.outputPath('agy-history-usage.png')});
  expect([...new Set(usageRequests)]).toEqual(['/api/agents/antigravity/usage']);
  expect(errors).toEqual([]);
});
