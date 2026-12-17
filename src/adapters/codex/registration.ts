import {statSync} from 'node:fs';
import {isAbsolute,delimiter,join} from 'node:path';
import childProcess from 'node:child_process';
import {Runtime} from './runtime.ts';
import {assertCodexVersion,codexUpgradeMessage,resolveCodexExecutable} from '../../codex/executable.ts';
import type {DiagnosticEvent} from '../../shared/diagnostics.ts';

export function requireNative(runtime:Runtime|undefined):Runtime{
  if(!runtime)throw Object.assign(new Error('Codex CLI is unavailable. '+codexUpgradeMessage),{statusCode:503,code:'RUNTIME_UNAVAILABLE'});
  return runtime;
}

export function openCodexAdapter(cwd:string,configured:string|undefined,diagnostic?:(event:DiagnosticEvent)=>void){
  const command=resolveCodexExecutable(configured);
  if(typeof command!=='string'||!command.trim())return {reason:'Invalid Codex CLI path.'};
  const names=process.platform==='win32'&&!/\.(?:exe|com)$/i.test(command)?[command,command+'.exe']:[command];
  const paths=names.flatMap(name=>isAbsolute(name)?[name]:(process.env.PATH??'').split(delimiter).filter(isAbsolute).map(directory=>join(directory,name)));
  const executable=paths.find(file=>{try{return statSync(file).isFile();}catch{return false;}});
  if(!executable)return {reason:'Codex CLI unavailable.'};
  const probe=childProcess.spawnSync(executable,['--version'],{encoding:'utf8',timeout:10_000,maxBuffer:16_384,windowsHide:true,shell:false});
  if(probe.error||probe.status!==0)return {reason:'Codex CLI unavailable.'};
  try{assertCodexVersion(probe.stdout);}
  catch{return {reason:codexUpgradeMessage};}
  return {runtime:new Runtime({executable,cwd,diagnostic})};
}
