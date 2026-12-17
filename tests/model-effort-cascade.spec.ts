import {expect,test,type Page} from '@playwright/test';
import {openWorkspaceModels,pickerDialog,pickerTrigger} from './fixtures/workspace-picker.mjs';

const primary='gemini-hydrogen',other='gemini-carbon',fixed='gemini-fixed',unreported='orchestrator',retry='gemini-neon';
const models=[{id:primary,label:'Gemini Hydrogen',efforts:['low','high']},
  {id:other,label:'Gemini Carbon'},{id:fixed,label:'Gemini Fixed'},{id:unreported,label:'Orchestrator'},{id:retry,label:'Gemini Neon'}];
const catalog={models,defaultModel:primary,defaultEffort:'high'};
const conversationId='2f171ed8-ea90-454c-a5bf-e8bc29cac7a4',canonical='/conversations/'+conversationId,legacy='/agent-conversations/cascade';
const visibility=(page:Page,state:'visible'|'hidden')=>page.evaluate(value=>{
  Object.defineProperty(document,'visibilityState',{configurable:true,value});
  document.dispatchEvent(new Event('visibilitychange'));
},state);

for(const [width,locale] of [[1440,'zh-CN'],[390,'en']] as const)test.describe(`${locale} at ${width}px`,()=>{
 test.use({hasTouch:width===390});
 test('Antigravity cascade verifies only the requested model',async({page},testInfo)=>{
  const narrow=width===390,entry=narrow?canonical:'/',errors:string[]=[],queries:string[]=[],discovery:string[]=[],catalogReads:string[]=[],prompts:string[]=[];
  const apiPath=narrow?'/api'+canonical+'/capabilities':'/api/agents/antigravity/models';
  let finish=()=>{};
  const held=new Promise<void>(resolve=>{finish=resolve;});
  page.on('pageerror',error=>errors.push(error.message));
  await page.setViewportSize({width,height:880});
  await page.addInitScript(lang=>{
    localStorage.setItem('codex-web:locale:v1',lang);
    window.EventSource=class extends EventTarget{close(){}} as unknown as typeof EventSource;
  },locale);
  await page.route('**/api/**',async route=>{
    const url=new URL(route.request().url()),path=url.pathname;
    let data:unknown={};
    if((path.endsWith('/models')||path.endsWith('/capabilities'))&&url.searchParams.get('mode')!=='controls'&&
      !url.searchParams.has('model'))catalogReads.push(path+url.search);
    if(route.request().method()==='POST'&&(path.endsWith('/messages')||path==='/api/sessions'))prompts.push(path);
    if(path==='/api/auth/session')data={authenticated:true,conversationIdentity:true,csrfToken:'fixture'};
    if(path==='/api/projects')data={projects:[],workRoot:'C:/synthetic'};
    if(path==='/api/project-catalog')data={state:'ready',projects:[],workspaces:[]};
    if(path==='/api/sessions')data={data:[],nextCursor:null};
    if(path==='/api/models')data={data:[{id:'codex-model',model:'codex-model',displayName:'Codex model',supportedReasoningEfforts:['low','high'],isDefault:true,defaultReasoningEffort:'high'},
      {id:'hidden-native',model:'hidden-native',displayName:'Hidden synthetic model',hidden:true}]};
    if(path==='/api/permission-modes')data={current:'ask',modes:[{id:'ask',available:true}]};
    if(path==='/api/agents')data={agents:[{id:'codex',label:'Codex',view:'native',available:true},
      {id:'antigravity',label:'Antigravity',view:'standard',available:true,conversation:true}]};
    if(path==='/api'+canonical)data={conversationId,conversationUrl:canonical,legacyUrl:legacy,source:'editor',sourceId:'cascade',agentId:'antigravity',managed:true};
    if(path==='/api'+canonical+'/timeline')data={conversationId,activeAgentId:'antigravity',managed:true,canSend:true,version:0,turns:[],bindings:[]};
    if(path==='/api'+legacy)data={id:'cascade',agentId:'antigravity',title:'Cascade',version:0,turns:[],model:primary,effort:'high'};
    if(path===apiPath&&(!narrow||url.searchParams.get('agentId')==='antigravity')){
      const model=url.searchParams.get('model');
      if(!model&&url.searchParams.get('mode')!=='controls'){
        discovery.push(path+url.search);
        expect(url.searchParams.get('mode')).toBe('discovery');
        data={...catalog,permissions:[{id:'prompt',available:true}]};
      }
      else if(model){
        if(narrow)expect(url.searchParams.get('agentId')).toBe('antigravity');
        expect(url.searchParams.get('mode')).toBe('session');
        queries.push(model);
        if(model===other)await held;
        if(model===retry&&queries.filter(value=>value===retry).length===1)return route.fulfill({status:503,json:{error:'Fixture temporarily unavailable'}});
        const target=models.find(item=>item.id===model)!;
        const efforts=model===other?['minimal','medium']:model===fixed?['medium']:model===retry?['low','high']:undefined;
        data={models:[{...target,efforts}],defaultModel:model,defaultEffort:efforts?.[0]};
      }
    }
    if(path.endsWith('/capabilities')){
      if(url.searchParams.get('mode')==='controls')data={models:[],permissions:[{id:'prompt',available:true}],defaultPermissionMode:'prompt',defaultModel:primary,defaultEffort:'high'};
      else if(url.searchParams.get('agentId')==='codex')data={models:[{id:'codex-model',label:'Codex model',efforts:['low','high']}],permissions:[{id:'ask',available:true}]};
    }
    await route.fulfill({json:data});
  });
  await page.goto(entry);
  const dialog=pickerDialog(page),effortMenu=dialog.locator('.next-turn-efforts');
  const open=()=>openWorkspaceModels(page);
  const verify=effortMenu.getByRole('menuitem',{name:narrow?'Verify through session':'通过会话核对'});
  const row=(id:string)=>dialog.locator(`[data-model="${id}"]`);
  const expand=async(id:string)=>{
    if(narrow)await row(id).click();
    else await row(id).press('ArrowRight');
  };
  await expect(pickerTrigger(page,'model')).toBeEnabled();
  if(narrow){
    await page.locator('.composer textarea').fill('Synthetic next turn');
    await expect(page.locator('.composer button[type=submit]')).toBeEnabled();
    await pickerTrigger(page,'permission').press('Enter');
    await expect(dialog.locator('[data-permission="prompt"]')).toBeVisible();
    await page.keyboard.press('Escape');
    await pickerTrigger(page,'effort').press('Enter');
    await expect(verify).toBeVisible();
    await page.keyboard.press('Escape');
    expect(catalogReads).toEqual([]);
  }else await expect.poll(()=>catalogReads.length).toBe(2);
  for(let i=0;i<3;i++){
    await visibility(page,'hidden');
    await visibility(page,'visible');
  }
  await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
  expect(catalogReads).toHaveLength(narrow?0:2);
  if(narrow)await pickerTrigger(page,'model').tap();else await open();
  await expect(row(other)).toBeVisible();
  expect(discovery).toHaveLength(1);
  expect(catalogReads).toHaveLength(2);
  expect(queries).toEqual([]);
  if(narrow)await expand(other);
  else await row(other).hover();
  await expect(verify).toBeVisible();
  await page.waitForTimeout(220);
  expect(queries).toEqual([]);
  try{
    await verify.press('Enter');
    await expect.poll(()=>queries).toEqual([other]);
    await expect(effortMenu.getByRole('status')).toBeVisible();
    await expect(effortMenu.locator('[data-effort="high"]')).toHaveCount(0);
    await dialog.screenshot({path:testInfo.outputPath('effort-loading.png')});
  }finally{finish();}
  await expect(effortMenu.locator('[data-effort="medium"]')).toBeVisible();
  await expect(effortMenu.locator('[data-effort="high"]')).toHaveCount(0);
  await expect(effortMenu.locator('[data-effort="minimal"]')).toBeFocused();
  await dialog.screenshot({path:testInfo.outputPath('effort-ready.png')});
  await page.keyboard.press('Escape');
  await expect(row(other)).toBeFocused();
  await expand(other);
  await expect(effortMenu.locator('[data-effort="medium"]')).toBeVisible();
  expect(queries).toEqual([other]);
  await effortMenu.locator('[data-effort="medium"]').click();
  await expect(pickerTrigger(page,'effort')).toHaveText('medium');
  if(!narrow){
    await page.locator('main.home textarea').fill('Synthetic draft');
    await expect(page.getByRole('button',{name:/^开始任务/})).toBeEnabled();
  }
  await open();
  if(!narrow){
    await expect(row('codex-model')).toBeVisible();
    await expect(row('hidden-native')).toHaveCount(0);
  }
  await expand(unreported);
  await verify.click();
  await expect(effortMenu.getByRole('status')).toContainText(narrow?'Effort unavailable':'强度未提供');
  await page.keyboard.press('Escape');
  await expand(fixed);
  await verify.click();
  await expect(effortMenu.locator('[data-effort="medium"]')).toBeVisible();
  await expect(effortMenu.locator('[data-effort]')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expand(retry);
  await verify.click();
  await expect(effortMenu.getByRole('status')).toContainText(narrow?'Could not read reasoning levels':'无法读取推理强度');
  await expect(effortMenu.locator('[data-effort-retry]')).toBeFocused();
  await effortMenu.locator('[data-effort-retry]').click();
  await expect(effortMenu.locator('[data-effort="high"]')).toBeVisible();
  expect(queries).toEqual([other,unreported,fixed,retry,retry]);
  expect(catalogReads).toHaveLength(2);
  expect(prompts).toEqual([]);
  expect(errors).toEqual([]);
});
});

test('cold legacy Antigravity sends inherited settings before any catalog request',async({page})=>{
  const catalogReads:string[]=[],sent:unknown[]=[];
  const snapshot={id:'cascade',agentId:'antigravity',title:'Existing Antigravity',version:4,turns:[],model:primary,effort:'high'};
  await page.addInitScript(()=>{
    window.EventSource=class extends EventTarget{close(){}} as unknown as typeof EventSource;
  });
  await page.route('**/api/**',async route=>{
    const request=route.request(),url=new URL(request.url()),path=url.pathname;
    let data:unknown={};
    if(path.endsWith('/models')||path.endsWith('/capabilities'))catalogReads.push(path+url.search);
    if(path==='/api/auth/session')data={authenticated:true,csrfToken:'fixture'};
    if(path==='/api/projects')data={projects:[],workRoot:'C:/synthetic'};
    if(path==='/api/project-catalog')data={state:'ready',projects:[],workspaces:[]};
    if(path==='/api/sessions')data={data:[],nextCursor:null};
    if(path==='/api/agents')data={agents:[{id:'antigravity',label:'Antigravity',view:'standard',available:true}]};
    if(path==='/api'+legacy)data=snapshot;
    if(path==='/api'+legacy+'/models')data=catalog;
    if(path==='/api'+legacy+'/messages'&&request.method()==='POST'){
      sent.push(request.postDataJSON());data={...snapshot,version:snapshot.version+1};
    }
    await route.fulfill({json:data});
  });
  await page.goto(legacy);
  await expect(page.locator('h1')).toHaveText(snapshot.title);
  await page.locator('.composer textarea').fill('Use the existing settings');
  await page.locator('.composer button[type=submit]').click();
  await expect.poll(()=>sent).toEqual([{text:'Use the existing settings',expectedVersion:4,clientRequestId:expect.any(String)}]);
  expect(catalogReads).toEqual([]);
  await openWorkspaceModels(page);
  await expect(pickerDialog(page).locator('[data-model="gemini-carbon"]')).toBeVisible();
  expect(catalogReads).toEqual(['/api'+legacy+'/models?mode=discovery']);
});

test('cold native Codex deduplicates model opens and retries only on demand after hiding',async({page},info)=>{
  const reads:string[]=[],errors:string[]=[];
  let release=()=>{};
  const held=new Promise<void>(resolve=>{release=resolve;});
  const source='/api/sessions/model-demand';
  page.on('pageerror',error=>errors.push(error.message));
  await page.addInitScript(()=>{
    window.EventSource=class extends EventTarget{close(){}} as unknown as typeof EventSource;
  });
  await page.route('**/api/**',async route=>{
    const url=new URL(route.request().url()),path=url.pathname;
    let data:unknown={};
    if(path==='/api/auth/session')data={authenticated:true,csrfToken:'fixture'};
    if(path==='/api/projects')data={projects:[],workRoot:'C:/synthetic'};
    if(path==='/api/project-catalog')data={state:'ready',projects:[],workspaces:[]};
    if(path==='/api/sessions')data={data:[],nextCursor:null};
    if(path==='/api/agents')data={agents:[{id:'codex',label:'Codex',view:'native',available:true}]};
    if(path===source)data={thread:{id:'model-demand',name:'Cold native Codex',turns:[]},model:'current',reasoningEffort:'high',
      epoch:'native',revision:0,syncCursor:'native:0',phase:'IDLE',activeTurnId:null,pending:[],history:{nextCursor:null}};
    if(path===source+'/status')data={resync:false};
    if(path==='/api/permission-modes')data={current:'ask',modes:[{id:'ask',available:true}]};
    if(path==='/api/models'){
      reads.push(path+url.search);
      const heldRead=reads.length===1;
      if(heldRead)await held;
      const model=heldRead?'old-scope-model':'explicit-model';
      data={data:[{id:model,model,displayName:model,supportedReasoningEfforts:['low','high']}]};
    }
    await route.fulfill({json:data}).catch(()=>{});
  });
  try{
    await page.goto('/sessions/model-demand');
    const model=pickerTrigger(page,'model'),dialog=pickerDialog(page);
    await expect(model).toHaveAttribute('title','current');
    await pickerTrigger(page,'permission').click();
    await expect(dialog.locator('[data-permission="ask"]')).toBeEnabled();
    await page.keyboard.press('Escape');
    expect(reads).toEqual([]);
    await model.click();
    await expect.poll(()=>reads).toEqual(['/api/models']);
    await page.keyboard.press('Escape');
    await model.click();
    await expect(dialog.locator('[data-catalog="refresh"]')).toBeDisabled();
    expect(reads).toEqual(['/api/models']);
    const aborted=page.waitForEvent('requestfailed',{predicate:request=>new URL(request.url()).pathname==='/api/models'});
    await visibility(page,'hidden');
    await aborted;
    await visibility(page,'visible');
    await expect(dialog.locator('[data-catalog="refresh"]')).toBeEnabled();
    expect(reads).toEqual(['/api/models']);
    await dialog.locator('[data-catalog="refresh"]').press('Enter');
    await expect(dialog.locator('[data-model="explicit-model"]')).toBeVisible();
    release();
    await expect(dialog.locator('[data-model="old-scope-model"]')).toHaveCount(0);
    expect(reads).toEqual(['/api/models','/api/models?refresh=true']);
    expect(errors).toEqual([]);
    await dialog.screenshot({path:info.outputPath('native-on-demand.png')});
  }finally{release();}
});

test('switching projects discards the old provider catalog and waits for an explicit open',async({page},info)=>{
  const first='1'.repeat(24),second='2'.repeat(24);
  const projects=[{id:first,name:'First project',path:'C:/synthetic/first'},{id:second,name:'Second project',path:'C:/synthetic/second'}];
  const requests:{project:string|null;mode:string|null}[]=[],errors:string[]=[];
  const endpoint='/api/agents/antigravity/models';
  let release=()=>{},oldSettled=false;
  const held=new Promise<void>(resolve=>{release=resolve;});
  page.on('pageerror',error=>errors.push(error.message));
  await page.addInitScript(()=>{
    localStorage.setItem('codex-web:locale:v1','en');
    localStorage.setItem('codex-web.agent','antigravity');
    window.EventSource=class extends EventTarget{close(){}} as unknown as typeof EventSource;
  });
  await page.route('**/api/**',async route=>{
    const {pathname,searchParams}=new URL(route.request().url());
    let data:unknown={};
    if(pathname==='/api/auth/session')data={authenticated:true,csrfToken:'fixture'};
    if(pathname==='/api/projects')data={projects,workRoot:'C:/synthetic'};
    if(pathname==='/api/project-catalog')data={state:'ready',projects:[],workspaces:[]};
    if(pathname==='/api/sessions')data={data:[],nextCursor:null};
    if(pathname==='/api/agents')data={agents:[{id:'antigravity',label:'Antigravity',available:true,view:'standard',conversation:true}]};
    if(pathname==='/api/conversation-attention')data={items:[],coverage:{native:'unavailable',editor:'observed',canonical:'observed'}};
    if(pathname.endsWith('/files'))data={files:[]};
    if(pathname===endpoint){
      const project=searchParams.get('projectId');
      requests.push({project,mode:searchParams.get('mode')});
      const old=project===first&&requests.length===1;
      const id=old?'old-first-project':project===second?'second-project':'fresh-first-project';
      data={models:[{id,label:id,efforts:['low','high']}],defaultModel:id,defaultEffort:'high'};
      if(old){
        await held;
        await route.fulfill({json:data}).catch(()=>{});
        oldSettled=true;
        return;
      }
    }
    await route.fulfill({json:data});
  });
  try{
    await page.goto('/?project='+first);
    const oldRead={project:first,mode:'discovery'};
    await expect.poll(()=>requests).toEqual([oldRead]);
    const picker=page.getByRole('combobox',{name:'Project',exact:true});
    const projectPainted=async(path:string)=>{
      await expect(page.getByText(path,{exact:true})).toBeVisible();
      await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
    };
    await expect(picker).toHaveValue(first);
    const canceled=page.waitForEvent('requestfailed',{predicate:request=>{
      const url=new URL(request.url());return url.pathname===endpoint&&url.searchParams.get('projectId')===first;
    }});
    await picker.selectOption(second);
    await canceled;
    await projectPainted(projects[1].path);
    expect(requests).toEqual([oldRead]);
    const entries=await openWorkspaceModels(page);
    await expect(entries.locator('[data-model="second-project"]:enabled')).toBeVisible();
    release();
    await expect.poll(()=>oldSettled).toBe(true);
    await expect(entries.locator('[data-model="old-first-project"]')).toHaveCount(0);
    await pickerDialog(page).screenshot({path:info.outputPath('second-project-models.png')});
    await page.keyboard.press('Escape');
    await picker.selectOption(first);
    await projectPainted(projects[0].path);
    const secondRead={project:second,mode:'discovery'};
    expect(requests).toEqual([oldRead,secondRead]);
    await openWorkspaceModels(page);
    await expect(entries.locator('[data-model="fresh-first-project"]:enabled')).toBeVisible();
    await expect(entries.locator('[data-model="old-first-project"],[data-model="second-project"]')).toHaveCount(0);
    expect(requests).toEqual([oldRead,secondRead,oldRead]);
    expect(errors).toEqual([]);
  }finally{release();}
});
