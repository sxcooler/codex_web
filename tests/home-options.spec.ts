import {chooseWorkspaceModel,openWorkspaceModels,pickerTrigger} from './fixtures/workspace-picker.mjs';
import {test,expect} from '@playwright/test';

const workRoot='C:/isolated';
const emptyProjectCatalog={state:'ready',projects:[],workspaces:[]};

test('recent sessions are links and new task settings merge with native defaults',async({page})=>{
  const models=['model-a','model-b'].map(model=>({id:model,model,displayName:model,isDefault:model==='model-a',supportedReasoningEfforts:['low','high'].map(reasoningEffort=>({reasoningEffort})),defaultReasoningEffort:'low'}));
  const writes:any[]=[],created:any[]=[],errors:string[]=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.addInitScript(()=>{window.EventSource=class extends EventTarget{constructor(){super();queueMicrotask(()=>this.dispatchEvent(new Event('ready')));}close(){}} as any;});
  await page.route('**/api/**',async route=>{
    const url=new URL(route.request().url()),path=url.pathname;let data:any={};
    if(path==='/api/auth/session')data={authenticated:true,activityWorkbench:true,csrfToken:'test'};
    else if(path==='/api/projects')data={projects:[],workRoot};
    else if(path==='/api/project-catalog')data=emptyProjectCatalog;
    else if(path==='/api/last-task-settings')data=created.length?{revision:1,lastUsed:{model:'model-b',effort:'high'}}:{revision:0,lastUsed:null};
    else if(path==='/api/models')data={data:models};
    else if(path==='/api/permission-modes')data={model:'model-a',effort:'high',current:'ask',modes:[{id:'ask',available:true}],userVersion:'user-v1'};
    else if(path==='/api/model-defaults'){writes.push(route.request().postDataJSON());data={model:writes.at(-1).model,effort:writes.at(-1).effort,effectiveModel:'model-a',effectiveEffort:writes.at(-1).effort};}
    else if(path==='/api/sessions'&&route.request().method()==='GET')data={data:[{id:'old',name:'已有会话'}],nextCursor:null};
    else if(path==='/api/sessions'){created.push(route.request().postDataJSON());data={threadId:'new',status:'started',lastTaskSettings:{revision:1,lastUsed:{model:'model-b',effort:'high'}}};}
    else if(path==='/api/sessions/old')data={thread:{id:'old',name:'已有会话',turns:[]},phase:'IDLE',model:'model-a',reasoningEffort:'high',permissions:{sandbox:{type:'readOnly'},approvalPolicy:'on-request',approvalsReviewer:'user'},pending:[]};
    else if(path==='/api/sessions/new')data={thread:{id:'new',name:'新会话',turns:[{id:'turn',items:[{id:'user',type:'userMessage',clientId:created[0]?.clientRequestId,content:[{type:'text',text:'开始'}]}]}]},phase:'IDLE',pending:[]};
    else if(path.endsWith('/release-on-leave'))data={status:'released',handoffReady:true};
    await route.fulfill({json:data});
  });
  await page.goto('/new');
  const model=pickerTrigger(page,'model'),effort=pickerTrigger(page,'effort');
  await expect(model).toHaveText('model-a');await expect(effort).toHaveText('high');
  const list=await openWorkspaceModels(page);
  await expect(list.locator('[data-model="model-a"]')).toHaveAttribute('aria-checked','true');
  await page.keyboard.press('Escape');
  await effort.press('Enter');
  await expect(page.locator('[data-effort="high"]')).toHaveAttribute('aria-checked','true');
  await page.keyboard.press('Escape');
  const link=page.getByRole('link',{name:'已有会话',exact:true});
  await expect(link).toHaveAttribute('href','/sessions/old');
  await link.click();await expect(page).toHaveURL(/\/sessions\/old$/);await expect(link).toHaveAttribute('aria-current','page');
  await chooseWorkspaceModel(page,'codex','model-b','low');await expect(effort).toHaveText('low');
  expect(writes).toHaveLength(0);
  await page.getByRole('link',{name:'＋ 新任务',exact:true}).click();
  await expect(model).toHaveText('model-a');
  await chooseWorkspaceModel(page,'codex','model-b','high');
  await page.getByRole('textbox',{name:'任务',exact:true}).fill('开始');
  await page.getByRole('button',{name:'开始任务 →'}).click();
  await expect(page).toHaveURL(/\/sessions\/new$/);
  await expect.poll(()=>writes.length).toBe(1);
  await expect(page.getByRole('status').filter({hasText:'当前项目配置覆盖了模型或推理强度'})).toBeVisible();
  expect(writes[0]).toEqual({model:'model-b',effort:'high',expectedVersion:'user-v1',lastTaskRevision:1});
  expect(created[0]).toMatchObject({model:'model-b',effort:'high'});
  await page.getByRole('link',{name:'＋ 新任务',exact:true}).click();
  await expect(model).toHaveText('model-b');
  await expect(effort).toHaveText('high');
  await expect(page.locator('.codex-turn-options')).toHaveAttribute('data-shows-last-used','true');
  await page.setViewportSize({width:390,height:844});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  expect(errors).toEqual([]);
});

