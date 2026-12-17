import {expect,test,type Page} from '@playwright/test';

const project={id:'6'.repeat(24),name:'Fixture workspace',path:'C:/isolated/fixture'};
const thirdParty={id:'fixture-acp',label:'Fixture ACP',available:true,view:'standard',conversation:true,
  operations:{models:{state:'unsupported'},attachments:{state:'supported',types:['image']},usage:{state:'unsupported'}}};
const replacement={...thirdParty,id:'other-acp',label:'Other ACP',operations:{...thirdParty.operations,attachments:{state:'unsupported'}}};

async function mockWorkspace(page:Page,agents:object[],locale='en'){
  const requests:string[]=[],sent:unknown[]=[],created:unknown[]=[],errors:string[]=[],projects=[project];
  page.on('pageerror',error=>errors.push(error.message));
  await page.addInitScript(value=>{
    localStorage.setItem('codex-web:locale:v1',value);
    window.EventSource=class extends EventTarget{close(){}} as unknown as typeof EventSource;
  },locale);
  await page.route('**/api/**',async route=>{
    const path=new URL(route.request().url()).pathname,method=route.request().method();
    requests.push(path);
    switch(path){
      case '/api/auth/session':return route.fulfill({json:{authenticated:true,csrfToken:'test',roundDraftScope:'a'.repeat(64)}});
      case '/api/agents':return route.fulfill({json:{agents}});
      case '/api/projects':
      case '/api/projects/clone':{
        if(method==='GET')return route.fulfill({json:{projects,workRoot:'C:/isolated'}});
        const body=route.request().postDataJSON();created.push(body);
        const added={id:String(created.length).padStart(24,'0'),name:body.name,path:'C:/isolated/'+body.folderName};
        projects.push(added);
        return route.fulfill({json:{project:added,nativeProjectId:null,native:{state:'unavailable'}}});
      }
      case '/api/project-catalog':return route.fulfill({json:{state:'unavailable',projects:[],workspaces:[],localProjects:[project]}});
      case '/api/settings':return route.fulfill({json:{nativeAvailable:false,nativeUnavailableReason:'Fixture Codex unavailable',webRestart:{available:true,status:'idle'}}});
      case '/api/server/restart':return route.fulfill({json:{available:true,status:'idle'}});
      case '/api/runtime/restart-check':return route.fulfill({json:{checkedAt:'2026-12-10T00:00:00Z',version:'e'.repeat(64),complete:true,
        sessions:[{threadId:'fixture-work'}],activities:[{source:'fixture-acp',operationId:'fixture-work',kind:'queued',label:'Fixture queued task'}],
        blockers:['web-work'],issues:[],canRestart:false,canForce:false}});
      case '/api/sessions':if(method==='POST'){
        sent.push(route.request().postDataJSON());
        return route.fulfill({json:{threadId:'fixture-session',conversationUrl:'/agent-conversations/fixture-session',status:'completed'}});
      }break;
    }
    return route.fulfill({json:{data:[],files:[],nextCursor:null}});
  });
  return {requests,sent,created,errors};
}

