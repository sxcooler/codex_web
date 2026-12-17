import {createContext,memo,useContext,useId,useLayoutEffect,useMemo,useRef,useState,type ComponentProps,type ReactNode,type RefObject} from 'react';
import {conversationRequirementLimit,conversationTopicTitleLimit,type ConversationActionStatus,type ConversationTurn,type ConversationWriteCeiling,
  type EditorSessionEvent,type EditorToolStep} from '../harness.ts';
import type {AgentDescriptor,ConversationActionReceipt} from '../harness.ts';
import {AgentTurnPicker,editorPickerPermission,legacyAcp,useAdditionalModelCatalogs} from './AgentOptions.tsx';
import {SentAttachments} from './Attachments.tsx';
import {ConversationTextMessage,Pending,TurnMessages} from './Conversation.tsx';
import {MarkdownView} from './MarkdownView.tsx';
import {WorkspaceReply,type ReplyWorkspace} from './RichMessage.tsx';
import {approvalLabel,permissionModeLabel,permissionSummary,settingSummary,writeScopeLabel} from './RoundSettings.tsx';
import type {AdditionalModels,PickerPermission} from './NextTurnPicker.tsx';
import type {ConversationUsageTarget} from './ConversationUsage.tsx';
import {useLocale} from './i18n/LocaleProvider.tsx';
import type {MessageKey} from './i18n/messages.ts';
import {useConversationRounds,type ConversationRounds} from './useConversationRounds.ts';
import {executionLabel,executionState} from './conversationStatus.ts';
import type {RestrictedConversation} from './conversationIdentity.ts';
import {usePanes} from './PaneLayout.tsx';
import type {Json} from './api.ts';

const statusLabels:Record<ConversationTurn['status'],MessageKey>={preparing:'round.preparing',dispatching:'round.dispatching',running:'agents.running',completed:'round.completed',failed:'agents.failed',cancelled:'agents.cancelled',unknown:'agents.unknown'};
const deliveryLabels:Record<ConversationTurn['deliveryState'],MessageKey>={reserved:'round.reserved','not-sent':'round.notSent','possibly-sent':'round.possiblySent',received:'round.received'};
const actionStatus:Record<ConversationActionStatus,MessageKey>={reserved:'round.actionPending',dispatching:'round.actionPending',
  'not-sent':'round.actionNotSent',written:'round.actionWritten',accepted:'round.actionAccepted',rejected:'round.actionRejected',unknown:'round.actionUnknown'};
const roles={user:'round.userMaterial',assistant:'round.replyMaterial',status:'round.statusMaterial',attachment:'round.attachmentMaterial',turn:'round.wholeTurn',
  requirement:'round.requirementMaterial','superseded-original':'round.requirementOriginal'} as const;
const omitted={'already-delivered':'round.alreadyDelivered',budget:'round.budget',restricted:'round.restricted','source-only':'round.sourceOnly','outside-selection':'round.outsideSelection',
  superseded:'round.requirementSuperseded','history-incomplete':'round.historyIncomplete'} as const;
const label=(rounds:ConversationRounds,id:string)=>rounds.agents?.find(agent=>agent.id===id)?.label??id;
const ceilingLabels={inherit:'round.ceilingInherit','read-only':'round.ceilingReadOnly',workspace:'round.ceilingWorkspace'} as const;

function ReplayCoverage({gaps,rounds}:{gaps:NonNullable<NonNullable<ConversationTurn['handoff']>['acpReplayGaps']>;rounds:ConversationRounds}){
  const {t}=useLocale();
  return <ul className="round-handoff-materials">
    {gaps.map(gap=><li key={gap.bindingId}>
      <details>
        <summary>{label(rounds,gap.agentId)} · {t('round.acpReplayFragments',gap.fragments.length)}
          {gap.limited?' · '+t('round.acpReplayLimited'):''}</summary>
        <ul className="round-handoff-materials">{gap.fragments.map(fragment=>
          <li key={fragment.role+fragment.digest}>{t(roles[fragment.role])} · {t('round.materialBytes',fragment.bytes)}{' '}
            <span className="path">{fragment.digest}</span></li>)}</ul>
      </details>
    </li>)}
  </ul>;
}

