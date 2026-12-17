// Build with npm run build, then run node tests/project-memory.browser.mjs.
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,realpath,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import sharp from 'sharp';
import {Runtime} from '../src/codex/runtime.ts';
import {openAntigravityEditor} from '../src/adapters/antigravity/interactive.ts';
import {acpConversationDriver} from '../src/adapters/antigravity/conversation-driver.ts';
import {Projects} from '../src/projects.ts';
import {buildServer} from '../src/server/app.ts';
import {initializeAuth} from '../src/server/auth.ts';
import {chooseWorkspaceModel} from './fixtures/workspace-picker.mjs';

const output=resolve('.local/qa-temp/project-memory');
await mkdir(output,{recursive:true});
const root=await realpath(await mkdtemp(join(output,'web-')));
const native=join(root,'native'),workRoot=join(root,'work'),dataDir=join(root,'web'),journal=join(root,'wire.jsonl');
for(const name of ['project-a','project-b']){
  const dir=join(workRoot,name);
  await mkdir(dir,{recursive:true});
  execFileSync('git',['init','--quiet'],{cwd:dir});
  execFileSync('git',['-c','user.name=Fixture','-c','user.email=qa@example.invalid','commit','--allow-empty','-qm','Fixture'],{cwd:dir});
}
await Promise.all([mkdir(native),writeFile(journal,'')]);
const peer=fileURLToPath(new URL('./fixtures/conversation-turn-peer.mjs',import.meta.url));
const runtime=new Runtime({executable:process.execPath,args:[peer,'codex',journal,'project-memory'],cwd:native,idleMs:60_000});
const port=Number(process.env.MEMORY_BROWSER_PORT??49581),origin='http://127.0.0.1:'+port;
const password='isolated-project-memory-password';
await initializeAuth(dataDir,password);
const open=(cwd,id,options)=>openAntigravityEditor(cwd,id,{...options,launch:()=>spawn(process.execPath,
  [peer,'antigravity',journal,'editor-root'],{cwd,stdio:'pipe',windowsHide:true,detached:process.platform!=='win32'})});
const workflowExcerpt='Keep the reproducible checkout available for triage.';
const workflowAgent=async({gateway,run})=>{
  if(run.step==='spec'){
    const response=await fetch(gateway.url,{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+gateway.token},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'memory_propose',arguments:{quote:workflowExcerpt}}})});
    const receipt=await response.json();
    assert.equal(JSON.parse(receipt.result.content[0].text).status,'proposed');
    return {status:'succeeded',output:'Synthetic spec'};
  }
  if(run.step==='review')return {status:'succeeded',output:'{"findings":[]}'};
  return {status:'blocked',error:'Outside this synthetic workflow exercise'};
};
const app=await buildServer({runtime,projects:new Projects(workRoot),dataDir,origin,distDir:resolve(process.env.CONVERSATION_WORKSPACE_DIST??'dist'),
  harnessExecutors:{codex:workflowAgent,antigravity:workflowAgent,local:workflowAgent},editorAgents:[
  {id:'codex',label:'Codex',view:'native',available:async()=>true,models:async()=>({models:[]})},
  {id:'antigravity',label:'Antigravity',view:'standard',
    openOwned:(cwd,id,beforeBind)=>open(cwd,id,{beforeBind}),
    conversation:legacy=>acpConversationDriver({agentId:'antigravity',...legacy,open}),available:async()=>true,open,async models(cwd){const editor=await open(cwd);try{return editor.catalog;}finally{await editor.disconnect();}}},
]});
const original='Keep the independent branch.';
const privateText='Do not share CODE-MEMORY-QA outside this conversation.';
const first=original+' '+privateText;
const corrected='保留分支，合并前先保存构建校验和。';
const staleText='Keep the independent branch and document the checksum.';
const reply='Synthetic Codex task complete.';
const button=(container,name)=>container.getByRole('button',{name,exact:true});
const shot=(page,name)=>page.screenshot({path:join(root,name+'.png')});
const current=dialog=>dialog.locator('.project-memory-entry');
const errors=[],consoleErrors=[];
let browser,page,stage='login';

async function openPage(context,locale,viewport){
  const next=await context.newPage();
  await next.setViewportSize(viewport);
  next.setDefaultTimeout(12_000);
  await next.addInitScript(language=>localStorage.setItem('codex-web:locale:v1',language),locale);
  next.on('pageerror',error=>errors.push(error.message));
  next.on('console',message=>{if(message.type()==='error')consoleErrors.push(message.location().url);});
  return next;
}

