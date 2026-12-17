import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, copyFile, writeFile, readFile, appendFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { spawnSync } from 'node:child_process';
import { instanceFingerprint } from '../scripts/managed-instance.ts';

function windowsPowerShell(){
  return join(process.env.SystemRoot!,'System32/WindowsPowerShell/v1.0/powershell.exe');
}

function fixtureInstance(root:string,options:{port?:number;diagnosticsEnabled?:boolean;maintenanceProtocol?:number}={}){
  const {port=3333,diagnosticsEnabled=false}=options;
  return {root,token:'a'.repeat(64),port,pid:process.pid,origin:'http://localhost:'+port,diagnosticsEnabled,maintenanceProtocol:options.maintenanceProtocol??1};
}

async function setupWorker(root:string){
  for(const dir of ['scripts/windows','.local/web','dist'])await mkdir(join(root,dir),{recursive:true});
  await copyFile(new URL('../scripts/windows/restart-server.ps1',import.meta.url),join(root,'scripts/windows/restart-server.ps1'));
  await copyFile(new URL('../scripts/managed-instance.ts',import.meta.url),join(root,'scripts/managed-instance.ts'));
  await writeFile(join(root,'dist/index.html'),'fixture');
  await writeFile(join(root,'scripts/windows/common.ps1'),`
$ErrorActionPreference='Stop'
$projectRoot='${root.replaceAll("'","''")}'
$nodePath='${process.execPath.replaceAll("'","''")}'
$portableArgs=@()
$env:FIXTURE_WORKER_PID=[string]$PID
function Get-CimInstance {param($ClassName,$Filter) [pscustomobject]@{CreationDate=[datetime]'2026-10-03T00:00:00Z'}}
function Get-NetTCPConnection {param($State,$LocalPort) $state=Get-Content (Join-Path $projectRoot '.local/web/state.json') -Raw | ConvertFrom-Json; if(-not $state.stopped){[pscustomobject]@{OwningProcess=$state.pid}}}
function Invoke-WebRequest {param($Uri,$Headers,[switch]$UseBasicParsing,$TimeoutSec) [pscustomobject]@{StatusCode=200}}
`);
  await writeFile(join(root,'scripts/server-control.ts'),`
import {readFileSync,writeFileSync} from 'node:fs';
import {instanceFingerprint} from './managed-instance.ts';
const file=name=>new URL('../.local/web/'+name+'.json',import.meta.url);
const write=(name,value)=>writeFileSync(file(name),JSON.stringify(value));
const args=process.argv.slice(2);
export async function managedServer(){return JSON.parse(readFileSync(file('state'),'utf8'));}
if(['--stop','--stop-if-idle','--stop-for-restart'].includes(args[0])){
  let state=await managedServer();
  if(process.env.FIXTURE_REPLACE_ON_STOP==='1'){
    state={...state,token:'b'.repeat(64)};
    write('state',state);
  }
  const expected=process.env.CODEX_WEB_EXPECTED_INSTANCE??null;
  write('stop-attempt',{args,expected});
  if(expected!==null&&expected!==instanceFingerprint(state))process.exit(8);
  if(process.env.FIXTURE_BECAME_BUSY==='1'){console.error('Fixture active work');process.exit(3);}
  if(args[0]==='--stop-for-restart'){
    const request=JSON.parse(readFileSync(args.at(-1),'utf8').replace(/^\\uFEFF/,''));
    write('received-scope',request.forceScope);
  }
  write('state',{...state,stopped:true});
}
if(args[0]==='--background'){
  write('start-attempt',{args,expected:process.env.CODEX_WEB_EXPECTED_INSTANCE??null});
  write('state',{...await managedServer(),token:'c'.repeat(64),pid:Number(process.env.FIXTURE_WORKER_PID),diagnosticsEnabled:args.includes('--diagnostics'),stopped:false,
    restartAttemptId:process.env.FIXTURE_WRONG_ATTEMPT==='1'?'e'.repeat(32):process.env.CODEX_WEB_RESTART_ATTEMPT_ID});
}
`);
  const session=spawnSync(windowsPowerShell(),['-NoProfile','-Command',`(Get-Process -Id ${process.pid}).SessionId`],{encoding:'utf8',windowsHide:true});
  assert.equal(session.status,0,session.stderr);
  return {sessionId:Number(session.stdout.trim()),oldPid:process.pid,oldStarted:'2026-10-03T00:00:00.0000000Z',port:3333};
}

