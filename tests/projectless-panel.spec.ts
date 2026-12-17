import {test,expect,type Page} from '@playwright/test';
import {chooseWorkspaceEffort,openWorkspaceModels,pickerTrigger} from './fixtures/workspace-picker.mjs';

const projectId='a'.repeat(24),workRoot='C:/work',projectRoot=workRoot+'/repo';
async function fixture(page:Page,locale='zh-CN',directory=projectRoot){
 const calls:{method:string;path:string;query:string}[]=[],errors:string[]=[];let cwd=workRoot,epoch='test',workspaceStatus='syncing',holdRoot=false,releaseRoot:()=>void=()=>{};
 page.on('pageerror',error=>errors.push(error.message));
 await page.addInitScript(({locale,workRoot,projectId})=>{
  localStorage.clear();localStorage.setItem('codex-web:locale:v1',locale);
  localStorage.setItem('codex.project-panel.files-root:'+workRoot,JSON.stringify({tab:'history'}));
  localStorage.setItem('codex.project-panel.'+projectId,JSON.stringify({tab:'history'}));
  (window as any).__sources=[];
  window.EventSource=class extends EventTarget{url:string;constructor(url:string){super();this.url=url;(window as any).__sources.push(this);queueMicrotask(()=>this.dispatchEvent(new Event('ready')));}close(){}} as any;
 },{locale,workRoot,projectId});
 await page.route('**/api/**',async route=>{
  const request=route.request(),url=new URL(request.url()),path=url.pathname;calls.push({method:request.method(),path,query:url.search});let data:any={};
  if(path==='/api/auth/session')data={authenticated:true,csrfToken:'test'};
  else if(path==='/api/projects')data={projects:[{id:projectId,name:'repo',path:directory}],workRoot};
  else if(path==='/api/project-catalog')data={state:'ready',projects:[],workspaces:[{workspaceId:projectId,path:directory,directoryName:'repo',status:workspaceStatus,nativeProjectId:null}]};
  else if(path==='/api/models')data={data:[{id:'model',model:'model',displayName:'Model',isDefault:true,supportedReasoningEfforts:[{reasoningEffort:'low'},{reasoningEffort:'high'}],defaultReasoningEffort:'low'}]};
  else if(path==='/api/permission-modes')data={model:'model',effort:'low',current:'ask',modes:[{id:'ask',available:true}]};
  else if(path==='/api/last-task-settings')data={revision:0,lastUsed:null};
  else if(path==='/api/sessions')data={data:[],nextCursor:null};
  else if(path==='/api/sessions/thread')data={thread:{id:'thread',cwd,name:'Root conversation',turns:[],status:{type:'idle'}},project:cwd===projectRoot?{id:projectId,path:projectRoot}:null,phase:'IDLE',epoch,revision:1,streamEventId:epoch+':1',pending:[]};
  else if(path==='/api/sessions/thread/open')data={status:'opened'};
  else if(path.endsWith('/files')||path==='/api/files'){
   if(path==='/api/files'&&holdRoot)await new Promise<void>(resolve=>releaseRoot=resolve);
   data={files:[{path:path.startsWith('/api/projects/')||path.startsWith('/api/sessions/')&&cwd===projectRoot?'project.md':'README.md',type:'file',size:30}]};
  }else if(path.endsWith('/files/entry'))data={path:url.searchParams.get('path'),type:'file'};
  else if(path.endsWith('/files/content'))data={path:url.searchParams.get('path'),text:url.searchParams.get('path')==='next.md'?'# Linked document':'# Root document\n\n[next](next.md)',binary:false};
  await route.fulfill({json:data}).catch(error=>{if(!holdRoot)throw error;});
 });
 return {calls,errors,cwd:(next:string)=>{cwd=next;},epoch:(next:string)=>{epoch=next;},workspaceStatus:(next:string)=>{workspaceStatus=next;},holdRoot:()=>{holdRoot=true;},releaseRoot:()=>releaseRoot(),resync:()=>page.evaluate(()=>{for(const source of (window as any).__sources)if(source.url.includes('/sessions/thread/'))source.dispatchEvent(new Event('resync'));})};
}
const panel=(page:Page)=>page.locator('#right-sidebar');
async function openPanel(page:Page){const toggle=page.locator('[data-panel-toggle="right"]');await expect(toggle).toBeEnabled();if(await toggle.getAttribute('aria-expanded')!=='true')await toggle.click();await expect(panel(page)).toBeVisible();}

