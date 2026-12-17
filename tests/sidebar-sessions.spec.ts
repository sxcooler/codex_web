import {test,expect,type Page} from '@playwright/test';

async function setup(page:Page){
  const queries:URLSearchParams[]=[],errors:string[]=[],consoleErrors:string[]=[],failed:string[]=[],posts:string[]=[],rows=[
    {id:'star',name:'收藏会话',cwd:'c:\\WORK\\One',updatedAt:1,metadata:{favorite:true}},
    {id:'root',name:'根目录任务',cwd:'C:/work',updatedAt:9},
    {id:'outside',name:'外部任务',cwd:'C:/external/One',updatedAt:8},
    {id:'outside-two',name:'同名外部目录',cwd:'C:/another/One',updatedAt:7.5},
    {id:'one',name:'普通会话',cwd:'C:/work/One',updatedAt:7},
    {id:'missing',name:'缺少目录',updatedAt:6},
    {id:'posix-root',name:'POSIX 根目录',cwd:'/',updatedAt:5.5},
    {id:'fallback',name:'旧元数据目录',updatedAt:5,metadata:{project_path:'C:/work/Two'}},
  ];
  const projectOne={id:'one',name:'项目一',path:'C:/work/One'},projectTwo={id:'two',name:'项目二',path:'C:/work/Two'};
  const projects=[projectOne,projectTwo],catalogReads:string[]=[];
  const state={queries,errors,consoleErrors,failed,posts,catalogReads,catalogUnavailable:false,hold:false,finish:()=>{},fail:false};
  page.on('pageerror',error=>errors.push(error.message));page.on('console',message=>{if(message.type()==='error')consoleErrors.push(message.text());});page.on('requestfailed',request=>failed.push(request.url()));
  await page.addInitScript(()=>{
    (window as any).__sources=[];
    window.EventSource=class extends EventTarget{
      closed=false;
      constructor(public readonly url:string){super();(window as any).__sources.push(this);}
      close(){this.closed=true;}
    } as any;
  });
  await page.route('**/api/**',async route=>{
    const url=new URL(route.request().url()),path=url.pathname;let data:any={};
    if(route.request().method()==='POST')posts.push(path);
    if(path==='/api/auth/session')data={authenticated:true,activityWorkbench:true,csrfToken:'test'};
    else if(path==='/api/projects'||path==='/api/projects/refresh'){
      if(path==='/api/projects')catalogReads.push(path);
      else projectTwo.name='项目二（已刷新）';
      data={projects,workRoot:'C:/work'};
    }
    else if(path==='/api/project-catalog'){
      catalogReads.push(path);
      data={state:state.catalogUnavailable?'unavailable':'ready',
        projects:[{id:'project-one',name:projectOne.name,roots:[{path:projectOne.path,workspaceId:projectOne.id,available:true}]}],
        workspaces:[{workspaceId:projectOne.id,nativeProjectId:'project-one',status:'synced'},{workspaceId:projectTwo.id,nativeProjectId:null,status:'failed'}],
      };
    }
    else if(path==='/api/files')data={files:[]};
    else if(path==='/api/models')data={data:[]};
    else if(path==='/api/permission-modes')data={modes:[]};
    else if(path==='/api/codex/settings')data={supported:true,writable:false,fields:Object.fromEntries(['model','model_reasoning_effort','approval_policy','approvals_reviewer','sandbox_mode','workspaceNetworkAccess','web_search','service_tier','memoriesEnabled','generateMemories','useMemories','allowExternalMemory'].map(key=>[key,{userValue:null,effectiveValue:null,writable:false}]))};
    else if(path==='/api/sessions/one')data={thread:{id:'one',name:'普通会话',turns:[]},phase:'IDLE',pending:[],epoch:'test',revision:0,syncCursor:'test:0'};
    else if(path.endsWith('/status'))data={resync:false};
    else if(path==='/api/sessions'){
      queries.push(url.searchParams);const term=url.searchParams.get('searchTerm');
      if(state.hold&&term==='旧搜索')await new Promise<void>(resolve=>{state.finish=resolve;});
      if(state.fail)return route.fulfill({status:503,json:{error:'列表不可用'}});
      data={data:term?(term==='没有结果'?[]:term==='分页搜索'&&url.searchParams.has('cursor')?[{id:'search-'+url.searchParams.get('cursor'),name:'分页搜索 '+url.searchParams.get('cursor'),cwd:'C:/work/One'}]:[{id:term==='旧搜索'?'stale':'search',name:term+' 索引标题',cwd:'C:/work/One'}]):url.searchParams.has('cursor')?[{id:'page',name:'下一页',cwd:'C:/work/Two',updatedAt:4}]:url.searchParams.get('archived')==='true'?[{id:'archived',name:'归档任务',cwd:'C:/work/One'}]:[...rows,...(url.searchParams.get('includeHidden')==='true'?[{id:'hidden',name:'隐藏任务',metadata:{hidden:true}}]:[])],nextCursor:term==='分页搜索'?url.searchParams.get('cursor')==='search-next'?'search-last':url.searchParams.has('cursor')?null:'search-next':term||url.searchParams.has('cursor')||url.searchParams.has('archived')?null:'next'};
    }
    if(path==='/api/sessions')data.data=data.data.map((row:any)=>({...row,recencyAt:row.updatedAt}));
    await route.fulfill({json:data}).catch(()=>{});
  });
  return state;
}
async function openSidebar(page:Page){
  const toggle=page.locator('[data-panel-toggle="left"]').first();
  if(await toggle.getAttribute('aria-expanded')==='false')await toggle.press('Enter');
  await expect(page.locator('.sidebar .new-task')).toBeVisible();
}
const filterButton=(page:Page)=>page.getByRole('button',{name:'筛选会话',exact:true});
const searchButton=(page:Page)=>page.getByRole('button',{name:'搜索会话标题',exact:true});

