// npm run build followed by node tests/conversation-rounds.browser.mjs
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {mkdir,mkdtemp,readFile,realpath,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {Runtime} from '../src/codex/runtime.ts';
import {openAntigravityEditor} from '../src/adapters/antigravity/interactive.ts';
import {acpConversationDriver} from '../src/adapters/antigravity/conversation-driver.ts';
import {Projects} from '../src/projects.ts';
import {buildServer} from '../src/server/app.ts';
import {initializeAuth} from '../src/server/auth.ts';
import {browseWorkspaceModel,chooseWorkspaceEffort,chooseWorkspaceModel,openWorkspaceModels,pickerDialog,pickerTrigger} from './fixtures/workspace-picker.mjs';

const output=resolve('.local/qa-temp/conversation-rounds-browser');
await mkdir(output,{recursive:true});
const root=await realpath(await mkdtemp(join(output,'web-')));
const native=join(root,'native'),workRoot=join(root,'work'),work=join(workRoot,'project');
const journal=join(root,'wire.jsonl'),dataDir=join(root,'web');
await Promise.all([mkdir(native),mkdir(work,{recursive:true}),writeFile(journal,'')]);
execFileSync('git',['init','--quiet'],{cwd:work});
await writeFile(join(work,'synthetic-build.json'),JSON.stringify({version:'v0.29.7',checksum:'sha256:3f29'}));
const wire=async()=>(await readFile(journal,'utf8')).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));
const dispatches=async()=>(await wire()).filter(event=>event.method==='turn/start'||event.method==='session/prompt');
const peer=fileURLToPath(new URL('./fixtures/conversation-turn-peer.mjs',import.meta.url));
const runtime=new Runtime({executable:process.execPath,args:[peer,'codex',journal,'permission'],cwd:native,idleMs:60_000,
  writerLease:async(_home,id)=>({released:async()=>(await wire()).some(event=>event.method==='thread/unsubscribe'&&event.sessionId===id),close:async()=>{}}),
});
const fixture=(method,params)=>runtime.withConversationScope(undefined,async()=>{
  return (await runtime.getServer()).request('fixture/'+method,params);
});
let editorScenario='permission';
const open=(cwd,id,options)=>openAntigravityEditor(cwd,id,{...options,launch:()=>spawn(process.execPath,[peer,'antigravity',journal,editorScenario],{cwd,stdio:'pipe',windowsHide:true,detached:process.platform!=='win32'})});
const port=Number(process.env.ROUND_BROWSER_PORT??49577),origin='http://127.0.0.1:'+port;
const password='isolated-synthetic-conversation-password';
await initializeAuth(dataDir,password);
const projects=new Projects(workRoot);
const app=await buildServer({runtime,projects,dataDir,origin,distDir:resolve(process.env.ROUND_BROWSER_DIST??'dist'),editorAgents:[
  {id:'codex',label:'Codex',view:'native',available:async()=>true,models:async()=>({models:[]})},
  {id:'antigravity',label:'Antigravity',view:'standard',available:async()=>true,open,
    openOwned:(cwd,id,beforeBind)=>open(cwd,id,{beforeBind}),
    conversation:legacy=>acpConversationDriver({agentId:'antigravity',...legacy,open}),
    async models(cwd){const peer=await open(cwd);try{return peer.catalog;}finally{await peer.disconnect();}}},
]});
const first='Record CODE-79F2 and keep the independent branch.';
const second='Recall the original code, verify the artifact version, and checksum every later build.';
const third='What is the next step and where did that requirement come from?';
const button=(page,name)=>page.getByRole('button',{name,exact:true});
const composer=page=>page.getByRole('textbox',{name:'Continue this conversation',exact:true});
const headerStatus=page=>page.locator('.conversation-status-label');
const locale=(page,value)=>page.evaluate(lang=>{
  localStorage.setItem('codex-web:locale:v1',lang);window.dispatchEvent(new Event('locale-changed'));
},value);
async function noToolbarOverlap(page){
  const layout=await page.locator('.session-toolbar').evaluate(toolbar=>{
    const bounds=[...toolbar.children].filter(element=>element.getClientRects().length&&!element.classList.contains('sr-only'))
      .map(element=>({label:element.getAttribute('aria-label')??element.textContent,box:element.getBoundingClientRect().toJSON()}));
    const edge=toolbar.getBoundingClientRect();
    const clipped=bounds.filter(({box})=>box.left<edge.left||box.right>edge.right);
    const cramped=bounds.flatMap(({label,box},index)=>bounds.slice(index+1).filter(({box:other})=>
      Math.min(box.bottom,other.bottom)>Math.max(box.top,other.top)&&Math.max(box.left-other.right,other.left-box.right)<6)
      .map(({label:neighbor})=>[label,neighbor]));
    return {clipped,cramped};
  });
  assert.deepEqual(layout,{clipped:[],cramped:[]});
}
const errors=[],consoleErrors=[];
const pageErrors=page=>{
  page.on('pageerror',error=>errors.push(error.message));
  page.on('console',message=>{if(message.type()==='error')consoleErrors.push({text:message.text(),url:message.location().url});});
};
let browser,page,stage='login';

