// npm run build && node tests/bounded-conversation-timeline.browser.mjs
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,realpath,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {openAntigravityEditor} from '../src/adapters/antigravity/interactive.ts';
import {acpConversationDriver} from '../src/adapters/antigravity/conversation-driver.ts';
import {Runtime} from '../src/codex/runtime.ts';
import {Projects} from '../src/projects.ts';
import {buildServer} from '../src/server/app.ts';
import {initializeAuth} from '../src/server/auth.ts';
import {chooseWorkspaceModel} from './fixtures/workspace-picker.mjs';

const output=resolve('.local/qa-temp/bounded-conversation-timeline');
await mkdir(output,{recursive:true});
const root=await realpath(await mkdtemp(join(output,'web-')));
const native=join(root,'native'),workRoot=join(root,'work'),work=join(workRoot,'History project'),dataDir=join(root,'web'),journal=join(root,'wire.jsonl');
await Promise.all([mkdir(native),mkdir(work,{recursive:true}),writeFile(journal,'')]);
const peer=fileURLToPath(new URL('./fixtures/conversation-turn-peer.mjs',import.meta.url));
const runtime=new Runtime({executable:process.execPath,args:[peer,'codex',journal,'editor-root'],cwd:native});
const open=(cwd,id,options)=>openAntigravityEditor(cwd,id,{...options,launch:()=>spawn(process.execPath,[peer,'antigravity',journal,'editor-root'],
  {cwd,stdio:'pipe',windowsHide:true,detached:process.platform!=='win32'})});