test('a single directory groups both agents without confusing identical native IDs', async ({page},info) => {
  await setup(page);
  const standaloneReads:string[]=[];
  page.on('request',request=>{
    if(new URL(request.url()).pathname==='/api/agent-conversations')standaloneReads.push(request.url());
  });
  const items=[
    {source:'native',id:'shared',agentId:'codex',name:'Codex 问候',cwd:'C:/work/One',recencyAt:21,conversationUrl:'/sessions/shared'},
    {source:'editor',id:'shared',agentId:'antigravity',agentLabel:'Antigravity',workspaceId:'one',name:'Antigravity 问候',recencyAt:22,conversationUrl:'/agent-conversations/shared'},
    {source:'editor',id:'rootless',agentId:'antigravity',agentLabel:'Antigravity',workspaceId:null,name:'无项目的问候',recencyAt:19,conversationUrl:'/agent-conversations/rootless'},
    {source:'editor',id:'custom',agentId:'local-acp',agentLabel:'Atlas',workspaceId:'one',name:'检查长标题在会话列表变窄时能否给图标和菜单留出空间',recencyAt:18,conversationUrl:'/agent-conversations/custom'},
  ];
  await page.route('**/api/sessions?**',async route=>{
    const query=new URL(route.request().url()).searchParams;
    if(query.get('directory')!=='true')return route.fallback();
    const term=query.get('searchTerm')??'';
    return route.fulfill({json:{data:items.filter(item=>item.name.includes(term)),nextCursor:null,sources:{native:'ready',editor:'ready'}}});
  });
  await page.goto('/?fixture=unified-directory');await openSidebar(page);
  const sidebar=page.locator('.sidebar');
  const project=sidebar.locator('.project-session-group').filter({has:page.getByRole('heading',{name:'项目一',exact:true})});
  const agentLink=project.getByRole('link',{name:/Antigravity 问候/});
  await expect(agentLink).toHaveAttribute('href','/agent-conversations/shared');
  await expect(project.getByRole('link',{name:/Codex 问候/})).toHaveAttribute('href','/sessions/shared');
  await expect(project.locator('.recent-row .session-menu')).toHaveCount(1);
  const unassigned=sidebar.locator('.project-session-group').filter({has:page.getByRole('heading',{name:'无项目',exact:true})});
  await expect(unassigned.getByRole('link',{name:/无项目的问候/})).toHaveAttribute('href','/agent-conversations/rootless');
  await expect(sidebar.getByText('其他 Agent 会话',{exact:true})).toHaveCount(0);
  await filterButton(page).click();await sidebar.getByRole('combobox',{name:'会话分组方式'}).selectOption('flat');await page.keyboard.press('Escape');
  await expect(sidebar.locator('.recent-row a').first()).toHaveAttribute('href','/agent-conversations/shared');
  const link=sidebar.locator('a[href="/sessions/shared"]'),custom=sidebar.locator('a[href="/agent-conversations/custom"]');
  for(const width of [1440,390]){
    await page.setViewportSize({width,height:860});
    if(width===390){
      const shell=page.locator('.shell');
      await expect(shell).toHaveAttribute('data-left-open','false');
      await page.locator('button[data-panel-toggle="left"]').first().press('Enter');
      await expect(shell).toHaveAttribute('data-drawer','left');
    }
    for(const lang of ['zh-CN','en']){
      await page.evaluate(value=>{localStorage.setItem('codex-web:locale:v1',value);window.dispatchEvent(new Event('locale-changed'));},lang);
      const prefix=lang==='en'?'Last agent used: ':'最近使用的 Agent：';
      await expect(link).toHaveAccessibleName('Codex 问候');
      await expect(link).toHaveAccessibleDescription(prefix+'Codex');
      const icon=link.getByRole('img',{name:prefix+'Codex',exact:true});
      await expect(icon).toHaveAttribute('title',prefix+'Codex');
      const blossom=icon.locator('img');
      await expect(blossom).toHaveAttribute('src',/\/codex-blossom[.-]/);
      await expect(blossom).toHaveJSProperty('naturalWidth',24);
      const customIcon=custom.getByRole('img',{name:prefix+'Atlas',exact:true});
      await expect(customIcon).toHaveText('A');
      expect((await customIcon.boundingBox())!.x).toBeCloseTo((await icon.boundingBox())!.x,0);
      const geometry=await custom.evaluate(el=>{
        const title=el.querySelector('.session-link-title')!,icon=el.querySelector('[role=img]')!;
        const a=title.getBoundingClientRect(),b=icon.getBoundingClientRect();
        return {gap:b.left-a.right,center:Math.abs(a.top+a.height/2-b.top-b.height/2),height:el.getBoundingClientRect().height,
          clipped:title.scrollWidth>title.clientWidth};
      });
      expect(geometry.gap).toBeGreaterThanOrEqual(6);expect(geometry.center).toBeLessThan(1);
      expect(geometry.height).toBeLessThanOrEqual(45);expect(geometry.clipped).toBe(true);
      await link.focus();await page.keyboard.press('Tab');
      await expect(link.locator('..').locator('.session-menu>button')).toBeFocused();
      await page.keyboard.press('Shift+Tab');await expect(link).toBeFocused();
      await sidebar.screenshot({path:info.outputPath('agent-icons-'+lang+'-'+width+'.png')});
    }
  }
  expect(standaloneReads).toEqual([]);
});

