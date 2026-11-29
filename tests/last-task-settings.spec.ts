import {expect,test,type Page,type TestInfo} from '@playwright/test';

type SharedSettings={revision:number,lastUsed:{model:string,effort:string|null}|null};
type SubmittedTask={model?:string,effort?:string,permissionMode?:string,prompt?:string,useLastTaskSettings?:boolean};

function mockTaskBackend(initial:SharedSettings={revision:0,lastUsed:null}){
  let shared=initial;
  const created:SubmittedTask[]=[],defaultWrites:unknown[]=[];
  const models=['model-a','model-b','model-c'].map(model=>({
    id:model,model,isDefault:model==='model-a',defaultReasoningEffort:'low',
    supportedReasoningEfforts:[{reasoningEffort:'low'},{reasoningEffort:'high'}],
  }));

  async function attach(page:Page){
    await page.exposeFunction('settingsAtSubscribe',()=>shared);
    await page.addInitScript(()=>{
      window.EventSource=class extends EventTarget{
        constructor(){
          super();
          window.taskStateSource=this;
          queueMicrotask(async()=>{
            const snapshot=await window.settingsAtSubscribe();
            this.dispatchEvent(new Event('ready'));
            this.dispatchEvent(new MessageEvent('last-task-settings',{data:JSON.stringify(snapshot)}));
          });
        }
        close(){}
      } as unknown as typeof EventSource;
    });
    await page.route('**/api/**',async route=>{
      const path=new URL(route.request().url()).pathname,method=route.request().method();
      if(path==='/api/auth/session')return route.fulfill({json:{authenticated:true,csrfToken:'test'}});
      if(path==='/api/projects')return route.fulfill({json:{projects:[],workRoot:'C:/isolated'}});
      if(path==='/api/project-catalog')return route.fulfill({json:{state:'ready',projects:[],workspaces:[]}});
      if(path==='/api/last-task-settings')return route.fulfill({json:shared});
      if(path==='/api/models')return route.fulfill({json:{data:models}});
      if(path==='/api/permission-modes')return route.fulfill({json:{
        model:'model-a',effort:'high',current:'ask',userVersion:'user-v1',
        modes:[{id:'ask',available:true},{id:'auto-review',available:true}],
      }});
      if(path==='/api/model-defaults'){
        defaultWrites.push(route.request().postDataJSON());
        return route.fulfill({status:409,json:{error:'配置已被其他程序修改',code:'SETTINGS_CONFLICT'}});
      }
      if(path==='/api/sessions'&&method==='POST'){
        const task:SubmittedTask=route.request().postDataJSON();
        created.push(task);
        const previous=task.useLastTaskSettings?shared.lastUsed:null;
        shared={revision:shared.revision+1,lastUsed:{model:task.model??previous?.model??'model-a',effort:task.effort??previous?.effort??'high'}};
        return route.fulfill({json:{threadId:'created-'+created.length,status:'idle',lastTaskSettings:shared}});
      }
      if(path==='/api/sessions')return route.fulfill({json:{data:[{id:'old',name:'Existing session'}],nextCursor:null}});
      if(path.endsWith('/release-on-leave'))return route.fulfill({json:{status:'released',handoffReady:true}});
      if(path.startsWith('/api/sessions/'))return route.fulfill({json:{
        thread:{id:path.split('/').at(-1),name:'Existing session',turns:[]},phase:'IDLE',model:'model-a',reasoningEffort:'low',
        permissions:{sandbox:{type:'workspaceWrite'},approvalPolicy:'on-request',approvalsReviewer:'user'},pending:[],
      }});
      return route.fulfill({json:{data:[],files:[]}});
    });
  }

  return {attach,created,defaultWrites,snapshot:()=>shared};
}

declare global {interface Window{taskStateSource:EventTarget;settingsAtSubscribe:()=>Promise<SharedSettings>;}}

const model=(page:Page)=>page.getByRole('combobox',{name:/^(模型|Model)$/});
const effort=(page:Page)=>page.getByRole('combobox',{name:/^(推理强度|Reasoning effort)$/});
const task=(page:Page)=>page.getByRole('textbox',{name:/^(任务|Task)$/});
const option=(select:ReturnType<typeof model>,value:string)=>select.locator(`option[value="${value}"]`);
const backToHome=(page:Page)=>page.getByRole('link',{name:/^＋ (新任务|New task)$/}).click();

