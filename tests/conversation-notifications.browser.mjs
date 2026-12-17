// npm run build && node tests/conversation-notifications.browser.mjs
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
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

const output=resolve('.local/qa-temp/conversation-notifications-browser');
await mkdir(output,{recursive:true});
const root=await realpath(await mkdtemp(join(output,'web-')));
const native=join(root,'native'),workRoot=join(root,'work'),work=join(workRoot,'project'),dataDir=join(root,'web'),journal=join(root,'wire.jsonl');
await Promise.all([mkdir(native),mkdir(work,{recursive:true}),writeFile(journal,'')]);
const wire=async()=>(await readFile(journal,'utf8')).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));
const peer=fileURLToPath(new URL('./fixtures/conversation-turn-peer.mjs',import.meta.url)),scenario='notification';
const runtime=new Runtime({executable:process.execPath,args:[peer,'codex',journal,scenario],cwd:native,idleMs:60_000,
  writerLease:async(_home,id)=>({released:async()=>(await wire()).some(event=>event.method==='thread/unsubscribe'&&event.sessionId===id),close:async()=>{}})});
const open=(cwd,id,options)=>openAntigravityEditor(cwd,id,{...options,launch:()=>spawn(process.execPath,[peer,'antigravity',journal,scenario],
  {cwd,stdio:'pipe',windowsHide:true,detached:process.platform!=='win32'})});
const port=Number(process.env.NOTIFICATION_BROWSER_PORT??49579),origin='http://127.0.0.1:'+port,secureOrigin='https://localhost:'+port;
const password='isolated-synthetic-conversation-password',deliveries=[],errors=[];
await initializeAuth(dataDir,password);
const projects=new Projects(workRoot),projectId=(await projects.list())[0].id;
const app=await buildServer({runtime,projects,dataDir,origin,allowedOrigins:[secureOrigin],distDir:resolve('dist'),
  pushTransport:{resolve:async()=>['142.250.1.1'],send:async(_subscription,payload)=>{deliveries.push(JSON.parse(payload));return {statusCode:201};}},
  editorAgents:[
    {id:'codex',label:'Codex',view:'native',available:async()=>true,models:async()=>({models:[]})},
    {id:'antigravity',label:'Antigravity',view:'standard',
      openOwned:(cwd,id,beforeBind)=>open(cwd,id,{beforeBind}),
      conversation:legacy=>acpConversationDriver({agentId:'antigravity',...legacy,open}),available:async()=>true,open,async models(cwd){const peer=await open(cwd);try{return peer.catalog;}finally{await peer.disconnect();}}},
  ]});
