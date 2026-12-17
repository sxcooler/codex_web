// npm run build, then node tests/native-task-receipt.browser.mjs.
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,realpath,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {Runtime} from '../src/adapters/codex/runtime.ts';
import {Projects} from '../src/projects.ts';
import {buildServer} from '../src/server/app.ts';
import {initializeAuth} from '../src/server/auth.ts';

const output=resolve('.local/qa-temp/native-task-receipt');
await mkdir(output,{recursive:true});
const root=await realpath(await mkdtemp(join(output,'web-')));
const native=join(root,'native'),work=join(root,'work'),dataDir=join(root,'web'),journal=join(root,'wire.jsonl');
await Promise.all([mkdir(native),mkdir(work),writeFile(journal,'')]);
const projects=new Projects(work);
const port=Number(process.env.NATIVE_TASK_RECEIPT_BROWSER_PORT??49638),origin='http://127.0.0.1:'+port;
const password='isolated-native-task-receipt-password';
const peer=fileURLToPath(new URL('./fixtures/conversation-turn-peer.mjs',import.meta.url));
const runtime=new Runtime({executable:process.execPath,args:[peer,'codex',journal,'project-memory'],cwd:native,idleMs:60_000});
await initializeAuth(dataDir,password);
const app=await buildServer({runtime,projects,dataDir,origin,distDir:resolve('dist'),editorAgents:[
  {id:'codex',label:'Codex',view:'native',available:async()=>true,models:async()=>({models:[]})},
]});
const errors=[],evidence={};
const wire=async()=>(await readFile(journal,'utf8')).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));
const posts=events=>events.filter(event=>['thread/start','turn/start'].includes(event.method));
const shot=(page,name)=>page.screenshot({path:join(root,name+'.png')});
const action=(page,name)=>page.getByRole('button',{name,exact:true});
let browser,page,stage='launch';

async function tabTo(page,target){
  for(let count=0;count<32;count++){
    await page.keyboard.press('Tab');
    if(await target.evaluate(node=>node===document.activeElement&&node.matches(':focus-visible')))return;
  }
  assert.fail('The recovery action was not reachable by Tab with a visible focus state.');
}

async function home(locale,viewport,taskLabel){
  const context=await browser.newContext({locale,viewport,serviceWorkers:'block'});
  const page=await context.newPage();
  page.setDefaultTimeout(9000);
  await page.addInitScript(language=>localStorage.setItem('codex-web:locale:v1',language),locale);
  page.on('pageerror',error=>errors.push(error.message));
  await page.goto(origin);
  await page.locator('input[type=password]').fill(password);
  await page.locator('main.login form button').click();
  await page.getByRole('textbox',{name:taskLabel,exact:true}).waitFor();
  return {context,page};
}