async function seedOldSettings(page:Page){
  await page.addInitScript(()=>{
    const key='codex-web:turn-settings:v2';
    if(!localStorage.getItem(key))localStorage.setItem(key,JSON.stringify({model:'model-c',effort:'low',permissionMode:'auto-review'}));
  });
}

async function createTask(page:Page,prompt:string){
  await task(page).fill(prompt);
  await page.getByRole('button',{name:/^(开始任务|Start task) →$/}).click();
  await expect(page).toHaveURL(/\/sessions\/created-\d+$/);
}

async function sendSharedEvent(page:Page,settings:SharedSettings){
  await page.evaluate(value=>window.taskStateSource.dispatchEvent(new MessageEvent('last-task-settings',{data:JSON.stringify(value)})),settings);
}

async function verifyTurnOptions(page:Page,testInfo:TestInfo,locale:'zh'|'en',screen:'home'|'session'){
  const viewport=page.viewportSize()!;
  const permission=page.getByRole('button',{name:/^(审批方式：|Approval method:)/});
  await expect(page).toHaveURL(screen==='home'?/\/$/:/\/sessions\/old$/);
  await expect(page).toHaveTitle(screen==='home'?'Codex Web':'Existing session - Codex Web');
  const heading=screen==='session'?'Existing session':locale==='zh'?'新任务':'New task';
  await expect(page.getByRole('heading',{name:heading,exact:true})).toBeVisible();
  await expect(page.locator('vite-error-overlay')).toHaveCount(0);
  for(const width of [1440,390]){
    await page.setViewportSize({width,height:width===390?844:900});
    await model(page).focus();
    await page.keyboard.press('Tab');
    await expect(effort(page)).toBeFocused();
    await page.screenshot({path:testInfo.outputPath(`${screen}-${locale}-${width}-effort-focus.png`)});
    await page.keyboard.press('Tab');
    await expect(permission).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('menuitemradio').first()).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(permission).toBeFocused();
    const [m,e,p]=await Promise.all([model(page).boundingBox(),effort(page).boundingBox(),permission.boundingBox()]);
    expect(e!.x-(m!.x+m!.width)).toBeGreaterThanOrEqual(4);
    expect(Math.max(p!.x-(e!.x+e!.width),p!.y-(e!.y+e!.height))).toBeGreaterThanOrEqual(4);
    expect(p!.x+p!.width).toBeLessThanOrEqual(width);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  }
  await page.setViewportSize(viewport);
}

test('an empty shared record uses effective native settings and keeps only local approval preferences',async({page})=>{
  await mockTaskBackend().attach(page);
  await seedOldSettings(page);
  await page.goto('/');
  await expect(model(page)).toHaveValue('model-a');
  await expect(effort(page)).toHaveValue('high');
  await expect(model(page).locator('option').filter({hasText:'上一次'})).toHaveCount(0);
  await expect(effort(page).locator('option').filter({hasText:'上一次'})).toHaveCount(0);
  await expect(page.getByRole('button',{name:'审批方式：帮我批准'})).toBeVisible();
});

for(const sharedEffort of [null,'retired']){
  test(`a shared model preserves its ${sharedEffort===null?'inherited':'unlisted'} effort`,async({page},testInfo)=>{
    await mockTaskBackend({revision:1,lastUsed:{model:'model-b',effort:sharedEffort}}).attach(page);
    await page.goto('/');
    await expect(model(page)).toHaveValue('model-b');
    await expect(effort(page)).toHaveValue(sharedEffort??'');
    await expect(option(effort(page),'')).toHaveText('沿用当前配置');
    if(sharedEffort)await expect(option(effort(page),sharedEffort)).toHaveText(sharedEffort+'（上一次）');
    if(sharedEffort===null){
      await page.setViewportSize({width:390,height:844});
      await model(page).focus();
      await page.keyboard.press('Tab');
      await expect(effort(page)).toBeFocused();
      await page.screenshot({path:testInfo.outputPath('home-zh-390-inherited-effort.png')});
    }
    await model(page).selectOption('model-a');
    await model(page).selectOption('model-b');
    await expect(effort(page)).toHaveValue('low');
  });
}