function activeSessionStreams(page:Page){
  return page.evaluate(()=>((window as any).__sources as {url:string;closed:boolean}[]).flatMap((source,index)=>
    !source.closed&&new URL(source.url,location.origin).pathname==='/api/sessions/one/events'?[index]:[]));
}

async function currentSessionStream(page:Page){
  await expect.poll(()=>activeSessionStreams(page)).toHaveLength(1);
  return (await activeSessionStreams(page))[0];
}

for(const width of [390,1440])test(`sidebar navigation links preserve browser actions and keyboard routing at ${width}px`,async({page,context})=>{
  const state=await setup(page);await page.setViewportSize({width,height:900});await page.goto('/?fixture=links');await openSidebar(page);
  const sidebar=page.locator('.sidebar'),newTask=sidebar.getByRole('link',{name:'＋ 新任务',exact:true}),settings=sidebar.getByRole('link',{name:/设置$/});
  if(width<=1280)await expect(newTask).toBeFocused();
  await sidebar.getByRole('button',{name:'设置菜单'}).click();
  await expect(newTask).toHaveAttribute('href','/new');await expect(settings).toHaveAttribute('href','/settings');
  await expect(sidebar.getByRole('button',{name:/退出$/})).toBeVisible();
  for(const modifier of ['ctrlKey','metaKey','shiftKey','altKey']){
    const prevented=await settings.evaluate((element,modifier)=>{
      let prevented=false;window.addEventListener('click',event=>{prevented=event.defaultPrevented;event.preventDefault();},{once:true});
      element.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,[modifier]:true}));return prevented;
    },modifier);
    expect(prevented).toBe(false);await expect(page).toHaveURL(/\?fixture=links$/);
  }
  const popupPromise=context.waitForEvent('page');await settings.click({button:'middle'});const popup=await popupPromise;
  await popup.waitForURL('**/settings');await popup.close();await expect(page).toHaveURL(/\?fixture=links$/);
  await settings.focus();await page.keyboard.press('Enter');await expect(page).toHaveURL(/\/settings$/);
  if(width<=1280){await expect(page.locator('.shell')).toHaveAttribute('data-drawer','');await openSidebar(page);await expect(newTask).toBeFocused();}
  await newTask.focus();await page.keyboard.press('Enter');await expect(page).toHaveURL(/\/new$/);
  await expect(page.getByRole('heading',{name:'新任务',exact:true})).toBeVisible();
  if(width<=1280)await expect(page.locator('.shell')).toHaveAttribute('data-drawer','');
  expect(state.errors).toEqual([]);
});