function HandoffMaterials({value,rounds,open}:{value:NonNullable<ConversationTurn['handoff']>;rounds:ConversationRounds;open?:boolean}){
  const {t}=useLocale();
  return <details className="tool small" open={open}>
    <summary>{t('round.previewTotals',value.bytes,value.included.length,value.omitted.length)}</summary>
    <p className="path">{value.digest}</p>
    {value.selectionDigest?<p className="path">{t('round.selectionReceipt',value.selectionDigest)}</p>:null}
    {value.memoryRevision!==undefined?<p>{t('round.memoryRevision',value.memoryRevision)}</p>:null}
    {value.handoffSelection?.selectedOnly?<p>{t('round.selectedOnly')}</p>:null}
    {value.acpReplayGaps?.length?<ReplayCoverage gaps={value.acpReplayGaps} rounds={rounds}/>:null}
    <ul className="round-handoff-materials">{[...value.included,...value.omitted].map(item=><li key={item.turnId+':'+item.role}>
      {label(rounds,item.agentId)} · {t(roles[item.role])} · {t(statusLabels[item.status])}{'reason' in item?' · '+t(omitted[item.reason as keyof typeof omitted]):''}
      {value.selectionDigest&&!('reason' in item)?' · '+t('round.includedMaterial'):''}
      {' '}<span className="path">{item.turnId}</span>
      {item.changeId?<> · <span className="path">{item.changeId}</span></>:null}
    </li>)}</ul>
  </details>;
}


export function useConversationHistory(rounds:Pick<ConversationRounds,'hasEarlier'|'historyBusy'|'historyError'|'loadEarlier'>&{timeline?:unknown},
  scroll:RefObject<HTMLDivElement|null>,onRead:()=>void){
  const {t,text}=useLocale();
  const anchor=useRef<{element?:HTMLElement;offset:number;top:number;height:number}|undefined>(undefined);
  useLayoutEffect(()=>{
    const saved=anchor.current,container=scroll.current;anchor.current=undefined;
    if(!saved||!container)return;
    if(saved.element?.isConnected){
      const offset=saved.element.getBoundingClientRect().top-container.getBoundingClientRect().top;
      container.scrollTop+=offset-saved.offset;
    }else container.scrollTop=saved.top+container.scrollHeight-saved.height;
  },[rounds.timeline,scroll]);
  const load=(retry=false)=>{
    if(!rounds.hasEarlier||rounds.historyBusy||rounds.historyError&&!retry)return;
    onRead();
    void rounds.loadEarlier(()=>{
      const container=scroll.current;if(!container)return;
      const bounds=container.getBoundingClientRect();
      const rows=[...container.querySelectorAll<HTMLElement>('[data-item-id],[data-turn-id]')];
      const element=rows.find(item=>{
        const rect=item.getBoundingClientRect();return rect.bottom>bounds.top&&rect.top<bounds.bottom&&rect.height>0;
      })??rows[0];
      anchor.current={element,offset:element?element.getBoundingClientRect().top-bounds.top:0,top:container.scrollTop,height:container.scrollHeight};
    });
  };
  const notice=rounds.historyBusy?<div className="history-loading"><span role="status" className="muted small">{t('session.history.loading')}</span></div>:
    rounds.hasEarlier&&rounds.historyError?<div className="history-loader"><div role="alert" className="notice error">{text(rounds.historyError)}
      <button type="button" onClick={()=>{scroll.current?.focus({preventScroll:true});load(true);}}>{t('session.history.more')}</button></div></div>:null;
  return {load,notice};
}

function WriteCeiling({rounds,disabled}:{rounds:ConversationRounds;disabled:boolean}){
  const {t}=useLocale(),hint=useId(),field=useRef<HTMLSelectElement>(null);
  const choice=rounds.ceilingDraft;
  const actual=rounds.writeCeiling;
  const version=rounds.timeline?.version;
  if(version===undefined)return null;
  const stale=!!choice&&choice.version!==version;
  const apply=async()=>{
    if(!choice)return;
    if(stale){rounds.selectWriteCeiling(choice.mode);field.current?.focus({preventScroll:true});return;}
    if(await rounds.changeWriteCeiling(choice.mode,choice.version))field.current?.focus({preventScroll:true});
  };
  return <details className="round-write-ceiling">
    <summary>{t('round.ceilingLabel')} · {t(ceilingLabels[actual])}</summary>
    <p id={hint} className="muted small">{t('round.ceilingHelp')}</p>
    <div className="round-ceiling-controls">
      <select ref={field} aria-label={t('round.ceilingLabel')} aria-describedby={hint} disabled={disabled}
        value={choice?.mode??actual} onChange={event=>rounds.selectWriteCeiling(event.target.value as ConversationWriteCeiling)}>
        {(['inherit','read-only','workspace'] as const).map(mode=><option key={mode} value={mode}>{t(ceilingLabels[mode])}</option>)}
      </select>
      {choice?<button type="button" disabled={disabled} onClick={()=>void apply()}>{t(stale?'round.recheckCeiling':'round.applyCeiling')}</button>:null}
    </div>
  </details>;
}