for(const locale of ['zh','en'] as const){
  test(`a model missing from the catalog remains available for the last task and its draft (${locale})`,async({page},testInfo)=>{
    const backend=mockTaskBackend({revision:1,lastUsed:{model:'model-next',effort:'xhigh'}});
    await backend.attach(page);
    await page.addInitScript(value=>localStorage.setItem('codex-web:locale:v1',value),locale==='zh'?'zh-CN':'en');
    await page.goto('/');
    const chosen=model(page),strength=effort(page);
    await expect(chosen).toHaveValue('model-next');
    await expect(strength).toHaveValue('xhigh');
    const missing=option(chosen,'model-next');
    await expect(missing).toHaveText(locale==='zh'?'model-next（上一次）':'model-next (last used)');
    expect(await missing.evaluate(node=>(node as HTMLOptionElement).hidden)).toBe(false);
    await verifyTurnOptions(page,testInfo,locale,'home');
    await chosen.selectOption('model-a');
    await chosen.selectOption('model-next');
    await expect(strength).toHaveValue('xhigh');
    await chosen.selectOption('__refresh_models__');
    await expect(chosen).toHaveValue('model-next');
    await expect(strength).toHaveValue('xhigh');
    await createTask(page,'Keep my chosen model');
    expect(backend.created).toEqual([expect.objectContaining({model:'model-next',effort:'xhigh'})]);
  });
}

test('accepted new-task settings reach another browser at entry and on return to the foreground',async({page,browser,baseURL},testInfo)=>{
  const backend=mockTaskBackend();
  const other=await browser.newContext({baseURL,locale:'en-US',viewport:{width:1440,height:900}});
  try{
    const b=await other.newPage();
    const errors:string[]=[];
    b.on('pageerror',error=>errors.push(error.message));
    await backend.attach(page);
    await backend.attach(b);
    await seedOldSettings(b);
    await page.goto('/');
    await expect(model(page)).toHaveValue('model-a');
    await model(page).selectOption('model-b');
    await effort(page).selectOption('high');
    await createTask(page,'First task');
    await expect(page.getByRole('status').filter({hasText:'任务已创建，但'})).toBeVisible();
    expect(backend.created).toHaveLength(1);
    expect(backend.created[0]).toMatchObject({model:'model-b',effort:'high'});

    await b.goto('/');
    await expect(model(b)).toHaveValue('model-b');
    await expect(effort(b)).toHaveValue('high');
    await expect(option(model(b),'model-b')).toHaveText('model-b (last used)');
    await expect(option(effort(b),'high')).toHaveText('high (last used)');
    await expect(b.getByRole('button',{name:'Approval method: Review for me'})).toBeVisible();
    expect(backend.defaultWrites).toEqual([expect.objectContaining({model:'model-b',effort:'high',expectedVersion:'user-v1',lastTaskRevision:1})]);
    await verifyTurnOptions(b,testInfo,'en','home');
    await b.getByRole('link',{name:'Existing session'}).click();
    await expect(model(b)).toHaveValue('model-a');
    await expect(effort(b)).toHaveValue('low');
    await expect(option(model(b),'model-b')).toHaveText('model-b (last used)');
    await verifyTurnOptions(b,testInfo,'en','session');
    await backToHome(b);
    await expect(model(b)).toHaveValue('model-b');

    const returnReads:string[]=[];
    b.on('request',request=>{if(new URL(request.url()).pathname==='/api/last-task-settings')returnReads.push(request.url());});
    await b.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pagehide')));
    await backToHome(page);
    await model(page).selectOption('model-a');
    await effort(page).selectOption('low');
    await createTask(page,'Second task');
    await expect(model(b)).toHaveValue('model-b');
    await b.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pageshow')));
    await expect(model(b)).toHaveValue('model-a');
    await expect(effort(b)).toHaveValue('low');
    await expect(option(model(b),'model-a')).toHaveText('model-a (last used)');
    await expect(option(effort(b),'low')).toHaveText('low (last used)');
    expect(returnReads,'the event stream delivers the latest settings on return').toEqual([]);
    await expect(b.getByRole('button',{name:'Approval method: Review for me'})).toBeVisible();
    await createTask(b,'Reuse task defaults');
    expect(backend.created.at(-1)).toMatchObject({useLastTaskSettings:true,permissionMode:'auto-review'});
    expect(backend.created.at(-1)).not.toHaveProperty('model');
    expect(backend.created.at(-1)).not.toHaveProperty('effort');
    expect(errors).toEqual([]);
  }finally{
    await other.close();
  }
});

