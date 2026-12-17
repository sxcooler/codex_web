import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {chromium} from 'playwright';
import {openSessionSearch,searchButton,withSessionFilters} from './fixtures/sidebar-controls.mjs';
import {createServer} from 'vite';
import viteConfig from '../vite.config.ts';

const output='.local/qa-temp/conversation-management';
await mkdir(output,{recursive:true});
const project={id:'workspace',name:'Fixture workspace',path:'C:/fake/workspace'};
const row=(source,name,number)=>({
  id:number<=2?'shared-source-id':'row-'+number,source,name,workspaceId:project.id,cwd:project.path,
  agentLabel:source==='native'?'Codex':'Fixture Editor',agentId:source==='native'?'existing':'fixture',
  conversationId:'00000000-0000-4000-8000-00000000000'+number,
  createdAt:10-number,recencyAt:10-number,management:{favorite:false,hidden:false,archived:false,version:0},
});
const native=row('native','Shared Codex',1),editor=row('editor','Shared Editor',2);
const rows=[native,editor,row('editor','Lower Page',3),row('editor','Last Page Row',4)];
const requests=[],reads=[],streams=new Set(),editorStreams=new Set();
const receipts=new Map();
let archiveMode='refuse',generation=0,pendingNative=false;
const publish=()=>{generation++;for(const response of streams)response.write('event: sessions\ndata: '+JSON.stringify({generation,revision:generation})+'\n\n');};
const json=(response,value,status=200)=>{
  response.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});
  response.end(JSON.stringify(value));
};
const server=await createServer({...viteConfig,configFile:false,cacheDir:output+'/vite',server:{...viteConfig.server,host:'127.0.0.1',port:0},plugins:[...viteConfig.plugins,{
  name:'conversation-management-fixture',
  configureServer(vite){vite.middlewares.use(async(request,response,next)=>{
    const {pathname,searchParams}=new URL(request.url,'http://fixture');
    if(!pathname.startsWith('/api/'))return next();
    if(pathname==='/api/auth/session')return json(response,{authenticated:true,csrfToken:'fixture',conversationIdentity:true});
    if(pathname==='/api/agents')return json(response,{agents:[{id:'fixture',label:'Fixture Editor',available:true,view:'standard'}]});
    if(pathname==='/api/agents/fixture/models')return json(response,{models:[]});
    if(pathname==='/api/projects')return json(response,{projects:[project],workRoot:'C:/fake'});
    if(pathname==='/api/project-catalog')return json(response,{state:'ready',projects:[],workspaces:[]});
    if(pathname==='/api/models')return json(response,{data:[]});
    if(pathname==='/api/conversations/'+editor.conversationId||pathname==='/api/conversation-aliases/editor/'+editor.id){
      return json(response,{source:'editor',sourceId:editor.id,agentId:editor.agentId,conversationId:editor.conversationId,conversationUrl:'/conversations/'+editor.conversationId,legacyUrl:'/agent-conversations/'+editor.id});
    }
    if(pathname==='/api/agent-conversations/'+editor.id){
      return json(response,{id:editor.id,agentId:editor.agentId,title:editor.name,projectId:project.id,version:1,archived:editor.management.archived,
        turns:[{id:'turn-1',text:'Archived history stays readable',reply:'Fixture reply',status:'completed'}]});
    }
    if(pathname==='/api/agent-conversations/'+editor.id+'/events'){
      response.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-store'});
      response.write(': connected\n\n');editorStreams.add(response);response.on('close',()=>editorStreams.delete(response));return;
    }
    if(pathname==='/api/state/events'){
      response.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-store'});
      response.write('event: ready\ndata: '+JSON.stringify({instance:'fixture',projectCatalog:0,usage:0,sessions:generation})+'\n\n');
      streams.add(response);response.on('close',()=>streams.delete(response));return;
    }
    if(pathname==='/api/sessions'){
      const archive=searchParams.get('archived')==='true',includeHidden=searchParams.get('includeHidden')==='true';
      const term=searchParams.get('searchTerm')?.toLowerCase()??'';
      const cursor=searchParams.get('cursor');
      reads.push({archive,term,cursor});
      const nextCursor='page-two:'+generation;
      if(cursor&&cursor!==nextCursor)return json(response,{code:'SESSION_CURSOR_INVALID',error:'Cursor is stale'},400);
      const data=rows.filter(({name,management})=>management.archived===archive&&(archive||includeHidden||!management.hidden)&&name.toLowerCase().includes(term))
        .sort((a,b)=>Number(b.management.favorite)-Number(a.management.favorite)||b.recencyAt-a.recencyAt);
      const offset=cursor?2:0;
      return json(response,{data:data.slice(offset,offset+2).map(item=>({...item,canonicalUrl:'/conversations/'+item.conversationId})),nextCursor:data.length>offset+2?nextCursor:null,sources:{native:'ready',editor:'ready'}});
    }
    const id=/^\/api\/conversations\/([^/]+)\/management$/.exec(pathname)?.[1];
    const item=rows.find(row=>row.conversationId===id);
    if(!item)return json(response,{});
    if(request.method==='GET'){
      requests.push({id,method:'GET'});
      if(pendingNative&&item===native){
        item.management={favorite:false,hidden:false,archived:true,version:1};
        pendingNative=false;publish();
      }
      return json(response,{management:item.management});
    }
    let text='';for await(const chunk of request)text+=chunk;
    const body=JSON.parse(text);
    requests.push({id,method:'POST',body});
    assert.match(body.clientRequestId,/^[a-zA-Z0-9_-]{8,128}$/);
    const receipt=receipts.get(body.clientRequestId);
    if(receipt){
      assert.deepEqual(receipt.body,body);
      return json(response,receipt.result);
    }
    if(body.expectedVersion!==item.management.version)return json(response,{code:'CONVERSATION_VERSION_CONFLICT',error:'The conversation changed. Refresh its current state.',management:item.management},409);
    if(item===native&&body.field==='archived'){
      if(archiveMode==='refuse')return json(response,{code:'RUNTIME_ARCHIVE_REFUSED',error:'Native archive was rejected.',management:item.management},409);
      item.management={...item.management,pending:{clientRequestId:body.clientRequestId,field:body.field,value:body.value}};
      pendingNative=true;
      return json(response,{status:'pending',management:item.management},202);
    }
    item.management={...item.management,[body.field]:body.value,version:item.management.version+1};
    const result={status:'applied',management:item.management};
    receipts.set(body.clientRequestId,{body,result});
    publish();
    if(item===editor&&body.field==='archived')for(const stream of editorStreams)stream.write('event: change\ndata: {}\n\n');
    if(archiveMode==='drop-editor'&&item===editor&&body.field==='archived'){
      archiveMode='normal';
      response.writeHead(200,{'content-type':'application/json','content-length':'500'});
      response.write('{');
      setTimeout(()=>response.destroy(),20);return;
    }
    return json(response,result);
  });},
}]});
await server.listen();
const origin='http://127.0.0.1:'+server.httpServer.address().port;
let browser;
try{
  browser=await chromium.launch({channel:'chrome',headless:true});
  const context=await browser.newContext({locale:'en-US',viewport:{width:1440,height:980}});
  const [page,other]=await Promise.all([context.newPage(),context.newPage()]);
  page.setDefaultTimeout(8000);
  other.setDefaultTimeout(8000);
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  const recent=page.getByRole('navigation',{name:'Recent conversations',exact:true});
  const otherRecent=other.getByRole('navigation',{name:'Recent conversations',exact:true});
  const session=(where,title)=>where.locator('.session-link').filter({hasText:new RegExp('^'+title.replace('★ ','★\\s*'))});
  const menu=(where,title)=>where.getByRole('button',{name:'Conversation menu '+title,exact:true});
  const action=(where,label)=>where.getByRole('button',{name:label,exact:true});
  await page.goto(origin);await other.goto(origin);
  await session(recent,'Shared Editor').waitFor({timeout:5000});
  await session(otherRecent,'Shared Editor').waitFor({timeout:5000});
  const editorMenu=menu(page,'Shared Editor'),nativeMenu=menu(page,'Shared Codex');
  await editorMenu.waitFor({timeout:5000});
  await editorMenu.focus();await editorMenu.press('Enter');
  const favorite=action(page,'Favorite');
  await favorite.waitFor();
  assert.equal(await favorite.evaluate(element=>element===document.activeElement),true);
  await page.keyboard.press('Escape');
  assert.equal(await editorMenu.evaluate(element=>element===document.activeElement),true);
  await editorMenu.press('Enter');
  await favorite.waitFor();
  await page.screenshot({path:output+'/english-desktop-menu.png'});
  const grouping=page.getByRole('combobox',{name:'Conversation grouping',exact:true});
  await favorite.click();
  await session(recent,'★ Shared Editor').waitFor();
  await session(otherRecent,'★ Shared Editor').waitFor();
  await session(otherRecent,'★ Shared Editor').click();
  await other.getByText('Archived history stays readable',{exact:true}).waitFor();
  assert.equal(requests.at(-1).id,editor.conversationId);
  assert.equal(native.management.favorite,false);

  await withSessionFilters(page,()=>grouping.selectOption('flat'));
  await action(page,'Load more').click();
  await session(recent,'Last Page Row').waitFor();
  const beforeRefresh=reads.length;
  const afterHide=page.waitForResponse(response=>new URL(response.url()).searchParams.get('cursor')==='page-two:'+generation&&response.ok());
  await editorMenu.click();await action(page,'Hide from Web').click();
  await editorMenu.waitFor({state:'detached'});
  await afterHide;
  assert.equal(await searchButton(page).evaluate(element=>element===document.activeElement),true);
  await session(recent,'Shared Codex').waitFor();
  await session(recent,'Last Page Row').waitFor();
  assert.ok(reads.slice(beforeRefresh).some(read=>!read.cursor)&&reads.slice(beforeRefresh).some(read=>read.cursor==='page-two:'+generation));
  await withSessionFilters(page,filters=>filters.getByLabel('Show hidden conversations',{exact:true}).check());
  await recent.getByText(/Shared Editor.*\(hidden\)/).waitFor();
  const search=await openSessionSearch(page);
  await search.fill('Shared Editor');
  await session(recent,'Shared Codex').waitFor({state:'detached'});
  await editorMenu.click();await action(page,'Show again').click();
  await session(recent,'★ Shared Editor').waitFor();

  archiveMode='drop-editor';
  const beforeDrop=requests.length;
  await editorMenu.click();
  page.once('dialog',dialog=>dialog.accept());await action(page,'Archive conversation').click();
  await action(page,'Retry same request').waitFor();
  assert.equal(requests.length,beforeDrop+1);
  const submitted=requests.at(-1).body;
  assert.equal(submitted.field,'archived');
  const writes=requests.filter(request=>request.method==='POST').length;
  assert.equal(await action(page,'Archive conversation').count(),0);
  await action(page,'Retry same request').click();
  await editorMenu.waitFor({state:'detached'});
  assert.equal(requests.filter(request=>request.method==='POST').length,writes+1);
  assert.deepEqual(requests.filter(request=>request.method==='POST').at(-1).body,submitted);
  assert.equal(await search.evaluate(element=>element===document.activeElement),true);
  await other.getByRole('status').filter({hasText:'This conversation is archived. You can read its history.'}).waitFor();
  assert.equal(await other.locator('textarea').count(),0);
  await other.goto(origin+'/agent-conversations/'+editor.id);
  await other.getByText('Archived history stays readable',{exact:true}).waitFor();
  await other.getByRole('status').filter({hasText:'This conversation is archived. You can read its history.'}).waitFor();
  const scope=page.getByLabel('Conversation list scope');
  await scope.selectOption('archived');
  await editorMenu.click();
  page.once('dialog',dialog=>dialog.accept());await action(page,'Restore archive').click();
  await page.waitForFunction(()=>document.querySelector('.sidebar-scope select')?.value==='recent');
  await session(recent,'★ Shared Editor').waitFor();
  assert.equal(await scope.inputValue(),'recent');
  await other.locator('textarea').waitFor();
  await search.fill('');
  await nativeMenu.click();
  archiveMode='refuse';
  page.once('dialog',dialog=>dialog.accept());await action(page,'Archive conversation').click();
  await page.getByRole('alert').filter({hasText:'Native archive was rejected.'}).waitFor();
  assert.equal(native.management.archived,false);
  archiveMode='pending-native';
  page.once('dialog',dialog=>dialog.accept());await action(page,'Archive conversation').click();
  await action(page,'Check status').waitFor();
  await page.screenshot({path:output+'/english-desktop-pending.png'});
  const previousWrites=requests.filter(request=>request.method==='POST').length;
  await action(page,'Check status').click();
  await nativeMenu.waitFor({state:'detached'});
  assert.equal(requests.filter(request=>request.method==='POST').length,previousWrites);
  assert.equal(requests.at(-1).method,'GET');

  const mobile=await browser.newPage({locale:'zh-CN',viewport:{width:390,height:844},isMobile:true,hasTouch:true,deviceScaleFactor:1});
  mobile.setDefaultTimeout(8000);
  await mobile.goto(origin);
  await mobile.getByRole('button',{name:'展开左侧栏',exact:true}).tap();
  const mobileMenu=mobile.getByRole('button',{name:'会话菜单 Shared Editor',exact:true});
  await mobileMenu.tap();
  const unfavorite=action(mobile,'取消收藏');
  await unfavorite.waitFor();
  assert.equal(await unfavorite.evaluate(element=>{
    const menu=element.parentElement.getBoundingClientRect();
    return menu.left>=0&&menu.right<=innerWidth&&menu.top>=0&&menu.bottom<=innerHeight&&element.offsetHeight>=44;
  }),true);
  assert.ok((await mobileMenu.boundingBox()).width>=44);
  await mobile.screenshot({path:output+'/chinese-mobile-menu.png'});
  await unfavorite.click();
  await session(mobile,'Shared Editor').waitFor();
  assert.deepEqual(errors,[]);
  console.log('Conversation management browser flows passed');
}finally{
  await browser?.close();
  for(const response of streams)response.end();
  for(const response of editorStreams)response.end();
  await server.close();
}
