import {atHistoryTop,useTimelineNavigation} from './useTimelineNavigation.ts';
import {useCallback,useEffect,useId,useLayoutEffect,useMemo,useRef,useState,type FormEvent} from 'react';
import type {AgentChatSnapshot,AgentDescriptor,ConversationTurn} from '../harness.ts';
import {authenticationVersion} from './api.ts';
import {useConversationScope} from './conversationScope.ts';
import {conversationKey} from './conversationIdentity.ts';
import {ComposerTextarea,useComposerDraft} from './composerDraft.tsx';
import {AgentTurnPicker,acpAttachmentTypes,agentModelSelection,editorPickerPermission,legacyAcp,rememberAgentModel,useAgentModels,type AgentModelChoice} from './AgentOptions.tsx';
import {drafts,suggestedDraft} from './drafts.ts';
import {GitPanel} from './GitPanel.tsx';
import {PaneSeparator,PaneToolbar,usePanes} from './PaneLayout.tsx';
import {useLocale} from './i18n/LocaleProvider.tsx';
import {ConversationTextMessage,Pending} from './Conversation.tsx';
import {ReturnToLatest,awayFromLatest} from './ReturnToLatest.tsx';
import {msg,type UiText} from './i18n/text.ts';
import {WorkspaceReply,type ReplyWorkspace} from './RichMessage.tsx';
import {shouldSubmit} from './preferences.ts';
import {projectRootKey} from './ProjectPicker.tsx';
import {submissionId,submissionUnknown,type Submission} from './submission.ts';
import {ActiveDraftNotice,QueuedConversationTurn,AgentActivity,useConversationHistory,ConversationRound,ConversationRoundNotice,ConversationRoundSettings,ConversationWorkspaceActions,RequirementActions,roundUsageTarget} from './ConversationRounds.tsx';
import {ConversationStatusHeader} from './ConversationStatus.tsx';
import {executionLabel,executionState} from './conversationStatus.ts';
import {useConversationRounds} from './useConversationRounds.ts';
import type {AdditionalModels} from './NextTurnPicker.tsx';
import {ConversationUsageButton} from './ConversationUsage.tsx';
import {Attachments,SentAttachments,acpAttachmentErrors,type Attachment} from './Attachments.tsx';
import {ProjectMemory} from './ProjectMemory.tsx';
import {notificationRoundId,useRoundNotification,type ActiveNotification} from './useRoundNotification.ts';
import {insertEarlierTurns,mergeLatestTurns,mergeLocatedTurns,rememberTurnPositions,type HistoryCursor} from './conversationHistory.ts';

const routeBase='/agent-conversations';
const conversationUrl=(id:string)=>routeBase+'/'+encodeURIComponent(id);
const latestWindow='?window=latest';
const windowResponse={timelineWindow:true} as const;
type ReadingPosition={top:number;turnId?:string;offset?:number};
const readingPositions=new Map<string,ReadingPosition>();
const maxReadingPositions=32;