test('shared events update last-used labels without replacing a manual draft or its inherit choice',async({page,browser,baseURL},testInfo)=>{
  const backend=mockTaskBackend();
  const other=await browser.newContext({baseURL,locale:'zh-CN',viewport:{width:1440,height:900}});
  try{
    const b=await other.newPage();
    const errors:string[]=[];
    b.on('pageerror',error=>errors.push(error.message));
    await backend.attach(page);
    await backend.attach(b);
    await b.goto('/');
    await expect(model(b)).toHaveValue('model-a');
    await model(b).selectOption('model-b');
    await effort(b).selectOption('high');
    await task(b).fill('Retain this draft');

    await page.goto('/');
    await expect(model(page)).toHaveValue('model-a');
    await model(page).selectOption('model-b');
    await effort(page).selectOption('low');
    await createTask(page,'First remote task');
    const firstSettings=backend.snapshot();
    await sendSharedEvent(b,firstSettings);
    await expect(option(model(b),'model-b')).toHaveText('model-b（上一次）');
    await expect(option(effort(b),'low')).toHaveText('low（上一次）');
    await expect(effort(b)).toHaveValue('high');
    await expect(task(b)).toHaveValue('Retain this draft');
    await verifyTurnOptions(b,testInfo,'zh','home');

    await model(b).selectOption({label:'沿用当前配置'});
    await effort(b).selectOption({label:'沿用当前配置'});
    await b.getByRole('link',{name:'Existing session'}).click();
    await expect(model(b)).toHaveValue('model-a');
    const settingsUrl='**/api/last-task-settings';
    const readStarted=Promise.withResolvers<void>(),releaseRead=Promise.withResolvers<void>();
    await b.route(settingsUrl,async route=>{
      readStarted.resolve();
      await releaseRead.promise;
      await route.fulfill({json:firstSettings});
    });
    try{
      // Hold a real initial read while a newer settings event reaches this screen.
      await backToHome(b);
      await readStarted.promise;
      await backToHome(page);
      await model(page).selectOption('model-c');
      await effort(page).selectOption('high');
      await createTask(page,'Second remote task');
      await sendSharedEvent(b,backend.snapshot());
      await expect(option(model(b),'model-c')).toHaveText('model-c（上一次）');

      const staleResponse=b.waitForResponse(settingsUrl);
      releaseRead.resolve();
      await (await staleResponse).finished();
      await b.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
      await expect(option(model(b),'model-c')).toHaveText('model-c（上一次）');
    }finally{
      releaseRead.resolve();
      await b.unroute(settingsUrl);
    }
    await expect(option(model(b),'model-b')).toHaveText('model-b');
    await expect(model(b)).toHaveValue('');
    await expect(effort(b)).toHaveValue('');
    await sendSharedEvent(b,firstSettings);
    await expect(option(model(b),'model-c')).toHaveText('model-c（上一次）');

    await b.getByRole('link',{name:'Existing session'}).click();
    await expect(model(b)).toHaveValue('model-a');
    await expect(effort(b)).toHaveValue('low');
    await verifyTurnOptions(b,testInfo,'zh','session');
    await backToHome(b);
    await expect(model(b)).toHaveValue('');
    await expect(effort(b)).toHaveValue('');
    await expect(task(b)).toHaveValue('Retain this draft');
    await createTask(b,'Retain this draft');
    expect(backend.created.at(-1)).toHaveProperty('prompt','Retain this draft');
    expect(backend.created.at(-1)).not.toHaveProperty('model');
    expect(backend.created.at(-1)).not.toHaveProperty('effort');
    expect(backend.created.at(-1)).not.toHaveProperty('useLastTaskSettings');
    expect(errors).toEqual([]);
  }finally{
    await other.close();
  }
});
