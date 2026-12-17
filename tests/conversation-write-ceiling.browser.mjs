// npm run build, then node tests/conversation-write-ceiling.browser.mjs.
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,realpath,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {openAntigravityEditor} from '../src/adapters/antigravity/interactive.ts';
import {acpConversationDriver} from '../src/adapters/antigravity/conversation-driver.ts';
import {Runtime} from '../src/codex/runtime.ts';
import {Projects} from '../src/projects.ts';
import {buildServer} from '../src/server/app.ts';
import {initializeAuth} from '../src/server/auth.ts';
import {chooseWorkspaceModel,pickerTrigger} from './fixtures/workspace-picker.mjs';

const output=resolve('.local/qa-temp/write-ceiling');await mkdir(output,{recursive:true});
const root=await realpath(await mkdtemp(join(output,'web-')));
const dataDir=join(root,'web'),native=join(root,'native'),workRoot=join(root,'work'),project=join(workRoot,'project');
await Promise.all([mkdir(native),mkdir(project,{recursive:true})]);execFileSync('git',['init','--quiet'],{cwd:project});
const journal=join(root,'wire.jsonl');await writeFile(journal,'');
const events=async()=>(await readFile(journal,'utf8')).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));
const prompts=async()=>(await events()).filter(entry=>['session/prompt','turn/start'].includes(entry.method));
const peer=fileURLToPath(new URL('./fixtures/conversation-turn-peer.mjs',import.meta.url));
const runtime=new Runtime({executable:process.execPath,args:[peer,'codex',journal,'project-memory'],cwd:native,idleMs:60_000,
  writerLease:async(_home,id)=>({released:async()=>(await events()).some(entry=>entry.method==='thread/unsubscribe'&&entry.sessionId===id),close:async()=>{}})});
const open=(cwd,id,options)=>openAntigravityEditor(cwd,id,{...options,launch:()=>spawn(process.execPath,
  [peer,'antigravity',journal,'project-memory'],{cwd,stdio:'pipe',windowsHide:true,detached:process.platform!=='win32'})});
