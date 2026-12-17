// Build the Web client first. Both command-line peers below use synthetic data.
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
import {chooseWorkspaceModel} from './fixtures/workspace-picker.mjs';

const output=resolve('.local/qa-temp/turn-recovery');
await mkdir(output,{recursive:true});
const root=await realpath(await mkdtemp(join(output,'web-')));
const native=join(root,'native'),workRoot=join(root,'work'),project=join(workRoot,'project'),dataDir=join(root,'web');
const journal=join(root,'wire.jsonl'),peer=fileURLToPath(new URL('./fixtures/conversation-turn-peer.mjs',import.meta.url));
await Promise.all([mkdir(native),mkdir(project,{recursive:true}),writeFile(journal,'')]);
execFileSync('git',['init','--quiet'],{cwd:project});
const wire=async()=>(await readFile(journal,'utf8')).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));
const prompts=async()=>(await wire()).filter(entry=>entry.method==='session/prompt'||entry.method==='turn/start');
const port=Number(process.env.RECOVERY_BROWSER_PORT??49592),origin='http://127.0.0.1:'+port;
const password='isolated-turn-recovery-password';
await initializeAuth(dataDir,password);
const start=async(nativeScenario='project-memory')=>{
  const runtime=new Runtime({executable:process.execPath,args:[peer,'codex',journal,nativeScenario],cwd:native,idleMs:60_000,
    writerLease:async(_home,id)=>({released:async()=>(await wire()).some(entry=>entry.method==='thread/unsubscribe'&&entry.sessionId===id),close:async()=>{}})});
  const open=(cwd,id,options)=>openAntigravityEditor(cwd,id,{...options,launch:()=>spawn(process.execPath,
    [peer,'antigravity',journal,'disconnect'],{cwd,stdio:'pipe',windowsHide:true,detached:process.platform!=='win32'})});
  const app=await buildServer({runtime,projects:new Projects(workRoot),dataDir,origin,distDir:resolve(process.env.CONVERSATION_WORKSPACE_DIST??'dist'),editorAgents:[
    {id:'codex',label:'Codex',view:'native',available:async()=>true,models:async()=>({models:[]})},
    {id:'antigravity',label:'Antigravity',view:'standard',
      openOwned:(cwd,id,beforeBind)=>open(cwd,id,{beforeBind}),
      conversation:legacy=>acpConversationDriver({agentId:'antigravity',...legacy,open}),available:async()=>true,open,async models(cwd){const editor=await open(cwd);try{return editor.catalog;}finally{await editor.disconnect();}}},
  ]});
  await app.listen({host:'127.0.0.1',port});
  return async()=>{try{await app.close();}finally{await runtime.close();}};
};
const button=(locator,name)=>locator.getByRole('button',{name,exact:true});
const form=(page)=>page.locator('.composer textarea');
const second='Verify the previous build and checksum; delivery may already have happened.';
const fresh='A distinct, unsent next instruction.';
let browser,page,close,stage='start';
try{
  close=await start();
  browser=await chromium.launch({channel:process.env.RECOVERY_BROWSER_CHANNEL??'msedge',headless:true});
  const context=await browser.newContext({locale:'en-US',viewport:{width:1440,height:960}});
  page=await context.newPage();page.setDefaultTimeout(15_000);
  const errors=[];page.on('pageerror',error=>errors.push(error.message));
  await page.goto(origin);await page.locator('input[type=password]').fill(password);await page.locator('main.login form button').click();
  await page.getByLabel('Project',{exact:true}).selectOption({label:'project'});
  await page.getByLabel('Task',{exact:true}).fill('Record the independent branch CODE-67F2.');
  await page.getByRole('button',{name:/^Start task/}).click();
  await page.locator('.timeline').getByText('Synthetic Codex task complete.',{exact:true}).waitFor();
  const path=new URL(page.url()).pathname,base=origin+'/api'+path;
  const read=async()=>{const response=await context.request.get(base+'/timeline');assert.equal(response.status(),200);return response.json();};
  await chooseWorkspaceModel(page,'antigravity','synthetic-gemini','high');
  await form(page).fill(second);
  const [sent]=await Promise.all([page.waitForResponse(response=>response.url()===base+'/messages'),button(page,'Send').click()]);
  const input=sent.request().postDataJSON();assert.equal(sent.status(),200);
  stage='show the uncertain turn in its own timeline entry';
  const stop=button(page,'Stop tracking this turn');
  await stop.waitFor();
  const old=(await read()).turns.at(-1);
  assert.equal(old.status,'unknown');assert.equal(old.deliveryState,'possibly-sent');
  await page.locator('.conversation-status-label').getByText('Target Antigravity · Outcome unconfirmed',{exact:true}).waitFor();
  await page.screenshot({path:join(root,'desktop-en-header-unconfirmed.png')});
  assert.equal(old.clientRequestId,input.clientRequestId);assert.equal((await prompts()).length,2);
  const other=await context.newPage();await other.goto(origin+path);
  await button(other,'Stop tracking this turn').waitFor();
  assert.equal(await form(other).inputValue(),'');
  stage='stop tracking when two tabs hold the same old receipt';
  await stop.focus();await stop.press('Enter');
  const verify=button(page,'Check writer release');
  await verify.waitFor();await verify.focus();await page.keyboard.press('Shift+Tab');await page.keyboard.press('Tab');
  assert.equal(await page.locator('.composer-bottom').getByText('Task in progress',{exact:true}).count(),0);
  assert.equal(await verify.evaluate(element=>element===document.activeElement&&element.matches(':focus-visible')),true);
  assert.equal(await form(page).inputValue(),'');assert.equal(await button(page,'Retry same turn').count(),0);
  assert.equal(await button(page,'Send').isDisabled(),true);
  await page.screenshot({path:join(root,'desktop-en-stopped.png')});
  await other.reload();await button(other,'Check writer release').waitFor();
  await form(other).fill(fresh);
  await other.reload();await button(other,'Check writer release').waitFor();
  assert.equal(await form(other).inputValue(),fresh);assert.equal(await form(page).inputValue(),'');
  const stopped=(await read()).turns.at(-1);
  assert.equal(stopped.recovery.tracking,'stopped');assert.equal(stopped.status,old.status);assert.equal(stopped.deliveryState,old.deliveryState);
  stage='replay the original key and restart the isolated service';
  const headers={origin,'x-csrf-token':await sent.request().headerValue('x-csrf-token')};
  const replay=await context.request.post(base+'/messages',{data:input,headers});
  assert.equal(replay.status(),200,await replay.text());
  assert.equal((await read()).turns.length,2);assert.equal((await prompts()).length,2);
  await other.close();await close();close=undefined;close=await start();
  await page.reload();await verify.waitFor();
  await form(page).fill(fresh);
  await page.setViewportSize({width:390,height:850});
  await page.evaluate(()=>{localStorage.setItem('codex-web:locale:v1','zh-CN');window.dispatchEvent(new Event('locale-changed'));});
  const zh=button(page,'核实写者释放');
  const [receipt]=await Promise.all([page.waitForResponse(response=>response.url()===base+'/recovery/verify-release'),zh.press('Enter')]);
  assert.equal(receipt.status(),200,await receipt.text());
  const checked=(await receipt.json()).turns.at(-1);
  assert.equal(checked.recovery.release.status,'unverified');
  assert.equal(checked.status,'unknown');
  await page.getByText('尚未证实旧写者已释放。',{exact:true}).waitFor();
  await page.locator('.conversation-status-label').getByText('目标 Antigravity · 结果待核实',{exact:true}).waitFor();
  assert.equal(await form(page).inputValue(),fresh);
  assert.equal(await button(page,'发送').isDisabled(),true);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  assert.ok(await zh.evaluate(element=>element.getBoundingClientRect().height>=44));
  await zh.scrollIntoViewIfNeeded();await page.screenshot({path:join(root,'mobile-zh-unverified.png')});
  assert.equal((await prompts()).length,2);

  stage='recover a Codex writer with independent native evidence';
  await close();close=undefined;close=await start('recover-unknown-codex');
  await page.evaluate(()=>{localStorage.setItem('codex-web:locale:v1','en');});
  await page.setViewportSize({width:1440,height:960});await page.goto(origin);
  await page.getByLabel('Project',{exact:true}).selectOption({label:'project'});
  const oldContext='Record CODE-67F2 and the independent branch. '+ '保留原始约束。'.repeat(1450);
  assert.ok(Buffer.byteLength(oldContext)>24*1024);
  await page.getByLabel('Task',{exact:true}).fill(oldContext);
  await page.getByRole('button',{name:/^Start task/}).click();
  await page.locator('.timeline').getByText('Synthetic Codex task complete.',{exact:true}).waitFor();
  const nativePath=new URL(page.url()).pathname;assert.notEqual(nativePath,path);
  const roundsUrl=origin+'/api'+nativePath;
  const seed=await (await context.request.get(roundsUrl+'/timeline')).json();
  const uncertainInput={agentId:'codex',model:'synthetic-codex',permissionMode:'ask',expectedVersion:seed.version,
    text:'RECOVERY_ORIGINAL_ONLY',clientRequestId:randomUUID()};
  const lost=await context.request.post(roundsUrl+'/messages',{data:uncertainInput,headers});
  assert.equal(lost.status(),200,await lost.text());await page.reload();await stop.waitFor();
  await stop.press('Enter');
  const [released]=await Promise.all([
    page.waitForResponse(response=>response.url()===roundsUrl+'/recovery/verify-release'),verify.press('Enter'),
  ]);
  assert.equal(released.status(),200,await released.text());
  const oldNative=(await released.json()).turns.at(-1);
  assert.equal(oldNative.recovery.release.status,'verified');
  assert.equal(oldNative.recovery.release.method,'codex-writer');
  assert.equal(oldNative.status,'unknown');assert.equal(oldNative.clientRequestId,uncertainInput.clientRequestId);
  await page.getByText('Release of the previous writer is verified. You can send a new request.',{exact:true}).waitFor();
  await page.reload();assert.equal((await prompts()).length,4);
  await form(page).fill('Read the current branch name as a new request.');
  const sendNew=button(page,'Send').and(page.locator(':enabled'));
  await sendNew.waitFor();
  assert.equal(await page.locator('.handoff-scope').count(),0);
  assert.equal((await prompts()).length,4);
  const [again]=await Promise.all([page.waitForResponse(response=>response.url()===roundsUrl+'/messages'),sendNew.click()]);
  assert.equal(again.status(),200,await again.text());
  assert.notEqual(again.request().postDataJSON().clientRequestId,uncertainInput.clientRequestId);
  const late=page.locator('.round-recovery details').filter({hasText:'Native result received later'});
  await late.locator('summary').press('Enter');
  await page.getByText('The original outcome was unknown when tracking stopped.',{exact:true}).waitFor();
  const final=await (await context.request.get(roundsUrl+'/timeline')).json();
  const original=final.turns.find(turn=>turn.id===oldNative.id),newTurn=final.turns.at(-1);
  assert.equal(original.status,'unknown');assert.equal(original.recovery.lateEvidence.status,'completed');
  assert.ok(original.recovery.lateEvidence.reply);await late.getByText(original.recovery.lateEvidence.reply,{exact:true}).waitFor();
  assert.equal(newTurn.status,'completed');assert.notEqual(newTurn.bindingId,original.bindingId);
  assert.equal(newTurn.text,'Read the current branch name as a new request.');
  const messages=await prompts();assert.equal(messages.length,5);
  assert.notEqual(messages.at(-2).sessionId,messages.at(-1).sessionId);
  assert.equal(messages.at(-1).prompt.includes('RECOVERY_ORIGINAL_ONLY'),false);
  await late.scrollIntoViewIfNeeded();await page.screenshot({path:join(root,'desktop-en-late-result.png')});
  assert.deepEqual(errors,[]);
  const result={path,nativePath,output:root,promptCount:5,unproved:checked.recovery.release.status,
    verified:oldNative.recovery.release.method,late:original.recovery.lateEvidence.status,freshBinding:newTurn.bindingId!==original.bindingId};
  await writeFile(join(root,'result.json'),JSON.stringify(result));console.log(JSON.stringify(result));
}catch(error){
  await page?.screenshot({path:join(root,'failure.png')}).catch(()=>{});
  console.error('Conversation recovery at '+stage,error);throw error;
}finally{await browser?.close();await close?.();}