function TopicControls({rounds,disabled}:{rounds:ConversationRounds;disabled:boolean}){
  const {t}=useLocale(),summary=useRef<HTMLElement>(null);
  const [title,setTitle]=useState('');
  const topic=rounds.topic;
  const canChange=rounds.canChangeTopic&&!disabled;
  const apply=async(change:{kind:'start';title:string}|{kind:'end'})=>{
    if(await rounds.changeTopic(change)){
      if(change.kind==='start')setTitle('');
      summary.current?.focus();
    }
  };
  return <details className="round-topic">
    <summary ref={summary}>{t('round.topicLabel')} · {topic?.closed?t('round.topicEnded'):topic?.title??t('round.topicContinuing')}</summary>
    <p className="muted small">{t('round.topicHelp')}</p>
    <div className="round-topic-fields">
      <label>{t('round.topicName')}<input type="text" maxLength={conversationTopicTitleLimit} value={title}
        onChange={event=>setTitle(event.target.value)} onKeyDown={event=>{
          if(event.key!=='Enter'||event.nativeEvent.isComposing)return;
          event.preventDefault();
          if(canChange&&title.trim())void apply({kind:'start',title});
        }} disabled={!canChange}/></label>
      <div className="round-ceiling-controls">
        <button type="button" disabled={!canChange||!title.trim()} onClick={()=>void apply({kind:'start',title})}>{t('round.topicStart')}</button>
        {topic?.closed?null:<button type="button" disabled={!canChange} onClick={()=>void apply({kind:'end'})}>{t('round.topicEnd')}</button>}
      </div>
    </div>
  </details>;
}

export function ConversationWorkspaceActions({rounds,disabled=false}:{rounds:ConversationRounds;disabled?:boolean}){
  const {text}=useLocale();
  if(!rounds.timeline)return null;
  const busy=disabled||rounds.busy||!!rounds.choice.intent||!!rounds.active;
  return <div className="conversation-workspace-actions">
    <TopicControls rounds={rounds} disabled={busy}/>
    <WriteCeiling rounds={rounds} disabled={busy||!!rounds.readError}/>
    {!rounds.unified&&rounds.actionError?<p className="notice error" role="alert">{text(rounds.actionError)}</p>:null}
  </div>;
}

export function RequirementActions({turn,rounds,readOnly=false,disabled=false}:{turn:ConversationTurn;rounds:ConversationRounds;readOnly?:boolean;disabled?:boolean}){
  const {t,text,locale}=useLocale(),id=useId(),panel=useRef<HTMLDivElement>(null);
  const [open,setOpen]=useState(false),[replacement,setReplacement]=useState('');
  const changes=turn.requirementChanges;
  const lastChange=changes?.at(-1);
  const canEdit=!readOnly&&!rounds.topic?.closed&&turn.topicId===rounds.topic?.id&&turn.deliveryState==='received'&&!turn.recovery&&!!turn.text.trim();
  if(!canEdit&&!lastChange)return null;
  const canChange=rounds.canChangeTopic&&!disabled;
  const apply=async(kind:'replace'|'withdraw')=>{
    const ok=await rounds.changeTopic(kind==='replace'?{kind,turnId:turn.id,text:replacement}:{kind,turnId:turn.id});
    if(ok){setReplacement('');if(panel.current?.matches(':popover-open'))panel.current.focus({preventScroll:true});}
  };
  return <div className="requirement-actions">
    {lastChange?<span className="muted small">{t(lastChange.kind==='replace'?'round.requirementReplaced':'round.requirementWithdrawn')}</span>:null}
    <button type="button" className="quiet requirement-actions-trigger" aria-label={t('round.requirementActions')} aria-expanded={open} aria-controls={id} aria-haspopup="dialog"
      popoverTarget={id} onClick={event=>{
        const popover=panel.current;if(!popover)return;
        const rect=event.currentTarget.getBoundingClientRect(),width=Math.min(360,window.innerWidth-16);
        const below=window.innerHeight-rect.bottom-12,above=rect.top-12;
        popover.style.left=Math.max(8,Math.min(rect.right-width,window.innerWidth-width-8))+'px';
        popover.style.top=below>=above?rect.bottom+4+'px':'auto';
        popover.style.bottom=below<above?window.innerHeight-rect.top+4+'px':'auto';
        popover.style.maxHeight=Math.max(below,above)+'px';
      }}>⋯</button>
    <div ref={panel} id={id} popover="auto" role="dialog" aria-label={t('round.requirementEdit')} tabIndex={-1}
      onToggle={event=>{const opened=event.newState==='open';setOpen(opened);if(opened)event.currentTarget.focus({preventScroll:true});}} className="requirement-actions-menu">
      <strong>{t('round.requirementEdit')}</strong>
      {lastChange?<div className="round-topic-audit">
        {changes?.map(change=><div key={change.id}>
          <strong>{t(change.kind==='replace'?'round.requirementReplaced':'round.requirementWithdrawn')}</strong>
          <span className="muted small"> · <time dateTime={change.recordedAt}>{new Date(change.recordedAt).toLocaleString(locale)}</time></span>
          {change.text?<p>{change.text}</p>:null}
        </div>)}
      </div>:null}
      {canEdit?<div className="round-topic-fields">
        <label>{t('round.requirementReplacement')}<textarea rows={2} maxLength={conversationRequirementLimit}
          value={replacement} disabled={!canChange} onChange={event=>setReplacement(event.target.value)}/></label>
        <div className="round-ceiling-controls">
          <button type="button" disabled={!canChange||!replacement.trim()}
            onClick={()=>void apply('replace')}>{t('round.requirementReplace')}</button>
          <button type="button" disabled={!canChange||lastChange?.kind==='withdraw'}
            onClick={()=>void apply('withdraw')}>{t('round.requirementWithdraw')}</button>
        </div>
        {rounds.actionError?<p className="notice error">{text(rounds.actionError)}</p>:null}
      </div>:null}
    </div>
  </div>;
}