async function runWorker(root:string,name:string,request:object,{checkOnly=false,inheritedIdentity=false}={}){
  const requestFile=join(root,name+'.json');
  await writeFile(requestFile,JSON.stringify(request));
  const args=['-NoProfile','-ExecutionPolicy','Bypass','-File',join(root,'scripts/windows/restart-server.ps1'),'-Worker','-RequestFile',requestFile];
  if(checkOnly)args.push('-CheckOnly');
  const env={...process.env};
  delete env.CODEX_WEB_EXPECTED_INSTANCE;
  if(inheritedIdentity)env.CODEX_WEB_EXPECTED_INSTANCE='inherited-stop-only-value';
  const run=spawnSync(windowsPowerShell(),args,{encoding:'utf8',windowsHide:true,timeout:20000,env});
  assert.ifError(run.error);
  const result=JSON.parse((await readFile(requestFile+'.result.json','utf8')).replace(/^\uFEFF/,''));
  return {run,result};
}

async function fixtureJson(root:string,name:string){
  return JSON.parse(await readFile(join(root,'.local/web',name+'.json'),'utf8'));
}

const forceScope={epoch:'approved-native',sessions:[{threadId:'approved-task',turnId:'approved-turn'}]};

test('desktop preflight rejects a legacy maintenance protocol before any stop', {skip:process.platform!=='win32'}, async()=>{
  const root=await mkdtemp(join(tmpdir(),'restart-legacy-'));
  try{
    const identity=await setupWorker(root);
    await writeFile(join(root,'.local/web/state.json'),JSON.stringify(fixtureInstance(root,{maintenanceProtocol:0})));
    const blocked=await runWorker(root,'legacy',identity,{checkOnly:true});
    assert.equal(blocked.result.status,'failed');
    assert.equal(blocked.result.stage,'precheck');
    assert.equal(blocked.result.reasonCode,'protocol');
    await assert.rejects(fixtureJson(root,'stop-attempt'),{code:'ENOENT'});
    for(const maintenanceProtocol of [1,10]){
      await writeFile(join(root,'.local/web/state.json'),JSON.stringify(fixtureInstance(root,{maintenanceProtocol})));
      const allowed=await runWorker(root,'supported',identity,{checkOnly:true});
      assert.equal(allowed.result.status,'ready');
      assert.equal(allowed.result.maintenanceProtocol,maintenanceProtocol);
    }
  }finally{await rm(root,{recursive:true,force:true});}
});

test('direct restart schedules five seconds after preflight by default and honors a delay override', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'restart-delay-'));
  const readyAt = Date.UTC(2026, 0, 1);
  try {
    await setupWorker(root);
    const instance = fixtureInstance(root);
    await writeFile(join(root, '.local/web/state.json'), JSON.stringify(instance));
    await writeFile(join(root, '.local/web/config.json'), JSON.stringify({port:instance.port}));
    // Capture the scheduled trigger without registering a Windows task or starting a worker.
    await appendFile(join(root, 'scripts/windows/common.ps1'), `
function Get-CimInstance { [pscustomobject]@{ProcessId=$PID; SessionId=1; CreationDate=[datetime]::UtcNow} }
function Invoke-CimMethod { [pscustomobject]@{Sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value} }
function New-ScheduledTaskPrincipal {}
function New-ScheduledTaskSettingsSet {}
function New-ScheduledTaskAction {}
function Register-ScheduledTask {}
function Unregister-ScheduledTask {}
function Start-ScheduledTask { '{"status":"ready"}' | Set-Content -LiteralPath "$RequestFile.result.json" }
function Get-ScheduledTask { [pscustomobject]@{State='Ready'} }
function Get-Date {
  if (-not (Test-Path -LiteralPath "$RequestFile.result.json")) { throw 'Clock read before preflight' }
  [DateTimeOffset]::FromUnixTimeMilliseconds(${readyAt}).UtcDateTime
}
function New-ScheduledTaskTrigger { param([switch]$Once, [datetime]$At) $At }
function Set-ScheduledTask { param($TaskName,$Action,[datetime]$Trigger) $Trigger.ToString('o') | Set-Content -LiteralPath (Join-Path $projectRoot 'trigger.txt') }
`);
    for (const [args, seconds] of [[[], 5], [['-DelaySeconds', '30'], 30]] as const) {
      const run = spawnSync(windowsPowerShell(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'scripts/windows/restart-server.ps1'), '-RequireIdle', '-JsonOutput', ...args], {encoding:'utf8', windowsHide:true, timeout:20000});
      assert.ifError(run.error);
      assert.equal(run.status, 0, run.stderr);
      const receipt = JSON.parse(run.stdout);
      const trigger = (await readFile(join(root, 'trigger.txt'), 'utf8')).replace(/^\uFEFF/, '').trim();
      assert.equal(Date.parse(trigger) - readyAt, seconds * 1000);
      assert.equal(receipt.scheduledAt, trigger);
    }
  } finally { await rm(root, {recursive:true, force:true}); }
});

