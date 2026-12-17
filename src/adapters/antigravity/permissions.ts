import {open,readdir} from 'node:fs/promises';
import {isAbsolute,join,relative,resolve,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import type {NativePermissionEvidence,NativePermissionPreset,NativePermissionSource} from '../../shared/agents.ts';

const scope=(state:NativePermissionSource['state']):NativePermissionSource=>({state,categories:[]});
const record=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);
const appPresets:Record<string,NativePermissionPreset>={
  AGENT_PERMISSION_PRESET_AUTO:'auto',AGENT_PERMISSION_PRESET_DEFAULT:'default',
  AGENT_PERMISSION_PRESET_REQUEST_REVIEW:'review',AGENT_PERMISSION_PRESET_TURBO:'turbo',
};
const cliModes:Record<string,NativePermissionPreset>={auto:'auto',default:'default','accept-edits':'accept-edits',plan:'plan'};
const cliPermissions:Record<string,NativePermissionPreset>={'request-review':'review','proceed-in-sandbox':'default',strict:'strict','always-proceed':'turbo'};
const knownActions=new Set(['read_file','write_file','read_url','execute_url','download_url','command','unsandboxed','mcp']);

async function readConfig(path:string):Promise<Record<string,unknown>|'missing'|'unverified'>{
  try{
    const file=await open(path,'r');
    try{
      const stat=await file.stat();
      if(!stat.isFile()||stat.size>256*1024)return 'unverified';
      const buffer=Buffer.alloc(stat.size+1);
      const {bytesRead}=await file.read(buffer);
      if(bytesRead!==stat.size)return 'unverified';
      const parsed:unknown=JSON.parse(buffer.toString('utf8',0,bytesRead).replace(/^\uFEFF/,''));
      return record(parsed)?parsed:'unverified';
    }finally{await file.close();}
  }catch(error){
    return (error as NodeJS.ErrnoException).code==='ENOENT'?'missing':'unverified';
  }
}

function source(preset:NativePermissionPreset|undefined,rules:unknown,explicit:boolean):NativePermissionSource{
  const categories=new Set<string>();
  if(record(rules))for(const list of ['allow','ask','deny']){
    const entries=rules[list];
    if(Array.isArray(entries))for(const entry of entries){
      const action=typeof entry==='string'?/^([a-z_]+)\(.+\)$/.exec(entry)?.[1]:undefined;
      if(action&&knownActions.has(action))categories.add(action);
    }
  }
  return {state:explicit||categories.size?'configured':'default',...(preset&&{preset}),categories:[...categories].sort()};
}

const lookup=(presets:Record<string,NativePermissionPreset>,key:unknown)=>typeof key==='string'&&Object.hasOwn(presets,key)?presets[key]:undefined;
const appMode=(value:unknown)=>lookup(appPresets,value);
const appHasPolicy=(settings:Record<string,unknown>)=>
  settings.permissionPreset!==undefined&&settings.permissionPreset!=='AGENT_PERMISSION_PRESET_UNSPECIFIED'||
  settings.enableTerminalSandbox!==undefined||settings.nonWorkspaceFileAccessPolicy!==undefined||
  settings.autoExecutionPolicy!==undefined||settings.browserJsExecutionPolicy!==undefined;
const nonemptyRules=(rules:unknown,lists:readonly string[])=>rules!==undefined&&(!record(rules)||
  lists.some(list=>{const rows=rules[list];return rows!==undefined&&(!Array.isArray(rows)||rows.length>0);}));

async function sharedConfig(path:string){
  const config=await readConfig(join(path,'config.json'));
  if(!record(config))return scope(config==='missing'?'default':'unverified');
  const data=config.userSettings;
  if(data===undefined)return scope('default');
  if(!record(data))return scope('unverified');
  const preset=appMode(data.permissionPreset);
  return source(preset,data.globalPermissionGrants,appHasPolicy(data)||nonemptyRules(data.globalPermissionGrants,['allow','ask','deny']));
}

async function cliGlobal(home:string){
  const config=await readConfig(join(home,'.gemini','antigravity-cli','settings.json'));
  if(!record(config))return {source:scope(config==='missing'?'default':'unverified'),auto:false};
  const approval=lookup(cliPermissions,config.toolPermission);
  const mode=lookup(cliModes,config.agentMode);
  const preset=approval==='strict'||approval==='turbo'?approval:mode??approval;
  return {
    source:source(preset,config.permissions,config.agentMode!==undefined||config.toolPermission!==undefined||
      config.enableTerminalSandbox!==undefined||config.allowNonWorkspaceAccess!==undefined),
    auto:mode==='auto'&&(config.toolPermission===undefined||config.toolPermission==='request-review')&&
      (config.enableTerminalSandbox===undefined||config.enableTerminalSandbox===true)&&
      (config.allowNonWorkspaceAccess===undefined||config.allowNonWorkspaceAccess===true)&&
      !nonemptyRules(config.permissions,['ask','deny']),
  };
}

const pathKey=(path:string)=>process.platform==='win32'?resolve(path).toLowerCase():resolve(path);

async function projectConfig(folder:string,cwd:string):Promise<NativePermissionSource>{
  try{
    const files=(await readdir(folder,{withFileTypes:true})).filter(item=>item.isFile()&&item.name.endsWith('.json'));
    if(files.length>128)return scope('unverified');
    const key=pathKey(cwd);
    const result=await Promise.all(files.map(item=>readConfig(join(folder,item.name))));
    const matches=result.filter(row=>{
      if(!record(row)||!record(row.projectResources)||!Array.isArray(row.projectResources.resources))return false;
      return row.projectResources.resources.some(resource=>{
        if(!record(resource)||typeof resource.folderUri!=='string')return false;
        try{
          const subpath=relative(pathKey(fileURLToPath(resource.folderUri)),key);
          return !isAbsolute(subpath)&&subpath!=='..'&&!subpath.startsWith('..'+sep);
        }
        catch{return false;}
      });
    });
    if(matches.length>1||result.includes('unverified'))return scope('unverified');
    const match=matches[0];
    if(!record(match))return scope('default');
    if(match.settings!==undefined&&!record(match.settings))return scope('unverified');
    const settings=record(match.settings)?match.settings:{};
    return source(appMode(settings.permissionPreset),match.permissionGrants,
      appHasPolicy(settings)||nonemptyRules(match.permissionGrants,['allow','ask','deny']));
  }catch(error){
    return scope((error as NodeJS.ErrnoException).code==='ENOENT'?'default':'unverified');
  }
}

export async function readAntigravityPermissionSources(home:string|undefined,cwd:string){
  const config=home&&isAbsolute(home)?join(home,'.gemini','config'):undefined;
  const [app,cli,project]=config&&home
    ?await Promise.all([sharedConfig(config),cliGlobal(home),projectConfig(join(config,'projects'),cwd)])
    :[scope('unverified'),{source:scope('unverified'),auto:false},scope('unverified')] as const;
  const evidence:NativePermissionEvidence={app,cli:cli.source,project,approvals:['allow_once','reject_once'],writeScope:'unknown'};
  // Compatibility for clients without a Web selection. Shared files do not prove the active ACP mode.
  return {evidence,cliAuto:cli.auto&&app.state==='default'&&project.state==='default'};
}

export async function readAntigravityPermissions(home:string|undefined,cwd:string){
  return (await readAntigravityPermissionSources(home,cwd)).evidence;
}