export const NativeRequirementContext=createContext<{
  sources:ReadonlyMap<string,ConversationTurn>;rounds:ConversationRounds;readOnly:boolean;disabled:boolean;
}|null>(null);

function NativeRequirementActions({sourceId}:{sourceId:string}){
  const context=useContext(NativeRequirementContext),source=context?.sources.get(sourceId);
  return context&&source?<RequirementActions turn={source} rounds={context.rounds} readOnly={context.readOnly} disabled={context.disabled}/>:null;
}

export const NativeRoundMessages=memo(function NativeRoundMessages({sourceId,userText,turn,...props}:
  Omit<ComponentProps<typeof TurnMessages>,'userActions'>&{sourceId?:string;userText?:string}){
  const displayTurn=useMemo(()=>{
    if(userText===undefined)return turn;
    const original=turn.items?.find((item:Json)=>item.type==='userMessage');
    if(!original)return turn;
    const content=[{type:'text',text:userText},...(original.content??[]).filter((part:Json)=>part.type!=='text')];
    return {...turn,items:turn.items.map((item:Json)=>item===original?{...item,content}:item)};
  },[turn,userText]);
  // The controls consume current permissions and handlers without invalidating historical messages.
  const userActions=useMemo(()=>sourceId?<NativeRequirementActions key={sourceId} sourceId={sourceId}/>:undefined,[sourceId]);
  return <TurnMessages {...props} turn={displayTurn} userActions={userActions}/>;
});

export function ConversationRoundSettings({rounds,fallback,hidden,disabled=false,reload,onLegacyChoice}:{
  rounds:ConversationRounds;fallback:(models:AdditionalModels)=>ReactNode;hidden?:boolean;disabled?:boolean;reload:()=>void;
  onLegacyChoice?:(agentId:string,choice:{model?:string;effort?:string})=>void;
}){
  const {t}=useLocale();
  const controls=rounds.controls;
  const busy=disabled||rounds.busy||!!rounds.choice.intent;
  const additional=useAdditionalModelCatalogs({agents:rounds.switchAgents,agentId:rounds.agentId,
    catalogs:rounds.agentCatalogs,catalogPath:rounds.agentCapabilityPath,reload,
    choose:(item,effort)=>{
      const choice={model:item.id,effort};
      if(!rounds.coordinated)onLegacyChoice?.(item.agentId,choice);
      rounds.selectAgent(item.agentId,choice);
    }});
  const inherited=rounds.agent?.view==='standard'&&controls?.defaultPermissionMode==='auto'
    ?editorPickerPermission(t,controls,rounds.agentId,rounds.mode,permissionMode=>rounds.selectSettings({...rounds.choice.settings,permissionMode}))
    :rounds.mode==='native'||!controls&&legacyAcp(rounds.agentId)?editorPickerPermission(t,controls??rounds.models.catalog,rounds.agentId):undefined;
  const permission:PickerPermission=inherited&&rounds.writeCeiling==='inherit'?inherited:{
    label:permissionModeLabel(t,rounds.mode),selected:rounds.mode,
    options:controls?controls.permissions.map(mode=>({id:mode.id,label:permissionModeLabel(t,mode.id),
      available:mode.available&&rounds.writeCeiling==='inherit',description:mode.reason??permissionSummary(t,mode)})):
      rounds.agent?.view==='standard'?editorPickerPermission(t).options:[],
    note:rounds.writeCeiling!=='inherit'?t('round.ceilingSummary',t(ceilingLabels[rounds.writeCeiling]))+' · '+t('round.ceilingHelp'):
      !controls?t('session.permission.unverifiedHint'):undefined,
    select:permissionMode=>rounds.selectSettings({...rounds.choice.settings,permissionMode}),
  };
  return <div className="round-compact-options" hidden={hidden}>
    {rounds.unified?<>
      <AgentTurnPicker agentId={rounds.agentId} agentLabel={label(rounds,rounds.agentId)} state={rounds.models}
        current={rounds.current} value={rounds.choice.settings} onChange={choice=>rounds.selectSettings({...rounds.choice.settings,...choice})}
        permission={permission} additional={additional} onOpen={rounds.openSettings} disabled={busy} hidden={hidden} controls={controls}/>
      {rounds.writeCeiling!=='inherit'?<span className="muted small">{t('round.ceilingSummary',t(ceilingLabels[rounds.writeCeiling]))}</span>:null}
      {rounds.agent?.configured&&(controls??rounds.models.catalog)?.sessionCapabilities?.close===false?<p className="muted small">{t('agents.foreground.closeUnavailable')}</p>:null}
      {controls&&rounds.writeCeiling==='inherit'&&!rounds.policy?.available?<p className="agent-option-notice small" role="status">{rounds.policy?.reason??t('round.permissionUnavailable')}</p>:null}
    </>:fallback(additional)}
  </div>;
}

