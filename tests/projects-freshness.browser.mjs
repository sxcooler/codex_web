import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {createServer} from 'vite';
import {chromium} from 'playwright';
import viteConfig from '../vite.config.ts';

// Browser plugin not available; exercise the real page against isolated HTTP/SSE fixtures.
const artifacts='.local/projects-freshness';await mkdir(artifacts,{recursive:true});
const calls=[],errors=[],consoleErrors=[],checks=[],held=[];
let holdScan=false;
let projects,catalog,holdCatalog=false,holdProjects=false,catalogFailure=false,projectsFailure=false;
const reset=()=>{projects=[{id:'one',name:'Original directory',path:'C:/work/old'}];catalog={state:'ready',projects:[{id:'native-one',name:'Original project',roots:[{path:'C:/work/old',workspaceId:'one',available:true}]}],workspaces:[{workspaceId:'one',nativeProjectId:'native-one',status:'synced'}]};};reset();
const json=(res,data,status=200)=>{if(res.destroyed)return;res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(data));};
const server=await createServer({...viteConfig,configFile:false,cacheDir:artifacts+'/vite',server:{...viteConfig.server,host:'127.0.0.1',port:4188,strictPort:true},plugins:[...viteConfig.plugins,{name:'project-freshness-fixture',configureServer(vite){vite.middlewares.use((req,res,next)=>{
 const path=new URL(req.url,'http://fixture').pathname;if(!path.startsWith('/api/'))return next();calls.push({path,method:req.method,mode:req.headers['x-codex-read-mode']??'foreground'});
 if(path==='/api/auth/session')return json(res,{authenticated:true,csrfToken:'fixture'});
 if(path==='/api/project-catalog'||path==='/api/projects'){
  const isCatalog=path==='/api/project-catalog',failure=isCatalog?catalogFailure:projectsFailure,value=structuredClone(isCatalog?catalog:{projects,workRoot:'C:/work'});
  const finish=()=>json(res,failure?{error:isCatalog?'Catalog unavailable':'Workspace unavailable'}:value,failure?503:200);
  if(isCatalog?holdCatalog:holdProjects){held.push({path,finish});return;}return finish();
 }
 if(path==='/api/projects/refresh'){const finish=()=>json(res,{projects,workRoot:'C:/work'});if(holdScan){held.push({path,finish});return;}return finish();}
 if(path==='/api/sessions')return json(res,{data:[],nextCursor:null});
 if(path==='/api/models')return json(res,{data:[]});
 if(path==='/api/permission-modes')return json(res,{modes:[]});
 if(path.endsWith('/files'))return json(res,{files:[{path:'confirmed.txt',type:'file'}]});
 return json(res,{});
 });}}]});
