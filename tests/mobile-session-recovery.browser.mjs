import assert from 'node:assert/strict';
import {createServer} from 'vite';
import {chromium} from 'playwright';
import {openSessionSearch,withSessionFilters} from './fixtures/sidebar-controls.mjs';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {resolve,extname} from 'node:path';
import {createHash} from 'node:crypto';

const distArg=process.argv.find(arg=>arg.startsWith('--dist-dir=')),compiled=!!distArg,dist=distArg?resolve(distArg.slice(11)):null;
const html=compiled?await readFile(resolve(dist,'index.html')):null,main=compiled?html.toString().match(/<script[^>]+src="([^"]+)"/)[1]:null;
const csp=compiled?(await readFile('src/server/app.ts','utf8')).match(/reply\.header\('content-security-policy', "([^"]+)"\)/)[1]:null;
const evidence=resolve('.local/mobile-session-implementation/green-'+Date.now());await mkdir(resolve(evidence,'temp'),{recursive:true});
const requests=[],streams=new Set(),held=[],readyHeld=[],results=[],errors=[];let mode='ok',holdHandshake=false,listGeneration=0;
const project={id:'isolated-project',name:'隔离项目',path:'C:/isolated/project'};
const rows=tag=>Array.from({length:8},(_,i)=>({id:(tag||'task')+'-'+i,name:(tag||'隔离任务')+' '+i,cwd:project.path,createdAt:100-i,updatedAt:100-i}));
const reply=(res,data,status=200)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(data));};
const server=await createServer({cacheDir:resolve('.local/vite'),server:{host:'127.0.0.1',port:0,strictPort:true},plugins:[{name:'isolated-recovery',configureServer(server){server.middlewares.use((req,res,next)=>{
 const url=new URL(req.url,'http://fixture');if(compiled){res.setHeader('content-security-policy',csp);res.setHeader('x-content-type-options','nosniff');}
 if(!url.pathname.startsWith('/api/')){
  if(!compiled)return next();const pagePath=url.pathname==='/'||/^\/sessions\/[a-zA-Z0-9-]+$/.test(url.pathname),asset=/^\/assets\/[a-zA-Z0-9_.-]+\.(js|css|woff2|png|svg)$/.test(url.pathname)||['/icon.svg','/sw.js','/manifest.webmanifest'].includes(url.pathname);if(!pagePath&&!asset){res.writeHead(404).end();return;}
  const file=pagePath?resolve(dist,'index.html'):resolve(dist,'.'+url.pathname),mime={'.js':'text/javascript','.css':'text/css','.html':'text/html','.svg':'image/svg+xml','.png':'image/png','.woff2':'font/woff2','.webmanifest':'application/manifest+json'};void readFile(file).then(bytes=>{res.writeHead(200,{'content-type':mime[extname(file)]??'application/octet-stream'});res.end(bytes);}).catch(()=>res.writeHead(404).end());return;
 }
 const entry={path:url.pathname,query:Object.fromEntries(url.searchParams),mode,closed:false};requests.push(entry);res.on('close',()=>entry.closed=true);
 if(url.pathname.endsWith('/events')){res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache'});res.write('retry: 100\n\n');const ready=()=>res.write('event: ready\ndata: '+JSON.stringify({instance:'mobile',sessions:listGeneration,projectCatalog:0,usage:0})+'\n\n');if(holdHandshake)readyHeld.push(ready);else ready();streams.add(res);res.on('close',()=>streams.delete(res));return;}
 if(url.pathname==='/api/auth/session')return reply(res,{authenticated:true,csrfToken:'isolated'});
 if(url.pathname==='/api/projects')return reply(res,{projects:[project],workRoot:'C:/isolated'});
 if(url.pathname==='/api/project-catalog')return reply(res,{state:'ready',projects:[],workspaces:[]});
 if(url.pathname==='/api/sessions'){
  const tag=url.searchParams.get('searchTerm')??'',cursor=url.searchParams.get('cursor'),answer=()=>reply(res,{data:rows(tag).slice(cursor?5:0,cursor?8:5),nextCursor:cursor?null:'isolated-page-2'});
  if(mode==='fail')return reply(res,{error:'隔离共享状态暂不可用',code:'SHARED_STATE_UNAVAILABLE'},503);if(mode==='hold'){held.push({entry,res,answer});return;}return answer();
 }
 if(/^\/api\/sessions\/[^/]+$/.test(url.pathname))return reply(res,{thread:{id:url.pathname.split('/').at(-1),name:'隔离会话',turns:[]},phase:'IDLE',pending:[],epoch:'isolated',revision:0,syncCursor:'isolated:0'});
 if(url.pathname.endsWith('/status'))return reply(res,{resync:false});if(url.pathname==='/api/account/usage')return reply(res,{accountId:null,updatedAt:Date.now(),rateLimits:null,resetSupported:false});if(url.pathname==='/api/models')return reply(res,{data:[]});if(url.pathname==='/api/permission-modes')return reply(res,{modes:[]});return reply(res,{});
 });}}]});await server.listen();const origin='http://127.0.0.1:'+server.httpServer.address().port;let context;
const emit=(revision=1)=>{const generation=++listGeneration;for(const stream of streams)stream.write('event: sessions\ndata: '+JSON.stringify({revision,generation})+'\n\n');};
const until=async(check,label)=>{const deadline=Date.now()+15000;while(!await check()){assert.ok(Date.now()<deadline,label);await new Promise(r=>setTimeout(r,30));}};
const pause=ms=>new Promise(r=>setTimeout(r,ms));
try{
 context=await chromium.launchPersistentContext(resolve(evidence,'profile'),{channel:'chrome',headless:true,serviceWorkers:'block',env:{...process.env,TEMP:resolve(evidence,'temp'),TMP:resolve(evidence,'temp')}});
 await context.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
 for(const width of [1280,390]){
  const beforeEntry=requests.length;
  mode='ok';const page=await context.newPage();page.on('pageerror',error=>errors.push(error.message));await page.setViewportSize({width,height:900});
  await page.addInitScript(()=>{localStorage.clear();window.recoveryVisibility='visible';Object.defineProperty(document,'visibilityState',{configurable:true,get:()=>window.recoveryVisibility});window.recoveryBudgets=[];const timeout=AbortSignal.timeout.bind(AbortSignal);AbortSignal.timeout=ms=>{window.recoveryBudgets.push(ms);return timeout(ms===40000?1000:ms);};});
  const navigation=await page.goto(origin,{waitUntil:'domcontentloaded',timeout:60000});if(compiled)assert.equal(navigation.headers()['content-security-policy'],csp);
  const list=()=>requests.filter(request=>request.path==='/api/sessions'),idle=async()=>await page.locator('nav.recent').getAttribute('aria-busy')==='false',links=()=>page.locator('.session-link').count(),alert=()=>page.getByRole('alert').filter({hasText:'最近会话同步失败'});
  const hide=async()=>{await page.evaluate(()=>{window.recoveryVisibility='hidden';document.dispatchEvent(new Event('visibilitychange'));});await until(()=>streams.size===0,'hidden page releases its stream');};
  const wake=()=>page.evaluate(()=>{window.recoveryVisibility='visible';document.dispatchEvent(new Event('visibilitychange'));for(const kind of ['focus','pageshow','online'])window.dispatchEvent(new Event(kind));});
  await page.getByRole('button',{name:'展开左侧栏',exact:true}).click();await withSessionFilters(page,filters=>filters.getByRole('combobox',{name:'会话分组方式'}).selectOption('flat'));
  // The second cold page also reconciles the list generation advanced by the first.
  if(listGeneration>0)await until(()=>requests.slice(beforeEntry).some(r=>r.path==='/api/sessions'&&r.query.recovery==='shared-update'&&r.closed),'cold list generation reconciled before measuring focus');
  await until(async()=>streams.size===1&&await links()===5&&await idle(),'initial list must settle');const quiet=list().length;await wake();await pause(250);assert.equal(list().length,quiet,'already-visible synchronized focus/pageshow/online must remain quiet');
  await page.getByRole('button',{name:'加载更多',exact:true}).click();await until(async()=>await links()===8&&await idle(),'load more must preserve both pages');
  mode='fail';emit();await alert().waitFor();assert.equal(await links(),8);
  const holdSecondPage=async version=>{
   mode='hold';emit(version);await until(()=>held.some(item=>!item.entry.closed&&!item.entry.query.cursor),'first retained page must start');
   held.find(item=>!item.entry.closed&&!item.entry.query.cursor).answer();
   await until(()=>held.some(item=>!item.entry.closed&&item.entry.query.cursor==='isolated-page-2'),'second retained page follows its cursor');
  };
  await holdSecondPage(2);
  await hide();const hiddenCount=list().length;
  for(const item of held.filter(item=>!item.entry.closed))item.answer();
  for(let n=0;n<50;n++)emit(10+n);
  await pause(200);assert.equal(list().length,hiddenCount,'hidden changes start no list reads');
  mode='ok';holdHandshake=true;await wake();await until(()=>readyHeld.length===1,'stream reconnects');
  assert.equal(list().length,hiddenCount,'unfinished handshake must not trigger reads');
  holdHandshake=false;readyHeld.shift()();
  await until(async()=>await idle()&&list().length===hiddenCount+2,'one missed generation refreshes both retained pages once');
  assert.ok(list().slice(hiddenCount).every(request=>request.query.recovery==='shared-update'&&!request.query.refresh));
  assert.equal(await links(),8);assert.equal(await alert().count(),0);

  await hide();mode='fail';emit();await wake();await alert().waitFor();assert.equal(await links(),8,'failed update preserves rows');
  // At phone width the dismissible alert covers the top toolbar.
  if(width===390)await alert().getByRole('button',{name:'关闭会话同步提醒',exact:true}).click();
  mode='ok';const manualStart=list().length;await page.getByRole('button',{name:'刷新最近会话',exact:true}).click();
  await until(async()=>await idle()&&await alert().count()===0,'manual retry clears failure');
  assert.ok(list()[manualStart].query.refresh==='true'&&list()[manualStart].query.recovery==='manual');
  mode='hold';emit(200);await alert().filter({hasText:'读取超时'}).waitFor();
  assert.ok(await page.evaluate(()=>recoveryBudgets.includes(40000)),'list timeout must be 40 seconds');
  await hide();mode='ok';emit();await wake();await until(async()=>await idle()&&await alert().count()===0,'a changed list recovers after timeout');

  const search=await openSessionSearch(page);await search.fill('alpha');await until(async()=>await links()===5&&(await page.locator('.session-link').first().textContent()).includes('alpha')&&await idle(),'search identity replaces previous rows');
  await page.getByRole('button',{name:'加载更多',exact:true}).click();await until(async()=>await links()===8&&await idle(),'search next page loads');
  await hide();const searchStart=list().length;emit();await wake();await until(async()=>list().length===searchStart+2&&await idle(),'changed search pages recover');
  assert.ok(list().slice(searchStart).every(request=>request.query.searchTerm==='alpha'));assert.deepEqual(list().slice(searchStart).map(request=>request.query.cursor??null),[null,'isolated-page-2']);
  await withSessionFilters(page,filters=>filters.getByRole('combobox',{name:'会话分组方式'}).selectOption('project'));const group=page.locator('.project-session-group').first();await until(()=>group.count().then(Boolean),'project group missing');
  assert.equal(await group.locator('.session-link').count(),3);await group.getByRole('button',{name:'更多',exact:true}).click();assert.equal(await group.locator('.session-link').count(),6);
  await group.locator('.project-session-toggle').click();await hide();const groupedStart=list().length;await wake();await until(()=>streams.size===1,'grouped view reconnects');await pause(250);
  assert.equal(list().length,groupedStart);assert.equal(await group.locator('.project-session-toggle').getAttribute('aria-expanded'),'false');await group.locator('.project-session-toggle').click();assert.equal(await group.locator('.session-link').count(),6,'shown count survives recovery');
  await page.locator('.session-link').first().click();await until(async()=>await page.locator('.session-actions-trigger').getAttribute('aria-busy')==='false','fake session settles');await pause(300);if(width<=1280)await page.getByRole('button',{name:'展开左侧栏',exact:true}).click();await hide();const sessionStart=list().length;await wake();
  const threadStream=()=>[...streams].find(stream=>/^\/api\/sessions\/[^/]+\/events/.test(stream.req.url));
  await until(async()=>!!threadStream()&&await page.locator('.connection.online').count()===1,'the thread stream must be ready after foreground history recovery');
  assert.equal(list().length,sessionStart,'stable thread return keeps sidebar');
  const original=threadStream();original.end();await until(()=>threadStream()&&threadStream()!==original,'the native EventSource reconnects');
  await pause(250);assert.equal(list().length,sessionStart,'unchanged transport reconnect keeps sidebar');
  const burstStart=list().length;await holdSecondPage(300);assert.equal(list().length,burstStart+2,'active multi-page read missing');
  for(let n=0;n<50;n++)emit(400+n);await pause(150);mode='ok';for(const item of held.filter(item=>!item.entry.closed))item.answer();
  await until(async()=>list().length>=burstStart+4&&await idle(),'active read drains pending changes');assert.equal(list().length-burstStart,4,'50 events produce one active and one pending page set');
  await page.screenshot({path:resolve(evidence,'recovered-'+width+'.png')});results.push({width,noHiddenReads:true,unchangedReconnectReads:0,changedPages:2,searchIdentityRetained:true,shownCountAndCollapseRetained:true,errorRecovery:true,listDeadline40000:true,activePlusOnePending:true});await page.close();
 }
 if(!compiled)for(const width of [1280,390]){const page=await context.newPage();await page.setViewportSize({width,height:900});await page.goto(origin+'/tests/interaction-followup.html',{waitUntil:'domcontentloaded',timeout:60000});await page.waitForFunction(()=>/^(PASS|FAIL)/.test(document.querySelector('#result')?.textContent??''),{},{timeout:60000});const text=await page.locator('#result').textContent();assert.match(text,/^PASS/);results.push({width,interactionFixture:text});await page.close();}
 assert.deepEqual(errors,[]);const identity=compiled?{main,sha256:createHash('sha256').update(await readFile(resolve(dist,'.'+main))).digest('hex')}:null;await writeFile(resolve(evidence,'result.json'),JSON.stringify({compiled,dist,identity,visibility:'deterministic browser visibility simulation, not real-device lock-screen proof',timeout:'40 seconds scaled to 1000ms for timeout branch only',results,requests,errors},null,2));console.log('PASS mobile session recovery '+evidence);
}catch(error){for(const page of context?.pages()??[])await page.screenshot({path:resolve(evidence,'failure.png')}).catch(()=>{});await writeFile(resolve(evidence,'failure.json'),JSON.stringify({message:error.message,stack:error.stack,results,requests,errors},null,2));throw error;}
finally{await context?.close();for(const stream of streams)stream.end();for(const item of held)if(!item.entry.closed)item.res.end();await server.close();}
