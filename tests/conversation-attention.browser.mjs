// npm run build && node tests/conversation-attention.browser.mjs
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,realpath,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {openAntigravityEditor} from '../src/adapters/antigravity/interactive.ts';
import {acpConversationDriver} from '../src/adapters/antigravity/conversation-driver.ts';
import {Runtime} from '../src/codex/runtime.ts';
import {Projects} from '../src/projects.ts';
import {buildServer} from '../src/server/app.ts';
import {initializeAuth} from '../src/server/auth.ts';

const base=resolve('.local/qa-temp/conversation-attention-browser');
await mkdir(base,{recursive:true});
const output=await realpath(await mkdtemp(join(base,'web-')));
const nativeHome=join(output,'native'),workRoot=join(output,'work'),dataDir=join(output,'data'),wire=join(output,'wire.jsonl');
await Promise.all([mkdir(nativeHome),mkdir(join(workRoot,'Native work'),{recursive:true}),mkdir(join(workRoot,'Editor work'),{recursive:true}),writeFile(wire,'')]);
const fixture=fileURLToPath(new URL('./fixtures/conversation-turn-peer.mjs',import.meta.url));
const runtime=new Runtime({executable:process.execPath,args:[fixture,'codex',wire,'notification'],cwd:nativeHome,idleMs:60_000,
  writerLease:async(_home,id)=>({released:async()=>(await readFile(wire,'utf8')).includes('"method":"thread/unsubscribe","sessionId":"'+id+'"'),close:async()=>{}})});
const open=(cwd,id,options)=>openAntigravityEditor(cwd,id,{...options,launch:()=>spawn(process.execPath,[fixture,'antigravity',wire,'notification'],
  {cwd,stdio:'pipe',windowsHide:true,detached:process.platform!=='win32'})});
