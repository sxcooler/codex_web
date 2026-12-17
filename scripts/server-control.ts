import { mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer, request } from 'node:http';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import {Lifecycle,redactLifecycleText} from '../src/server/lifecycle.ts';
import type {RestartScope} from '../src/codex/runtime.ts';
import {claimUpdateLaunch, instanceFingerprint, managedProcessExited, readManagedInstance, sameManagedInstance, supportsMaintenance, waitForManagedExit, type ManagedInstance} from './managed-instance.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const data = join(root, '.local', 'web');
const record = join(data, 'server-control.json');
const windows = process.platform === 'win32';

// A private local control endpoint proves ownership without trusting a reusable PID.
export async function managedServer(stop: boolean | 'idle' | 'prepare' | 'restart' | 'recover' | 'recover-stale' = false,scope?:RestartScope,expected?:ManagedInstance|string,instanceRoot=root): Promise<ManagedInstance | null> {
  if(stop==='restart'&&!scope)throw Error('Force restart requires an authorized scope');
  const state = await readManagedInstance(instanceRoot);
  if (expected !== undefined && (!state || (typeof expected === 'string' ? state.token !== expected : !sameManagedInstance(expected,state)))) {
    throw Error('Managed server identity changed before the control request.');
  }
  if (!state) return null;
  const paths={'idle':'/stop-idle','prepare':'/prepare-update','restart':'/stop-restart','recover':'/stop-idle-recover','recover-stale':'/stop-idle-recover'};
  const path=typeof stop==='string'?paths[stop]:stop?'/stop':'/status';
  const response = new Promise<ManagedInstance>((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: state.port, path, method: stop ? 'POST' : 'GET', headers: { Authorization: `Bearer ${state.token}`, Connection: 'close',...(stop==='restart'?{'Content-Type':'application/json'}:{}),...(stop==='recover-stale'?{'X-Codex-Web-Native-Exit':'stale'}:{}) }, timeout: stop?45_000:1000 }, res => {
      if(stop==='idle'&&res.statusCode===404){res.resume();reject(Object.assign(new Error('Legacy control endpoint'),{code:'CONTROL_IDLE_UNSUPPORTED'}));return;}
      let text = '';
      res.on('data', chunk => { text += chunk; if (text.length > 2048) res.destroy(Error('Managed control response exceeded the size limit.')); });
      res.on('error', reject);
      res.on('end', () => {
        let result;
        try { result=JSON.parse(text); } catch { /* An empty HTTP error response has no diagnostic fields. */ }
        if (res.statusCode===409 && stop) {
          const fallback = stop==='restart' ? 'Restart scope changed' : 'Idle preparation refused';
          reject(Object.assign(Error(typeof result?.error==='string' ? result.error : fallback),{code:result?.code,stopRefused:true}));
          return;
        }
        if (res.statusCode!==200 || !sameManagedInstance(state,result)) {
          reject(Error('Cannot verify managed server identity (HTTP '+res.statusCode+').'));
          return;
        }
        resolve(state);
      });
    });
    req.on('error', reject); req.on('timeout', () => req.destroy(Error('Managed server control request timed out.'))); req.end(stop==='restart'?JSON.stringify(scope):undefined);
  });
  try {
    const verified = await response;
    if (!stop && managedProcessExited(verified.pid)) throw Error('Control endpoint responded for a Web process that has already exited.');
    return verified;
  }
  catch (error: any) {
    if (!stop && expected === undefined && error.code === 'ECONNREFUSED' && managedProcessExited(state.pid)) {
      const current = await readManagedInstance(instanceRoot);
      if (current && !sameManagedInstance(state,current)) throw Error('Managed server identity changed during the status check.');
      return null;
    }
    throw error;
  }
}