export function roundUsageTarget(
  rounds:ConversationRounds,original:Omit<ConversationUsageTarget,'phase'>,active:boolean,readOnly:boolean,draftModel?:string,
):ConversationUsageTarget{
  const quota=(agentId:string,usage?:ConversationUsageTarget['usage'])=>{
    const agent=rounds.agents?.find(item=>item.id===agentId);
    return {available:agent?.available??false,usage:usage??agent?.operations?.usage};
  };
  const activeRound=rounds.active;
  if(activeRound)return {
    agentId:activeRound.agentId,label:label(rounds,activeRound.agentId),phase:'active',...quota(activeRound.agentId),
    model:activeRound.routedModel??activeRound.actual?.model??activeRound.configured?.model??activeRound.requested.model,
  };
  const originalTarget={...original,...quota(original.agentId,original.usage)};
  if(active)return {...originalTarget,phase:'active'};
  if(readOnly){
    const recent=rounds.timeline?.turns.filter(turn=>turn.deliveryState==='received').at(-1);
    return recent?{agentId:recent.agentId,label:label(rounds,recent.agentId),phase:'recent',...quota(recent.agentId),
      model:recent.routedModel??recent.actual?.model??recent.configured?.model}:{...originalTarget,phase:'recent'};
  }
  if(rounds.unified&&rounds.agentId)return {agentId:rounds.agentId,label:label(rounds,rounds.agentId),phase:'next',model:rounds.model.model,...quota(rounds.agentId,rounds.operations?.usage)};
  return {...originalTarget,phase:'next',model:draftModel??original.model};
}

export function ActiveDraftNotice({agentLabel}:{agentLabel:string}){
  const {t}=useLocale();
  return <p className="muted small round-composer-notice" role="status">{t('agents.liveDraft',agentLabel)}</p>;
}

export function RestrictedTranscript({identity,agents,onRetry}:{identity:RestrictedConversation;agents:AgentDescriptor[]|null;onRetry:()=>void}){
  const {t,text}=useLocale(),panes=usePanes();
  const rounds=useConversationRounds({id:identity.conversationId,agents,draftKey:'restricted:'+identity.conversationId,hasDraftText:false,getDraftText:()=>'',readOnly:true,blocked:true,managed:true,onAccepted:()=>{}});
  const names=(rounds.timeline?.restrictedSources??identity.restrictedSources).map(id=>label(rounds,id));
  return <main className="home restricted-transcript" inert={panes.mobile&&panes.drawer!==null}>
    <h1>{t('app.restrictedConversation')}</h1>
    <p role="status" className="notice">{t('app.restrictedSources',names.join(' · '))}</p>
    <div className="actions"><button type="button" className="quiet" onClick={onRetry}>{t('common.refresh')}</button>
      {rounds.hasEarlier?<button type="button" disabled={rounds.historyBusy} onClick={()=>void rounds.loadEarlier(()=>{})}>{t('app.loadMore')}</button>:null}</div>
    {rounds.readError||rounds.historyError?<p role="alert" className="notice error">{text(rounds.readError||rounds.historyError)}</p>:
      !rounds.timeline?<p role="status" className="muted">{t('app.reading')}</p>:null}
    {rounds.timeline?.turns.map(turn=><ConversationRound key={turn.id} turn={turn} rounds={rounds} readOnly/>)}
  </main>;
}

