import {createHash} from 'node:crypto';
import type {LocalIntakeSource} from '../harness.ts';
import {git,type Projects} from '../projects.ts';
import {checkedContent} from '../shared/knowledge.ts';
import {HarnessStore,HarnessStoreError} from './store.ts';
import {freezeWorkflowTemplate} from './templates.ts';

type Event={source:LocalIntakeSource;ruleId:string;windowKey?:string;commitSha?:string};
const ruleId=/^[a-z0-9][a-z0-9-]{0,63}$/,sha=/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const invalid=()=>new HarnessStoreError(400,'Invalid local intake rule');
function bounded(value:unknown,fallback:number,max:number){
  if(value===undefined)return fallback;
  if(typeof value!=='number'||!Number.isSafeInteger(value)||value<1||value>max)throw invalid();
  return value;
}

export async function receiveLocalEvent(store:HarnessStore,projects:Projects,projectId:string,event:Event,beforeCreate?:()=>void){
  if(!ruleId.test(event.ruleId)||!['ci','timer','local'].includes(event.source))throw new HarnessStoreError(400,'Invalid local event source');
  const key=event.source==='ci'?event.commitSha:event.windowKey;
  if(!key||(event.source==='ci'?(!sha.test(key)||event.windowKey!==undefined):(!/^[a-zA-Z0-9_.:-]{1,128}$/.test(key)||event.commitSha!==undefined)))throw new HarnessStoreError(400,'A CI event needs its commit SHA. A local or timer event needs its window key.');
  const prior=store.localIntakeReceipt(projectId,event.source,event.ruleId,key);
  if(prior)return prior;
  const cwd=await projects.gitRoot(projectId),commit=(await git(cwd,['rev-parse','--verify','HEAD^{commit}'])).trim();
  if(!sha.test(commit)||(event.source==='ci'&&key!==commit))throw new HarnessStoreError(409,'The event commit is no longer the project head');
  const path='.agents/intake-rules.json',entry=await git(cwd,['ls-tree',commit,'--',path]);
  const blob=/^100(?:644|755) blob ([0-9a-f]+)\t\.agents\/intake-rules\.json\r?\n?$/.exec(entry)?.[1];
  if(!blob)throw new HarnessStoreError(403,'The project has no committed local intake rules');
  const size=Number((await git(cwd,['cat-file','-s',blob])).trim());
  if(!Number.isSafeInteger(size)||size<1||size>16*1024)throw invalid();
  let policy;
  try{policy=JSON.parse(await git(cwd,['cat-file','blob',blob],5000,16*1024));}catch{throw invalid();}
  if(policy?.version!==1||!Array.isArray(policy.rules)||policy.rules.length>32)throw invalid();
  const matches=policy.rules.filter((r:any)=>r?.id===event.ruleId&&r.source===event.source);
  if(!matches.length)throw new HarnessStoreError(403,'The project has not enabled this event rule');
  const rule=matches[0];
  if(matches.length!==1||Object.keys(rule).some(key=>!['id','source','title','text','templateId','cooldownSeconds','maxPending'].includes(key))
    ||typeof rule.title!=='string'||!rule.title.trim()||typeof rule.text!=='string'||!rule.text.trim()
    ||(rule.templateId!==undefined&&(typeof rule.templateId!=='string'||!ruleId.test(rule.templateId))))throw invalid();
  try{checkedContent(rule.title,4096);checkedContent(rule.text,8192);}catch{throw invalid();}
  const cooldownMs=bounded(rule.cooldownSeconds,60,86400)*1000,maxPending=bounded(rule.maxPending,1,16);
  const workflow=await freezeWorkflowTemplate(projects,projectId,rule.templateId);
  if(workflow.baseCommit!==commit)throw new HarnessStoreError(409,'Project policy changed while admitting the event');
  const commandId='event-'+createHash('sha256').update(JSON.stringify([projectId,event.source,event.ruleId,key])).digest('hex');
  beforeCreate?.();
  return store.command(projectId,{type:'create',commandId,expectedVersion:0,title:rule.title,text:rule.text,templateId:rule.templateId},
    workflow,{source:event.source,ruleId:event.ruleId,key,policyCommit:commit,cooldownMs,maxPending});
}
