// Build with npm run build, then run node tests/provider-continuity.browser.mjs.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,realpath,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium} from 'playwright';
import {Runtime} from '../src/codex/runtime.ts';
import {openAntigravityEditor} from '../src/adapters/antigravity/interactive.ts';
import {acpConversationDriver} from '../src/adapters/antigravity/conversation-driver.ts';
import {Projects} from '../src/projects.ts';
import {buildServer} from '../src/server/app.ts';
import {initializeAuth} from '../src/server/auth.ts';
import {chooseWorkspaceModel,pickerTrigger} from './fixtures/workspace-picker.mjs';

const output=resolve('.local/qa-temp/provider-continuity');
await mkdir(output,{recursive:true});
const root=await realpath(await mkdtemp(join(output,'web-')));
const native=join(root,'native'),workRoot=join(root,'work'),dataDir=join(root,'web');
const journal=join(root,'wire.jsonl'),fixture=join(root,'catalog-mode'),nativeWire=join(root,'codex-wire.jsonl');
await Promise.all([mkdir(native),mkdir(workRoot),writeFile(journal,''),writeFile(nativeWire,'')]);
const peer=fileURLToPath(new URL('./fixtures/provider-continuity-peer.mjs',import.meta.url));
const codexPeer=fileURLToPath(new URL('./fixtures/conversation-turn-peer.mjs',import.meta.url));
const port=Number(process.env.PROVIDER_BROWSER_PORT??49589),origin='http://127.0.0.1:'+port;
const password='isolated-provider-continuity-password';
await initializeAuth(dataDir,password);
const open=(cwd,id,options)=>openAntigravityEditor(cwd,id,{...options,launch:()=>spawn(process.execPath,
  [peer,journal,fixture],{cwd,stdio:'pipe',windowsHide:true,detached:process.platform!=='win32'})});
