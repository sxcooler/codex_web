// Native capability probe only. Run with node scripts/native-qa.ts tests/native-harness-direct-mcp.integration.ts.
import assert from 'node:assert/strict';
import {createServer,type Server} from 'node:http';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {nativeQaPaths,openNativeQaRuntime} from '../scripts/native-qa.ts';
import {defaultCodexExecutable} from '../src/codex/executable.ts';

const paths=await nativeQaPaths();
const {runtime}=await openNativeQaRuntime({executable:defaultCodexExecutable()});
const calls:string[]=[];
const report={modelRequests:0,credentialsOnWire:false,nativeTools:[] as string[],approvedCall:false,filteredCallNotSent:false,controlContainsDirect:false};
const listen=async(server:Server)=>{
  await new Promise<void>((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
  return 'http://127.0.0.1:'+(server.address() as {port:number}).port+'/mcp';
};
const upstream=createServer(async(req,res)=>{
  if (req.headers.authorization || req.headers.cookie) report.credentialsOnWire=true;
  if (req.method!=='POST'||req.url!=='/mcp') {res.writeHead(405).end();return;}
  const body=JSON.parse(await new Promise<string>(resolve=>{
    let text='';req.on('data',chunk=>text+=chunk);req.on('end',()=>resolve(text));
  }));
  if (body.method==='notifications/initialized') {res.writeHead(202).end();return;}
  let result:object={};
  if (body.method==='initialize') result={protocolVersion:body.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'direct-fixture',version:'1'}};
  if (body.method==='tools/list') result={tools:['status','hidden'].map(name=>({name,inputSchema:{type:'object',additionalProperties:false}}))};
  if (body.method==='tools/call') {
    calls.push(body.params.name);
    result={content:[{type:'text',text:'direct fixture receipt'}]};
  }
  res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id:body.id,result}));
});
try {
  const url=await listen(upstream);
  const peer=(runtime as any).server;
  const name='qa_native_direct';
  const result=await peer.request('thread/start',{cwd:paths.workRoot,ephemeral:true,sandbox:'read-only',approvalPolicy:'never',
    config:{mcp_servers:{[name]:{url,enabled_tools:['status'],required:true}}}},15000);
  const threadId=result.thread.id;
  const native=await peer.request('mcpServerStatus/list',{threadId,serverName:name,detail:'toolsAndAuthOnly'},10000);
  assert.equal(native.data[0]?.runtimeStatus,'connected');
  report.nativeTools=Object.keys(native.data[0].tools);
  assert.deepEqual(report.nativeTools,['status']);
  const control=await runtime.create({cwd:paths.workRoot,clientRequestId:'native-direct-control'});
  const plain=await peer.request('mcpServerStatus/list',{threadId:control.threadId,serverName:name,detail:'toolsAndAuthOnly'},10000);
  report.controlContainsDirect=plain.data.some((entry:any)=>entry.name===name);
  assert.equal(report.controlContainsDirect,false);
  const allowed=await peer.request('mcpServer/tool/call',{threadId,server:name,tool:'status',arguments:{}},10000);
  report.approvedCall=allowed.content[0]?.text==='direct fixture receipt';
  assert.ok(report.approvedCall);
  await peer.request('mcpServer/tool/call',{threadId,server:name,tool:'hidden',arguments:{}},10000).catch(()=>{});
  report.filteredCallNotSent=!calls.includes('hidden');
  assert.equal(report.filteredCallNotSent,true);
  assert.equal(report.credentialsOnWire,false);
} finally {
  await runtime.close();
  await new Promise<void>(resolve=>upstream.close(()=>resolve()));
  const file=join(paths.runDir,'native-harness-direct-mcp.json');
  await writeFile(file,JSON.stringify(report,null,2));
  console.log(JSON.stringify({...report,file}));
}
