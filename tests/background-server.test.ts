import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, copyFile, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { launchPreference } from '../scripts/portable.ts';
import {setTimeout as delay} from 'node:timers/promises';

test('managed worker close failure releases HTTP, control and its record while preserving the error', {timeout:10_000},async()=>{
 const root=await mkdtemp(join(tmpdir(),'codex close failure '));let worker:ReturnType<typeof spawn>|undefined;
 try{
  for(const dir of ['scripts','src/server','.local/web'])await mkdir(join(root,dir),{recursive:true});
  await copyFile(new URL('../scripts/server-control.ts',import.meta.url),join(root,'scripts/server-control.ts'));
  await copyFile(new URL('../scripts/managed-instance.ts',import.meta.url),join(root,'scripts/managed-instance.ts'));
  await copyFile(new URL('../src/server/lifecycle.ts',import.meta.url),join(root,'src/server/lifecycle.ts'));
  await writeFile(join(root,'src/server/main.ts'),`import {createServer} from 'node:http';import {writeFile} from 'node:fs/promises';export async function startServer(){const server=createServer((req,res)=>res.end('fixture'));await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));await writeFile(new URL('../../.local/web/fixture-port.json',import.meta.url),JSON.stringify(server.address().port));return {maintenance:{beginMaintenance:async()=>{}},close:async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));throw Error('native-close-failure');}};}`);
  worker=spawn(process.execPath,[join(root,'scripts/server-control.ts'),'--worker'],{cwd:root,windowsHide:true});
  let stderr='';worker.stderr!.on('data',chunk=>stderr+=chunk);const exited=Promise.withResolvers<number|null>();worker.once('close',code=>exited.resolve(code));
  const record=join(root,'.local/web/server-control.json');let state:any;
  for(let attempt=0;attempt<100&&!state;attempt++){state=await readFile(record,'utf8').then(JSON.parse,()=>null);if(!state)await delay(20);}
  assert.ok(state,'isolated worker must publish its control identity');
  const port=JSON.parse(await readFile(join(root,'.local/web/fixture-port.json'),'utf8')),web=`http://127.0.0.1:${port}`,control=`http://127.0.0.1:${state.port}`;
  assert.equal((await fetch(web)).status,200);
  assert.equal((await fetch(control+'/stop-idle',{method:'POST',headers:{Authorization:`Bearer ${state.token}`,Connection:'close'}})).status,200);
  const result=await Promise.race([exited.promise.then(code=>({exited:true,code})),delay(1500).then(()=>({exited:false,code:null}))]);
  const webListening=await fetch(web).then(()=>true,()=>false),controlListening=await fetch(control+'/status',{headers:{Authorization:`Bearer ${state.token}`}}).then(()=>true,()=>false),recordPresent=await readFile(record,'utf8').then(()=>true,()=>false);
  console.log('isolated close failure evidence',JSON.stringify({webListening,controlListening,recordPresent,...result,stderr}));
  assert.equal(webListening,false);assert.equal(controlListening,false);assert.equal(recordPresent,false);assert.equal(result.exited,true,'worker must exit without waiting for the stop-controller polling deadline');assert.equal(result.code,1);assert.match(stderr,/native-close-failure/);
 }finally{if(worker&&worker.exitCode===null&&worker.signalCode===null){worker.kill();await new Promise<void>(resolve=>worker!.once('close',()=>resolve()));}await rm(root,{recursive:true,force:true});}
});

test('portable remembers explicit launch preference and never changes unattended defaults',async()=>{
  assert.equal(await launchPreference({}),false);
  assert.equal(await launchPreference({background:true}),true);
  const answers=['invalid','n'];
  const terminal={question:async()=>answers.shift()!};
  assert.equal(await launchPreference({},terminal),false);
  assert.equal(await launchPreference({background:false},{question:async()=>''},true),true);
});

