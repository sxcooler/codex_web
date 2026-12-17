import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {chromium} from 'playwright';
import {createServer} from 'vite';
import {chooseWorkspaceModel,openWorkspaceModels,pickerDialog,pickerTrigger} from './fixtures/workspace-picker.mjs';

const evidence='.local/model-catalog-browser';
await mkdir(evidence,{recursive:true});
const streams=new Set(),requests=[];
const field=(value=null)=>({userValue:value,effectiveValue:value,writable:true,reason:null,origin:{type:'user'}});
const settings={writable:true,userVersion:'fixture-version',fields:{model:field('A'),model_reasoning_effort:field('medium'),approval_policy:field('on-request'),approvals_reviewer:field('user'),sandbox_mode:field('workspace-write'),workspaceNetworkAccess:field(false),web_search:field('cached'),service_tier:field('default')}};
const model=id=>({id,model:id,displayName:'Model '+id,isDefault:id==='A',defaultReasoningEffort:'medium',supportedReasoningEfforts:[{reasoningEffort:'medium'},{reasoningEffort:'high'}],inputModalities:['text']});
const catalog=(revision,ids,options={})=>({instance:'fixture-web',revision,data:ids.map(model),nextCursor:null,source:{readAt:ids.length?revision*60_000:null,version:'fixture-cli',remote:'unknown'},...options});
let current=catalog(1,['A']),manual,delayedHistory,save,authenticated=true,holdCatalog=false;
const send=(response,kind,data)=>response.write(`event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`);
const publish=next=>{current=next;for(const {response} of streams)send(response,'models',next);};
const json=(response,value,status=200)=>{response.writeHead(status,{'content-type':'application/json'});response.end(JSON.stringify(value));};
const server=await createServer({cacheDir:evidence+'/vite',server:{host:'127.0.0.1',port:0,watch:null,hmr:false},plugins:[{name:'model-catalog-fixture',configureServer(vite){vite.middlewares.use(async(request,response,next)=>{
 const url=new URL(request.url,'http://localhost'),path=url.pathname;
 if(!path.startsWith('/api/'))return next();
 requests.push({path,method:request.method});
 if(path.endsWith('/events')){
  response.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache'});
  const stream={path,response};streams.add(stream);request.on('close',()=>streams.delete(stream));send(response,'ready',{});if(!holdCatalog)send(response,'models',current);return;
 }
 if(path==='/api/auth/session')return json(response,{authenticated,csrfToken:'fixture'});
 if(path==='/api/auth/logout'||path==='/api/auth/login'){authenticated=path.endsWith('/login');return json(response,{authenticated});}
 if(path==='/api/projects')return json(response,{projects:[],workRoot:'C:/fixture'});
 if(path==='/api/project-catalog')return json(response,{state:'ready',projects:[],workspaces:[]});
 if(path==='/api/sessions')return json(response,{data:[],nextCursor:null});
 if(path==='/api/sessions/delayed'){delayedHistory=()=>json(response,{error:'Fixture history unavailable'},503);return;}
 if(path==='/api/models'){
  if(url.searchParams.has('refresh')&&request.headers['x-codex-read-mode']!=='passive'){const captured=current;manual=(value=captured,status=200)=>json(response,value,status);return;}
  return json(response,holdCatalog?{deferred:true}:current);
 }
 if(path==='/api/permission-modes')return json(response,{model:'A',effort:'medium',modes:[],current:'custom'});
 if(path==='/api/settings')return json(response,{appVersion:'fixture-web',modelSource:current.source,webRestart:{available:false,status:'idle'}});
 if(path==='/api/codex/settings'){
  if(request.method==='POST'){let body='';for await(const chunk of request)body+=chunk;save=JSON.parse(body);return json(response,{snapshot:{...settings,userVersion:'after-save'}});}
  return json(response,settings);
 }
 return json(response,{});
});}}]});
await server.listen();
const origin=`http://127.0.0.1:${server.httpServer.address().port}`;
const until=async(check,message)=>{const deadline=Date.now()+8000;while(!await check()){assert.ok(Date.now()<deadline,message);await new Promise(resolve=>setTimeout(resolve,25));}};
const errors=[];let browser;
try{
 browser=await chromium.launch({channel:'chrome',headless:true});
 const newPage=async(route,locale='zh-CN',width=1280)=>{
  const page=await browser.newPage({locale,viewport:{width,height:900}});page.on('pageerror',error=>errors.push(error.message));
  await page.goto(origin+route);return page;
 };
 const picker=page=>pickerTrigger(page,'model');
 const hasModel=(list,id)=>list.locator(`[data-agent="codex"][data-model="${id}"]`).count();
 const hasConfigModel=(select,id)=>select.locator(`option[value="${id}"]`).count();
 const home=await newPage('/'),session=await newPage('/sessions/delayed'),config=await newPage('/settings?section=configuration');
 const configModel=config.locator('#setting-model'),configEffort=config.locator('#setting-model_reasoning_effort'),effort=pickerTrigger(home,'effort');
 const homeModels=await openWorkspaceModels(home),sessionModels=await openWorkspaceModels(session);
 await until(async()=>await hasModel(homeModels,'A')&&await hasModel(sessionModels,'A')&&await hasConfigModel(configModel,'A')&&streams.size===3&&delayedHistory,'Initial catalog and history stream need to be ready');
 await chooseWorkspaceModel(home,'codex','A','high');await configEffort.selectOption('high');
 await picker(home).focus();await home.keyboard.press('Tab');assert.equal(await effort.evaluate(el=>el===document.activeElement),true);
 const draft=home.locator('.home textarea');await draft.fill('Draft survives catalog changes');
 await openWorkspaceModels(home);
 const settingsReads=requests.filter(entry=>entry.path==='/api/codex/settings').length;
 publish(catalog(2,['A','B']));
 await until(async()=>await hasModel(homeModels,'B')&&await hasModel(sessionModels,'B')&&await hasConfigModel(configModel,'B'),'Three visible surfaces must receive the model publication');
 assert.equal(await configEffort.inputValue(),'high');assert.equal(await effort.textContent(),'high');assert.equal(await picker(home).getAttribute('title'),'Model A');
 assert.equal(requests.filter(entry=>entry.path==='/api/codex/settings').length,settingsReads,'A model push must not reload the configuration snapshot');
 assert.ok([...streams].every(stream=>stream.path==='/api/state/events'));delayedHistory();
 await session.getByRole('alert').filter({hasText:'Fixture history unavailable'}).waitFor();
 publish(catalog(3,['A','B'],{stale:true,error:{code:'RUNTIME_MODEL_READ_FAILED',failedAt:180_000}}));
 await home.locator('.codex-turn-options [role=status]').filter({hasText:'显示上次成功读取的列表'}).waitFor();
 assert.equal(await hasModel(homeModels,'B'),1);
 await home.screenshot({path:evidence+'/home-stale.png'});
 publish(catalog(4,['A','B']));
 await config.locator('.settings-save button.primary').click();await until(()=>save,'Save fixture did not receive the draft');
 assert.deepEqual(save,{expectedVersion:'fixture-version',values:{model_reasoning_effort:'high'}});
 const web=await newPage('/settings?section=web','en',390),refresh=web.getByRole('button',{name:'Refresh model list',exact:true});
 const readTime=()=>web.locator('dt').filter({hasText:'Model catalog read'}).evaluate(node=>node.nextElementSibling.textContent);
 const previousReadAt=await readTime();
 await refresh.focus();await web.keyboard.press('Enter');await until(()=>manual,'Web settings manual read did not enter the shared API');
 publish(catalog(5,[]));publish(catalog(6,['B','C']));manual();manual=undefined;
 await until(async()=>await hasModel(homeModels,'C')&&await hasModel(sessionModels,'C'),'A push must reach a session with failed history');
 await until(async()=>await refresh.isEnabled()&&await readTime()!==previousReadAt,'The runtime status must use the latest shared read time');
 assert.equal(await web.getByText('Model list reloaded from Codex',{exact:true}).count(),0,'A retired HTTP response must not announce success');
 assert.equal(await picker(home).getAttribute('title'),'A');assert.equal(await effort.textContent(),'high');
 await refresh.click();await until(()=>manual,'The next explicit refresh must reach the API');
 const next=catalog(7,['B','C','D']);publish(next);manual(next);manual=undefined;
 await web.getByText('Model list reloaded from Codex',{exact:true}).waitFor();
 await until(()=>hasModel(homeModels,'D'),'The manual refresh must update other tabs');
 await refresh.click();await until(()=>manual,'The failed HTTP refresh must enter the shared API');
 manual({error:'Fixture model list failure'},503);manual=undefined;
 await web.getByText(/Fixture model list failure/).waitFor();
 assert.equal(await hasModel(homeModels,'D'),1,'A failed refresh must leave the last complete list intact');
 await refresh.click();await until(()=>manual,'The failure fixture must wait for the explicit read');
 const failed={...catalog(8,['B','C','D']),source:next.source,stale:true,error:{code:'RUNTIME_MODEL_READ_FAILED',failedAt:480_000}};
 publish(failed);manual(failed);manual=undefined;
 await web.getByText('The Codex catalog could not be read. Showing the last successfully loaded list',{exact:true}).waitFor();
 assert.equal(await hasModel(homeModels,'D'),1);
 await homeModels.locator('[data-catalog="refresh"]').press('Enter');await until(()=>manual,'The new task picker must use the same refresh');
 const smaller=catalog(9,['B','C']);publish(smaller);manual(smaller);manual=undefined;
 await until(async()=>await hasModel(homeModels,'B')&&await hasModel(sessionModels,'B')&&
  !(await hasModel(homeModels,'D'))&&!(await hasModel(sessionModels,'D'))&&!(await hasConfigModel(configModel,'D')),'A successful shorter catalog replaces the whole list');
 await home.locator('.codex-turn-options .option-error').filter({hasText:'A'}).waitFor();
 assert.equal(await picker(home).getAttribute('title'),'A','The previous explicit draft choice is still shown');
 assert.equal(await hasModel(homeModels,'A'),0,'The missing draft model is not offered as a new selection');
 assert.equal(await effort.textContent(),'high');assert.equal(await draft.inputValue(),'Draft survives catalog changes');
 await home.keyboard.press('Escape');await pickerDialog(home).waitFor({state:'hidden'});
 await until(()=>picker(home).evaluate(el=>el===document.activeElement),'Closing the model list returns focus to its trigger');
 await session.keyboard.press('Escape');await pickerDialog(session).waitFor({state:'hidden'});
 assert.equal(requests.filter(entry=>entry.method==='POST'&&entry.path.endsWith('/open')).length,0);
 await session.screenshot({path:evidence+'/history-failed.png'});await session.close();
 const homeEn=await newPage('/','en'),configEn=await newPage('/settings?section=configuration','en'),webZh=await newPage('/settings?section=web');
 for(const [locale,surfaces] of [['zh-CN',[home,config,webZh]],['en',[homeEn,configEn,web]]])for(const width of [1280,390]){
  for(const [index,page] of surfaces.entries()){
   await page.setViewportSize({width,height:900});
   const [target,adjacent]=index===0?[picker(page),pickerTrigger(page,'effort')]:index===1?[page.locator('#setting-model'),page.locator('#setting-model_reasoning_effort')]:[page.locator('.settings-maintenance .actions button').first(),page.locator('.settings-maintenance .actions button').nth(1)];
   await target.focus();await page.keyboard.press('Shift+Tab');await page.keyboard.press('Tab');
   assert.equal(await target.evaluate(el=>el===document.activeElement&&el.matches(':focus-visible')),true);
   const [left,right]=await Promise.all([target.boundingBox(),adjacent.boundingBox()]);
   assert.ok(left.x+left.width<=right.x||right.x+right.width<=left.x||left.y+left.height<=right.y||right.y+right.height<=left.y,'Adjacent controls overlap');
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
   await page.screenshot({path:`${evidence}/${['home','config','web'][index]}-${locale}-${width}.png`});
  }
 }
 for(const page of [config,configEn,web,webZh,homeEn])await page.close();
 await draft.fill('');
 holdCatalog=true;
 if(!await home.locator('.sidebar').isVisible())await home.locator('[data-panel-toggle=left]').click();
 await home.getByRole('button',{name:'设置菜单',exact:true}).click();
 await home.getByRole('button',{name:'退出',exact:true}).click();
 await home.locator('.login input[type=password]').fill('fixture-password');await home.locator('.login form button').click();
 await picker(home).waitFor();
 const reloginModels=await openWorkspaceModels(home);
 assert.equal(await hasModel(reloginModels,'C'),0,'Explicit logout must clear candidate models before a later login receives a fresh snapshot');
 assert.deepEqual(errors,[]);
 console.log('PASS model catalog pushes, one stream per surface, held/failed history, draft version, manual refresh and focus');
}finally{
 await browser?.close();for(const {response} of streams)response.end();await server.close();
}