try{
  await app.listen({host:'127.0.0.1',port});
  browser=process.env.MEMORY_BROWSER_CDP?await chromium.connectOverCDP(process.env.MEMORY_BROWSER_CDP):
    await chromium.launch({channel:process.env.MEMORY_BROWSER_CHANNEL??'msedge',headless:true});
  const context=await browser.newContext({locale:'en-US'});
  page=await openPage(context,'en',{width:1440,height:960});
  await page.goto(origin);
  assert.match(await page.title(),/Codex Web/);
  await page.locator('input[type=password]').fill(password);
  await page.locator('main.login form button').click();
  await page.getByLabel('Task',{exact:true}).waitFor();
  await page.getByRole('option',{name:'project-a',exact:true}).waitFor({state:'attached'});
  await page.getByLabel('Project',{exact:true}).selectOption({label:'project-a'});
  await page.getByLabel('Task',{exact:true}).fill(first);
  await page.getByRole('button',{name:/^Start task/}).click();
  await page.locator('.timeline').getByText(reply,{exact:true}).waitFor();
  const conversation=new URL(page.url()).pathname;
  assert.match(conversation,/^\/conversations\/[a-f0-9-]{36}$/);
  await page.getByRole('link',{name:/New task/}).first().click();
  await page.getByLabel('Project',{exact:true}).selectOption({label:'project-a'});
  await page.getByLabel('Task',{exact:true}).fill('Open a second conversation before any project memory is confirmed.');
  await page.getByRole('button',{name:/^Start task/}).click();
  await page.locator('.timeline').getByText(reply,{exact:true}).waitFor();
  const existing=new URL(page.url()).pathname;
  assert.notEqual(existing,conversation);
  const timeline=async()=>await (await context.request.get(origin+'/api'+existing+'/timeline')).json();
  const dispatches=async()=>(await readFile(journal,'utf8')).trim().split('\n').map(line=>JSON.parse(line)).filter(event=>event.method==='turn/start');
  await page.goto(origin+conversation);
  const {projects}=await (await context.request.get(origin+'/api/projects')).json();
  const a=projects.find(project=>project.name==='project-a'),b=projects.find(project=>project.name==='project-b');
  assert.ok(a&&b&&a.id!==b.id);
  const memoryPath=project=>origin+'/api/harness/v1/projects/'+encodeURIComponent(project.id)+'/memory';
  const entries=async(project,id='')=>{
    const response=await context.request.get(memoryPath(project)+(id?'/'+id:''));
    assert.equal(response.status(),200,await response.text());
    return (await response.json()).entries;
  };
  const command=async(page,project,action,status=202)=>{
    const [response]=await Promise.all([
      page.waitForResponse(response=>response.url()===memoryPath(project)+'/commands'),
      action.click(),
    ]);
    assert.equal(response.status(),status,await response.text());
    return {request:response.request(),body:await response.json()};
  };

  stage='choose a source and propose an exact excerpt';
  const composer=page.locator('.composer textarea');
  await composer.fill('A conversation draft stays here.');
  const actions=page.locator('.session-actions-trigger');
  await actions.focus();
  await actions.press('Enter');
  await button(page,'Project memory').press('Enter');
  const dialog=page.getByRole('dialog',{name:'Project memory'});
  assert.equal(await button(dialog,'Close').evaluate(element=>element===document.activeElement&&element.matches(':focus-visible')),true);
  await dialog.getByText('New proposal',{exact:true}).click();
  await dialog.getByLabel('Conversation source',{exact:true}).selectOption({index:1});
  assert.equal(await dialog.getByLabel('Original text',{exact:true}).inputValue(),first);
  const quote=dialog.getByLabel('Exact excerpt',{exact:true});
  await quote.fill('This is not an exact quote.');
  assert.equal(await button(dialog,'Save proposal').isDisabled(),true);
  await dialog.getByLabel('Conversation source',{exact:true}).selectOption({index:2});
  assert.equal(await dialog.getByLabel('Original text',{exact:true}).inputValue(),reply);
  await dialog.getByLabel('Conversation source',{exact:true}).selectOption({index:1});
  await quote.fill(original);
  await shot(page,'desktop-en-propose');
  const proposed=await command(page,a,button(dialog,'Save proposal'));
  assert.deepEqual(proposed.request.postDataJSON().source,{
    conversationId:conversation.split('/').at(-1),turnId:proposed.body.entry.source.turnId,role:'user',quote:original,
    digest:createHash('sha256').update(original).digest('hex'),
  });
  const proposedEntry=proposed.body.entry;
  await current(dialog).getByText('Proposed',{exact:true}).waitFor();
  assert.equal((await entries(a))[0].status,'proposed');
  assert.deepEqual(await entries(b),[]);
  await shot(page,'desktop-en-proposed');
  await page.keyboard.press('Escape');
  assert.equal(await actions.evaluate(element=>element===document.activeElement&&element.matches(':focus-visible')),true);
  assert.equal(await composer.inputValue(),'A conversation draft stays here.');

  stage='confirm on the project workbench and inspect the source';
  await page.goto(origin+'/harness?project='+encodeURIComponent(a.id));
  await button(page,'Project memory').click();
  assert.match(await dialog.getByText('Project · project-a',{exact:true}).innerText(),/project-a/);
  let lostPayload;
  await page.route(memoryPath(a)+'/commands',async route=>{
    lostPayload=route.request().postDataJSON();
    const response=await route.fetch();
    assert.equal(response.status(),202,await response.text());
    await route.abort();
  },{times:1});
  await button(dialog,'Confirm for project').click();
  await dialog.getByRole('alert').filter({hasText:'The save result is pending.'}).waitFor();
  assert.equal(await button(dialog,'Confirm for project').isDisabled(),true);
  const confirmed=await command(page,a,button(dialog,'Retry this operation'));
  assert.deepEqual(confirmed.request.postDataJSON(),lostPayload);
  assert.equal(confirmed.body.entry.status,'active');
  assert.equal(confirmed.body.entry.version,2);
  await current(dialog).getByText('Confirmed',{exact:true}).waitFor();
  await current(dialog).getByText('Source and history',{exact:true}).click();
  const originalLink=current(dialog).getByRole('link',{name:'Open source conversation'}).first();
  await originalLink.waitFor();
  assert.equal(await originalLink.getAttribute('href'),conversation);
  assert.ok(!(await dialog.innerText()).includes(privateText));
  assert.equal(await dialog.locator('.project-memory-actions').evaluate(element=>Math.round(element.lastElementChild.getBoundingClientRect().left-element.firstElementChild.getBoundingClientRect().right)),8);
  await shot(page,'desktop-en-source-history');

  stage='opt into project memory on an existing Codex binding';
  await page.goto(origin+existing);
  await page.locator('.timeline').getByText(reply,{exact:true}).waitFor();
  const before=await timeline();
  assert.equal(before.managed,false);
  const openedCount=(await dispatches()).length;
  const openMemory=async()=>{await actions.click();await button(page,'Project memory').click();};
  const preserved='Ask the existing Codex session to recall the project decision.';
  await composer.fill(preserved);
  await openMemory();
  await button(dialog,'Use project memory next turn').click();
  await button(dialog,'Turn off project memory for next turn').waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await composer.inputValue(),preserved);
  assert.equal((await dispatches()).length,openedCount);
  const png=await sharp({create:{width:2,height:2,channels:3,background:'#264244'}}).png().toBuffer();
  await page.locator('.attachments input[type=file]').setInputFiles({name:'retained.png',mimeType:'image/png',buffer:png});
  await page.locator('.attachments').getByText(/retained\.png/).waitFor();
  assert.equal(await button(page,'Send').isDisabled(),true);
  await openMemory();
  await button(dialog,'Turn off project memory for next turn').click();
  await page.keyboard.press('Escape');
  assert.equal(await composer.inputValue(),preserved);
  await page.waitForFunction(()=>!document.querySelector('.composer button.primary').disabled);
  await button(page,'Send').click();
  await page.locator('.timeline').getByText(reply,{exact:true}).nth(1).waitFor();
  const afterAttachment=(await dispatches()).at(-1);
  assert.equal(afterAttachment.sessionId,before.bindings[0].nativeSessionId);
  assert.ok(afterAttachment.input.some(item=>item.type==='localImage'));
  assert.ok(!afterAttachment.prompt.includes(original));
  const attachmentTimeline=await timeline();
  assert.equal(attachmentTimeline.canSend,true,attachmentTimeline.blockReason);
  await composer.fill(preserved);
  await openMemory();
  await button(dialog,'Use project memory next turn').click();
  await button(dialog,'Turn off project memory for next turn').waitFor();
  await shot(page,'desktop-en-next-turn-memory');
  await page.keyboard.press('Escape');
  assert.equal(await composer.inputValue(),preserved);
  const [sent]=await Promise.all([
    page.waitForResponse(response=>new URL(response.url()).pathname==='/api'+existing+'/messages'),
    button(page,'Send').click(),
  ]);
  assert.equal(sent.status(),200,await sent.text());
  await page.waitForFunction(()=>document.querySelector('.composer textarea').value==='');
  await page.locator('.timeline').getByText(reply,{exact:true}).nth(2).waitFor();
  const delivered=(await timeline()).turns.at(-1);
  assert.equal(delivered.deliveryState,'received');
  assert.equal(delivered.nativeSessionId,before.bindings[0].nativeSessionId);
  assert.deepEqual(delivered.projectMemory.included.map(({id,version})=>({id,version})),[{id:proposedEntry.id,version:2}]);
  const wire=(await dispatches()).at(-1);
  assert.ok(wire.prompt.includes(original)&&!wire.prompt.includes(privateText));
  const beforePreview=(await dispatches()).length;
  const crossBinding=await context.request.post(origin+'/api'+existing+'/handoff/preview',{
    headers:{'x-csrf-token':(await confirmed.request.allHeaders())['x-csrf-token'],origin},
    data:{agentId:'antigravity',permissionMode:'prompt',expectedVersion:(await timeline()).version,text:'Try a different agent.'},
  });
  assert.equal(crossBinding.status(),200,await crossBinding.text());
  assert.ok((await crossBinding.json()).omitted.some(item=>item.role==='attachment'&&item.reason==='source-only'));
  assert.equal((await dispatches()).length,beforePreview);

  stage='correct stale entry with retained draft on a narrow Chinese viewport';
  page=await openPage(context,'zh-CN',{width:390,height:850});
  await page.goto(origin+'/harness?project='+encodeURIComponent(a.id));
  await button(page,'项目记忆').click();
  const mobile=page.getByRole('dialog',{name:'项目记忆'});
  await button(mobile,'更正').click();
  const replacement=mobile.getByLabel('替换内容',{exact:true});
  await replacement.fill(corrected);
  const [csrfHeader,csrf]=Object.entries(await confirmed.request.allHeaders()).find(([name])=>name==='x-csrf-token');
  const concurrent=await context.request.post(memoryPath(a)+'/commands',{
    headers:{[csrfHeader]:csrf,origin},
    data:{type:'correct',id:proposedEntry.id,expectedVersion:2,commandId:randomUUID(),text:staleText},
  });
  assert.equal(concurrent.status(),202,await concurrent.text());
  await command(page,a,button(mobile,'保存替换'),409);
  await mobile.getByRole('alert').filter({hasText:'这条记忆已变更。已尝试读取最新版本，请核对后再提交。'}).waitFor();
  await current(mobile).getByText(staleText,{exact:true}).waitFor();
  assert.equal(await replacement.inputValue(),corrected);
  assert.equal(await mobile.evaluate(element=>element.scrollWidth<=element.clientWidth&&document.documentElement.scrollWidth<=innerWidth),true);
  assert.equal(await mobile.locator('.project-memory-actions').first().evaluate(element=>Math.round(element.lastElementChild.getBoundingClientRect().left-element.firstElementChild.getBoundingClientRect().right)),6);
  await shot(page,'mobile-zh-conflict');
  const resaved=await command(page,a,button(mobile,'保存替换'));
  assert.equal(resaved.body.entry.version,4);
  await current(mobile).getByText(corrected,{exact:true}).waitFor();
  await current(mobile).getByText('来源与历史',{exact:true}).click();
  await current(mobile).getByText(original,{exact:true}).first().waitFor();
  await shot(page,'mobile-zh-history');

  stage='revoke and isolate the other project';
  const revoked=await command(page,a,button(mobile,'撤销'));
  assert.equal(revoked.body.entry.status,'revoked');
  await current(mobile).locator(':scope > .project-memory-meta').getByText('已撤销',{exact:true}).waitFor();
  assert.deepEqual((await entries(a,proposedEntry.id)).map(entry=>[entry.version,entry.status]),[[5,'revoked'],[4,'active'],[3,'active'],[2,'active'],[1,'proposed']]);
  await shot(page,'mobile-zh-revoked');
  await page.keyboard.press('Escape');
  await page.getByLabel('工作台项目',{exact:true}).selectOption(b.id);
  await button(page,'项目记忆').click();
  await mobile.getByText('这个项目还没有记忆。',{exact:true}).waitFor();
  assert.equal(await current(mobile).count(),0);
  assert.deepEqual(await entries(b),[]);
  const wrongProject=await context.request.get(memoryPath(b)+'/'+proposedEntry.id);
  assert.equal(wrongProject.status(),404,await wrongProject.text());
  await shot(page,'mobile-zh-other-project');

  stage='propose an assistant excerpt from a standard conversation';
  await page.goto(origin);
  await page.getByLabel('项目',{exact:true}).selectOption({label:'project-b'});
  await chooseWorkspaceModel(page,'antigravity','synthetic-gemini','high');
  await page.getByLabel('任务',{exact:true}).fill('ACP origin. '+original);
  await page.getByRole('button',{name:/^开始任务/}).click();
  const assistantReply='The initial editor run recorded CODE-DD03 for the independent branch.';
  await page.locator('.timeline').getByText(assistantReply,{exact:true}).waitFor();
  const standardConversation=new URL(page.url()).pathname;
  await button(page,'操作').press('Enter');
  await button(page,'项目记忆').click();
  await mobile.getByText('新提议',{exact:true}).click();
  await mobile.getByLabel('会话来源',{exact:true}).selectOption({index:2});
  assert.equal(await mobile.getByLabel('原文',{exact:true}).inputValue(),assistantReply);
  await mobile.getByLabel('原文摘录',{exact:true}).fill('independent branch');
  await shot(page,'mobile-zh-standard-assistant');
  const assistant=await command(page,b,button(mobile,'保存提议'));
  assert.equal(assistant.body.entry.source.role,'assistant');
  assert.equal(assistant.body.entry.text,'independent branch');
  assert.deepEqual((await entries(a)).map(entry=>entry.id),[proposedEntry.id]);

  stage='inspect and confirm a workflow Agent proposal in the English workbench';
  const narrow=page;
  page=await openPage(context,'en',{width:1440,height:960});
  const desktop=page;
  const workbench=origin+'/harness?project='+encodeURIComponent(a.id);
  await page.goto(workbench);
  const form=page.locator('.harness-form');
  await form.locator('[name=title]').fill('Proposal workflow evidence');
  await form.locator('[name=text]').fill(workflowExcerpt);
  await form.locator('button[type=submit]').click();
  let agentEntry;
  for(let count=0;count<100&&!agentEntry;count++){
    agentEntry=(await entries(a)).find(entry=>entry.source.kind==='harness');
    if(!agentEntry)await new Promise(resolve=>setTimeout(resolve,50));
  }
  assert.ok(agentEntry);
  const trigger=button(page,'Project memory');
  await trigger.focus();
  await page.keyboard.press('Enter');
  const workbenchDialog=page.getByRole('dialog',{name:'Project memory'});
  const agentItem=current(workbenchDialog).filter({hasText:workflowExcerpt});
  await agentItem.getByText('Agent proposal · Task request',{exact:false}).waitFor();
  const frozenLink=agentItem.getByRole('link',{name:'Download frozen handoff'});
  const frozenPath=await frozenLink.getAttribute('href');
  const [download]=await Promise.all([page.waitForEvent('download'),frozenLink.click()]);
  assert.equal(download.suggestedFilename(),'handoff.json');
  const frozenContent=await readFile(await download.path(),'utf8');
  assert.equal(JSON.parse(frozenContent).requirements,workflowExcerpt);
  assert.equal(createHash('sha256').update(frozenContent).digest('hex'),agentEntry.source.handoffDigest);
  const foreign=await context.request.get(origin+frozenPath.replace(a.id,b.id));
  assert.equal(foreign.status(),404);
  await frozenLink.press('Tab');
  assert.equal(await button(agentItem,'Confirm for project').evaluate(node=>node.matches(':focus-visible')),true);
  assert.equal(await agentItem.locator('.project-memory-actions').evaluate(element=>Math.round(element.lastElementChild.getBoundingClientRect().left-element.firstElementChild.getBoundingClientRect().right)),8);
  await shot(page,'desktop-en-agent-proposal');
  await command(page,a,button(agentItem,'Confirm for project'));
  await page.keyboard.press('Escape');
  assert.equal(await trigger.evaluate(node=>document.activeElement===node),true);

  stage='correct and revoke the Agent proposal in the Chinese workbench';
  page=narrow;
  await page.goto(workbench);
  await button(page,'项目记忆').click();
  const agentMobile=current(mobile).filter({hasText:workflowExcerpt});
  await button(agentMobile,'更正').click();
  const replacementAgent=agentMobile.getByLabel('替换内容',{exact:true});
  assert.equal(await replacementAgent.evaluate(node=>node===document.activeElement),true);
  const updatedAgent='保留可复现的工作目录，直到完成排查。';
  await replacementAgent.fill(updatedAgent);
  await command(page,a,button(agentMobile,'保存替换'));
  const updatedMobile=current(mobile).filter({hasText:updatedAgent});
  await updatedMobile.getByText('来源与历史',{exact:true}).click();
  await updatedMobile.getByRole('link',{name:'下载冻结交接'}).first().waitFor();
  assert.equal(await mobile.evaluate(element=>element.scrollWidth<=element.clientWidth&&document.documentElement.scrollWidth<=innerWidth),true);
  await shot(page,'mobile-zh-agent-history');
  await command(page,a,button(updatedMobile,'撤销'));
  await updatedMobile.locator(':scope > .project-memory-meta').getByText('已撤销',{exact:true}).waitFor();
  assert.deepEqual((await entries(a,agentEntry.id)).map(entry=>entry.status),['revoked','active','active','proposed']);

  stage='ask the existing standard Agent to propose from the next message';
  await page.goto(origin+standardConversation);
  await button(page,'操作').press('Enter');
  await button(page,'项目记忆').click();
  await button(mobile,'请 Agent 在下一轮提议记忆').click();
  await button(mobile,'取消下一轮提议记忆').waitFor();
  await shot(page,'mobile-zh-agent-opt-in');
  await page.keyboard.press('Escape');
  await page.getByText('下一轮已启用 Agent 提议记忆，可在项目记忆中取消。',{exact:true}).waitFor();
  const excerpt='Keep the current durable choice.';
  const responsePromise=page.waitForResponse(response=>response.url()===origin+'/api'+standardConversation+'/messages'&&response.request().method()==='POST');
  await page.locator('.composer textarea').fill(excerpt);
  await page.locator('.composer button.primary').click();
  const proposalSend=await responsePromise;
  assert.equal(proposalSend.status(),200,await proposalSend.text());
  assert.equal(proposalSend.request().postDataJSON().proposeProjectMemory,true);
  await page.getByText('Synthetic proposal reply.',{exact:true}).first().waitFor();
  await button(page,'操作').press('Enter');
  await button(page,'项目记忆').click();
  const standardCandidate=current(mobile).filter({hasText:excerpt});
  await standardCandidate.getByText('Agent 提议 · 你的消息',{exact:false}).waitFor();
  assert.equal(await standardCandidate.getByRole('link',{name:'打开来源会话'}).getAttribute('href'),standardConversation);
  await button(mobile,'请 Agent 在下一轮提议记忆').waitFor();
  await command(page,b,button(standardCandidate,'确认用于项目'));
  await standardCandidate.locator(':scope > .project-memory-meta').getByText('已确认',{exact:true}).waitFor();

  stage='check the single-turn control from an existing English Codex conversation';
  page=desktop;
  await page.goto(origin+conversation);
  const menu=page.locator('.session-actions-trigger');
  await menu.press('Enter');
  await button(page,'Project memory').press('Enter');
  const nativeDialog=page.getByRole('dialog',{name:'Project memory'});
  await button(nativeDialog,'Ask Agent to Propose Memory Next Turn').click();
  await button(nativeDialog,'Cancel Next-Turn Memory Proposal').waitFor();
  await shot(page,'desktop-en-agent-opt-in');
  await button(nativeDialog,'Cancel Next-Turn Memory Proposal').click();
  await page.keyboard.press('Escape');
  assert.equal(await menu.evaluate(node=>node===document.activeElement),true);
  assert.equal(await page.getByText('The Agent can propose memory on the next turn. You can cancel in Project memory.',{exact:true}).count(),0);
  assert.deepEqual(errors,[]);
  assert.deepEqual(consoleErrors.filter(url=>url!==memoryPath(a)+'/commands'),[]);
  console.log(JSON.stringify({conversation,projectIds:[a.id,b.id],output:root,revisions:5}));
}catch(error){
  console.error('Project memory at '+stage,page?.url(),error);
  await page?.screenshot({path:join(root,'failure.png')}).catch(()=>{});
  throw error;
}finally{
  await browser?.close();
  try{await app.close();}finally{await runtime.close();}
}