try{
  await app.listen({host:'127.0.0.1',port});
  browser=await chromium.launch({channel:'msedge',headless:true});

  stage='English desktop loses the reply after a real first turn with an attachment';
  const en=await home('en-US',{width:1440,height:960},'Task');
  page=en.page;
  const submitted=[],uploadPosts=[];
  let originalReceipt;
  page.on('request',request=>{
    if(request.method()==='POST'&&new URL(request.url()).pathname==='/api/uploads')uploadPosts.push(request);
  });
  await en.context.route(origin+'/api/sessions',async route=>{
    if(route.request().method()!=='POST')return route.continue();
    const body=route.request().postDataJSON();
    submitted.push(body);
    if(body.recoverCreation===true)return route.continue();
    const upstream=await route.fetch({maxRetries:0});
    assert.equal(upstream.status(),200,await upstream.text());
    originalReceipt=await upstream.json();
    await route.abort('failed');
  });
  const originalText='Check the checksum of the attached synthetic note.';
  const task=page.getByRole('textbox',{name:'Task',exact:true});
  await task.fill(originalText);
  await page.locator('.home input[type=file]').setInputFiles({
    name:'receipt-note.txt',mimeType:'text/plain',buffer:Buffer.from('Synthetic file content.'),
  });
  await page.getByRole('button',{name:/^Start task/}).click();
  const check=action(page,'Check original task');
  await check.waitFor();
  assert.ok(originalReceipt?.threadId&&originalReceipt?.turnId);
  assert.equal(submitted.length,1);
  assert.equal(submitted[0].recoverCreation,false);
  assert.equal(submitted[0].attachmentIds.length,1);
  const writesBeforeReload=posts(await wire());
  stage='English desktop restores a frozen attachment request after a full page reload';
  await page.reload();
  await check.waitFor();
  assert.equal(await task.inputValue(),originalText);
  await page.getByRole('button',{name:/receipt-note\.txt/}).waitFor();
  assert.equal(submitted.length,1,'reload does not POST the frozen request');
  assert.equal(uploadPosts.length,1,'reload does not upload the attachment again');
  assert.deepEqual(posts(await wire()),writesBeforeReload,'reload performs zero native writes');
  await shot(page,'desktop-en-frozen-after-reload');
  const editedText='A different draft must stay out of the original recovery.';
  await task.fill(editedText);
  await tabTo(page,check);
  await shot(page,'desktop-en-attachment-before-recovery');

  stage='English keyboard recovery opens the actual original receipt without a second native write';
  const [recoveredResponse]=await Promise.all([
    page.waitForResponse(response=>response.url()===origin+'/api/sessions'&&response.request().method()==='POST'),
    page.keyboard.press('Enter'),
  ]);
  assert.equal(recoveredResponse.status(),200,await recoveredResponse.text());
  const recovered=await recoveredResponse.json();
  assert.equal(recovered.recoveredCreation,true);
  assert.equal(recovered.threadId,originalReceipt.threadId);
  assert.equal(recovered.turnId,originalReceipt.turnId);
  assert.deepEqual(submitted,[submitted[0],{...submitted[0],recoverCreation:true}]);
  assert.equal(uploadPosts.length,1);
  const writesAfterRecovery=posts(await wire());
  assert.deepEqual(writesAfterRecovery.map(event=>event.method),['thread/start','turn/start']);
  assert.equal(writesAfterRecovery[1].clientRequestId,submitted[0].clientRequestId);
  assert.equal(writesAfterRecovery[1].prompt,originalText);
  assert.match(writesAfterRecovery[1].input[1].text,/receipt-note\.txt/);
  const originalPaths=new Set([recovered.canonicalUrl,'/sessions/'+recovered.threadId]);
  await page.waitForURL(url=>originalPaths.has(url.pathname));
  await page.getByText(originalText,{exact:true}).waitFor();
  await shot(page,'desktop-en-original-task');
  await page.getByRole('link',{name:/New task/}).first().click();
  await task.waitFor();
  assert.equal(await task.inputValue(),editedText);
  assert.equal(await check.count(),0,'the confirmed receipt has been cleared');
  evidence.desktop={viewport:[1440,960],reloadWrites:0,receipt:recovered.recoveredCreation,sameRequest:true,uploads:uploadPosts.length,nativeWrites:writesAfterRecovery.length};
  await en.context.close();

  stage='Chinese narrow form receives a project-only partial result';
  const zh=await home('zh-CN',{width:390,height:844},'任务');
  page=zh.page;
  const submittedProjects=[];
  await zh.context.route(origin+'/api/projects',async route=>{
    if(route.request().method()!=='POST')return route.continue();
    const body=route.request().postDataJSON();
    submittedProjects.push(body);
    if(body.recoverCreation===true)return route.continue();
    // Simulate the route losing its task outcome after the local project was created.
    const project=await projects.create({name:body.name,folderName:body.folderName});
    await route.fulfill({status:504,json:{code:'RUNTIME_RESULT_UNKNOWN',error:'合成测试：已创建项目，首发结果待核对。',project}});
  });
  await action(page,'新建项目').click();
  await page.getByRole('textbox',{name:'显示名称',exact:true}).fill('核对原任务测试项目');
  const folder=page.getByRole('textbox',{name:'目录名称',exact:true});
  await folder.fill('only-created-project');
  const draft=page.getByRole('textbox',{name:'任务',exact:true});
  await draft.fill('应核对的原始项目任务。');
  await page.getByRole('button',{name:/^开始任务/}).click();
  const inspect=action(page,'核对原任务');
  await inspect.waitFor();
  await folder.clear();
  await draft.fill('请保留这段后来修改的草稿。');
  assert.equal(await page.locator('.home form').evaluate(form=>form.checkValidity()),false);
  await tabTo(page,inspect);
  await shot(page,'narrow-zh-project-before-recovery');

  stage='Chinese keyboard recovery uses the original project payload and preserves the draft';
  const [checkedProject]=await Promise.all([
    page.waitForResponse(response=>response.url()===origin+'/api/projects'&&response.request().method()==='POST'),
    page.keyboard.press('Enter'),
  ]);
  assert.equal(checkedProject.status(),504,await checkedProject.text());
  assert.equal((await checkedProject.json()).code,'RUNTIME_RESULT_UNKNOWN');
  assert.equal(submittedProjects[0].recoverCreation,false);
  assert.deepEqual(submittedProjects,[submittedProjects[0],{...submittedProjects[0],recoverCreation:true}]);
  assert.deepEqual(posts(await wire()),writesAfterRecovery,'checking an unverified request writes no native thread or prompt');
  assert.equal(await folder.inputValue(),'');
  assert.equal(await draft.inputValue(),'请保留这段后来修改的草稿。');
  assert.equal(new URL(page.url()).pathname,'/');
  await page.getByText('原任务的回执仍待确认。可以再次核对，或打开最近会话查看。',{exact:true}).waitFor();
  assert.equal(await inspect.isEnabled(),true);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await shot(page,'narrow-zh-project-unverified');
  evidence.narrow={viewport:[390,844],projectOnlyFixture:true,status:checkedProject.status(),sameRequest:true,draftRetained:true,nativeWrites:posts(await wire()).length-writesAfterRecovery.length};

  stage='Signing out and back in on the same page removes the old recovery offer';
  const openSidebar=page.locator('[data-panel-toggle=left]');
  if(await openSidebar.getAttribute('aria-expanded')!=='true')await openSidebar.click();
  await page.getByRole('button',{name:'设置菜单',exact:true}).click();
  await page.getByRole('button',{name:'退出',exact:true}).click();
  await page.locator('input[type=password]').fill(password);
  await page.locator('main.login form button').click();
  await draft.waitFor();
  await page.reload();
  await draft.waitFor();
  assert.equal(await draft.inputValue(),'');
  assert.equal(await inspect.count(),0);
  assert.equal(submittedProjects.length,2);
  assert.deepEqual(posts(await wire()),writesAfterRecovery);
  evidence.narrow.logoutClearedRecovery=true;
  await shot(page,'narrow-zh-after-sign-out');
  assert.deepEqual(errors,[]);
  await zh.context.close();
  console.log('PASS '+JSON.stringify({output:root,...evidence}));
}catch(error){
  await page?.screenshot({path:join(root,'failure.png')}).catch(()=>{});
  throw error;
}finally{
  await writeFile(join(root,'results.json'),JSON.stringify({stage,...evidence,errors},null,2));
  await browser?.close();
  try{await app.close();}finally{await runtime.close();}
}
