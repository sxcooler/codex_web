import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,copyFile,writeFile,readFile,rm,stat,readdir,utimes} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {createServer,connect} from 'node:net';
import {createServer as createHttpServer} from 'node:http';
import {writeFileSync,unlinkSync} from 'node:fs';
import {createHash} from 'node:crypto';
const reportArgs=['--report-exclude-env','--report-exclude-network'];

async function fixture(body=''){
 const root=await mkdtemp(join(tmpdir(),'codex exit '));
 for(const dir of ['scripts/windows','src/server','.local/web'])await mkdir(join(root,dir),{recursive:true});
 await copyFile(new URL('../scripts/server-control.ts',import.meta.url),join(root,'scripts/server-control.ts'));
 await copyFile(new URL('../scripts/managed-instance.ts',import.meta.url),join(root,'scripts/managed-instance.ts'));
 await copyFile(new URL('../scripts/windows/background-host.ps1',import.meta.url),join(root,'scripts/windows/background-host.ps1'));
 await copyFile(new URL('../src/server/lifecycle.ts',import.meta.url),join(root,'src/server/lifecycle.ts'));
 await copyFile(new URL('../src/server/maintenance.ts',import.meta.url),join(root,'src/server/maintenance.ts'));
 await writeFile(join(root,'src/server/main.ts'),`import {createServer} from 'node:http';import {Maintenance} from './maintenance.ts'; export async function startServer(diagnosticsEnabled=false){${body} const app=createServer((req,res)=>res.end(String(diagnosticsEnabled))); await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve)); return {server:app,maintenance:new Maintenance(),close:async()=>{app.closeAllConnections();await new Promise(resolve=>app.close(resolve));${body==='/*close-failure*/'?"throw Error('close sentinel');":''}}};}`);
 const probe=createServer();await new Promise<void>(resolve=>probe.listen(0,'127.0.0.1',resolve));const port=(probe.address() as any).port;await new Promise<void>(resolve=>probe.close(()=>resolve()));
 await writeFile(join(root,'.local/web/config.json'),JSON.stringify({port,origin:`http://localhost:${port}`,workRoot:root}));
 return root;
}
async function records(root:string){return (await readFile(join(root,'.local/web/lifecycle.jsonl'),'utf8').catch((e:any)=>{if(e.code==='ENOENT')return '';throw e;})).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));}
async function crashReports(root:string){const directory=join(root,'.local/web/crash-reports');return Promise.all((await readdir(directory)).filter(name=>/^report.*\.json$/.test(name)).map(async name=>({name,text:await readFile(join(directory,name),'utf8')})));}
function run(root:string,...args:string[]){
 const child=spawn(process.execPath,[...reportArgs,join(root,'scripts/server-control.ts'),'--worker',...args],{cwd:root,windowsHide:true,env:{...process.env,CRASH_REPORT_TEST_SECRET:'SECRET_REPORT_ENV'}});
 let stderr='';child.stderr.on('data',v=>stderr+=v);child.stdout.resume();
 const done=new Promise<number|null>(resolve=>child.once('close',resolve));return {child,done,stderr:()=>stderr};
}

async function fixtureNativeExit(root:string,code:string) {
 await writeFile(join(root,'src/server/main.ts'),`import {existsSync,writeFileSync} from 'node:fs';import {Maintenance} from './maintenance.ts';
export async function startServer(){
  const maintenance=new Maintenance({
    inspectRestart(){throw Object.assign(Error('Native activity unavailable'),{code:'${code}',inspection:{issues:[{stage:'thread/loaded/list',message:'App-server closed'}]}});},
    prepareMaintenanceAfterNativeExit(){writeFileSync(new URL('../../fenced',import.meta.url),'yes');},
  });
  maintenance.register(()=>existsSync(new URL('../../busy',import.meta.url))?[{source:'antigravity',operationId:'fixture',kind:'input'}]:[]);
  return {maintenance,async close(){}};
}`);
}

test('idle recovery requires owned native exit evidence, a missing process and the local admission fence',{timeout:20_000},async()=>{
 const root=await fixture();await fixtureNativeExit(root,'RUNTIME_UNAVAILABLE');
 const worker=run(root,'--diagnostics');
 const control=()=>new Promise<{code:number|null;output:string}>(resolve=>{
  const child=spawn(process.execPath,[join(root,'scripts/server-control.ts'),'--stop-if-idle'],{cwd:root,windowsHide:true});let output='';
  child.stdout.on('data',v=>output+=v);child.stderr.on('data',v=>output+=v);child.once('close',code=>resolve({code,output}));
 });
 try{
  const state=await ready(root),native=spawn(process.execPath,['-e',''],{windowsHide:true});await new Promise(resolve=>native.once('close',resolve));
  const path=join(root,'.local/web/diagnostics.jsonl'),exit={event:'native_exit',pid:state.pid,nativePid:native.pid,expected:true,time:new Date().toISOString()};
  assert.notEqual((await control()).code,0,'missing diagnostics cannot authorize recovery');
  await writeFile(path,JSON.stringify({...exit,pid:state.pid+1})+'\n');assert.notEqual((await control()).code,0,'another service receipt cannot authorize recovery');
  await writeFile(path,JSON.stringify({...exit,nativePid:process.pid})+'\n');assert.notEqual((await control()).code,0,'a live native PID cannot authorize recovery');
  await writeFile(path,JSON.stringify({...exit,expected:false})+'\n');assert.notEqual((await control()).code,0,'an unexpected exit cannot authorize recovery');
  await writeFile(path,JSON.stringify(exit)+'\n'+JSON.stringify({event:'native_start',pid:state.pid,nativePid:process.pid})+'\n');assert.notEqual((await control()).code,0,'a later native instance invalidates exit evidence');
  await writeFile(path,JSON.stringify(exit)+'\n');await writeFile(join(root,'busy'),'task');
  const busy=await control();assert.notEqual(busy.code,0);assert.match(busy.output,/活动任务/);assert.equal(worker.child.exitCode,null,'an active task preserves the worker');
  await rm(join(root,'busy'));const recovered=await control();assert.equal(recovered.code,0,recovered.output);
  assert.equal(await readFile(join(root,'fenced'),'utf8'),'yes');assert.equal(await worker.done,0);
 }finally{await cleanup(root,worker.child);}
});

