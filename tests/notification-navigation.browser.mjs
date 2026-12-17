// Real React + Chrome + HTTP/SSE + ServiceWorker messages; not a Windows OS click assertion.
import assert from 'node:assert/strict';
import {createServer} from 'vite';
import {chromium} from 'playwright';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {resolve,extname,sep} from 'node:path';
const compiled=process.argv.includes('--production-fixture'),dist=resolve('dist'),html=compiled?await readFile(dist+'/index.html','utf8'):null;
const mainModule=compiled?html.match(/<script[^>]+src="([^"]+)"/)[1]:'/src/web/main.tsx';
if(compiled){assert.equal(await readFile(dist+'/sw.js','utf8'),await readFile('public/sw.js','utf8'),'production fixture must serve the current ServiceWorker');assert.ok((await readFile(dist+mainModule,'utf8')).includes('codex-notification-route'),'production fixture must include the current React route probe');}
const evidence=process.env.CODEX_WEB_TEST_EVIDENCE_DIR??('.local/notification-url-20261009/browser-'+Date.now());await mkdir(evidence,{recursive:true});
const requests=[],streams=new Set(),errors=[],routeProbes=[],resources=[],pushChecks=[];let authenticated=true,failHistory=false,holdCompiledMain=false,heldCompiledMain;
const canonicalId='00000000-0000-4000-8000-000000000010',canonicalPath='/conversations/'+canonicalId;
const reusedId='00000000-0000-4000-8000-000000000011',reusedPath='/conversations/'+reusedId;
const archiveId='00000000-0000-4000-8000-000000000012',archivePath='/conversations/'+archiveId;
let canonicalUnavailable=true;
let identityCapable=false;
const items=Array.from({length:25},(_,i)=>({id:'item-'+i,type:'agentMessage',phase:'final_answer',text:'隔离通知验证 '+i+'\n\n'+('阅读位置验证。'.repeat(45))}));
items[6]={...items[6],phase:'commentary'};items[7]={id:'item-7',type:'commandExecution',command:'isolated fixture',status:'completed',aggregatedOutput:'isolated output'};
const turn=(id,list=items)=>({id,status:'completed',items:list});
const snapshot=id=>({thread:{id,name:'隔离通知验证 '+id,turns:[id==='failed'?{...turn('current'),status:'failed',error:{message:'隔离失败原因'}}:id==='input'?turn('current',[{id:'question:1',type:'agentMessage',delivery:'async',text:'隔离输入',questions:[{title:'隔离选择',options:['是','否']}]}]):turn('current')]},phase:'IDLE',pending:id==='approval'?[{requestId:'request:1',method:'item/commandExecution/requestApproval',params:{turnId:'current',itemId:'command:1',command:'isolated fixture'}}]:[],epoch:'notify',revision:0,syncCursor:'notify:0',history:{nextCursor:'older-1'}});
const vite=await createServer({cacheDir:resolve(evidence,'vite-cache'),server:{host:'127.0.0.1',port:0,strictPort:true},plugins:[{name:'notification-fixture-api',configureServer(server){server.middlewares.use((req,res,next)=>{
 const url=new URL(req.url,'http://fixture');if(!url.pathname.startsWith('/api/')){
  if(!compiled)return next();
  const path=resolve(dist,'.'+url.pathname);
  if(!path.startsWith(dist+sep)&&path!==dist){res.writeHead(400).end();return;}
  const file=extname(path)?path:dist+'/index.html',types={'.js':'application/javascript','.css':'text/css','.html':'text/html','.svg':'image/svg+xml','.png':'image/png','.webmanifest':'application/manifest+json'};
  const serve=()=>void readFile(file).then(body=>{res.writeHead(200,{'content-type':types[extname(file)]??'application/octet-stream'});res.end(body);}).catch(()=>res.writeHead(404).end());
  if(holdCompiledMain&&url.pathname===mainModule){heldCompiledMain=serve;return;}serve();return;
 }requests.push({path:url.pathname,query:url.search,method:req.method,identity:req.headers['x-web-conversation']});
 const json=(value,status=200)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(value));};
 if(url.pathname.endsWith('/events')){res.threadId=url.pathname.split('/')[3];res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache'});res.write('event: ready\ndata: {}\n\n');streams.add(res);res.on('close',()=>streams.delete(res));return;}
 if(url.pathname==='/api/auth/session')return json({authenticated,csrfToken:'fixture',...(identityCapable?{conversationIdentity:true}:{})});
 if(url.pathname==='/api'+canonicalPath)return canonicalUnavailable?json({error:'Fixture unavailable'},503):json({conversationId:canonicalId,source:'native',sourceId:'canonical-native',agentId:'codex',conversationUrl:canonicalPath,legacyUrl:'/sessions/canonical-native'});
 if(url.pathname==='/api'+reusedPath)return json({conversationId:reusedId,source:'native',sourceId:'canonical-native',agentId:'codex',conversationUrl:reusedPath,legacyUrl:'/sessions/canonical-native'});
 if(url.pathname==='/api'+archivePath)return json({conversationId:archiveId,source:'native',sourceId:'canonical-archive',agentId:'codex',conversationUrl:archivePath,legacyUrl:'/sessions/canonical-archive'});
 if(url.pathname==='/api/conversation-aliases/native/canonical-native')return json({conversationId:canonicalId,source:'native',sourceId:'canonical-native',agentId:'codex',conversationUrl:canonicalPath,legacyUrl:'/sessions/canonical-native'});
 if(url.pathname==='/api/conversation-aliases/native/rejected-identity')return json({error:'Unverified native alias',code:'CONVERSATION_SCOPE_CHANGED'},409);
 if(url.pathname==='/api/auth/login'){authenticated=true;return json({csrfToken:'fixture'});}
 if(url.pathname==='/api/account/usage')return json({accountId:null});
 if(url.pathname==='/api/projects')return json({projects:[]});
 if(url.pathname==='/api/models')return json({data:[]});
 if(url.pathname.startsWith('/api/permission-modes'))return json({modes:[]});
 if(url.pathname==='/api/sessions')return json({data:[{id:'target',name:'隔离通知验证'}],nextCursor:null});
 const match=/^\/api\/sessions\/([\w-]+)(.*)$/.exec(url.pathname);if(match){const [,id,suffix]=match;
  if(!suffix)return json({...snapshot(id),...(id==='canonical-archive'?{archived:true,phase:'RELEASED'}:{})});
  if(suffix==='/history'){if(failHistory)return json({error:'隔离分页失败'},503);const page=Number(url.searchParams.get('before').split('-').at(-1));return json({turns:[turn('older-turn-'+page,[{id:'older-item-'+page,type:'agentMessage',phase:'final_answer',text:'旧轮答复 '+page}])],nextCursor:'older-'+(page+1)});}
  return json({});
 }return json({});
 });}}]});