for(const locale of ['zh-CN','en'])for(const width of [1440,390])test(`new task files use root and selected project ${width} ${locale}`,async({page})=>{
 const f=await fixture(page,locale);await page.setViewportSize({width,height:900});await page.goto('/');await openPanel(page);
 await expect(panel(page).locator('.tabs>button')).toHaveCount(2);await expect(panel(page).locator('.tabs>button').first()).toHaveAttribute('aria-pressed','true');
 await expect(panel(page).locator('.directory-action,.file-preview-controls .preview-edit')).toHaveCount(0);
 await expect(panel(page).getByRole('button',{name:locale==='en'?'New':'新建',exact:true})).toHaveCount(0);
 await panel(page).locator('.directory-list button').filter({hasText:'README.md'}).click();await expect(panel(page).getByRole('heading',{name:'Root document',exact:true})).toBeVisible();
 await panel(page).getByRole('link',{name:'next',exact:true}).click();await expect(panel(page).getByRole('heading',{name:'Linked document',exact:true})).toBeVisible();
 const fileReads=f.calls.filter(c=>c.path.endsWith('/files/content')).length;await panel(page).locator('.panel-refresh').click();await expect.poll(()=>f.calls.filter(c=>c.path.endsWith('/files/content')).length).toBeGreaterThan(fileReads);
 await page.screenshot({path:`.local/implementation-projectless/home-files-${width}-${locale}.png`});
 if(width===390){await page.keyboard.press('Escape');await expect(page.locator('[data-panel-toggle="right"]')).toBeFocused();}
 await page.locator('.home .project-picker select').first().selectOption('workspace:'+projectId);await openPanel(page);
 await expect(panel(page).locator('.directory-list button').filter({hasText:'project.md'})).toBeVisible();await expect(panel(page).getByRole('heading',{name:'Linked document',exact:true})).toHaveCount(0);
 if(width===390)await page.keyboard.press('Escape');
 await page.locator('.home .creation-fields>.tabs button').nth(1).click();await openPanel(page);await expect(panel(page).locator('.directory-list button').filter({hasText:'README.md'})).toBeVisible();
 if(width===390)await page.keyboard.press('Escape');
 await page.locator('.home .creation-fields>.tabs button').nth(2).click();await openPanel(page);await expect(panel(page).locator('.directory-list button').filter({hasText:'README.md'})).toBeVisible();
 expect(f.calls.filter(c=>c.path.includes('/git/'))).toEqual([]);expect(f.calls.filter(c=>c.method==='POST'&&c.path.startsWith('/api/sessions'))).toEqual([]);
 expect(await page.evaluate(()=>JSON.parse(localStorage.getItem('codex.project-panel.'+'a'.repeat(24))!).tab)).toBe('history');expect(f.errors).toEqual([]);
});

test('switching new-task roots discards a late response without starting a session',async({page})=>{
 const f=await fixture(page);f.holdRoot();await page.goto('/');await openPanel(page);await expect.poll(()=>f.calls.some(c=>c.path==='/api/files')).toBe(true);
 await page.locator('.home .project-picker select').first().selectOption('workspace:'+projectId);
 await expect(panel(page).locator('.directory-list button').filter({hasText:'project.md'})).toBeVisible();f.releaseRoot();
 await expect(panel(page).locator('.directory-list button').filter({hasText:'README.md'})).toHaveCount(0);expect(f.calls.filter(c=>c.method==='POST'&&c.path.startsWith('/api/sessions'))).toEqual([]);expect(f.errors).toEqual([]);
});

test('projectless session files require the true shared root and disappear for external cwd',async({page})=>{
 const f=await fixture(page);await page.goto('/sessions/thread');await openPanel(page);await expect(panel(page).locator('.tabs>button')).toHaveCount(2);
 await panel(page).locator('.directory-list button').filter({hasText:'README.md'}).click();await expect(panel(page).getByRole('heading',{name:'Root document',exact:true})).toBeVisible();
 const before=f.calls.filter(c=>c.path.includes('/files')).length;f.cwd('D:/private');await f.resync();await expect(panel(page)).toHaveCount(0);await expect(page.locator('[data-panel-toggle="right"]')).toBeDisabled();
 expect(f.calls.filter(c=>c.path.includes('/files')).length).toBe(before);expect(f.calls.filter(c=>c.path.includes('/git/'))).toEqual([]);expect(f.calls.filter(c=>c.path.endsWith('/messages'))).toEqual([]);expect(f.errors).toEqual([]);
});