for(const [width,locale] of [[2048,'zh-CN'],[1440,'en'],[390,'zh-CN'],[320,'en']] as const)
test(`footer alignment and workspace navigation at ${width}px ${locale}`,async({page},info)=>{
  const state=await setup(page),drawer=width<=1280;
  await page.addInitScript(({locale,width})=>{
    localStorage.setItem('codex-web:locale:v1',locale);
    if(width===2048)localStorage.setItem('codex-web:layout:v1',JSON.stringify({version:1,left:.2,center:.6,right:.2}));
  },{locale,width});
  await page.route('**/api/conversation-attention*',route=>route.fulfill({json:{
    coverage:{native:'observed',editor:'observed',canonical:'observed'},items:[],
  }}));
  await page.setViewportSize({width,height:width===320?376:844});
  await page.goto('/');
  const footer=page.locator('.side-footer'),settings=footer.locator('.sidebar-settings-button');
  const task=footer.locator('.new-task'),link=footer.locator('.harness-sidebar-link');
  const shot=async(name:string)=>footer.screenshot({path:info.outputPath(name+'.png'),animations:'disabled'});
  const measure=()=>footer.locator(':scope > a, :scope > button').evaluateAll(elements=>elements.map(el=>{
    const {top,left,right,width,height}=el.getBoundingClientRect();
    return {top,left,right,width,height,overflow:el.scrollWidth>el.clientWidth};
  }));
  await openSidebar(page);await expect(link).toHaveAttribute('href','/workbench');
  await settings.hover();await shot('settings-hover');
  const before=await measure();
  await task.focus();await page.keyboard.press('Tab');await expect(link).toBeFocused();
  await shot('workbench-focus');
  await page.keyboard.press('Enter');await expect(page).toHaveURL(/\/workbench$/);
  await openSidebar(page);await expect(link).toHaveAttribute('aria-current','page');
  await page.mouse.move(width-2,1);await shot('workbench-active');
  expect(await measure()).toEqual(before);
  await settings.press('Enter');await expect(footer.locator('.sidebar-settings a')).toBeFocused();
  await page.keyboard.press('Escape');await expect(settings).toBeFocused();
  const [a,b,c]=before;
  expect(a.width).toBeCloseTo(b.width,0);
  expect(c.width).toBe(44);
  expect(before.every(rect=>rect.top===a.top&&rect.height===44&&!rect.overflow)).toBe(true);
  expect(b.left-a.right).toBe(drawer?6:8);
  expect(c.left-b.right).toBe(drawer?6:8);
  if(width===1440){
    const divider=page.locator('.pane-separator.pane-left');
    for(let i=0;i<7;i++)await divider.press('ArrowLeft');
    await expect(footer).toHaveCSS('width','178px');
    await expect(task).toHaveAccessibleName('＋ New task');
    await expect(link).toHaveAccessibleName('Workbench');
    for(const item of [task,link,settings])await expect(item.locator('svg')).toBeVisible();
    expect((await measure()).every(rect=>rect.width>=44&&rect.height===44&&!rect.overflow)).toBe(true);
    await shot('minimum');
  }
  await task.click();
  await expect(page.getByRole('dialog',{name:locale==='en'?'New task':'新任务',exact:true})).toBeVisible();
  await expect(page).toHaveURL(/\/workbench$/);
  expect(state.errors).toEqual([]);
});

