// Build with npm run build, then run node tests/conversation-workbench.browser.mjs.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {chromium} from 'playwright';
import {openSessionSearch,withSessionFilters} from './fixtures/sidebar-controls.mjs';
import {greetingPassword,openGreetingWeb} from './fixtures/greeting-web.mjs';
import {chooseWorkspaceModel} from './fixtures/workspace-picker.mjs';

const output=resolve(process.env.CONVERSATION_BROWSER_OUTPUT??'.local/qa-temp/management-fullstack');
const port=Number(process.env.CONVERSATION_BROWSER_PORT??49573);
const channel=process.env.CONVERSATION_BROWSER_CHANNEL??'msedge';
const origin='http://127.0.0.1:'+port;
await mkdir(output,{recursive:true});
const dir=await mkdtemp(join(output,'web-'));
const web=await openGreetingWeb(dir,origin,resolve(process.env.CONVERSATION_WORKSPACE_DIST??'dist'));
const sessions=[
  {agent:'codex',label:'Codex',reply:'你好，来自 Codex。'},
  {agent:'antigravity',label:'Antigravity',reply:'你好，来自 Antigravity。'},
];
const receipts=[],pageErrors=[],consoleErrors=[],timelineErrors=[];
const button=(page,name)=>page.getByRole('button',{name,exact:true});
const reply=(page,session)=>page.getByText(session.reply,{exact:true});
const row=(page,session)=>page.locator('.recent-row').filter({has:page.locator('a[href="'+session.path+'"]')});
const menu=(page,session)=>row(page,session).getByRole('button',{name:/Conversation menu |会话菜单 /});
const archivedNotice=page=>page.getByRole('status').filter({hasText:'This conversation is archived. You can read its history.'});
const composer=page=>page.getByRole('textbox',{name:'Continue this conversation',exact:true});
const toPath=url=>new URL(url).pathname;
let browser;
let page;
let stage='setup';

async function openPage(context,locale) {
  const page=await context.newPage();
  page.setDefaultTimeout(12_000);
  await page.addInitScript(language=>localStorage.setItem('codex-web:locale:v1',language),locale);
  page.on('pageerror',error=>pageErrors.push(error.message));
  page.on('console',message=>{
    if(message.type()==='error')consoleErrors.push({message:message.text(),url:message.location().url});
  });
  page.on('response',async response=>{
    if(response.status()>=400&&toPath(response.url()).endsWith('/timeline')){
      const body=await response.json().catch(()=>({}));
      timelineErrors.push({path:toPath(response.url()),status:response.status(),code:body.code,error:body.error});
    }
  });
  return page;
}

async function manage(page,session,action,field,value) {
  const [response]=await Promise.all([
    page.waitForResponse(response=>toPath(response.url())==='/api'+session.path+'/management'&&response.request().method()==='POST'),
    button(page,action).click(),
  ]);
  const payload=response.request().postDataJSON();
  const body=await response.json();
  assert.equal(response.status(),200,JSON.stringify(body));
  assert.deepEqual({field:payload.field,value:payload.value,expectedVersion:payload.expectedVersion},
    {field,value,expectedVersion:session.management.version});
  assert.match(payload.clientRequestId,/^[a-zA-Z0-9_-]{8,128}$/);
  session.management={...session.management,[field]:value,version:session.management.version+1};
  assert.deepEqual(body,{status:'applied',management:session.management});
  receipts.push({agent:session.agent,conversationId:session.conversationId,payload,body});
}