export function QueuedConversationTurn({rounds}:{rounds:ConversationRounds}){
  const {t}=useLocale();
  const queued=rounds.queuedTurn;
  if(!queued)return null;
  return <div className="notice small round-composer-notice round-receipt">
    <p role="status">{t(queued.state==='queued'?'session.composer.antigravityQueued':'session.composer.antigravityQueueHeld')}</p>
    <p className="round-queued-text">{queued.text}</p>
    <button type="button" disabled={rounds.busy} onClick={rounds.withdrawQueuedTurn}>{t('session.composer.antigravityWithdraw')}</button>
  </div>;
}

export function ConversationRoundNotice({rounds,attachments}:{rounds:ConversationRounds;attachments?:boolean}){
  const {t,text}=useLocale();
  const problem=rounds.actionError||rounds.readError;
  const waiting=rounds.choice.intent?t(rounds.busy||rounds.active&&rounds.active.status!=='unknown'?'round.waitingReceipt':'round.unknownReceipt'):undefined;
  return <>
    <QueuedConversationTurn rounds={rounds}/>
    {rounds.ceilingDraft?<p className="muted small round-composer-notice" role="status">{t('round.ceilingPending')}</p>:null}
    {rounds.writeCeiling!=='inherit'&&rounds.controls&&!rounds.ceilingAllowed?<p className="notice small round-composer-notice" role="status">{t('round.ceilingUnsupported')}</p>:null}
    {rounds.needsAgentOptions?<p className="muted small round-composer-notice">{t('agents.foreground.openOptions')}</p>:null}
    {problem?<p className="notice error round-composer-notice" role="alert">{text(problem)} <button type="button" className="quiet" onClick={rounds.refresh}>{t('round.refresh')}</button>
      {rounds.actionError&&rounds.choice.handoffSelection&&!rounds.choice.intent?<button type="button" className="quiet" onClick={rounds.startAutomaticDraft}>{t('round.startAutomaticDraft')}</button>:null}
    </p>:null}
    {rounds.choice.action?<div className="notice small round-composer-notice round-receipt">
      <p role="status">{t('round.actionPending')}</p>
      <button type="button" disabled={rounds.busy} onClick={()=>void rounds.checkAction()}>{t('round.checkAction')}</button>
    </div>:null}
    {waiting?<div className="notice small round-composer-notice round-receipt">
      <p role="status">{waiting}</p>
      <button type="button" onClick={rounds.refresh}>{t('round.refresh')}</button>
      {!rounds.busy&&(!rounds.active||rounds.active.status==='unknown')?<button type="button" onClick={rounds.retry}>{t('round.retrySame')}</button>:null}
    </div>:null}
    {!waiting&&rounds.draftOnly&&rounds.active?<ActiveDraftNotice agentLabel={label(rounds,rounds.active.agentId)}/>:!waiting&&rounds.timeline?.blockReason?<p className="muted small round-composer-notice" role="status">{rounds.active?.recovery?t('round.waitingRelease'):rounds.active?t('round.blocked'):
      rounds.topic?.closed?t('round.topicClosed'):rounds.timeline.blockReason}</p>:null}
    {rounds.choice.proposeProjectMemory?<p className="notice small round-composer-notice" role="status">{t(attachments?'memory.proposalAttachments':'memory.proposalSelected')}</p>:null}
    {rounds.choice.projectMemory&&!rounds.coordinated?<p className="notice small round-composer-notice" role="status">{t(attachments?'memory.nextTurnAttachments':'memory.nextTurnSelected')}</p>:
      attachments?<p className="notice small round-composer-notice" role="status">{t('round.attachment')}</p>:null}
  </>;
}

type ActivityProps={
  steps?:EditorToolStep[]; tools?:string[]; events?:EditorSessionEvent[];
  history?:ConversationTurn['permissionHistory']; receipts?:ConversationActionReceipt[]; running?:boolean;
};

