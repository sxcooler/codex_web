import assert from 'node:assert/strict';
import {EventEmitter,once} from 'node:events';
import {mkdir} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import Fastify from 'fastify';
import {chromium} from 'playwright';
import {registerStatic} from '../src/server/static.ts';

const output=resolve('.local/sidebar-session-restart');
await mkdir(output,{recursive:true});
const app=Fastify(),events=new EventEmitter(),streams=new Set(),reads=[];
const conversationId='62501301-9a0c-471b-a58c-e53f9242e44c';
const canonical='/conversations/'+conversationId,legacy='/agent-conversations/isolated-editor';
const binding={conversationId,source:'editor',sourceId:'isolated-editor',agentId:'antigravity',conversationUrl:canonical,legacyUrl:legacy};
const editor={id:binding.sourceId,agentId:binding.agentId,title:'Antigravity fixture',updatedAt:'2026-01-01T00:00:00Z',version:1,turns:[]};
const versions={instance:'',sessions:0,projectCatalog:0,usage:0};
let nativeReady=false,nativeName='',holdDirectory=false;
const row={id:editor.id,name:editor.title,source:'editor',agentId:editor.agentId,conversationUrl:canonical,recencyAt:10};
const send=(response,kind,value)=>response.write(`event: ${kind}\ndata: ${JSON.stringify(value)}\n\n`);
const closeStreams=()=>{for(const response of streams)response.end();};
app.get('/api/auth/session',()=>({authenticated:true,csrfToken:'fixture',conversationIdentity:true}));
app.get('/api'+canonical,()=>binding);
app.get('/api'+legacy,()=>editor);
app.get('/api'+canonical+'/timeline',()=>({conversationId,version:1,turns:[],bindings:[]}));
app.get('/api/agents',()=>({agents:[{id:'antigravity',label:'Antigravity',view:'standard',available:true}]}));
app.get('/api/project-catalog',()=>({state:'ready',projects:[],workspaces:[]}));
app.get('/api/projects',()=>({projects:[],workRoot:'C:/synthetic'}));
app.get('/api/sessions',(request,reply)=>{
  const mode=request.headers['x-codex-read-mode']??'foreground';
  reads.push({instance:versions.instance,mode,recovery:request.query.recovery});
  if(holdDirectory){
    holdDirectory=false;
    reply.hijack();
    reply.raw.once('close',()=>events.emit('directory-aborted'));
    events.emit('directory-held');
    return;
  }
  if(mode==='foreground')nativeReady=true;
  const data=nativeReady?[{id:'synthetic-native',source:'native',name:nativeName,recencyAt:20},row]:[row];
  return reply.header('X-Codex-State-Instance',versions.instance).header('X-Codex-State-Version',String(versions.sessions))
    .send({data,nextCursor:null,directoryAccess:'fixture-scope',sources:{editor:'ready',native:nativeReady?'ready':'pending'}});
});
for(const path of ['/api/state/events','/api'+legacy+'/events'])app.get(path,(_request,reply)=>{
  reply.hijack();
  const response=reply.raw;
  response.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache'});
  response.write('retry: 50\n\n');
  send(response,'ready',versions);
  streams.add(response);response.once('close',()=>streams.delete(response));
  events.emit('connected');
});
app.get('/api/*',()=>({}));
app.post('/api/auth/renew',()=>({authenticated:true}));
registerStatic(app,resolve(process.env.SIDEBAR_RESTART_DIST??'dist'));
const origin=await app.listen({host:'127.0.0.1',port:0});
const reconnect=async()=>{
  const connection=once(events,'connected',{signal:AbortSignal.timeout(5_000)});
  closeStreams();
  await connection;
};
let browser;
const failed=[];
try{
  browser=await chromium.launch({channel:'msedge',headless:true});
  for(const [width,locale] of [[1440,'zh-CN'],[390,'en']]){
    const context=await browser.newContext({viewport:{width,height:840},locale,serviceWorkers:'block'});
    const page=await context.newPage(),errors=[];
    const filename=`${locale}-${width}`;
    page.on('pageerror',error=>errors.push(error.message));
    try{
      await page.addInitScript(lang=>localStorage.setItem('codex-web:locale:v1',lang),locale);
      versions.instance='initial-'+width;
      nativeName='Codex before restart';
      nativeReady=width!==390;
      const connection=once(events,'connected',{signal:AbortSignal.timeout(5_000)});
      await page.goto(origin+canonical);
      await connection;
      if(width===390)await page.locator('[data-panel-toggle="left"]').click();
      const sidebar=page.locator('#left-sidebar');
      await sidebar.getByText(editor.title,{exact:true}).waitFor();
      await sidebar.getByText(nativeName,{exact:true}).waitFor({timeout:3_000});
      if(width===390)assert.equal(reads.find(read=>read.instance===versions.instance)?.mode,'foreground');

      nativeReady=false;
      const previousReads=reads.length;
      await reconnect();
      await page.waitForTimeout(250);
      assert.equal(reads.length,previousReads,'An unchanged connection must not reread the directory');
      assert.equal(nativeReady,false);

      let abandoned;
      if(width===1440){
        holdDirectory=true;
        const held=once(events,'directory-held',{signal:AbortSignal.timeout(5_000)});
        const generation=++versions.sessions;
        for(const stream of streams)send(stream,'sessions',{generation,revision:generation});
        await held;
        abandoned=once(events,'directory-aborted',{signal:AbortSignal.timeout(5_000)});
      }
      versions.instance='restarted-'+width;
      versions.sessions=0;
      nativeName='Codex after restart';
      await reconnect();
      await abandoned;
      await sidebar.getByText(nativeName,{exact:true}).waitFor({timeout:3_000});
      assert.deepEqual(reads.filter(read=>read.instance===versions.instance),[{instance:versions.instance,mode:'foreground',recovery:'stream-ready'}]);
      assert.equal(await sidebar.getByText('Codex before restart',{exact:true}).count(),0);
      assert.equal(await sidebar.getByText(editor.title,{exact:true}).count(),1);
      assert.deepEqual(errors,[]);
      await sidebar.screenshot({path:join(output,filename+'.png')});
      console.log(`PASS ${filename}: initial directory, quiet reconnect, new server instance`);
    }catch(error){
      await page.screenshot({path:join(output,filename+'-failure.png')}).catch(()=>{});
      failed.push(new Error(`${filename}: ${error.message}`));
    }finally{await context.close();}
  }
  if(failed.length)throw new AggregateError(failed,'Session sidebar failed to recover automatically');
}finally{closeStreams();await browser?.close();await app.close();}
