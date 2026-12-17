import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {promisify} from 'node:util';
import type {AgentUsageGroup,AgentUsageReading,AgentUsageReason,AgentUsageRequest,AgentUsageWindow} from '../../shared/agent-usage.ts';
import {resolveAntigravityCli,satisfiesCliVersion} from './cli.ts';

const source='antigravity-cli' as const;
const unavailable=(reason:AgentUsageReason):AgentUsageReading=>({status:'unavailable',source,reason});
const execute=promisify(execFile);
const groupDefinitions=[{id:'gemini',label:'Gemini Models',shortLabel:'Gemini'},{id:'3p',label:'Claude and GPT models',shortLabel:'Claude/GPT'}] as const;
const quotaWindows=[{name:'weekly',minutes:10080},{name:'5h',minutes:300}] as const;

export function supportsUsageSubcommand(stdout:string){
  return satisfiesCliVersion(stdout.trim(),'>=1.5.23');
}

function selectedGroup(model:string|undefined){
  if(!model)return;
  model=model.replace(/-(?:low|medium|high|xhigh|max|thinking)$/,'');
  if(/^gemini-\d+(?:\.\d+)*-[a-z0-9-]+$/.test(model))return 'gemini';
  if(/^claude-(?:(?:opus|sonnet|haiku)-\d[\d.-]*|\d[\d.-]*-(?:opus|sonnet|haiku))$/.test(model)||/^gpt-(?:oss-)?\d[a-z0-9.-]*$/.test(model))return '3p';
}

function resetTime(value:unknown){
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(value))return;
  const parsed=new Date(value),stamp=parsed.getTime();
  if(Number.isFinite(stamp)&&stamp>=0&&parsed.toISOString().slice(0,19)===value.slice(0,19))return Math.floor(stamp/1000);
}

function failureReason(text:unknown):AgentUsageReason|undefined{
  if(typeof text!=='string')return;
  if(/\bauthentication required\b/i.test(text))return 'not-logged-in';
  if(/\b(?:ECONNREFUSED|ECONNRESET|ENETUNREACH|ENOTFOUND|EAI_AGAIN|no such host|network is unreachable|connection refused)\b/i.test(text))return 'network-failed';
}

function parseUsage(stdout:string,readAt:number):AgentUsageReading{
  let data;
  try{data=JSON.parse(stdout);}catch{return unavailable('unrecognized-output');}
  if(data?.status==='ERROR')return unavailable(failureReason(data.error)??'read-failed');
  const entries=data?.command?.data?.groups;
  if(data?.status!=='SUCCESS'||data.conversation_id!==''||data.num_turns!==0||data.usage?.total_tokens!==0||
    data.command?.name!=='usage'||!Array.isArray(entries)||entries.length>16)return unavailable('unrecognized-output');
  const groups:AgentUsageGroup[]=[];
  for(const {id,label,shortLabel} of groupDefinitions){
    const matches=entries.filter(entry=>entry?.name===label);
    if(matches.length!==1||!Array.isArray(matches[0].buckets)||matches[0].buckets.length>16)continue;
    const windows:AgentUsageWindow[]=[];
    for(const {name,minutes} of quotaWindows){
      const found=matches[0].buckets.filter((entry:unknown)=>entry&&typeof entry==='object'&&'id' in entry&&entry.id===`${id}-${name}`);
      if(found.length!==1||found[0].window!==name)continue;
      const fraction=found[0].remaining_fraction,reset=resetTime(found[0].reset_time);
      windows.push({durationMinutes:minutes,
        ...(typeof fraction==='number'&&Number.isFinite(fraction)&&fraction>=0&&fraction<=1?{remainingPercent:fraction*100}:{}),
        ...(reset===undefined?{}:{resetsAt:reset}),
      });
    }
    groups.push({id,label,shortLabel,windows,expectedWindows:quotaWindows.length});
  }
  if(!groups.length)return unavailable('unrecognized-output');
  return {status:'ready',source,scope:'view',readAt,groups};
}

function projectUsage(reading:AgentUsageReading,model:string|undefined):AgentUsageReading{
  if(!reading.groups)return reading;
  const group=reading.groups.find(entry=>entry.id===selectedGroup(model));
  return group?{...reading,group}:model?{...reading,reason:'no-matching-group'}:reading;
}

export function parseAntigravityUsage(stdout:string,model:string|undefined,readAt:number):AgentUsageReading{
  return projectUsage(parseUsage(stdout,readAt),model);
}

function run(cli:{file:string;env:NodeJS.ProcessEnv},args:string[],timeout:number){
  const result=execute(cli.file,args,{cwd:tmpdir(),env:cli.env,windowsHide:true,timeout,maxBuffer:64*1024});
  result.child.stdin?.end();
  return result;
}

async function sampleUsage(cli:NonNullable<Awaited<ReturnType<typeof resolveAntigravityCli>>>):Promise<AgentUsageReading>{
  try{
    const version=await run(cli,['--version'],2000);
    if(version.stderr.trim()||!supportsUsageSubcommand(version.stdout))return unavailable('unsupported-version');
    const help=await run(cli,['usage','--help'],2000);
    const helpText=help.stdout+'\n'+help.stderr;
    if(!/^Usage: agy(?:\.exe)? usage \[flags\]\s*$/mi.test(helpText)||!/^\s+--output-format[ \t]+.*\bjson\b/m.test(helpText))return unavailable('unsupported-version');
    const result=await run(cli,['usage','--output-format','json'],12000);
    if(result.stderr.trim())return unavailable(failureReason(result.stderr)??'unrecognized-output');
    return parseUsage(result.stdout,Date.now());
  }catch(error){
    const {stdout,stderr}=error as {stdout?:string;stderr?:string};
    const reason=failureReason(stderr)??(stdout?parseUsage(stdout,0).reason:undefined);
    return unavailable(reason==='unrecognized-output'||!reason?'read-failed':reason);
  }
}

const inFlight=new Map<string,{started:number;result:Promise<AgentUsageReading>}>();

export async function antigravityUsage(model:string|undefined,{authorizedContext,freshAfter}:AgentUsageRequest,proxyFile?:string):Promise<AgentUsageReading>{
  const cli=await resolveAntigravityCli(proxyFile).catch(()=>null);
  if(cli===null)return unavailable('read-failed');
  if(!cli)return unavailable('not-installed');
  const key=createHash('sha256').update(JSON.stringify([authorizedContext,cli.file,cli.env])).digest('hex');
  for(;;){
    const previous=inFlight.get(key);
    if(previous){
      if(freshAfter===undefined||previous.started>=freshAfter)return projectUsage(await previous.result,model);
      // A resumed view waits for the prior process, then joins or starts a new sample.
      await previous.result;
      continue;
    }
    const started=performance.now(),result=sampleUsage(cli).finally(()=>inFlight.delete(key));
    inFlight.set(key,{started,result});
    return projectUsage(await result,model);
  }
}
