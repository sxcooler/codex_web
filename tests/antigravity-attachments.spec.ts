import {expect,test} from '@playwright/test';
import {workbenchResponse} from './fixtures/workbench.ts';

test('Antigravity sends selected and clipboard files through the new-task and legacy composers',async({page},info)=>{
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
  const files={
    'too-large.txt':{uploadId:'00000000-0000-0000-0000-000000000001',kind:'file',mime:'text/plain',size:1024*1024},
    'clipboard.png':{uploadId:'00000000-0000-0000-0000-000000000002',kind:'image',mime:'image/png',size:png.length},
    'details.md':{uploadId:'00000000-0000-0000-0000-000000000003',kind:'file',mime:'text/markdown',size:14},
  };
  const sent:Record<string,unknown>[]=[];
  const turns:object[]=[];
  let finishFirstDetailUpload:(()=>void)|undefined;
  let title='Antigravity attachments';
  const model='gemini-4-neon',catalog={models:[{id:model,label:'Neon',efforts:['low']}],defaultModel:model,defaultEffort:'low',
    nativePermissions:{app:{state:'configured',preset:'auto',categories:['shell']},cli:{state:'default',categories:[]},
      project:{state:'default',categories:[]},session:{state:'reported',modeId:'default'},approvals:[],writeScope:'unknown'},
    sessionDetails:{mode:{selected:'default',available:[{id:'default',label:'Native default'}]},commands:[{name:'permissions'}]}};
  const errors:string[]=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.addInitScript(()=>{
    localStorage.setItem('codex-web:locale:v1','en');
    localStorage.setItem('codex-web.agent','antigravity');
    const streams=new Set<EventTarget>();
    Object.assign(window,{fixtureRefresh:()=>{for(const stream of streams)stream.dispatchEvent(new Event('change'));}});
    window.EventSource=class extends EventTarget{constructor(){super();streams.add(this);}close(){streams.delete(this);}} as unknown as typeof EventSource;
  });
  await page.route('**/api/**',async route=>{
    const url=new URL(route.request().url()),method=route.request().method();
    if(url.pathname==='/api/uploads'&&method==='POST'){
      const contents=route.request().postData()??'';
      const entry=Object.entries(files).find(([name])=>contents.includes(`filename="${name}"`));
      if(!entry)throw new Error('Fixture did not recognize the uploaded attachment.');
      const [name,file]=entry;
      if(name==='details.md'&&!sent.length)await new Promise<void>(resolve=>{finishFirstDetailUpload=resolve;});
      return route.fulfill({json:{...file,name}});
    }
    if(url.pathname==='/api/uploads/'+files['clipboard.png'].uploadId)return route.fulfill({contentType:'image/png',body:png});
    if(url.pathname==='/api/auth/session')return route.fulfill({json:{authenticated:true,csrfToken:'fixture'}});
    if(url.pathname==='/api/projects')return route.fulfill({json:{projects:[],workRoot:'C:/isolated'}});
    if(url.pathname==='/api/project-catalog')return route.fulfill({json:{state:'ready',projects:[],workspaces:[]}});
    if(url.pathname==='/api/agents')return route.fulfill({json:{agents:[{id:'antigravity',label:'Antigravity',view:'standard',available:true,permissionModes:['ask','auto','accept-edits','full-access'],conversation:false}]}});
    if(url.pathname.endsWith('/models'))return route.fulfill({json:catalog});
    if(url.pathname==='/api/agents/antigravity/usage')return route.fulfill({json:{agentId:'antigravity',model:url.searchParams.get('model')??undefined,status:'unavailable',reason:'not-logged-in'}});
    if(url.pathname==='/api/sessions'&&method==='POST'){
      const body=route.request().postDataJSON();sent.push(body);
      turns.push({id:'first',clientRequestId:body.clientRequestId,text:body.prompt,reply:'First attachment received',status:'completed',attachmentDelivery:'received',attachments:[{...files['clipboard.png'],name:'clipboard.png'}]});
      return route.fulfill({json:{threadId:'attachments-fixture',conversationUrl:'/agent-conversations/attachments-fixture',status:'completed',attachmentDelivery:'received'}});
    }
    if(url.pathname.startsWith('/api/agent-conversations/attachments-fixture')){
      if(method==='POST'){
        const body=route.request().postDataJSON();sent.push(body);
        turns.push({id:'follow-up',clientRequestId:body.clientRequestId,text:body.text,reply:'Follow-up attachment received',status:'completed',attachmentDelivery:'received',attachments:[{...files['details.md'],name:'details.md'}]});
      }
      return route.fulfill({json:{id:'attachments-fixture',title,agentId:'antigravity',catalog,model,effort:'low',version:turns.length,turns,window:{positions:turns.map((_item,i)=>i)}}});
    }
    return route.fulfill({json:{data:[],nextCursor:null}});
  });
  await page.goto('/',{waitUntil:'domcontentloaded'});
  const newPrompt=page.locator('.home textarea'),start=page.getByRole('button',{name:'Start task →',exact:true});
  await newPrompt.fill('First attachment');
  const permissions=page.locator('[data-next-turn-trigger="permission"]:visible');
  await expect(permissions).toContainText('Auto');
  await permissions.click();
  await page.locator('[data-permission=ask]').click();
  const selectFile=page.locator('.home input[type=file]');
  await selectFile.setInputFiles({name:'too-large.txt',mimeType:'text/plain',buffer:Buffer.alloc(1024*1024,65)});
  await expect(page.getByRole('alert').filter({hasText:'too-large.txt'})).toContainText('exceeds 1 MiB');
  await expect(start).toBeDisabled();
  await page.screenshot({path:info.outputPath('agy-attachment-limit.png')});
  await page.getByRole('button',{name:/remove.*too-large\.txt/i}).click();
  await newPrompt.evaluate((element,base64)=>{
    const data=new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob(base64),character=>character.charCodeAt(0))],'clipboard.png',{type:'image/png'}));
    element.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
  },png.toString('base64'));
  await expect(page.getByRole('img',{name:'clipboard.png'})).toBeVisible();
  await selectFile.setInputFiles({name:'details.md',mimeType:'text/markdown',buffer:Buffer.from('Fixture detail')});
  const picture=page.getByRole('button',{name:'Preview attachment clipboard.png'});
  await picture.getByRole('img').click();
  const preview=page.locator('.attachment-preview:modal');
  await expect(preview).toHaveAccessibleName('clipboard.png');
  await expect(preview.locator('img')).toBeVisible();
  await preview.getByRole('button',{name:'View actual size'}).click();
  await expect(preview.locator('img')).toHaveAttribute('data-zoomed','true');
  await preview.getByRole('button',{name:'Next attachment'}).click();
  await expect(preview).toHaveAccessibleName('details.md');
  await expect(preview.locator('pre')).toHaveText('Fixture detail');
  await expect(preview.getByText('2 of 2')).toBeVisible();
  const download=preview.getByRole('link',{name:'Download full file'});
  const localUrl=await download.getAttribute('href');
  await expect.poll(()=>typeof finishFirstDetailUpload).toBe('function');
  finishFirstDetailUpload!();
  await expect(page.locator('[data-draft-attachment]').filter({hasText:'details.md'})).toContainText('Ready');
  await expect(download).toHaveAttribute('href',localUrl!);
  await page.screenshot({path:info.outputPath('new-task-attachment-preview.png')});
  await page.keyboard.press('Escape');
  await expect(picture).toBeFocused();
  await expect(newPrompt).toHaveValue('First attachment');
  await page.getByRole('button',{name:'Remove attachment details.md'}).click();
  await expect(start).toBeEnabled();
  await start.click();
  await expect(page).toHaveURL(/agent-conversations\/attachments-fixture$/);
  await expect(page.getByRole('link',{name:'clipboard.png'})).toBeVisible();
  await expect(page).toHaveTitle('Antigravity attachments - Codex Web');
  title='  Renamed\n  Antigravity task   ';
  await page.evaluate(()=>Reflect.get(window,'fixtureRefresh')());
  await expect(page).toHaveTitle('Renamed Antigravity task - Codex Web');
  const followUp=page.locator('.composer textarea');
  await followUp.fill('Second attachment');
  await page.locator('.composer input[type=file]').setInputFiles({name:'details.md',mimeType:'text/markdown',buffer:Buffer.from('Fixture detail')});
  await page.setViewportSize({width:390,height:900});
  const help=page.getByRole('button',{name:'View native permission help'});
  await expect(help).toHaveCount(1);
  const conversationPermission=page.locator('[data-next-turn-trigger="permission"]:visible');
  const nextPermission=await conversationPermission.innerText();
  await conversationPermission.focus();
  await page.keyboard.press('Tab');
  await expect(help).toBeFocused();
  const [permissionBounds,helpBounds]=await Promise.all([conversationPermission.boundingBox(),help.boundingBox()]);
  expect(helpBounds!.x-permissionBounds!.x-permissionBounds!.width).toBeGreaterThanOrEqual(4);
  expect(Math.abs(helpBounds!.y-permissionBounds!.y)).toBeLessThan(8);
  await page.keyboard.press('Enter');
  const helpPanel=page.getByRole('dialog',{name:'View native permission help'});
  await expect(helpPanel.getByText('Current ACP session',{exact:true})).toBeVisible();
  await expect(helpPanel.getByText('Web permissions for the next turn')).toBeVisible();
  await expect(helpPanel.locator('dl').getByText('Native default',{exact:true})).toBeVisible();
  await helpPanel.getByText('Native permission sources',{exact:true}).click();
  await expect(helpPanel.getByText('Shared configuration',{exact:true})).toBeVisible();
  await page.screenshot({path:info.outputPath('agy-permission-english-mobile.png')});
  await page.keyboard.press('Escape');
  await expect(help).toBeFocused();
  await expect(conversationPermission).toHaveText(nextPermission);
  await page.getByRole('button',{name:'Preview attachment details.md'}).click();
  await expect(preview.locator('pre')).toHaveText('Fixture detail');
  await page.screenshot({path:info.outputPath('agy-attachment-preview-english-mobile.png')});
  await page.keyboard.press('Escape');
  await expect(page).toHaveTitle('Renamed Antigravity task - Codex Web');
  const upload=page.getByRole('button',{name:/remove.*details\.md/i});
  await expect(upload).toBeVisible();
  await upload.focus();
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  await expect(upload).toBeFocused();
  expect(await upload.evaluate(element=>{
    const {width,height}=element.getBoundingClientRect();
    return width>=44&&height>=44&&element.matches(':focus-visible');
  })).toBe(true);
  await page.screenshot({path:info.outputPath('agy-attachment-follow-up.png')});
  await page.getByRole('button',{name:'Send',exact:true}).click();
  await expect(page.getByText('Follow-up attachment received')).toBeVisible();
  await expect(followUp).toHaveValue('');
  await expect(upload).toHaveCount(0);
  await page.reload({waitUntil:'domcontentloaded'});
  await expect(page.getByRole('link',{name:'details.md'})).toHaveAttribute('download','details.md');
  expect(sent).toHaveLength(2);
  expect(sent[0]).toMatchObject({permissionMode:'ask',agentId:'antigravity',attachmentIds:[files['clipboard.png'].uploadId]});
  expect(sent[1]).toMatchObject({text:'Second attachment',attachmentIds:[files['details.md'].uploadId]});
  expect(errors).toEqual([]);
});

