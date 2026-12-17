// npm run build, then node tests/foreground-agent-registry.browser.mjs
import assert from 'node:assert/strict';
import {chooseWorkspaceModel,openWorkspaceModels,pickerTrigger} from './fixtures/workspace-picker.mjs';
import {mkdir,mkdtemp,readFile,realpath,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {Runtime} from '../src/codex/runtime.ts';
import {Projects} from '../src/projects.ts';
import {buildServer} from '../src/server/app.ts';
import {initializeAuth} from '../src/server/auth.ts';

const output=resolve('.local/qa-temp/foreground-agent-registry');
await mkdir(output,{recursive:true});
const root=await realpath(await mkdtemp(join(output,'web-')));
const dataDir=join(root,'web'),native=join(root,'native'),workRoot=join(root,'work'),work=join(workRoot,'Kite project');
const journal=join(root,'kite.jsonl'),nativeLog=join(root,'codex.jsonl');
const fixture=name=>fileURLToPath(new URL('./fixtures/'+name,import.meta.url));
const replayTest=process.argv.includes('--replay');
const port=Number(process.env.FOREGROUND_AGENT_BROWSER_PORT??49594),origin='http://127.0.0.1:'+port;
const password='synthetic-foreground-passphrase';
await Promise.all([mkdir(work,{recursive:true}),mkdir(native),mkdir(dataDir),writeFile(journal,''),writeFile(nativeLog,'')]);
await initializeAuth(dataDir,password);
await writeFile(join(dataDir,'foreground-agents.json'),JSON.stringify({agents:[
  {id:'paper-kite',label:'Paper Kite',command:process.execPath,args:[fixture(replayTest?'foreground-acp-replay-peer.mjs':'foreground-acp-peer.mjs'),journal]},
  {id:'unavailable-kite',label:'Unavailable Kite',command:join(root,'missing.exe'),args:[]},
]}));
const readWire=async file=>(await readFile(file,'utf8')).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));
const projects=new Projects(workRoot),project=(await projects.list())[0];
const errors=[];
let app,browser,page,stage='start';
async function start(){
  const runtime=new Runtime({executable:process.execPath,args:[fixture('conversation-turn-peer.mjs'),'codex',nativeLog,'foreground-registry'],cwd:native,
    writerLease:async(_home,id)=>({released:async()=>(await readWire(nativeLog)).some(e=>e.method==='thread/unsubscribe'&&e.sessionId===id),close:async()=>{}}),
  });
  app=await buildServer({runtime,projects,dataDir,origin,distDir:resolve(process.env.CONVERSATION_WORKSPACE_DIST??'dist')});
  await app.listen({host:'127.0.0.1',port});
}
async function close(){
  await app?.close();
  app=undefined;
}
try{
  await start();
  const cdp=process.env.FOREGROUND_AGENT_OBSCURA_CDP;
  browser=cdp?await chromium.connectOverCDP(cdp):await chromium.launch({channel:'msedge',headless:true});
  const context=await browser.newContext({locale:'en-US',viewport:{width:1440,height:960}});
  page=await context.newPage();
  page.setDefaultTimeout(Number(process.env.FOREGROUND_AGENT_BROWSER_TIMEOUT??12000));
  page.on('pageerror',error=>errors.push(error.message));
  await page.addInitScript(()=>{if(!localStorage.getItem('codex-web:locale:v1'))localStorage.setItem('codex-web:locale:v1','en');});
  await page.goto(origin+'/settings?section=web');
  await page.locator('input[type=password]').fill(password);
  await page.locator('main.login form button').click();
  stage='registered agents in settings';
  const registries=page.getByRole('region',{name:'Foreground ACP agents'});
  await registries.getByText('Paper Kite',{exact:true}).waitFor();
  const unavailable=registries.getByText('Unavailable Kite',{exact:true}).locator('xpath=following-sibling::dd[1]');
  await unavailable.waitFor();assert.ok((await unavailable.innerText()).trim());assert.notEqual(await unavailable.innerText(),'Launch files available');
  assert.equal((await readWire(journal)).length,0);
  await registries.scrollIntoViewIfNeeded();
  await page.screenshot({path:join(output,'desktop-en-settings.png')});
  stage='create a Paper Kite conversation';
  await page.getByRole('link',{name:/New task/}).first().click();
  const options=await openWorkspaceModels(page);
  assert.equal(await options.evaluate(element=>element.contains(document.activeElement)),true);
  await chooseWorkspaceModel(page,'paper-kite','fixture-model');
  await page.getByLabel('Project',{exact:true}).selectOption(project.id);
  await page.screenshot({path:join(output,'desktop-en-new-task.png')});
  await page.getByLabel('Task',{exact:true}).fill('你好');
  await page.getByRole('button',{name:/^Start task/}).click();
  const kiteReply=page.getByText('你好，来自 Paper Kite。',{exact:true});
  await kiteReply.waitFor();
  const path=new URL(page.url()).pathname;
  assert.match(path,/^\/conversations\/[a-f0-9-]{36}$/);
  const timeline=async()=>{
    const response=await context.request.get(origin+'/api'+path+'/timeline');
    assert.equal(response.status(),200,await response.text());
    return response.json();
  };
  assert.equal((await timeline()).projectId,project.id);
  stage='switch to Codex from the same conversation';
  await chooseWorkspaceModel(page,'codex');
  const composer=page.getByRole('textbox',{name:'Continue this conversation'});
  await composer.fill('你好');
  await page.getByRole('button',{name:'Send',exact:true}).click();
  await page.getByText('你好，来自 Codex。',{exact:true}).waitFor();
  const before=(await timeline()).bindings;
  assert.equal(before.length,2);
  assert.equal(new URL(page.url()).pathname,path);
  stage='restart and return to the original handle in Chinese';
  if(replayTest)await writeFile(journal+'.native-update','SYNTHETIC-EXTERNAL-CONSTRAINT from the original client');
  await close();
  await start();
  await page.evaluate(()=>localStorage.setItem('codex-web:locale:v1','zh-CN'));
  await page.setViewportSize({width:390,height:844});
  await page.reload();
  await kiteReply.waitFor();
  await chooseWorkspaceModel(page,'paper-kite','fixture-model');
  await page.waitForFunction(()=>document.activeElement?.matches('[data-next-turn-trigger="model"]:focus-visible'));
  assert.match(await pickerTrigger(page,'model').innerText(),/fixture/i);
  await page.getByRole('textbox',{name:'继续这个会话'}).fill('你好');
  await page.getByRole('button',{name:'发送',exact:true}).click();
  await kiteReply.nth(1).waitFor();
  const after=await timeline();
  assert.deepEqual(after.bindings,before);
  assert.equal(new URL(page.url()).pathname,path);
  await kiteReply.nth(1).scrollIntoViewIfNeeded();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await page.screenshot({path:join(output,'mobile-zh-conversation.png')});
  if(replayTest){
    stage='send with an optional replay gap';
    await chooseWorkspaceModel(page,'codex');
    const input=page.getByRole('textbox',{name:'继续这个会话'}),sendZh=page.getByRole('button',{name:'发送',exact:true});
    await input.fill('你好');
    assert.equal(await page.locator('.handoff-scope').count(),0);
    assert.equal(await sendZh.isEnabled(),true);
    await sendZh.focus();
    await page.screenshot({path:join(root,'mobile-zh-replay-gap.png')});
    await page.setViewportSize({width:1440,height:960});
    await page.evaluate(()=>{localStorage.setItem('codex-web:locale:v1','en');window.dispatchEvent(new Event('locale-changed'));});
    await page.getByRole('button',{name:'Send',exact:true}).focus();
    await page.screenshot({path:join(root,'desktop-en-replay-gap.png')});
    const accepted=page.waitForResponse(response=>new URL(response.url()).pathname==='/api'+path+'/messages');
    await page.getByRole('button',{name:'Send',exact:true}).click();
    const saved=await accepted;assert.equal(saved.status(),200,await saved.text());
    assert.equal(saved.request().postDataJSON().handoffDigest,undefined);
    await page.getByText('你好，来自 Codex。',{exact:true}).nth(1).waitFor();
    const receipt=(await timeline()).turns.at(-1).handoff;
    assert.equal(receipt.acpReplayGaps[0].fragments.length,2);
    const codexSends=(await readWire(nativeLog)).filter(item=>item.method==='turn/start');
    assert.equal(codexSends.length,2);assert.doesNotMatch(codexSends[1].prompt,/SYNTHETIC-EXTERNAL/);
    await page.reload();
    await page.getByText('你好，来自 Codex。',{exact:true}).nth(1).waitFor();
    assert.deepEqual((await timeline()).turns.at(-1).handoff.acpReplayGaps,receipt.acpReplayGaps);
    await writeFile(join(root,'replay-result.json'),JSON.stringify({receipt:receipt.acpReplayGaps,sends:codexSends.length,errors},null,2));
    await page.evaluate(()=>localStorage.setItem('codex-web:locale:v1','zh-CN'));
    await page.setViewportSize({width:390,height:844});
  }
  await page.goto(origin+'/settings?section=web');
  const narrowRegistry=page.getByRole('region',{name:'前台 ACP Agent'});
  await narrowRegistry.getByText('Paper Kite',{exact:true}).waitFor();
  await narrowRegistry.scrollIntoViewIfNeeded();
  await page.screenshot({path:join(output,'mobile-zh-settings.png')});
  const events=await readWire(journal);
  assert.equal(events.filter(event=>event.method==='session/prompt').length,2);
  assert.ok(events.some(event=>event.method==='session/load'&&event.params.sessionId===before[0].nativeSessionId));
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({path,project:after.projectId,bindings:after.bindings.map(x=>x.agentId),turns:after.turns.map(x=>x.status),output}));
}catch(error){
  console.error(stage,error);
  await page?.screenshot({path:join(output,'failure.png')}).catch(()=>{});
  throw error;
}finally{
  try{await browser?.close();}finally{await close();}
}