test('the Web workspace and settings work with an empty agent registry',async({page},info)=>{
  const {requests,errors,sent,created}=await mockWorkspace(page,[]);
  await page.setViewportSize({width:390,height:844});
  await page.goto('/');
  await expect(page.getByRole('heading',{name:'New task',exact:true})).toBeVisible({timeout:15_000});
  await page.getByRole('combobox',{name:'Project',exact:true}).selectOption(project.id);
  await page.getByRole('textbox',{name:'Task',exact:true}).fill('Keep this locally');
  await expect(page.getByText('No Agent is available.')).toBeVisible();
  await expect(page.getByRole('button',{name:'Start task →'})).toBeDisabled();
  await page.getByRole('button',{name:'New project',exact:true}).click();
  await expect(page.getByRole('textbox',{name:'Task',exact:true})).toHaveCount(0);
  await page.getByRole('textbox',{name:'Display name'}).fill('Standalone workspace');
  await page.getByRole('textbox',{name:'Directory name'}).fill('standalone');
  await page.getByRole('button',{name:'Create project',exact:true}).click();
  await expect(page.getByRole('combobox',{name:'Project',exact:true})).toHaveValue('1'.padStart(24,'0'));
  const createdNotice=page.getByRole('status').filter({hasText:'Standalone workspace'});
  await expect(createdNotice).toBeVisible();
  await createdNotice.getByRole('button').click();
  await page.getByRole('button',{name:'Clone repository',exact:true}).click();
  await page.getByRole('textbox',{name:'Display name'}).fill('Cloned workspace');
  await page.getByRole('textbox',{name:'Directory name'}).fill('cloned');
  await page.getByRole('textbox',{name:'Repository URL'}).fill('https://example.invalid/fixture/repository.git');
  const clone=page.getByRole('button',{name:'Clone project',exact:true});
  await expect(clone).toBeEnabled();
  await expect(page.getByText('Create or clone a workspace to browse its files.',{exact:true})).toBeVisible();
  await page.screenshot({path:info.outputPath('no-agent-project-clone-en-390.png')});
  await clone.click();
  await expect(page.getByRole('combobox',{name:'Project',exact:true})).toHaveValue('2'.padStart(24,'0'));
  await expect(page.getByRole('textbox',{name:'Task',exact:true})).toHaveValue('Keep this locally');
  expect(created).toEqual([
    {projectOnly:true,name:'Standalone workspace',folderName:'standalone',clientRequestId:expect.any(String)},
    {projectOnly:true,name:'Cloned workspace',folderName:'cloned',repoUrl:'https://example.invalid/fixture/repository.git',clientRequestId:expect.any(String)},
  ]);
  expect(sent).toEqual([]);
  await page.goto('/settings?section=web');
  await expect(page.getByRole('heading',{name:'Codex Web',exact:true})).toBeVisible();
  await expect(page.getByText('Fixture Codex unavailable')).toBeVisible();
  await expect(page.getByRole('button',{name:'Restart Web service',exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:/restart codex/i})).toHaveCount(0);
  await expect(page.locator('vite-error-overlay')).toHaveCount(0);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  expect(requests.filter(path=>path==='/api/models'||path==='/api/account/usage'||path.startsWith('/api/codex/'))).toEqual([]);
  expect(errors).toEqual([]);
  await page.screenshot({path:info.outputPath('no-agent-settings-en-390.png')});
  const restart=page.getByRole('button',{name:'Restart Web service',exact:true});
  await restart.click();
  const dialog=page.getByRole('dialog',{name:'Restart Web service?'});
  await expect(dialog.getByText('Fixture queued task')).toBeVisible();
  await expect(dialog.getByText('Web has active tasks, queued operations, or pending requests.')).toBeVisible();
  await expect(dialog.getByRole('button',{name:/restart/i})).toBeDisabled();
  await expect(dialog.getByRole('button',{name:'Cancel',exact:true})).toBeFocused();
  await page.screenshot({path:info.outputPath('restart-web-blocked-en-390.png')});
  await page.keyboard.press('Escape');
  await expect(restart).toBeFocused();
});