await vite.listen();const origin='http://127.0.0.1:'+vite.httpServer.address().port;let browser;
const until=async(check,message)=>{const deadline=Date.now()+10_000;while(!await check()){assert.ok(Date.now()<deadline,message);await new Promise(resolve=>setTimeout(resolve,30));}};
const move=async(page,path)=>{await page.evaluate(async({path,compiled})=>{if(compiled){history.pushState(history.state,'',path);window.dispatchEvent(new PopStateEvent('popstate'));}else(await import('/src/web/navigation.ts')).navigate(path);},{path,compiled});};
const consumed=async page=>{await until(async()=>!new URL(page.url()).searchParams.has('notification'),'a finished notification must consume its URL');for(const key of ['turnId','itemId','requestId','kind'])assert.equal(new URL(page.url()).searchParams.has(key),false,'processed target parameters must be removed');};
try{
 browser=await chromium.launch({channel:'chrome',headless:!process.argv.includes('--os-probe'),args:process.argv.includes('--os-probe')?['--disable-backgrounding-occluded-windows','--disable-renderer-backgrounding']:[]});const context=await browser.newContext({locale:'zh-CN',viewport:{width:1280,height:900}}),page=await context.newPage();page.on('pageerror',e=>errors.push(e.message));
 const resourceRows=new WeakMap();
 context.on('request',request=>{const url=new URL(request.url()),row={path:url.pathname,query:url.search,method:request.method(),type:request.resourceType(),startedAt:Date.now()};resources.push(row);resourceRows.set(request,row);});
 context.on('response',response=>{const row=resourceRows.get(response.request());if(row)Object.assign(row,{status:response.status(),fromServiceWorker:response.fromServiceWorker(),responseMs:Date.now()-row.startedAt});});
 context.on('requestfinished',request=>{const row=resourceRows.get(request);if(row)row.finishedMs=Date.now()-row.startedAt;});
 context.on('requestfailed',request=>{const row=resourceRows.get(request);if(row)Object.assign(row,{failedMs:Date.now()-row.startedAt,failure:request.failure()?.errorText});});
 await page.addInitScript(()=>{history.replaceState({fixture:'preserved',fixtureData:{reading:['item-0',7]}},'',location.href);window.fixtureHistoryLength=history.length;window.fixturePopstates=0;addEventListener('popstate',()=>window.fixturePopstates++);});
 await page.goto(origin+'/sessions/target?view=wide&notification=1&turnId=current&itemId=item-4&kind=complete#reading');
 await until(async()=>await page.locator('.session-layout').count()===1,'notification query must remain a Session route');
 await until(async()=>await page.locator('[data-item-id="item-4"]').evaluate(el=>el===document.activeElement),'notification must focus the exact message');
 await consumed(page);assert.equal(new URL(page.url()).search,'?view=wide');assert.equal(new URL(page.url()).hash,'#reading');
 const initialHistory=await page.evaluate(()=>({state:history.state,length:history.length,initial:window.fixtureHistoryLength,popstates:window.fixturePopstates}));assert.equal(initialHistory.state.fixture,'preserved');assert.deepEqual(initialHistory.state.fixtureData,{reading:['item-0',7]});assert.equal(initialHistory.length,initialHistory.initial);assert.equal(initialHistory.popstates,0);
 assert.equal(await page.locator('[data-item-id="item-4"]').evaluate(el=>el.classList.contains('notification-target')),true,'URL consumption must keep the three-second highlight');
 await page.screenshot({path:evidence+'/located.png'});
 await new Promise(resolve=>setTimeout(resolve,3100));assert.equal(await page.locator('[data-item-id="item-4"]').evaluate(el=>el.classList.contains('notification-target')),false,'the original highlight timer must finish');
 const afterHighlight=await page.locator('[data-item-id="item-4"]').evaluate(el=>({focused:el===document.activeElement,outlineStyle:getComputedStyle(el).outlineStyle}));assert.deepEqual(afterHighlight,{focused:true,outlineStyle:'none'},'highlight expiration must keep real focus without a persistent outline');await page.screenshot({path:evidence+'/highlight-expired.png'});
 await page.keyboard.press('Tab');const copied=await page.evaluate(()=>({tag:document.activeElement.tagName,text:document.activeElement.textContent,visible:document.activeElement.matches(':focus-visible'),outline:getComputedStyle(document.activeElement).outline}));assert.deepEqual(copied,{tag:'BUTTON',text:'复制 Markdown',visible:true,outline:'rgb(130, 217, 180) solid 2px'},'Tab must preserve the real copy button keyboard outline');
 const composer=page.locator('.composer textarea');for(let step=0;step<100&&!await composer.evaluate(el=>el===document.activeElement);step++)await page.keyboard.press('Tab');assert.equal(await composer.evaluate(el=>el===document.activeElement&&el.matches(':focus-visible')&&getComputedStyle(el).outline==='rgb(130, 217, 180) solid 2px'),true,'Tab must preserve the composer input keyboard outline');await page.screenshot({path:evidence+'/composer-keyboard-focus.png'});
 await page.locator('[data-item-id="item-0"]').evaluate(el=>{el.scrollIntoView();el.focus();});await page.reload();await page.locator('.composer textarea').waitFor();assert.equal(await page.locator('.notification-target').count(),0,'reload after reading elsewhere must not replay the consumed target');assert.equal(await page.locator('[data-item-id="item-4"]').evaluate(el=>el===document.activeElement),false);
 const initialPending=await context.newPage();let heldInitial;await initialPending.route('**/api/sessions/initial-pending',route=>{heldInitial=route;});await initialPending.goto(origin+'/sessions/initial-pending?notification=1&turnId=current&itemId=item-4&kind=complete');await until(async()=>!!heldInitial,'initial snapshot must be held');assert.equal(new URL(initialPending.url()).searchParams.get('itemId'),'item-4','a pending initial snapshot must retain its target');await heldInitial.continue();await until(async()=>await initialPending.locator('[data-item-id="item-4"]').count()===1&&await initialPending.locator('[data-item-id="item-4"]').evaluate(el=>el===document.activeElement),'initial snapshot must locate before consumption');await consumed(initialPending);await initialPending.close();
 for(const [query,shouldConsume]of [['notification=1&view=legacy',true],['notification=1&itemId=..%2F..%2Fsecret&view=invalid',false]]){const compatibility=await context.newPage();await compatibility.goto(origin+'/sessions/compatibility?'+query+'#compatibility');await compatibility.locator('[data-item-id="item-24"]').waitFor();if(shouldConsume)await consumed(compatibility);else assert.equal(new URL(compatibility.url()).searchParams.get('itemId'),'../../secret','invalid targets must never be treated as a handled valid notification');assert.equal(new URL(compatibility.url()).hash,'#compatibility');assert.equal(await compatibility.locator('.notification-target').count(),0,'legacy and invalid targets must not invent a position');await compatibility.close();}
 await page.evaluate(()=>navigator.serviceWorker.register('/sw.js'));await until(async()=>await context.serviceWorkers().length===1,'actual ServiceWorker must start');const worker=context.serviceWorkers()[0];
 const deliver=async(target,serviceWorker=worker)=>{const result=await serviceWorker.evaluate(async target=>{const clients=(await self.clients.matchAll({type:'window',includeUncontrolled:true})).filter(client=>client.frameType==='top-level'&&new URL(client.url).origin===self.location.origin);const deadline=performance.now()+5000,client=await currentThreadClient(clients,target,deadline);return {accepted:!!client&&await deliverNotificationTarget(client,target,deadline),clientId:client?.id,creationUrl:client?.url};},target);assert.equal(result.accepted,true,'actual worker must probe the current route and receive its matching target acknowledgment');return result;};
 const modern=await browser.newContext({locale:'zh-CN',viewport:{width:390,height:844}});
 await modern.addInitScript(()=>Object.defineProperty(navigator.serviceWorker,'startMessages',{value:undefined}));
 const canonical=await modern.newPage();canonical.on('pageerror',e=>errors.push(e.message));
 await canonical.goto(origin+canonicalPath+'?view=narrow&notification=1&turnId=current&itemId=item-4#reading');
 assert.equal(await canonical.evaluate(()=>typeof navigator.serviceWorker.startMessages),'undefined');
 await canonical.getByRole('alert').filter({hasText:'Fixture unavailable'}).waitFor({timeout:4000});
 assert.equal(new URL(canonical.url()).searchParams.get('itemId'),'item-4');
 assert.equal(requests.filter(row=>row.path==='/api/sessions/canonical-native').length,0);
 canonicalUnavailable=false;
 await canonical.getByRole('button',{name:'重试',exact:true}).click();
 await until(async()=>await canonical.locator('[data-item-id="item-4"]').count()===1&&await canonical.locator('[data-item-id="item-4"]').evaluate(el=>el===document.activeElement),'the canonical deep link must locate its native item');
 await consumed(canonical);
 assert.equal(new URL(canonical.url()).search,'?view=narrow');assert.equal(new URL(canonical.url()).hash,'#reading');
 await canonical.evaluate(()=>navigator.serviceWorker.register('/sw.js'));await until(async()=>modern.serviceWorkers().length===1,'modern service worker must start');const modernWorker=modern.serviceWorkers()[0];
 await deliver({threadId:'canonical-native',conversationId:canonicalId,turnId:'current',itemId:'item-9',kind:'complete'},modernWorker);
 await until(async()=>await canonical.locator('[data-item-id="item-9"]').evaluate(el=>el===document.activeElement),'service worker must target the verified native thread on its canonical URL');
 await consumed(canonical);
 await canonical.screenshot({path:evidence+'/canonical-native-390.png'});
 const sameRaw=await modern.newPage();
 await sameRaw.goto(origin+reusedPath);await sameRaw.locator('[data-item-id="item-24"]').waitFor();
 assert.ok((await deliver({threadId:'canonical-native',conversationId:canonicalId,turnId:'current',itemId:'item-3'},modernWorker)).creationUrl.includes(canonicalPath));
 assert.equal(await sameRaw.locator('.notification-target').count(),0);
 assert.equal(await modernWorker.evaluate(async()=>await currentThreadClient(await self.clients.matchAll({type:'window',includeUncontrolled:true}),'canonical-native',performance.now()+500)===null),true,'a legacy notification for a known same-ID collision must not choose a tab');
 assert.equal(await modernWorker.evaluate(()=>legacyRoutingAllowed()),false,'modern service worker must not assume a domain for old native notices');
 await sameRaw.close();await canonical.bringToFront();
 const clickDestination=async(data)=>modernWorker.evaluate(async data=>{
  const original=self.clients.openWindow,opened=[];
  self.clients.openWindow=async url=>{opened.push(url);return null;};
  try{
   const event=new ExtendableEvent('notificationclick');
   Object.defineProperty(event,'notification',{value:{data,close(){}}});
   const complete=new Promise(resolve=>{event.waitUntil=promise=>resolve(promise);});
   self.dispatchEvent(event);await complete;
   return opened.map(url=>new URL(url).pathname);
  }finally{self.clients.openWindow=original;}
 },data);
 assert.deepEqual(await clickDestination({threadId:'missing-legacy',turnId:'current'}),['/']);
 assert.deepEqual(await clickDestination({openWorkbench:true,url:'https://external.invalid/path'}),['/']);
 assert.deepEqual(await clickDestination({threadId:'canonical-native',conversationId:reusedId}),[reusedPath]);
 await canonical.locator('.composer textarea').fill('Write under the canonical binding');
 await canonical.getByRole('button',{name:'发送',exact:true}).click();
 await until(async()=>requests.some(row=>row.path==='/api/sessions/canonical-native/messages'),'the native conversation must accept a write');
 assert.ok(requests.some(row=>row.path==='/api/sessions/canonical-native/messages'&&row.identity===canonicalId));
 assert.ok(requests.some(row=>row.path==='/api/sessions/canonical-native/events'&&new URLSearchParams(row.query).get('webConversation')===canonicalId));
 await canonical.locator('.composer textarea').fill('Keep this native draft');
 await move(canonical,'/sessions/canonical-native');
 assert.equal(await canonical.locator('.composer textarea').inputValue(),'Keep this native draft');
 await canonical.goBack();
 await canonical.locator('.composer textarea').waitFor();
 assert.equal(await canonical.locator('.composer textarea').inputValue(),'Keep this native draft');
 assert.equal(requests.filter(row=>row.path==='/api/sessions/canonical-native/release-on-leave').length,0);
 await move(canonical,'/sessions/other');
 await until(async()=>requests.some(row=>row.path==='/api/sessions/canonical-native/release-on-leave'&&row.identity===canonicalId),'leaving for a different native thread must release the verified conversation');
 await canonical.close();
 const archive=await modern.newPage();
 await archive.goto(origin+archivePath);await archive.locator('[data-item-id="item-24"]').waitFor();
 await archive.getByRole('status').filter({hasText:'会话已归档'}).waitFor({timeout:4000});
 assert.equal(await archive.locator('.composer textarea').count(),0);
 assert.equal(await archive.getByRole('button',{name:'恢复写入',exact:true}).count(),0);
 assert.equal(requests.filter(row=>row.path.startsWith('/api/sessions/canonical-archive/')&&row.method==='POST').length,0);
 await archive.close();
 identityCapable=true;
 const oldBookmark=await modern.newPage();
 await oldBookmark.goto(origin+'/sessions/canonical-native');await oldBookmark.locator('.composer textarea').waitFor();
 await oldBookmark.locator('.composer textarea').fill('Write from a cold legacy bookmark');
 const legacyPosts=requests.filter(row=>row.path==='/api/sessions/canonical-native/messages').length;
 await oldBookmark.getByRole('button',{name:'发送',exact:true}).click();
 await until(async()=>requests.filter(row=>row.path==='/api/sessions/canonical-native/messages').length===legacyPosts+1,'cold legacy bookmark must send via its verified native session');
 assert.equal(requests.filter(row=>row.path==='/api/sessions/canonical-native/messages').at(-1).identity,canonicalId);
 assert.equal(requests.filter(row=>row.path==='/api/conversation-aliases/native/canonical-native').length,1);
 await oldBookmark.goto(origin+'/sessions/rejected-identity');
 await oldBookmark.getByRole('alert').filter({hasText:'Unverified native alias'}).waitFor();
 assert.equal(requests.filter(row=>row.path==='/api/sessions/rejected-identity').length,0);
 await oldBookmark.close();
 await modern.close();
 identityCapable=false;
 const moved=await context.newPage();await moved.addInitScript(()=>{const delayed=new WeakSet();window.fixtureRouteDelay=0;navigator.serviceWorker.addEventListener('message',event=>{if(!window.fixtureRouteDelay||event.data?.type!=='codex-notification-route'||delayed.has(event))return;event.stopImmediatePropagation();const forwarded=new MessageEvent('message',{data:event.data,origin:event.origin,source:event.source,ports:[...event.ports]});delayed.add(forwarded);setTimeout(()=>navigator.serviceWorker.dispatchEvent(forwarded),window.fixtureRouteDelay);},{capture:true});});await moved.goto(origin+'/sessions/other');await moved.locator('.composer textarea').waitFor();
 await move(page,'/sessions/other');await page.getByRole('heading',{name:'隔离通知验证 other',exact:true}).waitFor();
 await move(moved,'/sessions/target');await moved.getByRole('heading',{name:'隔离通知验证 target',exact:true}).waitFor();
 await until(async()=>resources.filter(row=>row.method==='POST').every(row=>row.finishedMs!==undefined),'SPA entry and release POSTs must finish before the notification baseline');
 const postsBeforeProbe=requests.filter(request=>request.method==='POST').length,probeStartedAt=Date.now();
 await moved.evaluate(()=>{window.fixtureRouteDelay=1500;});
 const stale=await deliver({threadId:'target',turnId:'current',itemId:'item-11',kind:'complete'});
 const probeElapsedMs=Date.now()-probeStartedAt;assert.ok(probeElapsedMs>=1200,'actual React route handling must be delayed beyond the previous one-second timeout');
 await until(async()=>await moved.locator('[data-item-id="item-11"]').evaluate(el=>el===document.activeElement),'a page created on another session must receive its current session target');
 assert.equal(new URL(stale.creationUrl).pathname,'/sessions/other','real Chrome Client.url must retain its creation route');assert.equal(new URL(page.url()).pathname,'/sessions/other','the page created on target but now elsewhere must not navigate');assert.equal(new URL(page.url()).search,'','the non-target SPA route must receive no target parameters');
 assert.equal(requests.filter(request=>request.method==='POST').length,postsBeforeProbe,'current-route probing and target acceptance must not release another session');
 routeProbes.push({probeStartedAt,probeElapsedMs,postsBeforeProbe,postsAfterProbe:requests.filter(request=>request.method==='POST').length,selected:stale,wrongCreationTargetCurrentUrl:page.url(),selectedCurrentUrl:moved.url()});
 await moved.close();await move(page,'/sessions/target');await page.getByRole('heading',{name:'隔离通知验证 target',exact:true}).waitFor();
 // Inject real PushEvents through CDP; await the production waitUntil promise, without replacing notification APIs.
 await context.grantPermissions(['notifications']);
 await worker.evaluate(()=>{self.fixturePushFinished=0;self.fixturePushErrors=[];self.fixtureShown=[];const show=self.registration.showNotification.bind(self.registration);self.registration.showNotification=(title,options)=>{self.fixtureShown.push({title,data:options?.data});return show(title,options);};const original=ExtendableEvent.prototype.waitUntil;ExtendableEvent.prototype.waitUntil=function(promise){const result=original.call(this,promise);if(this.type==='push')Promise.resolve(promise).then(()=>self.fixturePushFinished++,error=>{self.fixturePushErrors.push(String(error));self.fixturePushFinished++;});return result;};});
 const baseFocusCdp=await context.newCDPSession(page);await baseFocusCdp.send('Emulation.setFocusEmulationEnabled',{enabled:false});
 const foreground=await context.newPage();await foreground.goto(origin+'/sessions/foreground-creation');await foreground.locator('.composer textarea').waitFor();await move(foreground,'/sessions/target');await foreground.getByRole('heading',{name:'隔离通知验证 target',exact:true}).waitFor();
 const foregroundFocusCdp=await context.newCDPSession(foreground);await foregroundFocusCdp.send('Emulation.setFocusEmulationEnabled',{enabled:false});const pushCdp=await context.newCDPSession(page),pushRegistrations=[];pushCdp.on('ServiceWorker.workerRegistrationUpdated',event=>pushRegistrations.push(...event.registrations));await pushCdp.send('ServiceWorker.enable');await until(async()=>pushRegistrations.some(reg=>reg.scopeURL===origin+'/'),'push fixture registration must exist');const pushRegistration=pushRegistrations.find(reg=>reg.scopeURL===origin+'/');
 const checkPush=async(name,want,threadId='target')=>{
  await worker.evaluate(async()=>{for(const notification of await self.registration.getNotifications())notification.close();});
  const before=await worker.evaluate(()=>self.fixturePushFinished);
  await pushCdp.send('ServiceWorker.deliverPushMessage',{origin,registrationId:pushRegistration.registrationId,data:JSON.stringify({title:'任务完成',threadId,turnId:'current',itemId:'item-4',kind:'complete'})});
  await until(async()=>await worker.evaluate(before=>self.fixturePushFinished>before,before),'real production push handler must finish');
  const state=await worker.evaluate(async()=>({notifications:(await self.registration.getNotifications()).map(notification=>({title:notification.title,threadId:notification.data?.threadId})),errors:self.fixturePushErrors,shown:self.fixtureShown,clients:(await self.clients.matchAll({type:'window',includeUncontrolled:true})).map(client=>({url:client.url,focused:client.focused,visibility:client.visibilityState}))}));
  pushChecks.push({name,want,...state});
  assert.deepEqual(state.errors,[]);assert.equal(state.notifications.length,want,name);if(want)assert.equal(state.notifications[0].threadId,threadId);

 };
 for(const viewport of [{width:1280,height:900},{width:390,height:844}]){
  await foreground.setViewportSize(viewport);await foreground.bringToFront();await foreground.locator('.composer textarea').focus();assert.equal(await foreground.evaluate(()=>document.visibilityState==='visible'&&document.hasFocus()),true);
  await checkPush('foreground-current-thread-'+viewport.width,0);await foreground.screenshot({path:evidence+'/foreground-current-'+viewport.width+'.png'});
 }
 await move(foreground,'/sessions/other');await foreground.getByRole('heading',{name:'隔离通知验证 other',exact:true}).waitFor();await foreground.bringToFront();await foreground.locator('.composer textarea').focus();
 await checkPush('foreground-other-thread',1);assert.equal(new URL(foreground.url()).pathname,'/sessions/other');await foreground.screenshot({path:evidence+'/foreground-other-390.png'});
 const cover=await context.newPage();await cover.goto('about:blank');await cover.bringToFront();assert.equal(await foreground.evaluate(()=>document.hasFocus()),false);await checkPush('background-unfocused-thread',1);await cover.close();
 await worker.evaluate(async()=>{for(const notification of await self.registration.getNotifications())notification.close();});await foreground.close();await baseFocusCdp.send('Emulation.setFocusEmulationEnabled',{enabled:true});await page.bringToFront();
 const race=await context.newPage();await race.goto(origin+'/sessions/history-race');await race.locator('.composer textarea').waitFor();
 let heldHistory;await race.route('**/api/sessions/history-race/history?before=*',route=>{heldHistory=route;});
 const beginManual=async()=>{heldHistory=undefined;await race.locator('.timeline').press('Home');await until(async()=>!!heldHistory,'manual history request must be held');};
 const historyCount=()=>requests.filter(request=>request.path==='/api/sessions/history-race/history').length;
 await beginManual();await deliver({threadId:'history-race',turnId:'older-turn-1',itemId:'older-item-1',kind:'complete'});await new Promise(resolve=>setTimeout(resolve,150));assert.equal(new URL(race.url()).searchParams.get('itemId'),'older-item-1','pending history must retain its notification URL');assert.equal(await race.getByRole('status').filter({hasText:'未找到通知对应位置'}).count(),0,'a pending manual read must not be mistaken for an absent target');await heldHistory.continue();await until(async()=>await race.locator('[data-item-id="older-item-1"]').count()===1&&await race.locator('[data-item-id="older-item-1"]').evaluate(el=>el===document.activeElement),'notification must reuse and await the manual history job');await consumed(race);assert.equal(historyCount(),1);
 await beginManual();await deliver({threadId:'history-race',turnId:'older-turn-2',itemId:'older-item-2',kind:'complete'});await deliver({threadId:'history-race',turnId:'current',itemId:'item-4',kind:'complete'});await until(async()=>await race.locator('[data-item-id="item-4"]').evaluate(el=>el===document.activeElement),'new notification must cancel the old wait');await heldHistory.continue();await race.locator('[data-item-id="older-item-2"]').waitFor();await new Promise(resolve=>setTimeout(resolve,120));assert.equal(await race.locator('[data-item-id="item-4"]').evaluate(el=>el===document.activeElement),true,'settling a replaced wait must not steal focus');assert.equal(historyCount(),2);
 await beginManual();await deliver({threadId:'history-race',turnId:'older-turn-3',itemId:'older-item-3',kind:'complete'});await new Promise(resolve=>setTimeout(resolve,3100));assert.equal(new URL(race.url()).searchParams.get('itemId'),'older-item-3','the previous highlight timer must not consume a newer pending target');await race.evaluate(()=>window.dispatchEvent(new Event('pagehide')));await new Promise(resolve=>setTimeout(resolve,120));assert.equal(resources.filter(request=>request.path==='/api/sessions/history-race/history').length,3,'pagehide must not start a fourth history request while the notification wait settles');assert.equal(new URL(race.url()).searchParams.get('itemId'),'older-item-3','a paused notification must retain its unresolved target');assert.equal(await race.getByRole('status').filter({hasText:'未找到通知对应位置'}).count(),0,'pagehide must not report an unfinished target as absent');await race.goto(origin+'/');await heldHistory.continue().catch(()=>{});await new Promise(resolve=>setTimeout(resolve,120));assert.equal(new URL(race.url()).pathname,'/');assert.equal(historyCount(),2,'navigation must terminate the wait without issuing another history page');await race.close();
 const paused=await context.newPage();await paused.goto(origin+'/sessions/paused-history');await paused.locator('.composer textarea').waitFor();let pausedHistory;const pausedPattern='**/api/sessions/paused-history/history?before=*';await paused.route(pausedPattern,route=>{pausedHistory=route;});await paused.locator('.timeline').press('Home');await until(async()=>!!pausedHistory,'paused manual read must be held');await deliver({threadId:'paused-history',turnId:'older-turn-1',itemId:'older-item-1',kind:'complete'});await paused.evaluate(()=>window.dispatchEvent(new Event('pagehide')));await new Promise(resolve=>setTimeout(resolve,120));assert.equal(new URL(paused.url()).searchParams.get('itemId'),'older-item-1','hidden unresolved notification target remains available for return');assert.equal(requests.filter(request=>request.path==='/api/sessions/paused-history/history').length,0,'hidden notification cannot send another history page');await pausedHistory.abort().catch(()=>{});await paused.unroute(pausedPattern);await paused.evaluate(()=>window.dispatchEvent(new Event('pageshow')));await until(async()=>await paused.locator('[data-item-id="older-item-1"]').count()===1&&await paused.locator('[data-item-id="older-item-1"]').evaluate(el=>el===document.activeElement),'returning viewer must resume its pending notification history lookup');await consumed(paused);assert.equal(requests.filter(request=>request.path==='/api/sessions/paused-history/history').length,1,'resumed lookup reads the missing page once');await paused.close();
 const refreshing=await context.newPage();await refreshing.goto(origin+'/sessions/refresh-race');await refreshing.locator('.composer textarea').waitFor();let heldRead;await refreshing.route(url=>url.pathname==='/api/sessions/refresh-race'&&url.searchParams.get('restartHistory')==='true',route=>{heldRead=route;});await refreshing.getByRole('button',{name:'操作',exact:true}).click();await refreshing.getByRole('button',{name:'刷新当前会话'}).click();await until(async()=>!!heldRead,'full snapshot read must be held');await deliver({threadId:'refresh-race',turnId:'current',itemId:'refreshed-item',kind:'complete'});await new Promise(resolve=>setTimeout(resolve,150));assert.equal(await refreshing.getByRole('status').filter({hasText:'未找到通知对应位置'}).count(),0);const fresh=snapshot('refresh-race');fresh.thread.turns[0].items=[...items,{id:'refreshed-item',type:'agentMessage',phase:'final_answer',text:'刷新中到达的通知目标'}];await heldRead.fulfill({json:fresh});await until(async()=>await refreshing.locator('[data-item-id="refreshed-item"]').count()===1&&await refreshing.locator('[data-item-id="refreshed-item"]').evaluate(el=>el===document.activeElement),'notification must recheck the completed full snapshot');assert.equal(requests.filter(request=>request.path==='/api/sessions/refresh-race/history').length,0);await refreshing.close();
 await page.evaluate(()=>history.replaceState({...history.state,fixture:'worker-preserved'},'','?view=worker#worker-reading'));await deliver({threadId:'target',turnId:'current',itemId:'item-9',kind:'complete'});await until(async()=>await page.locator('[data-item-id="item-9"]').evaluate(el=>el===document.activeElement),'existing tab ServiceWorker target must focus new item');
 await consumed(page);assert.equal(new URL(page.url()).search,'?view=worker');assert.equal(new URL(page.url()).hash,'#worker-reading');assert.equal(await page.evaluate(()=>history.state.fixture),'worker-preserved');assert.deepEqual(await page.evaluate(()=>history.state.fixtureData),{reading:['item-0',7]});
 await deliver({threadId:'target',turnId:'current',itemId:'item-7',kind:'approval'});const tool=page.locator('[data-item-id="item-7"]');await until(async()=>await tool.count()===1&&await tool.evaluate(el=>el===document.activeElement),'folded process must reveal and focus its exact item');const group=page.locator('.execution-process').filter({has:tool});await group.locator(':scope > summary').click();await deliver({threadId:'target',turnId:'current',itemId:'item-7',kind:'approval'});await until(async()=>await tool.isVisible(),'repeated notification must reveal manually collapsed process again');
 await deliver({threadId:'target',turnId:'current',kind:'complete'});await until(async()=>await page.locator('[data-item-id="item-24"]').evaluate(el=>el===document.activeElement),'turn-only completion must focus its final answer');
 const top=await page.locator('.timeline').evaluate(el=>el.scrollTop),patch={id:'notify:1',threadId:'target',revision:1,kind:'item',patch:{item:{turnId:'current',completed:true,item:{id:'extra-final',type:'agentMessage',phase:'final_answer',text:'隔离后续SSE答复'}}}};for(const stream of streams)stream.write('event: change\ndata: '+JSON.stringify(patch)+'\n\n');await until(async()=>await page.locator('[data-item-id="extra-final"]').count()===1,'real SSE must append its new message');assert.equal(await page.locator('.timeline').evaluate(el=>el.scrollTop),top,'stream updates must not steal notification reading position');
 const slow=await context.newPage();let heldMain;
 // Keep the entry URL unchanged: lazy chunks can import it and must not mount a second App.
 if(compiled){const loadingCDP=await context.newCDPSession(slow);await loadingCDP.send('Network.enable');await loadingCDP.send('Network.setCacheDisabled',{cacheDisabled:true});await loadingCDP.send('Network.setBypassServiceWorker',{bypass:true});holdCompiledMain=true;}else await slow.route('**'+mainModule,route=>{heldMain=route;});
 await slow.goto(origin+'/sessions/slow',{waitUntil:'commit'});await until(async()=>!!(compiled?heldCompiledMain:heldMain),'slow fixture must hold the actual application module');assert.equal(requests.filter(request=>request.path==='/api/sessions/slow').length,0,'the held application module must prevent initial session API startup');const slowDelivery=deliver({threadId:'slow',turnId:'current',itemId:'item-4',kind:'complete'});await new Promise(resolve=>setTimeout(resolve,300));if(compiled){holdCompiledMain=false;heldCompiledMain();}else await heldMain.continue();await slowDelivery;await until(async()=>await slow.locator('[data-item-id="item-4"]').count()===1&&await slow.locator('[data-item-id="item-4"]').evaluate(el=>el===document.activeElement),'loading page must accept queued target after installing its actual listener');await consumed(slow);assert.equal(requests.filter(request=>request.path==='/api/sessions/slow').length,1,'loading the original entry must mount one App and read its snapshot once');await slow.close();
 const historyBefore=requests.filter(v=>v.path.endsWith('/history')).length;
 await deliver({threadId:'target',turnId:'older-turn-2',itemId:'older-item-2',kind:'complete'});await until(async()=>await page.locator('[data-item-id="older-item-2"]').count()===1&&await page.locator('[data-item-id="older-item-2"]').evaluate(el=>el===document.activeElement),'older notification must load then focus its page');assert.equal(requests.filter(v=>v.path.endsWith('/history')).length-historyBefore,2);
 await deliver({threadId:'target',turnId:'missing',itemId:'missing',kind:'complete'});await page.getByRole('status').filter({hasText:'未找到通知对应位置'}).waitFor();assert.equal(requests.filter(v=>v.path.endsWith('/history')).length-historyBefore,7,'one notification reads at most five older pages');
 await consumed(page);
 failHistory=true;await deliver({threadId:'target',turnId:'not-loaded',kind:'failed'});await page.getByRole('status').filter({hasText:'隔离分页失败'}).waitFor();failHistory=false;
 await consumed(page);
 const priorUrl=page.url(),posts=requests.filter(v=>v.method==='POST').length;await worker.evaluate(async()=>{for(const client of await self.clients.matchAll({type:'window',includeUncontrolled:true}))client.postMessage({type:'codex-notification-target',target:{threadId:'other',turnId:'current'}});});await new Promise(resolve=>setTimeout(resolve,120));assert.equal(page.url(),priorUrl);assert.equal(requests.filter(v=>v.method==='POST').length,posts,'foreign-thread message must not navigate/release work');
 authenticated=false;const expired=await context.newPage();await expired.goto(origin+'/sessions/approval');await expired.getByLabel('管理员密码').waitFor();await checkPush('foreground-login-page',1,'approval');await deliver({threadId:'approval',turnId:'current',requestId:'request:1',kind:'approval'});assert.equal(new URL(expired.url()).searchParams.get('requestId'),'request:1','route probing and target acknowledgment must preserve the target before login');await expired.getByLabel('管理员密码').fill('isolated-password');await expired.getByRole('button',{name:'登录',exact:true}).click();await until(async()=>await expired.locator('[data-request-id="request:1"]').count()===1&&await expired.locator('[data-request-id="request:1"]').evaluate(el=>el===document.activeElement),'login must preserve request target');
 await expired.screenshot({path:evidence+'/approval-after-login.png'});assert.deepEqual(errors,[]);
 await consumed(expired);await checkPush('foreground-current-thread-after-login',0,'approval');
 for(const [id,params,selector]of [['failed','turnId=current&itemId=item-24&kind=failed','[data-turn-id="current"] .turn-outcome[data-kind="failed"]'],['input','turnId=current&itemId=question:1&kind=input','[data-item-id="question:1"]']]){const targetPage=await context.newPage();await targetPage.setViewportSize({width:390,height:844});await targetPage.goto(origin+'/sessions/'+id+'?notification=1&'+params);await until(async()=>await targetPage.locator(selector).count()===1&&await targetPage.locator(selector).evaluate(el=>el===document.activeElement),'mobile failed/input target must focus');if(id==='input'){await targetPage.getByRole('radio',{name:'是',exact:true}).check();assert.equal(await targetPage.getByRole('button',{name:'发送回答'}).isEnabled(),true);}await targetPage.screenshot({path:evidence+'/'+id+'-390.png'});await targetPage.close();}
 const lagging=await context.newPage(),beforeFailure=snapshot('lagging-failure');beforeFailure.thread.turns[0].status='inProgress';await lagging.route('**/api/sessions/lagging-failure',route=>route.fulfill({json:beforeFailure}));await lagging.goto(origin+'/sessions/lagging-failure');await lagging.locator('[data-item-id="item-24"]').waitFor();await until(async()=>[...streams].some(stream=>stream.threadId==='lagging-failure'),'failure fixture must have a real stream');await deliver({threadId:'lagging-failure',turnId:'current',itemId:'item-24',kind:'failed'});await new Promise(resolve=>setTimeout(resolve,60));assert.equal(await lagging.locator('[data-item-id="item-24"]').evaluate(el=>el===document.activeElement),false,'a failed target must not fall back to an answer before its SSE error arrives');const failurePatch={id:'notify:1',threadId:'lagging-failure',revision:1,kind:'turn',patch:{turn:{id:'current',status:'failed',error:{message:'延迟到达的隔离失败说明'}}}};for(const stream of streams)if(stream.threadId==='lagging-failure')stream.write('event: change\ndata: '+JSON.stringify(failurePatch)+'\n\n');await until(async()=>await lagging.locator('[data-turn-id="current"] .turn-outcome[data-kind="failed"]').count()===1&&await lagging.locator('[data-turn-id="current"] .turn-outcome[data-kind="failed"]').evaluate(el=>el===document.activeElement),'failure target must await the bounded DOM retry for the actual error card');await lagging.close();
 await writeFile(evidence+'/result.json',JSON.stringify({result:'PASS',compiled,mode:'real Chrome/React/HTTP/SSE/ServiceWorker current-route probe and MessageChannel ack; no OS click',routeProbes,pushChecks,requests,resources,errors},null,2));
 if(process.argv.includes('--os-probe')){
  await context.grantPermissions(['notifications']);await page.bringToFront();await page.locator('.composer textarea').focus();await page.locator('.timeline').evaluate(el=>el.scrollTop=el.scrollHeight);
  const osFocusCdp=await context.newCDPSession(page);await osFocusCdp.send('Emulation.setFocusEmulationEnabled',{enabled:false});const osCover=await context.newPage();await osCover.goto('about:blank');await osCover.bringToFront();
  const cdp=await context.newCDPSession(page),registrations=[];cdp.on('ServiceWorker.workerRegistrationUpdated',event=>registrations.push(...event.registrations));await cdp.send('ServiceWorker.enable');await until(async()=>registrations.some(reg=>reg.scopeURL===origin+'/'),'notification registration must be known');
  const registration=registrations.find(reg=>reg.scopeURL===origin+'/');await cdp.send('ServiceWorker.deliverPushMessage',{origin,registrationId:registration.registrationId,data:JSON.stringify({title:'任务完成',threadId:'target',turnId:'current',itemId:'item-0',kind:'complete'})});
  await until(async()=>await worker.evaluate(async()=> (await self.registration.getNotifications()).some(n=>n.data?.itemId==='item-0')),'real registered notification must exist');
  await writeFile(evidence+'/os-waiting.json',JSON.stringify({title:'任务完成',body:'点击查看本轮答复',origin,expiresAt:new Date(Date.now()+120_000).toISOString(),mode:'headed isolated Chrome; CDP injects Push only, Windows click awaits human'},null,2));console.log('OS_READY '+evidence+'/os-waiting.json');
  const deadline=Date.now()+120_000;let clicked=false;while(Date.now()<deadline){if(await page.locator('[data-item-id="item-0"]').evaluate(el=>el===document.activeElement)){clicked=true;break;}await new Promise(resolve=>setTimeout(resolve,500));}
  await page.screenshot({path:evidence+'/os-final.png'});await writeFile(evidence+'/os-result.json',JSON.stringify({clicked,registeredNotification:true,location:page.url(),mode:'actual OS click is confirmed only with human observation; exact DOM focus recorded'},null,2));console.log('OS_RESULT '+clicked);
 }
 await context.close();
 console.log('PASS notification routes, real worker messages, exact focus, bounded history, login target preservation');
}catch(error){const pages=browser?.contexts().flatMap(context=>context.pages())??[];await writeFile(evidence+'/failure-resources.json',JSON.stringify(resources,null,2));for(let i=0;i<pages.length;i++){await pages[i].screenshot({path:evidence+'/failure-'+i+'.png',timeout:3000}).catch(()=>{});await writeFile(evidence+'/failure-'+i+'.html',await pages[i].content().catch(()=>''));}await writeFile(evidence+'/failure.json',JSON.stringify({message:error.message,stack:error.stack,pushChecks,requests,resources,errors,urls:pages.map(page=>page.url())},null,2));throw error;
}finally{await browser?.close();for(const stream of streams)stream.end();await vite.close();}
