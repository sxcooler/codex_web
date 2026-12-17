import {useCallback,useEffect,useLayoutEffect,useRef,useState} from 'react';
import type {AgentDescriptor,ConversationActionReceipt,ConversationCapabilities,ConversationHandoff,ConversationTimeline,ConversationTopicChange,ConversationTurn,ConversationWriteCeiling,TurnInput} from '../harness.ts';
import {acpAttachmentTypes,agentModelSelection,legacyAcp,modelDiscovery,useAgentCatalogs} from './AgentOptions.tsx';
import {useConversationScope} from './conversationScope.ts';
import {api,authenticationVersion,notModified,type ReadMode} from './api.ts';
import {drafts,type RoundDraft} from './drafts.ts';
import {msg,type UiText} from './i18n/text.ts';
import {submissionUnknown} from './submission.ts';
import type {TurnSettings} from './TurnOptions.tsx';
import type {PickerScreen} from './NextTurnPicker.tsx';
import {observeViewer,whenViewerAvailable} from './viewer.ts';
import {insertEarlierTurns,mergeLatestTurns,mergeLocatedTurns,rememberTurnPositions,type HistoryCursor} from './conversationHistory.ts';
import type {NotificationTarget} from '../codex/notificationTarget.ts';
import {acpAttachmentErrors,type Attachment} from './Attachments.tsx';

const timeout=()=>AbortSignal.timeout(30_000);
const latestWindow='?window=latest';
const windowResponse={timelineWindow:true} as const;
const pendingTurn=(turn?:ConversationTurn)=>turn&&['preparing','dispatching','running','unknown'].includes(turn.status)&&turn.recovery?.release?.status!=='verified';
type RoundAction='cancel'|'permissions'|'recovery/stop'|'recovery/verify-release';

