// npm run build, then node tests/antigravity-draft.browser.mjs
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {openAntigravityEditor} from '../src/adapters/antigravity/interactive.ts';
import {acpConversationDriver} from '../src/adapters/antigravity/conversation-driver.ts';
import {Runtime} from '../src/codex/runtime.ts';
import {Projects} from '../src/projects.ts';
import {buildServer} from '../src/server/app.ts';
import {initializeAuth} from '../src/server/auth.ts';

const output=resolve('.local/qa-temp/antigravity-draft-browser');
await mkdir(output,{recursive:true});
const root=await mkdtemp(join(output,'run-'));
const journal=join(root,'wire.jsonl'),dataDir=join(root,'data'),native=join(root,'native'),work=join(root,'work');
await Promise.all([mkdir(native),mkdir(join(work,'project'),{recursive:true}),writeFile(journal,'')]);
const peer=fileURLToPath(new URL('./fixtures/conversation-turn-peer.mjs',import.meta.url));
const runtime=new Runtime({executable:process.execPath,cwd:native,args:[peer,'codex',journal,'normal']});
const open=(cwd,id,options)=>openAntigravityEditor(cwd,id,{...options,launch:()=>spawn(process.execPath,[peer,'antigravity',journal,'editor-root-permission'],{cwd,stdio:'pipe',windowsHide:true,detached:process.platform!=='win32'})});
const origin='http://127.0.0.1:'+(process.env.AGY_DRAFT_PORT??49789),password='synthetic-antigravity-draft-browser';
await initializeAuth(dataDir,password);
const projects=new Projects(work),projectId=(await projects.list())[0].id;
const app=await buildServer({runtime,projects,dataDir,origin,distDir:resolve(process.env.AGY_DRAFT_DIST??'dist'),editorAgents:[
  {id:'antigravity',label:'Antigravity',view:'standard',permissionModes:['ask','auto','accept-edits','full-access'],available:async()=>true,open,
    openOwned:(cwd,id,beforeBind)=>open(cwd,id,{beforeBind}),conversation:legacy=>acpConversationDriver({agentId:'antigravity',...legacy,open}),
    models:async()=>({models:[{id:'synthetic-gemini',label:'Synthetic Gemini',efforts:['high']}],defaultModel:'synthetic-gemini',defaultEffort:'high'})},
]});
const dispatches=async()=>(await readFile(journal,'utf8')).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line)).filter(event=>event.method==='session/prompt');
let browser,page;
try{
  await app.listen({host:'127.0.0.1',port:Number(new URL(origin).port)});
  browser=process.env.AGY_DRAFT_CDP?await chromium.connectOverCDP(process.env.AGY_DRAFT_CDP):await chromium.launch({channel:'msedge',headless:true});
  const context=process.env.AGY_DRAFT_CDP?browser.contexts()[0]:await browser.newContext();
  const session=async()=>(await context.request.get(origin+'/api/auth/session')).json();
  const post=async(path,data)=>{
    const response=await context.request.post(origin+path,{data,headers:{origin,'x-csrf-token':(await session()).csrfToken}});
    assert.equal(response.status(),200,await response.text());return response.json();
  };
  await post('/api/auth/login',{password});
  for(const [mode,width,height,language] of [['legacy',1440,960,'en'],['unified',390,850,'zh-CN']]){
    page=await context.newPage();page.setDefaultTimeout(6000);
    await page.setViewportSize({width,height});
    await page.addInitScript(value=>localStorage.setItem('codex-web:locale:v1',value),language);
    const created=await post('/api/sessions',{projectId,agentId:'antigravity',clientRequestId:randomUUID()});
    const url='/conversations/'+created.conversationId;
    const legacy='/api/agent-conversations/'+created.threadId;
    const timeline=mode==='legacy'?legacy:'/api'+url+'/timeline';
    const state=await (await context.request.get(origin+timeline)).json();
    await post(mode==='legacy'?legacy+'/messages':'/api'+url+'/messages',{
      text:'First synthetic instruction',clientRequestId:randomUUID(),expectedVersion:state.version,
      ...(mode==='unified'&&{agentId:'antigravity',model:'synthetic-gemini',effort:'high',permissionMode:'prompt'}),
    });
    await page.goto(origin+(mode==='legacy'?'/agent-conversations/'+created.threadId:url));
    const notice=page.getByText(language==='en'?'This Web connection cannot steer the current Antigravity turn. Queue a follow-up or keep it as a draft.':'当前 Web 连接无法在 Antigravity 当前轮插话。可将补充排到下一轮，或留在草稿中。',{exact:true});
    const input=page.locator('.composer textarea');
    const send=page.locator('form.composer button.primary');
    const approve=page.getByRole('button',{name:'Allow once',exact:true});
    const queue=page.getByRole('button',{name:language==='en'?'Queue':'排队',exact:true});
    const queued=page.getByText(language==='en'?'Queued. Sends when the current turn completes successfully.':'已排队，将在当前轮成功完成后发送。',{exact:true});
    const withdraw=page.getByRole('button',{name:language==='en'?'Withdraw queued message':'撤回排队',exact:true});
    await approve.waitFor().catch(async error=>{
      console.error(await page.locator('body').innerText().catch(()=>''));throw error;
    });
    await notice.waitFor().catch(async error=>{
      console.error(await page.locator('.composer').innerText().catch(()=>''));throw error;
    });
    const baseline=(await dispatches()).length;
    const draft='Synthetic draft retained through the current turn';
    await input.fill(draft);if(mode==='legacy')await input.press('Enter');
    assert.equal(await input.inputValue(),draft);
    assert.equal(await send.isDisabled(),true);
    assert.equal((await dispatches()).length,baseline);
    await page.reload();await approve.waitFor();await notice.waitFor();
    assert.equal(await input.inputValue(),draft);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    await input.focus();
    await page.screenshot({path:join(root,mode+'-busy.png')});
    if(mode==='legacy')await page.route(origin+'/api'+url+'/queue',async route=>{
      const response=await route.fetch();assert.equal(response.status(),200,await response.text());
      await route.abort();
    },{times:1});
    await queue.click();await queued.waitFor();
    await page.waitForFunction(()=>document.querySelector('.composer textarea').value==='');
    const independent='Independent unsent draft';
    await input.fill(independent);await page.reload();await queued.waitFor();
    assert.equal(await input.inputValue(),independent);
    await withdraw.press('Enter');await queued.waitFor({state:'hidden'});
    assert.equal(await input.inputValue(),independent);
    const picker=page.locator('[data-next-turn-trigger="permission"]:visible');
    await picker.press('Enter');
    await page.locator('[data-permission=accept-edits]').press('Enter');
    await input.fill(draft);await queue.press('Enter');await queued.waitFor();
    await page.waitForFunction(()=>document.querySelector('.composer textarea').value==='');
    await picker.press('Enter');
    await page.locator('[data-permission=ask]').press('Enter');
    await input.fill(independent);await page.screenshot({path:join(root,mode+'-queued.png')});
    assert.equal((await dispatches()).length,baseline);
    await approve.click();await queued.waitFor({state:'hidden'});
    await page.locator('.timeline').getByText(draft,{exact:true}).waitFor();
    assert.equal((await dispatches()).length,baseline+1);
    assert.match((await dispatches()).at(-1).prompt,/Synthetic draft retained through the current turn/);
    assert.equal(await input.inputValue(),independent);
    await approve.waitFor();
    const resumed=await (await context.request.get(origin+'/api'+url+'/timeline')).json();
    assert.equal(resumed.turns.at(-1).configured.permissionMode,'accept-edits');
    await approve.click();
    await page.close();
  }
  console.log(JSON.stringify({result:'passed',root}));
}finally{
  try {await browser?.close();}finally{try{await app.close();}finally{await runtime.close();}}
}
