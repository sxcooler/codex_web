import {test,expect} from '@playwright/test';
import {nativeAgent} from './fixtures/native-agent.ts';
import {chooseWorkspaceModel,openWorkspaceModels,pickerDialog,pickerTrigger} from './fixtures/workspace-picker.mjs';
test('native async questions offer choices and custom answers, submit once and restore accepted state',async({page})=>{
  const posted:any[]=[];let answered=false;
  await page.addInitScript(()=>{window.EventSource=class extends EventTarget{constructor(){super();queueMicrotask(()=>this.dispatchEvent(new Event('ready')));}close(){}} as any;});
  await page.route('**/api/**',async route=>{
    const path=new URL(route.request().url()).pathname;let data:any={};
    if(path==='/api/auth/session')data={authenticated:true,csrfToken:'test'};
    else if(path==='/api/projects')data={projects:[]};else if(path==='/api/sessions')data={data:[],nextCursor:null};
    else if(path==='/api/models')data={data:[]};else if(path==='/api/permission-modes')data={modes:[]};
    else if(path==='/api/sessions/input')data={thread:{id:'input',turns:[{id:'t',status:'completed',items:[{id:'q',type:'agentMessage',delivery:'async',text:'Continue?\n- Yes\n- No',questions:[{title:'Continue?',options:['Yes','No']}]}]}]},phase:'IDLE',pending:[],inputAnswers:answered?{'t:q':{status:'accepted'}}:{}};
    else if(path.endsWith('/answer')){posted.push(route.request().postDataJSON());answered=true;data={status:'accepted'};}
    await route.fulfill({json:data});
  });
  await page.setViewportSize({width:390,height:844});await page.goto('/sessions/input');
  const form=page.getByRole('form',{name:'回答 Codex 提问'});
  await expect(form).toBeVisible();await form.getByRole('radio',{name:'Yes',exact:true}).check();expect(posted).toHaveLength(0);
  await form.getByLabel('其他回答').fill('Wait a minute');await form.getByRole('button',{name:'发送回答'}).click();
  await expect(form).toContainText('回答已发送');expect(posted).toHaveLength(1);expect(posted[0].answers).toEqual(['Wait a minute']);
  await page.reload();await expect(form).toContainText('回答已发送');expect(posted).toHaveLength(1);
});