test('the workbench agy dialog restores its title and reading position and follows live progress',async({page},info)=>{
  const editorId='workbench-agy',now=Date.now(),turns=Array.from({length:16},(_,index)=>({
    id:'fixture-turn-'+index,text:'核对第 '+index+' 轮',reply:'模拟历史记录。'.repeat(90),status:'completed',
  }));
  let current={id:'current',text:'检查正在执行的任务',reply:'',status:'running',toolSteps:undefined as {id:string;title:string}[]|undefined};
  let version=1;
  const frame={at:now,version:1,reset:true,removed:[],limited:false,nativeOffline:false,rows:[{
    id:'editor:'+editorId,editorId,agent:'antigravity',title:'工作台里的 agy 会话',state:'running',startedAt:now-500,updatedAt:now,
    events:[{kind:'running',state:'running',at:now}],
  }]};
  await page.setViewportSize({width:1280,height:900});
  await page.addInitScript(frame=>{
    localStorage.setItem('codex-web:locale:v1','zh-CN');
    const streams=new Set<{url:string;dispatchEvent:(event:Event)=>boolean}>();
    Object.assign(window,{fixtureRefresh:()=>{
      for(const stream of streams)if(stream.url.includes('/agent-conversations/'))stream.dispatchEvent(new Event('change'));
    },fixtureStreams:()=>Array.from(streams,stream=>stream.url)});
    window.EventSource=class extends EventTarget{
      constructor(public url:string){
        super();streams.add(this);
        if(url.includes('activity=1'))queueMicrotask(()=>this.dispatchEvent(new MessageEvent('activity',{data:JSON.stringify(frame)})));
      }
      close(){streams.delete(this);}
    } as unknown as typeof EventSource;
  },frame);
  await page.route('**/api/**',route=>{
    const path=new URL(route.request().url()).pathname;
    if(path==='/api/agents')return route.fulfill({json:{agents:[{id:'antigravity',label:'Antigravity',view:'standard',available:true,permissionModes:['ask','auto'],conversation:false}]}});
    if(path==='/api/agent-conversations/'+editorId)return route.fulfill({json:{id:editorId,agentId:'antigravity',title:frame.rows[0].title,
      version,turns:[...turns,current],catalog:{models:[],sessionDetails:{mode:{selected:'default',available:[{id:'default',label:'原生默认'}]},commands:[{name:'permissions'}]}}}});
    if(path==='/api/workbench/history')return route.fulfill({json:{rows:[],limited:false,summaries:{}}});
    return route.fulfill({json:workbenchResponse(path)});
  });
  await page.goto('/',{waitUntil:'domcontentloaded'});
  const card=page.locator('.activity-card').getByText(frame.rows[0].title,{exact:true});
  await expect(card).toBeVisible();
  await page.evaluate(()=>{document.title='测试工作台 - Codex Web';});
  await card.click();
  const dialog=page.locator('.wb-dialog');
  await expect(dialog).toBeVisible();
  await expect(page).toHaveTitle('工作台里的 agy 会话 - Codex Web');
  const status=dialog.locator('.session-toolbar .connection');
  await expect(status).toHaveText('正在连接');
  current={...current,toolSteps:[{id:'one',title:'读取项目状态'}]};version++;
  await page.evaluate(()=>Reflect.get(window,'fixtureRefresh')());
  await expect(status).toHaveText('运行中');
  const permissions=dialog.locator('[data-next-turn-trigger="permission"]:visible');
  await permissions.focus();await page.keyboard.press('Tab');
  const help=dialog.getByRole('button',{name:'查看原生权限说明'});
  await expect(help).toBeFocused();
  await page.keyboard.press('Enter');
  const helpPanel=dialog.getByRole('dialog',{name:'查看原生权限说明'});
  await expect(helpPanel.getByText('当前 ACP 会话')).toBeVisible();
  await expect(helpPanel.getByText('Web 下一轮权限')).toBeVisible();
  await page.screenshot({path:info.outputPath('agy-permission-zh-desktop.png')});
  await page.keyboard.press('Escape');
  await expect(help).toBeFocused();
  await expect(dialog).toBeVisible();
  current={...current,status:'unknown'};version++;
  await page.evaluate(()=>Reflect.get(window,'fixtureRefresh')());
  await expect(status).toHaveText('执行结果未知');
  const timeline=dialog.locator('.timeline');
  // Lazy Markdown replaces a shorter plain-text fallback. Let the browser finish
  // anchoring the transcript before measuring both the turn and the scroll offset.
  const paragraph=timeline.locator('[data-turn-id="fixture-turn-1"] .markdown-message');
  const offset=()=>paragraph.evaluate(el=>el.getBoundingClientRect().top-el.closest('.timeline')!.getBoundingClientRect().top);
  await expect(timeline.locator('[data-turn-id="fixture-turn-0"] .markdown-message')).toBeVisible();
  await expect(paragraph).toBeVisible();
  await timeline.evaluate(element=>element.scrollTop=580);
  await expect.poll(()=>timeline.evaluate(element=>element.scrollTop)).toBe(580);
  const before=await offset();
  await expect(paragraph).toBeInViewport();
  await dialog.getByRole('button',{name:'关闭弹窗',exact:true}).click();
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveTitle('测试工作台 - Codex Web');
  await expect.poll(()=>page.evaluate(()=>Reflect.get(window,'fixtureStreams')().filter((url:string)=>url.includes('/agent-conversations/')))).toEqual([]);
  await card.click();
  await expect(page).toHaveTitle('工作台里的 agy 会话 - Codex Web');
  await expect.poll(()=>timeline.evaluate(element=>element.scrollTop)).toBe(580);
  await expect(paragraph).toBeInViewport();
  await expect.poll(offset).toBeCloseTo(before,0);
});