const port=Number(process.env.CEILING_BROWSER_PORT??49593),origin='http://127.0.0.1:'+port,password='isolated-command-ceiling-password';
await initializeAuth(dataDir,password);
const app=await buildServer({runtime,projects:new Projects(workRoot),origin,dataDir,distDir:resolve(process.env.CONVERSATION_WORKSPACE_DIST??'dist'),editorAgents:[
  {id:'codex',view:'native',label:'Codex',available:async()=>true,models:async()=>({models:[]})},
  {id:'antigravity',view:'standard',
    openOwned:(cwd,id,beforeBind)=>open(cwd,id,{beforeBind}),
    conversation:legacy=>acpConversationDriver({agentId:'antigravity',...legacy,open}),label:'Antigravity',available:async()=>true,open,async models(cwd){const editor=await open(cwd);try{return editor.catalog;}finally{await editor.disconnect();}}},
]});
const button=(page,name)=>page.getByRole('button',{name,exact:true});
const field=page=>page.getByLabel('Local command write limit',{exact:true});
const limitSettings=async(page)=>{
  const actions=button(page,'Actions');
  if(await actions.getAttribute('aria-expanded')!=='true')await actions.press('Enter');
  const summary=page.locator('.round-write-ceiling>summary');
  if(!await field(page).isVisible())await summary.press('Enter');
};
let browser,page,stage='start';
try{
  await app.listen({host:'127.0.0.1',port});
  browser=await chromium.launch({channel:process.env.CEILING_BROWSER_CHANNEL??'msedge',headless:true});
  const context=await browser.newContext({locale:'en-US',viewport:{width:1440,height:960}});
  page=await context.newPage();page.setDefaultTimeout(15_000);const errors=[];page.on('pageerror',error=>errors.push(error.message));
  await page.goto(origin);await page.locator('input[type=password]').fill(password);await page.locator('main.login form button').click();
  await page.getByLabel('Project',{exact:true}).selectOption({label:'project'});await page.getByLabel('Task',{exact:true}).fill('Seed the local permission test.');
  await page.getByRole('button',{name:/^Start task/}).click();
  await page.locator('.timeline').getByText('Synthetic Codex task complete.',{exact:true}).waitFor();
  const path=new URL(page.url()).pathname,base=origin+'/api'+path;
  const read=async()=>(await context.request.get(base+'/timeline')).json();
  const draft='Keep this draft while changing the local command limit.';
  await page.locator('.composer textarea').fill(draft);
  stage='choose a persistent local command limit';
  await limitSettings(page);
  assert.equal(await field(page).inputValue(),'inherit');
  await field(page).selectOption('read-only');assert.equal((await prompts()).length,1);
  assert.equal(await button(page,'Send').isDisabled(),true);
  await page.reload();await limitSettings(page);assert.equal(await field(page).inputValue(),'read-only');
  assert.equal(await page.locator('.composer textarea').inputValue(),draft);assert.equal(await button(page,'Send').isDisabled(),true);
  const apply=button(page,'Apply limit');
  await apply.focus();await page.keyboard.press('Shift+Tab');await page.keyboard.press('Tab');
  assert.equal(await apply.evaluate(el=>el===document.activeElement&&el.matches(':focus-visible')),true);
  const [saved]=await Promise.all([page.waitForResponse(response=>response.url()===base+'/write-ceiling'),apply.press('Enter')]);
  assert.equal(saved.status(),200,await saved.text());const pinned=await read();assert.equal(pinned.writeCeiling,'read-only');
  assert.equal(await page.locator('.composer textarea').inputValue(),draft);
  const closer=button(page.locator('.app-notifications'),'Close');if(await closer.isVisible())await closer.click();
  await limitSettings(page);
  await page.screenshot({path:join(root,'desktop-en-fixed.png')});
  stage='keep each tab’s choice explicit when the version changes';
  const other=await context.newPage();await other.goto(origin+path);
  try{
    await limitSettings(other);await field(other).selectOption('inherit');
    await page.bringToFront();await limitSettings(page);await field(page).selectOption('workspace');
    await Promise.all([page.waitForResponse(response=>response.url()===base+'/write-ceiling'),apply.press('Enter')]);
    assert.equal((await read()).writeCeiling,'workspace');
    const stale=await context.request.post(base+'/write-ceiling',{data:{mode:'inherit',expectedVersion:pinned.version,clientRequestId:randomUUID()},
      headers:{origin,'x-csrf-token':await saved.request().headerValue('x-csrf-token')}});
    assert.equal(stale.status(),409,await stale.text());assert.equal((await read()).writeCeiling,'workspace');
    await other.bringToFront();await button(other,'Review current version').press('Enter');
    assert.equal(await field(other).inputValue(),'inherit');assert.equal((await read()).writeCeiling,'workspace');
    await page.bringToFront();await field(page).selectOption('read-only');
    await Promise.all([page.waitForResponse(response=>response.url()===base+'/write-ceiling'),apply.press('Enter')]);
    assert.equal((await read()).writeCeiling,'read-only');assert.equal((await prompts()).length,1);
  }finally{await other.close();}
  stage='send with verified native read-only settings';
  await page.keyboard.press('Escape');
  await button(page,'Send').click();
  await page.locator('.timeline').getByText('Synthetic Codex task complete.',{exact:true}).nth(1).waitFor();
  const executed=(await read()).turns.at(-1);
  assert.equal(executed.writeCeiling,'read-only');
  assert.equal(executed.configured.writeScope,'read-only');
  assert.equal(executed.configured.approval,'none');
  assert.equal((await prompts()).length,2);
  stage='switch to an Agent with an unverified file scope';
  await pickerTrigger(page,'model').and(page.locator(':enabled')).waitFor();
  await chooseWorkspaceModel(page,'antigravity','synthetic-gemini','high');
  await page.locator('.composer textarea').fill('Inspect this with the selected Agent.');
  const unavailable=page.getByText('This Agent cannot enforce the fixed local command limit.',{exact:true});await unavailable.waitFor();
  await page.reload();await unavailable.waitFor();
  assert.equal(await page.locator('.composer textarea').inputValue(),'Inspect this with the selected Agent.');
  assert.equal(await button(page,'Send').isDisabled(),true);
  await page.setViewportSize({width:390,height:850});
  await page.evaluate(()=>{localStorage.setItem('codex-web:locale:v1','zh-CN');window.dispatchEvent(new Event('locale-changed'));});
  await page.getByText('当前 Agent 无法落实已固定的本地命令上限。',{exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await page.screenshot({path:join(root,'mobile-zh-unavailable.png')});
  assert.equal((await prompts()).length,2);
  stage='explicitly remove the limit before sending the unchanged draft once';
  await page.evaluate(()=>{localStorage.setItem('codex-web:locale:v1','en');window.dispatchEvent(new Event('locale-changed'));});
  await limitSettings(page);await field(page).selectOption('inherit');
  assert.equal(await button(page,'Send').isDisabled(),true);
  const [removed]=await Promise.all([page.waitForResponse(response=>response.url()===base+'/write-ceiling'),apply.press('Enter')]);
  assert.equal(removed.status(),200,await removed.text());assert.equal((await prompts()).length,2);
  assert.equal(await page.locator('.composer textarea').inputValue(),'Inspect this with the selected Agent.');
  await page.keyboard.press('Escape');
  await button(page,'Send').click();await page.locator('.timeline').getByText('Synthetic ACP task complete.',{exact:true}).waitFor();
  assert.equal((await prompts()).length,3);assert.deepEqual(errors,[]);
  const result={path,verifiedScope:executed.configured.writeScope,verifiedApproval:executed.configured.approval,blockedDispatches:0,totalPrompts:3};
  await writeFile(join(root,'result.json'),JSON.stringify(result));console.log(JSON.stringify({...result,output:root}));
}catch(error){await page?.screenshot({path:join(root,'failure.png')}).catch(()=>{});console.error('Write ceiling at '+stage,error);throw error;}
finally{await browser?.close();try{await app.close();}finally{await runtime.close();}}