for(const code of ['RUNTIME_UNAVAILABLE','RUNTIME_THREAD_BUSY'])for(const rotated of [false,true])test(`idle recovery accepts only fresh empty diagnostics for stale shutdown failure state (${code}, rotated=${rotated})`,{timeout:15_000},async()=>{
 const root=await fixture();await fixtureNativeExit(root,code);
 const worker=run(root,'--diagnostics');
 const control=()=>new Promise<{code:number|null;output:string}>(resolve=>{
  const child=spawn(process.execPath,[join(root,'scripts/server-control.ts'),'--stop-if-idle'],{cwd:root,windowsHide:true});let output='';child.stdout.on('data',v=>output+=v);child.stderr.on('data',v=>output+=v);child.once('close',code=>resolve({code,output}));
 });
 try{
  const state=await ready(root),native=spawn(process.execPath,['-e',''],{windowsHide:true});await new Promise(resolve=>native.once('close',resolve));
  const exit={event:'native_exit',pid:state.pid,nativePid:native.pid,expected:true,time:new Date().toISOString()};
  if(rotated)await writeFile(join(root,'.local/web/diagnostics.jsonl.1'),JSON.stringify(exit)+'\n');
  const prefix=rotated?'':JSON.stringify(exit)+'\n';
  const sample={event:'sample',pid:state.pid,time:new Date().toISOString(),dropped:0,writeFailures:0,http:{active:0,streams:0},runtime:{starting:false,stopping:false,inFlight:0,reads:0,failures:1,native:{nativePid:native.pid,pendingCount:0,lateOutcomeCount:0},threads:[],idle:{lastReclaim:{outcome:'unverified',checkedAt:exit.time}}}};
  for(const patch of [{time:new Date(Date.now()-60000).toISOString()},{dropped:1},{writeFailures:1},{runtime:{...sample.runtime,threads:[{phase:'RUNNING'}]}},{runtime:{...sample.runtime,inFlight:1}},{runtime:{...sample.runtime,reads:1}},{runtime:{...sample.runtime,native:{...sample.runtime.native,lateOutcomeCount:1}}},{runtime:{...sample.runtime,idle:{lastReclaim:{outcome:'blocked',checkedAt:exit.time}}}},{http:{active:1,streams:0}},{http:{active:0,streams:1}}]){
   await writeFile(join(root,'.local/web/diagnostics.jsonl'),prefix+JSON.stringify({...sample,...patch})+'\n');assert.notEqual((await control()).code,0,'incomplete, stale or busy evidence must preserve the worker');
  }
  if(rotated){
   await writeFile(join(root,'.local/web/diagnostics.jsonl'),JSON.stringify(sample)+'\n'+JSON.stringify({event:'native_start',pid:state.pid,nativePid:process.pid})+'\n');
   assert.notEqual((await control()).code,0,'a new native start in the current log invalidates the rotated exit');
  }
  await writeFile(join(root,'.local/web/diagnostics.jsonl'),prefix+JSON.stringify(sample)+'\n');
  const recovered=await control();assert.equal(recovered.code,0,recovered.output+JSON.stringify({exit,sample,diagnostics:await readFile(join(root,'.local/web/diagnostics.jsonl'),'utf8')}));assert.equal(await worker.done,0);
 }finally{await cleanup(root,worker.child);}
});

function stopCommand(root:string,args:string|string[],env=process.env){
 const child=spawn(process.execPath,[join(root,'scripts/server-control.ts'),...(Array.isArray(args)?args:[args])],{cwd:root,env,windowsHide:true});
 let output='';child.stdout.on('data',value=>output+=value);child.stderr.on('data',value=>output+=value);
 return new Promise<{code:number|null;output:string}>((resolve,reject)=>{child.once('error',reject);child.once('close',code=>resolve({code,output}));});
}

