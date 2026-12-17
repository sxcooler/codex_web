import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {chromium} from 'playwright';
import {createServer} from 'vite';
import viteConfig from '../vite.config.ts';

const output='.local/qa-temp/harness-views';
await mkdir(output,{recursive:true});
const project={id:'project-fixture',name:'Fixture project',path:'C:/fake/window'};
const otherProject={id:'second-project',name:'Second workspace',path:'C:/fake/second'};
const prefix='/api/harness/v1/projects/'+project.id;
const otherPrefix='/api/harness/v1/projects/'+otherProject.id;
const checkedAt='2026-11-30T05:00:00.000Z';
const run=(id,step,adapter,parentId)=>({id,conversationId:'conv-'+id,step,adapter,parentId,round:1,status:'succeeded',startedAt:checkedAt,endedAt:'2026-11-30T05:00:07.000Z',output:'Reviewed artifact',digest:'a'.repeat(64),manifest:{worktree:'C:/fake/worktree',branch:'harness/spec'}});
const original=run('spec-run','spec','codex');
original.binding={nativeSessionId:'native-origin',turnId:'turn-one'};
original.manifest.baseCommit='a'.repeat(40);
original.subagents=[{nativeSessionId:'child-one',status:'completed'}];
const review=run('review-run','review','antigravity',original.id);
review.binding={nativeSessionId:'review-external'};
review.manifest.handoffDigest='b'.repeat(64);
const follow=run('response-run','respond','codex',review.id);
follow.binding={nativeSessionId:'response-native',turnId:'response-turn'};
follow.manifest.model='fixture-current-model';
const task={id:'source-task',projectId:project.id,title:'Source decision',version:1,status:'needs_you',step:'respond',gate:'disagreement',round:1,updatedAt:checkedAt,
  intake:{source:'cli',key:'fixture-key',receivedAt:checkedAt,digest:'c'.repeat(64)},runs:[original,review,follow],findings:[{findingId:'F1',severity:'blocker',location:'Security section',evidence:'Reviewer evidence requires a closed scope',suggestion:'Tighten scope'}],responses:[{findingId:'F1',disposition:'dispute',reason:'Author evidence refers to the scoped test'}]};
const fork={id:'fork-task',projectId:project.id,title:'Comparison branch',version:1,status:'queued',step:'plan',round:1,updatedAt:checkedAt,
  forkedFrom:{taskId:task.id,runId:review.id,reviewRunId:review.id,baseCommit:'a'.repeat(40),specDigest:'a'.repeat(64)},runs:[run('fork-run','plan','codex')],findings:[],responses:[]};