export function AgentConversation({id,agents,projects,verifiedWorkRoot,onChanged,notification,onNotificationHandled,managed=false,reloadAgents=()=>{}}:{id:string;agents:AgentDescriptor[]|null;projects:{id:string;name:string;path:string}[];verifiedWorkRoot:string|null;onChanged:()=>void;notification?:ActiveNotification;onNotificationHandled:(target:ActiveNotification)=>void;managed?:boolean;reloadAgents?:()=>void}){
  const panes=usePanes(),{t,text}=useLocale();
  const {target,api,url}=useConversationScope();
  const path=conversationUrl(id),draftKey=conversationKey(target??{source:'editor',sourceId:id});
  const [snapshot,setSnapshot]=useState<AgentChatSnapshot>();
  const latestSnapshot=useRef<AgentChatSnapshot|undefined>(undefined);
  const positions=useRef(new Map<string,number>());
  const olderCursor=useRef<HistoryCursor|undefined>(undefined),olderRead=useRef<AbortController|undefined>(undefined);
  const [older,setOlder]=useState<HistoryCursor>({}),[olderBusy,setOlderBusy]=useState(false),[olderError,setOlderError]=useState<UiText>('');
  const updateOlder=useCallback((next:HistoryCursor)=>{olderCursor.current=next;setOlder(next);setOlderError('');},[]);
  const acceptSnapshot=useCallback((next:AgentChatSnapshot,renewCursor=false)=>{
    if(next?.id!==id||!Number.isSafeInteger(next.version)||!Array.isArray(next.turns))throw new Error('Invalid conversation snapshot');
    if(!latestSnapshot.current||next.version>=latestSnapshot.current.version){
      rememberTurnPositions(positions.current,next);
      if(next.window){
        const saved=latestSnapshot.current?.turns??[];
        const head=next.turns,merged=mergeLatestTurns(saved,head);
        if(!olderCursor.current||renewCursor||saved.length&&head.length&&!merged.overlaps)
          updateOlder({value:next.window.nextCursor,anchor:head[0]?.id});
        next={...next,turns:merged.turns};
      }else updateOlder({});
      latestSnapshot.current=next;setSnapshot(next);
    }
    return latestSnapshot.current;
  },[id,updateOlder]);
  const [readingError,setReadingError]=useState<UiText>(''),[actionError,setActionError]=useState<UiText>('');
  const snapshotTitle=snapshot?.id===id&&typeof snapshot.title==='string'?snapshot.title.replace(/\s+/g,' ').trim():undefined;
  const title=snapshot?.id===id?snapshotTitle||t('app.unnamed'):
    t(readingError?'session.title.unavailable':'session.title.loading');
  useLayoutEffect(()=>{
    const previous=document.title;
    return()=>{document.title=previous;};
  },[id]);
  useLayoutEffect(()=>{document.title=title+' - Codex Web';},[id,title]);
  const [disconnected,setDisconnected]=useState(false),[reload,retry]=useState(0);
  const [pending,setPending]=useState(false),locked=useRef(false);
  const {text:draft,kind:draftKind}=useComposerDraft(drafts.get(draftKey)?.text??'');
  const [attachments,setAttachments]=useState<Attachment[]>(()=>drafts.get(draftKey)?.attachments??[]);
  const [uncertain,setUncertain]=useState(()=>drafts.get(draftKey)?.uncertain??false);
  const intent=useRef<Submission['current']>(drafts.get(draftKey)?.intent??null);
  const latestPath=(receipt?:string)=>path+latestWindow+(receipt?'&receipt='+encodeURIComponent(receipt):'');
  const [choice,setChoice]=useState<AgentModelChoice>();
  const turn=snapshot?.turns.at(-1);
  const agent=agents?.find(candidate=>candidate.id===snapshot?.agentId);
  const useLegacyAcp=legacyAcp(snapshot?.agentId,agent);
  const hasDiscovery=agent?.operations?.models?.discovery===true||useLegacyAcp;
  const modelsUnavailable=!!agent?.operations&&['unsupported','unavailable'].includes(agent.operations.models?.state);
  const models=useAgentModels(managed||!agent?.available||agent.configured||modelsUnavailable?undefined:snapshot?.agentId,
    snapshot?.projectId,{path:path+'/models',read:api},
    JSON.stringify([path,snapshot?.projectId,target?.conversationId,verifiedWorkRoot]),hasDiscovery,false);
  const recorded={model:snapshot?.model,effort:snapshot?.effort};
  const [permission,setPermission]=useState<string>();
  const savedPermission=permission??turn?.permissionMode;
  const permissionMode=agent?.permissionModes?(savedPermission&&agent.permissionModes.includes(savedPermission)?savedPermission:'auto'):undefined;
  const options={...choice,permissionMode};
  const selected=agentModelSelection(models.catalog,options,recorded);
  const readingKey=JSON.stringify([authenticationVersion(),draftKey]);
  const savedReading=useRef(notification?undefined:readingPositions.get(readingKey));
  const timeline=useRef<HTMLDivElement>(null),follow=useRef(!savedReading.current),mounted=useRef(false);
  const previousTop=useRef(0),[showLatest,setShowLatest]=useState(false);
  const actionsId=useId(),actionsMenu=useRef<HTMLDivElement>(null),actionsButton=useRef<HTMLButtonElement>(null);
  const changed=useRef(onChanged);changed.current=onChanged;
  const project=verifiedWorkRoot&&projects.find(candidate=>candidate.id===snapshot?.projectId)||undefined;
  const root=project?.path??(snapshot&&!snapshot.projectId?verifiedWorkRoot:undefined);
  const [openFile,setOpenFile]=useState<{path:string;fragment?:string}>();
  const composer=useRef<HTMLTextAreaElement>(null);
  const panelKey=root?'files-agent:'+(project?.id??'root')+':'+projectRootKey(root):'';
  const projectBase=project?'/projects/'+encodeURIComponent(project.id):'';
  const label=agent?.label??snapshot?.agentId??'';
  const gitConversation=target?.source==='editor'&&target.sourceId===id?target.conversationId:undefined;
  const running=turn?.status==='running'?turn:undefined;
  const execution=turn?executionState(turn,snapshot?.agentId):undefined;
  const archived=snapshot?.archived===true;
  const rounds=useConversationRounds({id:target?.conversationId,originalAgent:snapshot?.agentId,agents,draftKey,hasDraftText:draftKind==='ready',getDraftText:draft.getText,attachments,
    readOnly:archived,blocked:uncertain||pending,managed,onAccepted:()=>{draft.setText('');setAttachments(drafts.get(draftKey)?.attachments??[]);}});
  const legacyDraftOnly=!!running&&!rounds.coordinated&&(agent?.operations?agent.operations.steer?.state!=='supported':useLegacyAcp);
  const {saveEditedText}=rounds;
  const editDraft=useCallback((next:string)=>{
    saveEditedText(next,legacyDraftOnly);draft.setText(next);
  },[saveEditedText,legacyDraftOnly,draft]);
  const openWorkspaceFile=useCallback((path:string,fragment?:string)=>{
    setOpenFile({path,fragment});if(!panes.rightVisible)panes.toggle('right');
  },[panes.rightVisible,panes.toggle]);
  const suggestWorkspaceDraft=useCallback((value:string)=>{
    const next=suggestedDraft(draft.getText(),value);
    if(next===null){setActionError(msg('rich.draftTooLong'));return;}
    editDraft(next);composer.current?.focus();
  },[draft,editDraft]);
  const workspaceDraft=archived||pending||uncertain||rounds.choice.intent?undefined:suggestWorkspaceDraft;
  const workspace=useMemo<ReplyWorkspace>(()=>({id,root:root??undefined,fileBase:projectBase+'/files',open:openWorkspaceFile,draft:workspaceDraft}),
    [id,root,projectBase,openWorkspaceFile,workspaceDraft]);
  const unified=rounds.unified;
  const composerError=actionError||(!unified&&rounds.actionError)||'';
  const attachment=models.catalog?.operations?.attachments??snapshot?.catalog?.operations?.attachments??agent?.operations?.attachments;
  const legacyAttachmentTypes=acpAttachmentTypes(attachment,useLegacyAcp);
  const attachmentTypes=unified?rounds.attachmentTypes:legacyAttachmentTypes;
  const acceptsAttachments=!!attachmentTypes;
  const attachmentsReady=!attachments.length||acceptsAttachments&&attachments.every(file=>file.status==='ready')&&!acpAttachmentErrors(attachments,attachmentTypes).size;
  const canSendRound=rounds.canSend&&(rounds.coordinated||!running&&turn?.status!=='unknown');
  const notificationNotice=useRoundNotification(notification,timeline,async(target,signal)=>{
    if(target.roundId){
      const next:AgentChatSnapshot=await api(path+latestWindow+'&roundId='+encodeURIComponent(target.roundId),
        undefined,AbortSignal.any([signal,AbortSignal.timeout(30_000)]));
      signal.throwIfAborted();
      if(next?.id!==id||!next.window||!Array.isArray(next.turns))throw msg('round.invalidSnapshot');
      const turn=next.turns.find(item=>item.id===target.roundId);
      if(turn){
        if(target.requestId&&(next.archived||turn.permission?.id!==target.requestId&&!turn.pending?.some(r=>r.id===target.requestId)))return;
        const saved=latestSnapshot.current;
        if(saved){
          latestSnapshot.current={...saved,turns:mergeLocatedTurns(saved.turns,next,positions.current,next.version<saved.version)};
          setSnapshot(latestSnapshot.current);
        }else acceptSnapshot(next);
        return turn.id;
      }
    }
    const current=await rounds.readNotice(signal,target,turns=>!!notificationRoundId(turns,target));
    return notificationRoundId(current?.turns,target);
  },onNotificationHandled,()=>{
    if(panes.drawer)panes.toggle(panes.drawer);
    follow.current=false;
  });
  const coordinatedTurns=rounds.timeline?.turns,coordinated=rounds.coordinated,snapshotAgentId=snapshot?.agentId;
  const {roundTurns,roundActivity,roundByLegacyTurn,roundRequests}=useMemo(()=>{
    const roundTurns:ConversationTurn[]=[],roundByLegacyTurn=new Map<string,ConversationTurn>(),roundRequests=new Set<string>();
    let roundActivity:ConversationTurn|undefined;
    for(const turn of coordinatedTurns??[]){
      if(turn.agentId===snapshotAgentId&&turn.sourceTurnId&&!roundByLegacyTurn.has(turn.sourceTurnId))roundByLegacyTurn.set(turn.sourceTurnId,turn);
      if(turn.source==='web'||coordinated&&turn.source==='native'){
        roundTurns.push(turn);
        if(turn.agentId===snapshotAgentId&&turn.clientRequestId)roundRequests.add(turn.clientRequestId);
        if(turn.source==='web')roundActivity=turn;
      }
    }
    return {roundTurns,roundActivity,roundByLegacyTurn,roundRequests};
  },[coordinatedTurns,coordinated,snapshotAgentId]);
  const legacyTurns=useMemo(()=>snapshot?.turns.filter(turn=>!turn.clientRequestId||!roundRequests.has(turn.clientRequestId)),[snapshot?.turns,roundRequests]);
  const canSend=!!snapshot&&!archived&&!running&&turn?.status!=='unknown'&&!pending&&!disconnected&&!readingError&&(agent?.available??!agents)&&rounds.queuedTurn?.state!=='queued'&&(modelsUnavailable||!selected.missingModel&&!selected.missingEffort||(uncertain&&!!intent.current))&&attachmentsReady&&(draftKind==='ready'||attachments.length>0);
  const queueTarget=rounds.queueTarget??(legacyDraftOnly&&(useLegacyAcp||agent?.operations?.queue?.state==='supported')?running?.id:undefined);
  const activityRevision=roundActivity?`${roundActivity.id}:${roundActivity.status}`:snapshot?.turns.length?`${snapshot.turns.length}:${turn?.status}`:'';
  const [fileTick,setFileTick]=useState(0);
  const clearAcceptedDraft=useCallback(()=>{
    intent.current=null;drafts.delete(draftKey);draft.setText('');setAttachments([]);setUncertain(false);setChoice(undefined);setActionError('');
  },[draftKey,draft]);

  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;olderRead.current?.abort();};},[]);
  const loadEarlierLegacy=async(beforeInsert:()=>void)=>{
    const cursor=olderCursor.current;
    if(!cursor?.value||olderRead.current)return;
    const controller=new AbortController();olderRead.current=controller;
    const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(30_000)]),login=authenticationVersion();
    const current=()=>mounted.current&&!signal.aborted&&login===authenticationVersion();
    setOlderBusy(true);setOlderError('');
    try{
      const next:AgentChatSnapshot=await api(path+latestWindow+'&before='+encodeURIComponent(cursor.value),undefined,signal);
      const saved=latestSnapshot.current;
      if(!current()||!saved||olderCursor.current!==cursor)return;
      if(next.id!==id||!Array.isArray(next.turns)||!next.window)throw msg('round.invalidSnapshot');
      rememberTurnPositions(positions.current,next);
      beforeInsert();
      latestSnapshot.current={...saved,turns:insertEarlierTurns(saved.turns,next.turns,cursor.anchor,next.version<saved.version)};
      setSnapshot(latestSnapshot.current);
      updateOlder({value:next.window.nextCursor,anchor:next.turns[0]?.id});
    }catch(error){
      if(!mounted.current||controller.signal.aborted||login!==authenticationVersion()||olderCursor.current!==cursor)return;
      if(signal.aborted){setOlderError(msg('api.read.timeout'));return;}
      const {status,data}=error as {status?:number;data?:{code?:string}};
      if(status===401||status===403||status===404||status===409){
        latestSnapshot.current=undefined;positions.current.clear();setSnapshot(undefined);updateOlder({});setReadingError(error as UiText);
      }else if(status===410||data?.code==='CONVERSATION_TIMELINE_CURSOR_INVALID'){
        try{
          const next:AgentChatSnapshot=await api(latestPath(intent.current?.id),undefined,signal);
          if(current()){acceptSnapshot(next,true);setOlderError(msg('round.historyRenewed'));}
        }catch(refreshError){if(current())setOlderError(refreshError as UiText);}
      }else setOlderError(error as UiText);
    }finally{olderRead.current=undefined;if(mounted.current)setOlderBusy(false);}
  };
  const history=useConversationHistory(older.value?{timeline:snapshot,hasEarlier:true,historyBusy:olderBusy,historyError:olderError,loadEarlier:loadEarlierLegacy}:rounds,
    timeline,()=>{follow.current=false;});
  const navigation=useTimelineNavigation(previousTop,el=>{if(atHistoryTop(el))history.load();},el=>{
    follow.current=false;el.scrollTop=0;previousTop.current=0;history.load();
  });
  useEffect(()=>{
    const controller=new AbortController();
    let loading=false,refreshPending=false;
    const refresh=async()=>{
      if(controller.signal.aborted)return;
      if(loading){refreshPending=true;return;}
      loading=true;
      try{
        const next:AgentChatSnapshot=await api(latestPath(intent.current?.id),undefined,AbortSignal.any([controller.signal,AbortSignal.timeout(30_000)]));
        if(controller.signal.aborted)return;
        acceptSnapshot(next);
        setReadingError('');
      }catch(error){if(!controller.signal.aborted){
        const status=(error as {status?:number}).status;
        if(status===401||status===403||status===404||status===409){
          olderRead.current?.abort();latestSnapshot.current=undefined;positions.current.clear();setSnapshot(undefined);updateOlder({});
        }
        setReadingError(error as UiText);
      }}
      finally{loading=false;if(refreshPending){refreshPending=false;void refresh();}}
    };
    const source=new EventSource(url('/api'+path+'/events'));
    source.onopen=()=>{setDisconnected(false);void refresh();};
    source.onerror=()=>setDisconnected(true);
    source.addEventListener('change',()=>void refresh());
    void refresh();
    return ()=>{controller.abort();source.close();};
  },[path,reload,acceptSnapshot,api,url,updateOlder]);
  useEffect(()=>{
    if(!snapshot||!uncertain||!intent.current)return;
    const receipt=(snapshot.window?.receipt?.clientRequestId===intent.current.id?snapshot.window.receipt:undefined)??
      snapshot.turns.find(candidate=>candidate.clientRequestId===intent.current?.id);
    if(!receipt||receipt.attachmentDelivery==='pending')return;
    if(receipt.attachmentDelivery==='not-sent'){intent.current=null;setUncertain(false);}
    else clearAcceptedDraft();
  },[snapshot,uncertain,clearAcceptedDraft]);
  useEffect(()=>{
    const cached=drafts.get(draftKey),text=draft.getText();
    if(text||attachments.length||uncertain||cached?.round)drafts.set(draftKey,{...cached,text,settings:{},attachments,intent:intent.current,uncertain});
    else drafts.delete(draftKey);
  },[draftKey,draft,attachments,uncertain]);
  useEffect(()=>{
    if(!activityRevision)return;
    setFileTick(value=>value+1);changed.current();
    if(!roundActivity&&turn?.status!=='running')rounds.refresh();
  },[activityRevision]);
  const syncTimeline=useCallback(()=>{
    const el=timeline.current;if(!el)return;
    if(follow.current){el.scrollTop=el.scrollHeight;previousTop.current=el.scrollTop;}
    setShowLatest(!follow.current&&awayFromLatest(el));
  },[]);
  useLayoutEffect(()=>{
    const el=timeline.current,saved=savedReading.current;
    if(!el||!snapshot||!saved)return;
    const node=saved.turnId&&el.querySelector<HTMLElement>(`[data-turn-id="${CSS.escape(saved.turnId)}"]`);
    if(!node&&coordinated&&!rounds.timeline)return;
    savedReading.current=undefined;
    const top=node&&saved.offset!==undefined?el.scrollTop+node.getBoundingClientRect().top-el.getBoundingClientRect().top-saved.offset:saved.top;
    el.scrollTop=top;previousTop.current=el.scrollTop;
  },[snapshot,coordinated,rounds.timeline]);
  useLayoutEffect(()=>{
    const el=timeline.current;
    return()=>{
      if(!el||!latestSnapshot.current)return;
      readingPositions.delete(readingKey);
      if(follow.current)return;
      const edge=el.getBoundingClientRect().top;
      const node=[...el.querySelectorAll<HTMLElement>('[data-turn-id]')].find(item=>item.getBoundingClientRect().bottom>edge);
      readingPositions.set(readingKey,{top:el.scrollTop,turnId:node?.dataset.turnId,offset:node&&node.getBoundingClientRect().top-edge});
      if(readingPositions.size>maxReadingPositions)readingPositions.delete(readingPositions.keys().next().value!);
    };
  },[readingKey]);
  useLayoutEffect(syncTimeline,[snapshot,roundActivity,syncTimeline]);
  useLayoutEffect(()=>{
    const el=timeline.current,content=el?.firstElementChild;
    if(!el||!content)return;
    const observer=new ResizeObserver(syncTimeline);
    observer.observe(el);observer.observe(content);
    return()=>observer.disconnect();
  },[syncTimeline]);
  useEffect(()=>{panes.setRightAvailable(!!root);return()=>panes.setRightAvailable(false);},[root,panes.setRightAvailable]);

  async function command(action:'messages'|'cancel'|'permissions',body:Record<string,unknown>){
    if(locked.current||!snapshot||archived)return;
    const payload=action==='messages'?body:{...body,clientRequestId:crypto.randomUUID()};
    const login=authenticationVersion();
    locked.current=true;setPending(true);setActionError('');
    try{
      const next:AgentChatSnapshot=await api(path+'/'+action,payload,AbortSignal.timeout(30_000),'foreground',undefined,windowResponse);
      if(login!==authenticationVersion())return;
      if(!mounted.current){
        if(action==='messages'&&!Array.isArray(body.attachmentIds)&&drafts.get(draftKey)?.intent?.id===body.clientRequestId)drafts.delete(draftKey);
        changed.current();return;
      }
      acceptSnapshot(next);
      if(action==='messages'){
        const receipt=next.window?.receipt??next.turns.find(item=>item.clientRequestId===body.clientRequestId);
        if(!Array.isArray(body.attachmentIds)||receipt?.attachmentDelivery==='received')clearAcceptedDraft();
        else setUncertain(true);
      }
    }catch(error){
      if(!mounted.current||login!==authenticationVersion())return;
      if(action==='messages'&&intent.current?.id!==body.clientRequestId)return;
      setActionError(error as UiText);
      if(action==='messages'){
        const code=(error as {data?:{code?:string}}).data?.code;
        if(code==='CONVERSATION_MODEL_RESELECT'||code==='CONVERSATION_EFFORT_RESELECT')models.invalidate();
        if(submissionUnknown(error as Parameters<typeof submissionUnknown>[0]))setUncertain(true);
        else {
          if(uncertain){
            try{
              const next:AgentChatSnapshot=await api(latestPath(String(body.clientRequestId)),undefined,AbortSignal.timeout(12_000));
              if(!mounted.current||login!==authenticationVersion())return;
              const verified=acceptSnapshot(next);
              if(verified.window?.receipt?.clientRequestId===body.clientRequestId||
                verified.turns.some(turn=>turn.clientRequestId===body.clientRequestId)){if(!Array.isArray(body.attachmentIds))clearAcceptedDraft();return;}
            }catch{retry(value=>value+1);return;}
          }
          intent.current=null;setUncertain(false);
          drafts.set(draftKey,{text:draft.getText(),settings:{},attachments,intent:null,uncertain:false});
        }
      }
      retry(value=>value+1);
    }finally{locked.current=false;if(mounted.current)setPending(false);}
  }

  function send(event:FormEvent){
    event.preventDefault();
    if(unified){if(canSendRound){follow.current=true;rounds.send();}return;}
    if(!canSend||locked.current)return;
    const text=draft.getText();
    const previous=uncertain&&intent.current?JSON.parse(intent.current.signature):undefined;
    const body=previous??{text,...options,expectedVersion:snapshot?.version,...(attachments.length&&{attachmentIds:attachments.map(file=>file.uploadId)})};
    const clientRequestId=submissionId(intent,body);
    drafts.set(draftKey,{text,settings:{},attachments,intent:intent.current,uncertain:true});
    follow.current=true;
    void command('messages',{...body,clientRequestId});
  }
  const selectLegacyOptions=(value:AgentModelChoice)=>{
    setActionError('');
    setChoice(value.model||value.effort!==undefined?value:undefined);
    if(snapshot&&(value.model||value.effort!==undefined))rememberAgentModel(snapshot.agentId,{model:value.model??recorded.model,effort:value.effort||undefined});
  };
  const legacyOptions=(additional?:AdditionalModels)=><AgentTurnPicker agentId={snapshot?.agentId??''} agentLabel={label}
    state={models} value={options} current={recorded} controls={snapshot?.catalog} permission={editorPickerPermission(t,models.catalog??snapshot?.catalog,snapshot?.agentId,permissionMode,agent?.permissionModes?setPermission:undefined)} additional={additional}
    onOpen={rounds.openSettings} disabled={pending||uncertain} onChange={selectLegacyOptions}/>;
  const usageTarget=roundUsageTarget(rounds,{agentId:snapshot?.agentId??'',label,model:snapshot?.model??undefined,usage:agent?.operations?.usage},!!running,archived,selected.model);
  const closeActions=()=>{actionsMenu.current?.hidePopover();actionsButton.current?.focus({preventScroll:true});};
  const activeRound=rounds.active;
  const interrupt=activeRound&&activeRound.status!=='unknown'?
    <button type="button" className="danger" disabled={rounds.busy||rounds.actionBlocked(activeRound.id)}
      onClick={()=>void rounds.act('cancel',activeRound.id)}>{t('agents.interrupt')}</button>:
    running&&!rounds.coordinated?<button type="button" className="danger" disabled={pending}
      onClick={()=>void command('cancel',{turnId:running.id})}>{t('agents.interrupt')}</button>:null;

  return <div className={'session-layout agent-conversation'+(root&&panes.rightVisible?' with-git':'')}>
    <div className="session-center">
      <PaneToolbar showUsage={false} usage={usageTarget.agentId?<ConversationUsageButton target={usageTarget}/>:null}>
        {project?<span className="session-project muted" title={project.name}>{project.name}</span>:null}
        <h1 className="session-title" title={title}>{title}</h1>
        <button className="quiet session-actions-trigger" ref={actionsButton} type="button" aria-label={t('session.actions.label')} popoverTarget={actionsId}
          onClick={event=>{
            const rect=event.currentTarget.getBoundingClientRect();
            actionsMenu.current?.style.setProperty('--session-actions-top',rect.bottom+4+'px');
            actionsMenu.current?.style.setProperty('--session-actions-right',window.innerWidth-rect.right+'px');
          }}>{t('session.actions.label')} <span aria-hidden="true">▾</span></button>
        <div id={actionsId} ref={actionsMenu} popover="auto" className="session-actions-menu">
          <button type="button" autoFocus aria-busy={rounds.refreshing} onClick={()=>{closeActions();if(rounds.coordinated)rounds.refreshStatus();else retry(value=>value+1);}}>{t('session.actions.refresh')}</button>
          {project&&rounds.timeline?.projectId===project.id?<ProjectMemory key={project.id} project={project} timeline={rounds.timeline} loadSources={rounds.loadSources}
            nextTurn={rounds.canChooseProjectMemory?{selected:!!rounds.choice.projectMemory,available:rounds.projectMemoryAvailable&&!running,
              toggle:enabled=>rounds.chooseProjectMemory(enabled,options)}:undefined}
            nextProposal={rounds.canProposeProjectMemory||rounds.choice.proposeProjectMemory?{selected:!!rounds.choice.proposeProjectMemory,
              available:rounds.projectMemoryProposalAvailable&&!running,toggle:enabled=>rounds.chooseProjectMemoryProposal(enabled,options)}:undefined}
            beforeOpen={()=>{closeActions();rounds.refresh();return actionsButton.current;}}/>:null}
          <ConversationWorkspaceActions rounds={rounds} disabled={archived||pending||!!running}/>
        </div>
        {rounds.coordinated?<ConversationStatusHeader rounds={rounds} timeline={timeline} onLocate={()=>{follow.current=false;}}
          legacyTurnId={turn=>turn.source==='legacy-web'&&turn.agentId===snapshot?.agentId?turn.sourceTurnId:undefined}/>:
          snapshot?<span className={disconnected?'connection':'connection online'} role="status">
            {t(execution==='approval'||execution==='input'||execution==='unknown'?executionLabel(execution,snapshot.agentId):
              disconnected?'agents.connectionLost':running&&execution?executionLabel(execution,snapshot.agentId):'session.phase.idle')}
          </span>:null}
      </PaneToolbar>
    <main className="session-main" inert={panes.mobile&&panes.drawer!==null}>
      <div className="timeline-viewport">
      <div className="timeline" ref={timeline} role="region" tabIndex={0} aria-label={t('session.history.timeline')} {...navigation}
        onScroll={event=>{
          const el=event.currentTarget,top=el.scrollTop;
          const remaining=el.scrollHeight-el.clientHeight-top;
          if(top!==previousTop.current)follow.current=(follow.current&&remaining<=1)||(top>previousTop.current&&remaining<48);
          const reachedTop=previousTop.current>1&&atHistoryTop(el);
          previousTop.current=top;if(reachedTop)history.load();
          setShowLatest(!follow.current&&awayFromLatest(el));
        }}>
        <div className="timeline-content">
        {notificationNotice?<p role="status" className="notice">{text(notificationNotice)}</p>:null}
        {readingError?<div className="notice error" role="alert">{text(readingError)}<button type="button" onClick={()=>retry(value=>value+1)}>{t('common.refresh')}</button></div>:!snapshot?<p className="muted" role="status">{t('app.reading')}</p>:null}
        {history.notice}
        {snapshot?.nativeHistory?.length?<section aria-label={t('agents.cliHistoryImported')}>
          <p className="muted small">{t('agents.cliHistoryImported')}</p>
          {snapshot.nativeHistory.map((item,index)=><ConversationTextMessage key={index} user={item.role==='user'}
            name={item.role==='user'?t('agents.you'):label} agentId={item.role==='assistant'?snapshot.agentId:undefined}>
            {item.role==='user'?<div className="prose">{item.text}</div>:
              <WorkspaceReply workspace={workspace} itemId={'history-'+index} text={item.text}/>}
          </ConversationTextMessage>)}
        </section>:null}
        {snapshot&&legacyTurns?.map(item=>{
          const source=roundByLegacyTurn.get(item.id);
          return <section key={item.id} className="agent-turn" data-turn-id={item.id} tabIndex={-1}>
            <ConversationTextMessage user name={t('agents.you')} actions={source?<RequirementActions key={source.id} turn={source} rounds={rounds} readOnly={archived} disabled={!!running}/>:null}>
              <div className="prose">{item.text}</div>
              <SentAttachments files={item.attachments}/>
            </ConversationTextMessage>
            <ConversationTextMessage name={label} agentId={snapshot.agentId}>
              <AgentActivity steps={item.toolSteps} tools={item.tools} history={item.permissionHistory} running={item.status==='running'}
                events={item===legacyTurns?.at(-1)?snapshot.sessionEvents:undefined}/>
              {item.reply?<WorkspaceReply workspace={workspace} itemId={item.id} text={item.reply} streaming={item.status==='running'}/>:null}
              {item.status!=='completed'?<p className="muted small agent-turn-status" role={item.status==='running'?'status':undefined}>
                {t(executionLabel(executionState(item,snapshot.agentId),snapshot.agentId))}</p>:null}
              {item.error?<p className="notice error" role="alert">{item.error}</p>:null}
            </ConversationTextMessage>
            {!archived&&!rounds.coordinated?item.pending?.map(request=><div key={request.id} data-request-id={request.id} tabIndex={-1}><Pending pending={{method:request.method,params:request.data}} items={[]} busy={pending} respond={answer=>command('permissions',{turnId:item.id,requestId:request.id,answer})}/></div>):null}
            {item.permission&&!archived&&!rounds.coordinated?<section className="approval" data-request-id={item.permission.id} tabIndex={-1}><h2>{item.permission.title}</h2><div className="actions">{item.permission.options.map(option=><button key={option.id} type="button" disabled={pending} onClick={()=>void command('permissions',{turnId:item.id,requestId:item.permission!.id,optionId:option.id})}>{option.label}</button>)}</div></section>:null}
          </section>;
        })}
        {!legacyTurns?.length&&<AgentActivity events={snapshot?.sessionEvents}/>}
        {roundTurns.map(item=><ConversationRound sessionEvents={item===roundTurns.at(-1)?rounds.timeline?.sessionEvents:undefined} key={item.id} turn={item} rounds={rounds} readOnly={archived} actionsDisabled={!!running} workspace={workspace}/>)}
        {!roundTurns.length&&<AgentActivity events={rounds.timeline?.sessionEvents}/>}
        </div>
      </div>
      {showLatest?<ReturnToLatest timeline={timeline} onReturn={()=>{follow.current=true;syncTimeline();}}/>:null}
      </div>
      {archived?<p className="notice" role="status">{t('session.archived')}</p>:snapshot?<form className="composer agent-composer" onSubmit={send}>
        {disconnected?<p className="notice small" role="status">{t('agents.connectionLost')}</p>:null}
        {agent?.available===false?<p className="notice small" role="status">{agent.reason??t('agents.unavailable')}</p>:null}
        {composerError?<p className="notice error" role="alert">{text(composerError)}</p>:null}
        {uncertain?<p className="muted small" role="status">{t('agents.retryUnknown')}</p>:null}
        {unified?<ConversationRoundNotice rounds={rounds}/>:<QueuedConversationTurn rounds={rounds}/>}
        {legacyDraftOnly&&!rounds.draftOnly?<ActiveDraftNotice agentLabel={label}/>:null}
        <ComposerTextarea draft={draft} data-attachment-composer ref={composer} aria-label={t('session.composer.label')} placeholder={t('session.composer.placeholder')} maxLength={12000} readOnly={pending||uncertain||!!rounds.choice.intent} onChange={event=>editDraft(event.target.value)} onKeyDown={event=>{
          if(shouldSubmit(event.nativeEvent,{mobile:panes.mobileInput})){event.preventDefault();if(unified?canSendRound:canSend)event.currentTarget.form?.requestSubmit();}
        }}/>
        {acceptsAttachments||attachments.length?<Attachments items={attachments} attachmentTypes={attachmentTypes} canAdd={acceptsAttachments} disabled={pending||uncertain||rounds.busy||!!rounds.choice.intent}
          onChange={files=>{const cached=drafts.get(draftKey);setAttachments(files);drafts.set(draftKey,{...cached,text:draft.getText(),settings:{},attachments:files});}}/>:null}
        {!unified&&!acceptsAttachments&&attachments.length?<p className="muted small" role="status">{t('agents.attachments')}</p>:null}
        <div className="composer-bottom workspace-composer-bottom">
          {rounds.timeline||unified?<ConversationRoundSettings rounds={rounds} disabled={pending||uncertain} reload={reloadAgents}
            onLegacyChoice={(agent,choice)=>{if(agent===snapshot?.agentId)selectLegacyOptions(choice);}} fallback={legacyOptions}/>:legacyOptions()}
          <div className="composer-actions">{interrupt}
            {queueTarget?<button type="button" disabled={!rounds.canQueue||disconnected||!!readingError} onClick={()=>void rounds.queue(queueTarget,legacyDraftOnly?options:undefined)}>{t('session.composer.antigravityQueue')}</button>:null}
            <button type="submit" className="primary" disabled={unified?!canSendRound:!canSend}>{t('agents.send')}</button>
          </div>
        </div>
      </form>:null}
    </main></div>
    {root?<><PaneSeparator side="right"/><GitPanel key={panelKey} id={id} projectId={panelKey} workspaceId={project?.id} projectRoot={root} fileBase={projectBase+'/files'} gitBase={projectBase+'/git'} filesOnly={!project} tick={fileTick} visible={panes.rightVisible} openFile={openFile}
      webConversation={gitConversation} archived={archived} model={rounds.agentId===snapshot?.agentId?rounds.model.model??selected.model:null}
      onAddToChat={gitConversation&&workspaceDraft?(value)=>{if(mounted.current&&!locked.current&&!latestSnapshot.current?.archived&&latestSnapshot.current?.projectId===project?.id)workspaceDraft(value);}:undefined}/></>:null}
  </div>;
}
