import { execFile } from 'node:child_process';
import { readFile,writeFile,unlink } from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type {RestartScope} from '../codex/runtime.ts';
import {managedServer} from '../../scripts/server-control.ts';
import {instanceFingerprint,supportsMaintenance} from '../../scripts/managed-instance.ts';

const execute = promisify(execFile);
const unavailable = (restartReason: string) => Object.assign(new Error('Web restart is unavailable.'), {statusCode:503,code:'RUNTIME_RESTART_UNAVAILABLE',restartReason});
const attemptPattern=/^[a-f0-9]{32}$/;
const requestFile=(id:string)=>'CodexWeb-Restart-'+id+'.json';
const validTime=(value:unknown):value is string=>typeof value==='string'&&Number.isFinite(Date.parse(value));
const pid=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>0&&value<=0x7fffffff;
type RestartEntry = { status:'idle'|'scheduled'|'success'|'failed'|'unknown'; attemptId?:string; scheduledAt?:string; finishedAt?:string; stage?:string; reasonCode?:string; legacy?:boolean };
export type RestartStatus = RestartEntry & { available:boolean; instance?:string; reason?:string; unavailableReason?:string; history?:RestartEntry };
export type WebRestart = { status(attemptId?:string): Promise<RestartStatus>; schedule(scope?:RestartScope,attemptId?:string,expectedInstance?:string): Promise<RestartStatus> };

