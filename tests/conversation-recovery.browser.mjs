// Exercise the production bundle in Chrome with isolated session data.
import assert from 'node:assert/strict';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {build} from 'vite';
import {chromium} from 'playwright';
const evidence='.local/conversation-recovery';await mkdir(evidence,{recursive:true});
const fixture=await readFile('tests/session-toolbar.html','utf8');
const built=await build({logLevel:'silent',build:{write:false,reportCompressedSize:false}});
const files=new Map((Array.isArray(built)?built:[built]).flatMap(chunk=>chunk.output).map(asset=>['/'+asset.fileName,asset]));
const html=String(files.get('/index.html').source),entry=html.match(/<script[^>]*src="([^"]+)"/)[1],css=html.match(/<link[^>]*rel="stylesheet"[^>]*href="([^"]+)"/)[1];
const origin='https://conversation-fixture.invalid';
const old={id:'before',status:'completed',items:[{id:'old-user',type:'userMessage',content:[{type:'text',text:'Earlier prompt'}]},{id:'old-reply',type:'agentMessage',phase:'final_answer',text:'Earlier reply'}]};
const rows=Array.from({length:36},(_,index)=>'Long output '+index).join('\n');
const tools=[{id:'tool-prompt',type:'userMessage',content:[{type:'text',text:'Show tools'}]},...['failed-tool','okay-tool'].map((id,index)=>({id,type:'mcpToolCall',server:'fixture-docs',tool:'lookup-with-a-long-but-readable-name',status:index?'inProgress':'completed',imagePreviews:[{id:'preview'}],result:{isError:!index,content:[{type:'text',text:rows},{type:'resource',resource:{uri:'fixture://resource',mimeType:'text/plain',text:'Embedded resource'}}]}}))];
const browser=await chromium.launch({channel:'chrome',headless:true}),results=[];let currentPage;
try{
 for(const locale of ['zh-CN','en'])for(const width of [1280,390])for(const mode of process.env.RECOVERY_PART==='tools'?['tools']:['normal','first','steer','paged','tools']){
  const page=await browser.newPage({locale,viewport:{width,height:900}}),errors=[],external=[];let imageReads=0;
  currentPage=page;
  page.setDefaultTimeout(8000);page.on('pageerror',error=>{errors.push(error.message);console.error(error.message);});page.on('console',message=>{if(message.type()==='error'){errors.push(message.text());console.error(message.text());}});page.on('request',request=>{if(!request.url().startsWith(origin))external.push(request.url());});
  const seed=mode==='first'?[]:mode==='tools'?[{id:'tools',status:'inProgress',items:tools}]:[mode==='steer'?{...old,status:'inProgress'}:old];
  const setup=`localStorage.setItem('codex-web:locale:v1',${JSON.stringify(locale)});state.snapshot.thread.turns=${JSON.stringify(seed)};
   ${mode==='tools'||mode==='steer'?`state.snapshot.phase='RUNNING';state.snapshot.activeTurnId=${JSON.stringify(seed[0].id)};`:''}
   const originalFetch=window.fetch;window.fetch=async(path,options={})=>{
    if(String(path).includes('/history?'))return response(state.historyPage);
    if(${mode==='first'}&&String(path).endsWith('/messages')&&!state.acceptSend){(state.messages??=[]).push(JSON.parse(options.body));return response({error:'Waiting for owned process exit',code:'RUNTIME_EXIT_UNCONFIRMED'},503);}
    if(String(path).includes('/requests/')&&String(path).endsWith('/respond')){state.calls.push(String(path));state.snapshot.pending=[];state.snapshot.phase='IDLE';return response({});}
    if(String(path).endsWith('/messages')&&state.acceptSend){const input=JSON.parse(options.body);(state.messages??=[]).push(input);const sent=[{id:'sent-b',type:'userMessage',clientId:input.clientRequestId,content:[{type:'text',text:input.text}]},{id:'reply-b',type:'agentMessage',phase:'final_answer',text:'Reply to B'}];if(input.expectedTurnId){state.snapshot.thread.turns[0].items.push(...sent);state.snapshot.thread.turns[0].status='completed';}else state.snapshot.thread.turns.push({id:'second',status:'completed',items:sent});state.snapshot.activeTurnId=null;state.snapshot.phase='IDLE';return response({threadId:'toolbar-test',turnId:input.expectedTurnId??'second',status:'started'});}return originalFetch(path,options);};`;
  await page.route('**/*',route=>{
   const url=new URL(route.request().url());if(url.origin!==origin)return route.abort();
   if(url.pathname.includes('/images/')){imageReads++;return route.fulfill({contentType:'image/png',path:'public/assets/icon-mobile-v1-180.png'});}
   if(url.pathname==='/tests/session-toolbar.html')return route.fulfill({contentType:'text/html; charset=utf-8',body:fixture.replace('<script type="module">','<link rel="stylesheet" href="'+css+'"><script type="module">').replace("await import('/src/web/main.tsx');",setup+"await import('"+entry+"');")});
   const asset=files.get(url.pathname);if(asset)return route.fulfill({contentType:asset.type==='chunk'?'text/javascript':url.pathname.endsWith('.css')?'text/css':'application/octet-stream',body:asset.code??(typeof asset.source==='string'?asset.source:Buffer.from(asset.source))});
   return route.fulfill({status:204});
  });
  await page.goto(origin+'/tests/session-toolbar.html');
  const en=locale==='en';
  const refresh=async()=>{await page.locator('.session-actions-trigger').click();await page.locator('.session-actions-menu button').first().click();await page.waitForFunction(()=>document.querySelector('.session-actions-trigger')?.getAttribute('aria-busy')==='false');};
  await page.waitForFunction(()=>document.querySelector('#message')&&document.querySelector('.session-actions-trigger')?.getAttribute('aria-busy')==='false'&&document.querySelector('.connection')?.classList.contains('online'));
  if(mode==='tools'){
   const failed=page.locator('[data-item-id="failed-tool"]'),okay=page.locator('[data-item-id="okay-tool"]');await failed.waitFor();
   await page.screenshot({path:`${evidence}/tools-first-${locale}-${width}.png`});
   assert.equal(await failed.locator('.tool-content,.native-images,pre').count(),0,'Collapsed MCP must not mount output or media');
   assert.equal(imageReads,0,'Collapsed MCP must not request images');
   await page.locator('.execution-records > summary').click();
   const summary=failed.locator('.mcp-summary'),other=okay.locator('.mcp-summary');
   assert.equal(await summary.getAttribute('aria-expanded'),'false');assert.equal(await other.getAttribute('aria-expanded'),'false');
   const collapsedHeight=(await failed.boundingBox()).height;assert.ok(collapsedHeight<65,'MCP summary must fit one row');
   assert.match(await summary.innerText(),/fixture-docs.*lookup/);assert.match(await summary.innerText(),en?/Tool error/:/工具错误/);
   await summary.focus();await page.keyboard.press('Enter');await failed.locator('.tool-content').waitFor();await failed.locator('img').scrollIntoViewIfNeeded();await failed.locator('img').evaluate(img=>img.decode());
   assert.equal(await summary.getAttribute('aria-expanded'),'true');assert.equal(await other.getAttribute('aria-expanded'),'false');assert.equal(await okay.locator('.tool-content').count(),0);
   assert.ok(await failed.locator('.tool-content').innerText().then(text=>text.includes('Long output 35')&&text.includes('Embedded resource')));
   await summary.scrollIntoViewIfNeeded();await summary.focus();assert.equal(await summary.evaluate(node=>node.matches(':focus-visible')&&parseFloat(getComputedStyle(node).outlineWidth)>0),true);
   await page.screenshot({path:`${evidence}/tools-expanded-${locale}-${width}.png`});
   await page.evaluate(()=>testState.snapshot.thread.turns[0].items[1].result.content[0].text+='\nStreamed update');await refresh();
   assert.equal(await summary.getAttribute('aria-expanded'),'true','Same-item sync must preserve expansion');
   await summary.focus();await page.keyboard.press('Space');assert.equal(await summary.getAttribute('aria-expanded'),'false');assert.equal(await failed.locator('.tool-content,.native-images,pre').count(),0);
   await page.evaluate(()=>{testState.snapshot.thread.turns[0].items[1].result.content[0].text+='\nMore output'.repeat(100);testState.snapshot.thread.turns[0].items[1].status='failed';});await refresh();
   assert.equal(await summary.getAttribute('aria-expanded'),'false');assert.ok(Math.abs((await failed.boundingBox()).height-collapsedHeight)<2,'Collapsed updates must not increase height');
   // Completion moves a successful item out of its old record group; its manual choice belongs to the item.
   await other.click();await page.evaluate(()=>{testState.snapshot.thread.turns[0].items[2].status='failed';});await refresh();assert.equal(await other.getAttribute('aria-expanded'),'true');
   await page.evaluate(()=>{testState.snapshot.thread.turns[0].status='completed';testState.snapshot.phase='IDLE';testState.snapshot.activeTurnId=null;});await refresh();
   await page.locator('.execution-process > summary').click();assert.equal(await summary.getAttribute('aria-expanded'),'false');assert.equal(await other.getAttribute('aria-expanded'),'true');
   await summary.scrollIntoViewIfNeeded();await page.screenshot({path:`${evidence}/tools-collapsed-${locale}-${width}.png`});
   const bounds=await summary.evaluate(node=>({height:node.getBoundingClientRect().height,width:node.getBoundingClientRect().width,status:node.querySelector('.step-status').getBoundingClientRect().toJSON(),name:node.querySelector('code').getBoundingClientRect().toJSON()}));assert.ok(bounds.name.right<=bounds.status.left&&bounds.status.width>0,'Name and status must stay separate');
   await page.evaluate(()=>{testState.snapshot.phase='WAITING_INPUT';testState.snapshot.pending=[{requestId:'tool-input',method:'mcp/elicitation',params:{serverName:'fixture-docs',message:'Confirm tool input',requestedSchema:{type:'object',properties:{name:{type:'string',title:'Name'}},required:['name']}}}];});await refresh();
   await page.locator('.approval input').fill('Approved');await page.locator('.approval .primary').click();await page.waitForFunction(()=>testState.calls.some(path=>path.endsWith('/requests/tool-input/respond')));await refresh();assert.equal(await page.locator('.approval').count(),0,'Pending MCP input must remain independently usable');assert.equal(await summary.getAttribute('aria-expanded'),'false');
   results.push({locale,width,mode,collapsedHeight,imageReads,bounds});
  }else{
   const send=async text=>{await page.locator('#message').fill(text);await page.locator('.composer-actions .primary').click();};
   if(mode==='normal'){await page.locator('.attachments input[type=file]').setInputFiles({name:'original.txt',mimeType:'text/plain',buffer:Buffer.from('fixture')});await page.waitForFunction(()=>testState.upload);await page.evaluate(()=>testState.upload.finish());await page.waitForFunction(()=>document.querySelector('.attachments li')?.textContent.match(/就绪|Ready/));}
   await send('same text');await page.locator('.outgoing-status button').first().waitFor();
   if(mode==='normal'){await send('same text');await page.waitForFunction(()=>document.querySelectorAll('.outgoing-status button').length===2);}
   if(mode==='paged'){await page.evaluate(()=>{testState.snapshot.thread.turns=[];});await refresh();}
   await page.evaluate(()=>testState.acceptSend=true);await send('same text');await page.waitForFunction(()=>testState.messages.length>1&&testState.snapshot.phase==='IDLE');await refresh();
   const sent=await page.evaluate(()=>testState.messages.map(message=>message.clientRequestId));assert.equal(new Set(sent).size,sent.length,'Every explicit send needs its own identity');
   const beforeB=await page.locator('[data-item-id="sent-b"]').evaluate(node=>[...document.querySelectorAll('.outgoing-message')].every(failed=>!!(failed.compareDocumentPosition(node)&Node.DOCUMENT_POSITION_FOLLOWING)));assert.equal(beforeB,true,'Every failure must precede the later confirmed native message');
   assert.equal(await page.locator('.outgoing-message').count(),mode==='normal'?2:1);assert.equal(await page.locator('[data-item-id="sent-b"]').count(),1);
   if(mode==='steer')assert.equal(await page.evaluate(()=>testState.messages.every(message=>message.expectedTurnId==='before')),true,'Steering must stay attached to the original turn');
   if(mode==='paged'){await page.evaluate(old=>{testState.historyPage={turns:[old],nextCursor:null};testState.snapshot.history={nextCursor:'older'};},old);await refresh();await page.locator('.history-loader button').click();await page.locator('[data-item-id="old-reply"]').waitFor();}
   if(mode!=='first')assert.equal(await page.locator('[data-item-id="old-reply"]').evaluate(node=>[...document.querySelectorAll('.outgoing-message')].every(failed=>!!(node.compareDocumentPosition(failed)&Node.DOCUMENT_POSITION_FOLLOWING))),true,'Failures must follow earlier loaded history');
   await page.locator('#message').fill('Keep this draft');await refresh();assert.equal(await page.locator('#message').inputValue(),'Keep this draft');assert.equal(await page.locator('.outgoing-status button').first().isDisabled(),true);
   await page.locator('.outgoing-message').first().scrollIntoViewIfNeeded();await page.screenshot({path:`${evidence}/order-${mode}-${locale}-${width}.png`});
   if(mode==='normal'){await page.locator('#message').fill('');await page.locator('.outgoing-status button').first().click();assert.equal(await page.locator('#message').inputValue(),'same text');assert.equal(await page.locator('.attachments li').innerText().then(text=>text.includes('original.txt')),true);assert.equal(await page.evaluate(()=>testState.messages.length),3,'Edit must not submit the failure again');}
   results.push({locale,width,mode,requestIds:sent,failures:mode==='normal'?2:1});
  }
  assert.equal(await page.locator('vite-error-overlay').count(),0);assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);assert.deepEqual(errors,[]);assert.deepEqual(external,[]);await page.close();
 }
 await writeFile(evidence+'/result.json',JSON.stringify({status:'PASS',results},null,2));console.log('PASS conversation recovery: '+results.length+' cases; '+evidence);
}catch(error){await currentPage?.screenshot({path:evidence+'/failure.png'});await writeFile(evidence+'/failure.json',JSON.stringify({message:error.message,stack:error.stack,body:await currentPage?.locator('body').innerText()},null,2));throw error;}finally{await browser.close();}
