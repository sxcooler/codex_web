// Run via scripts/native-qa.ts with an absolute path to the installed codex-acp dist/index.js.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {appendFile,mkdir,readFile,realpath,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {dirname,isAbsolute,join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {nativeQaPaths,openNativeQaRuntime} from '../scripts/native-qa.ts';
import {defaultCodexExecutable} from '../src/codex/executable.ts';
import {Projects} from '../src/projects.ts';
import {buildServer} from '../src/server/app.ts';
import {initializeAuth} from '../src/server/auth.ts';
import type {ConversationTimeline} from '../src/shared/conversation-turns.ts';

const entry=process.argv[2];
assert.ok(entry&&isAbsolute(entry),'Pass the absolute published codex-acp entry point.');
const vendor=await realpath(entry);
const manifest=JSON.parse(await readFile(join(dirname(vendor),'..','package.json'),'utf8'));
assert.equal(manifest.name,'@agentclientprotocol/codex-acp');
const paths=await nativeQaPaths();
const requests:string[]=[];
let titles=0;
const model=createServer(async(req,res)=>{
  if(req.method!=='POST'||req.url?.split('?')[0]!=='/v1/responses'){res.writeHead(404).end();return;}
  const chunks:Buffer[]=[];
  for await(const chunk of req)chunks.push(chunk);
  const input=JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const id=randomUUID(),format=input.text?.format;
  const title=format?.type==='json_schema'&&Object.hasOwn(format.schema?.properties??{},'title');
  if(title)titles++;
  else requests.push(JSON.stringify(input.input));
  const text=title?'{"title":"协议验收"}':'本地协议回执 '+requests.length;
  const part={type:'output_text',text,annotations:[]};
  const message={type:'message',id:'msg_'+id,role:'assistant',status:'completed',content:[part]};
  const response={id:'resp_'+id,object:'response',created_at:Math.floor(Date.now()/1000),model:input.model,status:'completed',output:[message],usage:{input_tokens:16,output_tokens:8,total_tokens:24}};
  const emptyMessage={...message,status:'in_progress',content:[]};
  let sequence=0;
  res.writeHead(200,{'content-type':'text/event-stream'});
  const emit=(type:string,fields:object)=>res.write('data: '+JSON.stringify({type,sequence_number:sequence++,...fields})+'\n\n');
  emit('response.created',{response:{...response,status:'in_progress',output:[]}});
  emit('response.output_item.added',{output_index:0,item:emptyMessage});
  const position={item_id:message.id,output_index:0,content_index:0};
  emit('response.content_part.added',{...position,part:{...part,text:''}});
  emit('response.output_text.delta',{...position,delta:text});
  emit('response.output_text.done',{...position,text});
  emit('response.content_part.done',{...position,part});
  emit('response.output_item.done',{output_index:0,item:message});
  emit('response.completed',{response});
  res.end();
});
await new Promise<void>((resolve,reject)=>model.once('error',reject).listen(0,'127.0.0.1',resolve));
const address=model.address();
assert.ok(address&&typeof address==='object');
let app:Awaited<ReturnType<typeof buildServer>>|undefined;
let runtime:Awaited<ReturnType<typeof openNativeQaRuntime>>['runtime']|undefined;
try{
  await appendFile(join(paths.codexHome,'config.toml'),`sandbox_mode="read-only"
approval_policy="on-request"
approvals_reviewer="user"
model_provider="local_qa"
model="gpt-5.4"
[model_providers.local_qa]
name="Local synthetic responses"
base_url="http://127.0.0.1:${address.port}/v1"
wire_api="responses"
requires_openai_auth=false
supports_websockets=false
`);
  await writeFile(join(paths.codexHome,'auth.json'),JSON.stringify({OPENAI_API_KEY:'local-fixture-only'}));
  const password=randomUUID(),origin='http://localhost:3000',host={host:'localhost:3000'};
  await initializeAuth(paths.dataDir,password);
  await mkdir(join(paths.workRoot,'project'));
  await writeFile(join(paths.dataDir,'foreground-agents.json'),JSON.stringify({agents:[{
    id:'upstream-codex',label:'Upstream Codex ACP',command:process.execPath,args:[vendor],
  }]}));
  const projects=new Projects(paths.workRoot),projectId=(await projects.list())[0].id;
  runtime=(await openNativeQaRuntime({executable:defaultCodexExecutable(),sandbox:'read-only'})).runtime;
  app=await buildServer({runtime,projects,dataDir:paths.dataDir,origin});
  const auth=await app.inject({url:'/api/auth/session',headers:host});
  const headers={...host,origin,'x-csrf-token':auth.json().csrfToken,cookie:auth.cookies.map(c=>c.name+'='+c.value).join('; ')};
  const login=await app.inject({method:'POST',url:'/api/auth/login',headers,payload:{password}});
  assert.equal(login.statusCode,200,login.body);
  headers.cookie+='; '+login.cookies.map(c=>c.name+'='+c.value).join('; ');
  const get=async(url:string)=>{const r=await app!.inject({url,headers});assert.equal(r.statusCode,200,r.body);return r.json();};
  const post=async(url:string,payload:object)=>{const r=await app!.inject({url,method:'POST',headers,payload});assert.equal(r.statusCode,200,r.body);return r.json();};
  const catalog=await get('/api/agents/upstream-codex/models?projectId='+projectId);
  assert.ok(catalog.models.length,'The installed adapter must publish a model catalog');
  assert.equal(requests.length,0);
  const created=await post('/api/sessions',{agentId:'upstream-codex',projectId,prompt:'你好',clientRequestId:randomUUID()});
  const url='/api/conversations/'+created.conversationId;
  const completed=async(n:number)=>{
    const deadline=Date.now()+60_000;
    do{
      const timeline=await get(url+'/timeline') as ConversationTimeline;
      const turn=timeline.turns[n-1];
      if(turn&&['completed','failed','cancelled','unknown'].includes(turn.status)){
        assert.equal(turn.status,'completed',turn.error??turn.status);
        // The published adapter can prefix native model-catalog notices to its streamed reply.
        assert.equal(turn.reply.trimEnd().split('\n').at(-1),'本地协议回执 '+n);
        return timeline;
      }
      await delay(150);
    }while(Date.now()<deadline);
    throw new Error('Timed out waiting for native turn '+n+' (local model requests '+requests.length+').');
  };
  const first=await completed(1),handle=first.bindings[0].nativeSessionId;
  assert.ok(handle);
  await post(url+'/messages',{expectedVersion:first.version,agentId:'codex',permissionMode:'custom',clientRequestId:randomUUID(),text:'继续核对'});
  const second=await completed(2);
  await post(url+'/messages',{expectedVersion:second.version,agentId:'upstream-codex',permissionMode:'prompt',clientRequestId:randomUUID(),text:'返回原会话'});
  const third=await completed(3);
  assert.equal(third.bindings.find(b=>b.agentId==='upstream-codex')?.nativeSessionId,handle);
  assert.equal(third.bindings.length,2);
  assert.equal(requests.length,3);
  for(const [i,prompt] of ['你好','继续核对','返回原会话'].entries())assert.ok(requests[i].includes(prompt));
  console.log(JSON.stringify({adapter:manifest.name,version:manifest.version,modelSource:'loopback fixture',
    models:catalog.models.length,conversationId:created.conversationId,agents:third.turns.map(turn=>turn.agentId),
    statuses:third.turns.map(turn=>turn.status),stableNativeHandle:true,turnModelRequests:requests.length,nativeTitleRequests:titles}));
}finally{
  try{await app?.close();}finally{
    await runtime?.close();
    model.closeAllConnections();
    await new Promise<void>(resolve=>model.close(()=>resolve()));
  }
}