for(const version of ['user-v1',null])test('created task survives '+(version?'defaults conflict':'missing config version')+' without resubmission',async({page})=>{
 let creates=0,writes=0,reads=0;
 await page.addInitScript(()=>{window.EventSource=class extends EventTarget{constructor(){super();queueMicrotask(()=>this.dispatchEvent(new Event('ready')));}close(){}} as any;});
 await page.route('**/api/**',async route=>{
  const path=new URL(route.request().url()).pathname;let data:any={};
  if(path==='/api/auth/session')data={authenticated:true,activityWorkbench:true,csrfToken:'test'};
  else if(path==='/api/projects')data={projects:[],workRoot};
  else if(path==='/api/project-catalog')data=emptyProjectCatalog;
  else if(path==='/api/last-task-settings')data=creates?{revision:1,lastUsed:{model:'model-a',effort:'high'}}:{revision:0,lastUsed:null};
  else if(path==='/api/models')data={data:[{id:'model-a',model:'model-a',isDefault:true,defaultReasoningEffort:'high',supportedReasoningEfforts:[{reasoningEffort:'high'}]}]};
  else if(path==='/api/permission-modes'){if(!creates)reads++;data={model:'model-a',effort:'high',current:'ask',modes:[{id:'ask',available:true}],userVersion:creates?'user-v2':version};}
  else if(path==='/api/sessions'&&route.request().method()==='GET')data={data:[],nextCursor:null};
  else if(path==='/api/sessions'){creates++;data={threadId:'new',status:'idle',lastTaskSettings:{revision:1,lastUsed:{model:'model-a',effort:'high'}}};}
  else if(path==='/api/model-defaults'){writes++;expect(route.request().postDataJSON().expectedVersion).toBe('user-v1');return route.fulfill({status:409,json:{error:'配置已被其他程序修改',code:'SETTINGS_CONFLICT'}});}
  else if(path==='/api/sessions/new')data={thread:{id:'new',turns:[]},phase:'IDLE',pending:[]};
  await route.fulfill({json:data});
 });
 await page.goto('/new');await expect(pickerTrigger(page,'model')).toHaveText('model-a');
 await page.getByRole('textbox',{name:'任务',exact:true}).fill('开始');await page.getByRole('button',{name:'开始任务 →'}).click();
 await expect(page).toHaveURL(/\/sessions\/new$/);await expect(page.getByRole('status').filter({hasText:'任务已创建，但'})).toBeVisible();
 expect(creates).toBe(1);expect(writes).toBe(version?1:0);expect(reads).toBe(1);
 await page.getByRole('link',{name:'＋ 新任务',exact:true}).click();
 await expect(pickerTrigger(page,'model')).toHaveText('model-a');
 await expect(pickerTrigger(page,'effort')).toHaveText('high');
 await expect(page.locator('.codex-turn-options')).toHaveAttribute('data-shows-last-used','true');
});