let app,runtime,browser,page,stage='start an original conversation';
const button=(container,name)=>container.getByRole('button',{name,exact:true});
const shot=(page,name)=>page.screenshot({path:join(root,name+'.png')});
const wire=async()=>(await readFile(journal,'utf8')).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));
const prompts=async()=>(await wire()).filter(entry=>entry.method==='session/prompt');
const errors=[];
async function close(){
  try{await app?.close();}
  finally{await runtime?.close();app=undefined;runtime=undefined;}
}
async function start(mode){
  await close();
  await writeFile(fixture,mode);
  runtime=new Runtime({executable:process.execPath,args:[codexPeer,'codex',nativeWire,'permission'],cwd:native});
  app=await buildServer({runtime,projects:new Projects(workRoot),dataDir,origin,distDir:resolve(process.env.CONVERSATION_WORKSPACE_DIST??'dist'),editorAgents:[
    {id:'codex',label:'Codex',view:'native',available:async()=>true,models:async()=>({models:[]})},
    {id:'antigravity',label:'Antigravity',view:'standard',available:async()=>true,open,
      openOwned:(cwd,id,beforeBind)=>open(cwd,id,{beforeBind}),
      conversation:legacy=>acpConversationDriver({agentId:'antigravity',...legacy,open}),
      async models(cwd){const editor=await open(cwd);try{return editor.catalog;}finally{await editor.disconnect();}}},
  ]});
  await app.listen({host:'127.0.0.1',port});
}
try{
  await start('old');
  browser=await chromium.launch({channel:process.env.PROVIDER_BROWSER_CHANNEL??'msedge',headless:true});
  const context=await browser.newContext({viewport:{width:1440,height:960}});
  page=await context.newPage();page.setDefaultTimeout(15_000);
  page.on('pageerror',error=>errors.push(error.message));
  await page.addInitScript(()=>localStorage.setItem('codex-web:locale:v1','en'));
  await page.goto(origin);
  await page.locator('input[type=password]').fill(password);
  await page.locator('main.login form button').click();
  await chooseWorkspaceModel(page,'antigravity','synthetic-old','high');
  await page.getByLabel('Task',{exact:true}).fill('Original provider settings.');
  await page.getByRole('button',{name:/^Start task/}).click();
  await page.locator('.timeline').getByText('Provider receipt synthetic-old high',{exact:true}).waitFor();
  const path=new URL(page.url()).pathname,apiPath=origin+'/api'+path;
  assert.match(path,/^\/conversations\/[a-f0-9-]{36}$/);
  const identity=await (await context.request.get(apiPath)).json();
  const {csrfToken}=await (await context.request.get(origin+'/api/auth/session')).json();
  const headers={origin,'x-csrf-token':csrfToken};
  const timeline=async()=>(await context.request.get(apiPath+'/timeline')).json();
  const prompt='Keep this draft while reviewing the provider settings.';
  const composer=page.getByRole('textbox',{name:'Continue this conversation',exact:true});
  assert.equal((await prompts()).length,1);

  stage='show the retired model and block omission';
  await page.goto(origin+'/settings');
  await start('replaced');
  await page.goto(origin+path);
  await page.locator('.timeline').getByText('Provider receipt synthetic-old high',{exact:true}).waitFor();
  await composer.fill(prompt);
  await page.getByText(/The selected model “synthetic-old” is missing/).waitFor();
  assert.match(await pickerTrigger(page,'model').innerText(),/synthetic-old/);
  assert.equal(await button(page,'Send').isDisabled(),true);
  const input={agentId:'antigravity',permissionMode:'prompt',expectedVersion:(await timeline()).version,text:prompt};
  const tryPost=async(path,body)=>await context.request.post(path,{headers,data:body});
  const boundModels=origin+'/api'+identity.legacyUrl+'/models';
  assert.equal((await fetch(boundModels)).status,401);
  const foreignProof=await context.request.get(boundModels,{headers:{'X-Web-Conversation':randomUUID()}});
  assert.equal(foreignProof.status(),404,await foreignProof.text());
  const bypass=await tryPost(apiPath+'/messages',{...input,clientRequestId:randomUUID()});
  assert.equal(bypass.status(),409,await bypass.text());
  assert.equal((await bypass.json()).code,'CONVERSATION_MODEL_RESELECT');
  const oldWriter=await tryPost(origin+'/api'+identity.legacyUrl+'/messages',{text:prompt,clientRequestId:randomUUID()});
  assert.equal(oldWriter.status(),409,await oldWriter.text());
  assert.equal((await oldWriter.json()).code,'CONVERSATION_MODEL_RESELECT');
  assert.equal((await prompts()).length,1);
  await shot(page,'desktop-en-retired-model');

  stage='explicitly choose the new model and current effort default';
  const omittedEffort=await tryPost(apiPath+'/handoff/preview',{...input,model:'synthetic-new'});
  assert.equal(omittedEffort.status(),409,await omittedEffort.text());
  assert.equal((await omittedEffort.json()).code,'CONVERSATION_EFFORT_RESELECT');
  await chooseWorkspaceModel(page,'antigravity','synthetic-new','');
  assert.equal(await composer.inputValue(),prompt);
  assert.equal((await prompts()).length,1);
  await button(page,'Send').click();
  await page.locator('.timeline').getByText('Provider receipt synthetic-new low',{exact:true}).waitFor();
  const sent=await prompts();
  assert.equal(sent.length,2);
  assert.deepEqual(sent.map(({sessionId,model,effort})=>[sessionId,model,effort]),[
    ['provider-continuity-acp','synthetic-old','high'],['provider-continuity-acp','synthetic-new','low'],
  ]);
  assert.equal(sent[1].text,prompt);

  stage='show reasoning-only loss at 390px without dispatch';
  await page.goto(origin+'/settings');
  await start('effort');
  await page.setViewportSize({width:390,height:850});
  await page.goto(origin+path);
  await page.evaluate(()=>{localStorage.setItem('codex-web:locale:v1','zh-CN');window.dispatchEvent(new Event('locale-changed'));});
  await page.locator('.composer textarea').fill('保留这条草稿');
  await page.getByText(/不支持已选的推理强度.*low/).waitFor();
  assert.equal(await button(page,'发送').isDisabled(),true);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  assert.equal((await prompts()).length,2);
  await shot(page,'mobile-zh-retired-effort');
  await chooseWorkspaceModel(page,'antigravity','synthetic-new','medium');
  assert.equal(await page.locator('.composer textarea').inputValue(),'保留这条草稿');
  const second={...input,model:'synthetic-new',effort:'medium',expectedVersion:(await timeline()).version,text:'保留这条草稿'};
  const freshPreview=await tryPost(apiPath+'/handoff/preview',second);
  assert.equal(freshPreview.status(),200,await freshPreview.text());
  assert.equal(await freshPreview.json(),null);
  assert.equal((await prompts()).length,2);
  const clientRequestId=randomUUID();
  const accepted=await tryPost(apiPath+'/messages',{...second,clientRequestId});
  assert.equal(accepted.status(),200,await accepted.text());
  let confirmed;
  for(let attempt=0;attempt<100;attempt++){
    confirmed=(await timeline()).turns.find(turn=>turn.clientRequestId===clientRequestId);
    if(confirmed?.status==='completed')break;
    await delay(40);
  }
  assert.equal(confirmed?.status,'completed',JSON.stringify(confirmed));
  assert.equal(confirmed.nativeSessionId,'provider-continuity-acp');
  assert.equal(confirmed.requested.effort,'medium');
  assert.equal(confirmed.configured.effort,'medium');
  assert.equal(confirmed.actual,undefined);
  assert.equal(confirmed.routedModel,undefined);
  assert.equal((await prompts()).length,3);
  const resumes=(await wire()).filter(entry=>entry.method==='session/resume').length;
  const managedCatalog=await context.request.get(boundModels,{headers:{'X-Web-Conversation':path.split('/').at(-1)}});
  assert.equal(managedCatalog.status(),200,await managedCatalog.text());
  assert.equal((await managedCatalog.json()).defaultEffort,'medium');
  assert.equal((await wire()).filter(entry=>entry.method==='session/resume').length,resumes);
  stage='replace the retired model with a model that does not report reasoning choices';
  await page.goto(origin+'/settings');
  await start('no-effort');
  await page.goto(origin+path);
  await page.evaluate(()=>{localStorage.setItem('codex-web:locale:v1','zh-CN');window.dispatchEvent(new Event('locale-changed'));});
  await page.getByRole('textbox',{name:'继续这个会话'}).fill('选择未提供推理档位的模型。');
  await page.getByText(/已选模型「synthetic-new」不在当前列表中/).waitFor();
  await chooseWorkspaceModel(page,'antigravity','synthetic-without-effort');
  assert.equal(await pickerTrigger(page,'effort').isDisabled(),true);
  await button(page,'发送').click();
  await page.locator('.timeline').getByText('Provider receipt synthetic-without-effort undefined',{exact:true}).waitFor();
  assert.equal((await timeline()).turns.at(-1).requested.effort,'');
  assert.equal((await prompts()).length,4);
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({path,output:root,dispatches:4}));
}catch(error){
  console.error('Provider continuity at '+stage,page?.url(),error);
  await page?.screenshot({path:join(root,'failure.png')}).catch(()=>{});
  throw error;
}finally{
  await browser?.close();
  await close();
}