test('portable forwards diagnostics and keeps optional Tailscale setup separate from server start',async()=>{
  const root=await mkdtemp(join(tmpdir(),'codex portable diagnostics '));
  try {
    for(const dir of ['scripts','src/server','src/codex','.local/web'])await mkdir(join(root,dir),{recursive:true});
    await copyFile(new URL('../scripts/portable.ts',import.meta.url),join(root,'scripts/portable.ts'));
    await copyFile(new URL('../scripts/tailscale.ts',import.meta.url),join(root,'scripts/tailscale.ts'));
    await copyFile(new URL('../src/server/origins.ts',import.meta.url),join(root,'src/server/origins.ts'));
    await copyFile(new URL('../src/codex/executable.ts',import.meta.url),join(root,'src/codex/executable.ts'));
    await writeFile(join(root,'scripts/server-control.ts'),`export async function managedServer(){return process.env.FIXTURE_EXISTING?{diagnosticsEnabled:false}:null;} export async function runServer(...args){console.log('FORWARD:'+JSON.stringify(['foreground',...args]));} export async function startBackground(...args){console.log('FORWARD:'+JSON.stringify(['background',...args]));} export async function stopServer(){throw Error('not used');}`);
    const codexBin=join(root,process.platform==='win32'?'codex.exe':'codex');await writeFile(codexBin,'fixture');
    const probe=createServer();await new Promise<void>(resolve=>probe.listen(0,'127.0.0.1',resolve));const port=(probe.address() as any).port;await new Promise<void>(resolve=>probe.close(()=>resolve()));
    const config=JSON.stringify({port,origin:`http://localhost:${port}`,workRoot:root,codexBin,background:false});
    await writeFile(join(root,'.local/web/config.json'),config);await writeFile(join(root,'.local/web/auth.json'),'{}');
    await writeFile(join(root,'run.mjs'),`import childProcess from 'node:child_process';import {fileURLToPath} from 'node:url';childProcess.spawnSync=()=>({status:0,stdout:'codex-cli 0.160.1'});process.argv[1]=fileURLToPath(new URL('./scripts/portable.ts',import.meta.url));await import('./scripts/portable.ts');`);
    for(const mode of ['foreground','background'])for(const enabled of [false,true]){
      const result=spawnSync(process.execPath,[join(root,'run.mjs'),'--no-browser','--'+mode,...(enabled?['--diagnostics']:[])],{encoding:'utf8',windowsHide:true,timeout:10000});
      assert.equal(result.status,0,result.stderr);assert.deepEqual(JSON.parse(result.stdout.match(/FORWARD:(.*)/)![1]),[mode,true,enabled]);
      assert.equal(await readFile(join(root,'.local/web/config.json'),'utf8'),config);
    }
    const existing=spawnSync(process.execPath,[join(root,'run.mjs'),'--no-browser','--diagnostics'],{env:{...process.env,FIXTURE_EXISTING:'1'},encoding:'utf8',windowsHide:true,timeout:10000});
    assert.notEqual(existing.status,0);assert.doesNotMatch(existing.stdout,/FORWARD:/);
    const network=spawnSync(process.execPath,[join(root,'run.mjs'),'--configure-tailscale'],{encoding:'utf8',windowsHide:true,timeout:10000});
    assert.notEqual(network.status,0);assert.match(network.stderr,/交互终端/);assert.doesNotMatch(network.stdout,/FORWARD:/);
    assert.equal(await readFile(join(root,'.local/web/config.json'),'utf8'),config);
    await writeFile(join(root,'scripts/tailscale.ts'),`import {readFile,writeFile} from 'node:fs/promises';import {join} from 'node:path';export async function configureTailscale(dir,port){console.log('NETWORK:'+port);const file=join(dir,'config.json'),saved=JSON.parse(await readFile(file,'utf8'));await writeFile(file,JSON.stringify({...saved,origin:'https://fixture.tailnet.ts.net',allowedOrigins:[saved.origin]}));return 'https://fixture.tailnet.ts.net';}`);
    await writeFile(join(root,'interactive.mjs'),`import childProcess from 'node:child_process';import {Interface} from 'node:readline/promises';import {fileURLToPath} from 'node:url';childProcess.spawnSync=()=>({status:0,stdout:'codex-cli 0.160.1'});Object.defineProperty(process.stdin,'isTTY',{value:true});const answers=process.env.FIRST_CONFIG?[process.env.FIRST_CONFIG,process.env.TEST_PORT,'',process.env.NETWORK_CHOICE]:[];Interface.prototype.question=async()=>{if(!answers.length)throw Error('Unexpected question');return answers.shift();};process.argv[1]=fileURLToPath(new URL('./scripts/portable.ts',import.meta.url));await import('./scripts/portable.ts');`);
    const configured=spawnSync(process.execPath,[join(root,'interactive.mjs'),'--configure-tailscale'],{encoding:'utf8',windowsHide:true,timeout:10000});
    assert.equal(configured.status,0,configured.stderr);assert.match(configured.stdout,/NETWORK:/);assert.match(configured.stdout,/https:\/\/fixture.tailnet.ts.net/);assert.doesNotMatch(configured.stdout,/FORWARD:/);
    const configuredBytes=await readFile(join(root,'.local/web/config.json'),'utf8');
    const refused=spawnSync(process.execPath,[join(root,'interactive.mjs'),'--configure-tailscale'],{env:{...process.env,FIXTURE_EXISTING:'1'},encoding:'utf8',windowsHide:true,timeout:10000});
    assert.notEqual(refused.status,0);assert.match(refused.stderr,/Stop/);assert.doesNotMatch(refused.stdout,/NETWORK:|FORWARD:/);assert.equal(await readFile(join(root,'.local/web/config.json'),'utf8'),configuredBytes);
    const invalidBytes=JSON.stringify({...JSON.parse(configuredBytes),codexBin:join(root,'missing-cli')});
    await writeFile(join(root,'.local/web/config.json'),invalidBytes);
    const invalidWhileRunning=spawnSync(process.execPath,[join(root,'interactive.mjs'),'--configure-tailscale'],{env:{...process.env,FIXTURE_EXISTING:'1',LOCALAPPDATA:root,CODEX_INSTALL_DIR:join(root,'missing'),PATH:''},encoding:'utf8',windowsHide:true,timeout:10000});
    assert.notEqual(invalidWhileRunning.status,0);assert.match(invalidWhileRunning.stderr,/Stop/);assert.doesNotMatch(invalidWhileRunning.stdout,/NETWORK:|FORWARD:|未找到/);assert.equal(await readFile(join(root,'.local/web/config.json'),'utf8'),invalidBytes);
    for(const choice of ['','y']){
      await rm(join(root,'.local/web/config.json'));
      const first=spawnSync(process.execPath,[join(root,'interactive.mjs'),'--no-browser','--foreground'],{env:{...process.env,CODEX_INSTALL_DIR:root,FIRST_CONFIG:root,TEST_PORT:String(port),NETWORK_CHOICE:choice},encoding:'utf8',windowsHide:true,timeout:10000});
      assert.equal(first.status,0,first.stderr);assert.match(first.stdout,/FORWARD:/);
      const actual=JSON.parse(await readFile(join(root,'.local/web/config.json'),'utf8'));
      assert.equal(actual.origin,choice?'https://fixture.tailnet.ts.net':`http://localhost:${port}`);
      if(choice)assert.match(first.stdout,/NETWORK:/);else assert.doesNotMatch(first.stdout,/NETWORK:/);
    }
  } finally {await rm(root,{recursive:true,force:true});}
});