try{
  await app.listen({host:'127.0.0.1',port});
  await fixture('directory',{count:75,cwd:work});
  browser=await chromium.launch({channel:process.env.ROUND_BROWSER_CHANNEL??'msedge',headless:true});
  const context=await browser.newContext({locale:'en-US',viewport:{width:1440,height:960}});
  page=await context.newPage();page.setDefaultTimeout(15_000);pageErrors(page);
  await page.addInitScript(()=>localStorage.setItem('codex-web:locale:v1','en'));
  await page.goto(origin);
  await page.locator('input[type=password]').fill(password);
  await page.locator('main.login form button').click();
  const settings=pickerTrigger(page,'model');
  await settings.waitFor();
  const modelList=await openWorkspaceModels(page);
  assert.equal(await modelList.evaluate(element=>element.contains(document.activeElement)),true);
  assert.equal(await pickerDialog(page).locator('.next-turn-efforts').count(),0);
  await page.keyboard.press('Escape');
  await page.waitForFunction(()=>document.activeElement?.matches('[data-next-turn-trigger="model"]:focus-visible'));
  const start=page.getByRole('button',{name:/^Start task/});
  assert.equal(await page.locator('.home-turn-options').evaluate(element=>Math.round(element.nextElementSibling.getBoundingClientRect().top-element.getBoundingClientRect().bottom)),22);
  await page.getByLabel('Project',{exact:true}).selectOption({label:'project'});
  await page.getByLabel('Task',{exact:true}).fill(first);
  await start.click();
  await page.getByText('Independent branch committed. Build baseline is awaiting verification.',{exact:true}).waitFor();
  const path=new URL(page.url()).pathname;
  assert.match(path,/^\/conversations\/[a-f0-9-]{36}$/);
  const identity=await (await context.request.get(origin+'/api'+path)).json();
  const timeline=async()=>{const response=await context.request.get(origin+'/api'+path+'/timeline');assert.equal(response.status(),200,await response.text());return response.json();};

  stage='open the original Codex conversation from the third directory page';
  const recent=page.locator('.recent'),group=recent.locator('.project-session-group').filter({has:page.getByRole('heading',{name:'project',exact:true})});
  const entry=group.locator('a[href="'+path+'"]');
  const continuationPages=new Set();
  page.on('response',response=>{
    const url=new URL(response.url());
    if(url.pathname==='/api/sessions'&&url.searchParams.get('cursor')&&response.ok())continuationPages.add(url.searchParams.get('cursor'));
  });
  await page.getByRole('link',{name:/New task/}).first().click();
  await group.waitFor();
  assert.equal(await entry.count(),0);
  const revealEntry=async()=>{
    for(let step=0;step<28&&await entry.count()===0;step++)await group.getByRole('button',{name:'More',exact:true}).click();
    await entry.waitFor();
  };
  await revealEntry();
  assert.ok(continuationPages.size>=2);
  const lastAgent=(link,name)=>link.getByRole('img',{name:'Last agent used: '+name,exact:true});
  await lastAgent(entry,'Codex').waitFor();
  await entry.scrollIntoViewIfNeeded();
  await page.screenshot({path:join(output,'desktop-en-directory-before-activity.png')});
  await entry.click();
  await page.locator('.timeline').getByText(first,{exact:true}).waitFor();

  stage='select Antigravity';
  const resumesBefore=(await wire()).filter(event=>event.method==='thread/resume').length;
  const antigravityModel=await browseWorkspaceModel(page,'antigravity','synthetic-gemini');
  await antigravityModel.hover({position:{x:18,y:11}});
  await pickerDialog(page).locator('.next-turn-efforts').waitFor();
  await page.screenshot({path:join(output,'desktop-en-model-cascade.png')});
  await pickerDialog(page).locator('[data-effort="high"]').press('Enter');
  await chooseWorkspaceEffort(page,'low');
  await chooseWorkspaceEffort(page,'high');
  await revealEntry();
  await lastAgent(entry,'Codex').waitFor();
  await composer(page).fill(second);
  assert.equal((await dispatches()).length,1);
  assert.equal((await wire()).filter(event=>event.method==='thread/resume').length,resumesBefore);
  assert.equal(await button(page,'Send').isEnabled(),true);
  assert.equal(await page.locator('.handoff-scope').count(),0);
  assert.equal((await dispatches()).length,1);
  assert.match(await pickerTrigger(page,'permission').innerText(),/Auto/);
  await pickerTrigger(page,'permission').press('Enter');
  await pickerDialog(page).getByRole('menuitemradio').first().waitFor();
  await page.keyboard.press('Escape');
  await page.screenshot({path:join(output,'desktop-en-handoff.png')});

  stage='retain draft on version conflict and a lost response';
  const messages=origin+'/api'+path+'/messages';
  await page.route(messages,route=>{
    const body=route.request().postDataJSON();
    return route.continue({postData:{...body,expectedVersion:body.expectedVersion-1}});
  },{times:1});
  const [conflict]=await Promise.all([page.waitForResponse(response=>response.url()===messages),button(page,'Send').click()]);
  assert.equal(conflict.status(),409,await conflict.text());
  await page.getByRole('alert').filter({hasText:'Conversation changed.'}).waitFor();
  assert.equal(await composer(page).inputValue(),second);
  assert.equal((await dispatches()).length,1);
  assert.equal(await button(page,'Retry same turn').count(),0);
  stage='leave the draft intact when tab storage rejects the write';
  await page.evaluate(()=>{
    const native=Storage.prototype.setItem;
    Storage.prototype.setItem=function(key,value){
      if(key.startsWith('codex-web:round-draft:v1:'))throw new DOMException('Storage full','QuotaExceededError');
      native.call(this,key,value);
    };
    window.restoreQaStorage=()=>{Storage.prototype.setItem=native;};
  });
  await button(page,'Send').click();
  await page.getByRole('alert').filter({hasText:'This tab could not save the pending turn.'}).waitFor();
  assert.equal(await composer(page).inputValue(),second);
  assert.equal((await dispatches()).length,1);
  await page.evaluate(()=>window.restoreQaStorage());
  stage='restore a request that never reached Web and retry the unchanged command';
  let expectedCommand;
  await page.route(messages,async route=>{expectedCommand=route.request().postDataJSON();await route.abort();},{times:1});
  await button(page,'Send').click();
  const retry=button(page,'Retry same turn');
  await retry.waitFor();
  assert.ok(!(await timeline()).turns.some(turn=>turn.clientRequestId===expectedCommand.clientRequestId));
  assert.equal((await dispatches()).length,1);
  const independent=await context.newPage();
  try{
    await independent.goto(origin+path);
    await composer(independent).waitFor();
    assert.equal(await composer(independent).inputValue(),'');
    assert.equal(await button(independent,'Retry same turn').count(),0);
  }finally{await independent.close();}
  await page.getByRole('link',{name:/New task/}).first().click();
  await revealEntry();
  await entry.click();
  assert.equal(await composer(page).inputValue(),second);
  await page.setViewportSize({width:390,height:850});
  await page.evaluate(()=>{
    localStorage.setItem('codex-web:locale:v1','zh-CN');
    window.dispatchEvent(new Event('locale-changed'));
  });
  await button(page,'重试同一轮').waitFor();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await page.screenshot({path:join(output,'mobile-zh-retained-turn.png')});
  await page.setViewportSize({width:1440,height:960});
  await page.reload();
  await retry.waitFor();
  assert.equal(await composer(page).inputValue(),second);
  assert.equal(await composer(page).getAttribute('readonly'),'');
  assert.equal(await button(page,'Send').isDisabled(),true);
  assert.equal(await settings.isDisabled(),true);
  assert.match(await settings.innerText(),/gemini/i);
  assert.equal(await page.locator('.handoff-scope').count(),0);
  await page.screenshot({path:join(output,'desktop-en-retained-turn.png')});
  await page.route(messages,async route=>{
    assert.deepEqual(route.request().postDataJSON(),expectedCommand);
    const receipt=await route.fetch();assert.equal(receipt.status(),200);await route.abort();
  },{times:1});

  stage='send and approve Antigravity';
  await retry.click();
  await button(page,'Allow once').waitFor();
  await headerStatus(page).getByText('Antigravity · Awaiting approval',{exact:true}).waitFor();
  const pendingApproval=(await timeline()).turns.at(-1).permission;
  await page.getByRole('button',{name:/^Go to pending request/}).press('Enter');
  assert.equal(await page.evaluate(()=>document.activeElement?.getAttribute('data-request-id')),pendingApproval.id);
  assert.equal(await page.evaluate(()=>document.activeElement?.matches(':focus-visible')),true);
  assert.equal(await page.evaluate(()=>getComputedStyle(document.activeElement).outlineWidth),'2px');
  await noToolbarOverlap(page);
  await page.screenshot({path:join(output,'desktop-en-header-approval-focus.png')});
  const timelineUrl=origin+'/api'+path+'/timeline?window=latest',draftWhileWaiting='Keep this draft while approval is pending.';
  const passive=page.waitForResponse(response=>response.url()===timelineUrl&&response.request().headers()['x-codex-read-mode']==='passive');
  await composer(page).fill(draftWhileWaiting);await composer(page).focus();await passive;
  assert.equal(await composer(page).inputValue(),draftWhileWaiting);
  assert.equal(await composer(page).evaluate(element=>element===document.activeElement),true);

  const foreground=response=>response.url()===timelineUrl&&response.request().headers()['x-codex-read-mode']!=='passive';
  const simulateUnavailable=route=>route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:'Synthetic timeline unavailable'})});
  await page.route(timelineUrl,simulateUnavailable);
  const failedRefresh=page.waitForResponse(foreground);
  await button(page,'Actions').press('Enter');await button(page,'Refresh conversation').press('Enter');
  assert.equal((await failedRefresh).status(),503);
  await headerStatus(page).getByText('Current turn unconfirmed',{exact:true}).waitFor();
  assert.equal(await page.locator('.composer-bottom').getByText('Task in progress',{exact:true}).count(),0);
  assert.equal(await composer(page).inputValue(),draftWhileWaiting);
  assert.equal(await button(page,'Actions').evaluate(element=>element===document.activeElement),true);
  await page.screenshot({path:join(output,'desktop-en-header-unavailable.png')});
  await page.unroute(timelineUrl,simulateUnavailable);
  const refreshed=page.waitForResponse(foreground);
  await button(page,'Actions').press('Enter');await button(page,'Refresh conversation').press('Enter');
  assert.equal((await refreshed).status(),200);
  await headerStatus(page).getByText('Antigravity · Awaiting approval',{exact:true}).waitFor();
  await page.setViewportSize({width:390,height:850});
  await noToolbarOverlap(page);
  await page.getByRole('button',{name:/^Go to pending request/}).press('Enter');
  assert.equal(await page.evaluate(()=>getComputedStyle(document.activeElement).outlineWidth),'2px');
  await page.screenshot({path:join(output,'mobile-en-header-approval.png')});
  await locale(page,'zh-CN');
  await headerStatus(page).getByText('Antigravity · 等待审批',{exact:true}).waitFor();
  await noToolbarOverlap(page);
  await page.screenshot({path:join(output,'mobile-zh-header-approval.png')});
  await page.setViewportSize({width:1440,height:960});await locale(page,'en');
  await composer(page).fill('');
  await page.locator('[data-next-turn-trigger="model"]:enabled').waitFor();
  // The model catalog is loaded on demand after a refresh.
  await browseWorkspaceModel(page,'antigravity','synthetic-gemini');
  await page.keyboard.press('Escape');
  await chooseWorkspaceEffort(page,'low');
  assert.match(await pickerTrigger(page,'effort').innerText(),/low/);
  assert.equal((await timeline()).turns.at(-1).configured.effort,'high');
  await chooseWorkspaceEffort(page,'high');
  assert.equal(await button(page,'Send').isDisabled(),true);
  assert.equal(await button(page,'Always allow').count(),0);
  await page.screenshot({path:join(output,'desktop-en-waiting-approval.png')});
  const secondTab=await context.newPage();pageErrors(secondTab);
  await secondTab.goto(origin+path);
  await button(secondTab,'Allow once').waitFor();
  await page.bringToFront();
  let approval;
  const permissionsUrl=origin+'/api'+path+'/permissions';
  await page.route(timelineUrl,async route=>{
    const headers={...route.request().headers()};
    delete headers['if-none-match'];
    const response=await route.fetch({headers});
    const json=await response.json();
    if(approval)json.actions=json.actions?.filter(action=>action.clientRequestId!==approval.clientRequestId);
    const replyHeaders={...response.headers()};
    delete replyHeaders.etag;
    try{await route.fulfill({response,headers:replyHeaders,json});}
    catch(error){
      // Reload can cancel an intercepted poll after its upstream response has arrived.
      if(!/Route is already handled|Target page, context or browser has been closed/.test(String(error)))throw error;
    }
  });
  await page.route(permissionsUrl,async route=>{
    approval=route.request().postDataJSON();
    const receipt=await route.fetch();
    assert.equal(receipt.status(),200,await receipt.text());
    assert.equal((await receipt.json()).actions.at(-1).status,'written');
    await route.abort();
  },{times:1});
  await button(page,'Allow once').focus();
  await button(page,'Allow once').press('Enter');
  await page.locator('.timeline').getByText(/verified build v0\.29\.7 checksum sha256:3f29/).waitFor();
  await page.waitForFunction(()=>document.querySelector('.composer textarea').value==='');
  await page.reload();
  const checkAction=button(page,'Check action receipt');
  await checkAction.waitFor();
  await checkAction.focus();
  await checkAction.press('Enter');
  await page.waitForFunction(()=>document.activeElement?.matches('.round-approval-history > summary'));
  await page.unrouteAll({behavior:'wait'});
  stage='read the same action from both tabs after a lost response';
  const receipt=await context.request.get(origin+'/api'+path+'/actions/'+approval.clientRequestId);
  assert.equal(receipt.status(),200,await receipt.text());
  assert.equal((await receipt.json()).receipt.status,'written');
  await page.reload();
  const receiptText='Written to the local connection. Native receipt is unconfirmed.';
  await page.locator('.round-approval-history summary').first().press('Enter');
  await page.getByText(receiptText,{exact:false}).first().scrollIntoViewIfNeeded();
  await page.screenshot({path:join(output,'desktop-en-action-receipt.png')});
  await secondTab.bringToFront();
  await secondTab.locator('.round-approval-history summary').first().press('Enter');
  await secondTab.getByText(receiptText,{exact:false}).first().waitFor();
  await secondTab.close();
  await page.bringToFront();
  assert.equal(await page.evaluate(()=>Object.keys(sessionStorage).some(key=>key.startsWith('codex-web:round-draft:v1:'))),false);
  assert.equal((await wire()).filter(event=>event.method==='permission/answer').length,1);
  const afterB=await timeline();
  assert.ok(afterB.turns.at(-1).handoff.included.some(entry=>entry.agentId==='codex'&&entry.role==='user'));
  assert.deepEqual(afterB.turns.at(-1).configured,{model:'synthetic-gemini',effort:'high',permissionMode:'auto',approval:'auto-review',writeScope:'unknown'});

  stage='the same link leads the first project group after confirmed activity';
  await page.getByRole('link',{name:/New task/}).first().click();
  await button(page,'Refresh recent conversations').click();
  await lastAgent(group.locator('a.session-link').first(),'Antigravity').waitFor();
  assert.equal(await group.locator('a.session-link').first().getAttribute('href'),path);
  assert.equal(await recent.locator('a[href="'+path+'"]').count(),1);
  await page.screenshot({path:join(output,'desktop-en-directory-after-activity.png')});

  stage='directory drops buffered titles when the native workspace changes during an outage';
  await fixture('directory',{offline:true,cwd:work});
  await fixture('account',{userId:'synthetic-user',workspaceId:'browser-other-workspace'});
  await button(page,'Refresh recent conversations').click();
  await entry.waitFor({state:'detached'});
  assert.equal(await recent.locator('a[href="'+path+'"]').count(),0);
  await fixture('directory',{offline:false,cwd:work});
  await fixture('account',{userId:'synthetic-user'});
  await button(page,'Refresh recent conversations').click();
  await entry.click();
  await composer(page).waitFor();
  stage='return to Codex with the draft';
  await chooseWorkspaceModel(page,'codex','synthetic-codex','low');
  await lastAgent(entry,'Antigravity').waitFor();
  await headerStatus(page).getByText('Antigravity · Completed',{exact:true}).waitFor();
  await composer(page).fill(third);
  await page.getByRole('link',{name:/New task/}).first().click();
  await page.locator('.recent a[href="'+path+'"]').click();
  assert.equal(await composer(page).inputValue(),third);
  assert.match(await settings.innerText(),/codex/i);
  assert.equal(await pickerTrigger(page,'effort').innerText(),'low');
  const filePicker=page.locator('.composer [data-attachment-mode=native] input[type=file]');
  await filePicker.setInputFiles({name:'build-notes.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.7\nSynthetic build verification.')});
  await page.locator('.composer .attachments li').filter({hasText:'build-notes.pdf'}).getByText(/Ready/).waitFor();
  await button(page,'Send').click();
  await page.locator('.timeline').getByText(/Keep the independent branch\. Recall the original code/).waitFor();
  assert.equal(new URL(page.url()).pathname,path);
  await page.waitForFunction(()=>document.querySelector('.composer textarea').value==='');
  const final=await timeline();
  assert.deepEqual(final.turns.map(turn=>[turn.agentId,turn.text]),[['codex',first],['antigravity',second],['codex',third]]);
  assert.deepEqual(final.bindings.map(binding=>binding.agentId),['codex','antigravity']);
  assert.equal(final.turns.at(-1).nativeSessionId,identity.sourceId);
  assert.deepEqual(final.turns.at(-1).attachments.map(file=>file.name),['build-notes.pdf']);
  await headerStatus(page).getByText('Codex · Completed',{exact:true}).waitFor();
  await lastAgent(entry,'Codex').waitFor();
  assert.equal(await page.locator('.conversation-status-model').innerText(),'Configured synthetic-codex · low');
  assert.equal(await page.locator('.timeline').getByText(first,{exact:true}).count(),1);
  assert.equal(await page.locator('.timeline').getByText(second,{exact:true}).count(),1);
  assert.equal(await page.locator('.timeline').getByText(third,{exact:true}).count(),1);
  assert.deepEqual((await dispatches()).map(event=>event.agent),['codex','antigravity','codex']);
  const codexRound=page.locator('[data-round-agent="codex"]').last();
  await codexRound.locator('.round-turn-meta summary').first().click();
  await codexRound.getByText('Confirmed native configuration',{exact:true}).waitFor();
  await codexRound.getByText('Actual settings',{exact:true}).waitFor();
  await codexRound.getByText('Unverified',{exact:true}).waitFor();
  await codexRound.locator('.round-turn-meta').screenshot({path:join(output,'desktop-en-codex-native-configuration.png')});
  await page.screenshot({path:join(output,'desktop-en-returned-to-codex.png')});
  await button(page,'Files').click();
  await page.getByRole('treeitem',{name:'synthetic-build.json',exact:true}).click();
  await page.getByText(/v0\.29\.7/).last().waitFor();

  stage='narrow Chinese view';
  const narrow=await context.newPage();pageErrors(narrow);
  await narrow.setViewportSize({width:390,height:850});
  await narrow.addInitScript(()=>localStorage.setItem('codex-web:locale:v1','zh-CN'));
  await narrow.goto(origin+identity.legacyUrl);
  await narrow.locator('.timeline').getByText(third,{exact:true}).waitFor();
  const drawer=narrow.locator('button[data-panel-toggle="left"]').first();
  await drawer.focus();await drawer.press('Enter');
  const recentMobile=narrow.getByRole('navigation',{name:'最近会话',exact:true});
  const firstMobile=recentMobile.locator('.project-session-group a.session-link').first();
  await firstMobile.getByRole('img',{name:'最近使用的 Agent：Codex',exact:true}).waitFor();
  assert.equal(await firstMobile.getAttribute('href'),path);
  await narrow.screenshot({path:join(output,'mobile-zh-directory-activity.png')});
  await narrow.keyboard.press('Escape');
  await narrow.waitForFunction(()=>document.activeElement?.getAttribute('data-panel-toggle')==='left');
  const narrowReceipt=narrow.getByText('已写出至本机连接，原生是否接收待核实。',{exact:false});
  await narrow.locator('.round-approval-history summary').first().press('Enter');
  await narrowReceipt.first().scrollIntoViewIfNeeded();
  assert.equal(await narrow.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await narrow.screenshot({path:join(output,'mobile-zh-action-receipt.png')});
  const narrowCodex=narrow.locator('[data-round-agent="codex"]').last();
  await narrowCodex.locator('.round-turn-meta summary').first().click();
  await narrowCodex.getByText('原生已确认配置',{exact:true}).waitFor();
  await narrowCodex.getByText('实际设置',{exact:true}).waitFor();
  await narrowCodex.locator('.round-turn-meta').screenshot({path:join(output,'mobile-zh-codex-native-configuration.png')});
  const narrowModel=await browseWorkspaceModel(narrow,'antigravity','synthetic-gemini');
  await narrowModel.press('Enter');
  await pickerDialog(narrow).getByRole('menuitem',{name:/返回模型/}).waitFor();
  assert.equal(await pickerDialog(narrow).locator('.next-turn-models').count(),0);
  assert.equal(await pickerDialog(narrow).locator('[data-effort="high"]').evaluate(element=>element.getBoundingClientRect().height>=44),true);
  await narrow.screenshot({path:join(output,'mobile-zh-reasoning-sheet.png')});
  await narrow.keyboard.press('Escape');
  await pickerDialog(narrow).locator('.next-turn-models').waitFor();
  await headerStatus(narrow).getByText('Codex · 已完成',{exact:true}).waitFor();
  await narrow.keyboard.press('Escape');
  await narrow.waitForFunction(()=>document.activeElement?.matches('[data-next-turn-trigger="model"]:focus-visible'));
  assert.equal(await narrow.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await chooseWorkspaceModel(narrow,'antigravity','synthetic-gemini','high');
  assert.match(await pickerTrigger(narrow,'permission').innerText(),/自动/);
  await narrow.screenshot({path:join(output,'mobile-zh-trigger-focus.png')});
  assert.equal((await dispatches()).length,3);

  stage='switch from an editor root to Codex with the same link';
  editorScenario='editor-root';
  const standard=await context.newPage();pageErrors(standard);
  await standard.addInitScript(()=>localStorage.setItem('codex-web:locale:v1','en'));
  await standard.goto(origin);
  await standard.getByLabel('Project',{exact:true}).selectOption({label:'project'});
  await chooseWorkspaceModel(standard,'antigravity','synthetic-gemini','high');
  await standard.getByLabel('Task',{exact:true}).fill('ACP origin. Keep the recorded branch instruction CODE-DD03.');
  await standard.getByRole('button',{name:/^Start task/}).click();
  await standard.locator('.timeline').getByText(/The initial editor run recorded CODE-DD03/).waitFor();
  const editorPath=new URL(standard.url()).pathname;
  const editorIdentity=await (await context.request.get(origin+'/api'+editorPath)).json();
  assert.equal(editorIdentity.source,'editor');
  assert.match(await pickerTrigger(standard,'model').innerText(),/gemini/i);
  assert.match(await pickerTrigger(standard,'effort').innerText(),/high/i);
  const standardMessage=standard.locator('.timeline .message.user').first();
  const standardReply=standard.locator('.timeline .message:not(.user)').first();
  assert.ok((await standardMessage.boundingBox()).x>(await standardReply.boundingBox()).x);
  await standard.screenshot({path:join(output,'desktop-en-antigravity-workspace.png')});
  await chooseWorkspaceModel(standard,'codex','synthetic-alt','high');
  await composer(standard).fill('Return to the branch instruction CODE-DD03.');
  await button(standard,'Send').click();
  await headerStatus(standard).getByText('Codex · Completed',{exact:true}).waitFor();
  assert.equal(new URL(standard.url()).pathname,editorPath);
  assert.equal(await standard.locator('.conversation-status-model').innerText(),'Configured synthetic-alt · high');
  await standard.screenshot({path:join(output,'desktop-en-editor-root-codex.png')});
  const editorUrl=origin+'/api'+editorPath+'/timeline';
  const editorRead=standard.waitForResponse(response=>response.url()===editorUrl+'?window=latest'&&response.request().headers()['x-codex-read-mode']!=='passive');
  await composer(standard).fill('Editor root draft remains on refresh.');
  await button(standard,'Actions').press('Enter');
  await button(standard,'Refresh conversation').press('Enter');
  const refreshedEditor=await editorRead;
  assert.ok(refreshedEditor.status()===200||refreshedEditor.status()===304&&refreshedEditor.request().headers()['if-none-match']);
  assert.equal(await composer(standard).inputValue(),'Editor root draft remains on refresh.');
  assert.equal(await button(standard,'Actions').evaluate(element=>element===document.activeElement),true);
  await standard.setViewportSize({width:390,height:850});
  await standard.screenshot({path:join(output,'mobile-en-editor-root-codex.png')});
  await locale(standard,'zh-CN');
  await headerStatus(standard).getByText('Codex · 已完成',{exact:true}).waitFor();
  assert.equal(await standard.locator('.conversation-status-model').innerText(),'已配置 synthetic-alt · high');
  assert.equal(await standard.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await standard.screenshot({path:join(output,'mobile-zh-editor-root-codex.png')});
  await standard.goto(origin+editorIdentity.legacyUrl);
  await headerStatus(standard).getByText('Codex · Completed',{exact:true}).waitFor();
  assert.equal(await standard.locator('.conversation-status-model').innerText(),'Configured synthetic-alt · high');
  const editorFinal=await (await context.request.get(editorUrl)).json();
  assert.deepEqual(editorFinal.turns.map(turn=>[turn.agentId,turn.status]),[['antigravity','completed'],['codex','completed']]);
  assert.equal(editorFinal.turns.at(-1).configured.model,'synthetic-alt');
  assert.ok((await dispatches()).at(-1).prompt.includes('ACP origin.'));

  stage='keep a legacy approval visible while choosing the next provider';
  editorScenario='editor-root-permission';
  await standard.goto(origin);
  await chooseWorkspaceModel(standard,'antigravity','synthetic-gemini','high');
  await standard.getByLabel('Task',{exact:true}).fill('Legacy approval ownership');
  await standard.getByRole('button',{name:/^Start task/}).click();
  await button(standard,'Allow once').waitFor();
  await composer(standard).fill('This draft is for the next provider.');
  const beforeApproval=(await dispatches()).length;
  await chooseWorkspaceModel(standard,'codex','synthetic-alt','high');
  assert.equal(await button(standard,'Allow once').isVisible(),true);
  assert.equal(await button(standard,'Send').isDisabled(),true);
  assert.equal(await button(standard,'Interrupt').isVisible(),true);
  await button(standard,'Allow once').click();
  await standard.getByText(/Legacy editor approval confirmed\./).waitFor();
  assert.equal(await composer(standard).inputValue(),'This draft is for the next provider.');
  assert.equal((await dispatches()).length,beforeApproval);
  assert.deepEqual(errors,[]);
  assert.deepEqual(consoleErrors.filter(error=>![messages,timelineUrl,permissionsUrl].includes(error.url)),[]);
  console.log(JSON.stringify({path,editorPath,journal,output,turns:final.turns.map(({agentId,status})=>({agentId,status})),bindings:final.bindings.length}));
}catch(error){
  console.error('Conversation rounds at '+stage,page?.url(),error);
  await page?.screenshot({path:join(output,'failure.png')}).catch(()=>{});
  throw error;
}finally{
  await browser?.close();
  try{await app.close();}finally{await runtime.close();}
}
