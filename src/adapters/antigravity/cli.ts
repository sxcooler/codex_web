import {constants} from 'node:fs';
import {execFile} from 'node:child_process';
import {access,readFile,realpath,stat} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {delimiter,isAbsolute,join} from 'node:path';
import {childEnvironment} from '../../shared/process-environment.ts';

export const webAntigravityEnv={AGY_CLI_DISABLE_AUTO_UPDATE:'true'} as const;
export const satisfiesCliVersion:(version:string,range:string)=>boolean=createRequire(import.meta.url)('semver/functions/satisfies');
export const supportsAcpModeOverride=(version:string)=>satisfiesCliVersion(version.trim(),'>=1.5.28');

export function readAntigravityVersion(cli:{file:string;env:NodeJS.ProcessEnv},cwd:string){
  return new Promise<string>(resolve=>{
    execFile(cli.file,['--version'],{cwd,env:cli.env,timeout:4000,maxBuffer:1024,windowsHide:true},(error,stdout)=>{
      resolve(error?'':stdout);
    }).stdin?.end();
  });
}

export const antigravityUserHome=(env:NodeJS.ProcessEnv)=>process.platform==='win32'?env.USERPROFILE:env.HOME;

export async function resolveAntigravityCli(proxyFile?:string){
  if(proxyFile!==undefined&&(typeof proxyFile!=='string'||!isAbsolute(proxyFile)))
    throw new Error('Antigravity proxy file must be an absolute path.');
  const windows=process.platform==='win32';
  for(const directory of (process.env.PATH??'').split(delimiter)){
    if(!isAbsolute(directory))continue;
    let file:string;
    try{
      file=await realpath(join(directory,windows?'agy.exe':'agy'));
      await access(file,constants.X_OK);
      if(!(await stat(file)).isFile())continue;
    }catch{continue;}
    const env:NodeJS.ProcessEnv={...childEnvironment(),...webAntigravityEnv};
    const settings=proxyFile??(windows?join(directory,'agy.proxy'):undefined);
    if(!settings)return {file,env};
    let proxy:string;
    try{proxy=(await readFile(settings,'utf8')).trim();}
    catch(error){
      if(proxyFile===undefined&&(error as NodeJS.ErrnoException).code==='ENOENT')return {file,env};
      throw new Error('Antigravity proxy file is missing or unreadable.');
    }
    const address=URL.parse(proxy);
    if(proxy.length>2048||/[\\\x00-\x20\x7f]/.test(proxy)||!/^https?:\/\//i.test(proxy)||!address||
      address.pathname!=='/'||address.search||address.hash)throw new Error('Antigravity proxy file must contain a valid HTTP or HTTPS proxy URL.');
    for(const key of Object.keys(env))if(/^(?:https?|all|no|grpc|no_grpc)_proxy$/i.test(key))delete env[key];
    env.HTTP_PROXY=env.HTTPS_PROXY=proxy;
    // Preserve local connections while preventing an inherited bypass from routing provider traffic directly.
    env.NO_PROXY='localhost,127.0.0.1,::1';
    return {file,env};
  }
}