test('the current stop client leaves a legacy worker without a Web-wide maintenance guard running',async ()=>{
 const root=await fixture(),record=join(root,'.local/web/server-control.json');
 const state={root,pid:process.pid,token:'a'.repeat(64),port:0,origin:'http://localhost',diagnosticsEnabled:true,maintenanceProtocol:undefined as unknown};
 let posts=0;
 const legacy=createHttpServer((req,res)=>{
  if(req.method==='POST'){posts++;res.writeHead(409).end(JSON.stringify({error:'fixture refused admitted stop'}));return;}
  res.end(JSON.stringify(state));
 });
 try{
  await new Promise<void>(resolve=>legacy.listen(0,'127.0.0.1',resolve));
  state.port=(legacy.address() as {port:number}).port;
  for(const version of [undefined,0,1,10,'10',1.5,null]){
   state.maintenanceProtocol=version;
   await writeFile(record,JSON.stringify(state));
   for(const flag of ['--stop','--stop-if-idle']){
    const result=await stopCommand(root,flag);
    assert.notEqual(result.code,0);
    assert.match(result.output,version===1||version===10?/fixture refused admitted stop/:/does not support the current maintenance guard/);
   }
  }
  assert.equal(posts,4,'only supported protocol versions reach the worker guard');
  state.maintenanceProtocol=1;
  await writeFile(record,JSON.stringify({...state,maintenanceProtocol:10}));
  assert.match((await stopCommand(root,'--stop')).output,/Cannot verify managed server identity/);
  assert.equal(posts,4,'a different capability in the receipt is an instance mismatch');
 }finally{await new Promise<void>(resolve=>legacy.close(()=>resolve()));await cleanup(root);}
});

for(const replaceBeforeStop of [true,false])test('idle recovery reports replacement '+(replaceBeforeStop?'before':'after')+' the original receives the final stop',{timeout:10_000},async()=>{
 const root=await fixture(),record=join(root,'.local/web/server-control.json');let originalStops=0,replacementPosts=0;
 const original:any={token:'a'.repeat(64),pid:process.pid,root:join(root,'/'),origin:'http://localhost',diagnosticsEnabled:true,maintenanceProtocol:1},replacement:any={...original,token:'b'.repeat(64)};
 const next=createHttpServer((req,res)=>{if(req.method==='POST')replacementPosts++;res.end(JSON.stringify(replacement));});
 await new Promise<void>(resolve=>next.listen(0,'127.0.0.1',resolve));replacement.port=(next.address() as any).port;
 const old=createHttpServer((req,res)=>{
  if(req.url==='/stop-idle'){
   if(replaceBeforeStop)writeFileSync(record,JSON.stringify(replacement));
   res.writeHead(409).end(JSON.stringify({code:'RUNTIME_UNAVAILABLE',error:'Native activity unavailable | thread/loaded/list | App-server closed'}));return;
  }
  if(req.url==='/stop-idle-recover'){originalStops++;if(!replaceBeforeStop)writeFileSync(record,JSON.stringify(replacement));}
  res.end(JSON.stringify(original));
 });
 await new Promise<void>(resolve=>old.listen(0,'127.0.0.1',resolve));original.port=(old.address() as any).port;
 try{
  const native=spawn(process.execPath,['-e',''],{windowsHide:true});await new Promise(resolve=>native.once('close',resolve));
  await writeFile(record,JSON.stringify(original));await writeFile(join(root,'.local/web/diagnostics.jsonl'),JSON.stringify({event:'native_exit',pid:original.pid,nativePid:native.pid,expected:true})+'\n');
  const result=await stopCommand(root,'--stop-if-idle');
  assert.equal(replacementPosts,0,result.output);assert.equal(originalStops,replaceBeforeStop?0:1,result.output);
  assert.notEqual(result.code,0,result.output);assert.match(result.output,/identity changed|replaced/i);
 }finally{await Promise.all([new Promise<void>(resolve=>old.close(()=>resolve())),new Promise<void>(resolve=>next.close(()=>resolve()))]);await cleanup(root);}
});

test('managed stop distinguishes missing records, an unreachable live owner and a confirmed stale record',async()=>{
 const root=await fixture(),file=join(root,'.local/web/server-control.json');
 try{
  const empty=await stopCommand(root,'--stop');assert.equal(empty.code,0,empty.output);assert.match(empty.output,/no managed/i);
  const {port}=JSON.parse(await readFile(join(root,'.local/web/config.json'),'utf8'));
  const state={token:'a'.repeat(64),pid:process.pid,port,root:join(root,'/'),origin:'http://localhost'};
  await writeFile(file,JSON.stringify(state));
  const unreachable=await stopCommand(root,'--stop');assert.notEqual(unreachable.code,0,unreachable.output);
  assert.match(unreachable.output,/unreachable|cannot verify|ECONNREFUSED/i);
  const gone=spawn(process.execPath,['-e',''],{windowsHide:true});await new Promise(resolve=>gone.once('close',resolve));
  await writeFile(file,JSON.stringify({...state,pid:gone.pid}));
  const stale=await stopCommand(root,'--stop');assert.equal(stale.code,0,stale.output);assert.match(stale.output,/no managed|already exited/i);
  let posts=0;const inconsistent={...state,pid:gone.pid};
  const responding=createHttpServer((req,res)=>{if(req.method==='POST')posts++;res.end(JSON.stringify(inconsistent));});
  try{
   await new Promise<void>(resolve=>responding.listen(0,'127.0.0.1',resolve));inconsistent.port=(responding.address() as any).port;
   await writeFile(file,JSON.stringify(inconsistent));
   const mismatched=await stopCommand(root,'--stop');assert.equal(posts,0,mismatched.output);assert.notEqual(mismatched.code,0,mismatched.output);
  }finally{await new Promise<void>(resolve=>responding.close(()=>resolve()));}
 }finally{await cleanup(root);}
});