for(const entry of ['/new', '/sessions/model-refresh'])test(`model menu refresh preserves settings and layout on ${entry}`,async({page},testInfo)=>{
  let refreshes=0,running=false;
  let finishRefresh=()=>{};const firstRefresh=new Promise<void>(resolve=>{finishRefresh=resolve;});
  const errors:string[]=[];page.on('pageerror',error=>errors.push(error.message));
  await page.clock.install();
  await page.addInitScript(()=>{window.EventSource=class extends EventTarget{constructor(){super();queueMicrotask(()=>this.dispatchEvent(new Event('ready')));}close(){}} as any;});
  await page.route('**/api/**',async route=>{
    const url=new URL(route.request().url()),path=url.pathname;let data:any={};
    if(path==='/api/auth/session'||path==='/api/auth/renew')data={authenticated:true,activityWorkbench:true,csrfToken:'test'};
    else if(path==='/api/agents')data={agents:[nativeAgent]};
    else if(path==='/api/projects')data={projects:[],workRoot:'C:/synthetic'};
    else if(path==='/api/project-catalog')data={state:'ready',projects:[],workspaces:[]};
    else if(path==='/api/sessions')data={data:[],nextCursor:null};
    else if(path==='/api/last-task-settings')data={revision:0,lastUsed:null};
    else if(path==='/api/permission-modes')data={current:'auto-review',modes:[{id:'auto-review',available:true}]};
    else if(path==='/api/sessions/model-refresh')data={thread:{id:'model-refresh',name:'模型设置回归',turns:[]},phase:running?'RUNNING':'IDLE',model:'old',reasoningEffort:'high',permissions:{sandbox:{type:'workspaceWrite'},approvalPolicy:'on-request',approvalsReviewer:'auto_review'},pending:[]};
    else if(path==='/api/models'){
      if(url.searchParams.has('refresh'))refreshes++;
      if(refreshes===1&&url.searchParams.has('refresh'))await firstRefresh;
      if(refreshes===2&&url.searchParams.has('refresh'))return route.fulfill({status:503,json:{error:'offline'}});
      data={data:(refreshes?['old','new']:['old']).map(id=>({id,model:id,displayName:id==='old'?'GPT-6-Astra':id,supportedReasoningEfforts:['high']}))};
    }
    await route.fulfill({json:data});
  });
  await page.goto(entry);
  const picker=pickerTrigger(page,'model'),effort=pickerTrigger(page,'effort'),notice=page.locator('.model-notice');
  const options=page.locator('.codex-turn-options');
  await chooseWorkspaceModel(page,'codex','old');
  await expect(picker).toHaveAttribute('title','GPT-6-Astra');await expect(effort).toHaveText('high');await expect(effort).toBeDisabled();
  await expect(page.locator('[data-catalog="refresh"]')).toHaveCount(0);
  for(const width of [320,390,1440]){
    await page.setViewportSize({width,height:900});
    const geometry=await options.locator('.next-turn-picker').evaluate(el=>{
      const group=el.querySelector('.next-turn-model')!.getBoundingClientRect();
      const permission=el.querySelector('[data-next-turn-trigger="permission"]')!.getBoundingClientRect();
      const targets=Array.from(el.querySelectorAll('[data-next-turn-trigger]'),item=>item.getBoundingClientRect().height);
      return {topDifference:permission.top-group.top,bottomDifference:permission.bottom-group.bottom,targets,gap:permission.left-group.right,wrappedGap:permission.top-group.bottom};
    });
    if(width===320&&geometry.topDifference>0){
      expect(geometry.wrappedGap).toBeCloseTo(6,1);
    }else{
      expect(geometry.topDifference).toBeCloseTo(0,1);
      expect(geometry.bottomDifference).toBeCloseTo(0,1);
      expect(geometry.gap).toBeCloseTo(width<=680?6:8,1);
    }
    if(width<=680)for(const height of geometry.targets)expect(height).toBeGreaterThanOrEqual(44);
    expect((await picker.boundingBox())!.width).toBeGreaterThan(80);
    expect((await effort.boundingBox())!.width).toBeGreaterThan(24);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    await options.screenshot({path:testInfo.outputPath(`picker-${width}.png`)});
  }
  const modelChevron=picker.locator('svg');
  const readOnlyEffort=(await effort.locator('span').boundingBox())!;
  expect((await modelChevron.boundingBox())!.x).toBeGreaterThan(readOnlyEffort.x+readOnlyEffort.width);
  await modelChevron.click();await expect(pickerDialog(page).locator('.next-turn-models')).toBeVisible();
  await page.keyboard.press('Escape');await expect(picker).toBeFocused();
  await page.setViewportSize({width:390,height:844});
  const height=await options.evaluate(el=>el.getBoundingClientRect().height);
  const models=await openWorkspaceModels(page),refresh=models.locator('[data-catalog="refresh"]'),newModel=models.locator('[data-model="new"]');
  await refresh.press('Enter');
  try{await expect(refresh).toBeDisabled();await expect(pickerDialog(page)).toBeVisible();}finally{finishRefresh();}
  await expect(newModel).toHaveCount(1);await expect(models.locator('[data-model="old"]')).toHaveAttribute('aria-checked','true');
  await page.keyboard.press('Escape');await expect(picker).toBeFocused();await expect(effort).toHaveText('high');
  await expect(notice).toContainText('已从 Codex');expect(await options.evaluate(el=>el.getBoundingClientRect().height)).toBe(height);
  await page.clock.fastForward(5000);await expect(notice).toHaveCount(0);
  await openWorkspaceModels(page);await refresh.press('Enter');await expect(options.locator('.option-error')).toContainText('无法读取 Codex 模型列表');
  await expect(newModel).toHaveCount(1);await expect(models.locator('[data-model="old"]')).toHaveAttribute('aria-checked','true');
  await page.keyboard.press('Escape');await expect(picker).toBeFocused();await expect(effort).toHaveText('high');
  await page.clock.fastForward(5000);await expect(notice).toHaveCount(0);
  await expect(options.locator('.option-error')).toContainText('无法读取 Codex 模型列表');
  if(entry!=='/new'){
    await page.setViewportSize({width:390,height:844});await page.getByRole('button',{name:'收起输入区',exact:true}).click();
    await page.evaluate(()=>window.scrollTo(0,1000));expect(await page.evaluate(()=>window.scrollY)).toBe(0);
    expect(await page.locator('.session-toolbar').evaluate(el=>el.getBoundingClientRect().top)).toBe(0);
    expect(await page.locator('.composer').evaluate(el=>el.getBoundingClientRect().bottom<=innerHeight)).toBe(true);
    running=true;await page.reload();await page.getByRole('button',{name:'展开输入',exact:true}).click();
    await expect(picker).toHaveText('old');await expect(effort).toBeDisabled();
    await openWorkspaceModels(page);await expect(picker).toHaveAttribute('title','GPT-6-Astra');await refresh.press('Enter');await expect(notice).toContainText('已从 Codex');
    await expect(models.locator('[data-model="old"]')).toHaveAttribute('aria-checked','true');
    await page.keyboard.press('Escape');await expect(picker).toBeFocused();await expect(effort).toHaveText('high');
  }
  expect(errors).toEqual([]);
});