for(const cwd of ['', 'D:/private'])test(`unconfirmed or external session cwd cannot use the shared file root: ${cwd||'empty'}`,async({page})=>{
 const f=await fixture(page);f.cwd(cwd);await page.goto('/sessions/thread');await expect(page.getByRole('heading',{name:'Root conversation',exact:true})).toBeVisible();await expect(page.locator('[data-panel-toggle="right"]')).toBeDisabled();expect(f.calls.filter(c=>c.path.includes('/files'))).toEqual([]);expect(f.errors).toEqual([]);
});

test('epoch and cwd replacement removes the old root preview and restores project tabs',async({page})=>{
 const f=await fixture(page);await page.goto('/sessions/thread');await openPanel(page);await panel(page).locator('.directory-list button').filter({hasText:'README.md'}).click();await expect(panel(page).getByRole('heading',{name:'Root document',exact:true})).toBeVisible();
 f.cwd(projectRoot);f.epoch('replacement');await f.resync();await expect(panel(page).locator('.tabs>button')).toHaveCount(4);await expect(panel(page).getByRole('heading',{name:'Root document',exact:true})).toHaveCount(0);
 await panel(page).getByRole('button',{name:'文件',exact:true}).click();await expect(panel(page).locator('.directory-list button').filter({hasText:'project.md'})).toBeVisible();expect(f.errors).toEqual([]);
});

test('an unavailable selected project cannot fall back to another file root',async({page})=>{
 const f=await fixture(page);await page.goto('/?project='+'b'.repeat(24));await expect(page.locator('.home .project-picker option[value="workspace:'+projectId+'"]')).toHaveCount(1);await expect(page.locator('[data-panel-toggle="right"]')).toBeDisabled();expect(f.calls.filter(c=>c.path.includes('/files'))).toEqual([]);expect(f.errors).toEqual([]);
});

test('local project files remain usable while native project association blocks task creation',async({page})=>{
 const f=await fixture(page);f.workspaceStatus('ambiguous');await page.goto('/?project='+projectId);await openPanel(page);await expect(panel(page).locator('.directory-list button').filter({hasText:'project.md'})).toBeVisible();
 await page.getByRole('textbox',{name:'任务',exact:true}).fill('do not submit');await expect(page.getByRole('button',{name:'开始任务 →',exact:true})).toBeDisabled();expect(f.calls.some(c=>c.path==='/api/projects/'+projectId+'/files')).toBe(true);expect(f.calls.filter(c=>c.method==='POST'&&c.path.startsWith('/api/sessions'))).toEqual([]);
});

async function holdWorkspaces(page:Page) {
 let release!:()=>void, requested=false;
 const pending=new Promise<void>(resolve=>{release=resolve;});
 await page.route('**/api/projects',async route=>{requested=true;await pending;await route.fallback();});
 return {release,wait:()=>expect.poll(()=>requested).toBe(true)};
}

const fullscreenEditor=(page:Page)=>page.locator('dialog:modal').filter({has:page.locator('.cm-content')});

async function openFileEditor(page:Page,title:string) {
 await panel(page).getByRole('button',{name:title,exact:true}).click();
 const editor=fullscreenEditor(page).locator('.cm-content');
 await expect(editor).toHaveText('base text');
 await expect(editor).toBeFocused();
 return page.locator('.cm-content');
}

async function openUnsavedFile(page:Page,title:string,draft:string) {
 const editor=await openFileEditor(page,title);
 await page.keyboard.press('Control+End');await page.keyboard.type(draft);
 await expect(editor).toContainText(draft);
 return editor;
}

const fileEditResponse=(path:string)=>({path,text:'base text',workspaceId:projectId,version:'a'.repeat(64)});
const beforeUnloadProtects=(page:Page)=>page.evaluate(()=>!window.dispatchEvent(new Event('beforeunload',{cancelable:true})));
const draftShots='.local/editor-modal-regressions';