async function confirmedNativeExit(state:ManagedInstance,staleActivity=false):Promise<boolean>{
  if(!state.diagnosticsEnabled)return false;
  try{
    let last:any,sample:any;
    const previous=await readFile(join(data,'diagnostics.jsonl.1'),'utf8').catch((error:any)=>{if(error.code==='ENOENT')return '';throw error;});
    for(const line of (previous+await readFile(join(data,'diagnostics.jsonl'),'utf8')).trim().split('\n')){
      const event=JSON.parse(line);
      if(event.pid===state.pid&&['native_start','native_exit'].includes(event.event))last=event;
      if(event.pid===state.pid&&event.event==='sample')sample=event;
    }
    if(last?.event!=='native_exit'||last.expected!==true||!Number.isSafeInteger(last.nativePid)||last.nativePid<1)return false;
    if(staleActivity||sample!==undefined){
      const runtime=sample?.runtime,age=Date.now()-Date.parse(sample?.time),shutdown=Date.parse(runtime?.idle?.lastReclaim?.checkedAt),exited=Date.parse(last.time);
      // Samples arrive every 10 seconds; require recent, complete evidence of this failed shutdown.
      if(!(age>=0&&age<=15_000&&Date.parse(sample.time)>=exited&&Math.abs(shutdown-exited)<=2000)||sample.dropped!==0||sample.writeFailures!==0)return false;
      if(sample.http?.active!==0||sample.http?.streams!==0||runtime?.starting!==false||runtime?.stopping!==false||runtime?.inFlight!==0||runtime?.reads!==0)return false;
      if(!(runtime.failures>0)||runtime.native?.nativePid!==last.nativePid||runtime.native.pendingCount!==0||runtime.native.lateOutcomeCount!==0)return false;
      if(!Array.isArray(runtime.threads)||runtime.threads.length||runtime.idle.lastReclaim.outcome!=='unverified')return false;
    }
    try{process.kill(last.nativePid,0);return false;}catch(error:any){return error.code==='ESRCH';}
  }catch{return false;}
}

export async function stopServer(onlyIfIdle = false,scope?:RestartScope) {
  let expected: ManagedInstance | undefined;
  const scheduled = process.env.CODEX_WEB_EXPECTED_INSTANCE;
  if (scheduled !== undefined) {
    const current = await readManagedInstance(root);
    if (!current || instanceFingerprint(current) !== scheduled) throw Error('Managed server identity changed since the restart precheck.');
    if(process.env.CODEX_WEB_EXPECTED_MAINTENANCE_PROTOCOL!==undefined&&String(current.maintenanceProtocol)!==process.env.CODEX_WEB_EXPECTED_MAINTENANCE_PROTOCOL)
      throw Error('Managed server maintenance protocol changed since the restart precheck.');
    expected = current;
  }
  const state = await managedServer(false,undefined,expected);
  if (!state) { process.stdout.write('No managed Codex Web server is running.\n'); return; }
  if(!supportsMaintenance(state))throw Error('Managed server does not support the current maintenance guard. Stop it through its original installation after checking active work.');
  let stopped: ManagedInstance | null = null;
  const uncertainStop=(error:any)=>error.stopRefused?error:Object.assign(error,{stopUnconfirmed:true});
  try { stopped=await managedServer(scope?'restart':onlyIfIdle ? 'idle' : true,scope,state); }
  catch(error:any){
    if(scope)throw uncertainStop(error);
    if(error.code==='CONTROL_IDLE_UNSUPPORTED')stopped=await managedServer(true,undefined,state).catch(error=>{throw uncertainStop(error);});
    else if(onlyIfIdle&&['RUNTIME_UNAVAILABLE','RUNTIME_THREAD_BUSY'].includes(error.code)&&error.message.includes('thread/loaded/list | App-server closed')){
      const stale=error.code==='RUNTIME_THREAD_BUSY';
      if(!await confirmedNativeExit(state,stale))throw error;
      stopped=await managedServer(stale?'recover-stale':'recover',undefined,state).catch(error=>{throw uncertainStop(error);});
    }else throw uncertainStop(error);
  }
  if (!stopped) throw new Error('Shutdown refused or unconfirmed. Check for active sessions; no other process was stopped.');
  await waitForManagedExit(root,state).catch(error=>{throw uncertainStop(error);});
  process.stdout.write('Codex Web stopped.\n');
}