await server.listen();const origin='http://127.0.0.1:4188',browser=await chromium.launch({channel:'chrome',headless:true});
const until=async(check,message)=>{const end=Date.now()+8000;while(!await check()){assert.ok(Date.now()<end,message);await new Promise(resolve=>setTimeout(resolve,25));}};
const reads=path=>calls.filter(call=>call.path===path&&call.method==='GET').length;
const event=page=>page.evaluate(()=>{
 window.__catalogVersion=(window.__catalogVersion??0)+1;
 window.__stream.dispatchEvent(new MessageEvent('project-catalog-invalidated',{data:JSON.stringify({generation:window.__catalogVersion})}));
});
const picker=page=>page.locator('.native-project-picker select').first();
const named=async(page,id)=>picker(page).locator(`option[value="native:${id}"]`).textContent();
const settle=()=>new Promise(resolve=>setTimeout(resolve,350));
let context,page;
const watch=page=>{page.on('pageerror',e=>errors.push(e.message));page.on('console',message=>{if(['error','warning'].includes(message.type()))consoleErrors.push(message.text());});};
try{
 context=await browser.newContext({locale:'zh-CN',viewport:{width:1440,height:900}});page=await context.newPage();watch(page);
 await page.addInitScript(()=>{
  window.__catalogVersion=0;window.__hidden=false;Object.defineProperty(document,'visibilityState',{get:()=>window.__hidden?'hidden':'visible'});
  window.EventSource=class extends EventTarget{
   constructor(){super();window.__stream=this;queueMicrotask(()=>this.dispatchEvent(new MessageEvent('ready',{data:JSON.stringify({instance:'fixture',projectCatalog:window.__catalogVersion,sessions:0,usage:0})})));}
   close(){}
  };
 });
 holdCatalog=true;await page.goto(origin);await until(()=>held.length===1,'initial catalog request held');
 catalog.projects[0].name='Updated during read';for(let i=0;i<8;i++)await event(page);held.shift().finish();await until(()=>held.length===1,'merged follow-up held');
 assert.equal(await picker(page).locator('option[value="native:native-one"]').count(),0,'invalidated response cannot publish an old generation');holdCatalog=false;held.shift().finish();
 await until(async()=>await named(page,'native-one')==='Updated during read','in-flight invalidation must trigger a follow-up read');await settle();
 assert.equal(reads('/api/project-catalog'),2,'a burst coalesces to one extra catalog read');assert.equal(reads('/api/projects'),2,'workspace participates in the same follow-up');checks.push('held response and invalidation burst');

 projects.push({id:'two',name:'New directory',path:'C:/work/new'});catalog.projects.push({id:'native-two',name:'New project',roots:[{path:'C:/work/new',workspaceId:'two',available:true}]});catalog.workspaces.push({workspaceId:'two',nativeProjectId:'native-two',status:'synced'});
 await event(page);await until(()=>picker(page).locator('option[value="native:native-two"]').count(),'cross-page addition');await picker(page).selectOption('native:native-two');
 await until(()=>page.locator('.project-picker + p').textContent().then(text=>text==='C:/work/new'),'addition updates directory description');assert.equal(await page.locator('.git-panel').count(),1);await until(()=>calls.some(call=>call.path==='/api/projects/two/files'),'file sidebar uses the new workspace endpoint');checks.push('cross-page add and file root');

 // A failed workspace read cannot claim the old path for an updated native root.
 projectsFailure=true;catalog.projects[1].roots[0].path='C:/work/moved';await event(page);await page.getByRole('alert').filter({hasText:'Workspace unavailable'}).waitFor();
 assert.equal(await picker(page).inputValue(),'native:native-two','selection survives incomplete workspace read');assert.equal(await page.locator('.git-panel').count(),0,'unconfirmed workspace cannot remain a file root');assert.equal(await page.locator('.project-picker + p').textContent(),'','unconfirmed workspace cannot display an old path');await page.screenshot({path:artifacts+'/workspace-failure.png'});
 catalog.projects[0].name='Catalog still updates';await event(page);await until(async()=>await named(page,'native-one')==='Catalog still updates','catalog can update while workspace fails');assert.equal(await page.getByRole('alert').filter({hasText:'Workspace unavailable'}).count(),1,'catalog success does not clear workspace error');
 projectsFailure=false;projects[1].path='C:/work/moved';await event(page);await until(()=>page.getByRole('alert').filter({hasText:'Workspace unavailable'}).count().then(count=>count===0),'workspace success clears its error');await until(()=>page.locator('.project-picker + p').textContent().then(text=>text==='C:/work/moved'),'workspace recovery updates path');
 catalogFailure=true;await event(page);await page.getByRole('status').filter({hasText:'Catalog unavailable'}).waitFor();assert.equal(await page.locator('.git-panel').count(),0,'failed catalog cannot verify file root');assert.equal(await picker(page).inputValue(),'native:native-two');await page.screenshot({path:artifacts+'/catalog-failure.png'});catalogFailure=false;await event(page);await until(()=>page.locator('.git-panel').count(),'catalog recovery');checks.push('independent source failures and recovery');

 // A complete but contradictory pair must not bind a workspace ID to the wrong root.
 const mismatchedReads=reads('/api/project-catalog');catalog.projects[1].roots[0].path='C:/work/inconsistent';await event(page);await until(()=>reads('/api/project-catalog')>=mismatchedReads+2,'root mismatch triggers one paired reconciliation');await until(()=>page.getByRole('button',{name:'重新读取目录',exact:true}).isEnabled(),'contradictory pair remains unconfirmed');assert.equal(await page.locator('.git-panel').count(),0);assert.equal(await page.locator('.project-picker + p').textContent(),'');await picker(page).selectOption('native:native-one');await until(()=>page.locator('.git-panel').count(),'other matched projects remain usable');catalog.projects[1].roots[0].path='C:\\WORK\\moved\\';await event(page);await until(()=>page.getByRole('button',{name:'刷新项目',exact:true}).isEnabled(),'normalized roots restore complete evidence');await picker(page).selectOption('native:native-two');await until(()=>page.locator('.project-picker + p').textContent().then(text=>text==='C:/work/moved'),'normalized root binds real directory');checks.push('C3 same-ID root mismatch and normalized recovery');
 projects=projects.filter(p=>p.id!=='two');catalog.projects=catalog.projects.filter(p=>p.id!=='native-two');catalog.workspaces=catalog.workspaces.filter(p=>p.workspaceId!=='two');await event(page);
 await until(()=>picker(page).locator('option[value="native:native-two"]').evaluate(option=>option.disabled),'removed selection remains pending');assert.equal(await picker(page).inputValue(),'native:native-two');assert.equal(await page.locator('.git-panel').count(),0,'removal cannot fall back to original workspace or work root');assert.equal(await page.locator('.project-picker + p').textContent(),'');checks.push('cross-page removal preserves selection without fallback');

 const beforeHidden=reads('/api/project-catalog');await page.evaluate(()=>{window.__hidden=true;document.dispatchEvent(new Event('visibilitychange'));});catalog.projects[0].name='Changed while hidden';await event(page);await settle();assert.equal(reads('/api/project-catalog'),beforeHidden,'hidden page does not read');
 await page.evaluate(()=>{window.__hidden=false;document.dispatchEvent(new Event('visibilitychange'));});await until(async()=>await named(page,'native-one')==='Changed while hidden','visible recovery reads shared project cycle');checks.push('hidden invalidation and recovery');

 holdCatalog=true;holdProjects=true;await event(page);await until(()=>held.length===2,'passive pair held');const beforeUpgrade=reads('/api/project-catalog');
 await page.evaluate(()=>{window.__hidden=true;document.dispatchEvent(new Event('visibilitychange'));window.__hidden=false;document.dispatchEvent(new Event('visibilitychange'));});await settle();
 holdCatalog=false;holdProjects=false;for(const request of held.splice(0))request.finish();await settle();
 assert.equal(reads('/api/project-catalog'),beforeUpgrade,'tab switch retains the pending read');
 assert.equal(calls.filter(call=>call.path==='/api/project-catalog').at(-1).mode,'passive');checks.push('in-flight read survives unchanged tab switch');

 holdCatalog=true;holdProjects=true;await event(page);await until(()=>held.length===2,'old project pair held');const beforeResume=reads('/api/project-catalog');
 await page.evaluate(()=>{window.__hidden=true;document.dispatchEvent(new Event('visibilitychange'));});
 catalog.projects[0].name='Foreground recovered';await event(page);
 await page.evaluate(()=>{window.__hidden=false;document.dispatchEvent(new Event('visibilitychange'));});
 holdCatalog=false;holdProjects=false;for(const request of held.splice(0))request.finish();
 await until(async()=>await named(page,'native-one')==='Foreground recovered','missed invalidation replaces the outdated pair');
 assert.equal(reads('/api/project-catalog'),beforeResume+1);checks.push('newer project generation during an in-flight read');

 holdCatalog=true;holdProjects=true;await event(page);await until(()=>held.length===2,'old authenticated pair held');await page.evaluate(()=>window.dispatchEvent(new Event('auth-lost')));await page.locator('.login input[type=password]').fill('fixture-password');catalog.projects[0].name='New authenticated state';catalog.projects[0].roots[0].path='C:/work/new-identity';projects[0].path='C:/work/new-identity';holdCatalog=false;holdProjects=false;await page.locator('.login button.primary').click();
 await until(async()=>await named(page,'native-one')==='New authenticated state','new authentication reads before old response is released');assert.equal(held.length,2);await picker(page).selectOption('native:native-one');for(const request of held.splice(0))request.finish();await settle();assert.equal(await named(page,'native-one'),'New authenticated state','old authentication cannot replace new authentication');assert.equal(await page.locator('.project-picker + p').textContent(),'C:/work/new-identity','old authentication cannot restore old file root');checks.push('authentication generation fence');

 holdCatalog=true;holdProjects=true;await event(page);await until(()=>held.length===2,'old pair before manual refresh');catalog.projects[0].name='Explicit refresh state';holdCatalog=false;holdProjects=false;await page.locator('.project-picker > button').click();await until(()=>calls.some(call=>call.path==='/api/projects/refresh'),'manual directory scan completed');
 await until(async()=>await named(page,'native-one')==='Explicit refresh state','manual refresh replaces old foreground request BEFORE releasing it');assert.equal(held.length,2,'old pair remains held');for(const request of held.splice(0))request.finish();assert.equal(calls.filter(call=>call.path==='/api/project-catalog').at(-1).mode,'foreground','explicit refresh retains foreground intent');checks.push('manual refresh during foreground read');
 await context.close();context=undefined;

 // Each source can stay unresolved while a new explicit pair publishes; late errors are fenced too.
 for(const source of ['catalog','projects'])for(const lateError of [false,true]){
  reset();holdCatalog=false;holdProjects=false;context=await browser.newContext({locale:'en'});page=await context.newPage();watch(page);
  await page.addInitScript(()=>{const fetch=window.fetch;window.__signals=[];window.fetch=(url,options)=>{if(['/api/projects','/api/project-catalog'].includes(url)){window.__signals.push(options.signal);return fetch(url,{...options,signal:undefined});}return fetch(url,options);};window.EventSource=class extends EventTarget{constructor(){super();window.__stream=this;}close(){}};});await page.goto(origin);await until(async()=>await named(page,'native-one')==='Original project','C1 ready');assert.equal(await page.evaluate(()=>window.__signals[0]===window.__signals[1]),true,'paired GET share cancellation signal');
  holdCatalog=source==='catalog';holdProjects=source==='projects';catalogFailure=lateError&&source==='catalog';projectsFailure=lateError&&source==='projects';await event(page);await until(()=>held.length===1,'C1 old single source held');
  catalog.projects[0].name='Fresh '+source;holdCatalog=false;holdProjects=false;catalogFailure=false;projectsFailure=false;const scans=calls.filter(call=>call.path==='/api/projects/refresh').length;await page.locator('.project-picker > button').click();await until(async()=>await named(page,'native-one')==='Fresh '+source,'C1 replacement before old response');assert.equal(held.length,1);assert.equal(calls.filter(call=>call.path==='/api/projects/refresh').length,scans+1);held.shift().finish();await settle();assert.equal(await named(page,'native-one'),'Fresh '+source);checks.push('C1 '+source+' late '+(lateError?'error':'success'));await context.close();context=undefined;
 }
 for(const waiting of ['scan','catalog','projects','both','scan-and-reads']){
  reset();holdCatalog=false;holdProjects=false;holdScan=false;context=await browser.newContext({locale:'en'});page=await context.newPage();watch(page);await page.clock.install();
  await page.addInitScript(()=>{AbortSignal.timeout=milliseconds=>{const controller=new AbortController();setTimeout(()=>controller.abort(new DOMException('Timed out','TimeoutError')),milliseconds);return controller.signal;};window.EventSource=class extends EventTarget{constructor(){super();window.__stream=this;}close(){}};});await page.goto(origin);await until(async()=>await named(page,'native-one')==='Original project','C2 ready');await page.clock.pauseAt(new Date(Date.now()+1000));
  const scans=calls.filter(call=>call.path==='/api/projects/refresh').length;
  holdScan=waiting==='scan'||waiting==='scan-and-reads';holdCatalog=['catalog','both','scan-and-reads'].includes(waiting);holdProjects=['projects','both','scan-and-reads'].includes(waiting);
  await page.locator('.project-picker > button').click();await until(()=>calls.filter(call=>call.path==='/api/projects/refresh').length===scans+1,'C2 single scan issued');
  if(holdScan){await page.locator('.project-picker > button').evaluate(button=>button.click());assert.equal(calls.filter(call=>call.path==='/api/projects/refresh').length,scans+1,'repeated scan click merged');}
  let elapsed=0;if(waiting==='scan-and-reads'){await page.clock.fastForward(20_000);elapsed=20_000;holdScan=false;held.splice(held.findIndex(item=>item.path==='/api/projects/refresh'),1)[0].finish();await until(()=>held.length===2,'C2 both GET wait after 20s scan');}
  if(!holdScan){await until(()=>held.length===(waiting==='both'||waiting==='scan-and-reads'?2:1),'C2 reads held');await page.locator('.project-picker > button').click();assert.equal(calls.filter(call=>call.path==='/api/projects/refresh').length,scans+1,'click while reads wait replaces GET only');}
  await page.clock.fastForward(29_999-elapsed);assert.equal(await page.getByRole('button',{name:'Read catalog again',exact:true}).count(),0,'one 30s budget has not expired early');await page.clock.fastForward(1);
  await until(()=>page.getByRole('button',{name:'Read catalog again',exact:true}).isEnabled(),'30 seconds from click releases retry');if(waiting==='scan')assert.equal(await page.getByText('The scan result is unconfirmed. Read the catalog again before scanning again.').count(),1);
  holdScan=false;holdCatalog=false;holdProjects=false;catalog.projects[0].name='Recovered '+waiting;await page.getByRole('button',{name:'Read catalog again',exact:true}).click();await until(async()=>await named(page,'native-one')==='Recovered '+waiting,'read-only recovery before held work finishes');assert.equal(calls.filter(call=>call.path==='/api/projects/refresh').length,scans+1,'read-only recovery never scans');await until(()=>page.getByRole('button',{name:'Refresh projects',exact:true}).isEnabled(),'complete paired evidence restores scan');for(const item of held.splice(0))item.finish();await page.getByRole('button',{name:'Refresh projects',exact:true}).click();await until(()=>calls.filter(call=>call.path==='/api/projects/refresh').length===scans+2,'next explicit scan exactly once');checks.push('C2 30s '+waiting);await context.close();context=undefined;
 }
 for(const locale of ['zh-CN','en'])for(const width of [1440,390]){
  reset();context=await browser.newContext({locale,viewport:{width,height:900}});page=await context.newPage();watch(page);await page.addInitScript(()=>{window.EventSource=class extends EventTarget{constructor(){super();window.__stream=this;}close(){}};});await page.goto(origin);await until(async()=>await named(page,'native-one')==='Original project','localized project picker ready');await picker(page).selectOption('native:native-one');
  await picker(page).focus();await page.keyboard.press('Tab');assert.equal(await page.locator('.native-project-picker select').nth(1).evaluate(el=>el===document.activeElement),true,'keyboard moves from project to directory');await page.keyboard.press('Tab');assert.equal(await page.locator('.project-picker > button').evaluate(el=>el===document.activeElement),true,'keyboard reaches adjacent refresh');
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'no horizontal viewport overflow');assert.equal(await page.locator('vite-error-overlay').count(),0);assert.ok(await page.title());await page.screenshot({path:`${artifacts}/${locale}-${width}.png`});const scans=calls.filter(call=>call.path==='/api/projects/refresh').length;catalogFailure=true;await page.keyboard.press('Enter');const reread=page.getByRole('button',{name:locale==='zh-CN'?'重新读取目录':'Read catalog again',exact:true});await reread.waitFor();await reread.focus();assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'reread label fits narrow viewport');await page.screenshot({path:`${artifacts}/${locale}-${width}-reread.png`});catalogFailure=false;await page.keyboard.press('Enter');await until(()=>page.getByRole('button',{name:locale==='zh-CN'?'刷新项目':'Refresh projects',exact:true}).isEnabled(),'localized keyboard read-only recovery');assert.equal(calls.filter(call=>call.path==='/api/projects/refresh').length,scans+1,'localized retry uses GET only');checks.push(`${locale} ${width}: selector, directory, refresh/reread keyboard focus, screenshots`);
  await context.close();context=undefined;
 }
 assert.deepEqual(errors,[]);assert.deepEqual(consoleErrors.filter(message=>!message.includes('503 (Service Unavailable)')),[],'no unexpected browser console errors');assert.equal(calls.filter(call=>call.method==='POST'&&!call.path.startsWith('/api/auth/')&&call.path!=='/api/projects/refresh').length,0,'read recovery never writes');console.log('PASS '+checks.join('; '));
}catch(error){if(page&&!page.isClosed()){await page.screenshot({path:artifacts+'/failure.png'});await writeFile(artifacts+'/failure.txt',await page.locator('body').innerText({timeout:1000}));}throw error;}finally{
 for(const request of held.splice(0))request.finish();await writeFile(artifacts+'/result.json',JSON.stringify({origin,checks,errors,consoleErrors,calls},null,2));await context?.close();await browser.close();await server.close();
}