test('an unsaved file draft remains protected and can be copied while the home project is reverified',async({page})=>{
 const f=await fixture(page);
 await page.addInitScript(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async (text:string)=>{(window as any).__draftClipboard=text;}}}));
 await page.route('**/api/projects/*/files/edit?*',route=>route.fulfill({json:fileEditResponse('project.md')}));
 await page.goto('/?project='+projectId);await openPanel(page);
 await panel(page).getByRole('treeitem',{name:'project.md',exact:true}).click();
 await expect(panel(page).getByRole('heading',{name:'Root document',exact:true})).toBeVisible();
 const input=await openUnsavedFile(page,'编辑',' original scope draft');
 await page.screenshot({path:`${draftShots}/draft-fullscreen-desktop-zh.png`});
 expect(await beforeUnloadProtects(page)).toBe(true);
 const gate=await holdWorkspaces(page);
 try{
  await invalidateProjectCatalog(page);await gate.wait();await expect(input).toHaveCount(0);
  await expect(page.locator('dialog:modal')).toHaveCount(0);
  expect(await beforeUnloadProtects(page)).toBe(true);
  await page.locator('.sidebar .new-task').click();
  const recovery=page.getByRole('dialog',{name:'有未保存的文件草稿'});
  await expect(recovery).toBeVisible();
  await expect(recovery.getByRole('textbox')).toHaveValue('base text original scope draft');
  await expect(recovery.getByRole('button',{name:'保留草稿并继续'})).toBeFocused();
  await page.screenshot({path:`${draftShots}/draft-recovery-desktop-zh.png`});
  await recovery.getByRole('button',{name:'复制草稿'}).click();
  expect(await page.evaluate(()=>(window as any).__draftClipboard)).toBe('base text original scope draft');
  await recovery.getByRole('button',{name:'取消'}).click();
  await expect(page).toHaveURL(/\?project=/);
 }finally{gate.release();}
 await expect(input).toContainText('original scope draft');
 expect(f.calls.filter(c=>c.method==='POST'&&c.path.includes('/files'))).toHaveLength(0);
});

test('a session file draft survives loss of its binding and stays isolated from other scopes and accounts',async({page})=>{
 const f=await fixture(page,'en');f.cwd(projectRoot);
 await page.setViewportSize({width:390,height:844});
 let authenticated=true;
 await page.route('**/api/auth/session',route=>route.fulfill({json:{authenticated,csrfToken:'test'}}));
 await page.route('**/api/auth/login',route=>{authenticated=true;return route.fulfill({json:{authenticated:true}});});
 await page.route('**/api/sessions/thread/files/edit?*',route=>route.fulfill({json:fileEditResponse('project.md')}));
 await page.route('**/api/projects/*/files/edit?*',route=>route.fulfill({json:fileEditResponse('project.md')}));
 await page.goto('/sessions/thread');await openPanel(page);
 await panel(page).getByRole('button',{name:'Files',exact:true}).click();
 const input=await openUnsavedFile(page,'Edit project.md',' previous session draft');
 await page.screenshot({path:`${draftShots}/draft-fullscreen-mobile-en.png`});
 const reads=f.calls.filter(c=>c.path.includes('/files')).length;
 f.cwd('D:/private');f.epoch('missing-binding');await f.resync();
 await expect(panel(page)).toHaveCount(0);
 await expect(page.locator('dialog:modal')).toHaveCount(0);
 await expect(page.locator('[data-panel-toggle="right"]')).toBeDisabled();
 await expect(page.getByRole('button',{name:'Review unsaved file drafts'})).toBeVisible();
 await page.getByRole('button',{name:'Review unsaved file drafts'}).press('Enter');
 const recovery=page.getByRole('dialog',{name:'Unsaved file drafts'});
 await expect(recovery.getByRole('textbox')).toHaveValue('base text previous session draft');
 await page.screenshot({path:`${draftShots}/draft-recovery-mobile-en.png`});
 await recovery.getByRole('button',{name:'Cancel'}).click();
 expect(f.calls.filter(c=>c.path.includes('/files'))).toHaveLength(reads);
 const sidebar=page.locator('[data-panel-toggle="left"]');
 if(await sidebar.getAttribute('aria-expanded')!=='true')await sidebar.click();
 await page.locator('.sidebar .new-task').click();
 await recovery.getByRole('button',{name:'Keep draft and continue'}).click();
 await expect(page).toHaveURL(/\/$/);
 await expect(input).toHaveCount(0);
 expect(await beforeUnloadProtects(page)).toBe(true);
 if(await sidebar.getAttribute('aria-expanded')==='true')await page.keyboard.press('Escape');
 await page.locator('.home .project-picker select').first().selectOption('workspace:'+projectId);
 await openPanel(page);
 await openFileEditor(page,'Edit project.md');
 const originalEditor=await input.elementHandle();
 await page.keyboard.press('Control+End');await page.keyboard.type(' second scope draft');
 await page.keyboard.press('Escape');
 await page.getByRole('dialog',{name:'Unsaved changes'}).getByRole('button',{name:'Keep editing'}).click();
 await expect(input).toHaveText('base text second scope draft');
 expect(await input.evaluate((element,original)=>element===original,originalEditor)).toBe(true);
 await originalEditor.dispose();
 expect(await beforeUnloadProtects(page)).toBe(true);
 await page.evaluate(()=>{history.back();});
 const unsaved=page.getByRole('dialog',{name:'Unsaved changes'});
 await expect(unsaved.getByRole('button',{name:'Keep editing'})).toBeFocused();
 await unsaved.getByRole('button',{name:'Discard changes'}).click();
 await expect(page).toHaveURL(/\/sessions\/thread$/);
 f.cwd(projectRoot);f.epoch('restored-binding');await f.resync();await openPanel(page);
 await expect(input).toContainText('previous session draft');
 authenticated=false;
 await page.evaluate(()=>window.dispatchEvent(new Event('auth-lost')));
 await expect(page.locator('main.login')).toBeVisible();
 await expect(input).toHaveCount(0);
 await expect(page.getByRole('button',{name:'Review unsaved file drafts'})).toHaveCount(0);
 expect(await beforeUnloadProtects(page)).toBe(false);
 await page.locator('.login input').fill('new fixture login');
 await page.locator('.login button.primary').click();
 await openPanel(page);
 await panel(page).getByRole('button',{name:'Files',exact:true}).click();
 await openFileEditor(page,'Edit project.md');
 expect(await beforeUnloadProtects(page)).toBe(false);
 expect(f.calls.filter(c=>c.method==='POST'&&c.path.includes('/files'))).toHaveLength(0);
});

