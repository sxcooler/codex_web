import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {createServer} from 'vite';
import {chromium} from 'playwright';

await mkdir('.local/runtime-idle',{recursive:true});
const requests=[],streams=new Set(),errors=[],visuals=[];let deferred=false,holdMessage,messageClosed=false;
const json=(response,value,status=200)=>{response.writeHead(status,{'content-type':'application/json'});response.end(JSON.stringify(value));};
let rejectNextStream=false;
const server=await createServer({cacheDir:'.local/runtime-idle/viewer-vite',server:{host:'127.0.0.1',port:0},plugins:[{name:'viewer-api',configureServer(vite){vite.middlewares.use((request,response,next)=>{
  const url=new URL(request.url,'http://localhost'),path=url.pathname;if(!path.startsWith('/api/'))return next();requests.push({path,mode:request.headers['x-codex-read-mode'],method:request.method});
  if(path==='/api/auth/session')return json(response,{authenticated:true,csrfToken:'test'});
  if(path==='/api/state/events'&&rejectNextStream){rejectNextStream=false;return json(response,{error:'Temporarily unavailable'},503);}
  if(path.endsWith('/events')){response.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache'});response.write('event: ready\ndata: {}\n\n');const stream={path,response};streams.add(stream);request.on('close',()=>streams.delete(stream));return;}
  if(deferred&&request.headers['x-codex-read-mode']==='passive')return json(response,{deferred:true});
  if(path==='/api/account/usage')return json(response,{accountId:'viewer',updatedAt:Date.now(),rateLimits:{primary:{usedPercent:17}},resetSupported:false});
  if(path==='/api/projects')return json(response,{projects:[]});
  if(path==='/api/project-catalog')return json(response,{projects:[],workspaces:[],state:'ready'});
  if(path==='/api/sessions')return json(response,{data:[{id:'viewer',name:'Known snapshot'}],nextCursor:null});
  if(path==='/api/settings')return json(response,{runtime:{},webRestart:{available:false,status:'idle'}});
  if(path.endsWith('/messages')){messageClosed=false;response.on('close',()=>messageClosed=true);holdMessage=()=>json(response,{accepted:true});return;}
  if(path==='/api/sessions/viewer')return json(response,{thread:{id:'viewer',name:'Known session',turns:[]},phase:'IDLE',pending:[],epoch:'viewer',revision:0,syncCursor:'viewer:0'});
  if(path.endsWith('/status'))return json(response,{epoch:'viewer',revision:0,resync:false});
  return json(response,{});
});}}]});
await server.listen();const origin=`http://127.0.0.1:${server.httpServer.address().port}`;
const browser=await chromium.launch({...(process.platform==='win32'?{channel:'msedge'}:{}),headless:true}),context=await browser.newContext({locale:'zh-CN'});
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const until=async(check,message)=>{const end=Date.now()+10000;while(!await check()){assert.ok(Date.now()<end,message);await new Promise(resolve=>setTimeout(resolve,20));}};
const reads=()=>requests.filter(r=>['/api/account/usage','/api/sessions','/api/project-catalog'].includes(r.path));
const emit=(event,value={})=>{for(const stream of streams)stream.response.write(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`);};
const requestPaths=from=>requests.slice(from).map(({method,path})=>`${method} ${path}`);
const setActive=async(page,active,event='visibilitychange')=>page.evaluate(({active,event})=>{window.viewerVisible=active;window.viewerOnline=active;document.dispatchEvent(new Event(event));if(event!=='visibilitychange')window.dispatchEvent(new Event(event));},{active,event});
try{
  const page=await context.newPage();page.on('pageerror',error=>errors.push(error.message));await page.addInitScript(()=>{window.viewerVisible=false;window.viewerOnline=true;Object.defineProperty(document,'visibilityState',{get:()=>window.viewerVisible?'visible':'hidden'});Object.defineProperty(navigator,'onLine',{get:()=>window.viewerOnline});});
  await page.goto(origin);await page.locator('.account-usage-button').waitFor();await delay(350);
  assert.equal(reads().length,0,'Hidden initial page must not read usage/list/catalog');assert.equal(streams.size,0,'Hidden initial page must not subscribe');
  await setActive(page,true);await until(()=>streams.size===1&&reads().filter(r=>r.mode!=='passive').length===3,'First view reads one active snapshot per resource');await delay(350);
  assert.deepEqual(reads().map(r=>r.path).sort(),['/api/account/usage','/api/project-catalog','/api/sessions']);
  const settled=requests.length;
  for(const event of ['focus','pageshow','online'])await page.evaluate(event=>window.dispatchEvent(new Event(event)),event);
  emit('ready');await delay(350);assert.deepEqual(requestPaths(settled),[],'Duplicate lifecycle and bare ready issue no requests');
  deferred=true;emit('sessions',{revision:5});emit('ready');await until(()=>requests.length>settled,'Session invalidation reads the recent list');await delay(200);
  assert.deepEqual(requestPaths(settled),['GET /api/sessions']);assert.equal(requests.at(-1).mode,'passive');
  assert.ok((await page.locator('.sidebar').textContent()).includes('Known snapshot'),'Deferred keeps old rows');assert.equal(await page.locator('.usage-headline').textContent(),' · 83%');
  deferred=false;
  const catalogStart=requests.length;
  emit('project-catalog-invalidated');await until(()=>requests.length>=catalogStart+2,'Catalog invalidation reads both project resources');await delay(200);
  assert.deepEqual(requestPaths(catalogStart).sort(),['GET /api/project-catalog','GET /api/projects']);
  assert.ok(requests.slice(catalogStart).every(r=>r.mode==='passive'),'Catalog invalidation does not wake the runtime');
  const usageStart=requests.length;
  emit('usage-invalidated');emit('usage',{accountId:'viewer',updatedAt:Date.now(),rateLimits:{primary:{usedPercent:21}},resetSupported:false});
  await until(()=>page.locator('.usage-headline').textContent().then(text=>text===' · 79%'),'Usage is updated from the pushed snapshot');await delay(200);
  assert.deepEqual(requestPaths(usageStart),[],'Usage push does not trigger an HTTP read');
  for(const [name,hide,show] of [
    ['pagehide/pageshow',()=>setActive(page,false,'pagehide'),()=>setActive(page,true,'pageshow')],
    ['offline/online',()=>page.evaluate(()=>window.dispatchEvent(new Event('offline'))),()=>page.evaluate(()=>window.dispatchEvent(new Event('online')))]
  ]){
    const start=requests.length;
    await hide();await until(()=>streams.size===0,`${name} closes global SSE`);await delay(250);
    assert.deepEqual(requestPaths(start),[],`${name} suspends native work`);
    await show();await until(()=>streams.size===1,`${name} restores global SSE`);await delay(350);
    assert.deepEqual(requestPaths(start),['GET /api/state/events'],`${name} only restores the stream`);
  }
  await setActive(page,false);await until(()=>streams.size===0,'Home page disconnects');
  const refused=requests.length;rejectNextStream=true;await setActive(page,true);
  await until(()=>streams.size===1,'Home stream recovers after a terminal refusal with valid credentials');
  assert.deepEqual(requestPaths(refused),['GET /api/state/events','GET /api/auth/session','GET /api/state/events']);
  const second=await context.newPage();second.on('pageerror',error=>errors.push(error.message));await second.clock.install();await second.goto(origin+'/sessions/viewer');await until(()=>streams.size===2,'Second visible session has independent SSE');await setActive(page,false);await until(()=>streams.size===1,'Hiding one viewer keeps the other');
  await second.locator('.connection.online').waitFor();await delay(300);
  const healthy=requests.length;
  for(let tick=0;tick<3;tick++){
    await second.clock.runFor(15_000);emit('ping');await delay(100);
  }
  assert.deepEqual(requestPaths(healthy),[],'A healthy visible session with heartbeats does not poll');
  await second.getByLabel('继续这个会话',{exact:true}).fill('Keep submitted work');await second.getByRole('button',{name:'发送',exact:true}).click();await until(()=>!!holdMessage,'Message submitted');
  await second.evaluate(()=>{window.viewerVisible=false;Object.defineProperty(document,'visibilityState',{get:()=>window.viewerVisible?'visible':'hidden'});document.dispatchEvent(new Event('visibilitychange'));});await until(()=>streams.size===0,'Session visibility closes SSE');assert.equal(requests.filter(r=>/\/(interrupt|unsubscribe|release|abort)$/.test(r.path)).length,0,'Hiding never sends task lifecycle writes');
  assert.equal(messageClosed,false,'Visibility must not abort a submitted message');holdMessage();holdMessage=undefined;await until(()=>messageClosed,'Submitted response settles while hidden');assert.equal(requests.filter(r=>r.path.endsWith('/messages')).length,1,'Visibility never resubmits work');
  await second.evaluate(()=>{window.viewerVisible=true;document.dispatchEvent(new Event('visibilitychange'));});await until(()=>streams.size===1,'Session resumes');
  await second.setViewportSize({width:1440,height:900});await second.goto(origin+'/settings?section=web');await second.locator('.settings-maintenance').waitFor();
  for(const width of [1440,390])for(const locale of ['zh-CN','en']){
    await second.setViewportSize({width,height:900});await second.locator('.language-preference select').selectOption(locale);
    const buttons=second.locator('.settings-maintenance .actions button');assert.equal(await buttons.count(),3,'Existing maintenance controls remain; reclamation has no user button');assert.equal(await second.getByRole('button',{name:/回收|reclaim/i}).count(),0);
    const refresh=buttons.nth(0);await refresh.focus();await second.keyboard.press('Tab');assert.equal(await buttons.nth(1).evaluate(button=>button===document.activeElement),true,'Tab moves from model refresh to the existing Codex restart');await second.keyboard.press('Shift+Tab');assert.equal(await refresh.evaluate(button=>button===document.activeElement&&button.matches(':focus-visible')),true,'Existing refresh control has visible keyboard focus');
    const layout=await buttons.evaluateAll(buttons=>buttons.map(button=>{const rect=button.getBoundingClientRect();return {x:rect.x,y:rect.y,width:rect.width,height:rect.height};}));
    for(let index=1;index<layout.length;index++){const prior=layout[index-1],current=layout[index];assert.ok(current.y>=prior.y+prior.height+4||current.x>=prior.x+prior.width+4,'Adjacent maintenance buttons have space when aligned or wrapped');}
    assert.equal(await second.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);const screenshot=`.local/runtime-idle/viewer-auto-${locale}-${width}.png`;await second.screenshot({path:screenshot});visuals.push({width,locale,noReclaimControl:true,keyboardFocus:true,adjacentSpacing:true,layout,screenshot});
  }
  assert.ok(!requests.some(request=>request.path==='/api/runtime/reclaim'),'Viewer recovery never calls a manual reclaim API');
  await second.close();await until(()=>streams.size===0,'No stream remains after closing the last visible viewer');
  const hiddenStart=requests.length;await page.goto(origin+'/sessions/viewer');await page.locator('.account-usage-button').waitFor();await delay(250);assert.ok(!requests.slice(hiddenStart).some(r=>/models|permission-modes|sessions|account\/usage|project-catalog/.test(r.path)),'Hidden initial session does not start native display reads');
  await setActive(page,true);await page.locator('.connection.online').waitFor();assert.equal(await page.locator('.session-title').textContent(),'Known session','First visible session loads its snapshot');assert.deepEqual([...streams].map(stream=>stream.path),['/api/sessions/viewer/events']);
  const steady=requests.length;
  await setActive(page,false);await until(()=>streams.size===0,'Settled session hides');await delay(250);assert.deepEqual(requestPaths(steady),[]);
  await setActive(page,true);await page.locator('.connection.online').waitFor();await delay(350);assert.deepEqual(requestPaths(steady),['GET /api/sessions/viewer/events'],'A warm settled session restores only its stream');
  await setActive(page,false);await until(()=>streams.size===0,'Session stream closes before hidden settings navigation');
  const settingsStart=requests.length;await page.goto(origin+'/settings?section=web');await page.locator('.web-settings').waitFor();await delay(200);assert.ok(!requests.slice(settingsStart).some(r=>r.path==='/api/settings'),'Hidden Web settings does not start native settings reads');
  assert.deepEqual(errors,[]);
  await writeFile('.local/runtime-idle/viewer-result.json',JSON.stringify({visibility:'Deterministic browser visibility and online-event simulation; actual SSE transport and POST requests',reclamation:'Server-controlled; no browser reclaim button or manual API call',visuals,errors,requests},null,2));
  console.log('PASS viewer: hidden initial, SSE-only warm return, scoped invalidations, healthy stream without polls, independent viewers, pending submission, settings layout and keyboard');
}finally{holdMessage?.();for(const stream of streams)stream.response.end();await context.close();await browser.close();await server.close();}
