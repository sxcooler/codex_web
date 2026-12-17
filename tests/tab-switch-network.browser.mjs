import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { Runtime } from '../src/codex/runtime.ts';
import { nativeEditorAgent } from '../src/adapters/editor-registry.ts';
import { Projects } from '../src/projects.ts';
import { buildServer } from '../src/server/app.ts';
import { initializeAuth } from '../src/server/auth.ts';
import { openWorkspaceModels,pickerDialog,pickerTrigger } from './fixtures/workspace-picker.mjs';

// Run after npm run build, on a desktop where the browser can activate native tabs.
const out=resolve('.local/tab-switch-network');
await mkdir(out,{recursive:true});
const run=await mkdtemp(join(out,'run-'));
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(check,note,timeout=15_000){
 const deadline=Date.now()+timeout;
 while(!await check()){
  assert.ok(Date.now()<deadline,note);
  await delay(25);
 }
}

const work=join(run,'work'),native=join(run,'native'),data=join(run,'web');
for(const directory of [work,native,data])await mkdir(directory);
const previewTitle='Warm tab file preview';
await writeFile(join(work,'tab-check.md'),`# ${previewTitle}\n\nThe preview stays open during a tab switch.`);
const password=randomUUID();
await initializeAuth(data,password);
const listener=createServer();
await new Promise(resolve=>listener.listen(0,'127.0.0.1',resolve));
const port=listener.address().port;
await new Promise(resolve=>listener.close(resolve));
const origin=`http://127.0.0.1:${port}`;
const runtime=new Runtime({executable:process.execPath,cwd:native,args:[fileURLToPath(new URL('./fixtures/runtime-server.mjs',import.meta.url)),'recovery-browser']});
const agyCatalogCalls=[];
const agyModel={id:'agy-fixture',label:'Fixture Antigravity',efforts:['low','high']};
const readAgy=()=>({models:[agyModel],defaultModel:agyModel.id,defaultEffort:'low'});
const app=await buildServer({dataDir:data,projects:new Projects(work),runtime,origin,distDir:resolve(process.env.CODEX_WEB_TEST_DIST_DIR??'dist'),editorAgents:[
 nativeEditorAgent(runtime),{id:'antigravity',label:'Antigravity',view:'standard',available:async()=>true,
  async discoverModels(){agyCatalogCalls.push('discovery');return readAgy();},
  async models(){agyCatalogCalls.push('session');return readAgy();},
  conversation:{inspect:async()=>({turns:[]}),release:async()=>true,
   open:async()=>{throw Error('The directory fixture must never open an ACP session');},
   run:async()=>{throw Error('The directory fixture must never send an ACP prompt');}},
 },
]});
const requests=[],connections=new Set(),errors=[],scenarios=[],runtimeChanges=[],bundles=new Set();
const isModelList=({method,path,query})=>method==='GET'&&(path.endsWith('/models')||path.endsWith('/capabilities'))&&
 !new URLSearchParams(query).has('model')&&new URLSearchParams(query).get('mode')!=='controls';
const transportRequests=rows=>rows.filter(({method,path})=>method!=='GET'||!['/api/agents','/api/conversation-attention'].includes(path));
function sessionTransport(rows,threadPath){
 const events=rows.find(({path})=>path===threadPath+'/events');
 const platformId=new URLSearchParams(events?.query).get('webConversation');
 const timelinePath=`/api/conversations/${platformId}/timeline`;
 const timeline=rows.filter(({path})=>path===timelinePath);
 assert.ok(timeline.length<=1);
 for(const read of timeline){
  assert.equal(read.method,'GET');
  assert.equal(read.mode,'passive');
  assert.equal(new URLSearchParams(read.query).get('window'),'latest');
 }
 return transportRequests(rows).filter(({path})=>path!==timelinePath);
}
const readNativeCalls=async()=>(await readFile(join(native,'rpc.jsonl'),'utf8').catch(error=>{if(error.code!=='ENOENT')throw error;return '';}))
 .trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));
