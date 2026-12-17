// Opt-in Windows native storage test. No auth, turn/start, prompt or model request.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {retainWriterLease} from '../src/codex/writer-lease.ts';
import {defaultCodexExecutable} from '../src/codex/executable.ts';
import {nativeQaPaths,openNativeQaRuntime} from '../scripts/native-qa.ts';
import {diagnosticCode,diagnosticId,type DiagnosticEvent} from '../src/shared/diagnostics.ts';
assert.equal(process.platform,'win32');
const timestamp=new Date().toISOString(),day=timestamp.slice(0,10),ids={a:randomUUID(),b:randomUUID()};
const executable=defaultCodexExecutable(),events:any[]=[],diagnostics:any[]=[];
const paths=await nativeQaPaths(),{codexHome:home,workRoot}=paths;
const sessions=join(home,'sessions',...day.split('-'));
const report:any={startedAt:timestamp,homeClass:'isolated-worktree-local',modelRequests:0,threads:ids,events,diagnostics};
const safeLabel=(value:unknown)=>typeof value==='string'&&/^[A-Za-z0-9_/-]{1,64}$/.test(value)?value:undefined;
const start=performance.now(),elapsed=()=>Math.round(performance.now()-start);
let stage='seed-isolated-sessions',stageStarted=0;
const mark=(name:string)=>{stage=name;stageStarted=elapsed();};
const diagnostic=(event:DiagnosticEvent)=>{
 diagnostics.push({elapsedMs:elapsed(),event:safeLabel(event.event),stage:safeLabel(event.stage),method:safeLabel(event.method),
   outcome:safeLabel(event.outcome),code:diagnosticCode(event.code??event.errorCode),writerAction:safeLabel(event.writerAction),
   threadId:diagnosticId(event.threadId),nativePid:Number.isSafeInteger(event.nativePid)?event.nativePid:undefined});
};
const failure=(error:any)=>{
 const message=typeof error?.message==='string'?error.message:'';
 const writerReason=error?.code==='WRITER_CHECK_START_TIMEOUT'?'startup-timeout':error?.code==='WRITER_CHECK_TIMEOUT'?'request-timeout':
   message.startsWith('Writer check did not close within 1000ms')?'close-timeout':
   message.startsWith('Writer check exited')?'helper-exit':undefined;
 return {stage,elapsedMs:elapsed(),stageElapsedMs:elapsed()-stageStarted,name:safeLabel(error?.name),
   code:diagnosticCode(error?.code)??diagnosticCode(error?.cause?.code),writerReason,writerAction:safeLabel(error?.writerAction),
   win32Error:Number.isSafeInteger(error?.win32Error)?error.win32Error:undefined,
   assertion:error?.name==='AssertionError'?safeLabel(error.operator):undefined};
};
let runtime:Awaited<ReturnType<typeof openNativeQaRuntime>>['runtime']|undefined,bLease:Awaited<ReturnType<typeof retainWriterLease>>|undefined;
try{
 await mkdir(sessions,{recursive:true});
 for(const id of Object.values(ids))await writeFile(join(sessions,`rollout-${day}T00-00-00-${id}.jsonl`),JSON.stringify({timestamp,type:'session_meta',payload:{session_id:id,id,timestamp,cwd:workRoot,originator:'codex_remote_web',cli_version:'0.160.1',source:'appServer',model_provider:null,base_instructions:null}})+'\n');
 mark('installed-version');
 report.version=execFileSync(executable,['--version'],{cwd:workRoot,encoding:'utf8',windowsHide:true}).trim();
 mark('open-isolated-runtime');({runtime}=await openNativeQaRuntime({executable,diagnostic}));const internal=runtime as any;
 runtime.on('change',event=>{if(event.kind==='release')events.push({threadId:event.threadId,elapsedMs:elapsed(),ready:event.patch.state.release.handoffReady});});
 mark('open-thread-a');await runtime.open(ids.a);
 mark('open-thread-b');await runtime.open(ids.b);
 const server=internal.server,pid=runtime.diagnosticState().native?.nativePid;report.nativePid=pid;
 mark('retain-thread-b-writer');bLease=await retainWriterLease(home,ids.b);assert.equal(await bLease.released(),false);
 mark('request-thread-a-release');await runtime.release(ids.a);report.releaseRequested=true;
 mark('await-thread-a-handoff');
 for(let i=0;i<100&&!internal.state(ids.a).handoffReady;i++)await new Promise(r=>setTimeout(r,20));
 assert.equal(internal.state(ids.a).handoffReady,true);
 mark('same-native-server');assert.equal(internal.server,server);assert.equal(runtime.diagnosticState().native?.nativePid,pid);
 mark('thread-b-writer-preserved');assert.equal(await bLease.released(),false);report.bWriterStillHeld=true;
 mark('loaded-thread-membership');const loaded:any=await server.request('thread/loaded/list',{});assert.deepEqual(loaded.data,[ids.b]);report.loadedAfter=loaded.data;
 mark('reopen-thread-a');await runtime.cancelRelease(ids.a);await runtime.open(ids.a);
 assert.equal(internal.state(ids.a).handoffReady,false);assert.equal(internal.state(ids.a).released,false);
 mark('reacquire-thread-a-writer');const newA=await retainWriterLease(home,ids.a);try{assert.equal(await newA.released(),false);report.reacquiredWriterHeld=true;}finally{await newA.close();}
 mark('closed-helper-fails-closed');await assert.rejects(newA.released(),/WRITER_CHECK_STOPPED/);report.closedHelperFailsClosed=true;
 report.passed=true;
}catch(error){report.passed=false;report.failure=failure(error);process.exitCode=1;}
finally{
 for(const [name,close] of [['close-thread-b-writer',()=>bLease?.close()],['close-isolated-runtime',()=>runtime?.close()]] as const){
  mark(name);
  try{await close();}catch(error){(report.cleanupFailures??=[]).push(failure(error));report.passed=false;process.exitCode=1;}
 }
 report.completedAt=new Date().toISOString();report.elapsedMs=elapsed();
 const receipt=join(paths.runDir,'native-writer-handoff-runtime.json');
 await writeFile(receipt,JSON.stringify(report,null,2));
 console.log(JSON.stringify({receipt,passed:report.passed,elapsedMs:report.elapsedMs,failure:report.failure,cleanupFailures:report.cleanupFailures}));
}