test('diagnostic restart passes the requested flag to the new worker and preserves existing diagnostics', {skip:process.platform!=='win32'}, async()=>{
  const root=await mkdtemp(join(tmpdir(),'codex diagnostic restart '));
  try{
    const identity=await setupWorker(root);
    for(const [requested,existing,forced] of [[true,false,false],[false,true,false],[false,false,false],[false,true,true]]){
      const state=fixtureInstance(root,{diagnosticsEnabled:existing});
      const expected=instanceFingerprint(state);
      await writeFile(join(root,'.local/web/state.json'),JSON.stringify(state));
      const {run,result}=await runWorker(root,'diagnostics',{...identity,environment:{},requireIdle:true,diagnosticsEnabled:requested,...(forced?{forceScope,instanceFingerprint:expected}:{})},{inheritedIdentity:true});
      assert.equal(run.status,0,JSON.stringify({requested,existing,forced,stdout:run.stdout,stderr:run.stderr,result}));
      assert.equal(result.status,'success');
      const start=await fixtureJson(root,'start-attempt');
      assert.equal(start.args.includes('--diagnostics'),requested||existing);
      assert.equal(start.expected,null,'background startup must not inherit a shutdown identity');
      const stop=await fixtureJson(root,'stop-attempt');
      assert.equal(stop.args[0],forced?'--stop-for-restart':'--stop-if-idle');
      assert.equal(stop.expected,expected);
      if(forced)assert.deepEqual(await fixtureJson(root,'received-scope'),forceScope);
    }
  }finally{await rm(root,{recursive:true,force:true});}
});

test('worker verification binds the replacement instance to this restart attempt',{skip:process.platform!=='win32'},async()=>{
  const root=await mkdtemp(join(tmpdir(),'restart-attempt-'));
  try{
    const identity=await setupWorker(root),state=fixtureInstance(root,{maintenanceProtocol:10}),attemptId='f'.repeat(32);
    for(const wrongAttempt of [false,true]){
      await writeFile(join(root,'.local/web/state.json'),JSON.stringify(state));
      const {run,result}=await runWorker(root,'CodexWeb-Restart-'+attemptId,{...identity,environment:{FIXTURE_WRONG_ATTEMPT:wrongAttempt?'1':'0'},attemptId,maintenanceProtocol:10});
      assert.equal(run.status,wrongAttempt?1:0,run.stderr);
      assert.equal(result.stage,wrongAttempt?'verification':'verified');
      assert.equal(result.attemptId,attemptId);
      assert.equal(result.instanceAttemptId,wrongAttempt?'e'.repeat(32):attemptId);
      assert.equal(result.oldStopped,true);
      assert.notEqual(result.newPid,state.pid);
      assert.equal(result.listenerVerified,!wrongAttempt);
      assert.equal(result.httpStatus,wrongAttempt?0:200);
    }
  }finally{await rm(root,{recursive:true,force:true});}
});

test('new activity after preflight leaves the original service running',{skip:process.platform!=='win32'},async()=>{
  const root=await mkdtemp(join(tmpdir(),'restart-new-work-'));
  try{
    const identity=await setupWorker(root),state=fixtureInstance(root);
    await writeFile(join(root,'.local/web/state.json'),JSON.stringify(state));
    const request={...identity,environment:{FIXTURE_BECAME_BUSY:'1'}};
    assert.equal((await runWorker(root,'busy',request,{checkOnly:true})).result.status,'ready');
    const {run,result}=await runWorker(root,'busy',request);
    assert.equal(run.status,1,run.stderr);
    assert.equal(result.stage,'not-stopped');
    assert.equal(result.reasonCode,'activity');
    assert.deepEqual(await fixtureJson(root,'state'),state);
    await assert.rejects(fixtureJson(root,'start-attempt'),{code:'ENOENT'});
  }finally{await rm(root,{recursive:true,force:true});}
});