test('a removed ACP preserves its draft and requires a new provider selection',async({page},info)=>{
  const registry:object[]=[thirdParty];
  const {requests,sent,errors}=await mockWorkspace(page,registry,'zh-CN');
  await page.goto('/');
  const prompt=page.getByRole('textbox',{name:'任务',exact:true});
  await expect(page.locator('.home input[type=file]')).toHaveAttribute('accept','.png,image/png,.jpg,.jpeg,image/jpeg,.webp,image/webp');
  await page.locator('.home input[type=file]').setInputFiles({name:'notes.txt',mimeType:'text/plain',buffer:Buffer.from('Wrong attachment type')});
  await expect(page.getByRole('alert').filter({hasText:'notes.txt'})).toBeVisible();
  expect(requests).not.toContain('/api/uploads');
  await page.getByRole('button',{name:/notes\.txt/}).last().click();
  await prompt.fill('Keep the original task draft');
  await page.getByRole('button',{name:'Clone 仓库',exact:true}).click();
  await page.getByRole('textbox',{name:'仓库地址'}).fill('https://fixture:fixture-secret@example.invalid/repository.git');
  await page.getByRole('button',{name:'已有项目 / 无项目',exact:true}).click();
  await page.getByRole('combobox',{name:'项目',exact:true}).selectOption(project.id);
  expect(await page.evaluate(()=>Object.values(sessionStorage).join(' '))).not.toContain('fixture-secret');
  registry.splice(0,1,replacement);
  await page.reload();
  await expect(prompt).toHaveValue('Keep the original task draft');
  const missing=page.getByText(/已选 Agent「fixture-acp」/);
  await expect(missing).toBeVisible();
  const start=page.getByRole('button',{name:'开始任务 →',exact:true}),agent=page.getByRole('combobox',{name:'Agent',exact:true});
  await expect(start).toBeDisabled();
  await prompt.focus();
  await page.keyboard.press('Tab');
  await expect(agent).toBeFocused();
  const [selectorBounds,warningBounds]=await Promise.all([agent.boundingBox(),missing.boundingBox()]);
  expect(warningBounds!.y-selectorBounds!.y-selectorBounds!.height).toBeGreaterThanOrEqual(12);
  await expect(page.getByRole('heading',{name:'新任务',exact:true})).toBeVisible();
  await page.evaluate(async()=>{await document.fonts.ready;});
  await page.screenshot({path:info.outputPath('removed-agent-zh-1440.png')});
  await agent.selectOption('other-acp');
  await expect(page.locator('.home input[type=file]')).toHaveCount(0);
  await expect(start).toBeEnabled();
  await start.click();
  await expect(page).toHaveURL(/agent-conversations\/fixture-session$/);
  expect(sent).toEqual([expect.objectContaining({agentId:'other-acp',prompt:'Keep the original task draft',projectId:project.id})]);
  expect(sent[0]).not.toHaveProperty('nativeProjectId');
  expect(requests.filter(path=>path.endsWith('/models')||path.endsWith('/usage'))).toEqual([]);
  expect(errors).toEqual([]);
});

test('a restricted canonical conversation shows verified history without approval controls',async({page},info)=>{
  await mockWorkspace(page,[thirdParty]);
  const id='00000000-0000-0000-0000-000000000011',url='/conversations/'+id,seen:string[]=[];
  await page.route('**/api/conversations/'+id+'**',async route=>{
    const {pathname,search}=new URL(route.request().url());
    seen.push(route.request().method()+' '+pathname+search);
    if(pathname.endsWith('/timeline'))return route.fulfill({json:{conversationId:id,version:1,managed:true,canSend:false,
      restrictedSources:['codex'],bindings:[],turns:[{id:'verified',bindingId:'adapter-binding',agentId:'fixture-acp',status:'completed',source:'web',
        text:'What was finished?',reply:'This response is verified.',requested:{},deliveryState:'received',
        permission:{id:'fixture-request',title:'Old approval',options:[{id:'allow',label:'Allow'}]}}]}});
    return route.fulfill({json:{conversationId:id,conversationUrl:url,managed:true,restrictedSources:['codex']}});
  });
  await page.goto(url+'?round=verified&request=fixture-request');
  await expect(page.getByRole('heading',{name:'Read-only conversation history'})).toBeVisible();
  await expect(page.getByText('This response is verified.')).toBeVisible();
  await expect(page.getByRole('button',{name:'Allow',exact:true})).toHaveCount(0);
  await expect(page.locator('textarea')).toHaveCount(0);
  expect(seen).toContain('GET /api'+url+'/timeline?window=latest');
  expect(seen.every(request=>request.startsWith('GET '))).toBe(true);
  await page.screenshot({path:info.outputPath('restricted-conversation-en-1440.png')});
});

