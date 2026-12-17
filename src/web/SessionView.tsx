import {atHistoryTop,useTimelineNavigation} from './useTimelineNavigation.ts';
import {observeViewer,viewerAvailable} from './viewer.ts';
import {authenticationVersion,type ReadMode} from './api.ts';
import {createSessionPublication,sameCommandScope} from './sessionPublication.ts';
import type {MessageKey} from './i18n/messages.ts';
import {useLocale} from './i18n/LocaleProvider.tsx';
import {msg,type UiText} from './i18n/text.ts';
import {emptyCatalog,type ProjectCatalog,type Workspace} from './ProjectPicker.tsx';
import {sessionGroups} from './sessionGroups.ts';
import {QuestionContext} from './Questions.tsx';
import {useCallback,useEffect,useId,useLayoutEffect,useMemo,useRef,useState} from 'react';
import type {Json} from './api.ts';
import {activeTurnConflict,applyChange,refreshRetainedHistory,prependHistory,hasActiveTurnConflict} from './sessionSync.ts';
import {modelOverloadNotice} from './turnActivity.ts';
import {turnOutcome} from './turnFeedback.ts';
import {appendOutgoing,holdUnconfirmedAttachments,mergeOutgoing,needsHistoryCheck,reconcileMessages,submissionUnknown,type Outgoing,type Submission} from './submission.ts';
import {drafts,suggestedDraft} from './drafts.ts';
import {ComposerTextarea,useComposerDraft} from './composerDraft.tsx';
import {useConversationScope} from './conversationScope.ts';
import {nativeDraftKey} from './conversationIdentity.ts';
import {writeSession,markSessionWrite,clearSessionWrite} from './handoff.ts';
import {Attachments,type Attachment} from './Attachments.tsx';
import {TurnOptions,type TurnSettings} from './TurnOptions.tsx';
import type {AdditionalModels} from './NextTurnPicker.tsx';
import {ConversationUsageButton} from './ConversationUsage.tsx';
import {PaneSeparator,PaneToolbar,usePanes} from './PaneLayout.tsx';
import {Message,Pending} from './Conversation.tsx';
import {ReturnToLatest,awayFromLatest} from './ReturnToLatest.tsx';
import {AgentActivity,useConversationHistory,ConversationRound,ConversationRoundNotice,ConversationRoundSettings,ConversationWorkspaceActions,NativeRequirementContext,NativeRoundMessages,roundUsageTarget} from './ConversationRounds.tsx';
import {ConversationStatusHeader} from './ConversationStatus.tsx';
import {ProjectMemory} from './ProjectMemory.tsx';
import {useConversationRounds} from './useConversationRounds.ts';
import {notificationRoundId,useRoundNotification} from './useRoundNotification.ts';
import type {AgentDescriptor,ConversationTurn} from '../harness.ts';
import {GitPanel} from './GitPanel.tsx';
import {readSendShortcut,shouldSubmit} from './preferences.ts';
import {forwardSharedState} from './sharedState.ts';
import type {NotificationTarget} from '../codex/notificationTarget.ts';
import {HarnessSessionContext,useHarnessSessionContext} from './harnessProject.tsx';
const cwdKey=(path='')=>{const normal=path.replaceAll('\\','/').replace(/^\/\/\?\/UNC\//i,'//').replace(/^\/\/\?\//,'').replace(/\/+$/,'');return /^[a-z]:\//i.test(normal)||normal.startsWith('//')?normal.toLowerCase():normal;};
const phases:Record<string,MessageKey>={IDLE:'session.phase.idle',RUNNING:'session.phase.running',WAITING_APPROVAL:'session.phase.approval',WAITING_INPUT:'session.phase.input',RELEASED:'session.phase.released',EXTERNAL:'session.phase.external',UNKNOWN:'session.phase.unknown'};
const noTurns:Json[]=[];
function timelineContentBottom(timeline:HTMLElement,top:number){
  return timeline.firstElementChild!.getBoundingClientRect().bottom-top+parseFloat(getComputedStyle(timeline).paddingBottom);
}
function readingAnchor(timeline:HTMLElement){
  const bounds=timeline.getBoundingClientRect();
  let item:HTMLElement|undefined,offset=0;
  for(const el of timeline.querySelectorAll<HTMLElement>('[data-item-id], .turn-outcome, [data-client-id]')){
    const rect=el.getBoundingClientRect();
    if(rect.height>0&&rect.bottom>bounds.top&&rect.top<bounds.bottom){item=el;offset=rect.top-bounds.top;break;}
  }
  const blank=Math.max(0,Math.round(bounds.height-timelineContentBottom(timeline,bounds.top)));
  return {item,offset,top:timeline.scrollTop,blank};
}
export function Session({hideWorkflow=false,catalog=emptyCatalog,projects=[],workRoot=null,desktopProjectlessRoot=null,id,onChanged,onReleased,notification,onNotificationHandled,agents=null,reloadAgents=()=>{},managed=false}:{hideWorkflow?:boolean;catalog?:ProjectCatalog;projects?:Workspace[];workRoot?:string|null;desktopProjectlessRoot?:string|null;id:string;onChanged:()=>Promise<void>;onReleased:(result:Json)=>void;notification?:NotificationTarget&{token:number};onNotificationHandled:(target:NotificationTarget&{token:number})=>void;agents?:AgentDescriptor[]|null;reloadAgents?:()=>void;managed?:boolean}){
  const {t,text,locale}=useLocale();
  const {api,url,target}=useConversationScope(),proof=target?.conversationId,draftKey=nativeDraftKey(id,proof);
  const saved=useRef(drafts.get(draftKey));
  const [outgoing,setOutgoing]=useState<Outgoing[]>(saved.current?.outgoing??[]),outgoingRef=useRef(outgoing);
  const initial=saved.current?.initialSnapshot?.thread?.id===id?saved.current.initialSnapshot:null;
  const initiallyConflicted=!!initial&&hasActiveTurnConflict(initial);
  const [snapshot,setSnapshot]=useState<Json|null>(initial),[error,setError]=useState<UiText>(''),[readFailure,publishReadError]=useState<UiText>(initiallyConflicted?msg('session.sync.conflict'):''),[reading,setReading]=useState(false),[connected,publishConnected]=useState(false),[busy,setBusy]=useState(false),[settings,setSettings]=useState<TurnSettings>(saved.current?.settings??{}),[attachments,setAttachments]=useState<Attachment[]>(saved.current?.attachments??[]),[gitTick,setGitTick]=useState(0),[aborting,setAborting]=useState(false),[uncertain,setUncertain]=useState(saved.current?.uncertain??false);
  const {text:draftText,kind:draftKind}=useComposerDraft(saved.current?.text??'');
  const harnessContext=useHarnessSessionContext(id,snapshot?.thread?.id===id);
  const [nativeSelectionBlocked,setNativeSelectionBlocked]=useState(false);
  const [contextTick,setContextTick]=useState(0);
  const [syncConflict,setSyncConflict]=useState<{turnId?:string}|undefined>(initiallyConflicted?{turnId:initial.activeTurnId}:undefined);
  const readError=syncConflict&&snapshot&&activeTurnConflict(snapshot)==='unfinished'?msg('session.sync.unfinished'):readFailure;
  const verifying=typeof readError==='object'&&'key' in readError&&(readError.key==='session.sync.conflict'||readError.key==='session.sync.unfinished');
  const [showVerification,setShowVerification]=useState(false);
  useEffect(()=>{
    if(!verifying){setShowVerification(false);return;}
    const timer=setTimeout(()=>setShowVerification(true),600);
    return ()=>clearTimeout(timer);
  },[verifying]);
  const visibleReadError=verifying&&!showVerification?'':readError;
  const [announcement,setAnnouncement]=useState({token:0,text:''}),knownOutcomes=useRef<{id:string;statuses:Map<string,string>}|undefined>(undefined);
  useEffect(()=>{
    if(!snapshot?.thread)return;
    const turns=snapshot.thread.turns??[],latest=turns.at(-1),previous=knownOutcomes.current;
    if(previous&&previous.id===snapshot.thread.id&&latest?.status==='failed'&&previous.statuses.get(latest.id)!=='failed'){
      const outcome=turnOutcome(latest,locale,syncConflict?.turnId??snapshot.activeTurnId);if(!outcome)return;setAnnouncement(old=>({token:old.token+1,text:[outcome?.title,outcome?.reason].filter(Boolean).join(' · ')}));
    }
    knownOutcomes.current={id:snapshot.thread.id,statuses:new Map(turns.map((turn:Json)=>[turn.id,turn.status]))};
  },[snapshot,locale,syncConflict]);
  const [openFile,setOpenFile]=useState<{path:string;fragment?:string}>();
  const [historyLoading,setHistoryLoading]=useState(false),[historyError,setHistoryError]=useState<{cursor:string;error:UiText}>();
  const [opening,setOpening]=useState(false),[checking,setChecking]=useState(!initial),[openError,setOpenError]=useState<UiText>('');
  const [subagent,setSubagent]=useState(false);
  const [optionsError,setOptionsError]=useState<UiText>(''),[attachmentError,setAttachmentError]=useState<UiText>('');
  const earlier=useRef<(signal?:AbortSignal,retryCursor?:string)=>Promise<boolean>>(async()=>false),prepend=useRef<ReturnType<typeof readingAnchor>|null>(null),historyRetry=useRef<HTMLButtonElement>(null);
  const resume=useRef<()=>void>(()=>{});
  const waitForRead=useRef<(signal:AbortSignal,includeHistory?:boolean)=>Promise<void>>(async()=>{});
  const snapshotRef=useRef<Json|null>(initial),notificationHold=useRef(false),nativeAdmission=useRef<()=>boolean>(()=>false);
  const [notificationNotice,setNotificationNotice]=useState<UiText>(''),[reveal,setReveal]=useState<{turnId?:string;itemId?:string;token:number}>();
  const intent=useRef<Submission['current']>(saved.current?.intent??null),submitting=useRef(false),mounted=useRef(true),refresh=useRef<(restartHistory?:boolean)=>void>(()=>{}),recheck=useRef<()=>void>(()=>{}),pause=useRef<()=>void>(()=>{}),scroll=useRef<HTMLDivElement>(null),follow=useRef(saved.current?.follow??true),restored=useRef(false),panes=usePanes();
  const openDocument=useCallback((path:string,fragment?:string)=>{setOpenFile({path,fragment});if(!panes.rightVisible)panes.toggle('right');},[panes.rightVisible,panes.toggle]);
  const collapsed=panes.composerCollapsed,composerId=useId(),menuId=useId(),menu=useRef<HTMLDivElement>(null),menuButton=useRef<HTMLButtonElement>(null),[menuOpen,setMenuOpen]=useState(false),input=useRef<HTMLTextAreaElement>(null),expandButton=useRef<HTMLButtonElement>(null);
  const shortcutLabel=!panes.mobileInput&&readSendShortcut()==='mod-enter'?'Ctrl/Cmd+Enter':'Enter';
  const composerScroll=useRef<{top:number;following:boolean}|null>(null),layoutScroll=useRef<number|null>(null);
  const [showLatest,setShowLatest]=useState(false);
  const previousScroll=useRef(0),pageAnchor=useRef<ReturnType<typeof readingAnchor>|null>(null),pageTail=useRef(0),pageSpacer=useRef<HTMLDivElement>(null);
  const setTimelineTop=(timeline:HTMLElement,top:number)=>{
    timeline.scrollTop=top;layoutScroll.current=previousScroll.current=timeline.scrollTop;
    setShowLatest(!follow.current&&awayFromLatest(timeline));
  };
  const readAtTop=(timeline:HTMLElement)=>{
    if(!atHistoryTop(timeline))return;
    if(snapshotRef.current?.history?.nextCursor)void earlier.current().catch(()=>{});
    else roundHistory.load();
  };
  const setPageTail=(tail:number)=>{
    const spacer=pageSpacer.current;
    if(!spacer||tail===pageTail.current)return;
    pageTail.current=tail;spacer.style.height=tail?tail+'px':'';
  };
  const keepScrollableTop=(timeline:HTMLElement,top:number,limit=pageTail.current)=>{
    if(limit===0){setPageTail(0);return;}
    const bottom=timelineContentBottom(timeline,timeline.getBoundingClientRect().top);
    // Keep the blank space the reader already saw, even if the viewport can grow with its contents.
    setPageTail(Math.min(limit,Math.max(0,Math.ceil(top-timeline.scrollTop+timeline.clientHeight-bottom))));
  };
  const setFollowing=(value:boolean)=>{
    if(value){
      prepend.current=null;
      pageAnchor.current=null;
      setPageTail(0);
    }
    follow.current=value;
    if(scroll.current)scroll.current.style.overflowAnchor=value||pageAnchor.current?'none':'';
  };
  const clearPageAnchor=(resetTail=false)=>{
    pageAnchor.current=null;
    if(resetTail)setPageTail(0);
    setFollowing(follow.current);
  };
  const restorePageAnchor=(timeline:HTMLElement,anchor:ReturnType<typeof readingAnchor>)=>{
    const top=anchor.item?.isConnected?timeline.scrollTop+anchor.item.getBoundingClientRect().top-timeline.getBoundingClientRect().top-anchor.offset:anchor.top;
    keepScrollableTop(timeline,top,anchor.blank);
    setTimelineTop(timeline,top);
  };
  const returnToLatest=(timeline:HTMLElement)=>{
    setFollowing(true);setTimelineTop(timeline,timeline.scrollHeight);
  };
  const followContent=(timeline:HTMLElement)=>{
    const bottom=timeline.scrollHeight-timeline.clientHeight;
    if(Math.abs(bottom-timeline.scrollTop)>1)setTimelineTop(timeline,bottom);
  };
  const followAtPageEnd=(timeline:HTMLElement)=>{
    if(!pageTail.current||timeline.scrollHeight-timeline.scrollTop-timeline.clientHeight>1)return false;
    returnToLatest(timeline);
    return true;
  };
  const readUp=(timeline:HTMLElement)=>{
    if(atHistoryTop(timeline)){readAtTop(timeline);return;}
    if(follow.current||pageAnchor.current){pageAnchor.current=null;setFollowing(false);}
  };
  const navigation=useTimelineNavigation(previousScroll,readUp,timeline=>{clearPageAnchor(true);setFollowing(false);setTimelineTop(timeline,0);readAtTop(timeline);},followAtPageEnd);
  const setCollapsed=(value:boolean)=>{if(value===collapsed)return;if(scroll.current)composerScroll.current={top:scroll.current.scrollTop,following:follow.current};panes.setComposerCollapsed(value);};
  useLayoutEffect(()=>{const anchor=composerScroll.current;composerScroll.current=null;if(!anchor)return;const timeline=scroll.current;if(timeline){setFollowing(anchor.following);setTimelineTop(timeline,anchor.following?timeline.scrollHeight:anchor.top);}if(collapsed)expandButton.current?.focus({preventScroll:true});else if(!panes.mobileInput)input.current?.focus({preventScroll:true});},[collapsed]);
  useEffect(()=>{menu.current?.hidePopover();},[id,panes.drawer]);
  const closeMenu=()=>{menu.current?.hidePopover();menuButton.current?.focus({preventScroll:true});};
  const saveReadingPosition=()=>drafts.setReadingPosition(draftKey,previousScroll.current,follow.current);
  const saveDraft=(text=draftText.getText(),options=settings,files=attachments,unknown=uncertain)=>{drafts.set(draftKey,{...drafts.get(draftKey),text,settings:options,attachments:files,outgoing:outgoingRef.current,uncertain:unknown,intent:intent.current,top:restored.current?previousScroll.current:saved.current?.top,follow:follow.current});};
  useEffect(()=>{
    const append=(event:Event)=>{
      const detail=(event as CustomEvent).detail;
      if(detail?.threadId!==id)return;
      const next=suggestedDraft(draftText.getText(),detail.text);
      if(next===null){setNotificationNotice(msg('rich.draftTooLong'));return;}
      draftText.setText(next);saveDraft(next);setNotificationNotice(msg('rich.draftReady'));
      if(collapsed)setCollapsed(false);else input.current?.focus();
    };
    window.addEventListener('rich-content-draft',append);
    return()=>window.removeEventListener('rich-content-draft',append);
  },[id,draftText,collapsed,settings,attachments,uncertain]);
  const updateOutgoing=(change:(messages:Outgoing[])=>Outgoing[],notify=true)=>{
    const previous=drafts.get(draftKey)?.outgoing??outgoingRef.current,next=change(previous);if(next===previous)return;
    outgoingRef.current=next;const unknown=next.some(needsHistoryCheck),cached=drafts.get(draftKey);
    if(cached)drafts.set(draftKey,{...cached,outgoing:next,uncertain:unknown});
    if(mounted.current){setOutgoing(next);setUncertain(unknown);}
    if(notify)window.dispatchEvent(new CustomEvent('outgoing-changed',{detail:id}));
  };
  useEffect(()=>{const changed=(event:Event)=>{if((event as CustomEvent).detail!==draftKey)return;outgoingRef.current=drafts.get(draftKey)?.outgoing??[];setOutgoing(outgoingRef.current);setUncertain(outgoingRef.current.some(needsHistoryCheck));recheck.current();};window.addEventListener('outgoing-changed',changed);return()=>window.removeEventListener('outgoing-changed',changed);},[draftKey]);
  useEffect(()=>{saveDraft();},[settings,attachments,uncertain]);
  const filePanel=snapshot?.project??(snapshot&&workRoot&&cwdKey(snapshot.thread?.cwd)===cwdKey(workRoot)?{id:'files-root:'+workRoot,path:workRoot}:null);
  useEffect(()=>{panes.setRightAvailable(!!filePanel);return()=>panes.setRightAvailable(false);},[filePanel?.id,panes.setRightAvailable]);
  useEffect(()=>{
    mounted.current=true;let disposed=false,inflight=false,paused=false,lastPhase='',baseline:Json|null=initial,source:EventSource|undefined,sharedStream=false,controller:AbortController|undefined,statusController:AbortController|undefined,historyController:AbortController|undefined,timer:ReturnType<typeof setTimeout>|undefined;
    let currentConnection=connected,currentReadFailure=readFailure;
    const setConnected=(value:boolean)=>{if(value!==currentConnection){currentConnection=value;publishConnected(value);}};
    const setReadError=(value:UiText)=>{if(value!==currentReadFailure){currentReadFailure=value;publishReadError(value);}};
    let queuedHistory:AbortController|undefined,failedCursor:string|undefined;
    const readWaiters=new Set<()=>void>(),readIdle=()=>{for(const finish of readWaiters)finish();};
    waitForRead.current=(signal,includeHistory=true)=>{
      const idle=()=>!inflight&&(!includeHistory||!queuedHistory);
      signal.throwIfAborted();if(idle())return Promise.resolve();
      return new Promise((resolve,reject)=>{
        const cleanup=()=>{readWaiters.delete(finish);signal.removeEventListener('abort',abort);};
        const finish=()=>{if(idle()){cleanup();resolve();}};
        const abort=()=>{cleanup();reject(signal.reason);};
        readWaiters.add(finish);signal.addEventListener('abort',abort,{once:true});
      });
    };
    let initialReadPending=true,openReadPending=false,openingWrite=false,pendingForeground=false;
    // A confirmed gap remains outstanding across a hidden tab, even if its read was cancelled.
    let repairPending=false;
    let startupStopped=false,syncPending=initiallyConflicted,conflictAttempted=initiallyConflicted,resyncQueued=false;
    const login=authenticationVersion();
    const isCurrentView=()=>!disposed&&login===authenticationVersion();
    const display=createSessionPublication(next=>{if(isCurrentView()){setSnapshot(next);}});
    snapshotRef.current=baseline;
    nativeAdmission.current=()=>isCurrentView()&&!paused&&!startupStopped&&!syncPending&&!repairPending&&!openingWrite&&viewerAvailable();
    let conflictFloor:{epoch:string;revision:number}|undefined=initiallyConflicted&&Number.isSafeInteger(initial.revision)?{epoch:initial.epoch,revision:initial.revision}:undefined,conflictTurnId:string|undefined=initiallyConflicted?initial.activeTurnId:undefined;
    const noteConflict=(evidence?:Json)=>{
      display.flush();
      const wasPending=syncPending,previousTurnId=conflictTurnId;syncPending=true;
      const epoch=evidence?.epoch??evidence?.id?.split(':')[0],revision=evidence?.revision;
      if(typeof epoch==='string'&&Number.isSafeInteger(revision)&&(!conflictFloor||epoch!==conflictFloor.epoch||revision>conflictFloor.revision))conflictFloor={epoch,revision};
      if(evidence?.thread&&activeTurnConflict(evidence)==='unfinished')conflictTurnId=evidence.activeTurnId??undefined;
      else conflictTurnId=evidence?.patch?.state?.activeTurnId??evidence?.activeTurnId??conflictTurnId??baseline?.activeTurnId;
      if(!wasPending||previousTurnId!==conflictTurnId)setSyncConflict({turnId:conflictTurnId});if(!wasPending)setReadError(msg('session.sync.conflict'));
    };
    // Runtime deltas also carry state metadata; they do not renew the automatic retry budget.
    const stateSignal=(change:Json)=>!!(change.patch?.turn||!change.patch?.delta&&!change.patch?.item&&(change.patch?.state||change.patch?.thread));
    const requestConflict=(evidence?:Json,newSignal=false)=>{
      const signal=evidence?.id,epoch=signal?.split(':')[0],changedEpoch=typeof epoch==='string'&&epoch!==(conflictFloor?.epoch??baseline?.epoch);
      if(changedEpoch){historyController?.abort();if(!openingWrite)controller?.abort();}
      if(changedEpoch||newSignal&&Number.isSafeInteger(evidence?.revision)&&(!conflictFloor||evidence!.revision>conflictFloor.revision))conflictAttempted=false;
      noteConflict(evidence);
      if(!conflictAttempted){conflictAttempted=true;repairPending=true;setChecking(true);if(inflight)resyncQueued=true;else schedule(undefined,true);}
    };
    const accept=(next:Json,change?:Json)=>{
      if(!isCurrentView())return;
      const previous=baseline;
      baseline=next;snapshotRef.current=next;
      if(failedCursor&&failedCursor!==next.history?.nextCursor){
        failedCursor=undefined;if(historyRetry.current===document.activeElement)scroll.current?.focus({preventScroll:true});setHistoryError(undefined);
      }
      if(previous&&cwdKey(next.thread?.cwd)!==cwdKey(previous.thread?.cwd)){
        setOpenFile(undefined);setContextTick(n=>n+1);setGitTick(n=>n+1);
      }
      if(!next.historyPending){
        startupStopped=false;
        const cached=drafts.get(draftKey);if(cached?.initialSnapshot)drafts.set(draftKey,{...cached,initialSnapshot:undefined});
      }
      display.accept(next,previous,change);
      updateOutgoing(messages=>messages.length?reconcileMessages(messages,(next.thread?.turns??[]).flatMap((turn:Json)=>turn.items??[])):messages,false);
      let listChanged=!!previous&&next.thread.name!==previous.thread.name;
      if(next.phase!==lastPhase&&['IDLE','RELEASED'].includes(next.phase)){setGitTick(n=>n+1);if(lastPhase)listChanged=true;}
      if(listChanged)void onChanged();lastPhase=next.phase;
    };
    let detachShared:(()=>void)|undefined,reconnectTimer:ReturnType<typeof setTimeout>|undefined;
    const disconnect=()=>{clearTimeout(reconnectTimer);reconnectTimer=undefined;detachShared?.();detachShared=undefined;source?.close();source=undefined;};
    const schedule=(epoch?:string,conflict=false)=>{
      if(disposed||paused||!viewerAvailable()||startupStopped||syncPending&&!conflict)return;
      if(baseline?.historyPending&&inflight&&(!epoch||epoch===baseline.epoch))return;
      if(epoch&&epoch!==baseline?.epoch){historyController?.abort();if(!openingWrite)controller?.abort();}
      display.flush();repairPending=true;
      setChecking(true);
      if(inflight){resyncQueued=true;return;}
      if(!timer)timer=setTimeout(()=>{timer=undefined;void load(false,false,'foreground');},200);
    };
    const connect=(sharedOnly=paused)=>{
      disconnect();if(!isCurrentView()||!viewerAvailable())return;
      // Account-wide pushes must remain available while the thread baseline is loading or unavailable.
      const shared=sharedStream=sharedOnly||!baseline,cursor=baseline?.syncCursor;
      const path=shared?'/api/state/events':'/api/sessions/'+id+'/events'+(cursor?'?cursor='+encodeURIComponent(cursor):'');
      const stream=new EventSource(url(path));source=stream;
      detachShared=forwardSharedState(stream,()=>{setConnected(false);connect();});
      const alive=()=>isCurrentView()&&(!paused||shared)&&source===stream;
      let replayReset=false;
      for(const event of ['ready','ping'])stream.addEventListener(event,()=>{if(alive())setConnected(!shared);});
      // Replay precedes ready. Let its evidence and any interrupted repair share one read.
      stream.addEventListener('ready',()=>{
        if(alive()&&!shared&&repairPending&&!timer&&(!inflight||controller?.signal.aborted))schedule(undefined,true);
      });
      stream.addEventListener('resync',event=>{
        if(!alive())return;
        let evidence:Json={};try{evidence=JSON.parse((event as MessageEvent).data);}catch{}
        if(evidence?.threadId&&evidence.threadId!==id)return;
        const wireId=(event as MessageEvent).lastEventId;
        if(evidence?.id!==undefined&&(typeof evidence.id!=='string'||wireId&&evidence.id!==wireId)){requestConflict();return;}
        if(inflight)readChanges.push({...evidence,kind:'resync'});
        const epoch=evidence?.id?.split(':')[0],newReset=!epoch&&!replayReset;
        if(newReset)replayReset=true;
        if(!syncPending){schedule(epoch);return;}
        if(newReset){conflictAttempted=false;requestConflict();}
        else if(epoch&&(epoch!==conflictFloor?.epoch||evidence.revision>(conflictFloor?.revision??-1)))requestConflict(evidence,true);
      });
      stream.addEventListener('change',event=>{if(!alive())return;try{
        const {data,lastEventId}=event as MessageEvent;
        const change=JSON.parse(data);
        if(!change||typeof change!=='object'||typeof change.id!=='string'){requestConflict();return;}
        if(typeof change.threadId==='string'&&change.threadId!==id)return;
        if(lastEventId&&change.id!==lastEventId){requestConflict();return;}
        if(inflight)readChanges.push(change);
        if(syncPending&&(!baseline||activeTurnConflict(baseline)!=='unfinished')){requestConflict(change,stateSignal(change));return;}
        const next=applyChange(baseline!,change);
        if(!next){requestConflict(change,stateSignal(change));return;}
        if(syncPending){
          const turn=change.patch?.turn;
          if(activeTurnConflict(next)!=='unfinished'||turn&&turn.id===next.unfinishedEarlierTurnId&&turn.status!=='inProgress'){
            requestConflict(change,true);return;
          }
          noteConflict(next);
        }
        setConnected(true);if(!syncPending&&!startupStopped&&!repairPending)setReadError('');
        if(next!==baseline){
          const changedCwd=cwdKey(next.thread?.cwd)!==cwdKey(baseline?.thread?.cwd);
          accept(changedCwd?{...next,project:null}:next,syncPending||repairPending||changedCwd?undefined:change);
          if(changedCwd)schedule(undefined,syncPending);
        }
      }catch{requestConflict();}});
      stream.onerror=()=>{
        if(!alive())return;
        replayReset=false;setConnected(false);
        // EventSource remembers received IDs, which can be ahead of the applied cursor after a gap.
        if(!shared&&stream.readyState===EventSource.CONNECTING){
          disconnect();reconnectTimer=setTimeout(()=>connect(),3000);
        }
      };
    };
    let readChanges:Json[]=[];
    let pendingOpen=false,openFailures=0,openRetry:ReturnType<typeof setTimeout>|undefined;
    const cancelOpenRetry=()=>{if(openRetry)clearTimeout(openRetry);openRetry=undefined;};
    const load=async(checkOpen=false,restartHistory=false,readMode:ReadMode='passive')=>{
      if(disposed||paused||!viewerAvailable())return;
      if(historyController)try{await waitForRead.current(AbortSignal.timeout(30_000));}catch(e:any){if(!disposed){setReadError(e);setChecking(false);}return;}
      if(disposed||paused||!viewerAvailable())return;if(inflight){if(checkOpen)pendingOpen=true;else if(readMode==='foreground'&&controller?.signal.aborted)pendingForeground=true;else if(syncPending)resyncQueued=true;return;}inflight=true;readChanges=[];if(!source)connect();statusController?.abort();controller=new AbortController();const request=controller,previousCursor=baseline?.syncCursor;setReading(true);
      if(repairPending){readMode='foreground';setChecking(true);clearTimeout(timer);timer=undefined;}
      let retryOpen=false,historyRecoveryFailed=false;
      try{
        if(checkOpen&&!baseline?.archived&&(!proof||baseline)){
          cancelOpenRetry();setOpening(true);openingWrite=true;
          const signal=AbortSignal.any([request.signal,AbortSignal.timeout(30_000)]);
          try{const opened=await writeSession(id,()=>api('/sessions/'+id+'/open',{},signal),proof,api);if(!disposed&&baseline?.historyPending&&opened.epoch!==baseline.epoch){baseline=null;snapshotRef.current=null;display.accept(null);connect(true);}if(baseline&&!source)connect();if(!disposed&&!request.signal.aborted){openFailures=0;setOpenError('');setOpening(false);}}
          catch(e:any){
            if(e.data?.code==='RUNTIME_SUBAGENT_THREAD')throw e;
            if(!disposed&&!request.signal.aborted){
              retryOpen=++openFailures<3&&(!e.status||e.status>=500||e.data?.code==='RUNTIME_THREAD_BUSY');
              const detail=signal.reason?.name==='TimeoutError'?msg('session.open.timeout'):e;
              setOpenError(msg('session.open.failed',retryOpen,detail));
            }
          }
        }
        openingWrite=false;if(checkOpen&&!disposed&&!request.signal.aborted)openReadPending=true;if(disposed||request.signal.aborted||paused||!viewerAvailable())return;
        const readSignal=AbortSignal.any([request.signal,AbortSignal.timeout(30_000)]),snapshotUrl='/sessions/'+id+(restartHistory?'?restartHistory=true':'');let next:Json;try{next=await api(snapshotUrl,undefined,readSignal,readMode);}catch(e:any){if(e.data?.code!=='RUNTIME_SYNC_RESTARTED'||disposed||request.signal.aborted||paused)throw e;next=await api('/sessions/'+id,undefined,readSignal,readMode);}
        if(disposed||request.signal.aborted||paused||next.deferred)return;
        if(next.thread?.id!==id){requestConflict();return;}
        const snapshotConflict=activeTurnConflict(next);
        if(snapshotConflict==='unverified'){requestConflict(next);return;}
        try{
          next=await refreshRetainedHistory(baseline,next,(cursor,signal)=>{
            if(cursor===failedCursor)throw new Error('History page awaiting reader retry');
            return api('/sessions/'+id+'/history?before='+encodeURIComponent(cursor),undefined,signal,readMode);
          },request.signal);
        }catch(error:any){
          if(!disposed&&!request.signal.aborted&&!paused&&error.code!=='RUNTIME_BACKGROUND_DEFERRED'){historyRecoveryFailed=true;noteConflict();}
          throw error;
        }
        if(disposed||request.signal.aborted||paused)return;
        const verifiedCwd=cwdKey(next.thread?.cwd);
        for(const change of readChanges){
          if(change.id?.split(':')[0]!==next.epoch)continue;
          if(change.kind==='resync'&&change.revision<=next.revision)continue;
          const replayed=applyChange(next,change);
          if(!replayed){requestConflict(change);return;}
          next=replayed;
        }
        if(baseline&&next.epoch===baseline.epoch&&next.revision<baseline.revision){requestConflict(baseline);return;}
        const conflict=activeTurnConflict(next);
        if(snapshotConflict==='unfinished'&&!conflict){requestConflict(readChanges.at(-1),true);return;}
        if(conflict==='unverified'||conflictFloor&&conflictFloor.epoch===next.epoch&&next.revision<conflictFloor.revision){requestConflict(next);return;}
        const directoryChanged=verifiedCwd!==cwdKey(next.thread?.cwd);
        if(scroll.current&&restored.current&&!follow.current)prepend.current=readingAnchor(scroll.current);
        accept(directoryChanged?{...next,project:null}:next);
        initialReadPending=false;openReadPending=false;
        // A new directory or an unversioned reset can invalidate a snapshot already in transit.
        repairPending=directoryChanged||readChanges.some(change=>change.kind==='resync'&&!change.id);
        resyncQueued=repairPending;
        conflictAttempted=false;
        if(conflict==='unfinished'){
          noteConflict(next);
        }else{
          syncPending=false;conflictFloor=undefined;conflictTurnId=undefined;
          setSyncConflict(undefined);
          setReadError(next.historyPending&&!['EXTERNAL','UNKNOWN'].includes(next.phase)?msg('session.history.startedPending'):'');
        }
        if(!source||sharedStream||next.syncCursor!==previousCursor)connect();}
      catch(e:any){if(!disposed&&!request.signal.aborted&&!paused&&e.code!=='RUNTIME_BACKGROUND_DEFERRED'){if(baseline?.historyPending&&e.data?.code==='RUNTIME_HISTORY_NOT_MATERIALIZED')startupStopped=true;setReadError(syncPending&&!historyRecoveryFailed?msg('session.sync.conflict'):e);if(e.data?.code==='RUNTIME_SUBAGENT_THREAD'){paused=true;setSubagent(true);connect(true);}}}
      finally{
        openingWrite=false;inflight=false;
        if(!disposed){
          setChecking(false);setReading(false);if(checkOpen)setOpening(false);
          if(pendingOpen){pendingOpen=false;void load(true,false,'foreground');}
          else if(pendingForeground){pendingForeground=false;void load(false,false,'foreground');}
          else if(retryOpen&&!paused&&viewerAvailable()&&!request.signal.aborted)openRetry=setTimeout(()=>{openRetry=undefined;void load(true,false,'foreground');},3000);
        }
        if(resyncQueued){resyncQueued=false;if(repairPending)schedule(undefined,true);}
        readIdle();
      }
    };
    earlier.current=async(signal,retryCursor)=>{
      signal?.throwIfAborted();
      const availableCursor=baseline?.history?.nextCursor;
      if(!viewerAvailable()||!availableCursor||queuedHistory||disposed||paused||failedCursor===availableCursor&&retryCursor!==availableCursor)return false;
      const request=queuedHistory=new AbortController(),readSignal=AbortSignal.any([request.signal,AbortSignal.timeout(30_000),...(signal?[signal]:[])]);
      setHistoryLoading(true);setFollowing(false);
      let cursor:string|undefined,epoch=baseline?.epoch;
      try{
        await waitForRead.current(readSignal,false);readSignal.throwIfAborted();if(disposed||paused||!viewerAvailable())return false;
        cursor=baseline?.history?.nextCursor;
        if(!cursor||(retryCursor?retryCursor!==cursor||failedCursor!==cursor:failedCursor===cursor))return false;
        epoch=baseline?.epoch;
        historyController=request;
        const page=await api('/sessions/'+id+'/history?before='+encodeURIComponent(cursor),undefined,readSignal);
        if(disposed||paused||request.signal.aborted||signal?.aborted||historyController!==request||!baseline||baseline.epoch!==epoch)return false;
        readSignal.throwIfAborted();
        const next=prependHistory(baseline,page,cursor);if(next===baseline)return false;
        if(activeTurnConflict(next)==='unverified'){
          requestConflict(next);throw Object.assign(new Error('History conflicts with the current turn'),{i18n:msg('session.sync.conflict')});
        }
        if(activeTurnConflict(next)==='unfinished')requestConflict(next);
        if(scroll.current&&!follow.current)prepend.current=readingAnchor(scroll.current);
        accept(next);
        return true;
      }catch(e:any){
        const attempted=cursor??availableCursor;
        if(!disposed&&!paused&&!request.signal.aborted&&!signal?.aborted&&epoch===baseline?.epoch&&attempted===baseline?.history?.nextCursor){
          failedCursor=attempted;setHistoryError({cursor:attempted,error:readSignal.reason?.name==='TimeoutError'?msg('api.read.timeout'):e});
        }
        throw e;
      }
      finally{if(historyController===request)historyController=undefined;queuedHistory=undefined;if(!disposed)setHistoryLoading(false);readIdle();}
    };
    const checkStatus=async()=>{
      if(disposed||paused||!viewerAvailable()||startupStopped||inflight||statusController)return;
      if(!baseline?.syncCursor){void load();return;}
      const request=new AbortController();statusController=request;
      try{
        const status=await api('/sessions/'+id+'/status?epoch='+encodeURIComponent(baseline.epoch),undefined,AbortSignal.any([request.signal,AbortSignal.timeout(30_000)]),'passive');
        if(disposed||paused||request.signal.aborted||status.deferred)return;
        const versioned=typeof status.epoch==='string'&&Number.isSafeInteger(status.revision);
        const needsSnapshot=syncPending
          ?versioned&&(status.epoch!==conflictFloor?.epoch||status.revision>(conflictFloor?.revision??-1))
          :status.resync||versioned&&(status.epoch!==baseline?.epoch||status.revision!==baseline?.revision);
        if(needsSnapshot)schedule(undefined,true);
        else if(!repairPending&&!syncPending)setReadError('');
      }
      catch(e:any){if(!disposed&&!paused&&!request.signal.aborted)setReadError(e);}
      finally{if(statusController===request)statusController=undefined;}
    };
    refresh.current=(restartHistory=false)=>{paused=false;if(restartHistory)startupStopped=false;cancelOpenRetry();setChecking(true);if(!syncPending)setReadError('');void load(false,restartHistory,'foreground');};
    resume.current=()=>{paused=false;startupStopped=false;openFailures=0;cancelOpenRetry();void load(true,false,'foreground');};
    recheck.current=()=>{paused=false;if(!source&&!inflight)connect();void checkStatus();};
    pause.current=()=>{display.flush();paused=true;cancelOpenRetry();disconnect();controller?.abort();statusController?.abort();queuedHistory?.abort();if(timer)clearTimeout(timer);timer=undefined;};
    const suspend=()=>{display.suspend();cancelOpenRetry();disconnect();if(!openingWrite)controller?.abort();statusController?.abort();queuedHistory?.abort();if(timer){clearTimeout(timer);timer=undefined;if(!disposed&&!inflight)setChecking(false);}};
    const unwatch=observeViewer(initialEntry=>{
      display.flush();
      connect();
      if(paused||startupStopped)return;
      if(repairPending)setChecking(true);
      if(initialEntry||initialReadPending||openReadPending)void load(false,false,'foreground');
    },suspend);
    return()=>{disposed=true;mounted.current=false;display.discard();unwatch();controller?.abort();for(const finish of [...readWaiters])finish();};
  },[id,onChanged,api,url,proof,draftKey]);
  useLayoutEffect(()=>{
    const anchor=prepend.current,timeline=scroll.current;
    if(!anchor||!timeline)return;
    prepend.current=null;
    pageAnchor.current=anchor.item?.isConnected?anchor:null;
    setFollowing(false);
    restorePageAnchor(timeline,anchor);
  },[snapshot]);
  useEffect(()=>{
    const timeline=scroll.current,content=timeline?.firstElementChild;if(!timeline||!content)return;
    const observer=new ResizeObserver(()=>{
      if(!restored.current)return;
      const anchor=pageAnchor.current;
      // Older Markdown or images can grow after the page has been inserted.
      if(anchor?.item?.isConnected)restorePageAnchor(timeline,anchor);
      else if(anchor)clearPageAnchor();
      else if(follow.current)followContent(timeline);
      else if(pageTail.current)keepScrollableTop(timeline,timeline.scrollTop);
      setShowLatest(!follow.current&&awayFromLatest(timeline));
    });
    observer.observe(content);observer.observe(timeline);return()=>observer.disconnect();
  },[]);
  useEffect(()=>{
    if(!snapshot||!notification||notification.threadId!==id||notification.roundId||managed&&notification.requestId)return;
    if(!notification.turnId&&!notification.itemId&&!notification.requestId){onNotificationHandled(notification);return;}
    let handled=false,stop=()=>{};
    const unwatch=observeViewer(()=>{
    if(handled)return;
    let disposed=false,highlight:HTMLElement|undefined,timer:ReturnType<typeof setTimeout>|undefined;const controller=new AbortController();
    stop=()=>{disposed=true;controller.abort();clearTimeout(timer);highlight?.classList.remove('notification-target');notificationHold.current=false;};
    notificationHold.current=true;clearPageAnchor();setFollowing(false);setNotificationNotice(msg('session.notification.locating'));
    const resolve=():{turnId?:string;itemId?:string;requestId?:string;failed?:boolean}|null=>{
      const current=snapshotRef.current;if(!current)return null;
      if(notification.requestId&&current.pending?.some((p:Json)=>p.requestId===notification.requestId))return {requestId:notification.requestId};
      const turns=(current.thread?.turns??[]).filter((turn:Json)=>!notification.turnId||turn.id===notification.turnId);
      for(const turn of turns){
        if(notification.kind==='failed')return {turnId:turn.id,failed:true};
        if(notification.itemId){if(turn.items?.some((item:Json)=>item.id===notification.itemId))return {turnId:turn.id,itemId:notification.itemId};continue;}
        if(notification.requestId)continue;
        const messages=(turn.items??[]).filter((item:Json)=>item.type==='agentMessage'&&item.delivery!=='async');
        const item=messages.filter((item:Json)=>item.phase==='final_answer').at(-1)??messages.at(-1);
        return {turnId:turn.id,...(item?{itemId:item.id}:{})};
      }return null;
    };
    void (async()=>{
      try{
        const waitSignal=AbortSignal.any([controller.signal,AbortSignal.timeout(30_000)]);
        let position=resolve();for(let page=0;!position&&page<5&&!disposed;page++){await waitForRead.current(waitSignal);if(disposed)return;position=resolve();if(position)break;if(!await earlier.current(controller.signal))break;if(disposed)return;position=resolve();}
        if(disposed)return;if(!position){setNotificationNotice(msg('session.notification.notFound'));return;}
        setReveal({turnId:position.turnId,itemId:position.itemId,token:notification.token});
        for(let attempt=0;attempt<10&&!disposed;attempt++){
          await new Promise(resolve=>setTimeout(resolve,30));if(disposed)return;
          const timeline=scroll.current;if(!timeline)return;
          const attribute=position.requestId?'data-request-id':position.itemId?'data-item-id':'data-turn-id',value=position.requestId??position.itemId??position.turnId;
          const elements=[...timeline.querySelectorAll<HTMLElement>(position.failed?'.turn-outcome':'['+attribute+']')];
          const target=elements.find(el=>position.failed?el.id==='turn-outcome-'+value:el.getAttribute(attribute)===value);
          if(!target||!target.getClientRects().length)continue;
          clearPageAnchor(true);highlight=target;target.classList.add('notification-target');target.scrollIntoView({block:'center'});target.focus({preventScroll:true});layoutScroll.current=previousScroll.current=timeline.scrollTop;setFollowing(false);
          setNotificationNotice('');timer=setTimeout(()=>{target.classList.remove('notification-target');notificationHold.current=false;},3000);return;
        }
        if(!disposed)setNotificationNotice(msg('session.notification.notFound'));
      }catch(e:any){if(!disposed)setNotificationNotice(msg('session.notification.failed',e));}
      finally{if(!disposed){if(!timer)notificationHold.current=false;handled=true;onNotificationHandled(notification);}}
    })();
    },()=>stop());
    return unwatch;
  },[id,managed,notification,!!snapshot,onNotificationHandled]);
  const archived=snapshot?.archived===true;
  const turnReadOnly=archived||!!syncConflict;
  const currentNativeTarget=()=>nativeAdmission.current()&&sameCommandScope(snapshot,snapshotRef.current);
  const action=async(path:string,payload:Json)=>{if(!currentNativeTarget()||turnReadOnly||submitting.current||checking||opening||readError||(reading&&path!=='/abort'))return;if(path==='/abort'&&!harnessContext)markSessionWrite(id,proof);submitting.current=true;setBusy(true);setAborting(path==='/abort');setError('');if(path==='/release')pause.current();
    try{
      const submit=()=>api('/sessions/'+id+path,payload,AbortSignal.timeout(30_000));
      const result=await (path==='/release'||path==='/abort'||harnessContext&&path.startsWith('/requests/')?submit():writeSession(id,submit,proof,api));
      if(mounted.current){if(path==='/release'&&result.handoffReady){onReleased(result);return result;}recheck.current();}return result;
    }catch(e:any){if(mounted.current){setError(e);if(e.data?.code==='RUNTIME_ABORT_CONFLICT')refresh.current();else recheck.current();}}
    finally{submitting.current=false;if(mounted.current){setBusy(false);setAborting(false);}}};
  const phase=snapshot?.phase??'UNKNOWN',active=!!snapshot?.activeTurnId||['RUNNING','WAITING_APPROVAL','WAITING_INPUT'].includes(phase),canSteer=phase==='RUNNING'&&!!snapshot?.activeTurnId&&!snapshot?.pending?.length,canSend=!archived&&!syncConflict&&!checking&&!opening&&!openError&&!readError&&(!reading||canSteer)&&!uncertain&&!outgoing.some(m=>m.status==='sending')&&!snapshot?.release?.inProgress&&(['IDLE','RELEASED'].includes(phase)||canSteer),filesReady=attachments.every(a=>a.status==='ready');
  const canSendNative=canSend&&(canSteer||!nativeSelectionBlocked);
  const rounds=useConversationRounds({id:!harnessContext&&!subagent?proof:undefined,originalAgent:'codex',agents,draftKey,hasDraftText:draftKind==='ready',getDraftText:draftText.getText,attachments,managed,
    readOnly:turnReadOnly,blocked:busy||uncertain||outgoing.some(m=>['sending','unknown','accepted'].includes(m.status)),
    onAccepted:()=>{draftText.setText('');setAttachments(drafts.get(draftKey)?.attachments??[]);}});
  const roundNotification=notification&&(notification.roundId||notification.threadId!==id||managed&&notification.requestId)?notification:undefined;
  const roundNotificationNotice=useRoundNotification(roundNotification,scroll,async(target,signal)=>
    notificationRoundId((await rounds.readNotice(signal,target,turns=>!!notificationRoundId(turns,target)))?.turns,target),onNotificationHandled,()=>{
    if(panes.drawer)panes.toggle(panes.drawer);
    clearPageAnchor(true);setFollowing(false);
  });
  const unified=rounds.unified;
  const attachmentTypes=unified?rounds.attachmentTypes:undefined;
  const coordinated=rounds.coordinated;
  const refreshing=coordinated?rounds.refreshing||!!syncConflict&&reading:reading;
  const roundComposerStatus=rounds.readError?'':rounds.active?t(rounds.active.status==='unknown'?'agents.unknown':'session.composer.active')
    :panes.mobileInput?t('session.composer.mobileSend'):t('session.composer.sendShortcut',shortcutLabel);
  useEffect(()=>{if(coordinated)clearSessionWrite(id,proof);},[coordinated,id,proof]);
  const roundHistory=useConversationHistory(rounds,scroll,()=>{clearPageAnchor(true);setFollowing(false);});
  const turns:Json[]=snapshot?.thread?.turns??noTurns,latestTurn=turns.at(-1);
  const nativePending=coordinated?undefined:snapshot?.pending;
  const hasNativePending=!!nativePending?.length;
  const items=useMemo(()=>hasNativePending?turns.flatMap(turn=>turn.items??[]):[],[turns,hasNativePending]);
  const hasNativeHistory=useMemo(()=>turns.some(turn=>turn.items?.length||turn.error||['failed','interrupted'].includes(turn.status)),[turns]);
  const timelineTurns=rounds.timeline?.turns;
  const {roundTurns,originalRounds,nativeRoundSources,roundSources,roundActivity}=useMemo(()=>{
    const roundTurns:ConversationTurn[]=[],originalRounds:ConversationTurn[]=[];
    const nativeRoundSources=new Map<string,string>(),roundSources=new Map<string,ConversationTurn>();
    let roundActivity:ConversationTurn|undefined;
    for(const turn of timelineTurns??[]){
      roundSources.set(turn.id,turn);
      if(turn.agentId==='codex'&&turn.nativeSessionId===id&&turn.nativeTurnId)nativeRoundSources.set(turn.nativeTurnId,turn.id);
      if(turn.source!=='web'&&(!coordinated||turn.nativeSessionId===id))continue;
      roundTurns.push(turn);
      if(turn.source==='web')roundActivity=turn;
      if(turn.agentId==='codex'&&(!turn.nativeSessionId||turn.nativeSessionId===id))originalRounds.push(turn);
    }
    return {roundTurns,originalRounds,nativeRoundSources,roundSources,roundActivity};
  },[timelineTurns,coordinated,id]);
  const {standaloneTurns,roundMatches}=useMemo(()=>{
    const roundMatches=new Map<string,{native:Json;hasUserMessage:boolean}>();
    if(!originalRounds.length)return {standaloneTurns:turns,roundMatches};
    const turnIds=new Set(originalRounds.map(turn=>turn.nativeTurnId)),clientIds=new Set(originalRounds.map(turn=>turn.clientRequestId).filter(Boolean));
    const byTurnId=new Map<string,number>(),byClientId=new Map<string,number>(),standaloneTurns:Json[]=[];
    turns.forEach((turn,index)=>{
      let matched=turnIds.has(turn.id);
      if(matched&&!byTurnId.has(turn.id))byTurnId.set(turn.id,index);
      for(const item of turn.items??[]){
        if(!clientIds.has(item.clientId))continue;
        matched=true;
        if(!byClientId.has(item.clientId))byClientId.set(item.clientId,index);
      }
      if(!matched)standaloneTurns.push(turn);
    });
    for(const round of originalRounds){
      const nativeIndex=round.nativeTurnId===undefined?undefined:byTurnId.get(round.nativeTurnId);
      const receiptIndex=round.clientRequestId?byClientId.get(round.clientRequestId):undefined;
      // The same round can match a native ID and a submission receipt. Keep the earlier match.
      const index=Math.min(nativeIndex??Infinity,receiptIndex??Infinity);
      const native=turns[index];
      if(native)roundMatches.set(round.id,{native,hasUserMessage:native.items?.some((item:Json)=>item.type==='userMessage')??false});
    }
    return {standaloneTurns,roundMatches};
  },[turns,originalRounds]);
  const nativeEntries=useMemo(()=>mergeOutgoing(standaloneTurns,outgoing),[standaloneTurns,outgoing]);
  const roundOutcome=roundActivity?roundActivity.id+':'+roundActivity.status:'';
  // Keep the first painted frame at the bottom. The observer also covers later font, image and viewport resizes.
  useLayoutEffect(()=>{
    const timeline=scroll.current;
    if(!timeline||!snapshot)return;
    if(restored.current){
      if(follow.current)followContent(timeline);
      return;
    }
    const locating=!!(notification?.roundId||notification?.turnId||notification?.itemId||notification?.requestId);
    setFollowing(!locating&&follow.current);
    setTimelineTop(timeline,saved.current?.top??(locating?0:timeline.scrollHeight));
    restored.current=true;
  },[snapshot,outgoing,roundActivity,notification]);
  useEffect(()=>{if(roundOutcome){setGitTick(value=>value+1);void onChanged();}},[roundOutcome,onChanged]);
  const sendMessage=async()=>{
    if(unified){if(rounds.canSend){if(scroll.current)returnToLatest(scroll.current);rounds.send();}return;}
    const draft=draftText.getText();
    if(!currentNativeTarget()||submitting.current||!canSendNative||!filesReady||(!draft.trim()&&!attachments.length))return;
    const message:Outgoing={id:crypto.randomUUID(),text:draft,settings:{...settings},attachments:[...attachments],...(canSteer?{expectedTurnId:snapshot!.activeTurnId}:{}),status:'sending'};
    submitting.current=true;setBusy(true);setError('');intent.current=null;
    if(scroll.current)returnToLatest(scroll.current);
    updateOutgoing(messages=>appendOutgoing(messages,message,snapshot?.thread?.turns??[]),false);draftText.setText('');setAttachments([]);if(!canSteer)setSettings({});saveDraft('',canSteer?settings:{},[],false);
    try{
      await writeSession(id,()=>api('/sessions/'+id+'/messages',{text:message.text,clientRequestId:message.id,attachmentIds:message.attachments.map(a=>a.uploadId),...(message.expectedTurnId?{expectedTurnId:message.expectedTurnId}:message.settings)},AbortSignal.timeout(45_000)),proof,api);
      updateOutgoing(messages=>messages.map(m=>m.id===message.id?{...m,status:'accepted'}:m));
    }catch(e:any){updateOutgoing(messages=>messages.map(m=>m.id===message.id?{...m,status:submissionUnknown(e)?'unknown':'failed',error:e}:m));}
    finally{submitting.current=false;if(mounted.current){setBusy(false);if(message.attachments.length)refresh.current();else recheck.current();}}
  };
  const editOutgoing=(message:Outgoing)=>{
    if(draftText.getText()||attachments.length)return;
    const files=message.status==='unknown'?holdUnconfirmedAttachments(message.attachments):message.attachments;
    setCollapsed(false);draftText.setText(message.text);setSettings(message.settings);setAttachments(files);intent.current=null;
    updateOutgoing(messages=>messages.filter(m=>m.id!==message.id));saveDraft(message.text,message.settings,files,false);
  };
  const title=subagent?t('session.title.subagent'):snapshot?(snapshot.thread.name||snapshot.metadata?.web_title||snapshot.thread.preview||t('session.title.unnamed')):readError?t('session.title.unavailable'):t('session.title.loading');
  useEffect(()=>{
    document.title=String(title).replace(/\s+/g,' ').trim()+' - Codex Web';
    return()=>{document.title='Codex Web';};
  },[title]);
  const projectPath=snapshot?.thread?.cwd??'',group=snapshot?sessionGroups([{...snapshot.thread,metadata:snapshot.metadata}],projects,workRoot,desktopProjectlessRoot,catalog)[0]:undefined,projectName=snapshot?group?.key===''?t('session.noProject'):group?.name??t('session.project.unconfirmed'):t('session.project.loading');
  const memoryProject=snapshot&&rounds.timeline?.projectId?projects.find(project=>project.id===rounds.timeline!.projectId):undefined;
  const taskStatus=syncConflict?t('session.sync.pending'):snapshot?.historyPending&&!['EXTERNAL','UNKNOWN'].includes(phase)?t('session.status.startedSyncing'):phase==='RELEASED'&&snapshot?.release?.handoffReady!==true?t('session.status.releasing'):snapshot?.thread?.status?.type==='notLoaded'&&['IDLE','RELEASED'].includes(phase)?t('session.status.history'):(phases[phase]?t(phases[phase]):phase);
  const releaseError=!readError&&!checking&&!opening&&snapshot?.release?.requested&&!snapshot.release.handoffReady?snapshot.release.error??'':'';
  const ownershipNotice=snapshot&&phase==='UNKNOWN'&&!checking&&!opening&&!reading&&!readError&&!openError?t('session.status.ownership'):'';
  const status=syncConflict?t(reading||checking?'session.sync.checking':'session.sync.pending'):checking||opening?t('session.status.checking'):readError?t('session.status.syncFailed'):openError?t('session.phase.unknown'):taskStatus,statusDetail=`${connected?t('session.status.connected'):t('session.status.reconnecting')} · ${taskStatus}${reading?' · '+t('session.status.refreshing'):''}${busy?' · '+(aborting?t('session.status.aborting'):t('session.status.operating')):''}`;
  const emptyText=visibleReadError?t('session.empty.syncFailed'):openError?t('session.empty.openUnknown'):!snapshot?t('session.empty.loading'):opening||reading?t('session.empty.syncing'):!connected?t('session.empty.reconnecting'):phase==='WAITING_APPROVAL'?t('session.empty.approval'):phase==='WAITING_INPUT'?t('session.empty.input'):active?t('session.empty.active'):phase==='EXTERNAL'?t('session.empty.external'):phase==='UNKNOWN'?t('session.empty.unknown'):t('session.empty.none');
  const emptyLoading=!readError&&!openError&&(!snapshot||opening||reading||!connected||phase==='RUNNING');
  const notices=[uncertain?t('session.submit.unknown'):'',error,openError||(opening?t('session.ownership.checking'):phase==='EXTERNAL'?t('session.ownership.externalNotice'):ownershipNotice),visibleReadError,!connected&&!checking?t('session.connection.recovering'):'',releaseError,attachmentError,optionsError].filter(Boolean).map(value=>text(value));
  const resultTurn=latestTurn&&turnOutcome(latestTurn,locale,syncConflict?.turnId??snapshot?.activeTurnId)&&['failed','interrupted'].includes(latestTurn.status)&&phase==='IDLE'&&!active&&!snapshot?.release?.inProgress&&!(snapshot?.release?.requested&&!snapshot?.release?.handoffReady)&&!snapshot?.pending?.length&&!snapshot?.historyPending&&connected&&!checking&&!opening&&!reading&&!readError&&!openError&&!busy&&!uncertain&&!outgoing.some(message=>['sending','unknown','accepted'].includes(message.status))?latestTurn:undefined;
  const resultLabel=resultTurn?t(resultTurn.status==='failed'?'session.feedback.lastFailed':'session.feedback.lastStopped'):'';
  const activeRetry=snapshot&&phase==='RUNNING'&&snapshot?.retry?.turnId===snapshot?.activeTurnId&&turns.some(turn=>turn.id===snapshot.activeTurnId&&turn.status==='inProgress')?snapshot.retry:undefined;
  const attachmentStatus=[attachments.some(file=>file.status==='uploading')?t('session.attachment.uploading'):'',attachments.some(file=>file.status==='failed')?t('session.attachment.failed'):'',attachments.some(file=>file.status==='unconfirmed')?t('session.attachment.unconfirmed'):''].filter(Boolean).join(' · ');
  const stopButton=rounds.active&&rounds.active.status!=='unknown'?<button type="button" className="danger" disabled={turnReadOnly||rounds.busy||rounds.actionBlocked(rounds.active.id)} onClick={()=>void rounds.act('cancel',rounds.active!.id)}>{t('session.abort.label')}</button>:active&&!rounds.timeline?.managed?<button type="button" className="danger" disabled={busy||checking||opening||!!readError||!snapshot?.activeTurnId} onClick={()=>void action('/abort',{expectedTurnId:snapshot!.activeTurnId})}>{aborting?t('session.abort.pending'):t('session.abort.label')}</button>:null;
  const sendButton=<button className="primary" disabled={unified?!rounds.canSend:busy||!canSendNative||!filesReady||(draftKind!=='ready'&&!attachments.length)}>{(busy&&!aborting||rounds.busy)?t('session.submit.pending'):canSteer&&!unified?t('session.submit.steer'):t('session.submit.send')}</button>;
  const queueButton=rounds.queueTarget?<button type="button" disabled={!rounds.canQueue||!!attachments.length} onClick={()=>void rounds.queue()}>{t('session.composer.antigravityQueue')}</button>:null;
  const renderOutgoing=(message:Outgoing)=>{
    const pendingAttachment=message.status==='unknown'&&message.attachments.length>0;
    const status={sending:t('session.outgoing.sending'),accepted:t('session.outgoing.accepted'),failed:t('session.outgoing.failed'),
      unknown:t(pendingAttachment?'session.attachment.unconfirmedDelivery':'session.outgoing.unknown')}[message.status];
    return <div key={message.id} className="outgoing-message" data-client-id={message.id}>
      <Message threadId={id} item={{type:'userMessage',content:[{type:'text',text:message.text},...message.attachments.map(file=>({type:'text',text:'📎 '+file.name}))]}}/>
      <div className="outgoing-status small" role="status"><span title={pendingAttachment&&message.error?text(message.error):undefined}>{status}{message.error&&!pendingAttachment?t('session.outgoing.error',text(message.error)):''}</span>
        {needsHistoryCheck(message)
          ?<button type="button" onClick={()=>updateOutgoing(messages=>messages.map(m=>m.id===message.id?{...m,historyChecked:true}:m))}>{t('session.outgoing.checked')}</button>
          :message.status==='failed'||message.historyChecked?<button type="button" disabled={draftKind!=='empty'||!!attachments.length} title={draftKind!=='empty'||attachments.length?t('session.outgoing.draftFirst'):t('session.outgoing.restore')} onClick={()=>editOutgoing(message)}>{t('session.outgoing.edit')}</button>:null}
      </div>
    </div>;
  };
  const roundMutationsDisabled=turnReadOnly||busy||!rounds.timeline?.managed&&active;
  const outcomeActiveTurnId=syncConflict?.turnId??snapshot?.activeTurnId;
  const previews=snapshot?.attachmentPreviews;
  const renderNativeTurn=(turn:Json,sourceId=nativeRoundSources.get(turn.id),userText?:string)=><NativeRoundMessages key={turn.id} readOnly={turnReadOnly} turn={turn} sourceId={sourceId} userText={userText}
    activeTurnId={turn.id===outcomeActiveTurnId?outcomeActiveTurnId:undefined} latest={turn.id===latestTurn?.id}
    retry={activeRetry?.turnId===turn.id?activeRetry:undefined} threadId={id} attachments={previews?.length?previews:undefined}
    renderOutgoing={outgoing.length&&turn.items?.some((item:Json)=>item.type==='localSubmission')?renderOutgoing:undefined}
    onChanged={onChanged} projectRoot={filePanel?.path} onOpenFile={openDocument} phase={turn.id===snapshot?.activeTurnId?phase:undefined}
    revealItemId={reveal?.turnId===turn.id?reveal?.itemId:undefined} revealToken={reveal?.turnId===turn.id?reveal?.token:undefined}/>;
  const canDraftFromRound=!turnReadOnly&&!rounds.choice.intent;
  const gitConversation=target?.source==='native'&&target.sourceId===id?proof:undefined;
  const addGitDraft=gitConversation&&canDraftFromRound&&!uncertain&&!busy&&phase!=='EXTERNAL'?(value:string)=>{
    if(!mounted.current||submitting.current||snapshotRef.current?.archived||!currentNativeTarget())return;
    const next=suggestedDraft(draftText.getText(),value);
    if(next===null){setNotificationNotice(msg('rich.draftTooLong'));return;}
    draftText.setText(next);rounds.saveEditedText(next);saveDraft(next);
    setNotificationNotice(msg('rich.draftReady'));
    if(collapsed)setCollapsed(false);else input.current?.focus();
  }:undefined;
  const roundWorkspace=useMemo(()=>({id,root:filePanel?.path,open:openDocument,
    draft:canDraftFromRound?(text:string)=>window.dispatchEvent(new CustomEvent('rich-content-draft',{detail:{threadId:id,text}})):undefined,
  }),[id,filePanel?.path,openDocument,canDraftFromRound]);
  const answers=snapshot?.inputAnswers,canAnswer=canSend&&!busy,expectedTurnId=canSteer?snapshot.activeTurnId:undefined;
  const questionContext=useMemo(()=>({canSend:canAnswer,expectedTurnId,states:answers??{},onSent:()=>refresh.current(),
    threadId:id,projectRoot:filePanel?.path,onOpenFile:openDocument,
  }),[canAnswer,expectedTurnId,answers,id,filePanel?.path,openDocument]);
  const selectNativeOptions=(next:TurnSettings)=>{setSettings(next);saveDraft(undefined,next);};
  const nativeModel=snapshot?.model??snapshot?.thread?.model??null;
  const nativeOptions=(additional?:AdditionalModels)=><TurnOptions refreshKey={contextTick} value={settings} onChange={selectNativeOptions}
    additional={additional} onOpen={rounds.openSettings} onError={setOptionsError} projectId={snapshot?.project?.id}
    modelScope={JSON.stringify([id,snapshot?.project?.id,rounds.catalogScope])}
    onSelectionBlocked={setNativeSelectionBlocked}
    permissions={['RELEASED','EXTERNAL','UNKNOWN'].includes(phase)||snapshot?.thread?.status?.type==='notLoaded'?undefined:snapshot?.permissions}
    effectiveModel={nativeModel} effectiveEffort={snapshot?.reasoningEffort!==undefined?snapshot.reasoningEffort:snapshot?.thread?.reasoningEffort??null}
    disabled={busy} hidden={collapsed}/>;
  const usageTarget=roundUsageTarget(rounds,{agentId:'codex',label:'Codex',model:nativeModel??undefined},active,archived,settings.model);
  if(subagent)return <main className="settings"><PaneToolbar/><h1>{title}</h1><p>{t('session.subagent.help')}</p><a href="/">{t('session.home')}</a></main>;
  return <QuestionContext.Provider value={questionContext}><div className={`session-layout ${filePanel&&panes.rightVisible?'with-git':''}`}><div className="session-center"><span className="sr-only turn-announcement" role="status" aria-live="polite" aria-atomic="true"><span key={announcement.token}>{announcement.text}</span></span><PaneToolbar usage={<ConversationUsageButton target={usageTarget}/>}>
    <span className="session-project muted" title={[projectName,projectPath].filter(Boolean).join('\n')}>{t('session.project.label',projectName)}</span><h1 className="session-title" title={title}>{title}</h1>{snapshot?.titlePending?<span className="muted small" role="status">{t('session.title.naming')}</span>:null}
    <button type="button" ref={menuButton} className="session-actions-trigger" aria-label={t('session.actions.label')} aria-expanded={menuOpen} aria-controls={menuId} aria-haspopup="true" aria-busy={refreshing||busy} popoverTarget={menuId} onClick={event=>{
      const rect=event.currentTarget.getBoundingClientRect();
      menu.current?.style.setProperty('--session-actions-top',rect.bottom+4+'px');
      menu.current?.style.setProperty('--session-actions-right',window.innerWidth-rect.right+'px');
    }}>{refreshing?t('session.status.refreshing'):busy?aborting?t('session.actions.aborting'):t('session.status.operating'):t('session.actions.label')}<span aria-hidden="true"> ▾</span></button>
    <div id={menuId} ref={menu} popover="auto" className="session-actions-menu" onToggle={event=>setMenuOpen(event.newState==='open')}>
      <button type="button" autoFocus aria-label={t('session.actions.refresh')} aria-busy={refreshing} onClick={()=>{closeMenu();if(coordinated)rounds.refreshStatus();if(!coordinated||syncConflict)refresh.current(true);}}>{t('session.actions.refresh')}</button>
      <button type="button" disabled={turnReadOnly||coordinated||busy||checking||opening||reading||!snapshot} onClick={()=>{closeMenu();void action('/release',{});}}>{t('session.actions.release')}</button>
      {memoryProject?.id?<ProjectMemory key={memoryProject.id} project={{id:memoryProject.id,name:memoryProject.name}} timeline={rounds.timeline} loadSources={rounds.loadSources}
        nextTurn={rounds.canChooseProjectMemory?{selected:!!rounds.choice.projectMemory,
          available:rounds.projectMemoryAvailable&&!active&&!syncConflict&&!opening&&!openError&&!readError&&['IDLE','RELEASED'].includes(phase),
          attachments:!!attachments.length,toggle:enabled=>rounds.chooseProjectMemory(enabled,settings)}:undefined}
        nextProposal={rounds.canProposeProjectMemory||rounds.choice.proposeProjectMemory?{selected:!!rounds.choice.proposeProjectMemory,
          available:rounds.projectMemoryProposalAvailable&&!active&&!syncConflict&&!opening&&!openError&&!readError&&['IDLE','RELEASED'].includes(phase),
          attachments:!!attachments.length,toggle:enabled=>rounds.chooseProjectMemoryProposal(enabled,settings)}:undefined}
        beforeOpen={()=>{closeMenu();rounds.refresh();return menuButton.current;}}/>:null}
      <ConversationWorkspaceActions rounds={rounds} disabled={archived||roundMutationsDisabled}/>
    </div>
    {coordinated?<ConversationStatusHeader rounds={rounds} timeline={scroll} onLocate={()=>{clearPageAnchor(true);setFollowing(false);}}
      legacyTurnId={turn=>turn.nativeSessionId===id?turn.nativeTurnId:undefined}/>:
      resultTurn?<button type="button" className="connection session-outcome-link" aria-label={t('session.feedback.locate',resultLabel)} title={t('session.feedback.locate',resultLabel)} onClick={()=>{const target=document.getElementById('turn-outcome-'+resultTurn.id);if(!target)return;clearPageAnchor(true);setFollowing(false);target.scrollIntoView({block:'center'});target.focus({preventScroll:true});if(scroll.current)layoutScroll.current=previousScroll.current=scroll.current.scrollTop;saveDraft();}}><span className="session-outcome-full">{t('session.phase.idle')} · {resultLabel}</span><span className="session-outcome-short">{t(resultTurn.status==='failed'?'session.feedback.lastFailedShort':'session.feedback.lastStoppedShort')}</span></button>:<span role="status" className={`connection ${connected&&!readError?'online':''}`} title={statusDetail} aria-label={`${status} · ${statusDetail}`}>{status}</span>}
  </PaneToolbar><main className="session-main" inert={panes.mobile&&panes.drawer!==null}>
    {!hideWorkflow&&<HarnessSessionContext context={harnessContext}/>}
    <div className="timeline-viewport">
    <div className="timeline" ref={scroll} tabIndex={0} role="region" aria-label={t('session.history.timeline')}
      {...navigation}
      onScroll={event=>{
        const el=event.currentTarget,expected=layoutScroll.current,previous=previousScroll.current;
        layoutScroll.current=null;previousScroll.current=el.scrollTop;
        if(Math.abs(el.scrollTop-previous)>=1&&(expected===null||Math.abs(el.scrollTop-expected)>=1)){
          pageAnchor.current=null;
          const reachedTop=previous>1&&atHistoryTop(el)&&el.scrollHeight-el.clientHeight>1;
          const remaining=el.scrollHeight-el.scrollTop-el.clientHeight;
          const stayedAtBottom=follow.current&&remaining<=1;
          setFollowing(!notificationHold.current&&(stayedAtBottom||el.scrollTop>previous&&(pageTail.current?remaining<=1:remaining<120)));
          if(pageTail.current)keepScrollableTop(el,el.scrollTop);
          if(reachedTop)readAtTop(el);
        }
        setShowLatest(!follow.current&&awayFromLatest(el));
        saveReadingPosition();
      }}>
      <div className="timeline-content">
      {roundHistory.notice}
      {historyLoading?<div className="history-loading"><span role="status" className="muted small">{t('session.history.loading')}</span></div>:null}
      <p className="muted small session-directory">{t('session.project.assignment',projectName)}</p><p className="muted small session-directory">{t('session.project.cwd',projectPath)}</p>{(roundNotification?roundNotificationNotice:notificationNotice)?<p role="status" className="notice">{text(roundNotification?roundNotificationNotice:notificationNotice)}</p>:null}
      {snapshot?.history?.gap?<p role="status" className="notice">{t('session.history.gap')}</p>:null}
      {historyError&&historyError.cursor===snapshot?.history?.nextCursor?<div className="history-loader"><div role="alert" className="notice error">{text(historyError.error)}<button ref={historyRetry} type="button" aria-disabled={historyLoading} onClick={()=>void earlier.current(undefined,historyError.cursor).catch(()=>{})}>{t('session.history.more')}</button></div></div>:null}
      {snapshot?.historyPending&&visibleReadError?<button type="button" className="quiet" onClick={()=>refresh.current(true)}>{t('session.history.resync')}</button>:null}{snapshot?.warning?<div className="notice">{snapshot.warning}</div>:null}{snapshot?.error?<div role="alert" className="notice error" title={snapshot.error.message}>{modelOverloadNotice(snapshot.error,locale)??snapshot.error.message??JSON.stringify(snapshot.error)}</div>:null}
      <NativeRequirementContext.Provider value={{sources:roundSources,rounds,readOnly:turnReadOnly,disabled:roundMutationsDisabled}}>
        {!hasNativeHistory&&!outgoing.length&&!roundTurns.length?<div className="empty muted session-empty" role="status">{emptyLoading?<progress aria-hidden="true"/>:null}<p>{emptyText}</p>{visibleReadError||openError||(!opening&&phase==='UNKNOWN'&&!readError)?<button type="button" className="quiet" onClick={()=>refresh.current(true)}>{t('session.history.resync')}</button>:null}</div>:nativeEntries.map(entry=>entry.message?renderOutgoing(entry.message):renderNativeTurn(entry.turn))}
        {roundTurns.map(turn=>{
          const match=roundMatches.get(turn.id);
          return <ConversationRound sessionEvents={turn===roundTurns.at(-1)?rounds.timeline?.sessionEvents:undefined} key={turn.id} turn={turn} rounds={rounds} readOnly={turnReadOnly} actionsDisabled={roundMutationsDisabled} items={match?.native.items}
            workspace={roundWorkspace}>{match?.hasUserMessage?renderNativeTurn(match.native,turn.id,turn.text):undefined}</ConversationRound>;
        })}
      </NativeRequirementContext.Provider>
      {!roundTurns.length&&<AgentActivity events={rounds.timeline?.sessionEvents}/>}
      {nativePending?.map((pending:Json)=><div key={pending.requestId} data-request-id={pending.requestId} tabIndex={-1}><Pending pending={pending} items={items} busy={archived||busy||checking||opening||reading||!!readError} respond={async answer=>{await action('/requests/'+encodeURIComponent(pending.requestId)+'/respond',{answer});}}/></div>)}
      </div>
      <div className="timeline-page-space" ref={pageSpacer} aria-hidden="true"/>
    </div>
    {showLatest?<ReturnToLatest timeline={scroll} onReturn={el=>{returnToLatest(el);saveReadingPosition();}}/>:null}
    </div>
    {archived?<p className="notice" role="status">{t('session.archived')}</p>:<form className={'composer'+(collapsed?' is-collapsed':'')} onSubmit={e=>{e.preventDefault();void sendMessage();}}>
      {collapsed&&notices.length?<div className={'composer-notice notice'+(uncertain||error||visibleReadError||openError||attachmentError||optionsError||releaseError?' error':'')} role={releaseError||attachmentError?'alert':'status'}><span>{notices[0]}{notices.length>1?t('session.notices.more',notices.length-1):''}</span><button type="button" onClick={()=>setCollapsed(false)}>{t('session.details.show')}</button></div>:null}
      <div id={composerId} className="composer-notices" hidden={collapsed}>
      {error||visibleReadError?<div role="alert" className="notice error">{[error,visibleReadError].filter(Boolean).map(value=>text(value)).join('\n')}{visibleReadError&&!snapshot?.historyPending?<button type="button" onClick={()=>refresh.current(true)}>{t('session.history.resync')}</button>:null}</div>:null}
      {!connected&&!checking?<div role="status" className="notice">{t('session.connection.recovering')}</div>:null}
      {coordinated?null:openError?<div role="alert" className="notice error">{text(openError)}<button type="button" disabled={checking||opening||reading} onClick={()=>resume.current()}>{t('session.ownership.resume')}</button></div>:opening?<div role="status" className="notice">{t('session.ownership.checking')}</div>:phase==='EXTERNAL'?<div role="status" className="notice session-locked"><svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true"><rect x="3" y="7" width="10" height="7" rx="2"/><path d="M5 7V4a3 3 0 0 1 6 0v3"/></svg><span><strong>{t('session.ownership.external')}</strong><br/>{t('session.ownership.closeElsewhere')}</span><button type="button" disabled={checking||opening||reading} onClick={()=>resume.current()}>{t('session.ownership.resume')}</button></div>:ownershipNotice?<div className="notice" role="status">{ownershipNotice}<button type="button" disabled={checking||opening||reading} onClick={()=>resume.current()}>{t('session.ownership.resume')}</button></div>:null}
      {releaseError?<div role="alert" className="notice error">{releaseError}</div>:null}
      </div>
      <div className="composer-input-row">
      <Attachments items={attachments} attachmentTypes={attachmentTypes} canAdd={!unified||!!attachmentTypes} onChange={next=>{setAttachments(next);saveDraft(undefined,settings,next);}} onError={setAttachmentError} disabled={busy||rounds.busy||!!rounds.choice.intent} compact={collapsed}><button type="button" className="quiet composer-collapse" aria-label={t('session.composer.collapse')} title={t('session.composer.collapse')} aria-expanded={!collapsed} aria-controls={composerId+' '+composerId+'-options'} onClick={()=>setCollapsed(true)}><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></button></Attachments>
      <label className="sr-only" htmlFor="message">{t('session.composer.label')}</label><ComposerTextarea draft={draftText} data-attachment-composer ref={input} id="message" enterKeyHint={panes.mobileInput?'enter':'send'} placeholder={t('session.composer.placeholder')} maxLength={12000} rows={3} readOnly={!!rounds.choice.intent} onChange={e=>{draftText.setText(e.target.value);rounds.saveEditedText(e.target.value);}} onKeyDown={e=>{if(shouldSubmit(e.nativeEvent,{mobile:panes.mobileInput})){e.preventDefault();e.currentTarget.form?.requestSubmit();}}}/>
      {collapsed?<div className="composer-actions">{stopButton}{queueButton}{sendButton}<button ref={expandButton} type="button" className="quiet composer-expand" aria-label={t('session.composer.expand')} title={t('session.composer.expandHint')} aria-expanded={!collapsed} aria-controls={composerId+' '+composerId+'-options'} onClick={()=>setCollapsed(false)}><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="m6 15 6-6 6 6"/></svg></button></div>:null}
      </div>
      {unified?<ConversationRoundNotice rounds={rounds} attachments={unified&&!attachmentTypes&&!!attachments.length}/>:null}
      <div id={composerId+'-options'} hidden={collapsed}>
      {uncertain&&!outgoing.some(m=>m.status==='unknown')?<div className="notice">{t('session.submit.unknown')}<button type="button" onClick={()=>{setUncertain(false);saveDraft(undefined,settings,attachments,false);}}>{t('session.submit.checked')}</button></div>:null}
      <div className="composer-bottom workspace-composer-bottom">
      {rounds.timeline||unified?<ConversationRoundSettings rounds={rounds} fallback={nativeOptions}
        onLegacyChoice={(agent,choice)=>{if(agent==='codex')selectNativeOptions({...settings,...choice,effort:choice.effort||undefined});}}
        hidden={collapsed} disabled={busy||uncertain} reload={reloadAgents}/>:nativeOptions()}
      <div className="composer-actions">{!collapsed?<>{stopButton}{queueButton}{sendButton}</>:null}</div>
      <span className="composer-shortcut muted small">{unified?roundComposerStatus:openError?t('session.composer.unknown'):opening?t('session.composer.checking'):canSteer&&canSend?(panes.mobileInput?t('session.composer.mobileSteer'):t('session.composer.steerShortcut',shortcutLabel)):canSend?(panes.mobileInput?t('session.composer.mobileSend'):t('session.composer.sendShortcut',shortcutLabel)):active?t('session.composer.active'):t('session.composer.checking')}</span>
      </div>
      </div>
      {collapsed&&(attachmentStatus||snapshot?.pending?.length)?<div className="composer-compact"><span className="muted small" role="status">{attachmentStatus}</span>{snapshot?.pending?.length?<button type="button" className="quiet" onClick={()=>{const timeline=scroll.current,card=timeline?.querySelector<HTMLElement>('.approval');if(card)clearPageAnchor(true);card?.scrollIntoView({block:'nearest'});card?.querySelector<HTMLElement>('button,input,select')?.focus({preventScroll:true});if(timeline)layoutScroll.current=previousScroll.current=timeline.scrollTop;}}>{t('session.approval.show')}</button>:null}</div>:null}
    </form>}
  </main></div>{filePanel?<><PaneSeparator side="right"/><GitPanel key={filePanel.id+':'+(snapshot?.project?.id??'')+':'+cwdKey(filePanel.path)} id={id} projectId={filePanel.id} workspaceId={archived?undefined:snapshot?.project?.id} projectRoot={filePanel.path} filesOnly={!snapshot?.project} tick={gitTick} visible={panes.rightVisible} openFile={openFile}
    webConversation={gitConversation} archived={archived} model={rounds.agentId==='codex'?rounds.model.model??settings.model??nativeModel??undefined:null} onAddToChat={addGitDraft}/></>:null}</div></QuestionContext.Provider>;
}
