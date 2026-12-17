import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { childEnvironment } from '../../shared/process-environment.ts';
import type { GitState } from './contracts.ts';

type Options = { input?:string|Buffer; timeout?:number; allowed?:number[]; env?:Record<string,string> };
export type GitContext = {
  path:string; gitDir:string; commonDir:string; state:GitState; operationId:string;
  git:(args:string[],options?:Options)=>Promise<string>;
  bytes:(args:string[],options?:Options)=>Promise<Buffer>;
  restricted:(path:string)=>boolean;
  resolutionPath?:(path:string)=>boolean;
  checkRewrite:(base?:string)=>Promise<void>;
  recovery:()=>Promise<void>;
};
export function fail(message:string,status=409):never {
  throw Object.assign(new Error(message),{statusCode:status,code:'PROJECT_ERROR'});
}
export const sha256=(data:string|Buffer)=>createHash('sha256').update(data).digest('hex');

function failure(reason:string,verb:string) {
  if(/index\.lock|cannot lock ref|another git process/i.test(reason))return 'Git is locked. Wait for other operations to finish.';
  if(/authenticate|authentication|credential|could not read Username|host key verification|publickey/i.test(reason))return 'Check Git credentials and host verification locally.';
  if(/signing failed|failed to sign|gpg failed|pinentry/i.test(reason))return 'Check Git signing and unlock your signing key locally.';
  if(/identity unknown|auto-detect email|empty ident/i.test(reason))return 'Configure your Git name and email locally.';
  if(/non-fast-forward|fetch first|stale info/i.test(reason))return 'Remote changed. Fetch and compare before pushing.';
  if(/permission denied|access is denied|unable to unlink|unable to create file/i.test(reason))return 'Check file permissions and locks.';
  if(/could not resolve|unable to access|connection (?:refused|timed out|reset)/i.test(reason))return 'Check the network and remote settings.';
  if(verb==='commit'||/hook/i.test(reason))return 'Git did not complete the commit. Check hooks, author and signing locally.';
  return 'Git operation failed. Refresh and check the repository locally.';
}

export function gitEnvironment(){
  const env=childEnvironment();
  for(const key of Object.keys(env)){
    if(/^GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|PREFIX|CONFIG(?:_.*)?|.*PATHSPECS|ASKPASS|TRACE.*|GRAFT_FILE|SHALLOW_FILE|REPLACE_REF_BASE|ALLOW_PROTOCOL)$/i.test(key))delete env[key];
  }
  return {...env,GIT_NO_REPLACE_OBJECTS:'1',GIT_NO_LAZY_FETCH:'1'};
}

// Keep output private. Wait for the process and its pipes even when the HTTP caller disconnects.
export function gitRunner(path:string) {
  const bytes=(args:string[],options:Options={})=>new Promise<Buffer>((resolve,reject)=>{
    const env=gitEnvironment();
    Object.assign(env,{GIT_LITERAL_PATHSPECS:'1',GIT_OPTIONAL_LOCKS:'0',GIT_TERMINAL_PROMPT:'0',GIT_EDITOR:':',
      GIT_SEQUENCE_EDITOR:'false',GIT_NO_REPLACE_OBJECTS:'1',GIT_NO_LAZY_FETCH:'1',GCM_INTERACTIVE:'never',
      SSH_ASKPASS_REQUIRE:'never',LC_ALL:'C',...options.env});
    const command=['-c','core.askPass=','-c','core.fsmonitor=false','-c','credential.interactive=false',
      '-c','protocol.allow=never','-c','protocol.https.allow=always','-c','protocol.ssh.allow=always','-c','protocol.file.allow=always',
      '-c','submodule.recurse=false','-c','maintenance.auto=false','-c','gc.auto=0',...args];
    const win=process.platform==='win32';
    const child=spawn('git',command,{cwd:path,env,windowsHide:true,detached:!win,stdio:'pipe'});
    const output:Buffer[]=[],errors:Buffer[]=[];
    let size=0,stopped=0;
    const stop=(code:number)=>{
      if(stopped)return;
      stopped=code;
      if(!child.pid)return;
      if(win)spawn('taskkill.exe',['/pid',String(child.pid),'/t','/f'],{windowsHide:true,stdio:'ignore'}).on('error',()=>child.kill());
      else try{process.kill(-child.pid,'SIGKILL');}catch{child.kill();}
    };
    const timer=setTimeout(()=>stop(504),options.timeout??30_000);
    const collect=(to:Buffer[])=>(chunk:Buffer)=>{
      size+=chunk.length;
      if(size>12*1024*1024)stop(413);else to.push(chunk);
    };
    child.stdout.on('data',collect(output));
    child.stderr.on('data',collect(errors));
    child.stdin.on('error',(e:NodeJS.ErrnoException)=>{if(e.code!=='EPIPE')stop(409);});
    child.on('error',()=>{stopped=409;});
    child.on('close',code=>{
      clearTimeout(timer);
      try{
        if(stopped===504)fail('Git timed out. Refresh and verify the result before retrying.',504);
        if(stopped===413)fail('Git output is too large. Narrow the selection locally.',413);
        if(stopped||code===null)fail('Git did not finish. Check Git locally.');
        if(code!==0&&!options.allowed?.includes(code))fail(failure(Buffer.concat(errors).toString(),args[0]));
        resolve(Buffer.concat(output));
      }catch(error){reject(error);}
    });
    child.stdin.end(options.input);
  });
  return {bytes,git:async(args:string[],options?:Options)=>(await bytes(args,options)).toString('utf8')};
}