test('typing during a conflict reload cancels the stale disk response',async({page})=>{
 await fixture(page,'en');
 let reads=0,finished=0,release!:()=>void;
 const pending=new Promise<void>(resolve=>{release=resolve;});
 await page.route('**/api/projects/*/files/edit?*',async route=>{
  const initial=++reads===1;
  if(!initial)await pending;
  await route.fulfill({json:{...fileEditResponse('project.md'),text:initial?'base text':'new disk content'}}).catch(error=>{if(initial)throw error;});
  finished++;
 });
 await page.route('**/api/projects/*/files/save',route=>route.fulfill({status:409,json:{code:'FILE_VERSION_CONFLICT',error:'conflict'}}));
 await page.goto('/?project='+projectId);await openPanel(page);
 const input=await openUnsavedFile(page,'Edit project.md',' local draft');
 await fullscreenEditor(page).getByRole('button',{name:'Save',exact:true}).click();
 await fullscreenEditor(page).getByRole('button',{name:'Reload from disk'}).click();
 const unsaved=page.getByRole('dialog',{name:'Unsaved changes'});
 await expect(unsaved.getByRole('button',{name:'Keep editing'})).toBeFocused();
 await unsaved.getByRole('button',{name:'Discard changes'}).click();
 try{
  await expect.poll(()=>reads).toBe(2);
  await input.focus();await page.keyboard.press('Control+End');await page.keyboard.type(' still typing');
  await expect(input).toContainText('still typing');
 }finally{release();}
 await expect.poll(()=>finished).toBe(2);
 await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
 await expect(input).not.toContainText('new disk content',{timeout:1500});
 await expect(input).toContainText('base text local draft still typing');
 expect(await beforeUnloadProtects(page)).toBe(true);
});

function invalidateProjectCatalog(page:Page) {
 return page.evaluate(()=>{
  const streams=(window as any).__sources as (EventSource&{url:string})[];
  streams.filter(source=>source.url.includes('/state/events')).at(-1)!.dispatchEvent(new MessageEvent('project-catalog-invalidated',{data:'{}'}));
 });
}

function homeGeometry(page:Page) {
 return page.evaluate(()=>{
  const prompt=document.querySelector('.home textarea')!.getBoundingClientRect();
  const divider=document.querySelector('.pane-right')?.getBoundingClientRect();
  return {left:prompt.left,top:prompt.top,width:prompt.width,divider:divider?.left??null};
 });
}

