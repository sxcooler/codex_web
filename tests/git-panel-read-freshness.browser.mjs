// Real GitPanel; HTTP fixtures keep failures and cancelled reads independent of Git/filesystem state.
import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {createServer} from 'vite';
import {chromium} from 'playwright';

const evidence='.local/git-panel-read-freshness-20261118';
await mkdir(evidence,{recursive:true});
const server=await createServer({cacheDir:evidence+'/vite',server:{host:'127.0.0.1',port:0,strictPort:true}});await server.listen();
const origin='http://127.0.0.1:'+server.httpServer.address().port;
let browser;
try{
 browser=await chromium.launch({channel:'chrome',headless:true});
 for(const locale of ['zh-CN','en'])for(const width of [1280,390]){
  const page=await browser.newPage({locale,viewport:{width,height:900}}),errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  page.on('console',message=>{if(['error','warning'].includes(message.type())&&!/Failed to load resource: the server responded with a status of 503/.test(message.text()))errors.push(message.text());});
  page.setDefaultTimeout(8000);
  let failList=false,failContent=false,holdList=false,heldList,holdDirectory,holdContent=false,heldContent,folderFile='c.txt';
  const waitHeld=async kind=>{for(let i=0;i<100&&!(kind==='list'?heldList:heldContent);i++)await new Promise(resolve=>setTimeout(resolve,20));assert.ok(kind==='list'?heldList:heldContent,'expected held '+kind+' request');};
  await page.route('**/api/**',async route=>{
   const url=new URL(route.request().url()),path=url.pathname;
   if(path.endsWith('/git/repositories'))return route.fulfill({json:{repositories:[{path:'',name:'Main',kind:'main',available:true}],complete:true}});
   if(path.endsWith('/git/log'))return route.fulfill({json:{repository:true,commits:[],branches:[],nextCursor:null}});
   if(path.endsWith('/content')||path.endsWith('/git/diff')){
    if(holdContent){heldContent=route;return;}
    const file=url.searchParams.get('path');
    return route.fulfill(failContent?{status:503,json:{error:'PREVIEW_READ_FAILED'}}:{json:{path:file,text:'Preview '+file,hunks:[{oldStart:1,oldLines:1,newStart:1,newLines:1,lines:[{kind:'context',oldLine:1,newLine:1,text:'Preview '+file}]}]}});
   }
   if(path.endsWith('/files')){
    const directory=url.searchParams.get('directory')??'';
    if(holdList&&(holdDirectory===undefined||directory===holdDirectory)){heldList=route;return;}
    const files=path.endsWith('/git/files')?(url.searchParams.get('staged')==='true'?[]:[{path:'a.txt',status:'M'},{path:'b.txt',status:'M'}]):directory?[{path:directory+'/'+folderFile,type:'file'}]:[{path:'folder',type:'directory'},{path:'a.txt',type:'file'},{path:'b.txt',type:'file'}];
    return route.fulfill(failList?{status:503,json:{error:'LIST_REFRESH_FAILED'}}:{json:{files}});
   }
   throw Error('Unexpected fixture request '+path);
  });
  await page.goto(`${origin}/tests/files-panel-scope.html?locale=${locale}`);
  const render=options=>page.evaluate(options=>window.renderPanel(options),{locale,...options});
  const list=page.locator('.panel-list-body:visible'),preview=page.locator('.preview-content:visible'),refresh=page.locator('.panel-refresh');
  const ready=()=>page.waitForFunction(()=>document.querySelector('.panel-refresh')?.disabled===false);
  const error=()=>list.getByRole('alert');
  const filesTab=page.getByRole('button',{name:locale==='en'?'Files':'文件',exact:true}),historyTab=page.getByRole('button',{name:locale==='en'?'Git history':'Git 日志',exact:true});
  await filesTab.click();await list.getByRole('treeitem',{name:'a.txt',exact:true}).waitFor();
  await list.getByRole('treeitem',{name:'a.txt',exact:true}).click();await preview.getByText('Preview a.txt',{exact:true}).waitFor();
  failList=true;await ready();await refresh.click();await error().waitFor();
  await list.getByRole('treeitem',{name:'b.txt',exact:true}).click();await preview.getByText('Preview b.txt',{exact:true}).waitFor();
  assert.equal(await error().count(),1,'F-01: successful preview must preserve directory refresh failure');
  assert.equal(await error().textContent(),'LIST_REFRESH_FAILED');
  holdList=true;await refresh.focus();await page.keyboard.press('Enter');
  await page.waitForFunction(()=>document.querySelector('.panel-refresh')?.disabled===true);
  assert.equal(await error().textContent(),'LIST_REFRESH_FAILED','retry must retain failure until directory success');
  await waitHeld('list');
  holdList=false;failList=false;await heldList.fulfill({json:{files:[{path:'folder',type:'directory'},{path:'a.txt',type:'file'},{path:'b.txt',type:'file'}]}});heldList=undefined;
  await ready();await error().waitFor({state:'detached'});
  assert.equal(await refresh.evaluate(button=>button===document.activeElement),true,'keyboard refresh preserves focus after completion');
  await page.screenshot({path:`${evidence}/${locale}-${width}-recovered.png`,fullPage:true});

  // F-02: the Git list has the same independent failure ownership.
  await historyTab.click();await page.locator('.git-uncommitted').click();failList=true;await refresh.click();const statusError=page.locator('.git-status-error');await statusError.waitFor();
  await page.locator('.git-change-group .git-file-diff').filter({hasText:'b.txt'}).click();await preview.locator('.diff-view').waitFor();
  assert.match(await statusError.textContent(),/LIST_REFRESH_FAILED/,'F-02: Git diff must preserve change-list failure');
  await page.screenshot({path:`${evidence}/${locale}-${width}-git.png`,fullPage:true});
  failList=false;await statusError.getByRole('button').click();await statusError.waitFor({state:'detached'});

  await filesTab.click();await ready();failList=true;await refresh.click();await error().waitFor();
  failList=false;await list.getByRole('treeitem',{name:'folder',exact:true}).click();
  await list.getByRole('treeitem',{name:'c.txt',exact:true}).waitFor();assert.equal(await error().textContent(),'LIST_REFRESH_FAILED','opening a folder must not clear the root error');
  await ready();await refresh.click();await error().waitFor({state:'detached'});
  // A cancelled read must not overwrite the contents of a reopened branch.
  holdList=true;holdDirectory='folder';await refresh.click();await waitHeld('list');
  holdList=false;holdDirectory=undefined;await list.getByRole('treeitem',{name:'folder',exact:true}).click();await ready();
  folderFile='fresh.txt';await list.getByRole('treeitem',{name:'folder',exact:true}).click();
  await list.getByRole('treeitem',{name:'fresh.txt',exact:true}).waitFor();
  await heldList.fulfill({status:503,json:{error:'OLD_DIRECTORY_FAILURE'}}).catch(()=>{});heldList=undefined;
  assert.equal(await list.getByRole('treeitem',{name:'fresh.txt',exact:true}).count(),1);assert.equal(await error().count(),0);
  await list.getByRole('treeitem',{name:'folder',exact:true}).click();
  // Session changes preserve neither old list errors nor late old preview failures.
  failList=true;await refresh.click();await error().waitFor();failList=false;
  holdList=true;await render({id:'next-session'});await waitHeld('list');
  assert.equal(await error().count(),0,'old-session list failure must not appear while the new-session list is pending');
  holdList=false;await heldList.fulfill({json:{files:[{path:'a.txt',type:'file'},{path:'b.txt',type:'file'}]}});heldList=undefined;await ready();
  failContent=true;await list.getByRole('treeitem',{name:'a.txt',exact:true}).click();await preview.getByRole('alert').waitFor();
  holdContent=true;await list.getByRole('treeitem',{name:'b.txt',exact:true}).click();await waitHeld('content');
  holdContent=false;failContent=false;await render({id:'third-session'});await ready();
  await heldContent.fulfill({status:503,json:{error:'OLD_PREVIEW_FAILURE'}});heldContent=undefined;
  await preview.getByText('Preview b.txt',{exact:true}).waitFor();assert.equal(await preview.getByRole('alert').count(),0);
  holdContent=true;await list.getByRole('treeitem',{name:'a.txt',exact:true}).click();await waitHeld('content');
  assert.equal(await preview.getByRole('alert').count(),0,'old-session preview failure must not appear while the current-session read is pending');
  holdContent=false;await heldContent.fulfill({json:{path:'a.txt',text:'Preview a.txt'}});heldContent=undefined;await preview.getByText('Preview a.txt',{exact:true}).waitFor();

  failList=true;await refresh.click();await error().waitFor();
  await list.getByRole('treeitem',{name:'b.txt',exact:true}).focus();await page.keyboard.press('Enter');
  await preview.getByText('Preview b.txt',{exact:true}).waitFor();assert.equal(await error().textContent(),'LIST_REFRESH_FAILED');
  await refresh.focus();
  assert.equal(await page.evaluate(()=>!!document.querySelector('vite-error-overlay')),false);
  assert.equal(await page.title(),'File panel scope QA');assert.deepEqual(errors,[]);
  await page.screenshot({path:`${evidence}/${locale}-${width}.png`,fullPage:true});
  console.log(JSON.stringify({locale,width,result:'PASS',F01:true,F02:true,retryRetainsError:true,directoryAndSessionIsolation:true,cancelledReadIgnored:true,keyboardFocus:true,errors}));
  await page.close();
 }
}finally{await browser?.close();await server.close();}