test('managed stop waits for the original Web process even when its control record disappears',{timeout:30_000},async()=>{
 const root=await fixture(),file=join(root,'.local/web/server-control.json');let stops=0;
 const state={root:join(root,'/'),pid:process.pid,token:'a'.repeat(64),port:0,origin:'http://localhost',maintenanceProtocol:1};
 const endpoint=createHttpServer((req,res)=>{
  if(req.method==='POST'&&req.url==='/stop'){stops++;unlinkSync(file);}
  res.end(JSON.stringify(state));
 });
 try{
  await new Promise<void>(resolve=>endpoint.listen(0,'127.0.0.1',resolve));state.port=(endpoint.address() as any).port;
  await writeFile(file,JSON.stringify(state));
  const result=await stopCommand(root,'--stop');
  assert.equal(stops,1,result.output);assert.notEqual(result.code,0,result.output);assert.match(result.output,/exit|longer|still running/i);
 }finally{await new Promise<void>(resolve=>endpoint.close(()=>resolve()));await cleanup(root);}
});

test('a portable update can identify its new worker and an expired launch cannot start another',async()=>{
 const root=await fixture(),lock=join(root,'.local/update-lock.json');
 const id='c50a8ccd-2a95-4f34-803d-8869dddbdd02';
 const env={...process.env,CODEX_WEB_UPDATE_TOKEN:'test-owner',CODEX_WEB_UPDATE_LAUNCH_ID:id};
 const args=[join(root,'scripts/server-control.ts'),'--worker','--portable'];
 let worker:ReturnType<typeof spawn>|undefined;
 try{
  const receipt=join(root,'.local/updates','launch-'+id+'.pid');
  await mkdir(join(root,'.local/updates'),{recursive:true});
  await writeFile(lock,JSON.stringify({pid:process.pid,token:env.CODEX_WEB_UPDATE_TOKEN}));
  worker=spawn(process.execPath,args,{cwd:root,env,windowsHide:true});worker.stdout?.resume();worker.stderr?.resume();
  const state=await ready(root);assert.equal(state.pid,worker.pid);assert.equal(state.updateLaunchId,id);
  assert.equal(Number(await readFile(receipt,'utf8')),worker.pid);
  const exit=new Promise(resolve=>worker!.once('close',resolve));
  const fingerprint=createHash('sha256').update(JSON.stringify([root,state.port,state.pid,state.token,id])).digest('hex');
  const stopped=await stopCommand(root,'--stop',{...process.env,CODEX_WEB_EXPECTED_INSTANCE:fingerprint});
  assert.equal(stopped.code,0,stopped.output);assert.equal(await exit,0);
  await rm(lock);
  await writeFile(join(root,'src/server/main.ts'),"export async function startServer(){throw Error('fixture reached startup');}");
  const stale=spawnSync(process.execPath,args,{cwd:root,env,windowsHide:true,encoding:'utf8',timeout:5000});
  assert.notEqual(stale.status,0);assert.match(stale.stderr,/update.*(expired|active|owner)|lock/i);
  await writeFile(receipt,'0');await writeFile(lock,JSON.stringify({pid:process.pid,token:env.CODEX_WEB_UPDATE_TOKEN}));
  const cancelled=spawnSync(process.execPath,args,{cwd:root,env,windowsHide:true,encoding:'utf8',timeout:5000});
  assert.notEqual(cancelled.status,0);assert.match(cancelled.stderr,/cancel|claimed/i);assert.equal((await readFile(receipt,'utf8')).trim(),'0');
 }finally{await cleanup(root,worker);}
});

test('ordinary, idle and scoped stop reject a replacement after the restart precheck',async()=>{
 const root=await fixture(),file=join(root,'.local/web/server-control.json'),request=join(root,'request.json');
 const live={root:join(root,'/'),pid:process.pid,token:'b'.repeat(64),port:0,origin:'http://localhost'};
 let posts=0;
 const endpoint=createHttpServer((req,res)=>{
  if(req.method==='POST'){posts++;writeFileSync(file,JSON.stringify({...live,token:'c'.repeat(64)}));}
  res.end(JSON.stringify(live));
 });
 try{
  await new Promise<void>(resolve=>endpoint.listen(0,'127.0.0.1',resolve));live.port=(endpoint.address() as any).port;
  const oldFingerprint=createHash('sha256').update(JSON.stringify([root,live.port,live.pid,'a'.repeat(64),null])).digest('hex');
  const env={...process.env,CODEX_WEB_EXPECTED_INSTANCE:oldFingerprint};
  await writeFile(request,JSON.stringify({forceScope:{epoch:'approved',sessions:[]}}));
  for(const args of [['--stop'],['--stop-if-idle'],['--stop-for-restart',request]]){
   await writeFile(file,JSON.stringify(live));
   const result=await stopCommand(root,args,env);
   assert.equal(posts,0,result.output);assert.notEqual(result.code,0,result.output);assert.match(result.output,/identity changed/i);
  }
  await rm(file);
  const absent=await stopCommand(root,'--stop',env);assert.notEqual(absent.code,0,absent.output);
 }finally{await new Promise<void>(resolve=>endpoint.close(()=>resolve()));await cleanup(root);}
});