const port=Number(process.env.ATTENTION_BROWSER_PORT??49583),origin='http://127.0.0.1:'+port,password='isolated-attention-password';
await initializeAuth(dataDir,password);
const projects=new Projects(workRoot),registry=await projects.list(),project=name=>registry.find(item=>item.name===name);
const editorProject=project('Editor work'),nativeProject=project('Native work');
const app=await buildServer({runtime,projects,dataDir,origin,distDir:resolve(process.env.ACTIVITY_DIST??'dist'),editorAgents:[
  {id:'codex',label:'Codex',view:'native',available:async()=>true,models:async()=>({models:[]})},
  {id:'antigravity',label:'Antigravity',view:'standard',available:async()=>true,open,
    openOwned:(cwd,id,beforeBind)=>open(cwd,id,{beforeBind}),
    conversation:legacy=>acpConversationDriver({agentId:'antigravity',...legacy,open}),async models(cwd){const peer=await open(cwd);try{return peer.catalog;}finally{await peer.disconnect();}}},
]});
const until=async(predicate,description)=>{
  const end=Date.now()+15_000;
  while(Date.now()<end){const result=await predicate();if(result)return result;await delay(40);}
  assert.fail(description);
};
const watchFocus=(locator)=>until(()=>locator.evaluate(element=>element===document.activeElement).catch(()=>false),'request focus must be exact');
const entries=page=>page.locator('.conversation-attention-items li');
const sidebar=page=>page.locator('.harness-sidebar-link');
const position=value=>value.roundId?'[data-turn-id="'+value.roundId+'"] [data-request-id="'+value.requestId+'"]':'[data-request-id="'+value.requestId+'"]';
let browser,stage='start',errors=[];
const requests=[],polls=new Map();
try{
  await app.listen({host:'127.0.0.1',port});
  browser=await chromium.launch({channel:'msedge',headless:true});
  const desktop=await browser.newContext({locale:'en-US',viewport:{width:1440,height:960}});
  const page=await desktop.newPage();
  const track=page=>{
    const attention=[];polls.set(page,attention);
    page.on('pageerror',error=>errors.push(error.message));
    page.on('request',request=>{
      const url=new URL(request.url());
      if(request.method()==='POST'&&/\/(permissions|respond|messages)$/.test(url.pathname))requests.push(url.pathname);
      if(request.method()==='GET'&&url.pathname==='/api/conversation-attention')attention.push({at:Date.now(),filtered:url.searchParams.has('projectId')});
    });
  };
  track(page);
  await page.addInitScript(()=>localStorage.setItem('codex-web:locale:v1','en'));
  await page.goto(origin);
  await page.locator('input[type=password]').fill(password);
  await page.locator('main.login form button').click();
  await page.getByRole('link',{name:/New task/}).first().waitFor();
  const csrf=(await (await desktop.request.get(origin+'/api/auth/session')).json()).csrfToken;
  const request=async(path,body)=>{
    const response=body===undefined?await desktop.request.get(origin+path):await desktop.request.post(origin+path,
      {headers:{origin,'x-csrf-token':csrf},data:body});
    assert.equal(response.status(),200,await response.text());return response.json();
  };
  assert.equal((await desktop.request.get(origin+'/api/push/public-key')).status(),503,'the inbox works with Push unavailable');
  const create=async(agentId,projectId)=>{
    const prepared=await request('/api/sessions',{projectId,agentId,clientRequestId:randomUUID(),...(agentId==='codex'?{permissionMode:'ask'}:{})});
    return request('/api/conversations/'+prepared.conversationId);
  };
  const inbox=()=>request('/api/conversation-attention');
  const native=await create('codex',nativeProject.id),legacy=await create('antigravity',editorProject.id);
  await request('/api'+native.legacyUrl+'/messages',{text:'Attention input contains private customer material',clientRequestId:randomUUID(),permissionMode:'ask'});
  await request('/api'+legacy.legacyUrl+'/messages',{text:'Private legacy text is never shown in the inbox',clientRequestId:randomUUID()});
  const initial=await until(async()=>{const view=await inbox();return view.items.length===2&&view;},'two scoped requests must be observable');
  const ordinary=initial.items.find(item=>item.kind==='input'),editor=initial.items.find(item=>item.kind==='approval');

  stage='desktop English sidebar count, workbench, project scoping and exact legacy approval';
  await until(()=>sidebar(page).locator('.harness-sidebar-count').innerText().then(value=>value==='1').catch(()=>false),'sidebar must count the initial project’s observed request');
  await sidebar(page).click();
  await until(async()=>await page.locator('.activity-card').count()===2,'the workbench must show native and editor requests exactly once');
  assert.equal(await page.locator('.activity-card[data-state=input]').count(),1);
  assert.equal(await page.locator('.activity-card[data-state=approval]').count(),1);
  assert.doesNotMatch(await page.locator('.activity-board').innerText(),/Private legacy|customer material/);
  await page.getByRole('button',{name:'Timeline',exact:true}).click();
  await page.locator('.activity-lane').first().waitFor();
  assert.equal(await page.locator('.activity-lane').count(),2);
  await page.getByRole('link',{name:'Workflows',exact:true}).click();
  await page.getByRole('heading',{name:'Conversation requests'}).waitFor();
  await page.getByLabel('Workbench project').selectOption('all');
  await page.getByRole('heading',{name:'Cross-project task board'}).waitFor();
  await until(()=>entries(page).count().then(count=>count===2),'all projects must show both observed requests');
  assert.equal(await sidebar(page).locator('.harness-sidebar-count').innerText(),'2');
  assert.doesNotMatch(await page.locator('section[aria-labelledby="conversation-attention"]').innerText(),/Private|checksum|customer material/);
  await page.screenshot({path:join(output,'desktop-en-all-projects.png')});
  await page.getByLabel('Workbench project').selectOption(editorProject.id);
  await until(()=>entries(page).count().then(count=>count===1),'selecting a project must discard the other projects’ entries');
  await page.getByRole('heading',{name:'Workflow requests',exact:true}).waitFor();
  await page.getByText('No workflow tasks need attention.',{exact:true}).waitFor();
  const approval=page.getByRole('link',{name:'View approval in conversation'});
  assert.match(await approval.getAttribute('href'),new RegExp(legacy.conversationId));
  await approval.press('Tab');
  await approval.focus();
  assert.equal(await approval.evaluate(element=>element.matches(':focus-visible')),true);
  await page.screenshot({path:join(output,'desktop-en-project-keyboard.png')});
  const sentBefore=requests.length;
  await approval.press('Enter');
  const pending=page.locator(position(editor));
  await pending.waitFor();await watchFocus(pending);
  assert.equal(requests.length,sentBefore,'inbox activation cannot approve a request');
  await page.keyboard.press('Tab');
  assert.ok(await pending.locator('button:focus-visible').count());
  await pending.getByRole('button',{name:'Allow once'}).click();
  await until(async()=>!(await inbox()).items.some(item=>item.requestId===editor.requestId),'legacy approval must disappear when handled');

  stage='cold Chinese 390px route and exact native response';
  const mobile=await browser.newContext({locale:'zh-CN',viewport:{width:390,height:844},hasTouch:true,isMobile:true,storageState:await desktop.storageState()});
  const narrow=await mobile.newPage();track(narrow);
  await narrow.addInitScript(()=>localStorage.setItem('codex-web:locale:v1','zh-CN'));
  await narrow.goto(origin+'/harness?project='+nativeProject.id);
  await narrow.getByRole('heading',{name:'会话待处理'}).waitFor();
  await narrow.getByRole('heading',{name:'工作流待处理',exact:true}).waitFor();
  await narrow.getByText('当前没有需要处理的工作流任务。',{exact:true}).waitFor();
  const input=narrow.getByRole('link',{name:'在会话中查看输入请求'});
  await input.waitFor();
  const bounds=await input.boundingBox();
  assert.ok(bounds&&bounds.height>=44&&bounds.x+bounds.width<=390);
  assert.equal(await entries(narrow).count(),1);
  await narrow.screenshot({path:join(output,'narrow-zh-native-inbox.png')});
  const before=native.conversationId,sentBeforeInput=requests.length;
  await input.tap();
  const question=narrow.locator(position(ordinary));
  await question.waitFor();await watchFocus(question);
  assert.match(new URL(narrow.url()).pathname,new RegExp(before));
  assert.equal(requests.length,sentBeforeInput,'opening a raw native request remains navigation only');
  await narrow.screenshot({path:join(output,'narrow-zh-native-input.png')});
  await question.getByRole('radio',{name:'Proceed'}).check();
  await question.getByRole('button',{name:'提交回答'}).click();
  await until(async()=>!(await inbox()).items.some(item=>item.requestId===ordinary.requestId),'native input must disappear after its answer');

  stage='canonical project notification and background approvals refresh into the same inbox';
  const path='/api'+native.conversationUrl,read=()=>request(path+'/timeline');
  await until(async()=>{const timeline=await read();return timeline.turns.length&&timeline.turns.at(-1).status==='completed';},'ordinary native turn must complete');
  await request(path+'/messages',{agentId:'antigravity',text:'Private canonical prompt',clientRequestId:randomUUID(),
    expectedVersion:(await read()).version,model:'synthetic-gemini',effort:'high',permissionMode:'prompt'});
  const current=await until(async()=>(await inbox()).items.find(item=>item.roundId&&item.projectId===nativeProject.id),'canonical approval must be observed');
  await narrow.locator('[data-panel-toggle="left"]').first().tap();
  await sidebar(narrow).tap();
  const cross=narrow.getByRole('link',{name:'查看审批'});
  await cross.waitFor();
  const actionCount=requests.length;
  await cross.tap();
  const detail=narrow.locator(position(current));await detail.waitFor();await watchFocus(detail);
  assert.equal(requests.length,actionCount);
  assert.equal(await detail.getByRole('button',{name:'Always allow'}).count(),0);
  await detail.getByRole('button',{name:'Allow once'}).tap();
  await until(async()=>(await inbox()).items.length===0,'handled requests must leave the inbox');
  await narrow.goto(origin+'/harness?project=all');
  await narrow.getByText('当前没有已核实的待处理会话请求。',{exact:true}).waitFor();
  await narrow.screenshot({path:join(output,'narrow-zh-resolved.png')});
  stage='hidden and resumed polling';
  const narrowPolls=polls.get(narrow);
  const setHidden=hidden=>narrow.evaluate(value=>{
    if(value)Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});
    else Reflect.deleteProperty(document,'visibilityState');
    document.dispatchEvent(new Event('visibilitychange'));
  },hidden);
  await setHidden(true);
  const beforeHidden=narrowPolls.length;
  await delay(4300);
  assert.equal(narrowPolls.length,beforeHidden,'no attention request may begin while the view is hidden');
  await setHidden(false);
  await until(()=>narrowPolls.length>beforeHidden,'visibility recovery must refresh attention');
  await until(()=>narrowPolls.length>beforeHidden+1,'the regular attention interval must resume');
  const [resumed,next]=narrowPolls.slice(beforeHidden);
  assert.ok(!resumed.filtered&&!next.filtered&&next.at-resumed.at>=3800);
  const polling={visibility:'simulated in Edge',whileHidden:0,afterResume:narrowPolls.length-beforeHidden,nextIntervalMs:next.at-resumed.at};
  assert.deepEqual(errors,[]);
  await writeFile(join(output,'result.json'),JSON.stringify({pass:true,stage,mode:'production Edge with HTTP push unavailable',initial,current,requests,polling,errors},null,2));
  console.log('PASS '+output);
}catch(error){
  await writeFile(join(output,'failure.json'),JSON.stringify({stage,error:error.stack,errors,requests},null,2));
  for(const [index,page] of (browser?.contexts().flatMap(context=>context.pages())??[]).entries()){
    await page.screenshot({path:join(output,'failure-'+index+'.png'),timeout:2000}).catch(()=>{});
  }
  console.error('FAIL '+stage+' '+output);throw error;
}finally{await browser?.close();await app.close();await runtime.close();}