function expectStable(before:Awaited<ReturnType<typeof homeGeometry>>,after:typeof before) {
 for(const key of ['left','top','width','divider'] as const){
  if(before[key]===null)expect(after[key],key).toBeNull();
  else{
   expect(after[key],key).not.toBeNull();
   expect(Math.abs(after[key]!-before[key]!),key).toBeLessThanOrEqual(1);
  }
 }
}

const layoutShots='.local/new-task-layout';
for(const selected of [false,true])test('home keeps the panel position while the catalog is reverified for '+(selected?'a selected project':'the shared root'),async({page})=>{
 const directory=workRoot+'/design '+('a directory with spaces /'.repeat(12))+'repo';
 const f=await fixture(page,'zh-CN',directory);
 await page.setViewportSize({width:1440,height:960});
 await page.goto(selected?'/?project='+projectId:'/');
 await openPanel(page);
 await panel(page).getByRole('treeitem',{name:selected?'project.md':'README.md',exact:true}).click();
 await expect(panel(page).getByRole('heading',{name:'Root document'})).toBeVisible();
 const description=page.locator('.project-picker + p');
 if(selected){
  await expect(description).toHaveText(directory);
  expect(await description.evaluate(el=>el.clientHeight/parseFloat(getComputedStyle(el).lineHeight))).toBeGreaterThan(1);
 }
 const before=await homeGeometry(page), tag=selected?'project':'root';
 expect(before.divider).not.toBeNull();
 await page.screenshot({path:`${layoutShots}/${tag}-before.png`});
 const gate=await holdWorkspaces(page);
 const reads=()=>f.calls.filter(call=>call.path.includes('/files')).length;
 const initialReads=reads();
 try{
  await invalidateProjectCatalog(page);
  await gate.wait();
  expectStable(before,await homeGeometry(page));
  await expect(panel(page)).toBeVisible();
  await expect(panel(page).getByRole('heading',{name:'Root document'})).toHaveCount(0);
  await expect(panel(page).locator('button,a[href],input,select,textarea,[tabindex]')).toHaveCount(0);
  if(selected)await expect(description).toBeEmpty();
  expect(reads()).toBe(initialReads);
  await page.screenshot({path:`${layoutShots}/${tag}-waiting.png`});
 }finally{gate.release();}
 await expect(panel(page).getByRole('treeitem',{name:selected?'project.md':'README.md',exact:true})).toBeVisible();
 expectStable(before,await homeGeometry(page));
 await page.screenshot({path:`${layoutShots}/${tag}-restored.png`});
});

for(const [width,open] of [[1440,false],[390,false],[390,true]] as const)test(`home preserves the ${open?'open':'closed'} panel at ${width} on foreground return`,async({page})=>{
 const f=await fixture(page);
 await page.setViewportSize({width,height:900});
 await page.goto('/');
 const toggle=page.locator('[data-panel-toggle="right"]');
 await expect(toggle).toBeEnabled();
 if(await toggle.getAttribute('aria-expanded')!==String(open))await toggle.click();
 if(open)await expect(panel(page).getByRole('treeitem',{name:/README\.md/})).toBeVisible();
 const before=await homeGeometry(page);
 const check=async()=>{
  await expect(toggle).toHaveAttribute('aria-expanded',String(open));
  await expect(page.locator('.drawer-backdrop')).toHaveCount(width===390&&open?1:0);
  expectStable(before,await homeGeometry(page));
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
 };
 const readCount=()=>f.calls.filter(call=>call.path==='/api/projects'||call.path==='/api/project-catalog'||call.path.includes('/files')).length;
 const reads=readCount();
 const streamCount=()=>page.evaluate(()=>(window as any).__sources.length as number);
 const streams=await streamCount();
 await page.evaluate(()=>window.dispatchEvent(new Event('pagehide')));
 await page.evaluate(()=>window.dispatchEvent(new Event('pageshow')));
 await expect.poll(streamCount).toBe(streams+1);
 await check();
 await expect(page.locator('.git-panel')).toBeAttached();
 if(open)await expect(panel(page).getByRole('treeitem',{name:/README\.md/})).toBeVisible();
 expect(readCount()).toBe(reads);
 if(open){await page.keyboard.press('Escape');await expect(toggle).toBeFocused();}
});