for(const width of [1280,390])test(`sidebar search, grouping, pagination and project picker at ${width}px`,async({page},info)=>{
  const state=await setup(page);await page.setViewportSize({width,height:900});await page.goto('/');await openSidebar(page);
  const sidebar=page.getByRole('complementary',{name:'左侧栏'}),search=sidebar.getByRole('searchbox',{name:'搜索会话标题'}),names=()=>sidebar.locator('.session-link').allTextContents();
  await expect(sidebar.getByRole('combobox',{name:'打开项目新任务'})).toHaveCount(0);
  const grouping=sidebar.getByRole('combobox',{name:'会话分组方式'});
  await filterButton(page).click();
  await expect(grouping).toHaveValue('project');await grouping.selectOption('flat');
  await expect.poll(names).toEqual(['★ 收藏会话','根目录任务','外部任务','同名外部目录','普通会话','缺少目录','POSIX 根目录','旧元数据目录']);
  await grouping.selectOption('project');
  await page.keyboard.press('Escape');
  await expect(sidebar.locator('.session-group h3')).toHaveText(['项目一','无项目','One','One','/','项目二']);
  await expect(sidebar.locator('.session-group').filter({has:page.getByRole('heading',{name:'/',exact:true})}).locator('.session-link')).toHaveText(['POSIX 根目录']);
  await expect(sidebar.locator('.session-group h3').nth(2)).toHaveAttribute('title','C:/external/One');await expect(sidebar.locator('.session-group h3').nth(3)).toHaveAttribute('title','C:/another/One');
  await sidebar.getByRole('button',{name:'加载更多'}).click();await expect(sidebar).toContainText('下一页');
  await searchButton(page).click();
  await search.fill('索引');await expect.poll(()=>state.queries.at(-1)?.get('searchTerm')).toBe('索引');await expect.poll(names).toEqual(['索引 索引标题']);
  expect(state.queries.at(-1)?.has('cursor')).toBe(false);
  await page.screenshot({path:info.outputPath('sidebar-search.png')});
  await sidebar.getByRole('button',{name:'清空会话搜索'}).click();await expect.poll(names).toContain('普通会话');
  await filterButton(page).click();await sidebar.getByLabel('显示已隐藏会话').check();await expect(sidebar).toContainText('隐藏任务（已隐藏）');await page.keyboard.press('Escape');
  await sidebar.getByRole('combobox',{name:'会话列表范围'}).selectOption('archived');await expect(sidebar.locator('.session-link')).toHaveText(['归档任务']);
  await sidebar.getByLabel('会话菜单 归档任务').click();await expect(sidebar.getByRole('button',{name:'恢复归档'})).toBeVisible();
  await sidebar.getByRole('combobox',{name:'会话列表范围'}).selectOption('recent');await expect(sidebar).toContainText('普通会话');
  await page.screenshot({path:info.outputPath('sidebar-groups.png')});
  expect(await sidebar.evaluate(element=>element.scrollWidth<=element.clientWidth)).toBe(true);expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await page.reload();await openSidebar(page);await filterButton(page).click();await expect(grouping).toHaveValue('project');
  await page.evaluate(()=>{localStorage.setItem('codex-web:session-grouping:v2','flat');window.dispatchEvent(new StorageEvent('storage',{key:'codex-web:session-grouping:v2',newValue:'flat'}));});await expect(grouping).toHaveValue('flat');
  await page.keyboard.press('Escape');await sidebar.getByRole('link',{name:'＋ 新任务'}).click();
  const picker=page.getByRole('combobox',{name:'项目',exact:true}),refresh=page.getByRole('button',{name:'刷新项目',exact:true}),reread=page.getByRole('button',{name:'重新读取目录',exact:true});
  await picker.selectOption('workspace:two');await expect(picker.locator('option:checked')).toHaveText('项目二 · 添加失败');
  const scanReads=state.catalogReads.length;
  await refresh.click();await expect(picker.locator('option:checked')).toHaveText('项目二（已刷新） · 添加失败');await expect(picker).toHaveValue('workspace:two');
  expect(state.catalogReads.slice(scanReads).sort()).toEqual(['/api/project-catalog','/api/projects']);
  expect(state.posts.filter(path=>path!=='/api/auth/renew')).toEqual(['/api/projects/refresh']);expect(state.errors).toEqual([]);
  await page.screenshot({path:info.outputPath('project-catalog-ready.png')});

  state.catalogUnavailable=true;
  await page.evaluate(()=>{const shared=(window as any).__sources.find((source:any)=>!source.closed&&new URL(source.url,location.origin).pathname==='/api/state/events');shared.dispatchEvent(new MessageEvent('project-catalog-invalidated',{data:'{}'}));});
  await expect(reread).toBeEnabled();await expect(refresh).toHaveCount(0);await expect(picker).toHaveValue('workspace:two');
  await expect(page.getByText('目录尚未完整核实，请重新读取目录。',{exact:true})).toBeVisible();
  await page.screenshot({path:info.outputPath('project-catalog-read-only.png')});
  state.catalogUnavailable=false;
  const catalogReads=state.catalogReads.length;
  await reread.click();await expect(refresh).toBeEnabled();await expect(picker).toHaveValue('workspace:two');
  expect(state.catalogReads.slice(catalogReads).sort()).toEqual(['/api/project-catalog','/api/projects']);
  expect(state.posts.filter(path=>path!=='/api/auth/renew')).toEqual(['/api/projects/refresh']);

  await page.goto('/sessions/one');await openSidebar(page);const stream=await currentSessionStream(page);await searchButton(page).click();
  await search.fill('连接稳定');await expect.poll(()=>state.queries.at(-1)?.get('searchTerm')).toBe('连接稳定');await expect(sidebar.locator('.session-link')).toHaveText(['连接稳定 索引标题']);
  expect(await activeSessionStreams(page)).toEqual([stream]);
  const quietReads=state.queries.length,quietFailed=state.failed.length;
  await page.evaluate(index=>{const source=(window as any).__sources[index];for(let revision=1;revision<=20;revision++){source.dispatchEvent(new Event('ping'));source.dispatchEvent(new MessageEvent('change',{data:JSON.stringify({threadId:'one',id:'test:'+revision,revision,patch:{state:{phase:'IDLE'}}})}));}},stream);
  await expect(page.locator('.connection')).toHaveClass('connection online');await page.waitForTimeout(350);
  await expect(sidebar.locator('.session-link')).toHaveText(['连接稳定 索引标题']);
  expect(state.queries.length).toBe(quietReads);expect(state.failed.length).toBe(quietFailed);
  expect(await activeSessionStreams(page)).toEqual([stream]);expect(state.consoleErrors).toEqual([]);expect(state.errors).toEqual([]);
});

