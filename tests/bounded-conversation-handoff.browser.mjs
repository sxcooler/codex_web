// Build with npm run build, then run node tests/bounded-conversation-handoff.browser.mjs.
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
import {chooseWorkspaceModel} from './fixtures/workspace-picker.mjs';

const output=resolve('.local/qa-temp/bounded-handoff');
await mkdir(output,{recursive:true});
const root=await realpath(await mkdtemp(join(output,'web-')));
const native=join(root,'native'),workRoot=join(root,'work'),project=join(workRoot,'project'),dataDir=join(root,'web');
const journal=join(root,'wire.jsonl');
await Promise.all([mkdir(native),mkdir(project,{recursive:true}),writeFile(journal,'')]);
execFileSync('git',['init','--quiet'],{cwd:project});
const wire=async()=>(await readFile(journal,'utf8')).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));
const dispatches=async()=>(await wire()).filter(entry=>entry.method==='session/prompt');
const peer=fileURLToPath(new URL('./fixtures/conversation-turn-peer.mjs',import.meta.url));
const runtime=new Runtime({executable:process.execPath,args:[peer,'codex',journal,'project-memory'],cwd:native,idleMs:60_000,
  writerLease:async(_home,id)=>({released:async()=>(await wire()).some(entry=>entry.method==='thread/unsubscribe'&&entry.sessionId===id),close:async()=>{}}),
});
const open=(cwd,id,options)=>openAntigravityEditor(cwd,id,{...options,launch:()=>spawn(process.execPath,
  [peer,'antigravity',journal,'project-memory'],{cwd,stdio:'pipe',windowsHide:true,detached:process.platform!=='win32'})});
const port=Number(process.env.HANDOFF_BROWSER_PORT??49585),origin='http://127.0.0.1:'+port;
const password='isolated-bounded-handoff-password';
await initializeAuth(dataDir,password);
const app=await buildServer({runtime,projects:new Projects(workRoot),dataDir,origin,distDir:resolve(process.env.CONVERSATION_WORKSPACE_DIST??'dist'),editorAgents:[
  {id:'codex',label:'Codex',view:'native',available:async()=>true,models:async()=>({models:[]})},
  {id:'antigravity',label:'Antigravity',view:'standard',conversation:legacy=>acpConversationDriver({agentId:'antigravity',...legacy,open}),available:async()=>true,open,openOwned:(cwd,id,beforeBind)=>open(cwd,id,{beforeBind}),async models(cwd){const editor=await open(cwd);try{return editor.catalog;}finally{await editor.close();}}},
]});
const early='必须保留独立分支。Keep the branch independent. CODE-BOUNDED-HANDOFF';
const long=['OLDER-A','OLDER-B','OLDER-C'].map((name,index)=>name+' '+['第一份历史说明。','第二份历史说明。','第三份历史说明。'][index].repeat(430));
assert.ok(long.reduce((bytes,text)=>bytes+Buffer.byteLength(text),0)>24*1024);
const reply='Synthetic Codex task complete.';
const button=(container,name)=>container.getByRole('button',{name,exact:true});
const shot=(page,name)=>page.screenshot({path:join(root,name+'.png')});
const errors=[];
let browser,page,stage='login';

