import assert from 'node:assert/strict';
import {chooseWorkspaceModel,openWorkspaceModels,pickerDialog,pickerTrigger} from './fixtures/workspace-picker.mjs';
import {mkdir} from 'node:fs/promises';
import {chromium} from 'playwright';
import {openSessionSearch,withSessionFilters} from './fixtures/sidebar-controls.mjs';
import {createServer} from 'vite';
import viteConfig from '../vite.config.ts';

const output='.local/qa-temp/agent-conversation';
await mkdir(output,{recursive:true});
const project={id:'workspace',name:'Fixture workspace',path:'C:/fake/workspace'};
const agents=[{id:'existing',label:'Existing native',available:true,view:'native'},{id:'fixture',label:'Fixture Agent',available:true,view:'standard'},{id:'offline',label:'Offline Agent',available:false,view:'standard',reason:'Login is required'}];
const requests=[];
const streams=new Set(),unavailableCatalogs=new Set();
const conversations=new Map();
const editorConversationId='00000000-0000-4000-8000-000000000001';
const nativeConversationId='00000000-0000-4000-8000-000000000002';
const editorPath='/conversations/'+editorConversationId,nativePath='/conversations/'+nativeConversationId;
const invalidId='00000000-0000-4000-8000-000000000003',invalidPath='/conversations/'+invalidId;
const nativeRows=[
  {id:'conversation-1',name:'Shared native thread',workspaceId:project.id,cwd:project.path,createdAt:1,recencyAt:2,release:{requested:true},conversationId:nativeConversationId,canonicalUrl:nativePath},
  {id:'old-native',name:'Buried native title',workspaceId:project.id,cwd:project.path,createdAt:1,recencyAt:1},
];
let editorDirectoryAvailable=true,nativeDirectoryPending=false;
const editorRows=()=>[
  ...[...conversations.values()].map(row=>({id:row.id,name:row.title,agentId:row.agentId,agentLabel:'Fixture Agent',workspaceId:row.projectId??null,createdAt:3,recencyAt:3,...(row.id==='conversation-1'?{conversationId:editorConversationId,canonicalUrl:editorPath}:{})})),
  {id:'unassigned',name:'Independent editor thread',agentId:'fixture',agentLabel:'Fixture Agent',workspaceId:null,createdAt:2,recencyAt:2},
];
let nativeCatalogUnavailable=false,knownModelAvailable=true,emptyModelCatalog=false,nextTurnResponse='normal';
let onHeldTurn,heldResponse;
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64');
const create=(body,projectId)=>{
  const id='conversation-'+(conversations.size+1);
  const catalog={models:[{id:'model-one',label:'Model one'},{id:'model-two',label:'Model two',efforts:['low','high','very-high']}],defaultModel:'model-two',defaultEffort:'high'};
  conversations.set(id,{id,agentId:body.agentId,model:body.model,effort:body.effort,catalog,title:body.prompt??body.initialPrompt,projectId,version:1,updatedAt:new Date().toISOString(),turns:[{id:'first',text:body.prompt??body.initialPrompt,reply:'First reply',status:'completed'}]});
  return {threadId:id,conversationUrl:'/agent-conversations/'+id,...(id==='conversation-1'?{conversationId:editorConversationId,canonicalUrl:editorPath}:{})};
};
const json=(res,value,status=200)=>{
  res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});
  res.end(JSON.stringify(value));
};
const server=await createServer({...viteConfig,configFile:false,cacheDir:output+'/vite',server:{...viteConfig.server,host:'127.0.0.1',port:0},plugins:[...viteConfig.plugins,{name:'agent-conversation-fixture',configureServer(vite){vite.middlewares.use(async(req,res,next)=>{
  const {pathname:path,search}=new URL(req.url,'http://fixture');
  if(!path.startsWith('/api/'))return next();
  let body;
  if(req.method==='POST'){let text='';for await(const chunk of req)text+=chunk;body=JSON.parse(text||'{}');}
  requests.push({path,search,body,method:req.method,identity:req.headers['x-web-conversation'],readMode:req.headers['x-codex-read-mode']});
  if(path==='/api/auth/session')return json(res,{authenticated:true,csrfToken:'fixture'});
  if(path==='/api'+editorPath||path==='/api/conversation-aliases/editor/conversation-1')return json(res,{conversationId:editorConversationId,source:'editor',sourceId:'conversation-1',agentId:'fixture',conversationUrl:editorPath,legacyUrl:'/agent-conversations/conversation-1'});
  if(path==='/api'+nativePath)return json(res,{conversationId:nativeConversationId,source:'native',sourceId:'conversation-1',agentId:'existing',conversationUrl:nativePath,legacyUrl:'/sessions/conversation-1'});
  if(path==='/api'+invalidPath)return json(res,{conversationId:invalidId,source:'editor',sourceId:'conversation-1',agentId:'fixture',conversationUrl:invalidPath,legacyUrl:'/sessions/conversation-1'});
  if(path==='/api/agents')return json(res,{agents});
  if(path==='/api/agents/fixture/models')return json(res,emptyModelCatalog?{models:[]}:{models:[{id:'model-one',label:'Model one'},...(knownModelAvailable?[{id:'model-two',label:'Model two',efforts:['low','high']}]:[])],defaultModel:'model-one'});
  if(path==='/api/projects'&&body)return json(res,{project,session:create(body,project.id)});
  if(path==='/api/projects')return json(res,{projects:[project],workRoot:'C:/fake'});
  if(path==='/api/project-catalog'){
    if(nativeCatalogUnavailable){unavailableCatalogs.add(res);res.on('close',()=>unavailableCatalogs.delete(res));return;}
    return json(res,{state:'ready',projects:[{id:'native-project',name:'Fixture workspace',roots:[{path:project.path,workspaceId:project.id,available:true}]}],workspaces:[{workspaceId:project.id,nativeProjectId:'native-project',status:'synced'}]});
  }
  if(path==='/api/sessions'&&body)return json(res,create(body,body.projectId));
  if(path==='/api/sessions'){
    const query=new URLSearchParams(search);
    if(query.get('directory')!=='true')return json(res,{data:nativeRows.slice(0,1)});
    const term=query.get('searchTerm')?.toLowerCase()??'',archived=query.get('archived')==='true';
    const data=[
      ...(!nativeDirectoryPending?nativeRows.filter(row=>!!row.archived===archived&&(query.get('includeHidden')==='true'||!row.metadata?.hidden)).map(row=>({...row,source:'native',agentId:'existing',agentLabel:'Existing native',conversationUrl:'/sessions/'+row.id})):[]),
      ...(editorDirectoryAvailable&&!archived?editorRows().map(row=>({...row,source:'editor',conversationUrl:'/agent-conversations/'+row.id})):[]),
    ].filter(row=>row.name.toLowerCase().includes(term)).sort((a,b)=>b.recencyAt-a.recencyAt||a.id.localeCompare(b.id));
    const offset=query.get('cursor')==='second'?3:0;
    return json(res,{data:data.slice(offset,offset+3),nextCursor:data.length>offset+3?'second':null,...(nativeDirectoryPending?{pending:true}:{}),sources:{native:nativeDirectoryPending?'pending':'ready',editor:editorDirectoryAvailable?'ready':'unavailable'}});
  }
  if(path==='/api/sessions/conversation-1/metadata'&&body){
    nativeRows[0].metadata={...nativeRows[0].metadata,...body};
    return json(res,{});
  }
  if(path==='/api/sessions/conversation-1/archive'&&body){
    nativeRows[0].archived=true;
    return json(res,{});
  }
  if(path==='/api/sessions/conversation-1')return json(res,{thread:{id:'conversation-1',name:'Shared native thread',cwd:project.path,turns:[]},project,phase:'RELEASED',pending:[],epoch:'native',revision:0,syncCursor:'native:0'});
  if(path==='/api/sessions/conversation-1/files')return json(res,{files:[{type:'file',path:'native.md'}]});
  if(path==='/api/sessions/conversation-1/git/repositories')return json(res,{repositories:[],complete:true});
  if(path==='/api/sessions/conversation-1/git/log')return json(res,{commits:[],branches:[],nextCursor:null});
  if(path==='/api/sessions/conversation-1/git/files')return json(res,{worktree:[{path:'native.md',status:'M'}],staged:[],count:1,revision:null});
  if(path==='/api/sessions/conversation-1/git/diff')return json(res,{hunks:[{oldStart:1,oldLines:1,newStart:1,newLines:1,lines:[{kind:'add',text:'Native patch'}]}]});
  if(path==='/api/agent-conversations')return json(res,{conversations:[...conversations.values()]});
  const [,id,action]=/^\/api\/agent-conversations\/([^/]+)(?:\/([^/]+))?$/.exec(path)??[];
  const conversation=conversations.get(id);
  if(conversation){
    if(!action)return json(res,conversation);
    if(action==='models')return json(res,conversation.catalog);
    if(action==='events'){
      res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache'});
      res.write(': connected\n\n');streams.add(res);res.on('close',()=>streams.delete(res));return;
    }
    assert.ok(body.clientRequestId);
    if(action==='messages'){
      if(body.expectedVersion!==conversation.version)return json(res,{error:'Conversation changed'},409);
      const dropped=nextTurnResponse;
      nextTurnResponse='normal';
      if(dropped==='reject'){conversation.version++;return json(res,{error:'Receipt temporarily unavailable'},503);}
      conversation.turns.push({id:'follow-'+conversation.turns.length,clientRequestId:body.clientRequestId,text:body.text,reply:'',status:'running'});
      if(dropped==='accept'){conversation.version++;return json(res,{error:'Receipt temporarily unavailable'},503);}
      if(dropped==='hold'){
        conversation.turns.at(-1).status='completed';conversation.version++;
        heldResponse=res;
        onHeldTurn(()=>{heldResponse=undefined;json(res,conversation);});
        return;
      }
    }else assert.equal(body.expectedVersion,undefined,'active turn/action identity survives unrelated streaming versions');
    if(action==='permissions')delete conversation.turns.at(-1).permission;
    if(action==='cancel')conversation.turns.at(-1).status='cancelled';
    conversation.version++;
    return json(res,conversation);
  }
  if(path==='/api/models')return json(res,{data:[]});
  if(path==='/api/permission-modes')return json(res,{modes:[]});
  if(path==='/api/projects/workspace/git/log')return json(res,{commits:[],branches:[],nextCursor:null});
  if(path==='/api/projects/workspace/git/repositories')return json(res,{repositories:[],complete:true});
  if(path==='/api/projects/workspace/git/files'){
    assert.equal(new URLSearchParams(search).get('staged'),'both');
    return json(res,{worktree:[{path:'photo.png',status:'M',binary:true}],staged:[],count:1,revision:null});
  }
  if(path==='/api/projects/workspace/git/diff')return json(res,{images:{before:{path:'photo.png',revision:'index'},after:{path:'photo.png'}}});
  if(path==='/api/projects/workspace/git/image'||path==='/api/projects/workspace/files/image'){
    res.writeHead(200,{'content-type':'image/png'});res.end(png);return;
  }
  if(path==='/api/projects/workspace/files')return json(res,{files:[{type:'file',path:'readme.md'},{type:'file',path:'photo.png'}]});
  if(path==='/api/projects/workspace/files/content')return json(res,{text:'Project documentation'});
  if(path.endsWith('/files'))return json(res,{files:[]});
  return json(res,{});
});}}]});
await server.listen();
const origin='http://127.0.0.1:'+server.httpServer.address().port;
let browser;
try {
  browser=await chromium.launch({channel:'chrome',headless:true});
  const page=await browser.newPage({locale:'en-US',viewport:{width:1440,height:980}});
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.goto(origin);
  const settings=pickerTrigger(page,'model');
  const list=await openWorkspaceModels(page);
  await list.locator('[data-catalog="fixture"]').waitFor({timeout:8000});
  assert.equal(await list.locator('[data-catalog="offline"]').count(),0);
  await page.keyboard.press('Escape');
  await page.getByLabel('Project',{exact:true}).selectOption('native:native-project');
  await chooseWorkspaceModel(page,'fixture','model-two','high');
  await page.getByLabel('Task',{exact:true}).fill('First prompt');
  await settings.focus();await page.keyboard.press('Tab');
  const effort=pickerTrigger(page,'effort');
  assert.equal(await effort.evaluate(element=>document.activeElement===element),true);
  await page.keyboard.press('Tab');
  const permissionTrigger=pickerTrigger(page,'permission');
  assert.equal(await permissionTrigger.evaluate(element=>document.activeElement===element),true);
  assert.equal(await permissionTrigger.evaluate(element=>getComputedStyle(element).outlineWidth),'2px');
  assert.equal(await page.locator('.creation-fields').evaluate(fields=>{
    const button=fields.querySelector('button.primary'),options=fields.querySelector('.home-turn-options');
    return Math.round(button.getBoundingClientRect().top-options.getBoundingClientRect().bottom);
  }),22);
  await page.screenshot({path:output+'/english-desktop-new-task.png'});
  await page.getByRole('button',{name:/Start task/}).click();
  await page.waitForURL('**'+editorPath,{timeout:4000});
  await page.getByText('First reply',{exact:true}).waitFor();
  const roles=await page.locator('.agent-turn').first().evaluate(turn=>{
    const prompt=turn.querySelector('.message.user .prose');
    const reply=turn.querySelector('.message:not(.user) .prose');
    return prompt&&reply&&{prompt:prompt.getBoundingClientRect().left,reply:reply.getBoundingClientRect().left};
  });
  assert.ok(roles&&roles.prompt>roles.reply+80,JSON.stringify(roles));
  const recent=page.getByRole('navigation',{name:/^(Recent conversations|Archived)$/});
  const workspaceGroup=recent.locator('.project-session-group').filter({has:page.getByRole('heading',{name:'Fixture workspace',exact:true})});
  const editorThread=recent.getByRole('link',{name:/First prompt/});
  const nativeThread=recent.getByRole('link',{name:/Shared native thread/});
  await workspaceGroup.getByRole('link',{name:/First prompt/}).getByRole('img',{name:'Last agent used: Fixture Agent'}).waitFor({timeout:4000});
  await workspaceGroup.getByRole('link',{name:/Shared native thread/}).getByRole('img',{name:'Last agent used: Existing native'}).waitFor();
  await recent.locator('.project-session-group').filter({has:page.getByRole('heading',{name:'No project',exact:true})}).getByRole('link',{name:/Independent editor thread/}).waitFor();
  assert.equal(await editorThread.getAttribute('aria-current'),'page');
  assert.equal(await nativeThread.getAttribute('aria-current'),null);
  assert.equal(await nativeThread.getAttribute('href'),nativePath);
  assert.equal(await editorThread.getAttribute('href'),editorPath);
  assert.equal(await editorThread.locator('..').getByRole('button').count(),0);
  assert.equal(await editorThread.locator('..').getByText('Waiting to release after the task ends').count(),0);
  await workspaceGroup.getByText('Waiting to release after the task ends').waitFor();
  assert.equal(requests.filter(request=>request.path==='/api/agent-conversations'&&request.method==='GET').length,0);
  assert.ok(requests.some(request=>request.path==='/api/agent-conversations/conversation-1'&&request.identity===editorConversationId));
  assert.ok(requests.some(request=>request.path==='/api/agent-conversations/conversation-1/events'&&new URLSearchParams(request.search).get('webConversation')===editorConversationId));
  await nativeThread.click();
  await page.getByRole('heading',{name:'Shared native thread',exact:true}).waitFor();
  assert.equal(await nativeThread.getAttribute('aria-current'),'page');
  assert.equal(await editorThread.getAttribute('aria-current'),null);
  assert.ok(requests.some(request=>request.path==='/api/sessions/conversation-1'&&request.identity===nativeConversationId));
  await page.getByRole('button',{name:'Files',exact:true}).click();
  await page.getByRole('button',{name:'native.md',exact:true}).waitFor();
  assert.ok(requests.some(request=>request.path==='/api/sessions/conversation-1/files'&&request.identity===nativeConversationId));
  await page.getByRole('button',{name:'Git history',exact:true}).click();
  await page.getByRole('button',{name:/Uncommitted Changes/}).click();
  await page.locator('.git-file-diff[title="native.md"]').click();
  const patch=page.getByRole('link',{name:'Download patch',exact:true});
  await patch.waitFor();
  assert.equal(new URL(await patch.getAttribute('href'),origin).searchParams.get('webConversation'),nativeConversationId);
  await page.goBack();
  await page.getByText('First reply',{exact:true}).waitFor();
  await page.reload();
  await page.getByText('First reply',{exact:true}).waitFor();
  const bookmarked=await browser.newPage({locale:'en-US',viewport:{width:1440,height:980}});
  await bookmarked.goto(origin+invalidPath);
  await bookmarked.getByRole('alert').filter({hasText:'This conversation link could not be verified.'}).waitFor();
  assert.equal(await bookmarked.getByText('First reply',{exact:true}).count(),0);
  const canonicalReadStart=requests.length;
  await bookmarked.goto(origin+editorPath);
  await bookmarked.getByText('First reply',{exact:true}).waitFor();
  await bookmarked.getByRole('link',{name:/First prompt/}).waitFor();
  const canonicalReads=requests.slice(canonicalReadStart);
  assert.ok(canonicalReads.some(row=>row.path==='/api/sessions'&&row.search.includes('directory=true')&&row.readMode==='passive'));
  assert.ok(!canonicalReads.some(row=>row.path==='/api/project-catalog'));
  const staleId='00000000-0000-4000-8000-000000000004',stalePath='/conversations/'+staleId;
  let captureResolver;
  const heldResolution=new Promise(resolve=>{captureResolver=resolve;});
  await bookmarked.route('**/api'+stalePath,route=>{captureResolver(route);});
  const navigateInTab=path=>bookmarked.evaluate(async path=>(await import('/src/web/navigation.ts')).navigate(path),path);
  await navigateInTab(stalePath);
  await bookmarked.locator('.workspace').getByRole('status').filter({hasText:'Loading conversations…'}).waitFor();
  const resolverRequest=await heldResolution;
  assert.equal(await bookmarked.getByText('First reply',{exact:true}).isVisible(),false);
  await navigateInTab('/agent-conversations/conversation-1');
  await bookmarked.getByText('First reply',{exact:true}).waitFor();
  await resolverRequest.fulfill({json:{conversationId:staleId,source:'native',sourceId:'stale-route',agentId:'existing',conversationUrl:stalePath,legacyUrl:'/sessions/stale-route'}}).catch(()=>{});
  assert.equal(new URL(bookmarked.url()).pathname,'/agent-conversations/conversation-1');
  assert.equal(requests.filter(row=>row.path==='/api/sessions/stale-route').length,0);
  await bookmarked.close();
  const first=requests.find(request=>request.path==='/api/sessions'&&request.body)?.body;
  assert.deepEqual([first.agentId,first.model,first.effort,first.projectId],['fixture','model-two','high','workspace']);
  assert.ok(requests.some(request=>request.path.endsWith('/fixture/models')&&request.search==='?projectId=workspace'));
  const modelProbes=requests.filter(request=>request.path.endsWith('/fixture/models')).length;
  await pickerTrigger(page,'effort').press('Enter');
  await pickerDialog(page).locator('[data-effort="very-high"]').waitFor();
  assert.equal(requests.filter(request=>request.path.endsWith('/fixture/models')).length,modelProbes,'opening the bound conversation uses its native catalog without probing a new session');
  assert.deepEqual(await pickerDialog(page).locator('[data-effort][aria-checked="true"]').getAttribute('data-effort'),'high');
  await page.keyboard.press('Escape');
  await page.getByLabel('Continue this conversation',{exact:true}).fill('Follow-up');
  await page.getByRole('button',{name:'Send',exact:true}).click();
  await page.getByText('Follow-up',{exact:true}).waitFor();
  const followBody=requests.find(request=>request.path.endsWith('/messages')).body;
  assert.ok(followBody.clientRequestId);
  assert.equal(followBody.model,undefined);
  assert.equal(followBody.effort,undefined);
  const conversation=conversations.get('conversation-1');
  Object.assign(conversation.turns.at(-1),{reply:'Live reply',tools:['Read file'],permission:{id:'ask',title:'Permit this action',options:[{id:'yes',label:'Allow once'}]}});
  conversation.version++;
  for(const stream of streams)stream.write('event: change\ndata: {}\n\n');
  await page.getByText('Live reply',{exact:true}).waitFor();
  conversation.version++;
  await page.getByRole('button',{name:'Allow once'}).click();
  const permission=requests.find(request=>request.path.endsWith('/permissions')).body;
  assert.deepEqual([permission.turnId,permission.requestId,permission.optionId],['follow-1','ask','yes']);
  await page.getByRole('button',{name:'Allow once'}).waitFor({state:'hidden'});
  conversation.version++;
  await page.getByRole('button',{name:'Interrupt',exact:true}).click();
  await page.getByText('Cancelled',{exact:true}).waitFor();
  assert.equal(requests.find(request=>request.path.endsWith('/cancel')).body.turnId,'follow-1');
  await page.getByRole('button',{name:'Git history',exact:true}).click();
  await page.getByRole('button',{name:/Uncommitted Changes/}).click();
  assert.ok(requests.some(request=>request.path==='/api/projects/workspace/git/log'));
  await page.locator('.git-file-diff[title="photo.png"]').click();
  await page.waitForFunction(()=>Array.from(document.querySelectorAll('.image-diff img')).filter(image=>image.naturalWidth>0).length===2);
  assert.ok(requests.some(request=>request.path==='/api/projects/workspace/git/image'&&request.search.includes('revision=index')));
  assert.ok(!requests.some(request=>request.path==='/api/projects/workspace/files/image'&&request.search.includes('revision=')));
  await page.getByRole('button',{name:'Files',exact:true}).click();
  await page.getByRole('button',{name:'photo.png',exact:true}).click();
  await page.waitForFunction(()=>document.querySelector('.image-preview img')?.naturalWidth>0);
  assert.ok(requests.some(request=>request.path==='/api/projects/workspace/files/image'));
  await page.getByRole('button',{name:'readme.md',exact:true}).click();
  await page.getByText('Project documentation',{exact:true}).waitFor();
  await page.screenshot({path:output+'/english-desktop-conversation.png'});
  await page.goto(origin);
  await page.getByRole('link',{name:/First prompt/}).click();
  await page.getByText('Follow-up',{exact:true}).waitFor();
  const continueMessage=page.getByLabel('Continue this conversation',{exact:true}),send=page.getByRole('button',{name:'Send',exact:true});
  nextTurnResponse='reject';
  await continueMessage.fill('The first receipt was lost');await send.click();
  await page.getByText(/After checking the history/).waitFor();
  const rejectedId=requests.filter(request=>request.path.endsWith('/messages')).at(-1).body.clientRequestId;
  await send.click();
  await page.waitForFunction(()=>!document.querySelector('.agent-composer textarea').readOnly);
  assert.equal(await continueMessage.inputValue(),'The first receipt was lost');
  assert.equal(requests.filter(request=>request.path.endsWith('/messages')).at(-1).body.clientRequestId,rejectedId);
  nextTurnResponse='accept';
  await continueMessage.fill('Recovered from the authoritative receipt');await send.click();
  await page.locator('.timeline').getByText('Recovered from the authoritative receipt',{exact:true}).waitFor();
  await page.waitForFunction(()=>document.querySelector('.agent-composer textarea').value==='');
  assert.notEqual(requests.filter(request=>request.path.endsWith('/messages')).at(-1).body.clientRequestId,rejectedId);
  await page.getByRole('button',{name:'Interrupt',exact:true}).click();
  const heldTurn=new Promise(resolve=>{onHeldTurn=resolve;});
  nextTurnResponse='hold';
  await continueMessage.fill('The response arrives late');await send.click();
  const releaseTurn=await heldTurn;
  const homeLink=page.getByRole('link',{name:/New task/}),savedConversation=page.getByRole('link',{name:/First prompt/});
  await homeLink.click();await savedConversation.click();
  await page.getByText('The response arrives late',{exact:true}).waitFor();
  await continueMessage.fill('Keep my newer draft');
  const receipt=page.waitForResponse(response=>response.url().endsWith('/conversation-1/messages'));
  const listRefresh=page.waitForRequest(request=>new URL(request.url()).pathname==='/api/sessions'&&new URL(request.url()).searchParams.get('directory')==='true');
  releaseTurn();
  await Promise.all([receipt,listRefresh]);
  await homeLink.click();await savedConversation.click();
  assert.equal(await continueMessage.inputValue(),'Keep my newer draft');

  const grouping=page.getByRole('combobox',{name:'Conversation grouping',exact:true});
  await withSessionFilters(page,()=>grouping.selectOption('flat'));
  assert.equal(await recent.locator('.project-session-group').count(),0);
  assert.equal(await recent.getByRole('link',{name:/Buried native title/}).count(),0);
  const search=await openSessionSearch(page);
  await search.fill('buried');
  await recent.getByRole('link',{name:/Buried native title/}).waitFor();
  assert.equal(await editorThread.count(),0);
  nativeDirectoryPending=true;
  await search.fill('first');
  await editorThread.waitFor({timeout:4000});
  await page.getByRole('status').filter({hasText:/Codex conversations.*updating/i}).waitFor();
  assert.equal(await nativeThread.count(),0);
  nativeDirectoryPending=false;
  await page.getByRole('button',{name:'Clear conversation search',exact:true}).click();
  await nativeThread.waitFor();
  await page.getByRole('button',{name:'Load more',exact:true}).click();
  await recent.getByRole('link',{name:/Buried native title/}).waitFor({timeout:4000});
  assert.equal(await editorThread.count(),1);
  const refresh=page.getByRole('button',{name:'Refresh recent conversations',exact:true});
  editorDirectoryAvailable=false;
  await refresh.click();
  await page.getByRole('status').filter({hasText:/Editor conversations.*unavailable/i}).waitFor();
  await editorThread.waitFor();
  await nativeThread.waitFor();
  await page.screenshot({path:output+'/english-desktop-directory-partial.png'});
  editorDirectoryAvailable=true;
  await refresh.click();
  await page.getByRole('status').filter({hasText:/Editor conversations.*unavailable/i}).waitFor({state:'hidden'});
  await recent.getByRole('link',{name:/Buried native title/}).waitFor();
  editorDirectoryAvailable=false;
  await search.fill('shared');
  await nativeThread.waitFor();
  await page.getByRole('status').filter({hasText:/Editor conversations.*unavailable/i}).waitFor();
  assert.equal(await editorThread.count(),0);
  editorDirectoryAvailable=true;
  await page.getByRole('button',{name:'Clear conversation search',exact:true}).click();
  await editorThread.waitFor();
  await page.getByRole('status').filter({hasText:/Editor conversations.*unavailable/i}).waitFor({state:'hidden'});
  await withSessionFilters(page,()=>grouping.selectOption('project'));
  const nativeMenu=page.getByRole('button',{name:'Conversation menu Shared native thread',exact:true});
  await nativeThread.focus();
  await page.keyboard.press('Tab');
  assert.equal(await nativeMenu.evaluate(element=>element===document.activeElement&&element.matches(':focus-visible')),true);
  await nativeMenu.press('Enter');
  await page.getByRole('button',{name:'Hide from Web',exact:true}).waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await nativeMenu.evaluate(element=>element===document.activeElement),true);
  assert.equal(await nativeMenu.evaluate(element=>{
    const style=getComputedStyle(element),outerEdge=element.getBoundingClientRect().right+parseFloat(style.outlineWidth)+parseFloat(style.outlineOffset);
    return outerEdge<=element.closest('nav').getBoundingClientRect().right;
  }),true,'the menu keyboard outline fits inside the directory scroll container');
  await page.screenshot({path:output+'/english-desktop-directory-focus.png'});
  await nativeMenu.click();
  await page.getByRole('button',{name:'Hide from Web',exact:true}).click();
  await nativeThread.waitFor({state:'hidden'});
  assert.equal(await editorThread.getAttribute('aria-current'),'page');
  await withSessionFilters(page,filters=>filters.getByLabel('Show hidden conversations',{exact:true}).check());
  await nativeThread.waitFor();
  await nativeMenu.click();
  page.once('dialog',dialog=>dialog.accept());
  await page.getByRole('button',{name:'Archive conversation',exact:true}).click();
  await nativeThread.waitFor({state:'hidden'});
  assert.equal(await editorThread.getAttribute('aria-current'),'page');
  const scope=page.getByLabel('Conversation list scope',{exact:true});
  await scope.selectOption('archived');
  await workspaceGroup.getByText(/Shared native thread/).waitFor();
  assert.equal(await editorThread.count(),0);

  await page.goto(origin);
  const reopenedModels=await openWorkspaceModels(page);
  await reopenedModels.locator('[data-agent="fixture"][data-model="model-two"][aria-checked="true"]').waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('button',{name:'New project',exact:true}).click();
  await page.getByLabel('Display name',{exact:true}).fill('Another workspace');
  await page.getByLabel('Directory name',{exact:true}).fill('another-workspace');
  await page.getByLabel('Task',{exact:true}).fill('New project prompt');
  await page.getByRole('button',{name:/Start task/}).click();
  await page.waitForURL('**/agent-conversations/conversation-2');
  assert.equal(requests.find(request=>request.path==='/api/projects'&&request.body).body.model,'model-two');

  const narrow=await browser.newPage({locale:'zh-CN',viewport:{width:390,height:850}});
  narrow.on('pageerror',error=>errors.push(error.message));
  await narrow.goto(origin);
  await chooseWorkspaceModel(narrow,'fixture','model-two','high');
  await narrow.getByLabel('任务',{exact:true}).fill('窄屏会话');
  await pickerTrigger(narrow,'model').focus();
  await narrow.keyboard.press('Tab');
  assert.equal(await pickerTrigger(narrow,'effort').evaluate(element=>element.matches(':focus-visible')),true);
  await narrow.screenshot({path:output+'/chinese-mobile-new-task.png'});
  const legacyReadStart=requests.length;
  await narrow.goto(origin+'/agent-conversations/conversation-1');
  await narrow.getByText('Live reply',{exact:true}).waitFor();
  assert.equal(await narrow.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await narrow.screenshot({path:output+'/chinese-mobile-conversation.png'});
  await narrow.locator('[data-panel-toggle=left]').click();
  const narrowRecent=narrow.getByRole('navigation',{name:'最近会话',exact:true});
  await narrowRecent.getByRole('heading',{name:'无项目',exact:true}).waitFor();
  await narrowRecent.getByRole('link',{name:/First prompt/}).getByRole('img',{name:'最近使用的 Agent：Fixture Agent'}).waitFor();
  const legacyReads=requests.slice(legacyReadStart);
  assert.ok(legacyReads.some(row=>row.path==='/api/sessions'&&row.search.includes('directory=true')&&row.readMode==='passive'));
  assert.ok(!legacyReads.some(row=>row.path==='/api/project-catalog'));
  editorDirectoryAvailable=false;
  await narrow.getByRole('button',{name:'刷新最近会话',exact:true}).click();
  await narrow.getByRole('status').filter({hasText:'编辑器会话暂不可用'}).waitFor();
  await narrowRecent.getByRole('link',{name:/First prompt/}).getByRole('img',{name:'最近使用的 Agent：Fixture Agent'}).waitFor();
  await narrow.getByRole('button',{name:'搜索会话标题',exact:true}).press('Enter');
  assert.equal(await narrow.getByRole('searchbox',{name:'搜索会话标题',exact:true}).evaluate(element=>element.matches(':focus-visible')),true);
  await narrow.screenshot({path:output+'/chinese-mobile-directory-focus.png'});
  editorDirectoryAvailable=true;
  await narrow.keyboard.press('Escape');
  await narrow.waitForFunction(()=>document.activeElement?.getAttribute('data-panel-toggle')==='left');
  const panel=narrow.locator('[data-panel-toggle=right]');
  await panel.click();
  await narrow.getByRole('button',{name:'文件',exact:true}).click();
  await narrow.getByRole('button',{name:'readme.md',exact:true}).click();
  await narrow.getByText('Project documentation',{exact:true}).waitFor();
  await narrow.keyboard.press('Escape');
  await narrow.waitForFunction(()=>document.activeElement?.getAttribute('data-panel-toggle')==='right');

  nativeCatalogUnavailable=true;
  await page.goto(origin);
  await page.getByLabel('Project',{exact:true}).selectOption('workspace');
  assert.ok(unavailableCatalogs.size>0,'native catalog is still waiting while the local workspace can be selected');
  for(const response of unavailableCatalogs)json(response,{error:'Native Codex catalog offline'},503);
  const nativeProbes=requests.filter(request=>request.path==='/api/project-catalog').length;
  await page.getByRole('button',{name:'Refresh projects',exact:true}).click();
  await page.getByLabel('Task',{exact:true}).fill('Native directory is offline');
  await page.getByRole('button',{name:/Start task/}).click();
  await page.waitForURL('**/agent-conversations/conversation-3');
  await page.getByLabel('Continue this conversation',{exact:true}).fill('Follow-up without the native directory');
  await page.getByRole('button',{name:'Send',exact:true}).click();
  await page.getByText('Follow-up without the native directory',{exact:true}).waitFor();
  assert.equal(requests.filter(request=>request.path==='/api/project-catalog').length,nativeProbes);
  assert.equal(await page.getByText('Native Codex catalog offline',{exact:true}).count(),0);
  knownModelAvailable=false;
  await page.goto(origin);
  await page.getByText(/The selected model “model-two” is missing/).waitFor();
  await page.getByLabel('Task',{exact:true}).fill('Choose a verified replacement');
  const start=page.getByRole('button',{name:/Start task/});
  assert.equal(await start.isDisabled(),true);
  assert.match(await settings.innerText(),/model-two/);
  await chooseWorkspaceModel(page,'fixture','model-one');
  assert.equal(await start.isEnabled(),true);
  emptyModelCatalog=true;
  await page.reload();
  await page.getByText(/The selected model “model-one” is missing/).waitFor();
  await page.getByLabel('Task',{exact:true}).fill('Continue with the native model default');
  assert.equal(await start.isDisabled(),true);
  await chooseWorkspaceModel(page,'fixture','');
  await start.and(page.locator(':enabled')).waitFor();
  assert.equal(await start.isEnabled(),true);
  assert.deepEqual(errors,[]);
  console.log('PASS: unified directory, pagination and partial-source recovery, native management, keyboard and mobile layout, Agent/model selection, project creation, continued conversation, SSE, permission, cancellation and restored history');
} finally {
  for(const stream of streams)stream.end();
  for(const response of unavailableCatalogs)response.destroy();
  heldResponse?.destroy();
  await browser?.close();
  await server.close();
}