test('a third-party queue keeps the active turn as its receiver',async({page},info)=>{
  const operations={...thirdParty.operations,queue:{state:'supported'},steer:{state:'unsupported'}};
  await mockWorkspace(page,[{...thirdParty,operations}]);
  const id='00000000-0000-0000-0000-000000000022',url='/conversations/'+id,sourceId='active-fixture',sent:unknown[]=[];
  const turn={id:'current-turn',bindingId:'active-binding',agentId:thirdParty.id,source:'web',status:'running',nativeSessionId:'original-session',
    text:'Current task',reply:'Working on it',requested:{},deliveryState:'received'};
  let queuedTurn:object|undefined;
  const timeline=()=>({conversationId:id,version:queuedTurn?2:1,managed:true,activeAgentId:thirdParty.id,activeBindingId:turn.bindingId,
    canSend:false,queueAvailable:true,bindings:[{id:turn.bindingId,agentId:thirdParty.id,identity:'verified'}],turns:[turn],queuedTurn});
  await page.route('**/api/conversations/'+id+'**',async route=>{
    const {pathname}=new URL(route.request().url());
    if(pathname.endsWith('/timeline'))return route.fulfill({json:timeline()});
    if(pathname.endsWith('/capabilities'))return route.fulfill({json:{models:[],permissions:[{id:'prompt',available:true}],operations}});
    if(pathname.endsWith('/queue')){
      const body=route.request().postDataJSON();sent.push(body);
      queuedTurn={...body,state:'queued'};
      return route.fulfill({json:timeline()});
    }
    return route.fulfill({json:{conversationId:id,conversationUrl:url,legacyUrl:'/agent-conversations/'+sourceId,managed:true,source:'editor',sourceId,agentId:thirdParty.id}});
  });
  await page.route('**/api/agent-conversations/'+sourceId+'**',async route=>route.fulfill({json:{id:sourceId,agentId:thirdParty.id,
    title:'Active Fixture ACP',version:1,turns:[turn]}}));
  await page.setViewportSize({width:390,height:844});
  await page.goto(url);
  await page.locator('.composer textarea').fill('Follow up on the original turn');
  const queue=page.getByRole('button',{name:'Queue',exact:true});
  await expect(queue).toBeEnabled();
  await queue.focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  await expect(queue).toBeFocused();
  await page.screenshot({path:info.outputPath('active-acp-queue-en-390.png')});
  await queue.press('Enter');
  await expect(page.getByText('Queued. Sends when the current turn completes successfully.')).toBeVisible();
  expect(sent).toEqual([expect.objectContaining({expectedTurnId:turn.id,text:'Follow up on the original turn'})]);
});

test('adapter usage displays the source and leaves an unknown quota blank',async({page},info)=>{
  const usage={state:'supported'};
  const {requests}=await mockWorkspace(page,[{...thirdParty,operations:{...thirdParty.operations,usage}}]);
  await page.route('**/api/agents/fixture-acp/usage*',route=>route.fulfill({json:{agentId:thirdParty.id,status:'ready',
    scope:'account',source:'adapter-native',accountKey:'fixture-account',readAt:Date.now(),group:{id:'period',label:'Fixture quota',windows:[{}]}}}));
  await page.goto('/settings?section=usage');
  const trigger=page.getByRole('button',{name:'Fixture ACP usage',exact:true});
  await trigger.click();
  const dialog=page.getByRole('dialog',{name:'Account usage',exact:true});
  await expect(dialog.getByText('Source: Native adapter',{exact:true})).toBeVisible();
  await expect(dialog.getByText('Unavailable',{exact:true})).toBeVisible();
  await expect(dialog.locator('progress')).toHaveCount(0);
  expect(await dialog.locator('.usage-content').evaluate(element=>getComputedStyle(element).paddingLeft)).toBe('24px');
  expect(requests).not.toContain('/api/account/usage');
  await page.screenshot({path:info.outputPath('adapter-quota-unknown-en-1440.png')});
});