test('private force restart passes only the authenticated confirmed scope to the owned runtime',{timeout:10_000},async()=>{
 const root=await fixture();
 await writeFile(join(root,'src/server/main.ts'),`export async function startServer(){return {maintenance:{async beginMaintenance(scope){if(scope?.epoch!=='approved'||scope.sessions?.[0]?.turnId!=='approved-turn')throw Error('scope changed');}},async close(){}};}`);
 const worker=run(root);
 try{
  const state=await ready(root),url='http://127.0.0.1:'+state.port,headers={Authorization:'Bearer '+state.token,'Content-Type':'application/json',Connection:'close'};
  assert.equal((await fetch(url+'/stop-restart',{method:'POST',body:'{}'})).status,403);
  assert.equal((await fetch(url+'/stop-restart',{method:'POST',headers,body:JSON.stringify({epoch:'changed',sessions:[]})})).status,409);
  assert.equal(worker.child.exitCode,null);
  const stopped=await fetch(url+'/stop-restart',{method:'POST',headers,body:JSON.stringify({epoch:'approved',sessions:[{threadId:'fixture-task',turnId:'approved-turn'}]})});
  assert.equal(stopped.status,200);assert.equal(await worker.done,0);
 }finally{await cleanup(root,worker.child);}
});
test('authorized forced shutdown continues after its control client disconnects during preparation',{timeout:10_000},async()=>{
 const root=await fixture();
 await writeFile(join(root,'src/server/main.ts'),`import {writeFile,readFile} from 'node:fs/promises';import {setTimeout as delay} from 'node:timers/promises';export async function startServer(){return {maintenance:{async beginMaintenance(){await writeFile('preparing','yes');while(!await readFile('finish-prepare').catch(()=>null))await delay(10);}},async close(){}};}`);
 const worker=run(root);let client:ReturnType<typeof connect>|undefined;
 try{
  const state=await ready(root),body=JSON.stringify({epoch:'approved',sessions:[]});
  client=connect(state.port,'127.0.0.1');await new Promise<void>(resolve=>client!.once('connect',resolve));
  client.write(`POST /stop-restart HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${state.token}\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
  for(let i=0;i<200&&!await stat(join(root,'preparing')).catch(()=>null);i++)await delay(10);
  await stat(join(root,'preparing'));
  const closed=new Promise<void>(resolve=>client!.once('close',()=>resolve()));client.destroy();await closed;await delay(50);
  await writeFile(join(root,'finish-prepare'),'yes');
  assert.equal(await Promise.race([worker.done,delay(2000).then(()=> 'still-running')]),0);
  const events=await records(root);assert.equal(events.filter(v=>v.event==='shutdown_begin').length,1);
  assert.equal(events.find(v=>v.event==='shutdown_end')?.reason,'control_stop_restart');
 }finally{client?.destroy();await cleanup(root,worker.child);}
});
async function ready(root:string){
 for(let i=0;i<200;i++){const value=await readFile(join(root,'.local/web/server-control.json'),'utf8').then(JSON.parse,()=>null);if(value)return value;await delay(15);}
 throw Error('Fixture did not become ready');
}
async function stop(state:any){return fetch(`http://127.0.0.1:${state.port}/stop`,{method:'POST',headers:{Authorization:`Bearer ${state.token}`,Connection:'close'}});}
async function cleanup(root:string,child?:ReturnType<typeof spawn>){
 if(child&&child.exitCode===null&&child.signalCode===null){
  const closed=new Promise(resolve=>child.once('close',resolve));child.kill('SIGKILL');await closed;
 }
 await rm(root,{recursive:true,force:true});
}

for(const diagnostics of [false,true])test(`worker records authenticated normal shutdown with diagnostics ${diagnostics}`,{timeout:10_000},async()=>{
 const root=await fixture(),worker=run(root,...(diagnostics?['--diagnostics']:[]));
 try{
  const state=await ready(root),url=`http://127.0.0.1:${state.port}`;
  assert.equal((await fetch(url+'/stop',{method:'POST'})).status,403);
  assert.equal((await records(root)).some(v=>v.event==='control_stop'),false);
  assert.equal((await stop(state)).status,200);assert.equal(await worker.done,0);
  const events=await records(root);assert.deepEqual(events.map(v=>v.event),['startup','ready','control_stop','shutdown_begin','shutdown_end','exit']);
  assert.equal(events[0].diagnosticsEnabled,diagnostics);assert.equal(events.at(-1).exitCode,0);
  assert.equal(events[1].controlPort,state.port);assert.equal(events[1].port,JSON.parse(await readFile(join(root,'.local/web/config.json'),'utf8')).port);
  assert.ok(events.every(v=>v.pid===worker.child.pid&&Number.isInteger(v.parentPid)));
  assert.equal(events[2].reason,'control_stop');assert.equal(events[3].reason,'control_stop');
  assert.doesNotMatch(JSON.stringify(events),new RegExp(state.token));
 }finally{await cleanup(root,worker.child);}
});

test('close failure records failure and preserves exit 1 and control cleanup',{timeout:10_000},async()=>{
 const root=await fixture('/*close-failure*/'),worker=run(root);
 try{const state=await ready(root);await stop(state);assert.equal(await worker.done,1);const events=await records(root);assert.deepEqual(events.map(v=>v.event),['startup','ready','control_stop','shutdown_begin','shutdown_failure','exit']);assert.match(events[4].message,/close sentinel/);assert.equal(events.at(-1).exitCode,1);await assert.rejects(readFile(join(root,'.local/web/server-control.json')),{code:'ENOENT'});}finally{await cleanup(root,worker.child);}
});

test('startup failure retains bounded redacted error fields without expanding private properties',{timeout:10_000},async()=>{
 const root=await fixture(`throw Object.assign(Error('startup sentinel token=SECRET_TOKEN Bearer SECRET_BEARER cookie=SECRET_COOKIE credentials=SECRET_CREDS https://user:SECRET_PASSWORD@example.test/ '+ 'x'.repeat(20000)),{code:'E_STARTUP',config:'PRIVATE_CONFIG',request:{body:'PRIVATE_BODY'},token:'PRIVATE_TOKEN'});`),worker=run(root);
 try{assert.equal(await worker.done,1);const events=await records(root);assert.deepEqual(events.map(v=>v.event),['startup','startup_failure','exit']);const error=events[1];assert.equal(error.code,'E_STARTUP');assert.match(error.message,/startup sentinel/);assert.match(error.stack,/startServer/);assert.ok(error.message.length<=2048&&error.stack.length<=8192);assert.doesNotMatch(JSON.stringify(events),/SECRET_|PRIVATE_/);assert.equal(error.config,undefined);assert.equal(error.request,undefined);assert.equal(error.token,undefined);assert.equal(events.at(-1).exitCode,1);}finally{await cleanup(root,worker.child);}
});

for(const mode of ['exception','rejection'])test(`default fatal ${mode} writes synchronous evidence and a sanitized crash report before exiting 1`,{timeout:10_000},async()=>{
 const root=await fixture(`setTimeout(()=>{${mode==='exception'?"throw Error('fatal sentinel token=SECRET_FATAL');":"void Promise.reject(Error('fatal sentinel token=SECRET_FATAL'));"}},60);`),worker=run(root);
 try{
  assert.equal(await worker.done,1);const events=await records(root),fatal=events.find(v=>v.event==='fatal');assert.ok(fatal,'fatal record must survive immediate process termination');assert.equal(fatal.origin,mode==='exception'?'uncaughtException':'unhandledRejection');assert.match(fatal.message,/fatal sentinel/);assert.match(fatal.stack,/main.ts/);assert.doesNotMatch(JSON.stringify(events),/SECRET_FATAL/);assert.equal(events.at(-1).exitCode,1);assert.match(worker.stderr(),/fatal sentinel/,'Node retains its default fatal error output');
  const reports=await crashReports(root);assert.equal(reports.length,1);assert.match(reports[0].name,/^report\..+\.json$/);
  const report=JSON.parse(reports[0].text);assert.equal(report.header.processId,worker.child.pid);assert.equal(Object.keys(report.environmentVariables??{}).length,0);assert.equal((report.header.networkInterfaces??[]).length,0);
  assert.equal(reports[0].text.includes('SECRET_REPORT_ENV'),false,'report must exclude environment secrets');assert.equal(reports[0].text.includes('SECRET_FATAL'),false,'report must redact the JS error');
  assert.equal(JSON.stringify(report.javascriptStack).includes('fatal sentinel'),true,'report retains the safe error stack');
 }finally{await cleanup(root,worker.child);}
});

test('native heap exhaustion writes a private crash report without diagnostics',{timeout:15_000},async()=>{
 const root=await fixture();
 try{
  const entry=join(root,'oom.mjs');
  await writeFile(entry,`import {Lifecycle} from './src/server/lifecycle.ts';new Lifecycle(${JSON.stringify(join(root,'.local/web'))});const kept=[];for(;;)kept.push(new Array(10000).fill(1));`);
  const result=spawnSync(process.execPath,[...reportArgs,'--max-old-space-size=32',entry],{cwd:root,windowsHide:true,encoding:'utf8',timeout:10_000,env:{...process.env,CRASH_REPORT_TEST_SECRET:'SECRET_REPORT_ENV'}});
  assert.equal(result.error,undefined);assert.notEqual(result.status,0);assert.equal(/heap out of memory|Allocation failed/i.test(result.stderr),true,'fixture must reach native OOM');
  const reports=await crashReports(root);assert.equal(reports.length,1);const report=JSON.parse(reports[0].text);
  assert.equal(['OOMError','FatalError'].includes(report.header.trigger),true);assert.equal(reports[0].text.includes('SECRET_REPORT_ENV'),false,'native report must exclude environment secrets');assert.equal(Object.keys(report.environmentVariables??{}).length,0);assert.equal((report.header.networkInterfaces??[]).length,0);
 }finally{await cleanup(root);}
});

test('native crash reports stay disabled without effective startup privacy flags',{timeout:10_000},async()=>{
 const root=await fixture();
 try{
  const entry=join(root,'report-config.mjs');await writeFile(entry,`import {Lifecycle} from './src/server/lifecycle.ts';new Lifecycle(${JSON.stringify(join(root,'.local/web'))});console.log(JSON.stringify({native:process.report.reportOnFatalError,env:process.report.excludeEnv,network:process.report.excludeNetwork}));`);
  for(const args of [[],[...reportArgs,'--no-report-exclude-env']]){
   const result=spawnSync(process.execPath,[...args,entry],{cwd:root,windowsHide:true,encoding:'utf8',timeout:5000});assert.equal(result.status,0);assert.deepEqual(JSON.parse(result.stdout),{native:false,env:true,network:true});
  }
 }finally{await cleanup(root);}
});

test('startup retains the newest five crash reports and preserves unrelated entries',{timeout:10_000},async()=>{
 const root=await fixture(),directory=join(root,'.local/web/crash-reports');let worker:ReturnType<typeof run>|undefined;
 try{
  await mkdir(directory,{recursive:true});
  for(let index=0;index<7;index++){const file=join(directory,`report.${index}.json`);await writeFile(file,'{}');await utimes(file,index+1,index+1);}
  await writeFile(join(directory,'keep.txt'),'keep');await mkdir(join(directory,'report-directory.json'));
  worker=run(root);const state=await ready(root);await stop(state);assert.equal(await worker.done,0);
  const names=await readdir(directory);assert.deepEqual(names.filter(name=>/^report\./.test(name)).sort(),['report.2.json','report.3.json','report.4.json','report.5.json','report.6.json']);
  assert.equal(await readFile(join(directory,'keep.txt'),'utf8'),'keep');assert.equal((await stat(join(directory,'report-directory.json'))).isDirectory(),true);
 }finally{await cleanup(root,worker?.child);}
});

test('unwritable lifecycle log preserves normal shutdown and default fatal outcome',{timeout:10_000},async()=>{
 for(const body of ['',`setTimeout(()=>{throw Error('unwritable fatal');},60);`]){
  const root=await fixture(body);await mkdir(join(root,'.local/web/lifecycle.jsonl'));const worker=run(root);
  try{if(!body)await stop(await ready(root));assert.equal(await worker.done,body?1:0);if(body)assert.match(worker.stderr(),/unwritable fatal/);}finally{await cleanup(root,worker.child);}
 }
});

test('lifecycle records rotate at one MiB with one backup',{timeout:10_000},async()=>{
 const root=await fixture(`throw Error('rotation sentinel');`);
 try{
  const previous=JSON.stringify({event:'old',padding:'x'.repeat(1048576)})+'\n';
  for(let i=0;i<2;i++){await writeFile(join(root,'.local/web/lifecycle.jsonl'),previous);const worker=run(root);assert.equal(await worker.done,1);assert.ok((await records(root)).some(v=>v.event==='startup_failure'));assert.equal((await stat(join(root,'.local/web/lifecycle.jsonl.1'))).size,Buffer.byteLength(previous));assert.ok((await stat(join(root,'.local/web/lifecycle.jsonl'))).size<1048576);}
  await assert.rejects(stat(join(root,'.local/web/lifecycle.jsonl.2')),{code:'ENOENT'});
 }finally{await cleanup(root);}
});

test('worker signal shutdown is idempotent and records signal reason',{timeout:10_000},async()=>{
 const root=await fixture(`setTimeout(()=>{process.emit('SIGTERM');process.emit('SIGTERM');},100);`),worker=run(root);
 try{assert.equal(await worker.done,0);const events=await records(root);assert.equal(events.filter(v=>v.event==='signal').length,2);assert.equal(events.filter(v=>v.event==='shutdown_begin').length,1);assert.equal(events.find(v=>v.event==='shutdown_end').reason,'SIGTERM');assert.equal(events.at(-1).exitCode,0);}finally{await cleanup(root,worker.child);}
});

for(const mode of ['normal','startup-failure','close-failure','listen-close-failure'])test(`direct server entry records ${mode} without diagnostics`,{timeout:10_000},async()=>{
 const root=await fixture();
 try{
  await mkdir(join(root,'src/adapters/codex'),{recursive:true});
  await copyFile(new URL('../src/server/main.ts',import.meta.url),join(root,'src/server/main.ts'));
  await writeFile(join(root,'src/server/app.ts'),`import {createServer} from 'node:http';import {Maintenance} from './maintenance.ts';export async function buildServer(){${mode==='startup-failure'?"throw Error('direct startup sentinel');":''}const server=createServer((req,res)=>res.end('fixture'));return {addHook(){},maintenance:new Maintenance(),async listen(options){${mode==='listen-close-failure'?"throw Error('listen original sentinel');":''}await new Promise(resolve=>server.listen(options.port,options.host,resolve));setTimeout(()=>process.emit('SIGTERM'),60);},async close(){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));${mode.includes('close-failure')?"throw Error('direct close sentinel');":''}}};}`);
  await writeFile(join(root,'src/adapters/codex/registration.ts'),`export const openCodexAdapter=()=>({reason:'fixture has no CLI'});`);
  await writeFile(join(root,'src/projects.ts'),`export class Projects{}`);
  await writeFile(join(root,'src/server/diagnostics.ts'),`export class Diagnostics{close(){}record(){}attach(){}}`);
  await writeFile(join(root,'src/server/restart.ts'),`export const webRestart=()=>undefined;`);
  const config=JSON.parse(await readFile(join(root,'.local/web/config.json'),'utf8'));
  const result=spawnSync(process.execPath,[join(root,'src/server/main.ts')],{cwd:root,env:{...process.env,WEB_DATA_DIR:join(root,'.local/web'),WORK_ROOT:root,PORT:String(config.port),WEB_ORIGIN:config.origin},encoding:'utf8',windowsHide:true,timeout:5000});
  assert.equal(result.status,mode==='normal'?0:1,result.stderr);
  const events=await records(root);assert.equal(events[0]?.event,'startup');assert.equal(events[0].reason,'server_start');
  if(mode==='startup-failure'){assert.match(events.find(v=>v.event==='startup_failure')?.message??'',/direct startup sentinel/);}
  else if(mode==='listen-close-failure'){assert.match(events.find(v=>v.reason==='listen_failed')?.message??'',/listen original sentinel/);assert.ok(events.some(v=>v.message?.includes('direct close sentinel')));}
  else {assert.ok(events.some(v=>v.event==='ready'));assert.equal(events.find(v=>v.event==='signal')?.signal,'SIGTERM');assert.ok(events.some(v=>v.event==='shutdown_begin'));assert.ok(events.some(v=>v.event===(mode==='normal'?'shutdown_end':'shutdown_failure')));}
  assert.equal(events.at(-1).event,'exit');assert.equal(events.at(-1).exitCode,mode==='normal'?0:1);
 }finally{await cleanup(root);}
});

test('controller startup failure is recorded before throwing close cleanup replaces it',{timeout:10_000},async()=>{
 const root=await fixture('/*close-failure*/');await mkdir(join(root,'.local/web/server-control.json'));const worker=run(root);
 try{assert.equal(await worker.done,1);const events=await records(root),original=events.find(v=>v.reason==='control_startup_failed');assert.ok(original,'original record publication failure must survive failing cleanup');assert.ok(original.code);assert.ok(events.some(v=>v.message?.includes('close sentinel')));assert.equal(events.at(-1).exitCode,1);}finally{await cleanup(root,worker.child);}
});

test('managed real server signal close failure completes controller finally-cleanup before exit',{timeout:10_000},async()=>{
 const root=await fixture();let worker:ReturnType<typeof run>|undefined;
 try{
  await mkdir(join(root,'src/adapters/codex'),{recursive:true});
  await copyFile(new URL('../src/server/main.ts',import.meta.url),join(root,'src/server/main.ts'));
  await writeFile(join(root,'src/server/app.ts'),`import {createServer} from 'node:http';import {Maintenance} from './maintenance.ts';export async function buildServer(){const server=createServer((req,res)=>res.end('fixture'));let closing;return {addHook(){},maintenance:new Maintenance(),async listen(options){await new Promise(resolve=>server.listen(options.port,options.host,resolve));setTimeout(()=>process.emit('SIGTERM'),100);},close(){return closing??=(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));throw Error('managed signal close sentinel');})();}};}`);
  await writeFile(join(root,'src/adapters/codex/registration.ts'),`export const openCodexAdapter=()=>({reason:'fixture has no CLI'});`);
  await writeFile(join(root,'src/projects.ts'),`export class Projects{}`);
  await writeFile(join(root,'src/server/diagnostics.ts'),`export class Diagnostics{close(){}record(){}attach(){}}`);
  await writeFile(join(root,'src/server/restart.ts'),`export const webRestart=()=>undefined;`);
  worker=run(root);const state=await ready(root);assert.equal(await worker.done,1);
  await assert.rejects(readFile(join(root,'.local/web/server-control.json')),{code:'ENOENT'},'managed shutdown must finish its ownership cleanup even when Web close throws');
  await assert.rejects(fetch(`http://127.0.0.1:${state.port}/status`));
  const events=await records(root);assert.ok(events.some(v=>v.event==='shutdown_failure'));assert.equal(events.at(-1).exitCode,1);
 }finally{await cleanup(root,worker?.child);}
});

test('Windows hidden host records actual Node exit and logging errors preserve that code',{skip:process.platform!=='win32',timeout:30_000},async()=>{
 const root=await fixture();
 try{
  await writeFile(join(root,'scripts/server-control.ts'),`console.log('host fixture');process.exitCode=23;`);
  for(const shell of [join(process.env.SystemRoot!,'System32/WindowsPowerShell/v1.0/powershell.exe'),'pwsh.exe']){
   const args=['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',join(root,'scripts/windows/background-host.ps1'),'-NodePath',process.execPath,'-Worker'];
   await writeFile(join(root,'.local/web/server.log'),'x'.repeat(1048576));
   const result=spawnSync(shell,args,{encoding:'utf8',windowsHide:true,timeout:10000});assert.equal(result.status,23,result.stderr);
   const events=(await readFile(join(root,'.local/web/server.log'),'utf8')).trim().split('\n').flatMap(line=>{try{return [JSON.parse(line.replace(/^\uFEFF/,''))];}catch{return [];}});
   assert.deepEqual(events.map(v=>v.event),['host_start','host_end']);assert.equal(events[1].exitCode,23);assert.equal(events[1].reason,'node_exit');assert.ok(Number.isInteger(events[0].pid)&&Number.isInteger(events[0].parentPid));
   assert.equal((await stat(join(root,'.local/web/server.log.1'))).size,1048576);
   await rm(join(root,'.local/web/server.log'));await mkdir(join(root,'.local/web/server.log'));
   assert.equal(spawnSync(shell,args,{encoding:'utf8',windowsHide:true,timeout:10000}).status,23,'logging failure must not replace Node exit');
   await rm(join(root,'.local/web/server.log'),{recursive:true});
  }
  const missing=spawnSync('pwsh.exe',['-NoProfile','-NonInteractive','-File',join(root,'scripts/windows/background-host.ps1'),'-NodePath',join(root,'missing-node.exe'),'-Worker'],{encoding:'utf8',windowsHide:true,timeout:10000});assert.equal(missing.status,0,'preserve existing null-LASTEXITCODE launch behavior');
  assert.match(await readFile(join(root,'.local/web/server.log'),'utf8'),/"event":"host_error"/);
 }finally{await cleanup(root);}
});