export function useConversationRounds({id,originalAgent,agents,draftKey,hasDraftText,getDraftText,attachments=[],readOnly,blocked,managed=false,onAccepted}:{id?:string;originalAgent?:string;agents:AgentDescriptor[]|null;draftKey:string;hasDraftText:boolean;getDraftText:()=>string;attachments?:Attachment[];readOnly:boolean;blocked:boolean;managed?:boolean;onAccepted:()=>void}){
  const path=id?'/conversations/'+encodeURIComponent(id):undefined;
  const {onRestricted}=useConversationScope();
  const canSwitch=agents?.find(agent=>agent.id===originalAgent)?.conversation!==false;
  const [timeline,setTimeline]=useState<ConversationTimeline>(),latest=useRef<ConversationTimeline|undefined>(undefined);
  const headTurns=useRef<ConversationTurn[]|undefined>(undefined);
  const positions=useRef(new Map<string,number>());
  const [history,setHistory]=useState<HistoryCursor>({}),olderCursor=useRef<HistoryCursor|undefined>(undefined);
  const [historyBusy,setHistoryBusy]=useState(false),[historyError,setHistoryError]=useState<UiText>('');
  const olderRequest=useRef<AbortController|undefined>(undefined);
  const updateHistory=useCallback((next:HistoryCursor)=>{
    olderCursor.current=next;setHistory(next);setHistoryError('');
  },[]);
  const storedTag=useRef<{path:string;login:number;value:string}|undefined>(undefined);
  const scopeRevision=useRef(0),lastRead=useRef(0),readSequence=useRef(0);
  const lastWeb=useRef<ConversationTurn|undefined>(undefined),everManaged=useRef(managed);
  const [readError,setReadError]=useState<UiText>(''),[actionError,setActionError]=useState<UiText>('');
  const [checkedAction,setCheckedAction]=useState<ConversationActionReceipt>();
  const actionFocus=useRef<{key:string;previous:Element|null}|undefined>(undefined);
  const [choice,setChoice]=useState<RoundDraft>(()=>drafts.get(draftKey)?.round??{settings:{}}),chosen=useRef(choice);
  const [busy,setBusy]=useState(false),[refreshing,setRefreshing]=useState(false);
  const locked=useRef(false),mounted=useRef(false),refresh=useRef<(foreground?:boolean)=>void>(()=>{});
  const ceilingDraft=choice.ceilingDraft;
  const versionedAttempt=useRef<{key:string;requestId:string}>(undefined);
  const topicAttempt=useRef<{key:string;body:Record<string,unknown>}>(undefined);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;olderRequest.current?.abort();};},[]);
  const accepted=useRef(onAccepted);accepted.current=onAccepted;
  useLayoutEffect(()=>{
    const focus=actionFocus.current;
    if(!focus)return;
    const receipt=document.querySelector<HTMLElement>('[data-action-receipt="'+CSS.escape(focus.key)+'"]');
    if(!receipt)return;
    actionFocus.current=undefined;
    if(document.activeElement===document.body||document.activeElement===focus.previous){
      const group=receipt.closest('details:not([open])');
      (group?.querySelector('summary')??receipt).focus({preventScroll:true});
    }
  },[timeline,checkedAction]);
  const updateChoice=useCallback((next:RoundDraft,clearText=false,freeze=false)=>{
    const cached=drafts.get(draftKey)??{text:'',settings:{},attachments:[]};
    const sent=clearText?chosen.current.intent?.attachmentIds:undefined;
    const value={...cached,text:clearText?'':next.intent?.text??cached.text,round:next,
      attachments:sent?cached.attachments.filter(item=>!sent.includes(item.uploadId??'')):cached.attachments};
    if(freeze){if(!drafts.freezeRound(draftKey,value))return false;}
    else drafts.set(draftKey,value);
    chosen.current=next;
    if(mounted.current)setChoice(next);
    return true;
  },[draftKey]);
  const accept=useCallback((next:ConversationTimeline,renewCursor=false)=>{
    if(next?.conversationId!==id||!Number.isSafeInteger(next.version)||!Array.isArray(next.turns)||!Array.isArray(next.bindings))throw msg('round.invalidSnapshot');
    if(latest.current&&next.version<latest.current.version)return false;
    if(next.restrictedSources?.length&&onRestricted){
      onRestricted({conversationId:next.conversationId,restrictedSources:next.restrictedSources});
      return false;
    }
    storedTag.current=undefined;
    const restrictionChanged=JSON.stringify(latest.current?.restrictedSources)!==JSON.stringify(next.restrictedSources);
    if(restrictionChanged){olderRequest.current?.abort();positions.current.clear();updateHistory({});}
    const previous=restrictionChanged?undefined:latest.current;
    const head=next.turns;
    headTurns.current=head;
    rememberTurnPositions(positions.current,next);
    if(next.window){
      const requirementSource=next.window.requirementSource;
      const saved=requirementSource?previous?.turns.map(turn=>turn.id===requirementSource.id?requirementSource:turn)??[]:previous?.turns??[];
      const merged=mergeLatestTurns(saved,head);
      if(!olderCursor.current||renewCursor||saved.length&&head.length&&!merged.overlaps){
        updateHistory({value:next.window.nextCursor,anchor:head[0]?.id});
      }
      next={...next,turns:merged.turns};
    }else updateHistory({});
    latest.current=next;
    lastWeb.current=next.window?.latestWeb??head.filter(turn=>turn.source==='web').at(-1);
    everManaged.current||=next.managed;
    if(mounted.current)setTimeline(next);
    const action=chosen.current.action;
    if(action&&next.actions?.some(receipt=>receipt.clientRequestId===action.clientRequestId)){
      const cachedAction=drafts.get(draftKey)?.round?.action;
      if(cachedAction?.clientRequestId===action.clientRequestId)updateChoice({...chosen.current,action:undefined});
      else{
        chosen.current={...chosen.current,action:cachedAction};
        if(mounted.current)setChoice(chosen.current);
      }
    }
    const queueIntent=chosen.current.queueIntent;
    if(queueIntent&&(next.queuedTurn?.clientRequestId===queueIntent.clientRequestId||head.some(turn=>turn.clientRequestId===queueIntent.clientRequestId))){
      const clear=drafts.get(draftKey)?.text===queueIntent.text;
      updateChoice({...chosen.current,queueIntent:undefined},clear);
      if(mounted.current){if(clear)accepted.current();setActionError('');}
    }
    const cached=drafts.get(draftKey),intent=chosen.current.intent;
    if(!intent)return true;
    const turn=next.window?.receipt?.clientRequestId===intent.clientRequestId?next.window.receipt:
      head.find(item=>item.clientRequestId===intent.clientRequestId);
    if(cached?.round?.intent?.clientRequestId!==intent.clientRequestId){
      chosen.current=cached?.round??{settings:{}};
      if(mounted.current){setChoice(chosen.current);if(cached?.text===''&&(turn?.deliveryState==='received'||turn?.recovery))accepted.current();}
      return true;
    }
    const nativeRequest=turn?.status==='running'&&(turn.permission||turn.pending?.length);
    if(turn?.deliveryState==='received'||turn?.recovery?.tracking==='stopped'||nativeRequest){
      const clear=cached.text===intent.text;
      updateChoice({...chosen.current,intent:undefined,projectMemory:undefined,proposeProjectMemory:undefined,handoffSelection:undefined},clear);
      if(clear&&mounted.current)accepted.current();
      if(mounted.current)setActionError('');
    }else if(turn?.deliveryState==='not-sent'&&!pendingTurn(turn)){
      updateChoice({...chosen.current,intent:undefined});
    }
    return true;
  },[id,draftKey,onRestricted,updateChoice,updateHistory]);
  const discardScope=useCallback(()=>{
    ++scopeRevision.current;
    storedTag.current=undefined;olderCursor.current=undefined;
    headTurns.current=undefined;
    positions.current.clear();
    latest.current=undefined;lastWeb.current=undefined;setTimeline(undefined);setCheckedAction(undefined);
    setHistory({});setHistoryError('');
  },[]);
  const readTimeline=useCallback(async(signal:AbortSignal,mode:ReadMode,renewCursor=false)=>{
    if(!path)return;
    const login=authenticationVersion(),request=++readSequence.current,session=scopeRevision.current;
    const receipt=chosen.current.intent?.clientRequestId;
    const resource=path+'/timeline'+latestWindow+(receipt?'&receipt='+encodeURIComponent(receipt):'');
    const previous=latest.current,previousHead=headTurns.current,cached=storedTag.current;
    const validator=!renewCursor&&previous&&cached?.path===resource&&cached.login===login?cached.value:undefined;
    let tag:string|undefined;
    try{
      const next=await api(resource,undefined,AbortSignal.any([signal,timeout()]),mode,undefined,
        {etag:validator,received:value=>{tag=value;}});
      signal.throwIfAborted();
      if(login!==authenticationVersion()||request<lastRead.current||session!==scopeRevision.current)return latest.current;
      if(next?.deferred)return latest.current;
      lastRead.current=request;
      if(next!==notModified&&(!latest.current||headTurns.current===previousHead||next.version>latest.current.version||renewCursor)&&accept(next,renewCursor)&&tag){
        storedTag.current={path:resource,login,value:tag};
      }
      setReadError('');
      return latest.current;
    }catch(error){
      if(signal.aborted||login!==authenticationVersion()||request<lastRead.current||session!==scopeRevision.current)throw error;
      lastRead.current=request;storedTag.current=undefined;
      const {status,data}=(error??{}) as {status?:number;data?:{code?:string}};
      if(status===401||status===403||status===404||status===409||data?.code==='RUNTIME_CONVERSATION_SCOPE_UNAVAILABLE'){
        discardScope();
      }
      setReadError(error as UiText);
      throw error;
    }
  },[path,accept,discardScope]);
  const loadSources=useCallback(async(signal:AbortSignal)=>{
    if(!path)throw msg('round.invalidSnapshot');
    const login=authenticationVersion(),session=scopeRevision.current;
    const next:ConversationTimeline=await api(path+'/timeline',undefined,AbortSignal.any([signal,timeout()]));
    signal.throwIfAborted();
    if(login!==authenticationVersion()||session!==scopeRevision.current)throw new DOMException('Conversation scope changed','AbortError');
    if(next?.conversationId!==id||!Array.isArray(next.turns))throw msg('round.invalidSnapshot');
    return next;
  },[path,id]);
  const readNotice=useCallback(async(signal:AbortSignal,target:NotificationTarget,match:(turns:ConversationTurn[]|undefined)=>boolean)=>{
    const login=authenticationVersion(),session=scopeRevision.current;
    const head=await readTimeline(signal,'foreground');
    if(match(headTurns.current)||!head?.window||!path)return head;
    const position=target.roundId?'&roundId='+encodeURIComponent(target.roundId):
      target.threadId&&target.turnId?'&nativeSessionId='+encodeURIComponent(target.threadId)+'&nativeTurnId='+encodeURIComponent(target.turnId):undefined;
    if(!position)return;
    const located:ConversationTimeline=await api(path+'/timeline'+latestWindow+position,undefined,AbortSignal.any([signal,timeout()]));
    signal.throwIfAborted();
    const saved=latest.current;
    if(!saved||!mounted.current||login!==authenticationVersion()||session!==scopeRevision.current)return;
    if(located?.conversationId!==id||!located.window||!Array.isArray(located.turns))throw msg('round.invalidSnapshot');
    if(!match(located.turns))return;
    latest.current={...saved,turns:mergeLocatedTurns(saved.turns,located,positions.current,located.version<saved.version)};
    setTimeline(latest.current);
    return located;
  },[path,id,readTimeline]);

  const loadEarlier=async(beforeInsert:()=>void)=>{
    const cursor=olderCursor.current;if(!path||!cursor?.value||olderRequest.current)return;
    const controller=new AbortController();olderRequest.current=controller;
    const signal=AbortSignal.any([controller.signal,timeout()]);
    const login=authenticationVersion(),session=scopeRevision.current;
    const current=()=>!signal.aborted&&mounted.current&&login===authenticationVersion()&&session===scopeRevision.current;
    setHistoryBusy(true);setHistoryError('');
    try{
      const next:ConversationTimeline=await api(path+'/timeline'+latestWindow+'&before='+encodeURIComponent(cursor.value),undefined,signal);
      if(!current()||olderCursor.current!==cursor||!latest.current)return;
      if(next.conversationId!==id||!next.window||!Array.isArray(next.turns))throw msg('round.invalidSnapshot');
      const saved=latest.current;
      rememberTurnPositions(positions.current,next);
      beforeInsert();
      latest.current={...saved,turns:insertEarlierTurns(saved.turns,next.turns,cursor.anchor,next.version<saved.version)};
      setTimeline(latest.current);
      updateHistory({value:next.window.nextCursor,anchor:next.turns[0]?.id});
    }catch(error){
      if(!mounted.current||controller.signal.aborted||login!==authenticationVersion()||session!==scopeRevision.current||olderCursor.current!==cursor)return;
      if(signal.aborted){setHistoryError(msg('api.read.timeout'));return;}
      const {status,data}=(error??{}) as {status?:number;data?:{code?:string}};
      if(status===401||status===403||status===404||status===409){discardScope();setReadError(error as UiText);}
      else if(status===410||data?.code==='CONVERSATION_TIMELINE_CURSOR_INVALID'){
        try{await readTimeline(signal,'foreground',true);if(current())setHistoryError(msg('round.historyRenewed'));}
        catch(refreshError){if(current())setHistoryError(refreshError as UiText);}
      }else setHistoryError(error as UiText);
    }finally{olderRequest.current=undefined;if(mounted.current)setHistoryBusy(false);}
  };

  useEffect(()=>{
    if(!path||!canSwitch)return;
    let request:AbortController|undefined,timer:ReturnType<typeof setTimeout>|undefined;
    const stop=()=>{request?.abort();request=undefined;clearTimeout(timer);setRefreshing(false);};
    const load=(foreground=false)=>{
      if(request&&!foreground)return;
      request?.abort();
      clearTimeout(timer);
      const current=new AbortController();request=current;
      if(foreground)setRefreshing(true);
      void readTimeline(current.signal,foreground?'foreground':'passive').catch(()=>{}).finally(()=>{
        if(current.signal.aborted)return;
        request=undefined;
        if(foreground)setRefreshing(false);
        const newest=lastWeb.current;
        if(chosen.current.intent||latest.current?.queuedTurn?.state==='queued'||pendingTurn(newest)&&!newest?.recovery)timer=setTimeout(load,newest?.status==='unknown'?2500:750);
        else if(managed||everManaged.current)timer=setTimeout(load,5000);
      });
    };
    const unwatch=observeViewer(()=>{refresh.current=load;load(!latest.current);},()=>{refresh.current=()=>{};stop();});
    return unwatch;
  },[path,managed,readTimeline,canSwitch]);

  const agentId=choice.agentId??timeline?.activeAgentId??originalAgent??'';
  const [settingsOpened,openSettings]=useState(false);
  const agent=agents?.find(item=>item.id===agentId);
  const coordinated=managed||!!timeline?.managed||!!readError&&everManaged.current;
  const unified=canSwitch&&(coordinated||!!choice.projectMemory||!!choice.proposeProjectMemory||!!ceilingDraft||!!agent?.configured||!!agentId&&!!originalAgent&&agentId!==originalAgent||!!choice.intent);
  const canChooseProjectMemory=!!(timeline&&!coordinated&&!readOnly&&!choice.intent&&agentId===originalAgent
    &&canSwitch&&timeline.bindings.some(binding=>binding.agentId===agentId));
  const projectMemoryAvailable=!!(canChooseProjectMemory&&timeline?.canSend&&agent?.available&&!blocked&&!busy&&!readError);
  const chooseProjectMemory=(selected:boolean,settings:TurnSettings)=>{
    if(!canChooseProjectMemory||locked.current||chosen.current.intent||selected&&!projectMemoryAvailable)return;
    setActionError('');
    updateChoice({...chosen.current,agentId,settings,projectMemory:selected||undefined});
  };
  const switchAgents=agents?.filter(item=>canSwitch?item.conversation!==false:item.id===originalAgent)??null;
  const needsAgentOptions=!!agent?.configured&&!settingsOpened&&!choice.intent;
  const agentCapabilityPath=(id:string)=>path&&timeline?path+'/capabilities?agentId='+encodeURIComponent(id):undefined;
  const capabilityPath=unified&&agent?.available&&agent.conversation!==false?agentCapabilityPath(agentId):undefined;
  const useLegacyAcp=legacyAcp(agentId,agent);
  const catalogScope=JSON.stringify([path,timeline?.projectId,timeline?.topic?.id,timeline?.bindings
    .filter(binding=>!binding.retired).map(binding=>[binding.id,binding.nativeSessionId,binding.identity])]);
  const agentCatalogs=useAgentCatalogs(catalogScope);
  const models=agentCatalogs(capabilityPath,api,modelDiscovery(agentId,agent));
  const catalog=models.catalog;
  const controlsPath=capabilityPath&&!needsAgentOptions?capabilityPath+'&mode=controls':undefined;
  const login=authenticationVersion(),controlsKey=JSON.stringify([controlsPath,catalogScope,login]);
  const [capability,setCapability]=useState<{key:string;controls?:ConversationCapabilities;error?:boolean}>();
  const [revision,reloadControls]=useState(0);
  useEffect(()=>{
    if(!controlsPath)return;
    const controller=new AbortController();
    const unwatch=whenViewerAvailable(()=>{
      const settle=(value?:ConversationCapabilities)=>{
        if(!controller.signal.aborted&&login===authenticationVersion())
          setCapability({key:controlsKey,...(Array.isArray(value?.permissions)?{controls:value}:{error:true})});
      };
      void api(controlsPath,undefined,AbortSignal.any([controller.signal,timeout()]),'passive')
        .then(value=>settle(value?.deferred?undefined:value),()=>settle());
    });
    return()=>{controller.abort();unwatch();};
  },[controlsPath,controlsKey,login,revision]);
  const controls=capability?.key===controlsKey?capability.controls:undefined;
  const operations=controls?.operations??catalog?.operations??agent?.operations;
  const writeCeiling=timeline?.writeCeiling??'inherit';
  const ceilingAllowed=writeCeiling==='inherit'||controls?.writeCeilings?.includes(writeCeiling)===true;
  useEffect(()=>{
    if(timeline&&ceilingDraft?.mode===writeCeiling)updateChoice({...chosen.current,ceilingDraft:undefined});
  },[timeline,ceilingDraft?.mode,writeCeiling,updateChoice]);
  const retainDraft=()=>{
    const saved=drafts.get(draftKey);
    if(saved&&!drafts.freezeRound(draftKey,{...saved,round:chosen.current}))setActionError(msg('round.draftStorageUnavailable'));
  };
  const selectWriteCeiling=(mode:ConversationWriteCeiling)=>{
    if(!timeline||readOnly||locked.current)return;
    updateChoice({...chosen.current,ceilingDraft:mode===writeCeiling?undefined:{mode,version:timeline.version}});
    retainDraft();
  };
  const lastRequest=timeline?.window?.latestWeb??timeline?.turns.filter(turn=>turn.source==='web').at(-1);
  const freshBinding=lastRequest?.recovery?.release?.status==='verified';
  const topic=timeline?.topic;
  const bindingId=freshBinding?undefined:timeline?.bindings.filter(binding=>binding.agentId===agentId&&!binding.retired&&binding.topicId===topic?.id).at(-1)?.id;
  const confirmed=bindingId?(timeline?.window?timeline.window.confirmedSettings.find(item=>item.bindingId===bindingId)?.settings:
    timeline?.turns.filter(turn=>turn.bindingId===bindingId&&turn.deliveryState==='received')
      .map(turn=>turn.configured?.model?turn.configured:turn.actual).filter(settings=>!!settings?.model).at(-1)):undefined;
  const current=confirmed??(!catalog&&controls?.defaultModel?{model:controls.defaultModel,effort:controls.defaultEffort}:undefined);
  const model=agentModelSelection(catalog,choice.settings,current);
  const savedMode=choice.settings.permissionMode;
  const nativeMode=controls?.defaultPermissionMode??catalog?.defaultPermissionMode;
  const lastMode=confirmed?.permissionMode??(lastRequest?.agentId===agentId?lastRequest.configured?.permissionMode:undefined);
  const mode=agent?.view==='standard'&&controls?.defaultPermissionMode==='auto'
    ?[savedMode,lastMode].find(value=>controls.permissions.some(option=>option.id===value))??'auto'
    :savedMode==='prompt'&&nativeMode==='native'?'native':savedMode??nativeMode??(agent?.view==='native'?'ask':'prompt');
  const policy=controls?.permissions.find(item=>item.id===mode);
  const active=pendingTurn(lastRequest)?lastRequest:undefined;
  const activeAgent=agents?.find(agent=>agent.id===active?.agentId),activeOperations=activeAgent?.operations;
  const legacyActive=legacyAcp(active?.agentId,activeAgent);
  const draftOnly=!!active&&active.status!=='unknown'&&!active.recovery&&(activeAgent?.view==='standard'&&activeOperations?.steer?.state!=='supported'||legacyActive);
  const offeredTypes=acpAttachmentTypes(operations?.attachments,!operations&&useLegacyAcp);
  const modalities=model.entry?.inputModalities;
  const attachmentTypes=offeredTypes?.includes('file')&&modalities?.length&&!modalities.includes('image')
    ?offeredTypes.filter(type=>type!=='image'):offeredTypes;
  const attachmentIds=attachmentTypes?attachments.flatMap(file=>file.status==='ready'&&file.uploadId?[file.uploadId]:[]):[];
  const attachmentsReady=!attachments.length||attachmentIds.length===attachments.length&&!acpAttachmentErrors(attachments,attachmentTypes).size;
  const queuedTurn=timeline?.queuedTurn;
  const queueTarget=active?.status==='running'&&(timeline?.queueAvailable||legacyActive&&active.nativeSessionId)?active.id:undefined;
  const queueSelected=active?active.agentId===agentId:operations?.queue?.state==='supported'||useLegacyAcp&&!operations;
  const canQueue=!!(path&&timeline&&!readOnly&&!busy&&!blocked&&!readError&&!queuedTurn&&!choice.intent&&!choice.handoffSelection
    &&!choice.projectMemory&&!choice.proposeProjectMemory&&!ceilingDraft&&!attachments.length&&queueSelected&&(queueTarget||!active&&!activeOperations)&&hasDraftText);
  const canChangeTopic=!!(path&&timeline&&!readOnly&&!blocked&&!busy&&!readError&&!active&&!choice.intent&&(timeline.canSend||topic?.closed));
  const retainEdits=draftOnly||!!active?.recovery||!!ceilingDraft||!ceilingAllowed;
  const saveEditedText=useCallback((text:string,legacyDraftOnly=false)=>{
    const cached=drafts.get(draftKey)??{settings:{},attachments:[]};
    const next={...cached,text};
    if(!chosen.current.intent&&!readOnly&&(retainEdits||legacyDraftOnly)){
      if(drafts.freezeRound(draftKey,{...next,round:chosen.current}))return;
      setActionError(msg('round.draftStorageUnavailable'));
    }
    drafts.set(draftKey,next);
  },[draftKey,readOnly,retainEdits]);
  const ready=!!(path&&timeline?.canSend&&agent?.available&&!readOnly&&!blocked&&!choice.intent&&!ceilingDraft&&!busy&&!readError&&queuedTurn?.state!=='queued'&&!model.missingModel&&!model.missingEffort&&
    (writeCeiling==='inherit'?policy?.available:ceilingAllowed)&&attachmentsReady&&(hasDraftText||attachmentIds.length));
  const needsHandoff=!!timeline&&(agentId!==(timeline.activeAgentId??originalAgent)||freshBinding||!!topic?.id&&!bindingId);
  const canProposeProjectMemory=!!(canSwitch&&timeline?.projectId&&bindingId&&!needsHandoff&&!readOnly&&!choice.intent);
  const projectMemoryProposalAvailable=!!(canProposeProjectMemory&&timeline?.canSend&&agent?.available&&!blocked&&!busy&&!readError);
  const chooseProjectMemoryProposal=(selected:boolean,settings:TurnSettings)=>{
    if(locked.current||chosen.current.intent||selected&&!projectMemoryProposalAvailable)return;
    setActionError('');
    updateChoice({...chosen.current,agentId,settings,proposeProjectMemory:selected||undefined});
  };
  const handoffSelection=choice.handoffSelection;
  const canSend=ready;

  const command=async(action:'messages'|'queue'|'queue/withdraw'|'write-ceiling'|RoundAction|`topic/${ConversationTopicChange['kind']}`,body:Record<string,unknown>)=>{
    if(!path||locked.current)return;
    const login=authenticationVersion(),session=scopeRevision.current;locked.current=true;setBusy(true);setActionError('');
    try{
      const next=await api(path+'/'+action,body,timeout(),'foreground',undefined,windowResponse);
      if(login===authenticationVersion()&&session===scopeRevision.current){accept(next);return true;}
    }catch(error){
      if(login!==authenticationVersion()||session!==scopeRevision.current)return;
      if(action==='messages'){
        if(chosen.current.intent?.clientRequestId!==body.clientRequestId)return;
        const failure=error as Parameters<typeof submissionUnknown>[0];
        const rejected=!!failure.status&&failure.status>=400&&failure.status<500;
        if(!rejected&&submissionUnknown(failure))return;
        updateChoice({...chosen.current,intent:undefined});
        if(failure.data?.code==='CONVERSATION_MODEL_RESELECT'||failure.data?.code==='CONVERSATION_EFFORT_RESELECT')models.invalidate();
      }
      if(mounted.current)setActionError(error as UiText);
      const status=(error as {status?:number})?.status;
      if((action.startsWith('topic/')||action==='queue')&&status&&status>=400&&status<500)return false;
    }finally{
      locked.current=false;if(mounted.current){setBusy(false);refresh.current();}
    }
  };
  const send=async()=>{
    if(!canSend||!timeline||chosen.current.intent||locked.current)return;
    const text=getDraftText();
    if(!text.trim()&&!attachmentIds.length)return;
    const payload:TurnInput={agentId,expectedVersion:timeline.version,text,...choice.settings,permissionMode:mode,
      ...(handoffSelection&&{handoffSelection}),...(attachmentIds.length&&{attachmentIds}),
      ...(choice.proposeProjectMemory&&{proposeProjectMemory:true})};
    const intent={...payload,clientRequestId:crypto.randomUUID()} as NonNullable<RoundDraft['intent']>;
    if(payload.handoffSelection){
      // Older saved drafts can explicitly restrict the history sent to the recipient.
      const login=authenticationVersion(),session=scopeRevision.current;
      locked.current=true;setBusy(true);
      try{
        const preview:ConversationHandoff|null=await api(path+'/handoff/preview',payload,timeout());
        const current=drafts.get(draftKey);
        if(!mounted.current||login!==authenticationVersion()||session!==scopeRevision.current||chosen.current!==choice||
          current?.text!==payload.text||JSON.stringify(current.attachments.map(file=>file.uploadId))!==JSON.stringify(payload.attachmentIds??[]))return;
        if(!preview?.selectionDigest){setActionError(msg('round.scopeChanged'));return;}
        intent.handoffDigest=preview.selectionDigest;
      }catch(error){if(mounted.current)setActionError(error as UiText);return;}
      finally{locked.current=false;if(mounted.current)setBusy(false);}
    }
    if(updateChoice({...choice,intent},false,true))void command('messages',intent);
    else setActionError(msg('round.draftStorageUnavailable'));
  };
  const retry=()=>{const intent=chosen.current.intent;if(intent&&!readOnly)void command('messages',intent);};
  const requestKey=(...fields:unknown[])=>{
    const key=JSON.stringify([authenticationVersion(),id,...fields]);
    if(versionedAttempt.current?.key!==key)versionedAttempt.current={key,requestId:crypto.randomUUID()};
    return versionedAttempt.current.requestId;
  };
  const queue=async(expectedTurnId=queueTarget,settings=choice.settings)=>{
    if(!canQueue||!expectedTurnId||locked.current)return;
    const draft=getDraftText();
    if(!draft.trim())return;
    const {model,effort}=settings;
    const permissionMode=unified&&controls?.defaultPermissionMode==='auto'?mode:settings.permissionMode;
    const previous=chosen.current.queueIntent;
    const clientRequestId=previous?.expectedTurnId===expectedTurnId&&previous.text===draft&&previous.model===model&&previous.effort===effort&&previous.permissionMode===permissionMode
      ?previous.clientRequestId:crypto.randomUUID();
    const queueIntent={expectedTurnId,clientRequestId,text:draft,model,effort,permissionMode};
    if(!updateChoice({...chosen.current,queueIntent},false,true)){setActionError(msg('round.draftStorageUnavailable'));return;}
    const result=await command('queue',queueIntent);
    if(result!==undefined&&chosen.current.queueIntent===queueIntent){
      updateChoice({...chosen.current,queueIntent:undefined});
    }
  };
  const withdrawQueuedTurn=()=>{
    if(queuedTurn&&!readOnly)void command('queue/withdraw',{clientRequestId:queuedTurn.clientRequestId});
  };
  const changeWriteCeiling=(mode:ConversationWriteCeiling,expectedVersion:number)=>{
    if(!timeline||readOnly||blocked||active||chosen.current.intent||locked.current)return;
    return command('write-ceiling',{mode,expectedVersion,clientRequestId:requestKey('write-ceiling',expectedVersion,mode)});
  };
  const changeTopic=async({kind,...fields}:ConversationTopicChange)=>{
    if(!timeline||!canChangeTopic||locked.current)return;
    const key=JSON.stringify([authenticationVersion(),id,kind,fields]);
    if(topicAttempt.current?.key!==key){
      topicAttempt.current={key,body:{...fields,expectedVersion:timeline.version,clientRequestId:crypto.randomUUID()}};
    }
    const applied=await command(`topic/${kind}`,topicAttempt.current.body);
    if(applied!==undefined)topicAttempt.current=undefined;
    return applied;
  };
  const actions=checkedAction&&!timeline?.actions?.some(receipt=>receipt.clientRequestId===checkedAction.clientRequestId)
    ? [...(timeline?.actions??[]),checkedAction]:timeline?.actions??[];
  const actionBlocked=(turnId:string,requestId?:string)=>!!choice.action||actions.some(receipt=>receipt.turnId===turnId&&
    (receipt.kind==='cancel'||receipt.requestId===requestId)&&!['not-sent','rejected'].includes(receipt.status));
  const act=async(action:RoundAction,turnId:string,fields:Record<string,unknown>={})=>{
    if(action==='recovery/stop'||action==='recovery/verify-release'){
      if(!timeline||readOnly||locked.current)return;
      await command(action,{turnId,expectedVersion:timeline.version,clientRequestId:requestKey(action,turnId,timeline.version)});
      return;
    }
    const requestId=typeof fields.requestId==='string'?fields.requestId:undefined;
    if(!path||!timeline||readOnly||locked.current||chosen.current.action||actionBlocked(turnId,requestId))return;
    const clientRequestId=crypto.randomUUID(),forReceipt={turnId,clientRequestId,requestId};
    if(!updateChoice({...chosen.current,action:forReceipt},false,true)){setActionError(msg('round.actionStorageUnavailable'));return;}
    actionFocus.current={key:clientRequestId,previous:document.activeElement};
    const login=authenticationVersion(),session=scopeRevision.current;
    locked.current=true;setBusy(true);setActionError('');
    try{
      const next:ConversationTimeline=await api(path+'/'+action,{...fields,turnId,expectedVersion:timeline.version,clientRequestId},timeout(),'foreground',undefined,windowResponse);
      if(login===authenticationVersion()&&session===scopeRevision.current)accept(next);
    }catch(error){
      if(login!==authenticationVersion()||session!==scopeRevision.current)return;
      const failure=error as {status?:number};
      if(failure.status&&failure.status>=400&&failure.status<500){
        if(drafts.get(draftKey)?.round?.action?.clientRequestId===clientRequestId)updateChoice({...chosen.current,action:undefined});
        if(mounted.current)setActionError(error as UiText);
      }
    }finally{locked.current=false;if(mounted.current){setBusy(false);refresh.current();}}
  };
  const checkAction=async()=>{
    const action=chosen.current.action;
    if(!path||!action||locked.current)return;
    actionFocus.current={key:action.clientRequestId,previous:document.activeElement};
    const login=authenticationVersion(),session=scopeRevision.current;
    locked.current=true;setBusy(true);setActionError('');
    try{
      const {receipt}:{receipt:ConversationActionReceipt}=await api(path+'/actions/'+encodeURIComponent(action.clientRequestId),undefined,timeout());
      if(login!==authenticationVersion()||session!==scopeRevision.current||receipt.clientRequestId!==action.clientRequestId)return;
      if(mounted.current)setCheckedAction(receipt);
      if(chosen.current.action?.clientRequestId===action.clientRequestId)updateChoice({...chosen.current,action:undefined});
    }catch(error){
      if(login!==authenticationVersion()||session!==scopeRevision.current)return;
      if((error as {data?:{code?:string}}).data?.code==='CONVERSATION_ACTION_NOT_FOUND'){
        if(chosen.current.action?.clientRequestId===action.clientRequestId)updateChoice({...chosen.current,action:undefined});
        if(mounted.current)setActionError(msg('round.actionMissing'));
      }else if(mounted.current)setActionError(error as UiText);
    }finally{locked.current=false;if(mounted.current){setBusy(false);refresh.current();}}
  };
  const selectAgent=(id:string,settings:TurnSettings={})=>{
    if(chosen.current.intent||locked.current||!switchAgents?.some(agent=>agent.id===id&&agent.available))return;
    setActionError('');
    openSettings(true);
    updateChoice({agentId:id,settings,action:chosen.current.action,queueIntent:chosen.current.queueIntent,ceilingDraft,handoffSelection:chosen.current.handoffSelection});
    if(writeCeiling!=='inherit'||ceilingDraft)retainDraft();
    refresh.current();
  };
  const selectSettings=(settings:TurnSettings)=>{
    if(!chosen.current.intent&&!locked.current)updateChoice({...chosen.current,agentId,settings});
  };
  const startAutomaticDraft=()=>{
    if(!locked.current&&!chosen.current.intent&&chosen.current.handoffSelection){
      updateChoice({...chosen.current,handoffSelection:undefined});setActionError('');
    }
  };
  return {timeline,unified,coordinated,canChooseProjectMemory,projectMemoryAvailable,chooseProjectMemory,agent,agentId,agents,switchAgents,agentCapabilityPath,catalogScope,agentCatalogs,models,model,controls,operations,attachmentTypes,current,policy,mode,choice,active,draftOnly,queuedTurn,queueTarget,canQueue,queue,withdrawQueuedTurn,canSend,busy,readError:canSwitch?readError:'',actionError,
    canProposeProjectMemory,projectMemoryProposalAvailable,chooseProjectMemoryProposal,
    openSettings:(screen:PickerScreen)=>{
      openSettings(true);
      if(screen==='permission'&&capability?.key===controlsKey&&capability.error)reloadControls(value=>value+1);
    },needsAgentOptions:needsAgentOptions&&hasDraftText,
    topic,canChangeTopic,changeTopic,startAutomaticDraft,
    selectAgent,selectSettings,send,retry,act,readNotice,actions,actionBlocked,checkAction,saveEditedText,writeCeiling,ceilingAllowed,ceilingDraft,selectWriteCeiling,changeWriteCeiling,
    hasEarlier:!!history.value,historyBusy,historyError,loadEarlier,loadSources,
    refreshing,refresh:()=>refresh.current(),refreshStatus:()=>refresh.current(true)};
}

export type ConversationRounds=ReturnType<typeof useConversationRounds>;

export function useConversationSources(enabled:boolean,load:ConversationRounds['loadSources'],version?:number){
  const [value,setValue]=useState<ConversationTimeline>();
  const [error,setError]=useState<UiText>('');
  const [attempt,retry]=useState(0);
  useEffect(()=>{
    if(!enabled){setValue(undefined);setError('');return;}
    const controller=new AbortController();
    setValue(undefined);setError('');
    void load(controller.signal).then(next=>{if(!controller.signal.aborted)setValue(next);})
      .catch(error=>{if(!controller.signal.aborted)setError(error as UiText);});
    return()=>controller.abort();
  },[enabled,load,version,attempt]);
  return {value,error,retry:()=>retry(count=>count+1)};
}