export async function runServer(portable = false, diagnosticsEnabled = false) {
  const lifecycle=new Lifecycle(data,diagnosticsEnabled);
  lifecycle.record('startup',{reason:'worker_start'});
  try {
  const restartAttemptId=process.env.CODEX_WEB_RESTART_ATTEMPT_ID;
  if(restartAttemptId&&!/^[a-f0-9]{32}$/.test(restartAttemptId))throw Error('Invalid managed restart attempt ID.');
  if (portable) for (const key of ['WEB_ORIGIN', 'PORT', 'WORK_ROOT', 'CODEX_BIN']) delete process.env[key];
  process.env.WEB_DATA_DIR = data;
  await mkdir(data, { recursive: true, mode: 0o700 });
  const config = JSON.parse(await readFile(join(data, 'config.json'), 'utf8').catch((error: any) => { if (error.code === 'ENOENT') return '{}'; throw error; }));
    const launchId=process.env.CODEX_WEB_UPDATE_LAUNCH_ID;
    if (launchId) {
      const claimed=await claimUpdateLaunch(root,launchId,process.pid);
      if (claimed!==process.pid) throw Error('Portable update launch was cancelled or already claimed.');
      const owner=JSON.parse(await readFile(join(root,'.local/update-lock.json'),'utf8'));
      if (!owner.token||owner.token!==process.env.CODEX_WEB_UPDATE_TOKEN) throw Error('Portable update launch owner changed.');
    }
  const port=Number(process.env.PORT??config.port??3000);if(Number.isInteger(port)&&port>0&&port<=65535)lifecycle.port=port;
  const { startServer } = await import('../src/server/main.ts');
  const app = await startServer(diagnosticsEnabled,false); // Returns only after this instance successfully binds its Web port.
  const token = randomBytes(32).toString('hex');
    let state: ManagedInstance;
  let closing: Promise<void> | undefined;
  let updateOwner:string|undefined;
  const shutdown = (reason:string) => closing ??= (async () => {
    lifecycle.record('shutdown_begin',{reason});
    try { try { await app.close(); }
    finally {
      control.closeAllConnections();
      await new Promise<void>(resolve => control.close(() => resolve()));
      const saved = JSON.parse(await readFile(record, 'utf8').catch(() => '{}'));
      if (saved.token === token) await unlink(record).catch(() => {});
    }
    lifecycle.record('shutdown_end',{reason});
    }catch(error){lifecycle.record('shutdown_failure',{reason},error);throw error;}
  })();
  const control = createServer(async (req, res) => {
    if (req.headers.origin || req.headers.authorization !== `Bearer ${token}`) { res.writeHead(403).end(); return; }
    if (!((req.method === 'GET' && req.url === '/status') || (req.method === 'POST' && ['/stop','/stop-idle','/stop-idle-recover','/stop-restart','/prepare-update','/cancel-update'].includes(req.url??'')))) { res.writeHead(404).end(); return; }
    if(req.method==='POST'){
      try{
        if(req.url==='/cancel-update'){
          if(updateOwner===undefined||req.headers['x-codex-web-update']!==updateOwner)throw Error('Update preparation is owned by another request');
          app.maintenance.cancelUpdate();
          updateOwner=undefined;
        }else if(req.url==='/prepare-update'){
          const owner=req.headers['x-codex-web-update'];
          if(owner!==undefined){
            const lock=JSON.parse(await readFile(join(root,'.local/update-lock.json'),'utf8'));
            if(typeof owner!=='string'||owner!==lock.token)throw Error('Update preparation requires the current updater');
          }else if(updateOwner)throw Error('Update preparation is owned by another request');
          await app.maintenance.beginMaintenance(undefined,'update');
          updateOwner=owner??'';
          const release=()=>{if(!res.writableFinished&&updateOwner===(owner??'')){app.maintenance.cancelUpdate();updateOwner=undefined;}};
          if(res.destroyed){release();return;}
          res.once('close',release);
        }else{
          let scope:RestartScope|undefined;
          if(req.url==='/stop-restart'){
            let body='';for await(const chunk of req){body+=chunk;if(Buffer.byteLength(body)>128*1024)throw Error('Restart scope exceeds the control limit');}
            scope=JSON.parse(body);
            if(!scope||typeof scope!=='object'||Array.isArray(scope))throw Error('Invalid restart scope');
          }
          const verifyNativeExit=req.url==='/stop-idle-recover'
            ? ()=>confirmedNativeExit(state,req.headers['x-codex-web-native-exit']==='stale')
            :undefined;
          await app.maintenance.beginMaintenance(scope,'stop',verifyNativeExit);
        }
      }
      catch(error:any){
        const issue=error?.inspection?.issues?.[0],code=error?.code;
        const message=redactLifecycleText([typeof error?.message==='string'?error.message:'Idle preparation refused',issue?.threadId,issue?.stage,issue?.message].filter(value=>typeof value==='string').join(' | '),1000)!;
        const refused=Object.assign(Error(message),{code:typeof code==='number'&&Number.isSafeInteger(code)||typeof code==='string'&&/^[A-Z0-9_]{1,64}$/.test(code)?code:undefined});
        const reason=req.url==='/prepare-update'?'control_prepare_update':req.url==='/cancel-update'?'control_cancel_update':'control_stop_idle';
        lifecycle.record('control_refused',{reason},refused);
        res.writeHead(409,{'Content-Type':'application/json'}).end(JSON.stringify({error:refused.message,code:refused.code}));return;
      }
    }
    if(['/stop','/stop-idle','/stop-idle-recover','/stop-restart'].includes(req.url??'')){
      const reason=req.url==='/stop-restart'?'control_stop_restart':req.url==='/stop'?'control_stop':'control_stop_idle';let requested=false;
      const stop=()=>{if(requested)return;requested=true;lifecycle.record('control_stop',{reason});void shutdown(reason).catch(error=>{console.error(error);process.exitCode=1;});};
      res.once('finish',stop);res.once('close',stop);
      if(res.destroyed){stop();return;}
    }
    res.setHeader('Content-Type', 'application/json'); res.setHeader('Connection', 'close');
    res.end(JSON.stringify(state));
  });
  try {
    await new Promise<void>((resolve, reject) => { control.once('error', reject); control.listen(0, '127.0.0.1', resolve); });
    const address = control.address(); if (!address || typeof address === 'string') throw new Error('Control address unavailable');
    state = { token, port: address.port, pid: process.pid, root, origin: process.env.WEB_ORIGIN ?? config.origin ?? 'http://localhost:3000', diagnosticsEnabled,
      ...(app.maintenance&&{maintenanceProtocol:1}),...(restartAttemptId&&{restartAttemptId}) };
      if(launchId){
        const owner=JSON.parse(await readFile(join(root,'.local/update-lock.json'),'utf8'));
        if(!owner.token||owner.token!==process.env.CODEX_WEB_UPDATE_TOKEN)throw Error('Portable update launch owner changed.');
        state.updateLaunchId=launchId;
      }
    const temporary = record + '.' + token;
    await writeFile(temporary, JSON.stringify(state), { mode: 0o600, flag: 'wx' });
    await rename(temporary, record);
    lifecycle.record('ready',{reason:'worker_ready',controlPort:address.port});
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, async () => {
      lifecycle.record('signal',{reason:'signal',signal});
      if(closing)return;
      try{await app.maintenance.beginMaintenance();}
      catch(error){lifecycle.record('control_refused',{reason:'signal'},error);console.error(error);return;}
      void shutdown(signal).catch(error => { console.error(error); process.exitCode = 1; });
    });
  } catch (error) { lifecycle.record('startup_failure',{reason:'control_startup_failed'},error);control.close(); await app.close(); throw error; }
  }catch(error){lifecycle.record('startup_failure',{reason:'startup_failed'},error);throw error;}
}