test('confirmed first message remains visible when history temporarily fails and dedupes after recovery',async({page})=>{
  let historyReady=false,requestId='',posts=0;
  await page.addInitScript(()=>{window.EventSource=class extends EventTarget{constructor(){super();queueMicrotask(()=>this.dispatchEvent(new Event('ready')));}close(){}} as any;});
  await page.route('**/api/**',async route=>{
    const path=new URL(route.request().url()).pathname;let data:any={};
    if(path==='/api/auth/session')data={authenticated:true,csrfToken:'test'};
    else if(path==='/api/projects')data={projects:[],workRoot};
    else if(path==='/api/project-catalog')data=emptyProjectCatalog;
    else if(path==='/api/models')data={data:[{id:'model-a',model:'model-a',isDefault:true,defaultReasoningEffort:'high',supportedReasoningEfforts:[{reasoningEffort:'high'}]}]};
    else if(path==='/api/permission-modes')data={model:'model-a',effort:'high',current:'ask',modes:[{id:'ask',available:true}]};
    else if(path==='/api/sessions'&&route.request().method()==='GET')data={data:[],nextCursor:null};
    else if(path==='/api/sessions'){posts++;requestId=route.request().postDataJSON().clientRequestId;data={threadId:'new',status:'started'};}
    else if(path==='/api/sessions/new'){
      if(!historyReady)return route.fulfill({status:503,json:{error:'历史暂不可读'}});
      data={thread:{id:'new',name:'新会话',turns:[{id:'turn',items:[{id:'user',type:'userMessage',clientId:requestId,content:[{type:'text',text:'首条消息'}]}]}]},phase:'IDLE',pending:[]};
    }
    else if(path==='/api/model-defaults')data={model:'model-a',effort:'high',effectiveModel:'model-a',effectiveEffort:'high'};
    await route.fulfill({json:data});
  });
  await page.goto('/');await page.getByRole('textbox',{name:'任务',exact:true}).fill('首条消息');await page.getByRole('button',{name:'开始任务 →'}).click();
  await expect(page.locator('.outgoing-message')).toContainText('首条消息');
  await expect(page.locator('.outgoing-status')).toContainText('已发送，正在同步');
  await expect(page.getByRole('status').filter({hasText:'服务端未确认“上一次”已保存'})).toBeVisible();
  await expect(page.getByRole('alert').filter({hasText:'历史暂不可读'})).toBeVisible();
  await expect(page.getByRole('button',{name:'发送',exact:true})).toBeDisabled();
  expect(posts).toBe(1);
  historyReady=true;await page.getByRole('button',{name:'重新同步'}).click();
  await expect(page.locator('.outgoing-message')).toHaveCount(0);
  await expect(page.locator('.message').filter({hasText:'首条消息'})).toHaveCount(1);
  expect(posts).toBe(1);
});

test('an unavailable native catalog keeps a locally verified no-project task usable',async({page},testInfo)=>{
  const created:any[]=[];
  await page.addInitScript(()=>{window.EventSource=class extends EventTarget{close(){}} as any;});
  await page.route('**/api/**',async route=>{
    const path=new URL(route.request().url()).pathname,method=route.request().method();
    if(path==='/api/auth/session')return route.fulfill({json:{authenticated:true,csrfToken:'test'}});
    if(path==='/api/projects')return route.fulfill({json:{projects:[],workRoot}});
    if(path==='/api/project-catalog')return route.fulfill({status:503,json:{error:'原生项目目录暂不可用'}});
    if(path==='/api/sessions'&&method==='POST'){
      created.push(route.request().postDataJSON());
      return route.fulfill({json:{threadId:'new',status:'idle'}});
    }
    if(path==='/api/sessions/new')return route.fulfill({json:{thread:{id:'new',turns:[]},phase:'IDLE',pending:[]}});
    return route.fulfill({json:{data:[],modes:[],files:[],nextCursor:null}});
  });
  await page.goto('/');
  await page.getByRole('textbox',{name:'任务',exact:true}).fill('无项目任务');
  await expect(page.getByRole('button',{name:'重新读取目录',exact:true})).toBeVisible();
  const submit=page.getByRole('button',{name:'开始任务 →'});
  await expect(submit).toBeEnabled();
  await page.screenshot({path:testInfo.outputPath('verified-work-root.png')});
  await submit.click();
  await expect(page).toHaveURL(/\/sessions\/new$/);
  expect(created).toHaveLength(1);
  expect(created[0]).toMatchObject({nativeProjectId:null,prompt:'无项目任务'});
  expect(created[0]).not.toHaveProperty('projectId');
});

