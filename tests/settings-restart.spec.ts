import { test, expect, type Page } from '@playwright/test';

async function setup(page:Page, scenario='idle'){
  const calls:string[]=[],checks:string[]=[],writes:unknown[]=[],errors:string[]=[];
  let restart:any={available:true,status:'idle'};
  page.on('pageerror',error=>errors.push(error.message));
  page.on('dialog',async dialog=>{errors.push('Unexpected browser dialog');await dialog.dismiss();});
  await page.route('**/api/**',async route=>{
    const {pathname:path,search}=new URL(route.request().url());let data:any={};
    if(path==='/api/auth/session')data={authenticated:true,csrfToken:'test'};
    else if(path==='/api/projects')data={projects:[]};
    else if(path==='/api/sessions')data={data:[],nextCursor:null};
    else if(path==='/api/settings')data={origin:'http://localhost',nodeVersion:'test',runtime:{},...(scenario==='legacy'?{}:{webRestart:restart})};
    else if(path==='/api/runtime/restart-check'){
      checks.push(path+search);
      const native=search==='?scope=native';
      data={checkedAt:'2026-10-22T06:00:00Z',complete:true,sessions:scenario==='busy'?[{threadId:'fixture-active',turnId:'fixture-turn',name:'Fixture active',kind:'running',category:'session'}]:[],blockers:[],issues:[],canRestart:scenario!=='busy',canForce:scenario==='busy',version:(native?'b':'a').repeat(64),...(scenario==='idle'&&!native?{activities:[]}:{})};
    }
    else if(path==='/api/models/reload'){calls.push(path);writes.push(route.request().postDataJSON());data={data:[]};}
    else if(path==='/api/server/restart'){
      if(scenario==='legacy')return route.fulfill({status:404,json:{error:'Not found'}});
      if(route.request().method()==='POST'){calls.push(path);writes.push(route.request().postDataJSON());restart={available:true,status:'scheduled',attemptId:route.request().postDataJSON().attemptId,scheduledAt:new Date(Date.now()+5_000).toISOString()};}
      data=restart;
    }
    await route.fulfill({json:data});
  });
  return {calls,checks,writes,errors};
}

for(const width of [390,1440])test(`settings uses an in-page confirmation and checks native activity at ${width}px`,async({page})=>{
  const {calls,checks,writes,errors}=await setup(page);
  await page.setViewportSize({width,height:900});await page.goto('/settings?section=web');
  await expect(page.getByRole('heading',{name:'设置',exact:true})).toBeVisible();
  await expect(page.getByText(/仅在本机 Codex App Server/)).not.toBeVisible();
  for(const name of ['重启Codex','重启 Web 服务']){
    const button=page.getByRole('button',{name,exact:true}),before=calls.length,native=name==='重启Codex';
    await button.click();
    const dialog=page.getByRole('dialog',{name:name+'？'});
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(native?'此 Web 服务管理的 Codex 后台':'此 Web 服务管理的前台会话和后台任务');
    await expect(dialog).not.toContainText('其他设备');
    if(name==='重启 Web 服务')await expect(dialog).toContainText('预检通过后将在 5 秒后重启');
    await expect(dialog.getByRole('button',{name:'取消',exact:true})).toBeFocused();
    await expect(dialog.getByRole('button',{name:'重启',exact:true})).toBeEnabled();
    expect(checks.at(-1)).toBe('/api/runtime/restart-check'+(native?'?scope=native':''));
    await page.screenshot({path:`.local/web/restart-dialog-${name==='重启Codex'?'codex':'web'}-${width}.png`});
    await page.keyboard.press('Escape');await expect(dialog).not.toBeVisible();await expect(button).toBeFocused();
    expect(calls).toHaveLength(before);
    await button.click();await dialog.getByRole('button',{name:'取消',exact:true}).click();expect(calls).toHaveLength(before);
    await button.click();await dialog.getByRole('button',{name:'重启',exact:true}).click();
    await expect.poll(()=>calls.length).toBe(before+1);await expect(dialog).not.toBeVisible();
    if(name==='重启Codex')await expect(button).toBeEnabled();
  }
  await expect(page.getByRole('status').filter({hasText:'已安排'})).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  expect(calls).toEqual(['/api/models/reload','/api/server/restart']);expect(errors).toEqual([]);
  expect(writes).toEqual([{mode:'normal',version:'b'.repeat(64)},{confirmed:true,mode:'normal',version:'a'.repeat(64),attemptId:expect.stringMatching(/^[a-f0-9]{32}$/)}]);
});