const until=async(get,message,timeout=10_000)=>{
  const deadline=Date.now()+timeout;
  for(;;){const answer=await get();if(answer)return answer;assert.ok(Date.now()<deadline,message);await new Promise(resolve=>setTimeout(resolve,40));}
};
const match=(conversationId,kind)=>until(()=>deliveries.find(target=>target.conversationId===conversationId&&target.kind===kind),`Missing ${kind} for ${conversationId}`);
const consumed=page=>until(()=>!new URL(page.url()).searchParams.has('notification'),'notification parameters were not consumed');
const focus=async(page,selector)=>{const anchor=page.locator(selector).first();await anchor.waitFor();await until(()=>anchor.evaluate(el=>el===document.activeElement),'target was not focused: '+selector);return anchor;};
const header={host:'localhost:'+port};
const setCookie=response=>response.cookies.map(cookie=>cookie.name+'='+cookie.value).join('; ');
let browser,stage='register synthetic subscription';
try{
  await app.listen({host:'127.0.0.1',port});
  const session=await app.inject({url:'/api/auth/session',headers:header});
  const headers={...header,origin:secureOrigin,'x-csrf-token':session.json().csrfToken,cookie:setCookie(session)};
  const login=await app.inject({url:'/api/auth/login',method:'POST',headers,payload:{password}});
  assert.equal(login.statusCode,200,login.body);
  headers.cookie+='; '+setCookie(login);
  const subscribe=await app.inject({url:'/api/push/subscriptions',method:'POST',headers,payload:{endpoint:'https://fcm.googleapis.com/synthetic-browser',
    keys:{p256dh:Buffer.from([4,...Buffer.alloc(64)]).toString('base64url'),auth:Buffer.alloc(16,1).toString('base64url')}}});
  assert.equal(subscribe.statusCode,200,subscribe.body);

  stage='authenticate Edge and activate the production worker';
  browser=await chromium.launch({channel:'msedge',headless:true});
  const context=await browser.newContext({locale:'en-US',viewport:{width:1440,height:900}});
  const page=await context.newPage();
  page.on('pageerror',error=>errors.push(error.message));
  await page.addInitScript(()=>{if(!localStorage.getItem('codex-web:locale:v1'))localStorage.setItem('codex-web:locale:v1','en');});
  await page.goto(origin);
  await page.locator('input[type=password]').fill(password);
  await page.locator('main.login form button').click();
  await page.getByRole('link',{name:/New task/}).first().waitFor();
  await page.evaluate(async()=>{await navigator.serviceWorker.register('/sw.js');await navigator.serviceWorker.ready;});
  const worker=await until(()=>context.serviceWorkers()[0],'production worker did not start');
  const openNotice=data=>worker.evaluate(async data=>{
    const originalOpen=self.clients.openWindow,originalFocus=WindowClient.prototype.focus,opened=[],focused=[];
    self.clients.openWindow=async url=>{opened.push(url);return null;};
    WindowClient.prototype.focus=async function(){focused.push(this.id);return this;};
    try{
      const event=new ExtendableEvent('notificationclick');
      Object.defineProperty(event,'notification',{value:{data,close(){}}});
      let completed;event.waitUntil=promise=>{completed=promise;};
      self.dispatchEvent(event);await completed;
      return {opened,focused};
    }finally{self.clients.openWindow=originalOpen;WindowClient.prototype.focus=originalFocus;}
  },data);
  const push=data=>worker.evaluate(async data=>{
    const originalShow=self.registration.showNotification,shown=[];
    self.registration.showNotification=async(title,options)=>{shown.push({title,options});};
    try{
      const event=new ExtendableEvent('push');
      Object.defineProperty(event,'data',{value:{json:()=>data}});
      let completed;event.waitUntil=promise=>{completed=promise;};
      self.dispatchEvent(event);await completed;
      return shown;
    }finally{self.registration.showNotification=originalShow;}
  },data);
  const originToken=await (await context.request.get(origin+'/api/auth/session')).json();
  const request=async(path,payload)=>{
    const response=payload===undefined?await context.request.get(origin+path):await context.request.post(origin+path,
      {data:payload,headers:{origin,'x-csrf-token':originToken.csrfToken}});
    assert.equal(response.status(),200,await response.text());return response.json();
  };
  const create=async(agentId)=>{
    const created=await request('/api/sessions',{projectId,agentId,clientRequestId:randomUUID(),...(agentId==='codex'?{permissionMode:'ask'}:{})});
    return request('/api/conversations/'+created.conversationId);
  };

  stage='cold delivery targets the exact legacy standard-Agent approval';
  const standard=await create('antigravity'),nativeRoot=await create('codex');
  await request('/api'+standard.legacyUrl+'/messages',{text:'Private standard message',clientRequestId:randomUUID()});
  const approval=await match(standard.conversationId,'approval');
  const notices=await push(approval);
  assert.equal(notices.length,1);
  const shown=notices[0].options.data;
  assert.deepEqual(Object.keys(shown).sort(),['conversationId','kind','requestId','roundId']);
  const cold=await openNotice({...shown,url:'https://irrelevant.invalid'});
  assert.equal(cold.focused.length,0);assert.equal(cold.opened.length,1);
  assert.equal(new URL(cold.opened[0]).origin,origin);
  assert.equal(new URL(cold.opened[0]).pathname,standard.conversationUrl);
  const requestTarget='[data-turn-id="'+approval.roundId+'"] [data-request-id="'+approval.requestId+'"]';
  const lockedContext=await browser.newContext({locale:'en-US'});
  const locked=await lockedContext.newPage();
  await locked.goto(cold.opened[0]);
  await locked.locator('input[type=password]').fill(password);
  assert.equal(new URL(locked.url()).searchParams.get('roundId'),approval.roundId);
  await locked.locator('main.login form button').click();
  await focus(locked,requestTarget);await consumed(locked);
  await lockedContext.close();
  const other=await context.newPage();await other.goto(origin+nativeRoot.conversationUrl);
  await other.locator('.session-layout').waitFor();
  await page.bringToFront();await page.goto(cold.opened[0]+'&view=retained#reading');
  await focus(page,requestTarget);await consumed(page);
  assert.equal(new URL(page.url()).search,'?view=retained');assert.equal(new URL(page.url()).hash,'#reading');
  await page.screenshot({path:join(root,'desktop-en-legacy-approval.png')});
  await page.keyboard.press('Tab');
  assert.ok(await page.locator(requestTarget+' button:focus-visible').count(),'Tab must enter the focused approval controls');
  await page.screenshot({path:join(root,'desktop-en-legacy-keyboard.png')});
  const cdp=await context.newCDPSession(page);
  await cdp.send('Emulation.setFocusEmulationEnabled',{enabled:true});
  assert.equal((await push(approval)).length,0,'the verified foreground conversation must not receive a redundant system notification');
  await cdp.send('Emulation.setFocusEmulationEnabled',{enabled:false});
  await page.locator(requestTarget+' button').first().click();
  const completion=await match(standard.conversationId,'complete');
  assert.equal(completion.roundId,approval.roundId);

  stage='warm completion preserves another tab and distinguishes expired approval';
  const otherUrl=other.url();
  const clicked=await openNotice(completion);
  assert.equal(clicked.focused.length,1);assert.deepEqual(clicked.opened,[]);
  await focus(page,'[data-turn-id="'+completion.roundId+'"]');await consumed(page);
  assert.equal(other.url(),otherUrl);assert.equal(await other.locator('.notification-target').count(),0);
  assert.equal((await openNotice(approval)).focused.length,1);
  await page.getByRole('status').filter({hasText:/pending request is no longer available/}).waitFor();await consumed(page);
  assert.equal(await page.locator(requestTarget).count(),0);
  await page.reload();await page.locator('[data-turn-id="'+completion.roundId+'"]').waitFor();
  assert.equal(await page.locator('.notification-target').count(),0);

  stage='narrow Chinese canonical cross-Agent pending and result';
  const canonical='/api'+nativeRoot.conversationUrl;
  const read=()=>request(canonical+'/timeline');
  const send=async(agentId,text)=>request(canonical+'/messages',{agentId,text,expectedVersion:(await read()).version,clientRequestId:randomUUID(),
    model:agentId==='codex'?'synthetic-codex':'synthetic-gemini',effort:agentId==='codex'?'low':'high',permissionMode:agentId==='codex'?'ask':'prompt'});
  await send('codex','Private native setup CODE-79F2');
  await until(async()=>{const current=await read();return current.turns.at(-1)?.status==='completed'&&current;},'native turn did not complete');
  await send('antigravity','Private cross-Agent request');
  const cross=await match(nativeRoot.conversationId,'approval');
  assert.equal(cross.threadId,undefined);
  await other.setViewportSize({width:390,height:844});
  await other.evaluate(()=>localStorage.setItem('codex-web:locale:v1','zh-CN'));
  await other.reload();await other.locator('[data-turn-id="'+cross.roundId+'"]').waitFor();
  await other.bringToFront();
  await other.locator('[data-panel-toggle="left"]').first().click();
  assert.equal(await other.locator('[data-drawer="left"]').count(),1);
  const narrow=await openNotice(cross);
  assert.equal(narrow.focused.length,1);assert.deepEqual(narrow.opened,[]);
  const crossRequest='[data-turn-id="'+cross.roundId+'"] [data-request-id="'+cross.requestId+'"]';
  await focus(other,crossRequest);await consumed(other);
  assert.equal(await other.locator('[data-drawer="left"]').count(),0);
  assert.ok(await other.locator(crossRequest).evaluate(el=>el.getBoundingClientRect().right<=innerWidth));
  await other.screenshot({path:join(root,'narrow-zh-canonical-approval.png')});
  await other.keyboard.press('Tab');
  assert.ok(await other.locator(crossRequest+' button:focus-visible').count());
  await other.locator(crossRequest+' button').first().click();
  const crossDone=await until(()=>deliveries.find(target=>target.roundId===cross.roundId&&target.kind==='complete'),'missing canonical completion');
  assert.equal((await openNotice(crossDone)).focused.length,1);
  const round=await focus(other,'[data-turn-id="'+cross.roundId+'"]');await consumed(other);
  assert.equal(await round.locator(':scope > details').first().evaluate(el=>el.open),true);
  await other.screenshot({path:join(root,'narrow-zh-canonical-completion.png')});
  assert.equal(deliveries.length,5);

  stage='old editor bookmark still resolves to the same platform conversation';
  await page.goto(origin+standard.legacyUrl);await page.locator('[data-turn-id="'+completion.roundId+'"]').waitFor();
  assert.equal(new URL(page.url()).pathname,standard.legacyUrl);
  await page.bringToFront();
  assert.equal((await openNotice(completion)).focused.length,1);
  await focus(page,'[data-turn-id="'+completion.roundId+'"]');await consumed(page);
  assert.doesNotMatch(JSON.stringify(deliveries),/Private|native-approval|synthetic-acp-/);
  const notificationRun=[...deliveries];

  stage='conditional timeline keeps the scroll position, focus and draft across two empty responses';
  const nativeTimeline=origin+canonical+'/timeline?window=latest';
  const reads=[];
  other.on('response',response=>{
    if(response.url()!==nativeTimeline)return;
    reads.push({status:response.status(),requestTag:response.request().headers()['if-none-match'],etag:response.headers().etag});
  });
  await other.bringToFront();await other.reload();
  const draft='Unsent draft held while reading older messages.';
  const input=other.locator('.composer textarea'),timeline=other.locator('.timeline');
  await input.fill(draft);await input.focus();
  const previousScroll=await timeline.evaluate(element=>{element.scrollTop=73;return element.scrollTop;});
  assert.ok(previousScroll>0,'the trial must retain a real nonzero scroll position');
  await until(()=>reads.filter(item=>item.status===304).length>=2,'two successive idle polls must return 304',20_000);
  assert.equal(reads[0].status,200);assert.equal(reads[0].requestTag,undefined);
  assert.ok(reads.filter(item=>item.status===304).every(item=>item.etag===item.requestTag));
  assert.equal(await input.inputValue(),draft);
  assert.equal(await input.evaluate(element=>element===document.activeElement),true);
  assert.equal(await timeline.evaluate(element=>element.scrollTop),previousScroll);
  await other.screenshot({path:join(root,'narrow-zh-timeline-after-304.png')});

  stage='a real newer receipt replaces the snapshot and keeps the unsent draft';
  const beforeUpdate=reads.length;
  await send('antigravity','Private update after the idle poll');
  await other.getByText('Private update after the idle poll',{exact:true}).waitFor();
  const updated=await until(()=>reads.slice(beforeUpdate).find(item=>item.status===200&&item.requestTag&&item.requestTag!==item.etag),'an old ETag must receive a full changed snapshot');
  assert.ok(updated.etag);
  assert.equal(await input.inputValue(),draft);
  const active=await read(),end=active.turns.at(-1);
  assert.ok(end.permission);
  await other.locator('[data-request-id="'+end.permission.id+'"]').waitFor();

  stage='background tab stops timeline checks and resumes from the last accepted validator';
  await page.bringToFront();
  // Headless Edge leaves inactive tabs visible in the Page Visibility API.
  const visibility=async state=>other.evaluate(state=>{
    if(state==='hidden')Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});
    else delete document.visibilityState;
    document.dispatchEvent(new Event('visibilitychange'));
  },state);
  const emulatedVisibility=await other.evaluate(()=>document.visibilityState!=='hidden');
  if(emulatedVisibility)await visibility('hidden');
  const paused=reads.length;
  const pausedTag=reads.filter(item=>item.status===200).at(-1).etag;
  await new Promise(resolve=>setTimeout(resolve,5400));
  assert.equal(reads.length,paused,'hidden tab may not perform another poll');
  await other.bringToFront();
  if(emulatedVisibility)await visibility('visible');
  await until(()=>reads.length>paused,'returning foreground tab must check its timeline');
  assert.equal(reads[paused].requestTag,pausedTag);
  assert.equal(reads[paused].status,304);
  assert.equal(await input.inputValue(),draft);
  const anonymous=await browser.newContext();
  const unauthenticated=await anonymous.request.get(nativeTimeline,{headers:{'If-None-Match':updated.etag}});
  assert.equal(unauthenticated.status(),401);assert.doesNotMatch(await unauthenticated.text(),/Private update/);
  await anonymous.close();
  await other.screenshot({path:join(root,'narrow-zh-timeline-resumed.png')});

  stage='observing a different native account discards the current validator and snapshot';
  const account=userId=>runtime.withConversationScope(undefined,async()=>await (await runtime.getServer()).request('fixture/account',{userId}));
  const beforeAccount=reads.length;
  await account('another-synthetic-user');
  await until(()=>reads.slice(beforeAccount).some(item=>item.status===409),'the old ETag must not bypass a live account change');
  await other.getByText('Private update after the idle poll',{exact:true}).waitFor({state:'detached'});
  assert.equal(await input.inputValue(),draft);
  await account('synthetic-user');
  await other.getByText('Private update after the idle poll',{exact:true}).waitFor();
  assert.ok(reads.slice(beforeAccount).some(item=>item.status===200&&!item.requestTag));

  assert.deepEqual(errors,[]);
  await writeFile(join(root,'result.json'),JSON.stringify({pass:true,deliveries:notificationRun,timelineReads:reads,emulatedVisibility,stage,errors,mode:'production Web + Edge worker, injected transport and system adapters'},null,2));
  console.log('PASS '+root);
}catch(error){
  await writeFile(join(root,'failure.json'),JSON.stringify({stage,errors,deliveries,error:error.stack},null,2));
  for(const [index,page] of (browser?.contexts()[0]?.pages()??[]).entries()){
    await page.screenshot({path:join(root,'failure-'+index+'.png'),timeout:2000}).catch(()=>{});
  }
  console.error('FAIL '+stage+' '+root);throw error;
}finally{await browser?.close();await app.close();await runtime.close();}