for(const [width,locale] of [[1440,'en'],[390,'zh-CN']] as const)test(`a conversation with no quota support keeps its usage entry in ${locale} at ${width}px`,async({page},info)=>{
  const {requests,errors}=await mockWorkspace(page,[thirdParty],locale);
  const id='usage-unavailable',title='Fixture quota history';
  await page.route('**/api/agent-conversations/'+id+'**',route=>route.fulfill({json:{id,agentId:thirdParty.id,title,version:1,turns:[]}}));
  await page.setViewportSize({width,height:844});
  await page.goto('/agent-conversations/'+id);
  await expect(page.getByRole('heading',{name:title})).toBeVisible();
  const english=locale==='en',badge=page.getByRole('button',{name:english?'Fixture ACP usage':'Fixture ACP 用量',exact:true});
  await expect(badge).toHaveText(english?'Usage':'用量');
  await badge.focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  await expect(badge).toBeFocused();
  await page.keyboard.press('Enter');
  const dialog=page.getByRole('dialog',{name:english?'Account usage':'账户用量',exact:true});
  await expect(dialog).toContainText(english?'This connection does not expose plan quotas.':'当前连接未提供套餐额度。');
  await expect(dialog.getByRole('progressbar')).toHaveCount(0);
  await expect(dialog.getByRole('button',{name:english?'Refresh':'刷新',exact:true})).toHaveCount(0);
  await page.screenshot({path:info.outputPath('unavailable-usage-dialog.png')});
  await page.keyboard.press('Escape');
  await expect(badge).toBeFocused();
  await page.screenshot({path:info.outputPath('unavailable-usage-focus.png')});
  const bounds=await badge.evaluate(element=>{
    const toolbar=element.parentElement!,rect=element.getBoundingClientRect(),outline=getComputedStyle(element);
    const next=toolbar.querySelector('[data-panel-toggle="right"]')!.getBoundingClientRect();
    const actions=toolbar.querySelector('.session-actions-trigger')!.getBoundingClientRect();
    const focusEdge=parseFloat(outline.outlineWidth)+parseFloat(outline.outlineOffset);
    const outerEdge=Math.max(0,focusEdge);
    return {width:rect.width,height:rect.height,topGap:rect.top-focusEdge-toolbar.getBoundingClientRect().top,
      leftGap:rect.left-outerEdge-actions.right,rightGap:next.left-rect.right-outerEdge};
  });
  expect(Math.min(bounds.width,bounds.height)).toBeGreaterThanOrEqual(44);
  expect(Math.min(bounds.topGap,bounds.leftGap,bounds.rightGap)).toBeGreaterThanOrEqual(0);
  expect(requests.filter(path=>path.endsWith('/usage'))).toEqual([]);
  expect(errors).toEqual([]);
});

test('a standard adapter with the Codex ID reads its own quota',async({page})=>{
  const adapter={...thirdParty,id:'codex',operations:{...thirdParty.operations,usage:{state:'supported'}}};
  const {requests}=await mockWorkspace(page,[adapter]);
  await page.route('**/api/agent-conversations/custom-codex**',route=>route.fulfill({json:{id:'custom-codex',agentId:adapter.id,title:'Adapter history',version:1,turns:[]}}));
  await page.route('**/api/agents/codex/usage*',route=>route.fulfill({json:{agentId:adapter.id,status:'ready',
    source:'adapter-native',scope:'account',accountKey:'custom-account',readAt:Date.now(),group:{id:'custom',label:'Adapter quota',windows:[{remainingPercent:42}]}}}));
  await page.goto('/agent-conversations/custom-codex');
  await page.getByRole('button',{name:'Fixture ACP usage, 42% remaining',exact:true}).click();
  await expect(page.getByRole('dialog',{name:'Account usage'})).toContainText('Adapter quota');
  expect(requests).not.toContain('/api/account/usage');
});