// Keep session-wide notices separate from per-tool evidence. Only native call IDs
// can identify a matching approval, since titles may repeat within a single turn.
export const AgentActivity=memo(function AgentActivity({steps=[],tools=[],events=[],history=[],receipts=[],running}:ActivityProps){
  const {t,locale}=useLocale();
  const groups=new Map<string,ConversationActionReceipt[]>();
  const records=new Map(history.map(item=>[item.request.id,item]));
  for(const item of history)if(item.response)groups.set(item.request.id,[]);
  for(const receipt of receipts){
    const id=receipt.requestId??receipt.clientRequestId,group=groups.get(id);
    if(group)group.push(receipt);else groups.set(id,[receipt]);
  }
  const count=steps.length+tools.length;
  if(!count&&!groups.size&&!events.length)return null;
  const stepIds=new Set(steps.map(step=>step.id));
  const approvals=new Map<string|undefined,ReactNode[]>();
  for(const [id,actions] of groups){
    const activity=records.get(id),state=activity?.toolState,toolId=activity?.request.native?.toolCallId;
    const match=toolId&&stepIds.has(toolId)?toolId:undefined;
    const decision=activity?.automatic?t('agents.permissions.automatic'):
      activity?.decision&&activity.request.options.find(option=>option.kind===activity.decision)?.label;
    const list=approvals.get(match)??[];
    list.push(<li key={id}>{match?t('round.approval'):activity?.request.title??t('round.approval')}{decision&&<> · {decision}</>}
      {actions.map(action=><span key={action.clientRequestId} data-action-receipt={action.clientRequestId} tabIndex={-1}> · {t(state&&action.status==='written'?'round.actionLocal':actionStatus[action.status])}</span>)}
      {!actions.length&&activity?.response&&<> · {t(activity.response==='cancelled'?'agents.cancelled':state?'round.actionLocal':'round.actionWritten')}</>}
      {!match&&state&&<> · {t(state==='completed'?'agents.toolCompleted':state==='failed'?'agents.failed':'agents.running')}</>}
    </li>);
    approvals.set(match,list);
  }
  const labels={pending:'agents.toolPending',in_progress:'agents.running',completed:'agents.toolCompleted',failed:'agents.failed'} as const;
  const eventLabels={tool:'agents.tools',plan:'agents.eventPlan',reply:'agents.eventReply',request:'agents.closedRequest',context:'agents.eventContext',title:'agents.eventTitle'} as const;
  const summary=[count&&t('agents.tools')+' ·\u00a0'+count,groups.size&&t('round.approvalCount',groups.size),
    events.length&&t('agents.sessionEvents')+' ·\u00a0'+events.length].filter(Boolean).join('  /  ');
  return <details key={running?'live':'settled'} className={'tool agent-activity'+(groups.size?' round-approval-history':'')}>
    <summary>{summary}</summary>
    {count>0&&<ol>{steps.map(step=><li key={step.id}>
      <strong>{step.title}</strong>{step.status&&<span> · {t(labels[step.status])}</span>}
      {approvals.has(step.id)&&<ul className="round-action-receipts small">{approvals.get(step.id)}</ul>}
      {step.detail&&<pre>{step.detail}</pre>}
    </li>)}{tools.map((tool,index)=><li key={'summary-'+index}>{tool}</li>)}</ol>}
    {approvals.has(undefined)&&<ul className="round-action-receipts small">{approvals.get(undefined)}</ul>}
    {events.length>0&&<ol aria-label={t('agents.sessionEvents')}>{events.map((event,index)=><li key={index}>
      <strong>{t(eventLabels[event.kind])}</strong> <time className="muted small">{new Date(event.time).toLocaleTimeString(locale)}</time>
      <pre>{event.text}</pre></li>)}</ol>}
  </details>;
});

