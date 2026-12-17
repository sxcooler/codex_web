import {normalize} from 'node:path';
import {git,pathKey,type Project,type Projects} from '../projects.ts';
import type {Runtime} from '../codex/runtime.ts';
import type {ConversationTurns} from '../orchestration/conversation-turns.ts';
import type {ConversationIdentity} from '../orchestration/conversation-identities.ts';
import type {EditorConversations} from '../orchestration/editor-conversations.ts';
import type {ConversationTurn} from '../shared/conversation-turns.ts';
import type {AgentChatTurn} from '../shared/agents.ts';
import {isFinished,lastKnownActivity,orderedActivity,withEarlierActivity,type ActivityDays,type ActivityFrame,type ActivityHistory,type ActivityKind,type ActivityRow,type ActivityState,type ActivitySubagent} from '../shared/workbench.ts';
import type {MetadataStore} from './metadata.ts';
import {ActivityIndex} from './activity-index.ts';
import {activityExcerpt,activityHistoryStart,evidenceKey,WorkbenchHistory,WorkbenchSummaries,type ActivityAccess,type ActivityRecord} from './workbench-history.ts';

type Turn=ConversationTurn|AgentChatTurn;
type NativeChange={threadId:string;kind:string;patch:{state?:{pending?:{requestId:string;method:string;params?:{turnId?:string}}[]};
  thread?:{status?:{type?:string}};
  turn?:{id?:string;status?:string;startedAt?:number;completedAt?:number;items?:any[]};
  item?:{turnId?:string;item:{type:string;id?:string;status?:string;text?:string;tool?:string;senderThreadId?:string;
    receiverThreadIds?:string[];agentsStates?:Record<string,{status?:string}>};completed?:boolean}}};
type Account=NonNullable<Awaited<ReturnType<Runtime['conversationAttentionAccount']>>>;
type Observation={source:'editor'|'native';scope:string;sourceId:string;path?:string;account?:string;detached?:boolean};
type NativeHistory=NonNullable<Awaited<ReturnType<Runtime['activityHistory']>>>;
const safeTitle=(value:unknown)=>typeof value==='string'?value.replace(/\s+/g,' ').trim().slice(0,120):'';
const keyOf=(path:string)=>pathKey(normalize(path.replace(/^\\\\\?\\/,'')));
const idOf=(id:string)=>'conversation:'+id;
const rawKey=(source:string,id:string)=>source+':'+id;
const nativeKey=(id:string)=>rawKey('native',id);
const wallTime=(value:unknown)=>typeof value==='number'&&Number.isFinite(value)&&value>0?Math.trunc(value<10_000_000_000?value*1000:value):undefined;
const terminalState=(value?:string):ActivityState|undefined=>value==='completed'?'completed':value==='failed'?'failed':value==='interrupted'?'cancelled':undefined;
const historyLimit=500;

function milestone(turn:Turn){
  const pending=turn.pending?.[0];
  const requestId=turn.permission?.id??pending?.id;
  const state:ActivityState=turn.status==='preparing'||turn.status==='dispatching'?'queued':
    turn.status==='running'&&requestId?(turn.permission?'approval':pending!.kind):turn.status;
  const tool=turn.toolSteps?.at(-1);
  const kind:ActivityKind=state!=='running'?state:tool?
    tool.status==='completed'?'toolDone':tool.status==='failed'?'toolFailed':'tool':turn.reply?'reply':'running';
  return {state,kind,requestId:state==='approval'||state==='input'?requestId:undefined,
    eventId:state==='running'?tool?.id:requestId,label:state==='running'?safeTitle(tool?.title)||undefined:undefined};
}

function nativeMilestone(change:NativeChange):ActivityKind|undefined{
  const item=change.patch.item;
  if(!item)return;
  if(item.item.status==='failed')return 'toolFailed';
  switch(item.item.type){
    case 'commandExecution':return item.completed?'toolDone':'command';
    case 'fileChange':return item.completed?'edited':'tool';
    case 'reasoning':return 'thinking';
    case 'plan':return 'plan';
    case 'agentMessage':return 'reply';
    case 'mcpToolCall':case 'webSearch':case 'dynamicToolCall':return item.completed?'toolDone':'tool';
  }
}