test('composer keeps model, effort and permission aligned and keyboard accessible',async({page},testInfo)=>{
  await page.addInitScript(()=>{window.EventSource=class extends EventTarget{constructor(){super();queueMicrotask(()=>this.dispatchEvent(new Event('ready')));}close(){}} as any;});
  await page.route('**/api/**',async route=>{
    const path=new URL(route.request().url()).pathname;
    let data:any={};
    if(path==='/api/auth/session')data={authenticated:true,csrfToken:'test'};
    else if(path==='/api/projects')data={projects:[]};
    else if(path==='/api/sessions')data={data:[],nextCursor:null};
    else if(path==='/api/models')data={data:[{id:'sol',model:'sol',displayName:'GPT-6.2-Sol',supportedReasoningEfforts:['high','max']}]};
    else if(path==='/api/permission-modes')data={current:'auto-review',modes:[{id:'ask',available:true},{id:'auto-review',available:true}]};
    else if(path==='/api/sessions/composer-alignment')data={thread:{id:'composer-alignment',turns:[]},phase:'IDLE',model:'sol',reasoningEffort:'max',permissions:{sandbox:{type:'workspaceWrite'},approvalPolicy:'on-request',approvalsReviewer:'auto_review'},pending:[]};
    await route.fulfill({json:data});
  });
  await page.goto('/sessions/composer-alignment');
  const model=pickerTrigger(page,'model'),effort=pickerTrigger(page,'effort'),permission=pickerTrigger(page,'permission');
  await expect(model).toHaveText('sol');
  const list=await openWorkspaceModels(page);
  await expect(list.locator('[data-model="sol"]')).toHaveAttribute('aria-checked','true');
  await page.keyboard.press('Escape');
  await expect(model).toHaveText('GPT-6.2-Sol');
  await expect(effort).toHaveText('max');
  for(const [locale,label] of [['zh-CN','帮我批准'],['en','Review for me']]){
    await page.evaluate(locale=>{localStorage.setItem('codex-web:locale:v1',locale);window.dispatchEvent(new Event('locale-changed'));},locale);
    await expect(permission).toHaveText(label);
    for(const width of [1440,390]){
      await page.setViewportSize({width,height:900});
      const group=(await page.locator('.next-turn-model').boundingBox())!;
      const access=(await permission.boundingBox())!;
      expect(access.y).toBeCloseTo(group.y,1);
      expect(access.height).toBeCloseTo(group.height,1);
      expect(access.x-group.x-group.width).toBeCloseTo(width>680?8:6,1);
      if(width<=680)for(const trigger of [model,effort,permission]){
        const {width,height}=(await trigger.boundingBox())!;
        expect(Math.min(width,height)).toBeGreaterThanOrEqual(44);
      }
      for(const trigger of [effort,permission]){
        const text=(await trigger.locator('span').boundingBox())!;
        const chevron=(await trigger.locator('svg').boundingBox())!;
        expect(chevron.x).toBeGreaterThan(text.x+text.width);
      }
      await model.press('Enter');
      await expect(pickerDialog(page).locator('.next-turn-models')).toBeVisible();
      await page.keyboard.press('Escape');await expect(model).toBeFocused();
      await page.keyboard.press('Tab');await expect(effort).toBeFocused();
      await page.locator('.composer').screenshot({path:testInfo.outputPath(`${locale}-${width}.png`)});
      await page.keyboard.press('Enter');
      await expect(pickerDialog(page).locator('[data-effort="max"]')).toHaveAttribute('aria-checked','true');
      await page.keyboard.press('Escape');await expect(effort).toBeFocused();
      await page.keyboard.press('Tab');await expect(permission).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(pickerDialog(page).locator('[role="menuitemradio"][aria-checked="true"]')).toContainText(label);
      await page.keyboard.press('Escape');await expect(permission).toBeFocused();
    }
  }
});

