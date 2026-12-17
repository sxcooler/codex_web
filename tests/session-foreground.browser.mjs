import assert from 'node:assert/strict';
import {mkdir,mkdtemp,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createServer} from 'vite';
import viteConfig from '../vite.config.ts';
import {chromium} from 'playwright';

await mkdir('.local',{recursive:true});
const artifacts=await mkdtemp(join('.local','session-foreground-')),calls=[],errors=[];
let revision=1,phase='RUNNING',pending=[],release={requested:true,inProgress:false,handoffReady:false},holdSnapshot=false,failSnapshot=false,finishSnapshot,holdHistory=false,finishHistory,holdOpen=false,finishOpen,createPartial=false,partialId='partial',updatedAt=1000,recencyAt=100,oldCursor=false,longHistory=false,authenticated=true;
let oldestReplay=0,rejectStream=false;
const rows=()=>[{id:'alpha',name:'运行任务',createdAt:10,updatedAt,recencyAt,cwd:'C:/work/repo'},{id:'beta',name:'已完成任务',createdAt:20,updatedAt:200,recencyAt:200,cwd:'C:/work/repo'}];
const snapshot=id=>({thread:{...rows().find(row=>row.id===id),projectId:'native',status:{type:'idle'},turns:[...(longHistory?Array.from({length:30},(_,n)=>({id:'older-'+n,status:'completed',items:[{id:'older-answer-'+n,type:'agentMessage',phase:'final_answer',text:'历史段落 '+n+'\n'+'阅读位置应保持稳定。'.repeat(20)}]})):[]),{id:'turn',status:id==='alpha'&&phase==='RUNNING'?'inProgress':'completed',items:[{id:'answer',type:'agentMessage',text:'原有历史保持可见'}]}]},phase:id==='alpha'?phase:'IDLE',activeTurnId:id==='alpha'&&phase==='RUNNING'?'turn':undefined,pending:id==='alpha'?pending:[],history:{nextCursor:'older'},epoch:'fixture',revision,syncCursor:'fixture:'+revision,release:id==='alpha'?release:{requested:false,inProgress:false,handoffReady:false}});
const writes=()=>calls.filter(call=>call.method==='POST'&&call.path.startsWith('/api/sessions'));
const reads=()=>calls.filter(call=>call.method==='GET'&&call.path==='/api/sessions/alpha').length;
// Registry and inbox refreshes are independent of the native session stream.
const foregroundCallsSince=start=>calls.slice(start).filter(({path,method})=>method!=='GET'||!['/api/agents','/api/conversation-attention'].includes(path));
const streams=new Map(),events=[];
const lastTaskSettings={revision:0,lastUsed:null};
const emit=(response,kind,data,id)=>response.write(`${id?`id: ${id}\n`:''}event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`);
const publish=(kind,state,deliver=true)=>{
 revision++;
 const change={id:'fixture:'+revision,threadId:'alpha',kind,revision,patch:state?{state}:{}};
 events.push(change);
 if(deliver)for(const response of streams.get('/api/sessions/alpha/events')??[])emit(response,kind,change,change.id);
};
const json=(response,value,status=200)=>{response.writeHead(status,{'content-type':'application/json'});response.end(JSON.stringify(value));};
const server=await createServer({...viteConfig,configFile:false,cacheDir:'.local/session-foreground-vite',server:{...viteConfig.server,host:'127.0.0.1',port:0,strictPort:true},plugins:[...viteConfig.plugins,{name:'foreground-api',configureServer(vite){vite.middlewares.use((request,response,next)=>{
 const url=new URL(request.url,'http://127.0.0.1'),path=url.pathname;if(!path.startsWith('/api/'))return next();calls.push({path,method:request.method,query:url.search});
 if(path==='/api/auth/session')return json(response,{authenticated,csrfToken:'fixture'});
 if(path==='/api/agents')return json(response,{agents:[{id:'codex',label:'Codex',available:true,view:'native',conversation:true}]});
 if(path==='/api/conversation-attention')return json(response,{items:[],coverage:{native:'observed',editor:'unavailable',canonical:'observed'}});
 if(path==='/api/projects')return json(response,{projects:[{id:'repo',name:'repo',path:'C:/work/repo'}],workRoot:'C:/work'});
 if(path==='/api/project-catalog')return json(response,{state:'ready',projects:[{id:'native',name:'repo',roots:[{path:'C:/work/repo',workspaceId:'repo',available:true}]}],workspaces:[{workspaceId:'repo',nativeProjectId:'native',status:'synced'}]});
 if(path==='/api/account/usage')return json(response,{accountId:null,rateLimits:null});
 if(path==='/api/models')return json(response,{data:[]});
 if(path==='/api/permission-modes')return json(response,{modes:[]});
 if(path==='/api/last-task-settings')return json(response,lastTaskSettings);
 if(path.endsWith('/events')){
  if(!authenticated)return json(response,{error:'fixture session expired'},401);
  if(rejectStream)return json(response,{error:'fixture service unavailable'},503);
  response.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-store'});
  response.write('retry: 350\n\n');
  const active=streams.get(path)??new Set();streams.set(path,active);active.add(response);response.once('close',()=>active.delete(response));
  if(path==='/api/sessions/alpha/events'){
   const cursor=Number((request.headers['last-event-id']??url.searchParams.get('cursor'))?.split(':')[1]);
   if(cursor<oldestReplay)emit(response,'resync',{});
   else for(const change of events)if(change.revision>cursor)emit(response,change.kind,change,change.id);
  }
  emit(response,'ready',{instance:'fixture',sessions:0,projectCatalog:0,usage:0});emit(response,'last-task-settings',lastTaskSettings);return;
 }
 if(path==='/api/sessions'){
  if(request.method==='POST'&&createPartial)return json(response,{error:'首轮待核实',code:'RUNTIME_RESULT_UNKNOWN',partial:{threadId:partialId}},504);
  if(url.searchParams.has('cursor'))return json(response,{error:'旧游标',code:'SESSION_CURSOR_INVALID'},400);
  return json(response,{data:rows(),nextCursor:oldCursor?'web1:old':null});
 }
 const id=path.split('/')[3];
 if(path.endsWith('/history')){const reply=()=>json(response,{turns:[],nextCursor:null});if(holdHistory){finishHistory=reply;return;}return reply();}
 if(path.endsWith('/status'))return json(response,{resync:false,epoch:'fixture',revision});
 if(path==='/api/sessions/'+id){const reply=()=>failSnapshot?json(response,{error:'fixture offline'},503):json(response,snapshot(id));if(id==='alpha'&&holdSnapshot){finishSnapshot=reply;return;}return reply();}
 if(path.endsWith('/open')){const reply=()=>{phase='IDLE';release={requested:false,inProgress:false,handoffReady:false};revision++;return json(response,{phase:'IDLE',epoch:'fixture'});};if(holdOpen){finishOpen=reply;return;}return reply();}
 if(path.endsWith('/release-on-leave'))return json(response,{status:'pending'});
 return json(response,{});
});}}]});
let browser;
const until=async(check,message)=>{const deadline=Date.now()+8000;while(!await check()){assert.ok(Date.now()<deadline,message);await new Promise(resolve=>setTimeout(resolve,25));}};
try{
 await server.listen();await server.transformRequest('/src/web/style.css');const origin=`http://127.0.0.1:${server.httpServer.address().port}`;
 browser=await chromium.launch({channel:'chrome',headless:true});const page=await browser.newPage({locale:'zh-CN',viewport:{width:1440,height:900}});page.setDefaultTimeout(8000);page.on('pageerror',error=>errors.push(error.message));
 const hide=()=>page.evaluate(()=>window.dispatchEvent(new Event('pagehide')));
 const show=()=>page.evaluate(()=>{window.dispatchEvent(new Event('pageshow'));window.dispatchEvent(new Event('focus'));document.dispatchEvent(new Event('visibilitychange'));});
 const settled=()=>page.locator('.session-actions-trigger').getAttribute('aria-busy').then(value=>value==='false');
 await page.clock.install();
 await page.goto(origin+'/sessions/alpha');await until(()=>page.locator('.connection').textContent().then(text=>text==='运行中'),'Initial view reads running state');
 await until(()=>page.locator('.connection.online').count(),'Thread stream is connected');
 assert.equal(writes().length,0,'Viewing must not acquire or cancel ownership');
 assert.deepEqual(calls.filter(({path})=>path.endsWith('/models')||path.endsWith('/capabilities')),[],'Entering a native session makes no display catalog request');
 assert.equal(await page.locator('.notice').filter({hasText:'任务结束后自动释放'}).count(),0,'Normal queued release must not display a persistent notice');
 assert.equal(await page.locator('.notice').filter({hasText:'等待释放占用'}).count(),0);
 const draft=page.getByLabel('继续这个会话',{exact:true});
 await draft.fill('切回后保留草稿');await draft.focus();await page.waitForTimeout(300);
 const firstResume=calls.length;
 await hide();await until(()=>streams.get('/api/sessions/alpha/events')?.size===0,'Hidden page closes the thread stream');await show();
 await until(()=>calls.slice(firstResume).some(call=>call.path==='/api/sessions/alpha/events'),'Returning reconnects the thread stream');
 await page.waitForTimeout(250);
 const firstStream={path:'/api/sessions/alpha/events',method:'GET',query:'?cursor=fixture%3A1'};
 assert.deepEqual(foregroundCallsSince(firstResume),[firstStream],'Returning without changes resumes the thread stream at its last cursor');
 assert.equal(await draft.inputValue(),'切回后保留草稿');assert.equal(await draft.evaluate(node=>node===document.activeElement),true);
 assert.equal(await page.getByText('原有历史保持可见',{exact:true}).count(),1);assert.equal(await page.locator('.composer-actions button.primary:visible').isEnabled(),true);
 for(let i=0;i<4;i++){
  await page.clock.fastForward(15_000);
  for(const response of streams.get(firstStream.path))emit(response,'ping',{});
  await page.waitForTimeout(50);
 }
 assert.deepEqual(foregroundCallsSince(firstResume),[firstStream],'A stream delivering heartbeats needs no periodic status read or replacement');
 await page.screenshot({path:join(artifacts,'unchanged-return-1440.png')});
 const reconnectStart=calls.length;
 for(const response of streams.get(firstStream.path))response.end();
 await until(()=>calls.slice(reconnectStart).some(call=>call.path===firstStream.path),'EventSource retries a transient disconnect');
 await until(()=>page.locator('.connection.online').count(),'Thread stream is connected after its native retry');
 assert.deepEqual(foregroundCallsSince(reconnectStart),[firstStream],'A transient disconnect retries only EventSource');
 const rejectionStart=calls.length,verified=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/auth/session');
 rejectStream=true;for(const response of streams.get(firstStream.path))response.end();
 await (await verified).finished();await page.waitForTimeout(50);rejectStream=false;
 await page.clock.fastForward(5000);await until(()=>page.locator('.connection.online').count(),'A terminal stream error with a valid login reconnects');
 assert.deepEqual(foregroundCallsSince(rejectionStart).map(call=>call.path),[firstStream.path,'/api/auth/session',firstStream.path]);
 const replayStart=calls.length,replayedFailure='标签隐藏时的释放错误';
 await hide();await until(()=>streams.get(firstStream.path)?.size===0,'The stream closes before offline replay');
 release={requested:true,inProgress:false,handoffReady:false,error:replayedFailure};publish('change',{release});
 await show();await page.getByRole('alert').filter({hasText:replayedFailure}).waitFor();
 assert.deepEqual(foregroundCallsSince(replayStart),[firstStream],'An in-order replay updates the view without reading a snapshot');
 const silentStart=calls.length,silentFailure='静默连接恢复后的消息';
 release={...release,error:silentFailure};publish('change',{release},false);
 await page.clock.fastForward(46_000);
 await until(()=>page.getByRole('alert').filter({hasText:silentFailure}).isVisible(),'An open connection which stopped delivering frames replays missed changes');
 assert.deepEqual(foregroundCallsSince(silentStart).map(call=>call.path),[firstStream.path],'A silent open stream recovers by SSE alone');
 const interruptedReads=reads(),interruptedFailure='已恢复被切换标签打断的读取';
 holdSnapshot=true;revision++;release={...release,error:interruptedFailure};
 for(const response of streams.get(firstStream.path))emit(response,'resync',{});
 await until(()=>!!finishSnapshot,'A reset starts verification');
 await hide();await until(()=>streams.get(firstStream.path)?.size===0,'Hiding cancels the read and closes SSE');
 holdSnapshot=false;finishSnapshot();finishSnapshot=undefined;
 await show();
 await until(()=>page.getByRole('alert').filter({hasText:interruptedFailure}).isVisible(),'A ready frame resumes interrupted verification even without another reset');
 assert.equal(reads(),interruptedReads+2,'One cancelled read and one completed read');
 holdSnapshot=true;release={requested:false,inProgress:false,handoffReady:false};
 const before=reads();publish('resync');
 await until(()=>!!finishSnapshot,'Stream reports a gap and triggers a read');assert.equal(await page.locator('.connection').textContent(),'核对中');assert.equal(await page.locator('.notice').filter({hasText:'任务结束后自动释放'}).count(),0);assert.equal(await page.locator('.composer-actions button.primary:visible').isDisabled(),true);assert.equal(await page.getByRole('button',{name:'中止',exact:true}).isDisabled(),true);
 holdSnapshot=false;finishSnapshot();finishSnapshot=undefined;
 await until(async()=>reads()===before+1&&await page.locator('.connection').textContent()==='运行中','A stream gap reads one snapshot');
 assert.equal(await page.locator('.notice').filter({hasText:'任务结束后自动释放'}).count(),0);
 failSnapshot=true;publish('resync');await until(()=>page.locator('.connection').textContent().then(text=>text==='同步失败'),'Failed verification retains history and locks controls');assert.equal(await page.getByText('原有历史保持可见',{exact:true}).count(),1);assert.equal(await page.locator('.composer-actions button.primary:visible').isDisabled(),true);failSnapshot=false;publish('resync');await until(()=>page.locator('.connection').textContent().then(text=>text==='运行中'),'A new stream resync recovers without writes');
 const beforeGap=reads();failSnapshot=true;revision++;publish('change',{phase});
 await until(async()=>reads()===beforeGap+1&&await settled(),'A missed revision leaves a conflict after the failed snapshot read');
 assert.equal(await page.locator('.composer-actions button.primary:visible').isDisabled(),true);
 await hide();await until(()=>streams.get(firstStream.path)?.size===0,'The unresolved thread stream closes while hidden');
 failSnapshot=false;oldestReplay=revision;await show();
 await until(async()=>reads()===beforeGap+2&&await page.locator('.connection').textContent()==='运行中','A reset frame without revision evidence recovers an expired cursor and pending conflict');
 assert.equal(await draft.inputValue(),'切回后保留草稿');
 await page.getByRole('button',{name:'操作',exact:true}).click();await page.getByRole('button',{name:'刷新当前会话'}).click();await until(()=>page.locator('.connection').textContent().then(text=>text==='运行中'),'Manual refresh settles');
 await page.locator('.sidebar a[href="/sessions/beta"]').click();await until(()=>page.locator('.connection').textContent().then(text=>text==='空闲'),'Read another completed session');assert.equal(writes().length,0,'Read-only refresh and navigation never change ownership');
 const order=()=>page.locator('.sidebar .session-link').evaluateAll(nodes=>nodes.map(node=>node.getAttribute('href')));
 assert.deepEqual(await order(),['/sessions/beta','/sessions/alpha']);updatedAt=99999;
 await page.getByRole('button',{name:'刷新最近会话',exact:true}).click();await until(()=>page.locator('.recent').getAttribute('aria-busy').then(value=>value!=='true'),'Recent refresh');assert.deepEqual(await order(),['/sessions/beta','/sessions/alpha'],'Settings/view time does not bump recency');
 recencyAt=300;await page.getByRole('button',{name:'刷新最近会话',exact:true}).click();await until(()=>order().then(values=>values[0]==='/sessions/alpha'),'New dialogue moves the session first');
 oldCursor=true;await page.getByRole('button',{name:'刷新最近会话',exact:true}).click();await until(()=>page.getByRole('button',{name:'加载更多',exact:true}).count(),'Old paging fixture ready');oldCursor=false;await page.getByRole('button',{name:'加载更多',exact:true}).click();await until(()=>page.getByRole('button',{name:'加载更多',exact:true}).count().then(count=>count===0),'Invalid old cursor recovers to the first page');assert.equal(await page.getByRole('alert').count(),0);
 await page.getByLabel('继续这个会话',{exact:true}).fill('明确发送');await page.getByRole('button',{name:'发送',exact:true}).click();await until(()=>calls.some(call=>call.path.endsWith('/messages')),'Explicit send');await page.getByRole('link',{name:'＋ 新任务',exact:true}).click();await until(()=>calls.some(call=>call.path==='/api/sessions/beta/release-on-leave'),'Written session releases on leave');
 assert.deepEqual(writes().map(call=>call.path),['/api/sessions/beta/cancel-release','/api/sessions/beta/messages','/api/sessions/beta/release-on-leave']);
 phase='UNKNOWN';await page.locator('.sidebar a[href="/sessions/alpha"]').click();await until(()=>page.locator('.connection').textContent().then(text=>text==='待核实'),'Unknown ownership stays read-only');
 holdOpen=true;const beforeOpen=calls.length;await page.getByRole('button',{name:'接续会话',exact:true}).click();await until(()=>!!finishOpen,'Explicit continuation starts');
 await hide();holdOpen=false;finishOpen();finishOpen=undefined;
 await until(()=>page.locator('.connection').textContent().then(text=>text!=='核对中'),'Submitted continuation settles while hidden');
 assert.equal(calls.slice(beforeOpen).filter(call=>call.path==='/api/sessions/alpha').length,0);
 await show();await until(()=>page.locator('.connection').textContent().then(text=>text==='空闲'),'Explicit continuation acquires verified writer');
 assert.deepEqual(calls.slice(beforeOpen).filter(call=>call.method==='POST').map(call=>call.path),['/api/sessions/alpha/cancel-release','/api/sessions/alpha/open'],'Returning resumes the incomplete read after continuation without repeating writes');
 phase='WAITING_APPROVAL';pending=[{requestId:'approval',method:'item/commandExecution/requestApproval',params:{command:'echo fixture'}}];publish('change',{phase,pending});await until(()=>page.getByRole('button',{name:'允许一次',exact:true}).isEnabled(),'Stream update renders available approval');
 holdSnapshot=true;publish('resync');await until(()=>!!finishSnapshot,'A reported stream gap checks existing approval');assert.equal(await page.getByRole('button',{name:'允许一次',exact:true}).isDisabled(),true,'Stale approval cannot respond during verification');holdSnapshot=false;finishSnapshot();finishSnapshot=undefined;await until(()=>page.locator('.connection').textContent().then(text=>text==='等待审批'),'Approval check completes');
 for(const width of [1280,390]){await page.setViewportSize({width,height:900});await page.screenshot({path:join(artifacts,'verified-'+width+'.png')});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));}
 await page.setViewportSize({width:1440,height:900});phase='IDLE';pending=[];revision++;await page.reload();await until(()=>page.locator('.connection').textContent().then(text=>text==='空闲'),'Fresh page only reads an idle session');const start=calls.length;holdHistory=true;await page.locator('.timeline').press('Home');await until(()=>!!finishHistory,'Earlier history remains in flight');phase='UNKNOWN';await page.getByRole('button',{name:'操作',exact:true}).click();assert.equal(await page.getByLabel('切换工作目录',{exact:true}).count(),0);await page.keyboard.press('Escape');await page.getByRole('link',{name:'＋ 新任务',exact:true}).click();assert.equal(calls.slice(start).filter(call=>call.method==='POST'&&call.path.startsWith('/api/sessions')).length,0,'Leaving a read-only history fetch does not release or acquire ownership');holdHistory=false;finishHistory();finishHistory=undefined;
 createPartial=true;await page.getByLabel('任务',{exact:true}).fill('明确新建');await page.getByLabel('项目',{exact:true}).selectOption('native:native');await page.getByRole('button',{name:'开始任务 →',exact:true}).click();await page.getByText('首轮待核实',{exact:true}).waitFor();partialId='partial-two';await page.getByRole('button',{name:'已核对历史，允许再次提交',exact:true}).click();await page.getByLabel('任务',{exact:true}).fill('核对后明确再次新建');await page.getByRole('button',{name:'开始任务 →',exact:true}).click();await page.getByText('首轮待核实',{exact:true}).waitFor();await page.locator('.sidebar a[href="/sessions/beta"]').click();await until(()=>['partial','partial-two'].every(id=>calls.some(call=>call.path==='/api/sessions/'+id+'/release-on-leave')),'Both known partial creations release after leaving');
 longHistory=true;phase='RUNNING';pending=[];release={requested:true,inProgress:false,handoffReady:false};revision++;
 const geometry=()=>page.evaluate(()=>{const timeline=document.querySelector('.timeline'),composer=document.querySelector('.composer'),t=timeline.getBoundingClientRect(),c=composer.getBoundingClientRect();return {timelineTop:t.top,timelineHeight:t.height,composerTop:c.top,composerHeight:c.height,scrollTop:timeline.scrollTop,scrollHeight:timeline.scrollHeight};});
 for(const width of [1280,390])for(const collapsed of [false,true]){
  await page.setViewportSize({width,height:900});await page.goto(origin+'/sessions/alpha');await until(()=>page.locator('.connection').textContent().then(text=>text==='运行中'),'Long-history session ready');await page.locator('[data-turn-id="older-29"] .markdown-message').waitFor();await page.evaluate(()=>document.fonts.ready);
  const isCollapsed=await page.locator('.composer').evaluate(node=>node.classList.contains('is-collapsed'));if(isCollapsed!==collapsed)await page.getByRole('button',{name:collapsed?'收起输入区':'展开输入',exact:true}).click();
  const normalNotice=()=>page.locator('.notice').filter({hasText:/任务结束后自动释放|正在释放占用|等待释放占用/}).count();
  const updateRelease=async(value,nextPhase='RUNNING')=>{const before=reads();release=value;phase=nextPhase;publish('resync');await until(async()=>reads()===before+1&&await settled()&&!['核对中','同步失败'].includes(await page.locator('.connection').textContent()),'Release snapshot must finish readonly verification');await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));};
  assert.equal(await normalNotice(),0,'Queued release must be quiet in both composer modes');assert.equal(await page.locator('.composer-notice:visible,.composer-notices .notice:visible').count(),0);
  for(const inProgress of [true,false]){await updateRelease({requested:true,inProgress,handoffReady:false},'RELEASED');assert.equal(await page.locator('.connection').textContent(),'正在释放占用','The toolbar must retain the actual handoff state');assert.equal(await normalNotice(),0,'Normal release and waiting handoff must not display a duplicate notice');}
  await updateRelease({requested:true,inProgress:false,handoffReady:true,error:'交接前的旧释放错误'},'RELEASED');assert.equal(await page.locator('.connection').textContent(),'已释放');assert.equal(await normalNotice(),0);assert.equal(await page.getByRole('alert').filter({hasText:'交接前的旧释放错误'}).count(),0,'Confirmed handoff must hide stale errors');
  await updateRelease({requested:true,inProgress:false,handoffReady:false});
  await page.evaluate(()=>{document.querySelector('.timeline').scrollTop=800;});await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));const before=await geometry(),writeCount=writes().length;
  const releaseFailure='释放失败：原生占用尚未交接。';await updateRelease({requested:true,inProgress:false,handoffReady:false,error:releaseFailure});const releaseAlert=page.locator(collapsed?'.composer-notice':'.composer-notices .notice').filter({hasText:releaseFailure});assert.equal(await releaseAlert.getAttribute('role'),'alert');assert.ok((await releaseAlert.getAttribute('class')).includes('error'));assert.deepEqual(await geometry(),before,'Release failure must float without moving the input or reading position');await page.screenshot({path:join(artifacts,'release-error-'+width+'-'+(collapsed?'collapsed':'expanded')+'.png')});
  if(collapsed){await releaseAlert.getByRole('button',{name:'查看详情',exact:true}).click();assert.equal(await page.locator('.composer-notices .notice:visible').filter({hasText:releaseFailure}).getAttribute('role'),'alert');await page.getByRole('button',{name:'收起输入区',exact:true}).click();assert.deepEqual(await geometry(),before);}
  holdSnapshot=true;publish('resync');await until(()=>!!finishSnapshot,'Layout gap verification held');assert.equal(await page.locator('.connection').textContent(),'核对中');assert.deepEqual(await geometry(),before,'Verification must not resize the composer/timeline or move reading position');
  assert.equal(await page.getByRole('alert').filter({hasText:releaseFailure}).count(),0,'Old release failure must be hidden while verifying');
  holdSnapshot=false;finishSnapshot();finishSnapshot=undefined;await until(()=>page.locator('.connection').textContent().then(text=>text==='运行中'),'Layout verification complete');assert.deepEqual(await geometry(),before,'returning notices must not move content');
  await updateRelease({requested:true,inProgress:false,handoffReady:false});assert.deepEqual(await geometry(),before,'Clearing release failure must not move content');assert.equal(await page.getByRole('alert').filter({hasText:releaseFailure}).count(),0);
  await updateRelease({requested:false,inProgress:false,handoffReady:false,error:releaseFailure});assert.equal(await page.getByRole('alert').filter({hasText:releaseFailure}).count(),0,'Cancelled release must hide stale errors');
  failSnapshot=true;publish('resync');await until(()=>page.locator('.connection').textContent().then(text=>text==='同步失败'),'Layout error visible');assert.deepEqual(await geometry(),before,'error notices must float without moving content');
  const overlay=page.locator(collapsed?'.composer-notice':'.composer-notices');assert.equal(await overlay.evaluate(node=>getComputedStyle(node).position),'absolute');assert.ok(await overlay.evaluate(node=>node.getBoundingClientRect().bottom<=node.closest('.composer').getBoundingClientRect().top),'notice overlay must stay above the input');assert.equal(writes().length,writeCount,'floating foreground feedback cannot acquire or release writer');assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));await page.screenshot({path:join(artifacts,'floating-'+width+'-'+(collapsed?'collapsed':'expanded')+'.png')});
  failSnapshot=false;publish('resync');await until(()=>page.locator('.connection').textContent().then(text=>text==='运行中'),'Layout error recovered');assert.deepEqual(await geometry(),before);release={requested:true,inProgress:false,handoffReady:false};
 }
 const hiddenPage=await browser.newPage({locale:'zh-CN',viewport:{width:390,height:900}});
 await hiddenPage.addInitScript(()=>{window.fixtureVisible=false;Object.defineProperty(document,'visibilityState',{get:()=>window.fixtureVisible?'visible':'hidden'});});
 const beforeHiddenEntry=reads();await hiddenPage.goto(origin+'/sessions/alpha');await hiddenPage.locator('.connection').waitFor();
 assert.equal(reads(),beforeHiddenEntry,'A hidden first entry waits for foreground before reading the session');
 await hiddenPage.evaluate(()=>{window.fixtureVisible=true;document.dispatchEvent(new Event('visibilitychange'));});
 await until(async()=>reads()===beforeHiddenEntry+1&&await hiddenPage.locator('.connection.online').textContent()==='运行中','Initially hidden entry reads once and establishes a thread stream');
 await hiddenPage.screenshot({path:join(artifacts,'first-visible-390.png')});
 await page.close();const expired=calls.length;authenticated=false;
 for(const response of streams.get(firstStream.path)??[])response.end();
 await hiddenPage.getByLabel('管理员密码',{exact:true}).waitFor({timeout:8000});
 assert.deepEqual(foregroundCallsSince(expired).map(call=>call.path),[firstStream.path,'/api/auth/session'],'A rejected stream verifies authentication and shows the sign-in page');
 assert.deepEqual(errors,[]);await writeFile(join(artifacts,'result.json'),JSON.stringify({result:'PASS',calls,errors,floating:{widths:[1280,390],composerModes:['expanded','collapsed'],geometry:'unchanged during verification, recovery and error'},releaseFeedback:{normal:'quiet',failure:'alert overlay',cases:['queued','releasing','handoff-pending','ready-with-stale-error','release-failed','checking','recovered','cancelled-with-stale-error']}},null,2));console.log('PASS session stream resume/replay/resync, ownership, recency, and layout; evidence: '+artifacts);
}catch(error){if(browser){const pages=browser.contexts().flatMap(context=>context.pages());if(pages[0]){await pages[0].screenshot({path:join(artifacts,'failure.png')});await writeFile(join(artifacts,'failure.txt'),await pages[0].locator('body').innerText());}}await writeFile(join(artifacts,'failure.json'),JSON.stringify({message:error.message,calls,errors},null,2));console.log('FAIL evidence: '+artifacts);throw error;}finally{finishSnapshot?.();finishOpen?.();finishHistory?.();await browser?.close();await server.close();}