test('restart worker refuses a replacement after preflight and at each stop command boundary',{skip:process.platform!=='win32'},async()=>{
  const root=await mkdtemp(join(tmpdir(),'codex restart replacement '));
  try{
    const identity=await setupWorker(root),original=fixtureInstance(root),replacement={...original,token:'b'.repeat(64)};
    const request={...identity,instanceFingerprint:instanceFingerprint(original),environment:{}};
    const stateFile=join(root,'.local/web/state.json');
    await writeFile(stateFile,JSON.stringify(original));
    const preflight=await runWorker(root,'changed-after-preflight',request,{checkOnly:true});
    assert.equal(preflight.run.status,0,preflight.run.stderr);
    assert.equal(preflight.result.status,'ready');
    await assert.rejects(fixtureJson(root,'stop-attempt'),{code:'ENOENT'});

    await writeFile(stateFile,JSON.stringify(replacement));
    const changed=await runWorker(root,'changed-after-preflight',request);
    assert.equal(changed.run.status,1);
    assert.match(changed.result.message,/identity changed/i);
    await assert.rejects(fixtureJson(root,'stop-attempt'),{code:'ENOENT'});
    assert.deepEqual(await fixtureJson(root,'state'),replacement);

    for(const [mode,command,flags] of [
      ['default','--stop-if-idle',{}],
      ['require-idle','--stop-if-idle',{requireIdle:true}],
      ['force','--stop-for-restart',{requireIdle:true,forceScope}],
    ] as const){
      await writeFile(stateFile,JSON.stringify(original));
      const {run,result}=await runWorker(root,mode,{...request,...flags,environment:{FIXTURE_REPLACE_ON_STOP:'1'}});
      assert.equal(run.status,1,run.stdout+run.stderr);
      assert.equal(result.status,'failed');
      assert.match(result.message,/managed stop failed/i);
      const stop=await fixtureJson(root,'stop-attempt');
      assert.equal(stop.args[0],command);
      assert.equal(stop.expected,request.instanceFingerprint);
      assert.deepEqual(await fixtureJson(root,'state'),replacement,command+' must leave replacement untouched');
      await assert.rejects(fixtureJson(root,'start-attempt'),{code:'ENOENT'});
    }
  }finally{await rm(root,{recursive:true,force:true});}
});

test('restart worker rejects wrong sessions and reused PIDs; preflight never stops the server', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex restart '));
  const listener = createServer();
  await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = (listener.address() as { port: number }).port;
  const shell = windowsPowerShell();
  try {
    await mkdir(join(root, 'scripts/windows'), { recursive: true });
    await mkdir(join(root, 'dist'));
    await writeFile(join(root, 'dist/index.html'), 'ready');
    for (const name of ['common.ps1', 'restart-server.ps1']) {
      await copyFile(new URL('../scripts/windows/' + name, import.meta.url), join(root, 'scripts/windows', name));
    }
    await copyFile(new URL('../scripts/managed-instance.ts', import.meta.url), join(root, 'scripts/managed-instance.ts'));
    // Replace only the service-control boundary: stopping would leave an observable marker.
    await writeFile(join(root, 'scripts/server-control.ts'), `
      import { writeFileSync } from 'node:fs';
      export async function managedServer() { return ${JSON.stringify(fixtureInstance(root,{port}))}; }
      if(process.argv.includes('--stop') || process.argv.includes('--background')) {
        writeFileSync(${JSON.stringify(join(root, 'unexpected-stop'))}, 'called'); process.exit(8);
      }
    `);
    const inspected = spawnSync(shell, ['-NoProfile', '-Command', `$p=Get-CimInstance Win32_Process -Filter 'ProcessId=${process.pid}'; @{sessionId=$p.SessionId;oldStarted=$p.CreationDate.ToUniversalTime().ToString('o')} | ConvertTo-Json`], { encoding: 'utf8', windowsHide: true });
    assert.equal(inspected.status, 0, inspected.stderr);
    const identity = JSON.parse(inspected.stdout);
    for (const scenario of ['session', 'pid', 'ready']) {
      const request = join(root, scenario + '.json');
      await writeFile(request, JSON.stringify({
        ...identity, oldPid: process.pid, port,
        sessionId: scenario === 'session' ? -1 : identity.sessionId,
        oldStarted: scenario === 'pid' ? 'stale' : identity.oldStarted,
      }));
      const run = spawnSync(shell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'scripts/windows/restart-server.ps1'), '-DelaySeconds', '5', '-Worker', '-CheckOnly', '-RequestFile', request], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
      const result = JSON.parse((await readFile(request + '.result.json', 'utf8')).replace(/^\uFEFF/, ''));
      assert.equal(result.status, scenario === 'ready' ? 'ready' : 'failed', run.stdout + run.stderr);
      assert.equal(run.status, scenario === 'ready' ? 0 : 1);
      if (scenario !== 'ready') assert.match(result.message, scenario === 'session' ? /session/i : /identity/i);
      assert.equal(await readFile(join(root, 'unexpected-stop'), 'utf8').catch(() => ''), '');
      assert.doesNotThrow(() => process.kill(process.pid, 0));
    }
  } finally {
    listener.close();
    await rm(root, { recursive: true, force: true });
  }
});