fork.selections={plan:{agent:'codex',model:'fixture-next-model'}};
fork.runs[0].manifest.model='fixture-previous-model';
const tasks=[task,fork];
const otherTask={id:'second-task',projectId:otherProject.id,title:'Release inspection',version:1,status:'completed',step:'verify',round:0,updatedAt:checkedAt,runs:[run('verification-run','verify','local')],findings:[],responses:[]};
const canvases=[{id:'review-canvas',name:'Review evidence',version:1,taskIds:[task.id]},{id:'fork-canvas',name:'Fork evidence',version:1,taskIds:[fork.id]}];
const streams=new Set(),requests=[];
const json=(res,value,status=200)=>{res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(value));};
let probed=true,forkCommand,secondUnavailable=false,overviewUnavailable=false;
const server=await createServer({...viteConfig,configFile:false,cacheDir:output+'/vite',server:{...viteConfig.server,host:'127.0.0.1',port:0},plugins:[...viteConfig.plugins,{name:'harness-views-fixture',configureServer(vite){vite.middlewares.use(async(req,res,next)=>{
  const {pathname:path,searchParams}=new URL(req.url,'http://fixture');
  if(!path.startsWith('/api/'))return next();
  requests.push(path);
  if(path==='/api/auth/session')return json(res,{authenticated:true,activityWorkbench:true,csrfToken:'fixture'});
  if(path==='/api/projects')return json(res,{projects:[project,otherProject],workRoot:'C:/fake'});
  if(path==='/api/project-catalog')return json(res,{state:'ready',projects:[{id:'native-project',name:project.name,roots:[{path:project.path,workspaceId:project.id,available:true}]}],workspaces:[]});
  if(path==='/api/sessions')return json(res,{data:[]});
  if(path==='/api/harness/v1/adapters')return json(res,probed?{adapters:[{id:'codex',checkedAt,version:'1.0.0',admission:'native_checks_at_dispatch'},{id:'antigravity',checkedAt,version:null,admission:'binary_unavailable'},{id:'local',checkedAt,version:'1.0.0',admission:'sandbox_checked_at_dispatch'}],dispatch:[{adapter:'codex',backgroundLimit:1,active:0,reason:'foreground'}]}:{error:'offline'},probed?200:503);
  if(path==='/api/harness/v1/overview'){
    if(overviewUnavailable)return json(res,{error:'Overview unavailable'},503);
    const summary=tasks.map(task=>({...task,runs:task.runs.map(({binding,...item})=>({...item,manifest:{...item.manifest,modelConfirmed:!!binding?.turnId&&typeof item.manifest.model==='string'}}))}));
    return json(res,{projects:[{projectId:project.id,tasks:summary},secondUnavailable?{projectId:otherProject.id,unavailable:true}:{projectId:otherProject.id,tasks:[otherTask]}]});
  }
  if(path===prefix+'/snapshot')return json(res,{cursor:task.version,tasks});
  if(path===otherPrefix+'/snapshot')return json(res,{cursor:otherTask.version,tasks:[otherTask]});
  if(path===prefix+'/templates')return json(res,{templates:[]});
  if(path===prefix+'/commands'){
    let value='';for await(const chunk of req)value+=chunk;
    forkCommand=JSON.parse(value);return json(res,fork,202);
  }
  if(path===prefix+'/events'||path===otherPrefix+'/events'){
    res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache'});res.write(': connected\n\n');
    streams.add(res);res.on('close',()=>streams.delete(res));return;
  }
  if(path===prefix+'/canvases'&&req.method==='POST'){
    let source='';for await(const chunk of req)source+=chunk;
    const body=JSON.parse(source),old=canvases.find(item=>item.id===body.id);
    assert.equal(body.expectedVersion,old?.version??0);assert.ok(body.commandId);
    const saved={id:old?.id??'saved-canvas',name:body.name,version:body.expectedVersion+1,taskIds:body.taskIds};
    if(old)canvases.splice(canvases.indexOf(old),1,saved);else canvases.push(saved);
    return json(res,saved);
  }
  if(path===prefix+'/canvases')return json(res,{canvases});
  if(path.endsWith('/spec-run/conversation'))return json(res,{conversationUrl:searchParams.get('subagentId')?'/sessions/child-one':'/sessions/native-origin',messages:[{id:'evidence-one',role:'agent',text:'Actual observed native reply'}]});
  if(path.endsWith('/conversation'))return json(res,{reason:'Fixture native history unavailable'});
  if(path.endsWith('/spec-run/gateway-audit'))return json(res,{records:[{tool:'memory_search',step:'spec',source:'a'.repeat(64),time:Date.parse(checkedAt),outcome:'allowed'}]});
  if(path.endsWith('/diff'))return json(res,{baseCommit:'b'.repeat(40),files:['notes.md'],patch:'+ reviewed change'});
  return json(res,{});
});}}]});
await server.listen();
const origin='http://127.0.0.1:'+server.httpServer.address().port;
const workbench=origin+'/harness?project='+project.id;
let browser;
try{
  browser=await chromium.launch({channel:'chrome',headless:true});
  const errors=[];
  const desktop=await browser.newPage({locale:'en-US',viewport:{width:1440,height:980}});
  desktop.on('pageerror',error=>errors.push(error.message));
  await desktop.goto(workbench);
  const inbox=desktop.locator('.harness-inbox-card');
  await inbox.waitFor();
  const identity=await inbox.getAttribute('data-attention-id');
  task.version++;
  await desktop.getByRole('button',{name:'Sync again',exact:true}).count().then(async count=>{if(count)await desktop.getByRole('button',{name:'Sync again',exact:true}).click();else for(const stream of streams)stream.write(`id: ${task.version}\nevent: change\ndata: {}\n\n`);});
  assert.equal(await inbox.getAttribute('data-attention-id'),identity);
  await inbox.getByText('F1 · Security section',{exact:true}).click();
  await inbox.getByText('Author evidence refers to the scoped test',{exact:true}).waitFor();
  await desktop.getByText('Manual CLI intake',{exact:true}).waitFor();
  await desktop.locator('.harness-board').getByText('Model · fixture-current-model',{exact:true}).waitFor();
  await desktop.locator('.harness-board').getByText('Selected model · fixture-next-model',{exact:true}).waitFor();
  await desktop.getByText('Executor diagnostics',{exact:true}).click();
  await desktop.getByText('Executable unavailable',{exact:true}).waitFor();
  await desktop.getByText('Background workflow slots 0/1 · Waiting for foreground conversations',{exact:true}).waitFor();
  probed=false;
  await desktop.getByRole('button',{name:'Refresh adapter status',exact:true}).click();
  await desktop.getByText(/Could not refresh adapter status/).waitFor();
  assert.equal(await desktop.getByText('Executable unavailable',{exact:true}).count(),1);
  await desktop.locator('.harness-board').scrollIntoViewIfNeeded();
  await desktop.screenshot({path:output+'/english-desktop-board.png'});
  probed=true;
  const canvas=desktop.getByLabel('Conversation canvas',{exact:true});
  await canvas.selectOption('review-canvas');
  assert.equal(await desktop.locator('[data-run-id=fork-run]').count(),0);
  await canvas.selectOption('fork-canvas');
  assert.equal(await desktop.locator('[data-run-id=spec-run]').count(),0);
  await desktop.getByRole('button',{name:'New canvas',exact:true}).click();
  assert.equal(await desktop.getByLabel('Canvas name',{exact:true}).evaluate(el=>document.activeElement===el),true);
  await desktop.getByLabel('Canvas name',{exact:true}).fill('Combined review');
  await desktop.getByRole('checkbox',{name:'Source decision',exact:true}).check();
  await desktop.getByRole('checkbox',{name:'Comparison branch',exact:true}).check();
  await desktop.getByRole('button',{name:'Save canvas',exact:true}).click();
  await canvas.locator('option[value=saved-canvas]').waitFor({state:'attached'});
  assert.equal(await desktop.locator('[data-run-id=fork-run]').getAttribute('data-parent-id'),review.id);
  await desktop.getByRole('button',{name:'Edit canvas',exact:true}).click();
  await desktop.getByLabel('Canvas name',{exact:true}).fill('Combined review evidence');
  await desktop.getByRole('button',{name:'Save canvas',exact:true}).click();
  await desktop.reload();
  await canvas.selectOption('saved-canvas');
  await desktop.locator('[data-run-id=spec-run]').click();
  const inspector=desktop.locator('#harness-run-detail');
  await inspector.locator('a[href="/sessions/native-origin"]').waitFor();
  await inspector.getByText('View recent native messages',{exact:true}).click();
  await inspector.getByText('Actual observed native reply',{exact:true}).waitFor();
  assert.ok(!requests.some(path=>path.includes('gateway-audit')));
  await inspector.getByText('Shared tool activity',{exact:true}).click();
  await inspector.getByText('memory_search',{exact:true}).waitFor();
  await inspector.getByText('Task workspace diff',{exact:true}).click();
  await inspector.getByRole('button',{name:/Load/}).click();
  await inspector.getByText('+ reviewed change',{exact:true}).waitFor();
  await inspector.scrollIntoViewIfNeeded();
  await desktop.screenshot({path:output+'/english-desktop-canvas.png'});
  await desktop.getByRole('button',{name:/child-one/}).click();
  await inspector.locator('a[href="/sessions/child-one"]').waitFor();
  await desktop.locator('[data-run-id=review-run]').click();
  await inspector.getByText('No verifiable native conversation history for this node.',{exact:false}).waitFor();

  for(const [locale,width,label] of [['zh-CN',390,'会话画布'],['en-US',390,'Conversation canvas'],['zh-CN',1440,'会话画布']]){
    const page=await browser.newPage({locale,viewport:{width,height:900}});
    page.on('pageerror',error=>errors.push(error.message));
    await page.goto(workbench);
    const picker=page.getByLabel(label,{exact:true});
    await picker.selectOption('saved-canvas');
    const node=page.locator('[data-run-id=spec-run]');
    await node.focus();
    assert.equal(await node.evaluate(el=>getComputedStyle(el).outlineWidth),'2px');
    await page.screenshot({path:`${output}/${locale}-${width}-focus.png`});
    await page.keyboard.press('Enter');
    if(width===390)await page.waitForFunction(()=>document.activeElement?.id==='harness-run-detail');
    await page.locator('#harness-run-detail a[href="/sessions/native-origin"]').waitFor();
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    await page.screenshot({path:`${output}/${locale}-${width}-detail.png`});
    await page.close();
  }
  task.gate='before_plan';task.version++;
  await desktop.getByRole('button',{name:'Sync again',exact:true}).click();
  await inspector.getByText('Fork the reviewed Spec',{exact:true}).click();
  await inspector.getByLabel('Fork task title',{exact:true}).fill('Fork from canvas');
  await inspector.getByRole('button',{name:'Create forked task',exact:true}).click();
  await desktop.waitForURL('**/harness?project=project-fixture&task=fork-task');
  assert.deepEqual([forkCommand.type,forkCommand.taskId,forkCommand.expectedVersion],['fork',task.id,task.version]);

  const projectSelect=desktop.locator('.harness-header select');
  const requestsBeforeOverview=requests.length;
  await projectSelect.selectOption('all',{timeout:4000});
  await desktop.waitForURL('**/harness?project=all');
  const sourceLink=desktop.locator('.harness-board').getByRole('link',{name:/Source decision/});
  const secondLink=desktop.locator('.harness-board').getByRole('link',{name:/Release inspection/});
  await sourceLink.getByText(project.name,{exact:true}).waitFor();
  await secondLink.getByText(otherProject.name,{exact:true}).waitFor();
  await sourceLink.getByText('Model · fixture-current-model',{exact:true}).waitFor();
  await desktop.locator('.harness-board').getByText('Selected model · fixture-next-model',{exact:true}).waitFor();
  assert.equal(await desktop.locator('.harness-board').getByText('fixture-previous-model',{exact:false}).count(),0);
  assert.equal(await secondLink.getAttribute('href'),'/harness?project=second-project&task=second-task');
  assert.equal(await desktop.getByRole('button',{name:'New orchestration task',exact:true}).count(),0);
  assert.ok(!requests.slice(requestsBeforeOverview).some(path=>path.startsWith('/api/harness/v1/projects/')&&path.endsWith('/events')),'overview uses no per-project event streams');

  const overviewRefresh=desktop.getByRole('button',{name:'Refresh all projects',exact:true});
  overviewUnavailable=true;
  await overviewRefresh.click();
  await secondLink.getByText('Last known status',{exact:true}).waitFor();
  overviewUnavailable=false;
  secondUnavailable=true;
  await overviewRefresh.click();
  await desktop.getByText('Could not sync Second workspace.',{exact:true}).waitFor();
  await sourceLink.waitFor();
  await secondLink.waitFor({state:'hidden'});
  await desktop.screenshot({path:output+'/english-desktop-overview-partial.png'});
  secondUnavailable=false;
  await overviewRefresh.click();
  await desktop.getByText('Could not sync Second workspace.',{exact:true}).waitFor({state:'hidden'});
  await sourceLink.focus();await desktop.keyboard.press('Tab');
  assert.equal(await secondLink.evaluate(element=>element.matches(':focus-visible')),true);
  await desktop.screenshot({path:output+'/english-desktop-overview.png'});
  await desktop.keyboard.press('Enter');
  await desktop.waitForURL('**/harness?project=second-project&task=second-task');
  await desktop.waitForFunction(()=>document.activeElement?.id==='harness-detail-title');
  assert.equal(await desktop.locator('#harness-detail-title').textContent(),otherTask.title);

  for(const [locale,width,label,warning] of [
    ['zh-CN',390,'工作台项目','无法同步 Second workspace。'],
    ['en-US',390,'Workbench project','Could not sync Second workspace.'],
    ['zh-CN',1440,'工作台项目','无法同步 Second workspace。'],
  ]){
    const page=await browser.newPage({locale,viewport:{width,height:900}});
    page.on('pageerror',error=>errors.push(error.message));
    secondUnavailable=true;
    await page.goto(origin+'/harness?project=all');
    const field=page.getByRole('combobox',{name:label,exact:true});
    await field.focus();
    assert.equal(await field.inputValue(),'all');
    await page.getByText(warning,{exact:true}).waitFor();
    assert.equal(await page.locator('.harness-board').getByRole('link',{name:/Release inspection/}).count(),0);
    await page.screenshot({path:`${output}/${locale}-${width}-overview-partial.png`});
    secondUnavailable=false;
    await page.getByRole('button',{name:locale==='zh-CN'?'刷新全部项目':'Refresh all projects',exact:true}).click();
    const first=page.locator('.harness-board').getByRole('link',{name:/Source decision/});
    const second=page.locator('.harness-board').getByRole('link',{name:/Release inspection/});
    await second.waitFor();
    await first.focus();await page.keyboard.press('Tab');
    assert.equal(await second.evaluate(element=>element.matches(':focus-visible')),true);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    await page.screenshot({path:`${output}/${locale}-${width}-overview.png`});
    await page.keyboard.press('Enter');
    await page.waitForURL('**/harness?project=second-project&task=second-task');
    await page.close();
  }
  assert.deepEqual(errors,[]);
  console.log('PASS: inbox evidence and identity, adapter coverage, saved canvas editing and fork, native evidence, lazy audit, workspace diff, cross-project cards, partial recovery and zh/en desktop/mobile keyboard');
}finally{
  for(const stream of streams)stream.end();
  await browser?.close();
  await server.close();
}