const catalogCounts=async()=>({codex:(await readNativeCalls()).filter(call=>call.method==='model/list').length,agy:agyCatalogCalls.length});
runtime.on('change',change=>runtimeChanges.push({kind:change.kind,id:change.id,time:Date.now()}));
app.addHook('onRequest',async(request,reply)=>{
 const url=new URL(request.url,origin);
 if(!url.pathname.startsWith('/api/'))return;
 requests.push({method:request.method,path:url.pathname,query:url.search,mode:request.headers['x-codex-read-mode'],time:Date.now()});
 if(!url.pathname.endsWith('/events'))return;
 connections.add(reply.raw);
 reply.raw.on('close',()=>connections.delete(reply.raw));
});
await app.listen({host:'127.0.0.1',port});

// Connect without Playwright's focus emulation so tab activation changes document.visibilityState.
const profile=join(run,'browser');
const executable=process.env.CODEX_WEB_TEST_BROWSER??(process.platform==='win32'
 ?join(process.env['ProgramFiles(x86)']??'C:/Program Files (x86)','Microsoft/Edge/Application/msedge.exe')
 :chromium.executablePath());
const displayArgs=process.env.CODEX_WEB_TEST_HEADLESS==='1'?['--headless=new']:[];
const child=spawn(executable,[...displayArgs,`--user-data-dir=${profile}`,'--remote-debugging-address=127.0.0.1','--remote-debugging-port=0','--no-first-run','--no-default-browser-check','--disable-sync','--disable-extensions','--disable-background-networking','--disable-backgrounding-occluded-windows','--disable-features=CalculateNativeWinOcclusion','--no-proxy-server','--window-size=1560,1000','about:blank'],{windowsHide:true,stdio:'ignore'});
let browser,page,launchError;
child.on('error',error=>{launchError=error;});
try{
 let debuggingPort='';
 await until(async()=>{
  if(launchError)throw launchError;
  assert.equal(child.exitCode,null,'Dedicated browser must remain open');
  debuggingPort=(await readFile(join(profile,'DevToolsActivePort'),'utf8').catch(()=>'')).split(/\r?\n/,1)[0];
  return /^\d+$/.test(debuggingPort);
 },'Dedicated browser did not expose a local debugging port');
 browser=await chromium.connectOverCDP(`http://127.0.0.1:${debuggingPort}`,{noDefaults:true});
 const context=browser.contexts()[0];page=context.pages()[0];
 page.on('pageerror',error=>errors.push(error.message));
 page.on('request',request=>{
  const path=new URL(request.url()).pathname;
  if(/^\/assets\/index-.*\.js$/.test(path))bundles.add(path);
 });
 await page.addInitScript(()=>{
  localStorage.setItem('codex-web:locale:v1','en');
  window.listSignals=[];
  window.addEventListener('shared-state',event=>{
   if(event.detail.kind==='sessions')window.listSignals.push({...event.detail.value,time:Date.now()});
  });
 });
 await page.goto(origin);
 await page.locator('.login input').fill(password);
 await page.locator('.login button.primary').click();
 await page.locator('.home textarea').waitFor();
 const {threadId,csrfToken}=await page.evaluate(async()=>{
  const auth=await fetch('/api/auth/session').then(response=>response.json());
  const response=await fetch('/api/sessions',{method:'POST',headers:{'content-type':'application/json','x-csrf-token':auth.csrfToken},body:JSON.stringify({clientRequestId:crypto.randomUUID(),nativeProjectId:null})});
  const result=await response.json();
  if(!response.ok||!result.threadId)throw new Error(`Idle thread setup failed (${response.status})`);
  return {threadId:result.threadId,csrfToken:auth.csrfToken};
 });
 const threadPath=`/api/sessions/${threadId}`;
 const popup=context.waitForEvent('page');
 await page.evaluate(()=>{window.open('about:blank','_blank');});
 const other=await popup;
 await page.bringToFront();

 for(const [name,route,width] of [['home','/',1440],['home-narrow','/',390],['session',`/sessions/${threadId}`,1440]]){
  const entryStart=requests.length,entryCalls=await catalogCounts();
  await page.setViewportSize({width,height:width===390?844:960});
  await page.goto(origin+route);
  const toggle=page.locator('[data-panel-toggle="right"]');
  await until(()=>toggle.isEnabled(),'File scope verified');
  if(await toggle.getAttribute('aria-expanded')!=='true')await toggle.click();
  const panel=page.locator('#right-sidebar');
  await panel.getByRole('treeitem',{name:'tab-check.md',exact:true}).click();
  await panel.getByRole('heading',{name:previewTitle,exact:true}).waitFor();
  if(route!=='/')await page.locator('.connection.online').waitFor();
  await until(()=>connections.size>0&&Date.now()-requests.at(-1).time>650,'Initial API work settles before tab switching');
  const initial=requests.slice(entryStart).filter(isModelList),initialCalls=await catalogCounts();
  if(route==='/'){
   assert.deepEqual(initial.map(({path,query})=>path+query).sort(),['/api/agents/antigravity/models?mode=discovery','/api/models']);
   assert.equal(initialCalls.agy-entryCalls.agy,1);
   assert.ok(initialCalls.codex-entryCalls.codex<=1,'Each home visit asks the native host for at most one catalog');
  }else{
   assert.deepEqual(initial,[]);
   assert.deepEqual(initialCalls,entryCalls);
  }
  await page.evaluate(title=>{
   window.tabSwitch={transitions:[],frames:[]};
   document.addEventListener('visibilitychange',event=>{
    if(event.isTrusted)window.tabSwitch.transitions.push(document.visibilityState);
   });
   const record=()=>{
    const prompt=document.querySelector('.home textarea,.composer textarea')?.getBoundingClientRect();
    const preview=[...document.querySelectorAll('#right-sidebar h1')].some(heading=>heading.textContent===title&&heading.getClientRects().length>0);
    const divider=document.querySelector('.pane-right')?.getBoundingClientRect();
    window.tabSwitch.frames.push({preview,drawer:document.querySelector('.shell').dataset.drawer,geometry:[prompt?.left??null,prompt?.top??null,prompt?.width??null,divider?.left??null],overflow:document.documentElement.scrollWidth>innerWidth});
    if(!window.tabSwitch.done)requestAnimationFrame(record);
   };
   record();
  },previewTitle);
  await page.screenshot({path:join(run,`${name}-before.png`)});
  const start=requests.length;
  await other.bringToFront();
  await until(async()=>connections.size===0&&await page.evaluate(()=>document.visibilityState==='hidden'),'Native tab switch hides the page and closes SSE');
  const hidden=requests.slice(start);
  await page.bringToFront();
  await until(async()=>connections.size>0&&await page.evaluate(()=>document.visibilityState==='visible'),'Native tab switch reconnects SSE');
  await delay(850);
  const visible=requests.slice(start+hidden.length);
  const state=await page.evaluate(()=>{window.tabSwitch.done=true;return window.tabSwitch;});
  const after=join(run,`${name}-after.png`);
  await page.screenshot({path:after});
  const resumedCalls=await catalogCounts();
  scenarios.push({name,width,initial,entryCalls,initialCalls,resumedCalls,hidden,visible,state,after});
  assert.deepEqual(hidden,[],`${name} issues no API requests while hidden`);
  const resumedTransport=route==='/'?transportRequests(visible):sessionTransport(visible,threadPath);
  assert.deepEqual(resumedTransport.map(({method,path})=>`${method} ${path}`),[`GET ${route==='/'?'/api/state/events':threadPath+'/events'}`],`${name} resumes the matching SSE connection`);
  assert.deepEqual(resumedCalls,initialCalls,`${name} resuming a tab does not enumerate either provider`);
  if(route!=='/')assert.match(new URLSearchParams(resumedTransport[0].query).get('cursor'),/^[\w-]+:\d+$/);
  assert.deepEqual(state.transitions,['hidden','visible']);
  assert.ok(state.frames.length>2);
  const first=state.frames[0];
  for(const frame of state.frames){
   assert.equal(frame.preview,true,`${name} keeps the file preview mounted`);
   assert.equal(frame.drawer,first.drawer);
   assert.equal(frame.overflow,false);
   for(const [index,position] of frame.geometry.entries()){
    if(first.geometry[index]===null)assert.equal(position,null);
    else assert.ok(Math.abs(first.geometry[index]-position)<=1,`${name} preserves layout at geometry index ${index}`);
   }
  }
  assert.equal(connections.size,1);
  if(width===390){
   await page.keyboard.press('Escape');
   await until(()=>toggle.evaluate(button=>button===document.activeElement&&button.matches(':focus-visible')),'Escape returns visible focus to the file drawer toggle');
   await page.screenshot({path:join(run,'home-narrow-keyboard.png')});
  }
  if(route!=='/'){
   await other.bringToFront();
   await until(async()=>connections.size===0&&await page.evaluate(()=>document.visibilityState==='hidden'),'Session hides before the external update');
   const mark=requests.length;
   const metadata=await context.request.post(origin+threadPath+'/metadata',{headers:{origin,'x-csrf-token':csrfToken},data:{favorite:true}});
   assert.ok(metadata.ok());
   await page.bringToFront();
   await page.locator('.recent-row .session-link').filter({hasText:'★'}).waitFor();
   await delay(250);
   const invalidation=requests.slice(mark);
   scenarios.push({name:'session-list-invalidation',requests:invalidation,signals:await page.evaluate(time=>window.listSignals.filter(signal=>signal.time>=time),requests[mark].time)});
   assert.deepEqual(sessionTransport(invalidation,threadPath).map(({method,path})=>`${method} ${path}`),[`POST ${threadPath}/metadata`,`GET ${threadPath}/events`,'GET /api/sessions']);
   assert.equal(invalidation.find(({path})=>path==='/api/sessions')?.mode,'passive');
   await panel.getByRole('heading',{name:previewTitle,exact:true}).waitFor();
   const beforeOptions=requests.length,beforeOptionsCalls=await catalogCounts();
   await pickerTrigger(page,'permission').press('Enter');
   await pickerDialog(page).locator('.next-turn-permissions').waitFor();
   await page.keyboard.press('Escape');
   if(await pickerTrigger(page,'effort').isEnabled()){
    await pickerTrigger(page,'effort').press('Enter');
    await pickerDialog(page).locator('.next-turn-efforts').waitFor();
    await page.keyboard.press('Escape');
   }
   assert.deepEqual(requests.slice(beforeOptions).filter(isModelList),[]);
   assert.deepEqual(await catalogCounts(),beforeOptionsCalls);
   const list=await openWorkspaceModels(page);
   await list.locator('[data-model="fixture"]').waitFor();
   await list.locator('[data-model="agy-fixture"]').waitFor();
   const opened=requests.slice(beforeOptions).filter(isModelList),openedCalls=await catalogCounts();
   assert.equal(opened.filter(({path})=>path==='/api/models').length,1);
   assert.equal(opened.filter(({query})=>query.includes('agentId=antigravity')&&query.includes('mode=discovery')).length,1);
   assert.equal(openedCalls.agy-beforeOptionsCalls.agy,1);
   assert.ok(openedCalls.codex-beforeOptionsCalls.codex<=1);
   scenarios.push({name:'session-model-menu',opened,beforeOptionsCalls,openedCalls});
   await page.screenshot({path:join(run,'session-model-menu.png')});
   await page.keyboard.press('Escape');
  }
 }
 const input=page.locator('.composer textarea');
 const abort=page.getByRole('button',{name:'Abort',exact:true});
 const send=page.getByRole('button',{name:'Send',exact:true});
 const stopIdleNative=()=>until(async()=>{
  const result=await runtime.reclaim('manual');
  return ['alreadyStopped','stopped'].includes(result.outcome);
 },'The idle fixture native process exits');
 await other.bringToFront();
 await until(()=>connections.size===0,'No viewers before idle reclaim');
 await stopIdleNative();
 const beforeReturn=requests.length;
 await page.bringToFront();
 await input.fill('hold');
 await send.click();
 await until(()=>abort.isVisible(),'One send after native idle reclaim starts a turn');
 const waiting=page.locator('.turn-messages .turn-progress[role="status"]');
 await waiting.filter({hasText:'Task started. Waiting for Codex output…'}).waitFor();
 await page.screenshot({path:join(run,'waiting-for-output-en.png')});
 // Exercise a second locale and a narrow viewport on this same running turn.
 await page.setViewportSize({width:390,height:844});
 await page.evaluate(()=>{localStorage.setItem('codex-web:locale:v1','zh-CN');window.dispatchEvent(new Event('locale-changed'));});
 await waiting.filter({hasText:'任务已开始，等待 Codex 输出…'}).waitFor();
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
 await page.screenshot({path:join(run,'waiting-for-output-zh-narrow.png')});
 await page.evaluate(()=>{localStorage.setItem('codex-web:locale:v1','en');window.dispatchEvent(new Event('locale-changed'));});
 await page.setViewportSize({width:1440,height:960});
 await until(()=>requests.some((r,i)=>i>=beforeReturn&&r.path===threadPath+'/status')&&Date.now()-requests.at(-1).time>450,'The post-send read settles before leaving');
 assert.deepEqual(requests.slice(beforeReturn).filter(isModelList),[],'Sending and generating without a model change make no display catalog request');
 await other.bringToFront();
 await until(()=>connections.size===0,'The active turn is no longer watched');
 const answer='Reply generated while this tab was away. '.repeat(6).trim();
 await runtime.call('fixture/complete',{threadId,answer});
 await stopIdleNative();
 const mark=requests.length;
 await page.bringToFront();
 try{
  await until(async()=>await page.getByText(answer,{exact:true}).isVisible()&&await send.isVisible()&&!await abort.isVisible(),'A missed final answer and the Send button recover together after native shutdown');
  assert.equal(await waiting.count(),0,'Completion removes waiting feedback from history');
 }finally{
  scenarios.push({name:'missed-answer-after-idle',requests:requests.slice(mark)});
  await page.screenshot({path:join(run,'missed-answer-after-idle.png')});
 }
 assert.deepEqual(requests.slice(mark).filter(r=>r.path===threadPath).map(r=>r.mode??'foreground'),['foreground'],'Only a confirmed session replay gap wakes the native reader once');
 const secondSend=requests.length;
 await other.bringToFront();
 await until(()=>connections.size===0,'No live connection before the second send');
 await page.bringToFront();
 await input.fill('hold');
 await send.click();
 await until(async()=>await abort.isVisible()&&connections.size===1&&requests.slice(secondSend).some(r=>r.path===threadPath+'/status')&&Date.now()-requests.at(-1).time>500,'The returned page has accepted the next turn');
 const silent=[...connections][0],write=silent.write;
 // Simulate a proxy that stops forwarding bytes without closing the browser socket.
 silent.write=()=>true;
 const secondAnswer='Back online.';
 const cursorBeforeLoss=runtimeChanges.at(-1).id;
 const silentSince=Date.now(),beforeSilence=requests.length;
 try{
  await runtime.call('fixture/complete',{threadId,answer:secondAnswer});
  const replay=runtime.replay(threadId,cursorBeforeLoss);
  assert.equal(replay.reset,false,'This silent-stream case retains all events for the turn');
  assert.ok(replay.events.some(event=>event.patch.turn?.status==='completed'));
  await until(async()=>await page.getByText(secondAnswer,{exact:true}).isVisible()&&await send.isVisible()&&!await abort.isVisible(),'The same open page displays the answer and clears active controls after a silent transport',60_000);
 }finally{
  silent.write=write;
  scenarios.push({name:'silent-stream-after-send',elapsedMs:Date.now()-silentSince,requests:requests.slice(beforeSilence)});
  await page.screenshot({path:join(run,'silent-stream-after-send.png')});
 }
 assert.equal(requests.slice(beforeSilence).filter(r=>r.path===threadPath+'/events').length,1);
 assert.equal(requests.slice(beforeSilence).filter(r=>r.path===threadPath||r.path===threadPath+'/status').length,0,'Retained events restore the running turn without a REST probe');
 assert.equal(requests.slice(beforeReturn).filter(r=>r.method==='POST'&&r.path===threadPath+'/messages').length,2);
 const nativeCalls=await readNativeCalls();
 assert.equal(nativeCalls.filter(r=>r.threadId===threadId&&r.method==='turn/start').length,2);
 assert.equal(nativeCalls.filter(r=>r.threadId===threadId&&['turn/steer','turn/interrupt'].includes(r.method)).length,0);
 const old=await runtime.send(threadId,{text:'hold',clientRequestId:randomUUID()});
 await until(async()=>await page.locator(`[data-turn-id="${old.turnId}"] .turn-progress`).isVisible()&&await abort.isEnabled()&&connections.size===1,'The original turn is displayed');
 const stale=[...connections][0],forward=stale.write;
 stale.write=()=>true;
 try{
  await runtime.call('fixture/complete',{threadId,answer:'First device finished.'});
  const next=await runtime.send(threadId,{text:'hold',clientRequestId:randomUUID()});
  assert.equal(await page.locator(`[data-turn-id="${next.turnId}"]`).count(),0);
  const response=page.waitForResponse(r=>new URL(r.url()).pathname===threadPath+'/abort');
  await abort.click();
  const rejected=await response;
  assert.equal(rejected.request().postDataJSON().expectedTurnId,old.turnId);
  assert.equal(rejected.status(),409);
  await until(async()=>await page.locator(`[data-turn-id="${next.turnId}"] .turn-progress`).isVisible()&&await abort.isEnabled(),'A stale Abort recovers the new turn and leaves it running');
  assert.equal((await runtime.call('fixture/stats',{})).interrupts,0);
  scenarios.push({name:'stale-abort',http:rejected.status(),nativeInterrupts:0});
  await page.screenshot({path:join(run,'stale-abort.png')});
  await abort.click();await send.waitFor();
  assert.equal((await runtime.call('fixture/stats',{})).interrupts,1);
 }finally{stale.write=forward;}
 assert.deepEqual(errors,[]);
 console.log(`PASS ${browser.version()}: warm tab return, missed list changes, idle shutdown and silent-stream recovery after send. Screenshots in ${run}`);
}catch(error){
 if(page){
  await page.screenshot({path:join(run,'failure.png')}).catch(()=>{});
  await writeFile(join(run,'failure.txt'),await page.locator('body').innerText().catch(()=>''));
 }
 throw error;
}finally{
 await writeFile(join(run,'result.json'),JSON.stringify({browser:browser?.version(),bundles:[...bundles],scenarios,errors,runtimeChanges,agyCatalogCalls,requests},null,2));
 if(browser){
  const connection=await browser.newBrowserCDPSession();
  await connection.send('Browser.close').catch(()=>{});
  await browser.close();
 }else if(child.exitCode===null)child.kill();
 const closing=app.close();
 app.server.closeAllConnections();
 await closing;
}