test('whitespace-only search edits retain loaded pages, cursor and the session connection',async({page})=>{
  const state=await setup(page);await page.goto('/sessions/one');
  const sidebar=page.locator('.sidebar'),search=sidebar.getByRole('searchbox',{name:'搜索会话标题'}),more=sidebar.getByRole('button',{name:'加载更多'});
  const stream=await currentSessionStream(page);
  await searchButton(page).click();
  await search.fill('分页搜索');await expect(sidebar.locator('.session-link')).toHaveText(['分页搜索 索引标题']);
  await more.click();await expect(sidebar).toContainText('分页搜索 search-next');
  const reads=state.queries.length;
  for(const value of ['分页搜索 ',' 分页搜索 ']){
    await search.fill(value);await page.waitForTimeout(350);
    expect(state.queries.length).toBe(reads);await expect(sidebar).toContainText('分页搜索 search-next');await expect(more).toBeEnabled();
    expect(await activeSessionStreams(page)).toEqual([stream]);
  }
  await more.click();await expect(sidebar).toContainText('分页搜索 search-last');expect(state.queries.at(-1)?.get('cursor')).toBe('search-last');
  await sidebar.getByRole('button',{name:'清空会话搜索'}).click();await expect(sidebar).toContainText('普通会话');
  const emptyReads=state.queries.length;await search.fill(' ');await page.waitForTimeout(350);expect(state.queries.length).toBe(emptyReads);
  await sidebar.getByRole('button',{name:'清空会话搜索'}).click();await expect(sidebar).toContainText('普通会话');expect(state.queries.length).toBe(emptyReads);
  await more.click();await expect(sidebar).toContainText('下一页');expect(state.queries.at(-1)?.get('cursor')).toBe('next');
  expect(await activeSessionStreams(page)).toEqual([stream]);expect(state.errors).toEqual([]);expect(state.consoleErrors).toEqual([]);
});

test('search cancellation, failed refresh and storage failure preserve the correct displayed query',async({page})=>{
  const state=await setup(page);await page.goto('/');await openSidebar(page);const sidebar=page.locator('.sidebar'),search=sidebar.getByRole('searchbox',{name:'搜索会话标题'});
  await searchButton(page).click();
  state.hold=true;await search.fill('旧搜索');await expect.poll(()=>state.queries.at(-1)?.get('searchTerm')).toBe('旧搜索');
  await search.fill('新搜索');await expect(sidebar.locator('.session-link')).toHaveCount(0);await expect(sidebar).toContainText('搜索会话…');
  await expect(sidebar.locator('.session-link')).toHaveText(['新搜索 索引标题']);state.finish();await expect(sidebar).not.toContainText('旧搜索 索引标题');
  state.fail=true;await sidebar.getByRole('button',{name:'刷新最近会话'}).click();await expect(page.getByRole('alert')).toContainText('列表不可用');await expect(sidebar.locator('.session-link')).toHaveText(['新搜索 索引标题']);
  await search.fill('没有结果');await expect(sidebar.locator('.session-link')).toHaveCount(0);state.fail=false;await sidebar.getByRole('button',{name:'刷新最近会话'}).click();await expect(sidebar).toContainText('未找到匹配标题的会话');
  await filterButton(page).click();await sidebar.getByRole('combobox',{name:'会话分组方式'}).selectOption('flat');
  await page.evaluate(()=>{Storage.prototype.setItem=()=>{throw Error('blocked');};});await sidebar.getByRole('combobox',{name:'会话分组方式'}).selectOption('project');await expect(sidebar.getByRole('combobox',{name:'会话分组方式'})).toHaveValue('project');await expect(page.getByRole('alert')).toContainText('分组偏好未能保存');
  expect(state.errors).toEqual([]);
});

