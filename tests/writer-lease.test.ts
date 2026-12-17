import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import childProcess from 'node:child_process';
import {EventEmitter,once} from 'node:events';
import {syncBuiltinESMExports} from 'node:module';
import {fileURLToPath} from 'node:url';
import {createInterface} from 'node:readline';
import {PassThrough} from 'node:stream';
import {retainWriterLease} from '../src/codex/writer-lease.ts';
import {Runtime} from '../src/codex/runtime.ts';
test('writer check refuses unsupported path and identifier without starting a helper',async()=>{
 await assert.rejects(retainWriterLease('relative','bad'),/WRITER_CHECK_UNSUPPORTED/);
});

function syntheticHelper(t:any){
 const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough()});
 const actions:string[]=[];
 const input=createInterface({input:child.stdin});
 input.on('line',line=>{const {action}=JSON.parse(line);actions.push(action);child.emit('command',action);});
 const reply=(value:unknown)=>child.stdout.write(JSON.stringify(value)+'\n');
 const mock=t.mock.method(childProcess,'spawn',()=>child);syncBuiltinESMExports();
 child.stdin.once('finish',()=>{child.stdout.end();child.stderr.end();child.emit('close',0,null);});
 t.after(()=>{child.stdin.end();input.close();mock.mock.restore();syncBuiltinESMExports();});
 return {child,actions,reply,nextCommand:()=>once(child,'command').then(([action])=>action)};
}

const scriptThreadId='00000000-0000-4000-8000-000000000001';
test('a slow writer helper starts the retain command only after its ready frame',{skip:process.platform!=='win32'},async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const helper=syntheticHelper(t);
 const acquired=retainWriterLease(tmpdir(),scriptThreadId);
 void acquired.catch(()=>{});
 t.mock.timers.tick(4_000);
 assert.deepEqual(helper.actions,[]);
 const retain=helper.nextCommand();
 helper.reply({ready:true});
 assert.equal(await retain,'retain');
 const probe=helper.nextCommand();
 helper.reply({retained:true});
 assert.equal(await probe,'probe');
 helper.reply({coordinationLocked:true,sameIdentity:true,lockError:33,currentLockError:33});
 const lease=await acquired;
 await lease.close();
});

test('a writer helper that never becomes ready times out without any lease request',{skip:process.platform!=='win32'},async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const helper=syntheticHelper(t);
 const acquired=retainWriterLease(tmpdir(),scriptThreadId);
 const rejected=assert.rejects(acquired,{code:'WRITER_CHECK_START_TIMEOUT'});
 t.mock.timers.tick(20_000);
 await rejected;
 assert.deepEqual(helper.actions,[]);
 assert.equal(helper.child.stdin.writableEnded,true);
});

test('a ready writer helper still has a three-second retain deadline',{skip:process.platform!=='win32'},async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const helper=syntheticHelper(t);
 const retain=helper.nextCommand();
 const acquired=retainWriterLease(tmpdir(),scriptThreadId);
 const rejected=assert.rejects(acquired,{code:'WRITER_CHECK_TIMEOUT',writerAction:'retain'});
 helper.reply({ready:true});
 assert.equal(await retain,'retain');
 t.mock.timers.tick(2_999);
 assert.equal(helper.child.stdin.writableEnded,false);
 t.mock.timers.tick(1);
 await rejected;
 assert.equal(helper.child.stdin.writableEnded,true);
});

test('an invalid ready frame cannot authorize a writer lease request',{skip:process.platform!=='win32'},async t=>{
 const helper=syntheticHelper(t);
 const acquired=retainWriterLease(tmpdir(),scriptThreadId);
 const rejected=assert.rejects(acquired,{code:'WRITER_CHECK_INVALID'});
 helper.reply({retained:true});
 await rejected;
 assert.deepEqual(helper.actions,[]);
});

test('Windows readonly helper preserves actual missing-file exception and refuses an initially free lock',{skip:process.platform!=='win32'},async t=>{
 const home=await mkdtemp(join(tmpdir(),'writer-lease-')),id='00000000-0000-4000-8000-000000000001',dir=join(home,'thread-writer-locks');t.after(()=>rm(home,{recursive:true,force:true}));
 await mkdir(dir);await writeFile(join(dir,'.coordination.lock'),'coordination-sentinel');
 await assert.rejects(retainWriterLease(home,id),error=>{
  const exception=error as any;assert.match(exception.name,/FileNotFoundException/);assert.match(exception.message,/00000000-0000-4000-8000-000000000001.lock/);assert.equal(exception.win32Error,2);return true;
 });
 await writeFile(join(dir,id+'.lock'),'writer-sentinel');
 await assert.rejects(retainWriterLease(home,id),error=>(error as any).code==='WRITER_CHECK_NOT_HELD');
 assert.equal(await readFile(join(dir,'.coordination.lock'),'utf8'),'coordination-sentinel');assert.equal(await readFile(join(dir,id+'.lock'),'utf8'),'writer-sentinel');
});