export async function startBackground(portable = false, diagnosticsEnabled = false) {
  const restartAttemptId=process.env.CODEX_WEB_RESTART_ATTEMPT_ID;
  const existing = await managedServer();
  if (existing) {
    if(restartAttemptId)throw Error('An instance started before this restart attempt.');
    if (diagnosticsEnabled && !existing.diagnosticsEnabled) throw new Error('Already running without diagnostics; stop and restart with --diagnostics to enable diagnostics.');
    process.stdout.write(`Already running: ${existing.origin} (diagnostics: ${existing.diagnosticsEnabled?'on':'off'})\n`);
    return existing;
  }
  await mkdir(data, { recursive: true, mode: 0o700 });
  const logs = ['server.log', 'server-error.log'].map(name => join(data, name));
  // ponytail: Linux rotates on launch; use logrotate if uninterrupted runs need bounded logs.
  for (const log of logs) if ((await stat(log).catch(() => null))?.size! >= 1048576) await rename(log, log + '.1');
  const entry = fileURLToPath(import.meta.url);
  const args = ['--report-exclude-env','--report-exclude-network',entry, '--worker', ...(portable ? ['--portable'] : []),...(diagnosticsEnabled?['--diagnostics']:[])];
  if (windows) {
    // Use the built-in shell to detach a hidden window; no PowerShell 7 dependency.
    const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
    const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(root,'scripts/windows/background-host.ps1'), '-NodePath', process.execPath, ...(portable ? ['-Portable'] : []),...(diagnosticsEnabled?['-DiagnosticsEnabled']:[])], { windowsHide: true, encoding: 'utf8', timeout: 15000 });
    if (result.error || result.status !== 0) throw new Error(`Background launch failed: ${result.stderr || result.error}`);
  } else {
    const out = await open(logs[0], 'a', 0o600), err = await open(logs[1], 'a', 0o600);
    try {
      const child = spawn(process.execPath, args, { cwd: root, detached: true, stdio: ['ignore', out.fd, err.fd] });
      await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
      child.unref();
    } finally { await out.close(); await err.close(); }
  }
  for (let attempt = 0; attempt < 100; attempt++) {
    const current = await managedServer();
    if (current) {
      if(restartAttemptId&&current.restartAttemptId!==restartAttemptId)throw Error('The new instance belongs to a different launch.');
      if (diagnosticsEnabled && !current.diagnosticsEnabled) throw new Error('Another instance started without diagnostics; stop and restart with --diagnostics.');
      process.stdout.write(`Running in background: ${current.origin} (diagnostics: ${current.diagnosticsEnabled?'on':'off'})\nLogs: ${logs.join(', ')}\n`);
      return current;
    }
    await delay(100);
  }
  throw new Error(`Background server did not become ready. Check ${logs.join(' and ')}. Port may be occupied or configuration invalid.`);
}