test('home drops a removed project panel even while another root is inconsistent',async({page})=>{
 const f=await fixture(page);
 await page.goto('/?project='+projectId);
 await openPanel(page);
 await expect(panel(page).getByRole('treeitem',{name:'project.md',exact:true})).toBeVisible();
 await page.route('**/api/projects',route=>route.fulfill({json:{workRoot,projects:[{id:'other',name:'Other',path:workRoot+'/local'}]}}));
 await page.route('**/api/project-catalog',route=>route.fulfill({json:{state:'ready',workspaces:[],projects:[
  {id:'native-other',name:'Other',roots:[{workspaceId:'other',path:workRoot+'/different',available:true}]}
 ]}}));
 const reads=f.calls.filter(call=>call.path.includes('/files')).length;
 await invalidateProjectCatalog(page);
 const toggle=page.locator('[data-panel-toggle="right"]');
 await expect(toggle).toBeDisabled();
 await expect(panel(page)).toHaveCount(0);
 await expect(page.locator('.project-picker + p')).toBeEmpty();
 const gate=await holdWorkspaces(page);
 try{
  await invalidateProjectCatalog(page);
  await gate.wait();
  await expect(toggle).toBeDisabled();
  await expect(panel(page)).toHaveCount(0);
  expect(f.calls.filter(call=>call.path.includes('/files'))).toHaveLength(reads);
 }finally{gate.release();}
});

test('home owns the file toggle after leaving a verified session',async({page})=>{
 await fixture(page);
 await page.goto('/sessions/thread');
 await openPanel(page);
 await expect(panel(page).getByRole('treeitem',{name:/README\.md/})).toBeVisible();
 await page.locator('.sidebar .new-task').click();
 await expect(page.locator('.home textarea')).toBeVisible();
 await expect(page.locator('[data-panel-toggle="right"]')).toBeEnabled();
 await expect(panel(page).getByRole('treeitem',{name:/README\.md/})).toBeVisible();
});

test('a relocated workspace cannot reopen the previous root preview',async({page})=>{
 const f=await fixture(page);
 await page.goto('/?project='+projectId);
 await openPanel(page);
 await panel(page).getByRole('treeitem',{name:'project.md',exact:true}).click();
 await expect(panel(page).getByRole('heading',{name:'Root document'})).toBeVisible();
 const contentReads=f.calls.filter(call=>call.path.endsWith('/files/content')).length;
 await page.route('**/api/projects',route=>route.fulfill({json:{workRoot,projects:[{id:projectId,name:'repo',path:workRoot+'/moved'}]}}));
 await page.route('**/api/projects/*/files?*',route=>route.fulfill({json:{files:[{path:'moved.md',type:'file'}]}}));
 await invalidateProjectCatalog(page);
 await expect(page.locator('.project-picker + p')).toHaveText(workRoot+'/moved');
 await expect(panel(page).getByRole('treeitem',{name:'moved.md',exact:true})).toBeVisible();
 await expect(panel(page).locator('.preview-content')).toHaveCount(0);
 await expect(panel(page).getByText('project.md',{exact:true})).toHaveCount(0);
 expect(f.calls.filter(call=>call.path.endsWith('/files/content'))).toHaveLength(contentReads);
});

test('native directory options only expose available paths confirmed by both sources',async({page})=>{
 await fixture(page);
 const other={id:'other',name:'Other',path:workRoot+'/other'};
 let selectedPath=projectRoot,includeOther=true;
 await page.route('**/api/projects',route=>route.fulfill({json:{workRoot,projects:[{id:projectId,name:'repo',path:projectRoot},other]}}));
 await page.route('**/api/project-catalog',route=>route.fulfill({json:{state:'ready',projects:[{id:'native',name:'Native',roots:[
  {workspaceId:projectId,path:selectedPath,available:true},...(includeOther?[{workspaceId:other.id,path:other.path,available:true}]:[])
 ]}],workspaces:[{workspaceId:projectId,nativeProjectId:'native',status:'synced'}]}}));
 await page.goto('/?project='+projectId);
 const choices=page.locator('.project-picker select').nth(1);
 await expect(choices.locator('option:checked')).toContainText(projectRoot);
 const before=await homeGeometry(page),gate=await holdWorkspaces(page);
 try{
  selectedPath=workRoot+'/unconfirmed';
  await invalidateProjectCatalog(page);await gate.wait();
  await expect(choices).toBeDisabled();
  expect(await choices.textContent()).not.toContain(workRoot);
  expectStable(before,await homeGeometry(page));
 }finally{gate.release();}
 await expect(choices).toBeEnabled();
 await expect(choices.locator('option:checked')).toHaveJSProperty('disabled',true);
 expect(await choices.textContent()).not.toContain(selectedPath);
 await expect(choices.locator('option[value=other]')).toContainText(other.path);
 await choices.selectOption('other');
 await expect(page.locator('.project-picker + p')).toHaveText(other.path);
 selectedPath=projectRoot;includeOther=false;await invalidateProjectCatalog(page);
 await expect(choices.locator('option[value="'+projectId+'"]')).toHaveJSProperty('disabled',false);
 await expect(choices).toHaveValue('other');
 await expect(choices.locator('option:checked')).toHaveJSProperty('disabled',true);
 await choices.selectOption(projectId);
 await expect(page.locator('.project-picker + p')).toHaveText(projectRoot);
});