for(const {width,height,locale} of [
  {width:1440,height:900,locale:'zh-CN'},
  {width:1440,height:376,locale:'en'},
  {width:390,height:844,locale:'zh-CN'},
  {width:320,height:352,locale:'en'},
])test(`compact sidebar at ${width}×${height} ${locale}`,async({page:target},info)=>{
  const zh=locale==='zh-CN',touch=width<=390;
  const state=await setup(target);
  const controls=zh?{
    drawer:'展开左侧栏',search:'搜索会话标题',filters:'筛选会话',settings:'设置菜单',grouping:'会话分组方式',refresh:'刷新最近会话',
    more:'更多',collapse:'收起',recent:'最近会话',archived:'已归档',scope:'会话列表范围',showHidden:'显示已隐藏会话',logout:'退出',
    attention:'工作台',settingsPage:'设置',query:'新搜索',
  }:{
    drawer:'Expand left sidebar',search:'Search conversation titles',filters:'Filter conversations',settings:'Settings menu',grouping:'Conversation grouping',refresh:'Refresh recent conversations',
    more:'More',collapse:'Collapse',recent:'Recent conversations',archived:'Archived',scope:'Conversation list scope',showHidden:'Show hidden conversations',logout:'Sign out',
    attention:'Workbench',settingsPage:'Settings',query:'example search',
  };
  const extra=Array.from({length:10},(_,index)=>({id:'extra-'+index,name:'Codex · '+index,cwd:'C:/work/One',recencyAt:100-index}));
  let directoryReads=0;
  await target.route('**/api/sessions?**',async route=>{
    const query=new URL(route.request().url()).searchParams;
    if(query.get('searchTerm')||query.has('archived')||query.has('includeHidden'))return route.fallback();
    directoryReads++;
    await route.fulfill({json:{data:[...extra,{id:'two',name:'第二个项目',cwd:'C:/work/Two',recencyAt:10}],nextCursor:null,sources:{native:'ready',editor:'ready'}}});
  });
  await target.route('**/api/conversation-attention?*',route=>route.fulfill({json:{coverage:{native:'observed',editor:'limited',canonical:'observed'},items:[{
    projectId:'one',conversationId:'9b157ca5-4d55-4a3f-b57b-b97ab52962af',roundId:'round-1',requestId:'request-1',kind:'input',agentId:'codex',
  }]}}));
  await target.addInitScript(value=>localStorage.setItem('codex-web:locale:v1',value),locale);
  await target.setViewportSize({width,height});await target.goto('/new');
  const sidebar=target.locator('.sidebar'),drawer=target.getByRole('button',{name:controls.drawer,exact:true});
  if(touch)await drawer.press('Enter');
  const searchToggle=sidebar.getByRole('button',{name:controls.search,exact:true}),filter=sidebar.getByRole('button',{name:controls.filters,exact:true});
  const search=sidebar.getByRole('searchbox',{name:controls.search,exact:true}),settings=sidebar.getByRole('button',{name:controls.settings,exact:true});
  const scope=sidebar.getByRole('combobox',{name:controls.scope,exact:true});
  const nav=sidebar.getByRole('navigation',{name:controls.recent,exact:true});
  const group=nav.locator('.project-session-group').filter({has:target.getByRole('heading',{name:'项目一',exact:true})});
  const initialRows=group.locator('.recent-row:visible'),toggle=group.getByRole('button',{name:'项目一',exact:true});
  await expect(initialRows).toHaveCount(3);await expect(search).toBeHidden();
  await expect(sidebar.locator('.harness-sidebar-count')).toHaveText(/^1\s/);
  await expect(sidebar.locator('.harness-sidebar-count')).toHaveClass(/unavailable/);
  await sidebar.locator('.side-footer').screenshot({path:info.outputPath('footer-badge.png'),animations:'disabled'});
  const normal=await sidebar.evaluate(element=>{
    const box=(selector:string)=>element.querySelector(selector)!.getBoundingClientRect();
    const header=box('.sidebar-header'),nav=box('.recent'),footer=box('.side-footer'),body=element.getBoundingClientRect();
    const headerButtons=Array.from(element.querySelectorAll('.sidebar-header>.sidebar-icon-button'),button=>button.getBoundingClientRect());
    return {header:header.height,list:nav.height,footer:footer.height,body:body.height,gaps:headerButtons.slice(1).map((rect,index)=>rect.left-headerButtons[index].right),
      targets:[...headerButtons,box('.sidebar-settings-button')].map(rect=>[rect.width,rect.height]),
      footerControls:Array.from(element.querySelectorAll('.side-footer>a,.side-footer>button'),entry=>{
        const {left,right,top}=entry.getBoundingClientRect();return {left,right,top};
      }),
      clipped:element.scrollWidth>element.clientWidth||document.documentElement.scrollWidth>innerWidth};
  });
  expect(normal.clipped).toBe(false);
  expect(normal.list).toBeCloseTo(normal.body-normal.header-normal.footer-2,0);
  expect(normal.list).toBeGreaterThan(height-175);
  expect(normal.gaps.every(gap=>gap>=(touch?6:8))).toBe(true);
  if(touch)expect(normal.targets.every(([w,h])=>w>=44&&h>=44)).toBe(true);
  expect(normal.footerControls.every((box,index,all)=>index===0||box.left>=all[index-1].right&&box.top===all[0].top)).toBe(true);
  await info.attach('geometry',{body:JSON.stringify(normal,null,2),contentType:'application/json'});
  const refresh=sidebar.getByRole('button',{name:controls.refresh,exact:true});
  const reads=directoryReads;await refresh.press('Enter');
  await expect.poll(()=>directoryReads).toBeGreaterThan(reads);
  await expect(initialRows).toHaveCount(3);
  const more=group.getByRole('button',{name:controls.more,exact:true}),less=group.getByRole('button',{name:controls.collapse,exact:true});
  await expect(more).toBeEnabled();
  for(const count of [6,9,10]){
    await more.press('Enter');await expect(initialRows).toHaveCount(count);await expect(toggle).toHaveAttribute('aria-expanded','true');
  }
  await expect(less).toBeFocused();
  if(height<400){
    const moved=await nav.evaluate(element=>{element.scrollTop=56;const moved=element.scrollTop;element.scrollTop=0;return moved;});
    expect(moved).toBeGreaterThan(0);
  }
  await less.press('Enter');await expect(initialRows).toHaveCount(3);await expect(toggle).toBeFocused();
  await toggle.press('Space');await expect(initialRows).toHaveCount(0);await expect(toggle).toHaveAttribute('aria-expanded','false');
  await toggle.press('Space');await expect(initialRows).toHaveCount(3);
  await target.screenshot({path:info.outputPath('sidebar.png')});

  await searchToggle.press('Enter');await expect(search).toBeFocused();
  await expect(search).toHaveCSS('outline-color','rgb(130, 217, 180)');
  await search.fill(controls.query);await expect.poll(()=>state.queries.at(-1)?.get('searchTerm')).toBe(controls.query);
  await expect(nav.locator('.session-link')).toHaveText([controls.query+' 索引标题']);
  await target.screenshot({path:info.outputPath('search-focus.png')});
  await search.press('Escape');await expect(search).toBeHidden();await expect(searchToggle).toBeFocused();
  await expect(searchToggle).toHaveAttribute('data-active','true');
  await searchToggle.press('Enter');await expect(search).toHaveValue(controls.query);await search.fill('');await search.press('Escape');

  await filter.press('Enter');
  const grouping=sidebar.getByRole('combobox',{name:controls.grouping,exact:true});
  const hidden=sidebar.getByRole('checkbox',{name:controls.showHidden,exact:true});
  await expect(grouping).toBeFocused();await expect(hidden).toBeVisible();
  await target.screenshot({path:info.outputPath('filters.png')});
  await grouping.selectOption('flat');await expect(filter).toHaveAttribute('data-active','true');
  await grouping.selectOption('project');await target.keyboard.press('Tab');await expect(hidden).toBeFocused();
  await hidden.press('Escape');await expect(filter).toBeFocused();await expect(grouping).toBeHidden();
  await scope.selectOption('archived');await expect(sidebar.getByRole('navigation',{name:controls.archived,exact:true}).locator('.session-link')).toHaveText(['归档任务']);
  await filter.press('Enter');await expect(hidden).toHaveCount(0);await grouping.press('Escape');await scope.selectOption('recent');

  await settings.press('Enter');
  const settingsPage=sidebar.getByRole('link',{name:controls.settingsPage,exact:true}),logout=sidebar.getByRole('button',{name:controls.logout,exact:true});
  await expect(settingsPage).toBeFocused();await target.keyboard.press('Tab');await expect(logout).toBeFocused();
  await target.screenshot({path:info.outputPath('settings-focus.png')});
  await logout.press('Escape');await expect(settings).toBeFocused();
  if(touch){await expect(target.locator('.shell')).toHaveAttribute('data-drawer','left');await target.keyboard.press('Escape');await expect(drawer).toBeFocused();await drawer.press('Enter');}
  const attention=sidebar.getByRole('link',{name:new RegExp('^'+controls.attention)});
  await attention.press('Enter');await expect(target).toHaveURL(/\/workbench/);
  expect(state.errors).toEqual([]);
});
