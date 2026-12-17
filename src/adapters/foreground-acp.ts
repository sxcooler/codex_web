import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {accessSync,constants,lstatSync,readFileSync,realpathSync,statSync} from 'node:fs';
import {basename,extname,isAbsolute,join} from 'node:path';
import type {EditorAgent} from '../shared/agents.ts';
import {acpConversationDriver} from './antigravity/conversation-driver.ts';
import {openAntigravityEditor} from './antigravity/interactive.ts';
import {webAntigravityEnv} from './antigravity/cli.ts';

export const foregroundConfigName='foreground-agents.json';
const windows=process.platform==='win32';
const localPath=(path:string)=>isAbsolute(path)&&(windows?/^[a-z]:[\\/]/i.test(path):!path.startsWith('//'));
const scripts=/^\.(?:exe|com|dll|jar|c?js|mjs|[cm]?ts|py|sh|ps1|rb|pl|bat|cmd)$/i;
const readObject=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);
const bounded=(value:unknown,max:number):value is string=>typeof value==='string'&&!!value.trim()&&value.length<=max&&!/[\x00-\x1f\x7f]/.test(value);
const envKeys=new Set('PATH HOME LANG LANGUAGE LC_ALL LC_CTYPE TMPDIR TMP TEMP USERPROFILE HOMEDRIVE HOMEPATH APPDATA LOCALAPPDATA PROGRAMDATA PROGRAMFILES PROGRAMFILES(X86) SYSTEMROOT SYSTEMDRIVE WINDIR COMSPEC OS XDG_CONFIG_HOME XDG_DATA_HOME XDG_CACHE_HOME XDG_STATE_HOME'.split(' '));

function fileFingerprint(path:string,cache:Map<string,{stamp:string;digest:string}>){
  const canonical=realpathSync(path);
  if(!localPath(canonical))throw new Error('ACP command must resolve to a local file.');
  const file=statSync(canonical,{bigint:true});
  if(!file.isFile()||file.size>256n*1024n*1024n)throw new Error('ACP command must be a local regular file within 256 MiB.');
  const stamp=[file.dev,file.ino,file.size,file.mtimeNs,file.ctimeNs].join('/');
  let value=cache.get(canonical);
  if(value?.stamp!==stamp){
    value={stamp,digest:createHash('sha256').update(readFileSync(canonical)).digest('hex')};
    cache.set(canonical,value);
  }
  return {canonical,digest:value.digest};
}

export function configuredForegroundAgents(dataDir:string,reserved:ReadonlySet<string>,warn:(message:string)=>void,
  verifyAcpProbe?:(agentId:string,scope:string,nativeSessionId:string)=>void):EditorAgent[]{
  let rows:unknown[];
  try{
    const file=join(dataDir,foregroundConfigName);
    const info=lstatSync(file);
    if(!info.isFile()||info.size>64*1024)throw new Error();
    const raw:unknown=JSON.parse(readFileSync(file,'utf8'));
    if(!readObject(raw)||!Array.isArray(raw.agents)||raw.agents.length>64)throw new Error();
    rows=raw.agents;
  }catch(error){
    if((error as NodeJS.ErrnoException).code!=='ENOENT')warn('Cannot read foreground-agents.json; configured agents are unavailable.');
    return [];
  }
  const counts=new Map<unknown,number>();
  for(const row of rows)if(readObject(row))counts.set(row.id,(counts.get(row.id)??0)+1);
  const agents:EditorAgent[]=[];
  const fingerprints=new Map<string,{stamp:string;digest:string}>();
  for(const [index,row] of rows.entries()){
    if(!readObject(row)||!bounded(row.id,64)||!/^[a-z][a-z0-9-]*$/.test(row.id)||reserved.has(row.id)||counts.get(row.id)!==1
      ||!bounded(row.label,80)||!bounded(row.command,4096)||!localPath(row.command)||windows&&extname(row.command).toLowerCase()!=='.exe'
      ||!Array.isArray(row.args)||row.args.length>64||!row.args.every(arg=>typeof arg==='string'&&arg.length<=4096&&!arg.includes('\0'))
      ||row.identityConfig!==undefined&&row.identityConfig!=='codex-profile'
      ||row.capabilities!==undefined&&(!readObject(row.capabilities)||Object.entries(row.capabilities).some(([key,value])=>
        !['attachments','queue'].includes(key)||typeof value!=='boolean'))
      ||Object.keys(row).some(key=>!['id','label','command','args','identityConfig','capabilities'].includes(key))){
      warn(`Skipping invalid or conflicting foreground-agents.json entry ${index+1}.`);
      continue;
    }
    const {id,label,command}=row,features=readObject(row.capabilities)?row.capabilities:{};
    const args:string[]=row.args;
    const commandFiles=args.map(arg=>arg.startsWith('--')&&arg.includes('=')?arg.slice(arg.indexOf('=')+1):arg)
      .filter(arg=>scripts.test(extname(arg)));
    if(!commandFiles.every(localPath)){
      warn(`Skipping foreground-agents.json entry ${index+1} with a relative launch file.`);
      continue;
    }
    const identity=()=>{
      try{
        const executable=fileFingerprint(command,fingerprints);
        accessSync(executable.canonical,constants.X_OK);
        const profile:Record<string,string>={};
        for(const key of row.identityConfig==='codex-profile'?['CODEX_HOME','CODEX_SQLITE_HOME']:[]){
          const value=process.env[key];
          if(!value)continue;
          if(!localPath(value))return;
          const directory=realpathSync(value);
          if(!localPath(directory)||!statSync(directory).isDirectory())return;
          profile[key]=directory;
        }
        const parts:unknown[]=[id,executable,args,commandFiles.map(path=>fileFingerprint(path,fingerprints))];
        if(Object.keys(profile).length)parts.push(profile);
        return {executable:executable.canonical,profile,scope:createHash('sha256').update(JSON.stringify(parts)).digest('hex')};
      }catch{return undefined;}
    };
    const pinned=identity();
    const commandIdentity=()=>pinned&&identity()?.scope===pinned.scope?pinned.scope:undefined;
    const open:typeof openAntigravityEditor=(cwd,nativeSessionId,options)=>openAntigravityEditor(cwd,nativeSessionId,{
      ...options,configuredAgent:label,oneTimePermissions:true,allowAttachments:features.attachments===true,launch:()=>{
        if(!pinned||!commandIdentity())throw new Error('The configured ACP executable or launch files are unavailable or changed.');
        const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>envKeys.has(key.toUpperCase())));
        const name=basename(pinned.executable);
        if(windows?name.toLowerCase()==='agy.exe':name==='agy')Object.assign(env,webAntigravityEnv);
        return spawn(pinned.executable,args,{cwd:dataDir,env:{...env,...pinned.profile},shell:false,stdio:'pipe',windowsHide:true,detached:!windows});
      },
    });
    agents.push({id,label,view:'standard',commandIdentity,available:async()=>!!commandIdentity(),
      conversation:acpConversationDriver({agentId:id,scope:commandIdentity,open,configuredAgent:label,
        attachments:features.attachments===true,queue:features.queue===true}),
      async models(cwd){
        const session=await open(cwd,undefined,{beforeBind:nativeId=>{
          const scope=commandIdentity();
          if(!scope)throw new Error('The configured ACP command changed during model discovery.');
          verifyAcpProbe?.(id,scope,nativeId);
        }});
        try{return {...session.catalog,attachmentTypes:session.attachmentTypes,sessionCapabilities:session.sessionCapabilities};}
        finally{await session.disconnect();}
      },
    });
  }
  return agents;
}