test('losing local workspace verification disables the cached no-project root',async({page},testInfo)=>{
  let failLocal=false;
  const calls:string[]=[];
  await page.addInitScript(()=>{window.EventSource=class extends EventTarget{constructor(){super();(window as any).catalogSource=this;}close(){}} as any;});
  await page.route('**/api/**',async route=>{
    const path=new URL(route.request().url()).pathname;
    calls.push(path);
    if(path==='/api/auth/session')return route.fulfill({json:{authenticated:true,csrfToken:'test'}});
    if(path==='/api/projects')return failLocal?route.fulfill({status:503,json:{error:'本地工作目录暂不可用'}}):route.fulfill({json:{projects:[],workRoot}});
    if(path==='/api/project-catalog')return route.fulfill({json:emptyProjectCatalog});
    return route.fulfill({json:{data:[],modes:[],files:[],nextCursor:null}});
  });
  await page.goto('/');
  const prompt=page.getByRole('textbox',{name:'任务',exact:true}),submit=page.getByRole('button',{name:'开始任务 →'});
  await prompt.fill('保留无项目草稿');
  await expect(submit).toBeEnabled();
  await expect(page.locator('.git-panel')).toHaveCount(1);
  failLocal=true;
  await page.evaluate(()=>(window as any).catalogSource.dispatchEvent(new MessageEvent('project-catalog-invalidated',{data:'{}'})));
  await expect(page.getByRole('alert').filter({hasText:'本地工作目录暂不可用'})).toBeVisible();
  await expect(submit).toBeDisabled();
  await expect(prompt).toHaveValue('保留无项目草稿');
  await expect(page.locator('.git-panel')).toHaveCount(0);
  const filesReads=calls.filter(path=>path==='/api/files').length;
  await page.screenshot({path:testInfo.outputPath('unverified-work-root.png')});
  expect(calls.filter(path=>path==='/api/files')).toHaveLength(filesReads);
});

test('signing out cancels a project retry from the previous login',async({page},testInfo)=>{
  let identity:string|null='old',finishRetry!:()=>void;
  let denied=false;
  const cancelled:string[]=[];
  page.on('requestfailed',request=>{if(request.url().endsWith('/project-catalog/old/retry'))cancelled.push(request.failure()?.errorText??'');});
  await page.addInitScript(()=>{window.EventSource=class extends EventTarget{close(){}} as any;});
  await page.route('**/api/**',async route=>{
    const path=new URL(route.request().url()).pathname;
    if(path==='/api/auth/session')return route.fulfill({json:{authenticated:!!identity,csrfToken:'same-csrf'}});
    if(path==='/api/auth/logout'){identity=null;return route.fulfill({json:{authenticated:false}});}
    if(path==='/api/auth/login'){identity='new';return route.fulfill({json:{authenticated:true}});}
    if(path==='/api/project-catalog/old/retry'){
      await new Promise<void>(resolve=>{finishRetry=resolve;});
      await route.fulfill({status:401,json:{error:'Previous login expired'}}).catch(()=>{});
      denied=true;
      return;
    }
    if(path==='/api/project-catalog')return route.fulfill({json:{...emptyProjectCatalog,workspaces:identity==='old'?[{workspaceId:'old',status:'failed'}]:[]}});
    if(path==='/api/projects')return route.fulfill({json:{projects:identity?[{id:identity,name:identity+' project',path:workRoot+'/'+identity}]:[],workRoot}});
    return route.fulfill({json:{data:[],modes:[],files:[],nextCursor:null}});
  });
  await page.goto('/');
  await page.locator('.catalog-status button').click();
  await expect.poll(()=>typeof finishRetry).toBe('function');
  try{
    await page.getByRole('button',{name:'设置菜单',exact:true}).click();
    await page.getByRole('button',{name:'退出',exact:true}).click();
    await page.locator('.login input').fill('fixture-password');
    await page.locator('.login button.primary').click();
    const project=page.locator('.native-project-picker select').first().locator('option[value="workspace:new"]');
    await expect(project).toHaveText(/new project/);
    await expect.poll(()=>cancelled).toEqual(['net::ERR_ABORTED']);
    finishRetry();
    await expect.poll(()=>denied).toBe(true);
    await expect(page.locator('.login')).toHaveCount(0);
    await expect(project).toHaveText(/new project/);
    await page.screenshot({path:testInfo.outputPath('new-login-after-retry.png')});
  }finally{finishRetry();}
});