try {
  await web.app.listen({host:'127.0.0.1',port});
  browser=await chromium.launch({channel,headless:true});
  const context=await browser.newContext({locale:'en-US',viewport:{width:1440,height:960}});
  page=await openPage(context,'en');
  await page.goto(origin);
  assert.match(await page.title(),/Codex Web/);
  await page.locator('input[type=password]').fill(greetingPassword);
  await page.locator('main.login form button').click();
  const projectPicker=page.getByLabel('Project',{exact:true});
  for(const session of sessions){
    stage='start '+session.agent;
    await projectPicker.selectOption({label:'Greeting project'});
    await chooseWorkspaceModel(page,session.agent);
    await page.getByLabel('Task',{exact:true}).fill('你好');
    await page.getByRole('button',{name:/^Start task/}).click();
    await reply(page,session).first().waitFor({timeout:20_000});
    session.path=toPath(page.url());
    assert.match(session.path,/^\/conversations\/[0-9a-f-]{36}$/);
    const identity=await (await context.request.get(origin+'/api'+session.path)).json();
    assert.equal(identity.agentId,session.agent);
    assert.equal(identity.conversationUrl,session.path);
    session.conversationId=identity.conversationId;
    session.legacyUrl=identity.legacyUrl;
    session.management={favorite:false,hidden:false,archived:false,version:0};
    await page.getByRole('link',{name:/New task/}).first().click();
  }

  stage='project group and bookmarks';
  const group=page.getByRole('navigation',{name:'Recent conversations',exact:true}).locator('.project-session-group')
    .filter({has:page.getByRole('heading',{name:'Greeting project',exact:true})});
  for(const session of sessions){
    await group.locator('a[href="'+session.path+'"]').click();
    await reply(page,session).first().waitFor();
    await page.locator('.timeline .message.user').getByText('你好',{exact:true}).waitFor();
    await page.goto(origin+session.legacyUrl);
    await reply(page,session).first().waitFor();
    await page.locator('.timeline .message.user').getByText('你好',{exact:true}).waitFor();
    const actions=button(page,'Actions');
    await actions.press('Enter');
    const workspace=page.locator('.session-actions-menu:popover-open');
    await workspace.locator('.round-topic>summary').waitFor();
    await workspace.locator('.round-write-ceiling>summary').waitFor();
    await page.keyboard.press('Escape');
    assert.equal(await actions.evaluate(element=>element===document.activeElement),true);
  }
  const [,editor]=sessions;
  const oldTab=await openPage(context,'en');
  await oldTab.goto(origin+editor.legacyUrl);
  await composer(oldTab).waitFor();
  await page.bringToFront();
  const showHidden=page.getByLabel('Show hidden conversations',{exact:true});
  const search=await openSessionSearch(page);
  for(const session of sessions){
    stage='manage '+session.agent;
    const trigger=menu(page,session);
    await trigger.focus();
    await page.keyboard.press('Enter');
    const first=button(page,session.agent==='codex'?'Rename':'Change Web name');
    await first.waitFor();
    assert.equal(await first.evaluate(element=>element===document.activeElement),true);
    await page.screenshot({path:join(output,'desktop-'+session.agent+'-menu.png')});
    await page.keyboard.press('Escape');
    assert.equal(await trigger.evaluate(element=>element===document.activeElement),true);
    await page.keyboard.press('Enter');
    await manage(page,session,'Favorite','favorite',true);
    await row(page,session).locator('.session-link').filter({hasText:/★/}).waitFor();
    await trigger.click();
    await manage(page,session,'Hide from Web','hidden',true);
    await row(page,session).waitFor({state:'detached'});
    assert.equal(await search.evaluate(element=>element===document.activeElement),true);
    await withSessionFilters(page,()=>showHidden.check());
    await row(page,session).locator('.session-link').filter({hasText:/\(hidden\)/}).waitFor();
    await trigger.click();
    await manage(page,session,'Show again','hidden',false);
    await row(page,session).locator('.session-link').filter({hasNotText:/\(hidden\)/}).waitFor();
    await withSessionFilters(page,()=>showHidden.uncheck());
  }

  stage='archive a standard conversation while its old bookmark is open';
  await withSessionFilters(page,filters=>filters.getByRole('combobox',{name:'Conversation grouping',exact:true}).selectOption('flat'));
  await menu(page,editor).click();
  page.once('dialog',dialog=>dialog.accept());
  await manage(page,editor,'Archive conversation','archived',true);
  await row(page,editor).waitFor({state:'detached'});
  await archivedNotice(oldTab).waitFor();
  assert.equal(await composer(oldTab).count(),0);
  await reply(oldTab,editor).first().waitFor();
  await oldTab.reload();
  await archivedNotice(oldTab).waitFor();
  await reply(oldTab,editor).first().waitFor();
  await oldTab.screenshot({path:join(output,'desktop-archived-bookmark.png')});
  const {csrfToken}=await (await context.request.get(origin+'/api/auth/session')).json();
  const blocked=await context.request.post(origin+'/api'+editor.legacyUrl+'/messages',{
    data:{text:'archived write',clientRequestId:randomUUID()},headers:{origin,'x-csrf-token':csrfToken},
  });
  assert.equal(blocked.status(),409);
  assert.equal((await blocked.json()).code,'CONVERSATION_ARCHIVED');

  stage='find, restore, and write again';
  await page.bringToFront();
  const scope=page.getByLabel('Conversation list scope',{exact:true});
  await scope.selectOption('archived');
  const [matched]=await Promise.all([
    page.waitForResponse(response=>{
      const {pathname,searchParams}=new URL(response.url());
      return response.ok()&&pathname==='/api/sessions'&&searchParams.get('archived')==='true'&&searchParams.get('searchTerm')==='你好';
    }),
    search.fill('你好'),
  ]);
  const archivedResult=await matched.json();
  assert.ok(archivedResult.data.some(item=>item.conversationId===editor.conversationId&&item.management.archived));
  const archivedRow=page.locator('.recent-row').filter({has:page.getByRole('img',{name:'Last agent used: '+editor.label,exact:true})});
  await archivedRow.getByRole('button',{name:/Conversation menu /}).click();
  await button(page,'Restore archive').waitFor();
  await page.screenshot({path:join(output,'desktop-archive-menu.png')});
  page.once('dialog',dialog=>dialog.accept());
  await manage(page,editor,'Restore archive','archived',false);
  await row(page,editor).waitFor();
  assert.equal(await scope.inputValue(),'recent');
  await archivedNotice(oldTab).waitFor({state:'hidden'});
  await composer(oldTab).fill('你好');
  const [sent]=await Promise.all([
    oldTab.waitForResponse(response=>toPath(response.url())==='/api'+editor.legacyUrl+'/messages'&&response.request().method()==='POST'),
    button(oldTab,'Send').click(),
  ]);
  assert.equal(sent.ok(),true,await sent.text());
  await reply(oldTab,editor).nth(1).waitFor({timeout:20_000});

  stage='Chinese narrow viewport';
  const mobileContext=await browser.newContext({
    locale:'zh-CN',viewport:{width:390,height:844},isMobile:true,hasTouch:true,deviceScaleFactor:1,
    storageState:await context.storageState(),
  });
  const mobile=await openPage(mobileContext,'zh-CN');
  await mobile.goto(origin+editor.path);
  await reply(mobile,editor).nth(1).waitFor();
  const actions=button(mobile,'操作');
  await actions.press('Enter');
  const workspace=mobile.locator('.session-actions-menu:popover-open');
  await workspace.getByText(/会话事项/).waitFor();
  const workspaceBounds=await workspace.boundingBox();
  assert.ok(workspaceBounds.x>=8&&workspaceBounds.x+workspaceBounds.width<=382);
  await mobile.screenshot({path:join(output,'chinese-narrow-workspace-actions.png')});
  await mobile.keyboard.press('Escape');
  assert.equal(await actions.evaluate(element=>element===document.activeElement),true);
  await button(mobile,'展开左侧栏').tap();
  const touchMenu=menu(mobile,editor);
  await touchMenu.tap();
  const favorite=button(mobile,'取消收藏');
  await favorite.waitFor();
  assert.ok((await touchMenu.boundingBox()).width>=44);
  assert.equal(await favorite.evaluate(element=>{
    const bounds=element.parentElement.getBoundingClientRect();
    return bounds.left>=0&&bounds.top>=0&&bounds.right<=innerWidth&&bounds.bottom<=innerHeight&&element.offsetHeight>=44;
  }),true);
  await mobile.screenshot({path:join(output,'chinese-narrow-menu.png')});

  stage='cross-check SQLite and HTTP receipts';
  const db=new DatabaseSync(join(dir,'web','metadata.sqlite'),{readOnly:true,timeout:5_000});
  try {
    const preference=db.prepare('SELECT favorite,hidden,archived,version FROM conversation_preferences WHERE conversationId=?');
    const log=db.prepare('SELECT field,value,expectedVersion,response,errorCode FROM conversation_management_commands WHERE conversationId=? AND clientRequestId=?');
    for(const session of sessions){
      const response=await context.request.get(origin+'/api'+session.path+'/management');
      assert.equal(response.ok(),true,await response.text());
      assert.deepEqual(await response.json(),{management:session.management});
      assert.deepEqual({...preference.get(session.conversationId)},{favorite:1,hidden:0,archived:0,version:session.management.version});
    }
    assert.equal(db.prepare('SELECT count(*) AS count FROM conversation_management_commands').get().count,receipts.length);
    for(const {conversationId,payload,body} of receipts){
      const receipt=log.get(conversationId,payload.clientRequestId);
      assert.deepEqual({...receipt,response:JSON.parse(receipt.response)},{
        field:payload.field,value:Number(payload.value),expectedVersion:payload.expectedVersion,response:body.management,errorCode:null,
      });
    }
  } finally {db.close();}
  assert.deepEqual(pageErrors,[]);
  assert.deepEqual(consoleErrors.filter(({message,url})=>!(url===origin+'/api/account/usage'&&message.includes('503'))),[]);
  const evidence={channel,origin,dir,sessions,receipts,pageErrors,consoleErrors};
  await writeFile(join(output,'receipts.json'),JSON.stringify(evidence,null,2)+'\n');
  console.log(`Conversation workbench passed (${receipts.length} management receipts, 2 sources, 2 viewports). ${output}`);
} catch(error) {
  console.error('Conversation workbench failed at '+stage,page?.url(),{timelineErrors,pageErrors,consoleErrors});
  await page?.screenshot({path:join(output,'failed.png'),timeout:2_000}).catch(()=>{});
  throw error;
} finally {
  try {await browser?.close();} finally {await web.close();}
}
