import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import type {AgentPlugin} from '../../shared/agents.ts';
import {resolveAntigravityCli} from './cli.ts';

export function pluginInventory(raw:string):AgentPlugin[]{
  const rows=JSON.parse(raw);
  if(!Array.isArray(rows)||rows.length>1024)throw new Error('Invalid native plugin inventory.');
  const safe=(v:unknown):v is string=>typeof v==='string'&&v.length>0&&v.length<256&&!/[\u0000-\u001f\u007f]/.test(v);
  return rows.map(row=>{
    if(!safe(row?.name))throw new Error('Invalid native plugin entry.');
    return {name:row.name,...(safe(row.version)&&{version:row.version}),...(typeof row.enabled==='boolean'&&{enabled:row.enabled})};
  });
}

export async function antigravityPlugins(proxyFile?:string){
  const cli=await resolveAntigravityCli(proxyFile);
  if(!cli)throw new Error('Antigravity CLI is not installed.');
  const {stdout}=await promisify(execFile)(cli.file,['plugin','list','--json'],{
    cwd:import.meta.dirname,env:cli.env,windowsHide:true,timeout:6000,maxBuffer:512*1024,
  });
  return pluginInventory(stdout);
}