async function main() {
  const args = process.argv.slice(2);
  if(args[0]==='--stop-for-restart'){
    if(args.length!==2)throw Error('Scoped restart requires one request file');
    const request=JSON.parse((await readFile(args[1],'utf8')).replace(/^\uFEFF/,''));
    if(!request?.forceScope||typeof request.forceScope!=='object'||Array.isArray(request.forceScope))throw Error('Request has no force restart authorization');
    return stopServer(false,request.forceScope);
  }
  if(!args.includes('--stop')&&!args.includes('--stop-if-idle')&&!args.includes('--status')){
    const lock=await readFile(join(root,'.local/update-lock.json'),'utf8').catch((e:any)=>{if(e.code==='ENOENT')return '';throw e;});
    const pending=await stat(join(root,'.local/updates/pending.json')).then(()=>true,(e:any)=>{if(e.code==='ENOENT')return false;throw e;});
    if(process.env.CODEX_WEB_UPDATE_LAUNCH_ID&&!lock)throw Error('Portable update launch expired.');
    if((lock||pending)&&(!lock||JSON.parse(lock).token!==process.env.CODEX_WEB_UPDATE_TOKEN))throw Error('Application update in progress or interrupted; run Update --recover.');
  }
  if (args.some(arg => !['--worker', '--portable', '--background', '--foreground', '--status', '--stop','--stop-if-idle','--diagnostics'].includes(arg))) throw new Error('Unknown server control argument');
  if (args.includes('--stop-if-idle')) return stopServer(true);
  if (args.includes('--stop')) return stopServer();
  if (args.includes('--status')) { const state = await managedServer(); process.stdout.write(state ? `Running: ${state.origin} (PID ${state.pid}, diagnostics: ${state.diagnosticsEnabled?'on':'off'})\n` : 'No managed Codex Web server is running.\n'); return; }
  if (args.includes('--worker') || args.includes('--foreground')) return runServer(args.includes('--portable'),args.includes('--diagnostics'));
  await startBackground(args.includes('--portable'),args.includes('--diagnostics'));
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { console.error(error.message); process.exitCode = error.stopUnconfirmed?2:error.stopRefused?3:1; });