for(const entry of ['/', '/sessions/row-anchor'])test('cascading efforts follow the browsed model on '+entry,async({page},info)=>{
  const ids=['sol','astra','terra','reserve','light','mini','last'];
  await page.addInitScript(()=>{window.EventSource=class extends EventTarget{constructor(){super();queueMicrotask(()=>this.dispatchEvent(new Event('ready')));}close(){}} as any;});
  await page.route('**/api/**',async route=>{
    const path=new URL(route.request().url()).pathname;
    let result:any={};
    if(path==='/api/auth/session')result={authenticated:true,csrfToken:'test'};
    if(path==='/api/projects')result={projects:[],workRoot:'C:/synthetic'};
    if(path==='/api/project-catalog')result={state:'ready',projects:[],workspaces:[]};
    if(path==='/api/last-task-settings')result={revision:1,lastUsed:{model:'astra',effort:'high'}};
    if(path==='/api/sessions')result={data:[],nextCursor:null};
    if(path==='/api/sessions/row-anchor')result={thread:{id:'row-anchor',name:'Model settings',turns:[]},phase:'IDLE',model:'astra',reasoningEffort:'high',pending:[]};
    if(path==='/api/permission-modes')result={model:'astra',effort:'high',current:'auto-review',modes:[{id:'auto-review',available:true}]};
    if(path==='/api/models')result={data:ids.map((id,i)=>({id,model:id,displayName:['GPT-6.2-Sol','GPT-6.2-Astra','GPT-6.1 Terra','GPT-Reserve','GPT-6.1-Sol','GPT-6-Astra','GPT-6-Sol'][i],supportedReasoningEfforts:['low','medium','high','xhigh','max','ultra']}))};
    await route.fulfill({json:result});
  });
  await page.goto(entry);
  const list=await openWorkspaceModels(page),panel=pickerDialog(page).locator('.next-turn-efforts');
  await expect(list.locator('[data-model="astra"]')).toBeVisible();
  await page.evaluate(async()=>{await document.fonts.ready;await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));});
  const before=(await list.boundingBox())!;
  for(const key of ['sol','astra','reserve','last']){
    const row=list.locator('[data-model="'+key+'"]');
    await row.hover();await expect(row).toHaveAttribute('aria-expanded','true');await expect(panel).toBeVisible();
    const item=(await row.boundingBox())!,child=(await panel.boundingBox())!;
    expect(Math.abs(child.y-Math.max(8,Math.min(item.y,900-8-child.height)))).toBeLessThanOrEqual(2);
    const parent=(await list.boundingBox())!;
    expect(child.x-parent.x-parent.width).toBeCloseTo(4,0);
    expect((await list.boundingBox())!.y).toBeCloseTo(before.y,0);
    if(key==='astra'||key==='last')await page.screenshot({path:info.outputPath('desktop-'+key+'.png')});
  }
  await list.locator('[data-model="astra"]').press('ArrowRight');await expect(panel.locator(':focus')).toHaveCount(1);
  await page.keyboard.press('ArrowLeft');await expect(list.locator('[data-model="astra"]')).toBeFocused();
  await page.keyboard.press('Escape');await expect(pickerTrigger(page,'model')).toBeFocused();
  const edge=await page.addStyleTag({content:'.next-turn-picker{position:fixed;bottom:12px;right:12px;z-index:2}'});
  await openWorkspaceModels(page);const edgeRow=list.locator('[data-model="last"]');await edgeRow.hover();
  await expect(pickerDialog(page)).toHaveAttribute('data-side','left');
  const leftChild=(await panel.boundingBox())!,rightParent=(await list.boundingBox())!;
  expect(rightParent.x-leftChild.x-leftChild.width).toBeCloseTo(4,0);
  await page.screenshot({path:info.outputPath('flipped-at-edge.png')});
  // Keep the pointer off rows that move under it when the list shrinks.
  await page.mouse.move(0,0);
  await expect(edgeRow).toHaveAttribute('aria-expanded','true');
  const large=await page.addStyleTag({content:'.next-turn-efforts{height:80vh}'});
  await expect.poll(async()=>{
    const row=(await edgeRow.boundingBox())!,child=(await panel.boundingBox())!;
    return Math.abs(child.y-Math.max(8,Math.min(row.y,900-8-child.height)));
  }).toBeLessThanOrEqual(2);
  await large.evaluate(el=>el.remove());
  const clipped=await page.addStyleTag({content:'.next-turn-models{max-height:135px}'});
  await list.evaluate(el=>{el.scrollTop=0;});
  await expect(panel).toHaveCount(0);
  await clipped.evaluate(el=>el.remove());
  await page.keyboard.press('Escape');await edge.evaluate(el=>el.remove());
  await page.setViewportSize({width:390,height:844});
  await page.evaluate(()=>{localStorage.setItem('codex-web:locale:v1','en');window.dispatchEvent(new Event('locale-changed'));});
  await openWorkspaceModels(page);await list.locator('[data-model="astra"]').click();
  await expect(panel).toBeVisible();await expect(list).toHaveCount(0);
  expect((await panel.locator('button').first().boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await page.screenshot({path:info.outputPath('mobile-effort-en.png')});
  await page.keyboard.press('Escape');await expect(list.locator('[data-model="astra"]')).toBeFocused();
});