try{
  await app.listen({host:'127.0.0.1',port});
  browser=process.env.HANDOFF_BROWSER_CDP?await chromium.connectOverCDP(process.env.HANDOFF_BROWSER_CDP):
    await chromium.launch({channel:process.env.HANDOFF_BROWSER_CHANNEL??'msedge',headless:true});
  const context=await browser.newContext({locale:'en-US',viewport:{width:1440,height:960}});
  page=await context.newPage();page.setDefaultTimeout(15_000);
  page.on('pageerror',error=>errors.push(error.message));
  await page.addInitScript(()=>localStorage.setItem('codex-web:locale:v1','en'));
  await page.goto(origin);
  await page.locator('input[type=password]').fill(password);
  await page.locator('main.login form button').click();
  await page.getByLabel('Project',{exact:true}).selectOption({label:'project'});
  await page.getByLabel('Task',{exact:true}).fill(early);
  await page.getByRole('button',{name:/^Start task/}).click();
  const replies=page.locator('.timeline').getByText(reply,{exact:true});
  await replies.first().waitFor();
  const creationNotice=page.locator('.app-notifications .app-notification').filter({hasText:/global default/i}).getByRole('button');
  const path=new URL(page.url()).pathname,base=origin+'/api'+path;
  assert.match(path,/^\/conversations\/[a-f0-9-]{36}$/);
  const composer=page.locator('.composer textarea[placeholder]');
  for(const [index,text] of long.entries()){
    await composer.fill(text);
    await button(page,'Send').click();
    await replies.nth(index+1).waitFor();
  }
  const timeline=async()=>(await context.request.get(base+'/timeline')).json();
  const {turns}=await timeline();
  const [first,...longTurns]=turns;
  assert.equal(first.text,early);
  assert.deepEqual(longTurns.map(turn=>turn.text),long);
  if(await creationNotice.isVisible())await creationNotice.click();

  stage='send across agents with more history than the available budget';
  await chooseWorkspaceModel(page,'antigravity','synthetic-gemini','high');
  const locale=language=>page.evaluate(language=>{
    localStorage.setItem('codex-web:locale:v1',language);
    window.dispatchEvent(new Event('locale-changed'));
  },language);
  let previews=0;
  page.on('request',request=>{if(request.url().endsWith('/handoff/preview'))previews++;});
  const question='What is the next step?';
  await composer.fill(question);
  for(const [width,language,send] of [[1440,'en','Send'],[1440,'zh-CN','发送'],[390,'en','Send'],[390,'zh-CN','发送']]){
    await page.setViewportSize({width,height:900});await locale(language);
    const submit=button(page,send);await submit.and(page.locator(':enabled')).waitFor();await submit.focus();
    assert.equal(await submit.isEnabled(),true);
    assert.equal(await page.locator('.handoff-scope').count(),0);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    await shot(page,'automatic-'+width+'-'+language);
  }
  const [sent]=await Promise.all([page.waitForResponse(response=>response.url()===base+'/messages'),button(page,'发送').press('Enter')]);
  assert.equal(sent.status(),200,await sent.text());
  assert.equal(sent.request().postDataJSON().handoffDigest,undefined);
  await page.locator('.timeline').getByText('Synthetic ACP task complete.',{exact:true}).waitFor();
  const [delivered]=await dispatches(),confirmed=(await timeline()).turns.at(-1).handoff;
  assert.ok(delivered.prompt.includes(question));
  assert.ok(Buffer.byteLength(delivered.prompt)<=24*1024);
  assert.ok(long.some(text=>delivered.prompt.includes(text)));
  assert.ok(long.some(text=>!delivered.prompt.includes(text)));
  assert.ok(confirmed.omitted.some(item=>item.reason==='budget'));
  assert.equal((await dispatches()).length,1);assert.equal(previews,0);
  await page.reload();
  await page.locator('.timeline').getByText('Synthetic ACP task complete.',{exact:true}).waitFor();
  assert.deepEqual((await timeline()).turns.at(-1).handoff,confirmed);
  await page.setViewportSize({width:1440,height:960});await locale('en');

  stage='send in a short conversation with a source-only image';
  await page.getByRole('link',{name:/New task/}).first().click();
  await page.getByLabel('Project',{exact:true}).selectOption({label:'project'});
  await page.getByLabel('Task',{exact:true}).fill('Keep the screenshot in this thread.');
  await page.getByRole('button',{name:/^Start task/}).click();
  await replies.first().waitFor();
  const mediaPath=new URL(page.url()).pathname,mediaBase=origin+'/api'+mediaPath;
  const mediaIdentity=await (await context.request.get(mediaBase)).json();
  await (await runtime.getServer()).request('fixture/external-turn',{threadId:mediaIdentity.sourceId,withImage:true});
  await page.reload();
  await page.locator('.timeline').getByText('The desktop follow-up was recorded.',{exact:true}).waitFor();
  const nativeUser=page.locator('.turn-messages .message.user').filter({hasText:'Keep the screenshot in this thread.'});
  const nativeAction=button(nativeUser,'Requirement actions');
  await nativeAction.press('Enter');
  await page.getByRole('dialog',{name:'Correct or withdraw a requirement'}).waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await nativeAction.evaluate(element=>element===document.activeElement),true);
  await chooseWorkspaceModel(page,'antigravity','synthetic-gemini','high');
  const description='The screenshot showed one red button. Continue with this description.';
  await composer.fill(description);
  stage='a direct image dependency retains the draft until the user can provide it';
  await composer.fill('Please inspect the image above.');
  const sendMedia=button(page,'Send').and(page.locator(':enabled'));
  const [missing]=await Promise.all([page.waitForResponse(response=>response.url()===mediaBase+'/messages'),sendMedia.press('Enter')]);
  assert.equal((await missing.json()).code,'HANDOFF_ATTACHMENT_DEPENDENCY_MISSING');
  assert.equal(await composer.inputValue(),'Please inspect the image above.');
  assert.equal((await dispatches()).length,1);
  await composer.fill(description);
  await button(page,'Send').press('Enter');
  await page.locator('.timeline').getByText('Synthetic ACP task complete.',{exact:true}).waitFor();
  const mediaReceipt=(await (await context.request.get(mediaBase+'/timeline')).json()).turns.at(-1).handoff;
  assert.ok(mediaReceipt.omitted.some(item=>item.reason==='source-only'));
  const prompts=await dispatches();
  assert.equal(prompts.length,2);assert.equal(previews,0);
  assert.ok(prompts.at(-1).prompt.includes(description));
  assert.doesNotMatch(prompts.at(-1).prompt,/synthetic-image-719|U1lOVEhFVElDLTcxOQ/);

  stage='start a fresh topic with the keyboard on English desktop';
  await page.setViewportSize({width:1440,height:960});await locale('en');
  await page.reload();
  const actions=button(page,'Actions');
  await actions.press('Enter');
  const topicPanel=page.locator('.round-topic'),topicSummary=topicPanel.locator(':scope > summary');
  await topicSummary.press('Enter');
  const actionsBox=await actions.boundingBox(),menuBox=await page.locator('.session-actions-menu:popover-open').boundingBox();
  assert.equal(Math.round(menuBox.x+menuBox.width),Math.round(actionsBox.x+actionsBox.width));
  const name=page.getByLabel('New topic name',{exact:true});
  await page.keyboard.press('Tab');
  assert.equal(await name.evaluate(element=>element===document.activeElement&&element.matches(':focus-visible')),true);
  await name.fill('Index rollout');
  await shot(page,'desktop-en-topic-start');
  const topicButtonBounds=async(label)=>button(topicPanel,label).boundingBox();
  const startBox=await topicButtonBounds('Start a new topic'),endBox=await topicButtonBounds('End current topic');
  assert.equal(endBox.x-startBox.x-startBox.width,8);
  await locale('zh-CN');await page.getByLabel('新事项名称',{exact:true}).waitFor();
  await shot(page,'desktop-zh-topic-start');
  await locale('en');
  let lostStart;
  await page.route(mediaBase+'/topic/start',async route=>{
    lostStart=route.request().postDataJSON();
    assert.equal((await route.fetch()).status(),200);
    await route.abort();
  },{times:1});
  await name.press('Enter');
  await topicSummary.filter({hasText:'Index rollout'}).waitFor();
  const lostTopic=(await (await context.request.get(mediaBase+'/timeline')).json()).topic;
  const [started]=await Promise.all([page.waitForResponse(response=>response.url()===mediaBase+'/topic/start'),name.press('Enter')]);
  assert.equal(started.status(),200,await started.text());
  assert.deepEqual(started.request().postDataJSON(),lostStart);
  assert.equal((await started.json()).topic.id,lostTopic.id);
  await topicSummary.filter({hasText:'Index rollout'}).waitFor();
  assert.equal(await topicSummary.evaluate(element=>element===document.activeElement),true);
  await page.keyboard.press('Escape');
  assert.equal(await actions.evaluate(element=>element===document.activeElement),true);
  await chooseWorkspaceModel(page,'codex');
  const browserRequirement='Use the legacy index. UI-TOPIC-ORIGINAL';
  await composer.fill(browserRequirement);
  await button(page,'Send').click();
  await page.locator('.timeline').getByText(browserRequirement,{exact:true}).waitFor();
  await replies.nth(1).waitFor();
  const originalRound=(await (await context.request.get(mediaBase+'/timeline')).json()).turns.at(-1);
  assert.notEqual(originalRound.nativeSessionId,mediaIdentity.sourceId);

  stage='correct and withdraw a requirement with the keyboard on Chinese narrow screen';
  await page.setViewportSize({width:390,height:850});await locale('zh-CN');
  const requirementUser=page.locator('.round-turn[data-turn-id="'+originalRound.id+'"] .message.user');
  const sourceAction=button(requirementUser,'要求操作');
  await sourceAction.press('Enter');
  const requirement=requirementUser.locator('.requirement-actions-menu');
  const correction='改用新的索引。UI-TOPIC-UPDATED\n保留分支。',replacement=requirement.getByLabel('替代整条原始消息的要求');
  await page.keyboard.press('Tab');
  assert.equal(await replacement.evaluate(element=>element===document.activeElement&&element.matches(':focus-visible')),true);
  await replacement.fill(correction);
  await replacement.scrollIntoViewIfNeeded();
  await shot(page,'mobile-zh-requirement-edit');
  assert.equal(await sourceAction.evaluate(element=>element.getBoundingClientRect().height>=44),true);
  await locale('en');await requirement.getByLabel('Requirements replacing the entire original message').waitFor();
  await shot(page,'mobile-en-requirement-edit');
  await locale('zh-CN');
  const [corrected]=await Promise.all([page.waitForResponse(response=>response.url()===mediaBase+'/topic/replace'),button(requirement,'保存更正').press('Enter')]);
  assert.equal(corrected.status(),200,await corrected.text());
  assert.equal(corrected.request().postDataJSON().turnId,originalRound.id);
  await requirement.getByText(correction).waitFor();
  assert.equal(await requirementUser.getByText(browserRequirement,{exact:true}).count(),1);
  await page.keyboard.press('Escape');
  assert.equal(await sourceAction.evaluate(element=>element===document.activeElement),true);
  await composer.fill('继续执行新的要求。');
  await button(page,'发送').click();
  await replies.nth(2).waitFor();
  const correctionPrompt=(await wire()).filter(entry=>entry.method==='turn/start').at(-1).prompt;
  assert.match(correctionPrompt,/UI-TOPIC-UPDATED/);
  assert.doesNotMatch(correctionPrompt,/Keep the screenshot in this thread|synthetic-image-719/);
  await sourceAction.press('Enter');
  const [withdrawn]=await Promise.all([page.waitForResponse(response=>response.url()===mediaBase+'/topic/withdraw'),button(requirement,'撤销要求').press('Enter')]);
  assert.equal(withdrawn.status(),200,await withdrawn.text());
  await requirement.getByText('已撤销',{exact:true}).scrollIntoViewIfNeeded();
  await shot(page,'mobile-zh-requirement-withdrawn');
  await page.keyboard.press('Escape');
  const chineseActions=button(page,'操作');
  await chineseActions.press('Enter');
  const mobileMenu=await page.locator('.session-actions-menu:popover-open').boundingBox();
  assert.ok(mobileMenu.x>=8&&mobileMenu.x+mobileMenu.width<=382);
  if(!await topicPanel.evaluate(element=>element.open))await topicSummary.press('Enter');
  const [ended]=await Promise.all([page.waitForResponse(response=>response.url()===mediaBase+'/topic/end'),button(topicPanel,'结束当前事项').press('Enter')]);
  assert.equal(ended.status(),200,await ended.text());
  await page.keyboard.press('Escape');
  await page.getByText('请在会话操作中开始新事项后继续发送。',{exact:true}).waitFor();
  assert.equal(await button(page,'发送').isDisabled(),true);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({path,output:root,bytes:confirmed.bytes,dispatches:1,sourceAttachment:{path:mediaPath,dispatches:1}}));
}catch(error){
  console.error('Bounded handoff at '+stage,page?.url(),error);
  await page?.screenshot({path:join(root,'failure.png')}).catch(()=>{});
  throw error;
}finally{
  await browser?.close();
  try{await app.close();}finally{await runtime.close();}
}