for(const width of [1440,390])for(const locale of ['zh-CN','en'])test(`home action gap at ${width} in ${locale}`,async({page})=>{
 await fixture(page,locale);
 await page.setViewportSize({width,height:width===390?844:960});
 await page.route('**/api/sessions',route=>route.request().method()==='POST'
  ?route.fulfill({status:422,json:{error:'Example task feedback'}}):route.fallback());
 await page.goto('/');
 const action=page.locator('.home button.primary'),options=page.locator('.home-turn-options');
 const tabs=page.locator('.creation-fields > .tabs button'),prompt=page.locator('.home textarea');
 const gap=async(selector='.home-turn-options')=>{
  const bounds=await action.evaluate((button,selector)=>{
   const previous=button.closest('form')!.querySelector(selector)!.getBoundingClientRect();
   const rect=button.getBoundingClientRect();
   return {gap:rect.top-previous.bottom,offset:rect.left-previous.left};
  },selector);
  expect(Math.abs(bounds.gap-22),'action gap, measured '+bounds.gap).toBeLessThanOrEqual(1);
  expect(Math.abs(bounds.offset)).toBeLessThanOrEqual(1);
 };
 await expect(pickerTrigger(page,'model')).toHaveAttribute('title','Model');
 await expect(options.locator('.option-error, .model-notice')).toHaveCount(0);
 await expect(action).toBeDisabled();await gap();
 for(const mode of [1,2]){
  await tabs.nth(mode).click();
  await expect(action).toBeDisabled();await gap();
  const fields=page.locator('.home .form-row input');
  await fields.first().fill('Example project');await fields.last().fill('example-project');
  if(mode===2)await page.locator('.home input[placeholder^="https://"]').fill('https://github.com/example/project.git');
  await prompt.fill('Example task');await expect(action).toBeEnabled();await gap();
  await prompt.fill('');
 }
 await tabs.first().click();
 await page.locator('.project-picker select').first().selectOption('workspace:'+projectId);
 await prompt.fill('Example task');
 await expect(action).toBeEnabled();await gap();
 await chooseWorkspaceEffort(page,'high');
 await expect(pickerTrigger(page,'effort')).toHaveText('high');await gap();
 const models=await openWorkspaceModels(page);
 const refresh=models.locator('[data-catalog="refresh"]');
 await expect(refresh).toBeEnabled();
 await refresh.press('Enter');
 await expect(options.locator('.model-notice')).toBeVisible();
 await page.keyboard.press('Escape');
 await gap();
 // Approach the action from the preceding control with the action at the scroll edge.
 await action.evaluate(button=>{
  const home=button.closest('main')!;
  home.scrollTop+=button.getBoundingClientRect().bottom-home.getBoundingClientRect().bottom-1;
 });
 await pickerTrigger(page,'permission').focus();await page.keyboard.press('Tab');
 await expect(action).toBeFocused();
 await expect(action).toHaveCSS('outline-width','2px');await expect(action).toHaveCSS('outline-offset','3px');
 expect(await action.evaluate(button=>Math.min(innerHeight,button.closest('main')!.getBoundingClientRect().bottom)-button.getBoundingClientRect().bottom)).toBeGreaterThanOrEqual(5);
 await page.screenshot({path:`${layoutShots}/action-${width}-${locale}.png`});
 await action.click();
 await expect(page.locator('.creation-fields > .error')).toContainText('Example task feedback');
 await gap('.creation-fields > .error');
 expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});
