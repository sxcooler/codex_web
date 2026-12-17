import {chooseWorkspaceModel} from './fixtures/workspace-picker.mjs';
import {nativeAgent} from './fixtures/native-agent.ts';
import { test, expect } from '@playwright/test';

test('switching back to a session recovers usage and a rejected image can be edited and sent again',async({page},testInfo)=>{
 const sent:any[]=[];let uploads=0,usageAvailable=false,usageReads=0;
 const uploadId='00000000-0000-4000-8000-000000000011';
 await page.addInitScript(()=>{window.EventSource=class extends EventTarget{constructor(){super();queueMicrotask(()=>this.dispatchEvent(new Event('ready')));}close(){}} as any;});
 await page.route('**/api/**',async route=>{
  const path=new URL(route.request().url()).pathname;let json:any={},status=200;
  if(path==='/api/auth/session')json={authenticated:true,csrfToken:'test'};
  else if(path==='/api/agents')json={agents:[nativeAgent]};
  else if(path==='/api/projects')json={projects:[]};
  else if(path==='/api/project-catalog')json={state:'ready',projects:[],workspaces:[]};
  else if(path==='/api/sessions')json={data:[{id:'a',name:'会话 A'},{id:'b',name:'会话 B'}],nextCursor:null};
  else if(path==='/api/models')json={data:[{model:'image-model',displayName:'Image model',inputModalities:['text','image']}]};
  else if(path==='/api/account/usage'){
   const passive=route.request().headers()['x-codex-read-mode']==='passive';
   if(!passive)usageReads++;
   if(usageAvailable)json={accountId:'a',updatedAt:Date.now(),rateLimits:{limitId:'codex',primary:{usedPercent:29}},resetSupported:false};
   else if(passive)json={deferred:true};
   else {status=503;json={code:'ACCOUNT_IDENTITY_UNVERIFIED',error:'fixture error'};}
  }
  else if(/\/sessions\/[ab]$/.test(path))json={thread:{id:path.at(-1),name:path.endsWith('a')?'会话 A':'会话 B',turns:[]},phase:'IDLE',pending:[],epoch:'fixture',revision:0};
  else if(path.endsWith('/status'))json={epoch:'fixture',revision:0,resync:false};
  else if(path==='/api/uploads'){uploads++;json={uploadId,name:'proof.png',kind:'image',size:67};}
  else if(path.endsWith('/messages')){
   sent.push(route.request().postDataJSON());
   if(sent.length===1){status=400;json={code:'RUNTIME_TURN_REJECTED',nativeReason:'inputTooLarge',error:'Native turn rejected'};}
  }
  await route.fulfill({json,status});
 });
 const initialUsage=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/account/usage'&&response.status()===503);
 await page.goto('/sessions/a');
 await initialUsage;
 const badge=page.locator('.account-usage-button');
 await expect(badge).toHaveAttribute('data-status','unknown');
 const before=usageReads;
 await page.getByRole('link',{name:'会话 B',exact:true}).click();
 await expect(page.locator('h1')).toHaveText('会话 B');
 usageAvailable=true;
 await page.getByRole('link',{name:'会话 A',exact:true}).click();
 await expect(badge).toHaveAttribute('data-status','current');
 await expect(badge.locator('.usage-headline')).toHaveText('· 71%');
 await expect.poll(()=>usageReads).toBeGreaterThan(before);
 const send=page.getByRole('button',{name:'发送',exact:true});
 await page.locator('#message').fill('原图草稿');
 await page.locator('input[type=file]').setInputFiles({name:'proof.png',mimeType:'image/png',buffer:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2FYAAAAASUVORK5CYII=','base64')});
 await send.click();
 await expect(page.locator('.outgoing-status').filter({hasText:'输入过长'})).toBeVisible();
 expect(sent).toHaveLength(1);
 const edit=page.locator('.outgoing-status button');
 for(const [language,width] of [['zh-CN',1440],['en',390]] as const){
  await page.setViewportSize({width,height:900});
  await page.evaluate(language=>{localStorage.setItem('codex-web:locale:v1',language);window.dispatchEvent(new Event('locale-changed'));},language);
  await expect(page.locator('.outgoing-status')).toContainText(language==='en'?'input was too long':'输入过长');
  await edit.focus();await page.keyboard.press('Shift+Tab');await page.keyboard.press('Tab');await expect(edit).toBeFocused();
  expect(await page.locator('.outgoing-status span').evaluate((detail)=>{
   const text=detail.getBoundingClientRect(),button=detail.nextElementSibling!.getBoundingClientRect();
   return Math.max(button.left-text.right,button.top-text.bottom);
  })).toBeGreaterThanOrEqual(6);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  await page.screenshot({path:testInfo.outputPath(`image-rejected-${language}-${width}.png`)});
 }
 await edit.press('Enter');
 await expect(page.locator('#message')).toHaveValue('原图草稿');
 await expect(page.locator('.attachments').getByText('proof.png')).toBeVisible();
 await page.locator('#message').fill('图');
 await page.getByRole('button',{name:'Send',exact:true}).click();
 await expect.poll(()=>sent.length).toBe(2);
 expect(sent.map(value=>value.text)).toEqual(['原图草稿','图']);
 expect(sent.map(value=>value.attachmentIds)).toEqual([[uploadId],[uploadId]]);
 expect(uploads).toBe(1);
});

test('mobile Enter keeps multiline drafts and desktop Enter still submits',async({page})=>{
 const sent:string[]=[];
 await page.addInitScript(()=>{window.EventSource=class extends EventTarget{constructor(){super();queueMicrotask(()=>this.dispatchEvent(new Event('ready')));}close(){}} as any;});
 await page.route('**/api/**',async route=>{
  const path=new URL(route.request().url()).pathname;let data:any={};
  if(path==='/api/auth/session')data={authenticated:true,csrfToken:'test'};
  else if(path==='/api/projects')data={projects:[]};
  else if(path==='/api/sessions')data={data:[],nextCursor:null};
  else if(path==='/api/models')data={data:[]};
  else if(path==='/api/permission-modes')data={modes:[],current:'custom'};
  else if(path==='/api/sessions/keyboard')data={thread:{id:'keyboard',name:'换行测试',turns:[]},phase:'IDLE',pending:[]};
  else if(path.endsWith('/messages'))sent.push(route.request().postDataJSON().text);
  await route.fulfill({json:data});
 });
 await page.setViewportSize({width:390,height:844});
 await page.goto('/sessions/keyboard');
 const input=page.locator('#message'),send=page.getByRole('button',{name:'发送',exact:true});
 await input.fill('第一行');await expect(send).toBeEnabled();
 await input.press('End');await input.press('Enter');await input.pressSequentially('第二行');
 await expect(input).toHaveValue('第一行\n第二行');expect(sent).toEqual([]);
 await send.click();await expect.poll(()=>sent).toEqual(['第一行\n第二行']);
 await page.setViewportSize({width:1440,height:900});
 await expect(page.locator('.composer-bottom')).toContainText('Shift+Enter');
 await input.fill('桌面');await input.press('End');await input.press('Shift+Enter');
 await expect(input).toHaveValue('桌面\n');
 await input.dispatchEvent('keydown',{key:'Enter',isComposing:true});
 await expect(input).toHaveValue('桌面\n');expect(sent).toHaveLength(1);
 await input.pressSequentially('换行');await expect(send).toBeEnabled();await input.press('Enter');
 await expect.poll(()=>sent).toEqual(['第一行\n第二行','桌面\n换行']);
});
test('pane drag persists ratios and read-only navigation preserves drafts without release',async({page})=>{
  const releases:string[]=[];
  await page.addInitScript(()=>{window.EventSource=class extends EventTarget{constructor(){super();queueMicrotask(()=>this.dispatchEvent(new Event('ready')));}close(){}} as any;});
  await page.route('**/api/**',async route=>{
    const url=new URL(route.request().url()),path=url.pathname,body=route.request().postDataJSON();
    let data:any={};
    if(path==='/api/auth/session')data={authenticated:true,csrfToken:'test'};
    else if(path==='/api/projects')data={projects:[{id:'p',name:'project',path:'C:/project'}]};
    else if(path==='/api/sessions')data={data:[{id:'a',name:'会话 A'},{id:'b',name:'会话 B'}],nextCursor:null};
    else if(path==='/api/models')data={data:[{id:'model',model:'model',displayName:'模型',supportedReasoningEfforts:[{reasoningEffort:'medium'}],inputModalities:['text','image']}]};
    else if(path==='/api/permission-modes')data={modes:[{id:'ask',label:'请求批准',available:true},{id:'auto-review',label:'帮我批准',available:true},{id:'full-access',label:'完全访问权限',available:true},{id:'custom',label:'自定义（config.toml）',available:true}],current:'ask'};
    else if(/\/sessions\/[ab]$/.test(path))data={thread:{id:path.split('/').pop(),name:path.endsWith('a')?'会话 A':'会话 B',cwd:'C:/project',turns:[]},project:{id:'p',path:'C:/project'},phase:'IDLE',pending:[],permissions:{approvalPolicy:'on-request',approvalsReviewer:'user',sandbox:{type:'workspaceWrite'}}};
    else if(path.endsWith('/release-on-leave')){releases.push(path);data={status:'released',handoffReady:true};}
    else if(path.endsWith('/git/files'))data={files:[],revision:'one'};
    else if(path.endsWith('/git/status'))data={entries:[]};
    else if(path.endsWith('/git/diff'))data={text:'',hunks:[]};
    else if(path.endsWith('/files'))data={entries:[]};
    await route.fulfill({json:data});
  });
  await page.goto('/sessions/a');
  await expect(page.getByRole('separator',{name:'调整左侧栏宽度'})).toBeVisible();
  await page.locator('#message').fill('保留的草稿');
  const handle=page.getByRole('separator',{name:'调整左侧栏宽度'}),box=(await handle.boundingBox())!;
  await page.mouse.move(box.x+box.width/2,box.y+100);await page.mouse.down();await page.mouse.move(box.x+60,box.y+100);await page.mouse.up();
  const saved=await page.evaluate(()=>localStorage.getItem('codex-web:layout:v1'));
  expect(saved).toBeTruthy();
  await page.getByRole('link',{name:'会话 B',exact:true}).click();
  await expect(page.locator('h1')).toHaveText('会话 B');
  expect(releases).toEqual([]);
  await page.getByRole('link',{name:'会话 A',exact:true}).click();
  await expect(page.locator('#message')).toHaveValue('保留的草稿');
  await page.reload();expect(await page.evaluate(()=>localStorage.getItem('codex-web:layout:v1'))).toBe(saved);
  await page.getByRole('button',{name:/审批方式/}).click();
  await expect(page.getByRole('menuitemradio',{name:/帮我批准/})).toBeVisible();
  await page.screenshot({path:'output/playwright/desktop-permissions.png',fullPage:true});
  await page.getByRole('menuitemradio',{name:/帮我批准/}).click();
  await expect(page.getByRole('button',{name:/审批方式：帮我批准/})).toBeVisible();
  await page.setViewportSize({width:831,height:900});
  await expect(page.getByRole('button',{name:'发送',exact:true})).toBeInViewport();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
  await page.setViewportSize({width:390,height:844});
  await expect(page.getByRole('separator',{name:'调整左侧栏宽度'})).not.toBeVisible();
  await page.locator('#message').fill('手机上的任务');
  await expect(page.getByRole('button',{name:'发送',exact:true})).toBeInViewport();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
  await page.screenshot({path:'output/playwright/mobile-chat.png',fullPage:true});
});

test('release waits for confirmation and reconnect never resubmits an uncertain message',async({page})=>{
 let sends=0,releases=0;let body:any;const id='recovery';
 await page.clock.install();
 await page.addInitScript(()=>{(window as any).sources=[];window.EventSource=class extends EventTarget{static CLOSED=2;readyState=1;constructor(){super();(window as any).sources.push(this);queueMicrotask(()=>this.dispatchEvent(new Event('ready')));}close(){this.readyState=2;}} as any;});
 await page.route('**/api/**',async route=>{const path=new URL(route.request().url()).pathname;let data:any={};let status=200;
  if(path==='/api/auth/session')data={authenticated:true,csrfToken:'test'};
  else if(path==='/api/projects')data={projects:[]};
  else if(path==='/api/sessions')data={data:[{id,name:'恢复测试'}],nextCursor:null};
  else if(path==='/api/models')data={data:[]};
  else if(path==='/api/permission-modes')data={modes:[],current:'custom'};
  else if(path==='/api/sessions/'+id)data={thread:{id,name:'恢复测试',turns:[]},phase:releases?'RELEASED':'IDLE',epoch:'fixture',revision:releases,syncCursor:'fixture:'+releases,release:{requested:releases>0,handoffReady:false,inProgress:false},project:null,pending:[],retry:{message:'暂时断线，正在重试'}};
  else if(path.endsWith('/status'))data={epoch:'fixture',revision:releases,resync:false};
  else if(path.endsWith('/messages')){sends++;body=route.request().postDataJSON();status=504;data={error:'结果未知'};}
  else if(path.endsWith('/release')){releases++;data={status:'released',handoffReady:releases>1,warning:'仍在等待释放占用'};}
  await route.fulfill({json:data,status});
 });
 await page.goto('/sessions/'+id);
 await expect(page.locator('.turn-retry')).toHaveCount(0);
 await page.locator('#message').fill('仅发送一次');await page.getByRole('button',{name:'发送',exact:true}).click();
 await expect(page.getByText('提交结果待核实，请先刷新历史：结果未知')).toBeVisible();expect(sends).toBe(1);expect(body.text).toBe('仅发送一次');
 const sourceCount=await page.evaluate(()=>(window as any).sources.length);
 await page.clock.fastForward(50_000);
 expect(await page.evaluate(()=>(window as any).sources.length)).toBeGreaterThan(sourceCount);expect(sends).toBe(1);
 await page.getByRole('button',{name:'操作',exact:true}).click();await page.getByRole('button',{name:'释放会话占用',exact:true}).click();
 await expect(page).toHaveURL(/\/sessions\/recovery$/);await expect(page.locator('.connection')).toHaveText('正在释放占用');await expect(page.locator('.notice').filter({hasText:'正在释放占用'})).toHaveCount(0);
 await page.getByRole('button',{name:'操作',exact:true}).click();await page.getByRole('button',{name:'释放会话占用',exact:true}).click();await expect(page).toHaveURL(/\/$/);expect(sends).toBe(1);
});

test('file diff and an attachment-only task use the selected options',async({page})=>{
 let sent:any;
 await page.addInitScript(()=>{window.EventSource=class extends EventTarget{constructor(){super();queueMicrotask(()=>this.dispatchEvent(new Event('ready')));}close(){}} as any;});
 await page.route('**/api/**',async route=>{const path=new URL(route.request().url()).pathname;let data:any={};
  if(path==='/api/auth/session')data={authenticated:true,activityWorkbench:true,csrfToken:'test'};
  else if(path==='/api/projects')data={projects:[{id:'p',name:'project',path:'C:/project'}],workRoot:'C:/work'};
  else if(path==='/api/project-catalog')data={state:'ready',projects:[],workspaces:[]};
  else if(path==='/api/sessions'&&route.request().method()==='GET')data={data:[],nextCursor:null};
  else if(path==='/api/sessions'){sent=route.request().postDataJSON();data={threadId:'files'};}
  else if(path==='/api/models')data={data:[{id:'m',model:'m',displayName:'测试模型',supportedReasoningEfforts:[{reasoningEffort:'high'}],isDefault:true}]};
  else if(path==='/api/permission-modes')data={current:'ask',modes:[{id:'ask',available:true}]};
  else if(path==='/api/uploads')data={uploadId:'00000000-0000-4000-8000-000000000011',name:'note.txt',size:5,kind:'file'};
  else if(path==='/api/sessions/files')data={thread:{id:'files',name:'文件测试',turns:[],status:{type:'notLoaded'}},project:{id:'p',path:'C:/project'},phase:'IDLE',pending:[]};
  else if(path.endsWith('/git/files'))data={files:new URL(route.request().url()).searchParams.get('staged')==='true'?[]:[{path:'note.txt',status:'M',added:1,deleted:1}]};
  else if(path.endsWith('/git/log'))data={repository:true,commits:[],branches:[],nextCursor:null};
  else if(path.endsWith('/git/diff'))data={hunks:[{oldStart:1,oldLines:1,newStart:1,newLines:1,lines:[{kind:'delete',text:'before',oldLine:1},{kind:'add',text:'after',newLine:1}]}]};
  await route.fulfill({json:data});
 });
 await page.goto('/new');
 for(const [sizes,message] of [
  [[1,1,1,1,1,1],'附件数量超限：每条消息最多 5 个附件。'],
  [[15*1024*1024+1],'单个文件过大：“file-0.png”超过 15 MiB，请压缩后重试。'],
 ] as const){
  await page.locator('input[type=file]').evaluate((input,sizes)=>{const files=new DataTransfer();sizes.forEach((size,i)=>files.items.add(new File([new Uint8Array(size)],`file-${i}.png`,{type:'image/png'})));(input as HTMLInputElement).files=files.files;input.dispatchEvent(new Event('change',{bubbles:true}));},sizes);
  await expect(page.locator('.attachments [role=alert]')).toHaveText(message);
  await expect(page.locator('.attachments li')).toHaveCount(0);
 }
 await page.locator('input[type=file]').evaluate(input=>{const files=new DataTransfer();for(let i=0;i<5;i++)files.items.add(new File([new Uint8Array(15*1024*1024)],`file-${i}.png`,{type:'image/png'}));(input as HTMLInputElement).files=files.files;input.dispatchEvent(new Event('change',{bubbles:true}));});
 await expect(page.locator('.attachments li small').filter({hasText:'就绪'})).toHaveCount(5,{timeout:15000});
 await expect(page.locator('.attachments [role=alert]')).toHaveCount(0);
 for(let i=0;i<5;i++)await page.getByRole('button',{name:'移除附件 note.txt',exact:true}).first().click();
 await page.locator('input[type=file]').setInputFiles({name:'note.txt',mimeType:'text/plain',buffer:Buffer.from('hello')});
 await expect(page.getByText(/KiB · 就绪/)).toBeVisible();
 await expect(page.locator('.attachments [role=alert]')).toHaveCount(0);
 await chooseWorkspaceModel(page,'codex','m','high');
 await page.getByRole('button',{name:'开始任务 →'}).click();
 await expect(page.getByRole('heading',{name:'文件测试'})).toBeVisible();
 await expect(page.locator('.connection')).toContainText('历史浏览');
 await expect(page.getByRole('status').filter({hasText:/会话已从运行时卸载/})).toHaveCount(0);
 expect(sent.model).toBe('m');expect(sent.effort).toBe('high');expect(sent.attachmentIds).toEqual(['00000000-0000-4000-8000-000000000011']);expect(sent).not.toHaveProperty('prompt');
 await page.getByRole('button',{name:/^未提交变更/}).click();
 await page.getByRole('treeitem',{name:/^note\.txt\b/}).click();
 await expect(page.locator('.unified-cell code').filter({hasText:'before'})).toBeVisible();
 await page.getByRole('button',{name:'并排视图'}).click();
 await expect(page.locator('.split-cell code').filter({hasText:'after'})).toBeVisible();
 await expect(page.getByRole('link',{name:'下载 patch'})).toHaveAttribute('href',/path=note.txt/);
 await page.locator('#message').evaluate(element=>{const clipboardData=new DataTransfer();clipboardData.items.add(new File(['image'],'pasted.png',{type:'image/png'}));element.dispatchEvent(new ClipboardEvent('paste',{clipboardData,bubbles:true,cancelable:true}));});
 await expect(page.locator('.attachments li')).toHaveCount(1);
 await page.setViewportSize({width:390,height:844});
 await page.getByRole('button',{name:'展开右侧栏'}).click();
 await expect(page.getByRole('complementary',{name:'项目面板'})).toBeVisible();
 await expect(page.getByRole('complementary',{name:'项目面板'}).getByRole('treeitem',{name:/^note\.txt\b/,selected:true})).toBeVisible();
 await expect(page.getByText('Invalid request',{exact:true})).toHaveCount(0);
 await page.screenshot({path:'output/playwright/mobile-project-drawer.png'});
 await page.getByRole('button',{name:'收起右侧栏'}).click();
 await expect(page.getByRole('status').filter({hasText:/会话已从运行时卸载/})).toHaveCount(0);
});

test('only an explicit write on rapid return cancels release after delayed leave completes',async({page})=>{
 let completeLeave:(()=>void)|undefined;const calls:string[]=[];
 await page.addInitScript(()=>{window.EventSource=class extends EventTarget{constructor(){super();queueMicrotask(()=>this.dispatchEvent(new Event('ready')));}close(){}} as any;});
 await page.route('**/api/**',async route=>{const path=new URL(route.request().url()).pathname;let data:any={};
  if(path==='/api/auth/session')data={authenticated:true,csrfToken:'test'};
  else if(path==='/api/projects')data={projects:[]};
  else if(path==='/api/sessions')data={data:[{id:'a',name:'甲'},{id:'b',name:'乙'}],nextCursor:null};
  else if(/\/sessions\/[ab]$/.test(path))data={thread:{id:path.at(-1),name:path.endsWith('a')?'甲':'乙',turns:[]},phase:'IDLE',pending:[],epoch:'fixture',revision:0,syncCursor:'fixture:0'};
  else if(path==='/api/sessions/a/release-on-leave'){calls.push('leave-start');await new Promise<void>(resolve=>{completeLeave=resolve;});calls.push('leave-done');}
  else if(path==='/api/sessions/a/cancel-release')calls.push('cancel');
  else if(path==='/api/sessions/a/messages')calls.push('write');
  await route.fulfill({json:data});
 });
 await page.goto('/sessions/a');await expect(page.locator('h1')).toHaveText('甲');await page.locator('#message').fill('明确写入');await page.getByRole('button',{name:'发送',exact:true}).click();await expect.poll(()=>calls.includes('write')).toBe(true);calls.length=0;
 await page.getByRole('link',{name:'乙',exact:true}).click();await expect(page.locator('h1')).toHaveText('乙');
 await expect.poll(()=>!!completeLeave).toBe(true);
 await page.getByRole('link',{name:'甲',exact:true}).click();await expect(page).toHaveURL(/sessions\/a$/);
 await page.getByRole('button',{name:'操作',exact:true}).click();await page.getByRole('button',{name:'刷新当前会话'}).click();await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
 expect(calls).toEqual(['leave-start']);await page.locator('#message').fill('明确再次写入');await page.getByRole('button',{name:'发送',exact:true}).click();await expect(page.locator('.composer button.primary:visible')).toBeDisabled();
 expect(calls).toEqual(['leave-start']);completeLeave!();
 await expect.poll(()=>calls).toEqual(['leave-start','leave-done','cancel','write']);await expect(page.locator('h1')).toHaveText('甲');
});

test('creation context survives navigation and late-created tasks are automatically released',async({page})=>{
 let finishCreate:(()=>void)|undefined,sent:any;const released:string[]=[];
 await page.addInitScript(()=>{window.EventSource=class extends EventTarget{constructor(){super();queueMicrotask(()=>this.dispatchEvent(new Event('ready')));}close(){}} as any;});
 await page.route('**/api/**',async route=>{const path=new URL(route.request().url()).pathname;let data:any={};
  if(path==='/api/auth/session')data={authenticated:true,csrfToken:'test'};
  else if(path==='/api/projects')data={projects:[{id:'p',name:'正确项目',path:'C:/project'}]};
  else if(path==='/api/project-catalog')data={state:'ready',projects:[{id:'native-p',name:'正确项目',roots:[{path:'C:/project',workspaceId:'p',available:true}]}],workspaces:[{workspaceId:'p',nativeProjectId:'native-p',status:'synced'}]};
  else if(path==='/api/sessions'&&route.request().method()==='GET')data={data:[{id:'other',name:'其他会话'}],nextCursor:null};
  else if(path==='/api/sessions'){sent=route.request().postDataJSON();await new Promise<void>(resolve=>{finishCreate=resolve;});data={threadId:'late',status:'idle'};}
  else if(path==='/api/sessions/other')data={thread:{id:'other',name:'其他会话',turns:[]},phase:'IDLE',pending:[],epoch:'fixture',revision:0,syncCursor:'fixture:0'};
  else if(path.endsWith('/release-on-leave'))released.push(path);
  await route.fulfill({json:data});
 });
 await page.goto('/');await page.getByRole('combobox',{name:'项目',exact:true}).selectOption('native:native-p');await page.getByRole('textbox',{name:'任务',exact:true}).fill('项目任务');
 await page.getByRole('link',{name:'其他会话',exact:true}).click();await expect(page.locator('h1')).toHaveText('其他会话');
 await page.getByRole('link',{name:'＋ 新任务'}).click();await expect(page.getByRole('combobox',{name:'项目',exact:true})).toHaveValue('native:native-p');await expect(page.getByRole('textbox',{name:'任务',exact:true})).toHaveValue('项目任务');
 await page.getByRole('button',{name:'开始任务 →'}).click();await expect.poll(()=>!!finishCreate).toBe(true);expect(sent.projectId).toBe('p');await expect(page.getByRole('textbox',{name:'任务',exact:true})).toBeDisabled();
 await page.getByRole('link',{name:'其他会话',exact:true}).click();await expect(page.locator('h1')).toHaveText('其他会话');finishCreate!();
 await expect.poll(()=>released.includes('/api/sessions/late/release-on-leave')).toBe(true);await expect(page).toHaveURL(/sessions\/other$/);
});