export function ConversationRound({turn,rounds,readOnly,children,items=[],actionsDisabled,workspace,sessionEvents}:{sessionEvents?:EditorSessionEvent[];turn:ConversationTurn;rounds:ConversationRounds;readOnly:boolean;children?:ReactNode;items?:Json[];actionsDisabled?:boolean;workspace?:ReplyWorkspace}){
  const {t}=useLocale();
  const name=label(rounds,turn.agentId);
  const permissions=turn.actual??turn.configured;
  const canStartAfterTurn=rounds.timeline?.canSend&&rounds.timeline.turns.at(-1)?.id===turn.id;
  const receipts=rounds.actions.filter(receipt=>receipt.turnId===turn.id);
  const approvals=receipts.filter(receipt=>receipt.kind==='approval');
  const otherReceipts=receipts.filter(receipt=>receipt.kind!=='approval');
  const activity=<AgentActivity steps={turn.toolSteps} history={turn.permissionHistory} receipts={approvals} events={sessionEvents} running={turn.status==='running'}/>;
  return <section className="round-turn" data-round-agent={turn.agentId} data-turn-id={turn.id} tabIndex={-1}>
    <details className="round-turn-meta muted small" open={turn.status==='unknown'?true:undefined}>
      <summary>{name} · {t(turn.agentId==='antigravity'?executionLabel(executionState(turn,turn.agentId),turn.agentId):statusLabels[turn.status])} · {t(deliveryLabels[turn.deliveryState])}</summary>
      <dl><dt>{t('round.requested')}</dt><dd>{settingSummary(t,turn.requested)}</dd>
        {turn.configured?<><dt>{t('round.configured')}</dt><dd>{settingSummary(t,turn.configured)}</dd></>:null}
        <dt>{t('round.actual')}</dt><dd>{settingSummary(t,turn.actual)}</dd>
        {turn.routedModel?<><dt>{t('round.routedModel')}</dt><dd>{turn.routedModel}</dd></>:null}
        <dt>{t('round.approval')}</dt><dd>{approvalLabel(t,permissions?.approval)}</dd>
        <dt>{t('round.scope')}</dt><dd>{writeScopeLabel(t,permissions?.writeScope)}</dd>
        {turn.nativeSessionId||turn.nativeTurnId?<><dt>{t('round.nativeReference')}</dt><dd className="path">{[turn.nativeSessionId,turn.nativeTurnId].filter(Boolean).join(' · ')}</dd></>:null}
      </dl>
      {turn.handoff?<HandoffMaterials value={turn.handoff} rounds={rounds}/>:null}
    </details>
    {children??<>
      <ConversationTextMessage user name={t('agents.you')} actions={<RequirementActions key={turn.id} turn={turn} rounds={rounds} readOnly={readOnly} disabled={actionsDisabled}/>}>
        <div className="prose">{turn.text}</div>
        <SentAttachments files={turn.attachments}/>
      </ConversationTextMessage>
      {turn.reply||turn.toolSteps?.length||turn.permissionHistory?.some(entry=>entry.response)||approvals.length||sessionEvents?.length?
        <ConversationTextMessage name={name} agentId={turn.agentId}>
          {activity}
          {turn.reply&&(workspace?<WorkspaceReply workspace={workspace} itemId={turn.id} text={turn.reply} streaming={turn.status==='running'}/>:
            <MarkdownView text={turn.reply} streaming={turn.status==='running'}/>)}
        </ConversationTextMessage>:null}
    </>}
    {children!=null&&activity}
    {turn.error?<p className="notice error" role="alert">{turn.handoffBudget?t('round.budgetTotals',turn.handoffBudget.requiredBytes,turn.handoffBudget.limitBytes):turn.error}</p>:null}
    {turn.source==='web'&&turn.status==='unknown'?<div className="round-recovery">
      {turn.recovery?<div role="status">
        <p>{t(turn.recovery.lateEvidence?'round.stoppedBeforeResult':'round.trackingStopped')}</p>
        {turn.recovery.release?<p>{t(turn.recovery.release.status!=='verified'?'round.writerUnverified':canStartAfterTurn?'round.writerReleased':'round.releaseRecorded')}</p>:null}
      </div>:!readOnly?<p>{t('round.stopEffect')}</p>:null}
      {turn.recovery?.lateEvidence?<details className="tool small"><summary>{t('round.lateResult')} · {t(statusLabels[turn.recovery.lateEvidence.status])}</summary>
        <p className="path">{turn.recovery.lateEvidence.nativeTurnId}</p>
        {turn.recovery.lateEvidence.reply?<MarkdownView text={turn.recovery.lateEvidence.reply}/>:null}
      </details>:null}
      {!readOnly&&turn.recovery?.release?.status!=='verified'?<button type="button" disabled={rounds.busy}
        onClick={()=>void rounds.act(turn.recovery?'recovery/verify-release':'recovery/stop',turn.id)}>
        {t(turn.recovery?'round.checkRelease':'round.stopTracking')}</button>:null}
    </div>:null}
    {otherReceipts.length?<ul className="round-action-receipts small" aria-label={t('round.actionReceipts')}>{otherReceipts.map(receipt=><li key={receipt.clientRequestId} tabIndex={-1} data-action-receipt={receipt.clientRequestId}>
      {t(receipt.kind==='cancel'?'round.actionCancel':receipt.kind==='input'?'round.actionInput':'round.approval')} · {t(actionStatus[receipt.status])}
    </li>)}</ul>:null}
    {!readOnly&&turn.permission?<section className="approval" data-request-id={turn.permission.id} tabIndex={-1}><h3>{turn.permission.title}</h3><div className="actions">{turn.permission.options.map(option=><button key={option.id} type="button" disabled={rounds.busy||rounds.actionBlocked(turn.id,turn.permission?.id)} onClick={()=>void rounds.act('permissions',turn.id,{requestId:turn.permission!.id,optionId:option.id})}>{option.label}</button>)}</div></section>:null}
    {!readOnly?turn.pending?.map(request=><div key={request.id} data-request-id={request.id} tabIndex={-1}><Pending pending={{method:request.method,params:request.data}} items={items} busy={rounds.busy||rounds.actionBlocked(turn.id,request.id)} respond={answer=>rounds.act('permissions',turn.id,{requestId:request.id,answer})}/></div>):null}
  </section>;
}