// The local administrator owns editor data. Native access is scoped to both the data home and the verified account.
export function createWorkbench(runtime:Runtime|undefined,turns:ConversationTurns,metadata:MetadataStore,projects:Projects){
  const index=new ActivityIndex();
  const journal=metadata.db?new WorkbenchHistory(metadata.db,Date.now()):undefined;
  let editor:EditorConversations|undefined;
  let ownsHarnessThread:((threadId:string)=>boolean)|undefined;
  let projectList:Project[]=[];
  let projectRead:Promise<void>|undefined,projectReadAt=0;
  const observations=new Map<string,Observation>();
  const mergedAliases=new Set<string>();
  const gitBranches=new Map<string,{until:number;branch?:string;read?:Promise<string|undefined>}>();
  const retiredRuns=new Map<string,Set<string>>();
  const pendingHistory=new Map<string,ActivityRecord>();
  const nativeOwners=new Map<string,string>();
  const nativeChecks=new Map<string,{change:NativeChange;running:boolean;retryAt:number}>();
  const nativeChildren=new Map<string,ActivitySubagent&{parent:string}>();
  const childTerminals=new Set<string>();
  let account:Account|undefined,checking:Promise<void>|undefined;
  // The last verified identity is for display only. Never retain the old runtime or reuse its proof for new work.
  let displayAccount:Pick<Account,'scope'|'identity'>|undefined;
  let nativeScan:{before:number;scannedAt:number;until:number;complete:boolean;known:Set<string>;records:ActivityRecord[]}|undefined;
  let loadingNative:Promise<void>|undefined;
  let historyTimer:ReturnType<typeof setTimeout>|undefined;
  let closed=false,limited=false,subscribers=0,retryAccountAt=0,lastPruned=0;
  const connected=()=>!!runtime?.isRunning?.()&&!!runtime.currentConversationScope?.();
  const coverage=()=>index.coverage(limited,!connected());
  const failed=()=>{limited=true;coverage();};
  const projectFor=(path?:string)=>path?projectList.find(item=>keyOf(item.path)===path)?.id:undefined;
  const summarizer=journal&&runtime?.summarizeActivity?new WorkbenchSummaries(journal,
    (cwd,prompt,count,signal)=>runtime.summarizeActivity(cwd,prompt,count,signal),()=>runtime.activityGenerationReady?.()??true,
    ()=>index.summaryChanged()):undefined;
  const localAccess=()=>editor?{scope:'editor:'+editor.conversationScope}:undefined;
  const currentNativeAccess=()=>account?.current()?{scope:'native:'+account.scope,account:account.identity}:undefined;
  const displayAccess=()=>displayAccount?{scope:'native:'+displayAccount.scope,account:displayAccount.identity}:undefined;
  const nativeStale=()=>!!displayAccount&&(!account?.current()||nativeScan?.until===0);

  function checkAccount(){
    if(checking)return checking;
    if(account?.current()||!connected()||!runtime?.conversationAttentionAccount)return Promise.resolve();
    retryAccountAt=Date.now()+15_000;
    const request=runtime.conversationAttentionAccount().then(value=>{
      if(closed||checking!==request||!value?.current())return;
      if(displayAccount&&(displayAccount.scope!==value.scope||displayAccount.identity!==value.identity))resetNative();
      account=value;
      displayAccount={scope:value.scope,identity:value.identity};
      for(const observation of observations.values())if(observation.source==='native'&&observation.scope===runtime.currentConversationScope()){
        observation.account??=value.identity;
        rememberNativeOwner(observation,observation.account);
      }
      for(const [id,record] of pendingHistory){
        pendingHistory.delete(id);
        if(record.access.scope==='native:'+runtime.currentConversationScope()&&(!record.access.account||record.access.account===value.identity)){
          save({...record,access:{...record.access,account:value.identity}});
        }
      }
      if(subscribers){index.summaryChanged();index.refresh();}
    }).catch(()=>{ /* Rows with an unverified account remain withheld. */ }).finally(()=>{if(checking===request)checking=undefined;});
    return checking=request;
  }

  function canonical(observation:Observation){
    const {source,scope,sourceId}=observation;
    return (source==='native'?turns.nativeOwner(scope,sourceId):undefined)??metadata.conversations.findByAlias(source,scope,sourceId)?.conversationId;
  }

  function hidden(conversationId?:string,threadId?:string){
    if(threadId&&(runtime?.conversationArchiveObservation?.({id:threadId})||runtime?.activityHeader?.(threadId)?.archived||ownsHarnessThread?.(threadId)))return true;
    if(!conversationId)return false;
    const flags=metadata.management.read(conversationId);
    return flags.archived||flags.hidden||flags.pending?.field==='archived';
  }

  function validCommand(id:string,agentId:string){
    if(!editor?.activityDetails)return true;
    try{return editor.activityDetails(id).agentId===agentId;}catch{return false;}
  }

  function visibleRow(row:ActivityRow,observation?:Observation):ActivityRow|undefined {
    if(row.taskId||hidden(row.conversationId,row.threadId))return;
    if(observation?.source==='native'){
      if(observation.account){
        if(displayAccount?.scope!==observation.scope||displayAccount.identity!==observation.account)return;
      }else if(!connected()||runtime!.currentConversationScope()!==observation.scope)return;
      if(observation.detached)row=lastKnownActivity(row);
    }
    if(row.editorId&&!validCommand(row.editorId,metadata.conversations.findById?.(row.conversationId??'')?.agentId??row.agent))return;
    if(row.projectId&&!projectList.some(item=>item.id===row.projectId)&&!observation?.path)return;
    const projectId=observation?.path?projectFor(observation.path)??row.projectId:row.projectId;
    if(projectId&&!projectList.some(item=>item.id===projectId))return;
    return projectId===row.projectId?row:{...row,projectId};
  }

  function forget(id:string){
    observations.delete(id);index.remove(id);
  }

  function clearNativeRequests(){
    account=undefined;checking=undefined;loadingNative=undefined;retryAccountAt=0;
    nativeChecks.clear();nativeChildren.clear();childTerminals.clear();pendingHistory.clear();
  }

  function suspendNative(){
    clearNativeRequests();
    if(nativeScan)nativeScan.until=0;
    for(const [id,observation] of observations)if(observation.source==='native'){
      if(!displayAccount||observation.scope!==displayAccount.scope||observation.account!==displayAccount.identity)forget(id);
      else observation.detached=true;
    }
    summarizer?.invalidate();
    coverage();
    index.refresh();
  }

  function nativeReady(){
    if(closed||!subscribers)return;
    coverage();
    if(connected()&&!account?.current()&&Date.now()>=retryAccountAt)void checkAccount();
  }

  function accountChanged(event?:{method?:string;signedOut?:boolean}){
    if(event?.method==='account/rateLimits/updated')return;
    // The first account/read after startup can announce the existing login. Recheck
    // that identity before retiring the snapshot. A logout always revokes it now.
    if(event?.method==='account/updated'&&!event.signedOut&&!account&&displayAccount){
      clearNativeRequests();
      nativeReady();
      return;
    }
    resetNative(event);
  }

  function resetNative(event?:{method?:string}){
    clearNativeRequests();
    displayAccount=undefined;nativeScan=undefined;
    for(const [id,observation] of observations)if(observation.source==='native'){
      if(event?.method==='account/updated')rememberNativeOwner(observation,observation.account??'unverified');
      forget(id);
    }
    summarizer?.invalidate();
    index.visibilityChanged();coverage();
  }

  function accountFor(observation:Observation){
    return observation.source==='editor'?{scope:'editor:'+observation.scope}:
      {scope:'native:'+observation.scope,account:observation.account??(account?.current()?account.identity:undefined)};
  }

  function nativeOwnerKey(observation:Observation){return JSON.stringify([observation.scope,observation.sourceId]);}

  function rememberNativeOwner(observation:Observation,owner:string){
    const key=nativeOwnerKey(observation);
    if(nativeOwners.has(key))return;
    nativeOwners.set(key,owner);
    if(nativeOwners.size>4096)nativeOwners.delete(nativeOwners.keys().next().value!);
  }

  function nativeTitle(id?:string){
    if(!id||!metadata.db)return '';
    const stored=metadata.db.prepare("SELECT json_extract(header,'$.name') AS name FROM conversation_native_headers WHERE conversationId=?").get(id);
    return safeTitle(stored?.name);
  }

  function save(record:ActivityRecord){
    if(!journal||closed)return;
    const {row,access}=record;
    if(access.scope.startsWith('native:')){
      const verified=currentNativeAccess();
      if(!verified){
        if(pendingHistory.size<historyLimit)pendingHistory.set(evidenceKey(record),record);
        if(Date.now()>=retryAccountAt)void checkAccount();
        return;
      }
      if(access.scope!==verified.scope||access.account&&access.account!==verified.account)return;
      record={...record,access:verified};
    }
    if(journal.record(record))historyChangedSoon();
  }

  function historyChangedSoon(){
    if(!subscribers||historyTimer)return;
    historyTimer=setTimeout(()=>{historyTimer=undefined;index.summaryChanged();},150);
    historyTimer.unref();
  }

  function saveFinished(row:ActivityRow|undefined,observation:Observation,result?:string){
    if(!row||!isFinished(row.state))return;
    const {requestId,queued,runningSubagents,...record}=row;
    save({row:record,access:accountFor(observation),path:observation.path,result});
  }

  function acceptRun(key:string,row:ActivityRow|undefined,run:string,previousRun=row?.roundId??row?.turnId){
    let old=retiredRuns.get(key);
    if(old?.has(run))return false;
    if(previousRun&&previousRun!==run){
      if(!old)retiredRuns.set(key,old=new Set());
      old.add(previousRun);
      if(old.size>64)old.delete(old.values().next().value!);
      if(retiredRuns.size>2048)retiredRuns.delete(retiredRuns.keys().next().value!);
    }
    return true;
  }

  function move(observation:Observation,id:string){
    const previous=rawKey(observation.source,observation.sourceId);
    if(previous===id)return false;
    const account=accountFor(observation);
    const conversationId=id.slice('conversation:'.length);
    const moved=index.move(previous,id,conversationId);
    if(moved)observations.delete(previous);
    const aliasKey=JSON.stringify([account,previous,id]);
    if(!mergedAliases.has(aliasKey)){
      journal?.alias(account,previous,{id,conversationId});
      mergedAliases.add(aliasKey);
      if(mergedAliases.size>4096)mergedAliases.delete(mergedAliases.values().next().value!);
    }
    for(const [key,record] of pendingHistory)if(record.row.id===previous&&record.access.scope===account.scope){
      pendingHistory.delete(key);
      const next={...record,row:{...record.row,id,conversationId}};
      pendingHistory.set(evidenceKey(next),next);
    }
    return moved;
  }

  function refreshBranch(row:ActivityRow|undefined,observation:Observation,result?:string){
    const project=projectList.find(item=>item.id===row?.projectId);
    if(!row||row.branch||!project||keyOf(project.path)!==observation.path||typeof projects.resolve!=='function')return;
    const now=Date.now();
    let cached=gitBranches.get(project.id);
    if(!cached||cached.until<now){
      cached={until:now+60_000};
      gitBranches.set(project.id,cached);
      const entry=cached;
      entry.read=projects.resolve(project.id).then(project=>git(project.path,['symbolic-ref','--quiet','--short','HEAD'],1200,4096))
        .then(result=>entry.branch=safeTitle(result)||undefined).catch(()=>undefined).finally(()=>{entry.read=undefined;});
    }
    const apply=(branch?:string)=>{
      const current=index.get(row.id);
      if(!closed&&branch&&current&&current.roundId===row.roundId&&current.turnId===row.turnId&&observations.get(row.id)===observation){
        index.decorate(row.id,{branch});
        if(result)saveFinished(index.get(row.id),observation,result);
      }
    };
    if(cached.read)void cached.read.then(apply);else apply(cached.branch);
  }

  function turnInfo(source:'editor'|'managed',sourceId:string,turn:Turn){
    const binding=source==='editor'?metadata.conversations.findByAlias('editor',editor!.conversationScope,sourceId):
      metadata.conversations.findById(sourceId);
    const conversationId=binding?.conversationId,id=conversationId?idOf(conversationId):rawKey(source,sourceId);
    const info=conversationId?turns.activityDetails?.(conversationId):undefined;
    if(source==='managed'&&(!binding||!info))return;
    const editorId=binding?.source==='editor'?binding.sourceId:source==='editor'?sourceId:undefined;
    const chat=editorId?editor?.activityDetails(editorId):undefined;
    const agent='agentId' in turn?turn.agentId:chat?.agentId;
    if(!agent)return;
    const current=info?.bindings.find(item=>item.agentId===agent&&!item.retired);
    const codex=info?.bindings.filter(item=>item.agentId==='codex'&&item.nativeSessionId)??[];
    const activeNative='nativeSessionId' in turn?turn.nativeSessionId:undefined;
    const native=codex.find(item=>item.nativeSessionId===activeNative)??codex.findLast(item=>!item.retired)??codex.at(-1);
    const command=editor?.agents?.get(agent)?.commandIdentity;
    if(command&&current?.scope&&command()!==current.scope)return;
    const scope=native?.scope??(binding?.source==='native'?binding.scope:undefined);
    const threadId=native?.nativeSessionId??(binding?.source==='native'?binding.sourceId:undefined);
    const header=threadId?runtime?.activityHeader?.(threadId):undefined;
    if(header?.visibility==='child')return;
    const cwd=info?.cwd??chat?.cwd??header?.cwd;
    const path=cwd?keyOf(cwd):undefined;
    const observation:Observation=scope&&threadId?{source:'native',scope,sourceId:threadId,path,
      account:native?.account??(conversationId?metadata.nativeHeaderAccount(conversationId):undefined)??
        nativeOwners.get(nativeOwnerKey({source:'native',scope,sourceId:threadId}))}:
      {source:'editor',scope:binding?.scope??editor!.conversationScope,sourceId:editorId??sourceId,path};
    const entry=milestone(turn);
    const editorTitle=chat?.titleIsAlias||chat?.title!==turn.text.trim().slice(0,80)?safeTitle(chat?.title):'';
    const title=safeTitle(info?.title)||editorTitle||safeTitle(header?.title)||(threadId?nativeTitle(conversationId):'');
    const state=info?.queue&&isFinished(entry.state)?info.queue==='queued'?'queued':'unknown':entry.state;
    return {observation,entry,archived:info?.archived,editorId,threadId,cwd,
      row:{id,conversationId,editorId,threadId,turnId:'nativeTurnId'in turn?turn.nativeTurnId:undefined,title,
        projectId:info?.projectId??chat?.projectId??projectFor(path),branch:safeTitle(header?.branch)||undefined,
        agent,roundId:turn.id,state,requestId:entry.requestId,queued:info?.queue==='queued'}};
  }

  function observeTurn(source:'editor'|'managed',sourceId:string,saved?:Turn){
    if(closed)return;
    try{
      const latest=source==='managed'?turns.activityTurn(sourceId):editor?.activityTurn?.(sourceId);
      const turn=latest??saved;
      if(!turn||source==='managed'&&!turn.clientRequestId)return;
      const info=turnInfo(source,sourceId,turn);
      if(!info)return;
      const {row,entry,observation,archived,threadId}=info;
      const editorObservation=row.editorId?observations.get(rawKey('editor',row.editorId)):undefined;
      const migratedEditor=editorObservation&&editorObservation.scope===editor?.conversationScope&&move(editorObservation,row.id);
      const migrated=move(observation,row.id)||migratedEditor;
      const previous=index.get(row.id);
      if(source==='editor'&&row.conversationId&&turns.managed(row.conversationId)){
        if(migrated){
          observations.set(row.id,observation);
          if(previous)index.decorate(row.id,{title:row.title||previous.title});
          index.republish(row.id);
        }
        return;
      }
      if(archived||'recovery' in turn&&turn.recovery?.release?.status==='verified'){forget(row.id);return;}
      if(!saved&&!previous&&isFinished(row.state)&&!row.queued)return;
      const sourceTurn='sourceTurnId' in turn?turn.sourceTurnId:undefined;
      const priorRun=previous?.turnId&&previous.turnId===row.turnId?previous.turnId:
        previous?.roundId===turn.id||previous?.roundId&&previous.roundId===sourceTurn?previous?.roundId:undefined;
      if(!acceptRun(JSON.stringify([source,observation.scope,sourceId]),previous,turn.id,
        previous?.roundId??(priorRun?undefined:previous?.turnId)))return;
      observations.set(row.id,observation);
      const subagents=threadId?childrenOf(threadId):undefined;
      const branch=row.branch??(previous?.roundId===row.roundId?previous?.branch:undefined);
      index.put({...row,branch,run:turn.id,previousRun:priorRun,allowTerminalReopen:isFinished(entry.state)&&row.state!==entry.state,
        kind:row.state===entry.state?entry.kind:row.state,
        label:entry.label,eventId:entry.eventId,runningSubagents:subagents});
      if(migrated)index.republish(row.id);
      const result=activityExcerpt(turn.reply);
      const recorded=index.get(row.id);
      if(recorded&&isFinished(entry.state)&&recorded.state!==entry.state){
        const terminal={...recorded,state:entry.state,events:[...recorded.events,{at:recorded.updatedAt,state:entry.state,kind:entry.state}]};
        saveFinished(terminal,observation,result);
      }else saveFinished(recorded,observation,result);
      refreshBranch(index.get(row.id),observation,result);
    }catch{failed();}
  }

  function rootOf(id:string){
    const seen=new Set<string>([id]);
    let parent=nativeChildren.get(id)?.parent??runtime?.activityHeader?.(id)?.parentThreadId;
    while(parent&&!seen.has(parent)&&seen.size<=32){
      seen.add(parent);
      const next=nativeChildren.get(parent)?.parent??runtime?.activityHeader?.(parent)?.parentThreadId;
      if(!next)return parent;
      parent=next;
    }
  }

  function childrenOf(root:string){
    return [...nativeChildren.values()].filter(child=>rootOf(child.id)===root)
      .map(({parent,...child})=>child).sort((left,right)=>left.id.localeCompare(right.id));
  }

  function updateChildren(root?:string){
    if(!root)return;
    const scope=runtime?.currentConversationScope?.();
    if(!scope)return;
    const id=canonical({source:'native',scope,sourceId:root});
    index.decorate(id?idOf(id):nativeKey(root),{runningSubagents:childrenOf(root)});
  }

  function childProgress(id:string,parent:string,state:ActivityState,kind?:ActivityKind,title?:string,label?:string){
    const old=nativeChildren.get(id);
    const oldRoot=rootOf(id);
    if(isFinished(state)){
      childTerminals.add(id);
      if(childTerminals.size>4096)childTerminals.delete(childTerminals.values().next().value!);
      nativeChildren.delete(id);
    }else if(!childTerminals.has(id)&&(!old||old.parent!==parent||old.state!==state||kind&&old.kind!==kind||title&&old.title!==title||label&&old.label!==label)){
      nativeChildren.set(id,{id,parent,title:title||old?.title||'',state,kind:kind??old?.kind,label:label??old?.label,updatedAt:Date.now()});
    }
    updateChildren(oldRoot);
    updateChildren(rootOf(id)??parent);
  }

  function checkNativeSource(change:NativeChange){
    if(!runtime?.verifyActivityThread)return;
    const id=change.threadId,existing=nativeChecks.get(id);
    if(existing?.running){existing.change=change;return;}
    if(existing&&existing.retryAt>Date.now())return;
    const check={change,running:true,retryAt:Date.now()+30_000};
    nativeChecks.set(id,check);
    void runtime.verifyActivityThread(id).then(header=>{
      if(closed||nativeChecks.get(id)!==check||!header||header.visibility==='unverified')return;
      nativeChecks.delete(id);
      nativeChange(check.change);
    }).catch(()=>{}).finally(()=>{check.running=false;});
  }

  function nativeChange(change:NativeChange){
    if(closed||change.kind==='delta'||!runtime?.activityHeader)return;
    try{
      const {threadId,patch}=change;
      const header=runtime.activityHeader(threadId),raw=nativeKey(threadId);
      if(!header?.scope||ownsHarnessThread?.(threadId)){forget(raw);return;}
      if(header.visibility==='unverified'){checkNativeSource(change);return;}
      const {scope,phase}=header;
      const kind=nativeMilestone(change);
      const terminal=terminalState(patch.turn?.status);
      if(header.visibility==='child'){
        forget(raw);
        const parent=header.parentThreadId??nativeChildren.get(threadId)?.parent;
        if(parent){
          if(phase==='RUNNING'&&patch.turn?.status==='inProgress')childTerminals.delete(threadId);
          if(terminal&&(!header.turnId||header.turnId===patch.turn?.id))childProgress(threadId,parent,terminal);
          else if(patch.thread?.status?.type==='notLoaded'&&!header.turnId)childProgress(threadId,parent,'cancelled');
          else if(phase==='RUNNING'||phase==='WAITING_APPROVAL'||phase==='WAITING_INPUT'){
            const state=phase==='RUNNING'?'running':phase==='WAITING_INPUT'?'input':'approval';
            childProgress(threadId,parent,state,kind,safeTitle(header.title),safeTitle(activityExcerpt(patch.item?.item.text))||undefined);
          }
        }
        return;
      }
      const path=header.cwd?keyOf(header.cwd):undefined;
      const probe:Observation={source:'native',scope,sourceId:threadId,path};
      const conversationId=canonical(probe),id=conversationId?idOf(conversationId):raw;
      if(header.archived||change.kind==='delete'){forget(id);forget(raw);nativeVisibility(threadId);return;}
      const moved=move(probe,id);
      const previous=index.get(id);
      const nativeItem=patch.item?.item;
      if(nativeItem?.type==='collabAgentToolCall'&&nativeItem.senderThreadId===threadId){
        for(const child of nativeItem.receiverThreadIds??[]){
          if(child===threadId||nativeItem.tool!=='spawnAgent'&&!nativeChildren.has(child))continue;
          const status=nativeItem.agentsStates?.[child]?.status;
          if(status&&['completed','errored','shutdown','notFound','interrupted','failed'].includes(status))childProgress(child,threadId,'completed');
          else if(status==='running')childProgress(child,threadId,'running');
        }
      }
      const eventTurn=patch.turn?.id??patch.item?.turnId;
      if(eventTurn&&header.turnId&&header.turnId!==eventTurn)return;
      const pending=patch.state?.pending?.[0];
      const waiting=phase==='WAITING_INPUT'||phase==='WAITING_APPROVAL';
      const proof=waiting?runtime.conversationAttention?.().items.find(item=>item.threadId===threadId&&
        item.scope===scope&&item.current()&&(!pending||pending.requestId===item.requestId)):undefined;
      const observation={...probe,account:proof?.account??(conversationId?metadata.nativeHeaderAccount(conversationId):undefined)??
        nativeOwners.get(nativeOwnerKey(probe))??(account?.current()?account.identity:undefined)};
      if(observation.account)rememberNativeOwner(observation,observation.account);
      if(conversationId&&turns.managed(conversationId)){
        if(!previous?.roundId)observeTurn('managed',conversationId);
        const coordinated=index.get(id);
        if(coordinated?.roundId&&coordinated.state==='running'&&kind&&(!eventTurn||
          eventTurn===(coordinated.turnId??header.turnId))){
          const {startedAt,updatedAt,events,...row}=coordinated;
          index.put({...row,threadId,branch:safeTitle(header.branch)||row.branch,run:coordinated.roundId,kind,eventId:patch.item?.item.id});
        }
        if(moved)index.republish(id);
        return;
      }
      const state:ActivityState=waiting?proof?.kind??'unknown':phase==='RUNNING'?'running':terminal??'unknown';
      // An external writer or a previously loaded thread alone does not establish a live turn.
      if(!previous&&state==='unknown'&&!header.turnId)return;
      const title=safeTitle(header.title)||previous?.title||nativeTitle(conversationId);
      const branch=safeTitle(header.branch)||previous?.branch;
      if(previous&&isFinished(previous.state)&&!terminal&&!header.turnId&&!pending){
        index.decorate(id,{title,branch});
        if(moved)index.republish(id);
        return;
      }
      const turnId=proof?.turnId??header.turnId??eventTurn??pending?.params?.turnId??previous?.turnId;
      if(!acceptRun(JSON.stringify(['native',scope,observation.account,threadId]),previous,turnId??threadId))return;
      observations.set(id,observation);
      index.put({id,conversationId,threadId,turnId,requestId:proof?.requestId,agent:'codex',title,branch,
        projectId:projectFor(path),state,run:turnId??threadId,at:terminal?wallTime(patch.turn?.completedAt):undefined,start:wallTime(patch.turn?.startedAt),
        kind:state==='running'?kind??(previous?.state==='running'?previous.events.at(-1)?.kind:'running'):state,
        eventId:kind?patch.item?.item.id:proof?.requestId,runningSubagents:childrenOf(threadId)});
      if(moved)index.republish(id);
      const reply=patch.turn?.items?.findLast(item=>item.type==='agentMessage')?.text;
      const result=activityExcerpt(reply);
      saveFinished(index.get(id),observation,result);
      refreshBranch(index.get(id),observation,result);
      if(!account?.current()&&Date.now()>=retryAccountAt)void checkAccount();
    }catch{failed();}
  }

  function reconcile(identity:ConversationIdentity){
    if(closed||identity.source==='editor'&&identity.scope!==editor?.conversationScope||
      identity.source==='native'&&identity.scope!==runtime?.currentConversationScope())return;
    const raw=rawKey(identity.source,identity.sourceId),id=idOf(identity.conversationId);
    const observation=observations.get(raw)??identity;
    const migrated=move(observation,id);
    if(migrated){
      observations.set(id,observation);
      index.republish(id);
    }
    if(identity.source==='editor'&&index.get(id))observeTurn('editor',identity.sourceId);
  }

  const verifiedRequest=({threadId}:{threadId:string})=>nativeChange({threadId,kind:'request',patch:{}});
  function nativeVisibility(threadId:string){
    loadingNative=undefined;
    if(nativeScan){
      nativeScan.known.delete(threadId);
      nativeScan.records=nativeScan.records.filter(record=>record.row.threadId!==threadId);
      nativeScan.until=0;
    }
    for(const [id,observation] of observations)if(observation.source==='native'&&observation.sourceId===threadId)index.republish(id);
    summarizer?.invalidate();index.visibilityChanged();
  }
  function connect(chats:EditorConversations,harnessThread?:((threadId:string)=>boolean)){
    editor=chats;
    ownsHarnessThread=harnessThread;
    metadata.conversations.onBound=identities=>{for(const identity of identities)try{reconcile(identity);}catch{failed();}};
    turns.onActivity=(id,turn)=>observeTurn('managed',id,turn);
    chats.onActivity=(id,turn)=>observeTurn('editor',id,turn);
    runtime?.on('change',nativeChange);
    runtime?.on('conversationAttentionObserved',verifiedRequest);
    runtime?.on('nativeConversationScopeChanged',resetNative);
    runtime?.on('nativeAccountContextStarted',suspendNative);
    runtime?.on('nativeAccountContextEnded',suspendNative);
    runtime?.on('nativeAccountContextReady',nativeReady);
    runtime?.on('nativeThreadVisibilityChanged',nativeVisibility);
    runtime?.on('accountChanged',accountChanged);
    for(const id of turns.uncertainActivities())observeTurn('managed',id);
    for(const row of chats.maintenanceActivity())if(row.kind==='unknown'&&row.turnId)
      observeTurn('editor',row.operationId,{id:row.turnId,status:'unknown',text:'',reply:''});
    coverage();
  }

  function projectsChanged(list:Project[],readAt=Date.now()){
    const previous=JSON.stringify(projectList);
    projectList=list;projectReadAt=readAt;
    if(previous!==JSON.stringify(list)&&subscribers){
      summarizer?.invalidate();index.visibilityChanged();index.refresh();
    }
  }

  async function projectCreated(project:Project){
    // A scan started before creation can still return the previous directory list.
    if(projectRead)await projectRead;
    if(closed||projectList.some(item=>item.id===project.id&&item.path===project.path&&item.name===project.name))return;
    // Only this directory was verified. Keep the freshness of the last full scan.
    projectsChanged([...projectList.filter(item=>item.id!==project.id),project],projectReadAt);
  }

  function updateProjects(){
    if(projectRead)return projectRead;
    if(Date.now()-projectReadAt<5000)return Promise.resolve();
    const read=projectList;
    return projectRead=projects.list().then(list=>{if(!closed&&read===projectList)projectsChanged(list);}).catch(failed)
      .finally(()=>{projectRead=undefined;});
  }

  function reconcileUnbound(){
    for(const [id,observation] of observations){
      if(id.startsWith('conversation:'))continue;
      const conversationId=canonical(observation);
      if(conversationId)reconcile({...observation,conversationId,agentId:index.get(id)?.agent??''});
    }
  }

  async function refreshNative(before:number){
    if(!runtime?.activityHistory||!connected())return;
    if(!account?.current()&&Date.now()>=retryAccountAt)await checkAccount();
    const owner=account;
    if(!owner?.current())return;
    if(loadingNative){await loadingNative;return;}
    if(nativeScan&&nativeScan.until>Date.now()&&nativeScan.before<=before)return;
    const scannedAt=Date.now();
    const request=runtime.activityHistory(before,owner).catch(()=>undefined).then(value=>{
      if(closed||loadingNative!==request||!owner.current())return;
      const old=nativeScan;
      if(!value){
        if(old&&old.until!==0){old.until=0;index.summaryChanged();}
        return;
      }
      const records=nativeRecords(value,owner,before);
      // A listed thread can temporarily lack its last turn. Never carry an absent
      // or excluded thread forward from a scan that did not establish visibility.
      if(!value.complete&&old){
        const updated=new Set(records.map(record=>record.row.threadId));
        for(const prior of old.records){
          const {threadId,updatedAt,state}=prior.row;
          if(threadId&&value.known.has(threadId)&&!updated.has(threadId)&&(!isFinished(state)||updatedAt>=before))records.push(prior);
        }
      }
      nativeScan={before,scannedAt,until:Date.now()+30_000,records,known:value.known,complete:value.complete};
      // A successful scan supersedes pre-sleep progress, never a newer live turn.
      for(const [id,observation] of observations)if(observation.detached){
        const row=index.get(id);
        if(!row||!isFinished(row.state)||value.complete&&!value.known.has(observation.sourceId)&&row.updatedAt>=before)forget(id);
        else observation.detached=false;
      }
      if(!old||!old.until||old.before>before||old.complete!==value.complete||
        old.known.size!==value.known.size||[...old.known].some(id=>!value.known.has(id))||
        JSON.stringify(old.records)!==JSON.stringify(records))index.summaryChanged();
      summarizer?.invalidate();
    }).finally(()=>{if(loadingNative===request)loadingNative=undefined;});
    loadingNative=request;
    await loadingNative;
  }

  function backfill(before:number){
    const records:ActivityRecord[]=[];
    const localSources=[['managed',turns.activityHistory?.(before,historyLimit)??[]],['editor',editor?.activityHistory?.(before,historyLimit)??[]]] as const;
    for(const [source,entries] of localSources)for(const {id,turn,at} of entries){
      try{
        const info=turnInfo(source,id,turn);
        if(!Number.isFinite(at)||at<before||!info||info.archived||!isFinished(info.entry.state))continue;
        const {row,observation}=info;
        const state=info.entry.state;
        records.push({row:{...row,state,queued:undefined,startedAt:at,updatedAt:at,events:[{at,state,kind:state}]},
          access:accountFor(observation),path:observation.path,result:activityExcerpt(turn.reply)});
      }catch{ /* Deleted or unverified editor binding. */ }
    }
    for(const record of nativeScan?.records??[])if(!isFinished(record.row.state)||record.row.updatedAt>=before)records.push(record);
    return {records,truncated:localSources.some(([,rows])=>rows.length>=historyLimit)};
  }

  // Cache only compact milestones, never the native thread, reply or account proof.
  function nativeRecords(value:NativeHistory,owner:Account,before:number){
    const records:ActivityRecord[]=[];
    for(const {thread,turn} of value.rows){
      if(typeof turn?.id!=='string')continue;
      const active=turn.status==='inProgress'&&thread.status?.type==='active';
      const at=active?wallTime(turn.startedAt)??wallTime(thread.recencyAt??thread.updatedAt):wallTime(turn.completedAt);
      const state:ActivityState|undefined=active?(thread.status.activeFlags?.length?'unknown':'running'):terminalState(turn.status);
      if(!at||!state||!active&&at<before)continue;
      const scope=owner.scope,path=typeof thread.cwd==='string'?keyOf(thread.cwd):undefined;
      const conversationId=canonical({source:'native',scope,sourceId:thread.id});
      if(conversationId&&turns.managed(conversationId))continue;
      const id=conversationId?idOf(conversationId):nativeKey(thread.id);
      records.push({access:{scope:'native:'+scope,account:owner.identity},path,row:{id,conversationId,threadId:thread.id,
        agent:'codex',title:safeTitle(thread.name),branch:safeTitle(thread.gitInfo?.branch)||undefined,projectId:projectFor(path),
        turnId:turn.id,state,startedAt:wallTime(turn.startedAt)??at,updatedAt:at,events:[{at,state,kind:state}]}});
    }
    return records;
  }

  function projectRecord(record:ActivityRecord){
    const {access,row,path}=record;
    const editorScope=localAccess();
    const nativeAccess=displayAccess();
    const native=access.scope.startsWith('native:');
    if(native?nativeAccess?.scope!==access.scope||!access.account||nativeAccess.account!==access.account:
      editorScope?.scope!==access.scope)return;
    if(native&&row.threadId){
      const current=index.get(row.id);
      if(!nativeScan&&!current)return;
      if(nativeScan&&!nativeScan.known.has(row.threadId)&&row.updatedAt<=nativeScan.scannedAt)return;
    }
    const source=native?'native':'editor',scope=access.scope.slice(source.length+1),sourceId=native?row.threadId:row.editorId;
    const observation:Observation|undefined=sourceId?{source,scope,sourceId,path,account:access.account}:undefined;
    const conversationId=observation?canonical(observation)??row.conversationId:row.conversationId;
    const chat=row.editorId?editor?.activityDetails(row.editorId):undefined;
    const topic=conversationId?turns.activityDetails?.(conversationId)?.title:undefined;
    const title=safeTitle(topic)||safeTitle(chat?.titleIsAlias?chat.title:undefined)||row.title;
    const candidate=visibleRow({...row,id:conversationId?idOf(conversationId):row.id,conversationId,title},observation);
    if(candidate)return {...record,row:candidate};
  }

  async function readHistory(days:ActivityDays,refresh?:{projectId:string|null},includeSummaries=true):Promise<ActivityHistory>{
    const now=Date.now(),before=activityHistoryStart(days,now);
    await updateProjects();
    void refreshNative(before).catch(failed);
    if(closed)return {rows:[],limited:true,summaries:{}};
    reconcileUnbound();
    const access=[localAccess(),displayAccess()].filter((value):value is ActivityAccess=>!!value);
    const backed=backfill(before);
    const history=journal?.list(access,before,historyLimit)??[];
    const evidence=new Map<string,ActivityRecord>();
    const rows=new Map<string,ActivityRow>();
    for(const record of [...history,...backed.records]){
      try{
        const visible=projectRecord(record);
        if(!visible)continue;
        const row=visible.row,key=JSON.stringify([row.id,row.roundId??row.turnId]);
        const existing=evidence.get(key);
        if(!existing||existing.row.updatedAt<row.updatedAt)evidence.set(key,visible);
      }catch{ /* Source removed or binding changed. */ }
    }
    const projected=[...evidence.values()].sort((a,b)=>Number(isFinished(a.row.state))-Number(isFinished(b.row.state))||
      b.row.updatedAt-a.row.updatedAt||evidenceKey(a).localeCompare(evidenceKey(b)));
    const recent=projected.filter(record=>isFinished(record.row.state));
    for(const record of projected){
      const row=orderedActivity(record.row);
      const existing=rows.get(row.id);
      if(!existing)rows.set(row.id,row);
      else{
        const events=[...row.events,...existing.events].filter(event=>event.at>=before).sort((a,b)=>a.at-b.at).slice(-96);
        rows.set(row.id,{...existing,events});
      }
    }
    for(const row of index.rows()){
      if(isFinished(row.state)&&row.updatedAt<before)continue;
      const current=visibleRow(row,observations.get(row.id));
      if(current)rows.set(row.id,withEarlierActivity(current,rows.get(row.id),before));
    }
    const summaries:ActivityHistory['summaries']=Object.create(null);
    if(summarizer&&includeSummaries){
      if(refresh?.projectId&&!projectList.some(item=>item.id===refresh.projectId))throw Object.assign(new Error('Project not found'),{statusCode:404,code:'PROJECT_ERROR'});
      for(const projectId of new Set(recent.map(record=>record.row.projectId))){
        const project=projectList.find(item=>item.id===projectId);
        if(projectId&&!project||refresh&&refresh.projectId!==(projectId??null))continue;
        const evidence=recent.filter(record=>record.row.projectId===projectId);
        const scopes=[...new Set(evidence.map(record=>JSON.stringify(record.access)))].sort();
        const key=JSON.stringify([scopes,projectId??null,days]);
        const summary=summarizer.request(key,project?.path??projects.root,evidence,records=>!closed&&!nativeStale()&&records.every(record=>{
          try{const visible=projectRecord(record);return !!visible&&visible.row.projectId===projectId;}catch{return false;}
        }),!!refresh,nativeStale());
        if(summary)summaries[projectId??'unassigned']=summary;
      }
    }
    if(!lastPruned||now-lastPruned>86_400_000){journal?.prune(now);lastPruned=now;}
    const coverageSince=journal?.since;
    const missingSources=limited||!coverageSince||backed.truncated||history.length>=historyLimit||
      !!runtime&&(!nativeScan?.complete||nativeScan.before>before);
    const limitedByStartOnly=!missingSources&&before<coverageSince;
    return {rows:[...rows.values()].sort((a,b)=>b.updatedAt-a.updatedAt),summaries,coverageSince,
      nativeStale:nativeStale(),
      limited:missingSources||limitedByStartOnly,limitedByStartOnly};
  }

  const timer=setInterval(()=>{
    index.expire();
    for(const id of observations.keys())if(!index.get(id))observations.delete(id);
    for(const [key,check] of nativeChecks)if(!check.running&&check.retryAt<Date.now())nativeChecks.delete(key);
    if(subscribers){reconcileUnbound();nativeReady();}
  },15_000);
  timer.unref();

  function subscribe(send:(data:ActivityFrame)=>void){
    let stopped=false,unsubscribe:(()=>void)|undefined;
    const withheld=new Set<string>();
    const publish=(frame:ActivityFrame)=>{
      if(stopped||closed)return;
      if(frame.reset)withheld.clear();
      for(const id of frame.removed)withheld.delete(id);
      const removed=[...frame.removed];
      const rows=frame.rows.flatMap(row=>{
        const observation=observations.get(row.id);
        const visible=visibleRow(row,observation);
        if(visible){withheld.delete(row.id);return [visible];}
        if(!hidden(row.conversationId,row.threadId))withheld.add(row.id);
        removed.push(row.id);
        return [];
      });
      send({...frame,rows,removed,limited:frame.limited||withheld.size>0});
    };
    const load=async()=>{
      await updateProjects();
      if(stopped||closed)return;
      reconcileUnbound();
      if(displayAccount)void checkAccount();
      else if([...observations.values()].some(binding=>binding.source==='native'))await checkAccount();
      if(stopped||closed)return;
      coverage();subscribers++;
      unsubscribe=index.subscribe(publish);
      if(stopped)unsubscribe();
    };
    void load().catch(failed);
    return ()=>{stopped=true;if(unsubscribe){subscribers--;unsubscribe();}};
  }

  function visibilityChanged(id:string){
    if(nativeScan)nativeScan.until=0;
    summarizer?.invalidate();
    index.visibilityChanged(idOf(id));
  }
  return {connect,subscribe,visibilityChanged,projectsChanged,projectCreated,history:readHistory,close(){
    if(closed)return;
    closed=true;clearInterval(timer);clearTimeout(historyTimer);summarizer?.close();
    runtime?.off('change',nativeChange);runtime?.off('conversationAttentionObserved',verifiedRequest);
    runtime?.off('nativeConversationScopeChanged',resetNative);runtime?.off('accountChanged',accountChanged);
    runtime?.off('nativeAccountContextStarted',suspendNative);runtime?.off('nativeAccountContextEnded',suspendNative);
    runtime?.off('nativeAccountContextReady',nativeReady);
    runtime?.off('nativeThreadVisibilityChanged',nativeVisibility);
    metadata.conversations.onBound=undefined;
    turns.onActivity=undefined;if(editor)editor.onActivity=undefined;index.close();
  }};
}