test('background startup survives launcher exit, authenticates control, reuses and stops only its instance', { timeout: 45000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "codex background 'space "));
  const run = (...args: string[]) => new Promise<{code:number|null;output:string}>(resolve => {
    const child = spawn(process.execPath, [join(root,'scripts/server-control.ts'), ...args], { cwd: root, windowsHide: true });
    let output=''; child.stdout.on('data', chunk=>output+=chunk); child.stderr.on('data',chunk=>output+=chunk);
    child.on('close',code=>resolve({code,output}));
  });
  let port=0;
  const occupied=createServer();
  await new Promise<void>(resolve=>occupied.listen(0,'127.0.0.1',resolve));
  port=(occupied.address() as any).port;
  await new Promise<void>(resolve=>occupied.close(()=>resolve()));
  try {
    await mkdir(join(root,'scripts'),{recursive:true}); await mkdir(join(root,'src/server'),{recursive:true}); await mkdir(join(root,'.local/web'),{recursive:true});
    await copyFile(new URL('../scripts/server-control.ts',import.meta.url),join(root,'scripts/server-control.ts'));
    await copyFile(new URL('../scripts/managed-instance.ts',import.meta.url),join(root,'scripts/managed-instance.ts'));
    await copyFile(new URL('../src/server/lifecycle.ts',import.meta.url),join(root,'src/server/lifecycle.ts'));
    await copyFile(new URL('../src/server/maintenance.ts',import.meta.url),join(root,'src/server/maintenance.ts'));
    await mkdir(join(root,'scripts/windows'),{recursive:true});
    await copyFile(new URL('../scripts/windows/background-host.ps1',import.meta.url),join(root,'scripts/windows/background-host.ps1'));
    await writeFile(join(root,'.local/web/config.json'),JSON.stringify({origin:`http://localhost:${port}`}));
    await writeFile(join(root,'src/server/main.ts'),`import {createServer} from 'node:http';
import {existsSync,readFileSync} from 'node:fs';
import {Maintenance} from './maintenance.ts';
export async function startServer(diagnosticsEnabled=false){
  const busy=new URL('../../busy',import.meta.url),nativeBusy=new URL('../../nativebusy',import.meta.url);
  const maintenance=new Maintenance({
    async inspectRestart(){
      if(existsSync(nativeBusy))throw Object.assign(Error('native busy'),{code:'RUNTIME_UNAVAILABLE',inspection:{issues:[{threadId:'fixture-system-error',stage:'thread/turns/list',message:'Native systemError has not been verified as terminal and owned; token=FAKE_CONTROL_SECRET'}]},private:'FAKE_PRIVATE_MUST_NOT_APPEAR'});
      return {checkedAt:'',complete:true,sessions:[],blockers:[],issues:[],canRestart:true,canForce:false,version:'idle'};
    },
    async prepareRestart(){},async authorizeRestart(){},
  });
  maintenance.register(()=>existsSync(busy)&&readFileSync(busy,'utf8')==='active'?[{source:'antigravity',operationId:'isolated-task',kind:'input'}]:[]);
  const app=createServer((req,res)=>res.end(diagnosticsEnabled?'diagnostics':'fixture'));
  await new Promise((resolve,reject)=>{app.once('error',reject);app.listen(${port},'127.0.0.1',resolve)});
  return {maintenance,close:()=>new Promise(resolve=>{app.closeAllConnections();app.close(resolve)})};
}`);
    const starts=await Promise.all([run('--background'),run('--background')]);
    for(const start of starts) assert.equal(start.code,0,start.output);
    const state=JSON.parse(await readFile(join(root,'.local/web/server-control.json'),'utf8'));
    assert.equal(await (await fetch(`http://127.0.0.1:${port}`)).text(),'fixture');
    const forbidden=await fetch(`http://127.0.0.1:${state.port}/stop`,{method:'POST'}); assert.equal(forbidden.status,403);
    const crossOrigin=await fetch(`http://127.0.0.1:${state.port}/stop`,{method:'POST',headers:{Authorization:`Bearer ${state.token}`,Origin:'https://example.invalid'}}); assert.equal(crossOrigin.status,403);
    await writeFile(join(root,'.local/web/server-control.json'),JSON.stringify({...state,token:'0'.repeat(64)}));
    const unverified=await run('--stop');assert.notEqual(unverified.code,0,unverified.output);assert.match(unverified.output,/identity|verify|403/i);
    assert.equal((await fetch(`http://127.0.0.1:${port}`)).status,200,'stale identity cannot stop live server');
    await writeFile(join(root,'.local/web/server-control.json'),JSON.stringify(state));
    const again=await run('--background'); assert.equal(again.code,0,again.output); assert.match(again.output,/Already running/);
    const same=JSON.parse(await readFile(join(root,'.local/web/server-control.json'),'utf8')); assert.equal(same.token,state.token);
    const status=await run('--status'); assert.match(status.output,/Running:/);
    await writeFile(join(root,'busy'),'active');
    const refused=await run('--stop-if-idle'); assert.notEqual(refused.code,0,refused.output);
    assert.match(refused.output,/活动任务/);
    const stopRefused=await run('--stop'); assert.notEqual(stopRefused.code,0,stopRefused.output);
    assert.match(stopRefused.output,/活动任务/);
    const prepareRefused=await fetch(`http://127.0.0.1:${state.port}/prepare-update`,{method:'POST',headers:{Authorization:`Bearer ${state.token}`}});
    assert.equal(prepareRefused.status,409);assert.match(await prepareRefused.text(),/RUNTIME_THREAD_BUSY/);
    assert.equal((await fetch(`http://127.0.0.1:${port}`)).status,200,'new activity cancels delayed restart');
    assert.equal(JSON.parse(await readFile(join(root,'.local/web/server-control.json'),'utf8')).pid,state.pid);
    await writeFile(join(root,'busy'),'completed');
    await writeFile(join(root,'nativebusy'),'native task');
    const nativeResponse=await fetch(`http://127.0.0.1:${state.port}/stop-idle`,{method:'POST',headers:{Authorization:`Bearer ${state.token}`}}),nativeError=await nativeResponse.json() as any;
    assert.equal(nativeResponse.status,409);assert.equal(nativeError.code,'RUNTIME_UNAVAILABLE');assert.ok(nativeError.error.length<=1000);
    const nativeRefused=await run('--stop-if-idle');assert.notEqual(nativeRefused.code,0,'native busy must never fall back to the older local check');
    assert.match(nativeRefused.output,/native busy.*fixture-system-error.*thread\/turns\/list.*Native systemError/);
    assert.doesNotMatch(nativeRefused.output,/FAKE_CONTROL_SECRET|FAKE_PRIVATE_MUST_NOT_APPEAR/);
    assert.equal(JSON.parse(await readFile(join(root,'.local/web/server-control.json'),'utf8')).pid,state.pid,'refusal must preserve the worker');
    assert.equal((await fetch(`http://127.0.0.1:${port}`)).status,200);
    const lifecycle=await readFile(join(root,'.local/web/lifecycle.jsonl'),'utf8');
    const lifecycleEvents=lifecycle.trim().split('\n').map(line=>JSON.parse(line)),refusalEvents=lifecycleEvents.filter(event=>event.event==='control_refused');
    assert.ok(refusalEvents.some(event=>event.code==='RUNTIME_UNAVAILABLE'&&/fixture-system-error.*thread\/turns\/list.*Native systemError/.test(event.message)));
    assert.doesNotMatch(lifecycle,/FAKE_CONTROL_SECRET|FAKE_PRIVATE_MUST_NOT_APPEAR/);
    assert.ok(lifecycleEvents.filter(event=>event.pid===state.pid).every(event=>!['shutdown_begin','exit'].includes(event.event)),'refusal must not shut down or exit the owned worker');
    await rm(join(root,'nativebusy'));
    const prepared=await fetch(`http://127.0.0.1:${state.port}/prepare-update`,{method:'POST',headers:{Authorization:`Bearer ${state.token}`}});
    assert.equal(prepared.status,200);
    assert.equal((await prepared.json() as {pid:number}).pid,state.pid);
    const stop=await run('--stop'); assert.equal(stop.code,0,stop.output);
    await assert.rejects(fetch(`http://127.0.0.1:${port}`));
    assert.equal((await run('--stop')).code,0);
    const diagnosing=await run('--background','--diagnostics');assert.equal(diagnosing.code,0,diagnosing.output);
    const diagnosticState=JSON.parse(await readFile(join(root,'.local/web/server-control.json'),'utf8'));assert.equal(diagnosticState.diagnosticsEnabled,true);
    assert.notEqual(diagnosticState.pid,state.pid);
    assert.equal(await readFile(join(root,'busy'),'utf8'),'completed');
    console.log('isolated maintenance evidence',JSON.stringify({refusedPid:state.pid,task:'completed',nextPid:diagnosticState.pid}));
    assert.equal(await (await fetch(`http://127.0.0.1:${port}`)).text(),'diagnostics','flag reaches the detached server entry');
    assert.match((await run('--status')).output,/diagnostics: on/);
    assert.equal((await run('--stop')).code,0);
    assert.equal((await run('--background')).code,0);
    const normalState=JSON.parse(await readFile(join(root,'.local/web/server-control.json'),'utf8'));assert.equal(normalState.diagnosticsEnabled,false);
    assert.equal(await (await fetch(`http://127.0.0.1:${port}`)).text(),'fixture');
    const upgrade=await run('--background','--diagnostics');assert.notEqual(upgrade.code,0);assert.match(upgrade.output,/restart/i);
    assert.equal(JSON.parse(await readFile(join(root,'.local/web/server-control.json'),'utf8')).pid,normalState.pid,'diagnostics request must not restart existing service');
    assert.equal((await run('--stop')).code,0);
    const controller=join(root,'scripts/server-control.ts'),source=await readFile(controller,'utf8');
    const guardedRoutes="['/stop','/stop-idle','/stop-idle-recover'";
    assert.ok(source.includes(guardedRoutes));
    await writeFile(controller,source.replace(guardedRoutes,"['/stop','/stop-idle-recover'"));
    const withoutAlias=await run('--background');assert.equal(withoutAlias.code,0,withoutAlias.output);
    await writeFile(join(root,'busy'),'active');
    const legacyRefused=await run('--stop-if-idle');assert.notEqual(legacyRefused.code,0,'legacy server must still reject active tasks');assert.match(legacyRefused.output,/活动任务/);
    await rm(join(root,'busy'));
    const legacyStop=await run('--stop-if-idle');assert.equal(legacyStop.code,0,legacyStop.output);
    await writeFile(controller,source);
    await new Promise<void>(resolve=>occupied.listen(port,'127.0.0.1',resolve));
    const failed=await run('--background'); assert.notEqual(failed.code,0,failed.output); assert.equal(occupied.listening,true,'unrelated listener preserved');
    assert.match(failed.output,/did not become ready/);
  } finally { await run('--stop'); if(occupied.listening)await new Promise<void>(resolve=>occupied.close(()=>resolve())); await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100}); }
});