for(const scenario of ['legacy','busy'])test(`restart explains ${scenario} only after opening its dialog`,async({page})=>{
  const {calls,errors}=await setup(page,scenario);await page.goto('/settings?section=web');
  const button=page.getByRole('button',{name:'重启 Web 服务',exact:true});await expect(button).toBeEnabled();
  await expect(page.getByText(/当前后端尚不支持|仍有活动任务/)).not.toBeVisible();
  await button.click();const dialog=page.getByRole('dialog',{name:'重启 Web 服务？'});
  if(scenario==='legacy'){await expect(dialog.getByRole('alert')).toContainText('后端尚未加载重启接口');await expect(dialog.getByRole('button',{name:'重启',exact:true})).toBeDisabled();}
  else{await expect(dialog).toContainText('Fixture active');await expect(dialog.getByRole('button',{name:'强制重启',exact:true})).toBeEnabled();}
  await dialog.getByRole('button',{name:'取消',exact:true}).click();
  expect(calls).toEqual([]);expect(errors).toEqual([]);
});

for(const [locale,width] of [['zh-CN',390],['en',1440]] as const)test(`restart correlates a lost POST with its own result at ${width}px`,async({page},info)=>{
  const en=locale==='en',queried:string[]=[],writes:string[]=[],previous={status:'success',scheduledAt:'2026-10-22T06:00:00Z',legacy:true};
  let attempt='',protocol=true,exitPending=true,result='unknown';
  await page.addInitScript(value=>localStorage.setItem('codex-web:locale:v1',value),locale);
  await page.setViewportSize({width,height:900});
  await page.route('**/api/**',async route=>{
    const {pathname,searchParams}=new URL(route.request().url());
    const capability={available:protocol,unavailableReason:protocol?undefined:'protocol',instance:'e'.repeat(64)};
    if(pathname==='/api/auth/session')return route.fulfill({json:{authenticated:true,csrfToken:'test'}});
    if(pathname==='/api/projects')return route.fulfill({json:{projects:[]}});
    if(pathname==='/api/sessions')return route.fulfill({json:{data:[],nextCursor:null}});
    if(pathname==='/api/settings')return route.fulfill({json:{runtime:{},webRestart:{...capability,...previous}}});
    if(pathname==='/api/runtime/restart-check')return route.fulfill({json:{checkedAt:'2026-10-22T06:00:00Z',complete:true,sessions:[],
      blockers:exitPending?['runtimeExit']:[],issues:[],canRestart:!exitPending,canForce:false,version:'a'.repeat(64)}});
    if(pathname==='/api/server/restart'){
      if(route.request().method()==='POST'){
        const body=route.request().postDataJSON();expect(body.expectedInstance).toBe('e'.repeat(64));
        attempt=body.attemptId;writes.push(attempt);return route.abort('failed');
      }
      const id=searchParams.get('attemptId');
      if(id){queried.push(id);return route.fulfill({json:{...capability,status:result,attemptId:attempt,history:previous,
        ...(result==='failed'?{stage:'verification',finishedAt:'2026-10-22T06:10:00Z'}:{})}});}
      return route.fulfill({json:{...capability,...previous}});
    }
    return route.fulfill({json:{}});
  });
  await page.goto('/settings?section=web');
  const restart=page.getByRole('button',{name:en?'Restart Web service':'重启 Web 服务',exact:true});
  const dialog=page.getByRole('dialog'),confirm=dialog.getByRole('button',{name:en?'Restart':'重启',exact:true});
  protocol=false;await restart.click();
  await expect(dialog.getByRole('alert')).toContainText(en?'older maintenance protocol':'维护协议版本过低');
  await expect(confirm).toBeDisabled();
  await page.screenshot({path:info.outputPath('maintenance-protocol.png')});
  await page.keyboard.press('Escape');await expect(restart).toBeFocused();
  protocol=true;await restart.click();
  await expect(dialog).toContainText(en?'exit':'退出');
  await expect(confirm).toBeDisabled();
  await page.screenshot({path:info.outputPath('native-exit-pending.png')});
  exitPending=false;await expect(confirm).toBeEnabled();
  await confirm.click();await expect(dialog).not.toBeVisible();
  const current=page.locator('.web-restart-current'),history=page.locator('.web-restart-history');
  await expect(current).toContainText(en?'needs verification':'结果待核实');
  await expect(history).toContainText(en?'Succeeded':'成功');
  await expect(history.locator('summary')).toContainText(en?'Legacy receipt':'旧版回执');
  await history.scrollIntoViewIfNeeded();
  await page.screenshot({path:info.outputPath('unconfirmed-and-legacy-history.png')});
  await page.reload();
  await expect(current).toContainText(en?'needs verification':'结果待核实');
  await expect(current.getByRole('button',{name:en?'Check restart result':'检查重启结果'})).toBeEnabled();
  result='failed';
  await page.evaluate(()=>window.dispatchEvent(new Event('online')));
  await expect(current).toContainText(en?'verification of the new instance failed':'新实例未通过验证');
  await current.scrollIntoViewIfNeeded();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await page.screenshot({path:info.outputPath('current-verification-failure.png')});
  expect(writes).toEqual([expect.stringMatching(/^[a-f0-9]{32}$/)]);
  expect(queried.length).toBeGreaterThan(0);expect(queried.every(id=>id===attempt)).toBe(true);
});