const port=Number(process.env.TIMELINE_BROWSER_PORT??49596),origin='http://127.0.0.1:'+port;
const password='isolated-synthetic-history-password';
await initializeAuth(dataDir,password);
const projects=new Projects(workRoot),projectId=(await projects.list())[0].id;
const app=await buildServer({runtime,projects,dataDir,origin,distDir:resolve(process.env.CONVERSATION_WORKSPACE_DIST??'dist'),editorAgents:[
  {id:'codex',label:'Codex',view:'native',available:async()=>true,models:async()=>({models:[]})},
  {id:'antigravity',label:'Antigravity',view:'standard',available:async()=>true,open,openOwned:(cwd,id,beforeBind)=>open(cwd,id,{beforeBind}),conversation:legacy=>acpConversationDriver({agentId:'antigravity',...legacy,open}),async models(cwd){const session=await open(cwd);try{return session.catalog;}finally{await session.close();}}},
]});
const withDb=(file,run)=>{
  const db=new DatabaseSync(join(dataDir,file));
  try{return run(db);}finally{db.close();}
};
const errors=[],reads=[];
const exerciseReads=page=>{
  page.on('pageerror',error=>errors.push(error.message));
  page.on('response',async response=>{
    const url=new URL(response.url());
    if(!url.pathname.endsWith('/timeline')&&!/^\/api\/agent-conversations\/[^/]+$/.test(url.pathname))return;
    if(response.status()===304){reads.push({url,status:304,count:0});return;}
    if(!response.ok())return;
    try{const result=await response.json();reads.push({url,status:response.status(),count:result.turns?.length});}catch{}
  });
};
const round=(page,id)=>page.locator('[data-turn-id="'+id+'"]').first();
const checkWindowReads=path=>{
  const observed=reads.filter(row=>row.url.pathname===path);
  assert.ok(observed.some(row=>row.count===40));
  assert.ok(observed.every(row=>row.url.searchParams.get('window')==='latest'&&row.count<=40));
};
let browser,page,stage='browser initialization';
try{
  await app.listen({host:'127.0.0.1',port});
  const cdp=process.env.TIMELINE_OBSCURA_CDP;
  browser=cdp?await chromium.connectOverCDP(cdp):await chromium.launch({channel:'msedge',headless:true});
  const context=await browser.newContext({locale:'en-US',viewport:{width:1440,height:960}});
  page=await context.newPage();page.setDefaultTimeout(Number(process.env.TIMELINE_BROWSER_TIMEOUT??15000));
  exerciseReads(page);
  await page.addInitScript(()=>{if(!localStorage.getItem('codex-web:locale:v1'))localStorage.setItem('codex-web:locale:v1','en');});
  await page.goto(origin);
  await page.locator('input[type=password]').fill(password);
  await page.locator('main.login form button').click();
  await page.getByRole('link',{name:/New task/}).first().waitFor();
  const token=await (await context.request.get(origin+'/api/auth/session')).json();
  const request=async(path,payload)=>{
    const response=payload===undefined?await context.request.get(origin+path):await context.request.post(origin+path,
      {data:payload,headers:{origin,'x-csrf-token':token.csrfToken}});
    assert.equal(response.status(),200,await response.text());return response.json();
  };
  const create=async agentId=>{
    const created=await request('/api/sessions',{projectId,agentId,clientRequestId:randomUUID(),...(agentId==='codex'?{permissionMode:'ask'}:{})});
    const destination=await request('/api/conversations/'+created.conversationId);
    await request('/api'+destination.conversationUrl+'/timeline');
    withDb('metadata.sqlite',db=>{
      const state=JSON.parse(String(db.prepare('SELECT data FROM conversation_turn_state WHERE id=?').get(destination.conversationId).data));
      const binding=state.bindings[0];
      const insert=db.prepare('INSERT INTO conversation_turn_records VALUES(?,?,?,?,?)');
      db.exec('BEGIN');
      for(let index=0;index<240;index++){
        const id=agentId+'-history-'+index,clientRequestId=id+'-key';
        const turn={id,clientRequestId,bindingId:binding.id,agentId,source:'web',status:'completed',deliveryState:'received',
          ...(binding.nativeSessionId&&{nativeSessionId:binding.nativeSessionId}),
          requested:{},text:'Historical user text '+index,reply:'Recorded outcome '+index};
        insert.run(destination.conversationId,id,clientRequestId,'history-fixture',JSON.stringify(turn));
      }
      db.prepare('UPDATE conversation_turn_state SET version=1 WHERE id=?').run(destination.conversationId);
      db.exec('COMMIT');
    });
    return destination;
  };
  const codex=await create('codex'),editor=await create('antigravity');
  withDb('agent-conversations.sqlite',db=>{
    const insert=db.prepare('INSERT INTO turns(id,chat,data,dispatched) VALUES(?,?,?,1)');
    for(let index=0;index<81;index++){
      const id='legacy-editor-history-'+index;
      insert.run(id,editor.sourceId,JSON.stringify({id,text:'Original editor text '+index,reply:'Original editor result '+index,status:'completed'}));
    }
  });
  const composer=page.locator('.composer textarea');
  const load=async(path,firstVisible,previousId,draft,screenshot,gesture='Home')=>{
    const timeline=page.locator('.timeline');
    assert.equal(await timeline.locator('.history-loader button').count(),0);
    assert.equal(await round(page,previousId).count(),0);
    let resume;
    const hold=new Promise(resolve=>{resume=resolve;});
    const match=url=>url.pathname===path&&url.searchParams.has('before');
    await page.route(match,async route=>{await hold;await route.continue();},{times:1});
    const request=page.waitForRequest(req=>match(new URL(req.url())));
    await timeline.focus();
    if(gesture==='Home')await timeline.press('Home');
    else {
      await timeline.evaluate(el=>{el.scrollTop=0;});
      await timeline.hover();await page.mouse.wheel(0,-400);
    }
    await request;
    const marker=round(page,firstVisible);
    const offset=()=>marker.evaluate(el=>el.getBoundingClientRect().top-el.closest('.timeline').getBoundingClientRect().top);
    const before=await offset();
    if(screenshot)await page.screenshot({path:join(output,screenshot)});
    resume();
    await round(page,previousId).waitFor();
    const after=await offset();
    assert.ok(Math.abs(after-before)<=2,`prepend must retain the original reading position: ${before} → ${after}`);
    assert.equal(await composer.inputValue(),draft);
    assert.equal(await timeline.evaluate(el=>el===document.activeElement),true);
  };
  stage='desktop native root with one history page open';
  await page.goto(origin+codex.conversationUrl);
  await round(page,'codex-history-239').waitFor();
  assert.equal(await page.locator('[data-round-agent]').count(),40);
  const desktopDraft='Keep the draft while reading';
  await composer.fill(desktopDraft);
  await load('/api'+codex.conversationUrl+'/timeline','codex-history-200','codex-history-160',desktopDraft,'desktop-en-load-older.png');
  assert.equal(await page.locator('[data-round-agent]').count(),80);
  await page.screenshot({path:join(output,'desktop-en-history.png')});
  withDb('metadata.sqlite',db=>{
    db.prepare("UPDATE conversation_turn_records SET data=json_set(data,'$.reply',?) WHERE conversationId=? AND id=?")
      .run('The last receipt changed',codex.conversationId,'codex-history-239');
    db.prepare('UPDATE conversation_turn_state SET version=version+1 WHERE id=?').run(codex.conversationId);
  });
  await page.getByText('The last receipt changed',{exact:true}).waitFor();
  await round(page,'codex-history-160').waitFor();
  assert.equal(await composer.inputValue(),desktopDraft);
  checkWindowReads('/api'+codex.conversationUrl+'/timeline');

  stage='correct an earlier message without reloading or duplicating the source row';
  const older=round(page,'codex-history-160');
  await older.getByRole('button',{name:'Requirement actions'}).press('Enter');
  const edit=older.getByRole('dialog',{name:'Correct or withdraw a requirement'});
  await edit.getByRole('textbox').fill('Correction on the older page.');
  const [corrected]=await Promise.all([
    page.waitForResponse(response=>response.url()===origin+'/api'+codex.conversationUrl+'/topic/replace'),
    edit.getByRole('button',{name:'Save correction'}).press('Enter'),
  ]);
  assert.equal(corrected.status(),200,await corrected.text());
  assert.equal((await corrected.json()).window.requirementSource.id,'codex-history-160');
  await edit.getByText('Correction on the older page.',{exact:true}).waitFor();
  assert.equal(await older.getByText('Historical user text 160',{exact:true}).count(),1);
  assert.equal(await page.locator('[data-round-agent]').count(),80);
  assert.equal(await composer.inputValue(),desktopDraft);
  await page.keyboard.press('Escape');

  stage='failed unified page waits for a keyboard retry';
  const beforePage=url=>url.pathname==='/api'+codex.conversationUrl+'/timeline'&&url.searchParams.has('before');
  let attempts=0;
  await page.route(beforePage,async route=>{
    attempts++;
    if(attempts===1)await route.fulfill({status:503,json:{error:'Synthetic history read failure'}});
    else await route.continue();
  });
  const timeline=page.locator('.timeline');
  await timeline.press('Home');
  const retry=timeline.getByRole('button',{name:'Load earlier messages',exact:true});
  await retry.waitFor();
  await timeline.press('PageUp');
  await retry.focus();
  await page.screenshot({path:join(output,'desktop-en-history-retry.png')});
  assert.equal(attempts,1);
  await retry.press('Enter');
  await round(page,'codex-history-120').waitFor();
  assert.equal(attempts,2);
  assert.equal(await retry.count(),0);
  assert.equal(await timeline.evaluate(el=>el===document.activeElement),true);
  assert.equal(await composer.inputValue(),desktopDraft);
  await page.unroute(beforePage);

  stage='select a different agent with a paginated timeline';
  const beforeSwitch=reads.length;
  await chooseWorkspaceModel(page,'antigravity','synthetic-gemini','high');
  assert.equal(await page.locator('.handoff-scope').count(),0);
  assert.equal(await composer.inputValue(),desktopDraft);
  await page.getByRole('button',{name:'Send',exact:true}).and(page.locator(':enabled')).waitFor();
  assert.ok(!reads.slice(beforeSwitch).some(row=>row.url.pathname==='/api'+codex.conversationUrl+'/timeline'&&!row.url.search));
  await page.screenshot({path:join(output,'desktop-en-paginated-handoff.png')});

  stage='narrow editor root keeps canonical and original history';
  await page.evaluate(()=>localStorage.setItem('codex-web:locale:v1','zh-CN'));
  await page.setViewportSize({width:390,height:844});
  await page.goto(origin+editor.conversationUrl);
  await round(page,'antigravity-history-239').waitFor();
  assert.equal(await page.locator('[data-round-agent]').count(),40);
  assert.equal(await page.locator('.agent-turn').count(),40);
  const narrowDraft='保留这段待发送草稿';
  await composer.fill(narrowDraft);
  await load('/api'+editor.legacyUrl,'legacy-editor-history-41','legacy-editor-history-1',narrowDraft,'mobile-zh-load-older.png','wheel');
  await load('/api'+editor.legacyUrl,'legacy-editor-history-1','legacy-editor-history-0',narrowDraft);
  await load('/api'+editor.conversationUrl+'/timeline','legacy-editor-history-0','antigravity-history-160',narrowDraft);
  assert.equal(await page.locator('[data-round-agent]').count(),80);
  assert.equal(await page.locator('.agent-turn').count(),81);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  checkWindowReads('/api'+editor.conversationUrl+'/timeline');
  checkWindowReads('/api'+editor.legacyUrl);
  await page.screenshot({path:join(output,'mobile-zh-history.png')});

  stage='project memory opens and verifies an older source';
  await page.getByRole('button',{name:'操作',exact:true}).press('Enter');
  await page.getByRole('button',{name:'项目记忆',exact:true}).click();
  await page.getByText('新提议',{exact:true}).click();
  const source=page.getByLabel('会话来源',{exact:true});
  await source.selectOption(JSON.stringify(['antigravity-history-0','user']));
  assert.equal(await page.getByLabel('原文',{exact:true}).inputValue(),'Historical user text 0');
  assert.ok(reads.some(row=>row.url.pathname==='/api'+editor.conversationUrl+'/timeline'&&!row.url.search&&row.count===240));
  await page.screenshot({path:join(output,'mobile-zh-old-memory-source.png')});

  stage='old notification opens and focuses the exact historical round';
  const beforeNotice=reads.length;
  await page.goto(origin+codex.conversationUrl+'?notification=1&roundId=codex-history-0&kind=complete');
  await page.waitForFunction(()=>document.activeElement?.getAttribute('data-turn-id')==='codex-history-0');
  await page.waitForFunction(()=>!new URL(location.href).searchParams.has('notification'));
  const notificationReads=reads.slice(beforeNotice).filter(row=>row.url.pathname==='/api'+codex.conversationUrl+'/timeline');
  assert.ok(notificationReads.some(row=>row.url.searchParams.get('roundId')==='codex-history-0'&&row.count===1));
  assert.ok(notificationReads.every(row=>row.count<=40&&row.url.searchParams.get('window')==='latest'));
  await page.screenshot({path:join(output,'mobile-zh-old-notification.png')});
  const beforeEditorNotice=reads.length;
  await page.goto(origin+editor.conversationUrl+'?notification=1&roundId=legacy-editor-history-0&kind=complete');
  await page.waitForFunction(()=>document.activeElement?.getAttribute('data-turn-id')==='legacy-editor-history-0');
  await page.waitForFunction(()=>!new URL(location.href).searchParams.has('notification'));
  const editorNoticeReads=reads.slice(beforeEditorNotice).filter(row=>row.url.pathname==='/api'+editor.legacyUrl);
  assert.ok(editorNoticeReads.some(row=>row.url.searchParams.get('roundId')==='legacy-editor-history-0'&&row.count===1));
  assert.ok(editorNoticeReads.every(row=>row.count<=40&&row.url.searchParams.get('window')==='latest'));
  await page.screenshot({path:join(output,'mobile-zh-old-editor-notification.png')});
  assert.deepEqual(errors,[]);
  const records=(await readFile(journal,'utf8')).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));
  assert.equal(records.filter(record=>['turn/start','session/prompt'].includes(record.method)).length,0);
  console.log(JSON.stringify({codex:codex.conversationId,editor:editor.conversationId,roundsPerConversation:240,legacyRounds:81,output}));
}catch(error){
  console.error(stage,page?.url(),error);
  await page?.screenshot({path:join(output,process.env.TIMELINE_OBSCURA_CDP?'obscura-failure.png':'failure.png')}).catch(()=>{});
  throw error;
}finally{
  try{await browser?.close();}finally{await app.close();await runtime.close();}
}