async function heldWriter(t:any){
 const home=await mkdtemp(join(tmpdir(),'writer-close-recovery-')),id='00000000-0000-4000-8000-000000000001',directory=join(home,'thread-writer-locks');
 await mkdir(directory);await writeFile(join(directory,'.coordination.lock'),'coordination');const path=join(directory,id+'.lock');await writeFile(path,'writer');
 const script=`$ErrorActionPreference='Stop';$file=[IO.File]::Open('${path.replaceAll("'","''")}',[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete));try{$file.Lock(0,1);[Console]::WriteLine('ready');[Console]::ReadLine()|Out-Null}finally{$file.Dispose()}`;
 const writer=childProcess.spawn('powershell.exe',['-NoProfile','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{windowsHide:true,stdio:['pipe','pipe','pipe']});
 const writerEnded=once(writer,'close'),beforeCleanup:Array<()=>Promise<void>>=[];let timer:ReturnType<typeof setTimeout>|undefined;
 t.after(async()=>{for(const close of beforeCleanup)await close();writer.stdin.end();await writerEnded;await rm(home,{recursive:true,force:true});});
 try{await Promise.race([once(writer.stdout,'data').then(([data])=>assert.match(String(data),/ready/)),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('isolated writer did not become ready')),5000);})]);}finally{clearTimeout(timer);}
 let helper:any;const spawn=childProcess.spawn;
 const mocked=t.mock.method(childProcess,'spawn',(...args:any[])=>{helper=(spawn as any)(...args);return helper;});syncBuiltinESMExports();
 let lease:Awaited<ReturnType<typeof retainWriterLease>>;
 try{lease=await retainWriterLease(home,id);}finally{mocked.mock.restore();syncBuiltinESMExports();}
 t.after(()=>lease.close().catch(()=>{}));
 return {home,id,lease,helper,writer,beforeCleanup};
}

test('a real helper close failure is retryable only after that helper confirms exit and never proves an external writer free',{skip:process.platform!=='win32',timeout:15_000},async t=>{
 const {home,id,lease,helper,writer}=await heldWriter(t);assert.equal(await lease.released(),false);
 t.mock.method(helper.stdin,'end',()=>helper.stdin);const exited=once(helper,'close');
 await assert.rejects(lease.close(),/did not close within 1000ms/);await exited;
 await lease.close();await assert.rejects(lease.released());assert.equal(writer.exitCode,null,'closing a readonly helper cannot stop the independent writer');
 const current=await retainWriterLease(home,id);try{assert.equal(await current.released(),false);}finally{await current.close();}
});

test('the first close still reports a real helper failure that arrived before closing started',{skip:process.platform!=='win32',timeout:15_000},async t=>{
 const {lease,helper,writer}=await heldWriter(t),exited=once(helper,'close');
 helper.kill();await exited;
 await assert.rejects(lease.close(),/Writer check exited/);
 await lease.close();await assert.rejects(lease.released());assert.equal(writer.exitCode,null);
});

test('runtime cleanup retries a real failed writer helper close after both owned processes confirm exit',{skip:process.platform!=='win32',timeout:15_000},async t=>{
 const {home,id,lease,helper,writer,beforeCleanup}=await heldWriter(t),oldHome=process.env.CODEX_HOME;process.env.CODEX_HOME=home;
 const events:any[]=[],runtime=new Runtime({executable:process.execPath,args:[fileURLToPath(new URL('./fixtures/runtime-server.mjs',import.meta.url))],cwd:home,idleMs:60_000,diagnostic:event=>events.push(event)}),internal=runtime as any;
 t.after(async()=>{await runtime.close().catch(()=>{});if(oldHome===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=oldHome;});
 beforeCleanup.push(()=>runtime.close().catch(()=>{}));
 const created=await runtime.create({cwd:home,clientRequestId:'owned-cleanup'}),server=internal.server,state=internal.state(created.threadId);state.writerLease=lease;state.writerLeaseServer=server;
 t.mock.method(helper.stdin,'end',()=>helper.stdin);t.mock.method(console,'error',()=>{});
 assert.equal((await runtime.reclaim()).outcome,'unverified');assert.strictEqual(state.writerLease,lease);await server.whenExited();
 const report=await runtime.inspectRestart();assert.equal(report.issues[0].code,'RUNTIME_CLEANUP_PENDING');assert.match(report.issues[0].message,/did not close within 1000ms/);
 assert.equal(events.filter(event=>event.event==='native_start').length,1);
 await Promise.all([runtime.list(),runtime.models()]);assert.equal(events.filter(event=>event.event==='native_start').length,2);assert.equal(state.writerLease,undefined);assert.notEqual(state.handoffReady,true);
 assert.equal(writer.exitCode,null);const current=await retainWriterLease(home,id);try{assert.equal(await current.released(),false);}finally{await current.close();}
});
