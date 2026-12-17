import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {stat} from 'node:fs/promises';
import {promisify} from 'node:util';
import type {AgentCatalog,AgentModelDiscovery} from '../../shared/agents.ts';
import {resolveAntigravityCli,satisfiesCliVersion} from './cli.ts';

export const supportsModelDiscovery=(stdout:string)=>satisfiesCliVersion(stdout.trim(),'>=1.5.25');
const three=['low','medium','high'];
const four=[...three,'xhigh'];
// Verified with the codex-web ACP client, a closed metadata-only session and exact CLI variants.
const families=[
  {id:'gemini-4-neon',label:'Gemini 4 Neon',efforts:four},
  {id:'gemini-4-carbon',label:'Gemini 4 Carbon',efforts:three},
  {id:'gemini-4-hydrogen',label:'Gemini 4 Hydrogen',efforts:four},
  {id:'gemini-pro-orchestrator-neon',label:'Orchestrator (Neon)',efforts:[]},
  {id:'gemini-pro-orchestrator-argon',label:'Orchestrator (Argon)',efforts:[]},
  {id:'claude-opus-5-5',label:'Claude Opus 5.5',efforts:three},
  {id:'claude-sonnet-5-5',label:'Claude Sonnet 5.5',efforts:three},
];
const variantIds=({id,efforts}:typeof families[number])=>efforts.length?efforts.map(effort=>id+'-'+effort):[id];
const execute=promisify(execFile);
const identifier=(value:unknown):value is string=>typeof value==='string'&&/^[a-z0-9][a-z0-9._-]{0,255}$/.test(value);
const sameChoices=(a:string[],b:string[])=>a.length===b.length&&a.every(value=>b.includes(value));
const unavailable=(failure:AgentModelDiscovery['failure']):AgentCatalog=>({models:[],discovery:{source:'cli',candidates:[],failure}});

export function parseAntigravityVariants(stdout:string){
  const rows=stdout.trim().split(/\r?\n/);
  if(rows.length>256)throw new Error('Antigravity model catalog exceeds the row limit.');
  const variants=new Map<string,string>();
  for(const row of rows){
    const [id,label,...extra]=row.split('\t');
    if(!identifier(id)||!label?.trim()||label.length>256||/[\x00-\x1f\x7f]/.test(label)||extra.length||variants.has(id))
      throw new Error('Antigravity returned an invalid model catalog.');
    variants.set(id,label);
  }
  return variants;
}

function command(stdout:string,name:'model'|'effort'){
  const result=JSON.parse(stdout);
  if(result?.status!=='SUCCESS'||result.conversation_id!==''||result.num_turns!==0||result.usage?.total_tokens!==0||
    Object.entries(result.usage).some(([key,value])=>key.endsWith('_tokens')&&value!==0)||
    result.command?.name!==name||!result.command.data||typeof result.command.data!=='object'||Array.isArray(result.command.data))
    throw new Error('Antigravity did not confirm a metadata-only '+name+' query.');
  return result.command.data;
}

export function parseAntigravityModelCatalog(stdout:string,modelJson?:string,effortJson?:string):AgentCatalog{
  const variants=parseAntigravityVariants(stdout);
  const model=modelJson===undefined?undefined:command(modelJson,'model');
  const effort=effortJson===undefined?undefined:command(effortJson,'effort');
  if(model&&(!identifier(model.id)||typeof model.label!=='string'||!model.label.trim()||model.label.length>256||
    typeof model.is_default!=='boolean'||model.effort!==undefined&&!identifier(model.effort)))
    throw new Error('Antigravity returned invalid current model metadata.');
  if(effort&&(typeof effort.adjustable!=='boolean'||effort.current!==undefined&&!identifier(effort.current)||
    effort.available!==undefined&&(!Array.isArray(effort.available)||effort.available.length>32||!effort.available.every(identifier)||
      new Set(effort.available).size!==effort.available.length)||
    effort.adjustable&&(!effort.available?.includes(effort.current))||!effort.adjustable&&(effort.available?.length??0)>1))
    throw new Error('Antigravity returned invalid thinking level metadata.');

  const used=new Set<string>();
  let current:AgentModelDiscovery['current'];
  const models=families.flatMap(family=>{
    const ids=variantIds(family);
    const members=[...variants.keys()].filter(id=>id===family.id||id.startsWith(family.id+'-'));
    if(!sameChoices(ids,members))return [];
    if(model&&ids.includes(model.id)){
      if(effort&&(model.effort!==effort.current||!sameChoices(family.efforts,effort.available??[])))return [];
      if(model.id!==(model.effort?family.id+'-'+model.effort:family.id))return [];
      current={model:family.id,...(model.effort?{effort:model.effort}:{})};
    }
    for(const id of ids)used.add(id);
    return [{...family,efforts:[...family.efforts]}];
  });
  return {models,discovery:{source:'cli',current,candidates:[...variants].filter(([id])=>!used.has(id))
    .map(([id,label])=>({id,label,availability:'unverified'}))}};
}

export function antigravityModelDiscovery(proxyFile?:string){
  const pending=new Map<string,Promise<AgentCatalog>>();
  const cache=new Map<string,{until:number;refresh?:number;result:AgentCatalog}>();
  const versions=new Map<string,Promise<string>>();
  return async (cwd:string,owner:string,refresh?:number):Promise<AgentCatalog>=>{
    try{
      const cli=await resolveAntigravityCli(proxyFile);
      if(!cli)return unavailable('not-installed');
      const binary=await stat(cli.file);
      const config=createHash('sha256').update(JSON.stringify(cli.env)).digest('hex');
      const executable=JSON.stringify([cli.file,binary.size,binary.mtimeMs,binary.ctimeMs,config]);
      const run=(args:string[],timeout:number)=>{
        const child=execute(cli.file,args,{cwd,env:cli.env,timeout,maxBuffer:64*1024,windowsHide:true,shell:false});
        child.child.stdin?.end();
        return child.then(({stdout})=>stdout);
      };
      const key=JSON.stringify([owner,cwd,executable]);
      const inFlight=pending.get(key);
      if(inFlight)return await inFlight;
      const cached=cache.get(key);
      if(cached&&cached.until>Date.now()&&(refresh===undefined||refresh===cached.refresh))return cached.result;
      const read=(async()=>{
        let detected=versions.get(executable);
        if(!detected){
          detected=run(['--version'],4000).catch(error=>{versions.delete(executable);throw error;});
          if(versions.size>=8)versions.delete(versions.keys().next().value!);
          versions.set(executable,detected);
        }
        if(!supportsModelDiscovery(await detected))return unavailable('unsupported-version');
        const query=(name:string)=>run(['-p','/'+name,'--output-format','json'],12_000);
        const [listed,selected,effort]=await Promise.allSettled([run(['models'],24_000),query('model'),query('effort')]);
        if(listed.status==='rejected')throw listed.reason;
        const result=parseAntigravityModelCatalog(listed.value,selected.status==='fulfilled'?selected.value:undefined,
          effort.status==='fulfilled'?effort.value:undefined);
        if(cache.size>=64)cache.delete(cache.keys().next().value!);
        cache.set(key,{until:Date.now()+300_000,refresh,result});
        return result;
      })().finally(()=>pending.delete(key));
      pending.set(key,read);
      return await read;
    }catch(error){
      const details=typeof error==='object'&&error?String(('stderr' in error?error.stderr:undefined)??('message' in error?error.message:'')):'';
      return unavailable(/\b(?:not logged in|not signed in|sign in with agy|please (?:sign|log) in)\b/i.test(details)?'not-signed-in':'read-failed');
    }
  };
}