export function webRestart(root: string): WebRestart {
  const data=join(root,'.local/web');
  const json=async(name:string)=>{
    try{return JSON.parse((await readFile(join(data,name),'utf8')).replace(/^\uFEFF/,''));}
    catch(error:any){if(error.code==='ENOENT')return null;throw error;}
  };
  const availability=async()=>{
    if(process.platform!=='win32')return {available:false,unavailableReason:'unmanaged'};
    try{
      const state=await managedServer(false,undefined,undefined,root);
      if(!state||state.pid!==process.pid)return {available:false,unavailableReason:'unmanaged'};
      if(!supportsMaintenance(state))return {available:false,unavailableReason:'protocol'};
      return {available:true,instance:instanceFingerprint(state)};
    }catch{return {available:false,unavailableReason:'identity'};}
  };
  const readEntry=async(receipt:any,id?:string):Promise<RestartEntry>=>{
    const file=id?requestFile(id):receipt?.file;
    if(typeof file!=='string'||!/^CodexWeb-Restart-[a-f0-9]{32}\.json$/.test(file))
      return receipt?{status:'unknown',reasonCode:'receipt'}:{status:'idle'};
    const result=await json(file+'.result.json');
    const scheduledAt=validTime(receipt?.scheduledAt)?receipt.scheduledAt:undefined;
    const finishedAt=validTime(result?.time)?new Date(result.time).toISOString():undefined;
    const terminal=result?.status==='success'||result?.status==='failed';
    if(!id&&receipt?.formatVersion===undefined)
      return {status:terminal?result.status:scheduledAt&&Date.now()<=Date.parse(scheduledAt)+120_000?'scheduled':'unknown',scheduledAt,finishedAt,legacy:true};
    const attemptId=id??receipt?.attemptId;
    const current:RestartEntry={status:'unknown',attemptId,scheduledAt};
    if(receipt&&(receipt.formatVersion!==1||receipt.attemptId!==attemptId||file!==requestFile(attemptId)||!scheduledAt))
      return {...current,reasonCode:'receipt'};
    if(terminal){
      if(result.formatVersion!==1||result.attemptId!==attemptId||!finishedAt)return {...current,reasonCode:'receipt'};
      if(result.status==='failed'){
        const stage=['precheck','schedule','not-stopped','stop-unconfirmed','startup','verification'].includes(result.stage)?result.stage:undefined;
        const reasonCode=['protocol','identity','preflight','schedule','stop','activity','startup','verification'].includes(result.reasonCode)?result.reasonCode:undefined;
        return {...current,status:'failed',finishedAt,stage,reasonCode};
      }
      const verified=receipt&&result.instanceAttemptId===attemptId&&pid(receipt.oldPid)&&result.oldPid===receipt.oldPid&&result.oldStopped===true&&pid(result.newPid)&&result.newPid!==receipt.oldPid
        &&result.stage==='verified'&&result.listenerVerified===true&&result.httpStatus===200&&supportsMaintenance(result)
        &&typeof receipt.diagnosticsRequired==='boolean'&&(!receipt.diagnosticsRequired||result.diagnosticsEnabled===true);
      return verified
        ?{...current,status:'success',stage:'verified',finishedAt}
        :{...current,status:'failed',stage:'verification',reasonCode:'verification',finishedAt};
    }
    if(receipt?.state==='scheduled'&&scheduledAt&&Date.now()<=Date.parse(scheduledAt)+120_000)return {...current,status:'scheduled'};
    return current;
  };
  const latest=async()=>{
    try{
      const receipt=await json('restart-latest.json');
      return {receipt,entry:await readEntry(receipt)};
    }catch{return {receipt:null,entry:{status:'unknown',reasonCode:'receipt'} as RestartEntry};}
  };
  const status=async(attemptId?:string):Promise<RestartStatus>=>{
    const access=await availability();
    try{
      const {receipt,entry}=await latest();
      const old=await readEntry(receipt?.previous).catch(()=>({status:'idle'} as RestartEntry));
      const history=(candidate:RestartEntry)=>candidate.status==='success'||candidate.status==='failed'?{history:candidate}:{};
      if(!attemptId)return {...access,...entry,...history(old)};
      if(!attemptPattern.test(attemptId))return {...access,status:'unknown',reasonCode:'receipt'};
      const record=receipt?.attemptId===attemptId?receipt:await json(requestFile(attemptId)+'.schedule.json');
      const current=await readEntry(record,attemptId);
      return {...access,...current,...history(entry.attemptId!==attemptId?entry:old)};
    }catch{return {...access,status:'unknown',attemptId,reasonCode:'receipt'};}
  };
  let scheduling:{id:string;result:Promise<RestartStatus>}|undefined;
  const schedule=async(scope:RestartScope|undefined,id:string,expectedInstance?:string)=>{
    const attempt=await status(id);
    if(attempt.scheduledAt||attempt.status==='success'||attempt.status==='failed')return attempt;
    const previous=await status();
    if(!previous.available)throw unavailable(previous.unavailableReason??'unmanaged');
    if(expectedInstance&&expectedInstance!==previous.instance)throw unavailable('identity');
    if(previous.status==='scheduled'||previous.status==='unknown')throw unavailable('pending');
    const shell=join(process.env.SystemRoot??'C:\\Windows','System32/WindowsPowerShell/v1.0/powershell.exe');
    const scopeFile=scope?join(data,'restart-force-'+id+'.json'):undefined;
    let scopeWritten=false;
    try{
      if(scopeFile){await writeFile(scopeFile,JSON.stringify(scope),{mode:0o600,flag:'wx'});scopeWritten=true;}
      await execute(shell,['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-WindowStyle','Hidden','-File',join(root,'scripts/windows/restart-server.ps1'),
        '-RequireIdle','-JsonOutput','-DelaySeconds','5','-AttemptId',id,'-ExpectedInstance',previous.instance!,
        ...(scopeFile?['-ForceScopeFile',scopeFile]:[])],{cwd:root,windowsHide:true,timeout:60_000,maxBuffer:64*1024});
    }catch{/* A lost response can follow successful scheduling. Reconcile this attempt from disk. */}
    finally{if(scopeFile&&scopeWritten)await unlink(scopeFile).catch(()=>{});}
    return status(id);
  };
  return {status,schedule(scope,id,expectedInstance){
    if(id!==undefined&&!attemptPattern.test(id))return Promise.reject(unavailable('receipt'));
    if(scheduling){
      if(id===undefined||id===scheduling.id)return scheduling.result;
      return Promise.reject(unavailable('pending'));
    }
    const attemptId=id??randomUUID().replaceAll('-','');
    const result=schedule(scope,attemptId,expectedInstance).finally(()=>{scheduling=undefined;});
    scheduling={id:attemptId,result};
    return result;
  }};
}
