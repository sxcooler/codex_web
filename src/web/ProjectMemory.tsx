import {useCallback,useEffect,useId,useRef,useState} from 'react';
import {createPortal} from 'react-dom';
import {projectMemoryTextLimit,type ConversationTimeline,type ProjectMemoryCommand,type ProjectMemoryEntry,type ProjectMemorySelection} from '../harness.ts';
import {api,authenticationVersion} from './api.ts';
import {harnessApi} from './harnessProject.tsx';
import {useLocale} from './i18n/LocaleProvider.tsx';
import {formatDateTime} from './i18n/format.ts';
import {msg,type UiText} from './i18n/text.ts';
import {submissionUnknown} from './submission.ts';
import {useConversationSources,type ConversationRounds} from './useConversationRounds.ts';
import './ProjectMemory.css';

const encoder=new TextEncoder();
const exceedsLimit=(text:string)=>encoder.encode(text).byteLength>projectMemoryTextLimit;
const timeout=()=>AbortSignal.timeout(15_000);
type SendMemory=(command:ProjectMemoryCommand,onReceipt?:()=>void)=>Promise<void>;
type NextMemoryTurn={selected:boolean;available:boolean;attachments?:boolean;toggle:(enabled:boolean)=>void};

export function ProjectMemory({project,timeline,loadSources,beforeOpen,nextTurn,nextProposal}:{
  project:{id:string;name:string};timeline?:ConversationTimeline;beforeOpen?:()=>HTMLElement|null;
  loadSources?:ConversationRounds['loadSources'];
  nextTurn?:NextMemoryTurn;
  nextProposal?:NextMemoryTurn;
}){
  const {t,text}=useLocale(),id=useId();
  const dialog=useRef<HTMLDialogElement>(null),returnFocus=useRef<HTMLElement|null>(null),feedback=useRef<HTMLParagraphElement>(null);
  const read=useRef<AbortController|null>(null),locked=useRef(false);
  const [opened,setOpened]=useState(false),[entries,setEntries]=useState<ProjectMemoryEntry[]>();
  const [loadError,setLoadError]=useState<UiText>(''),[writeError,setWriteError]=useState<UiText>('');
  const [saved,setSaved]=useState(0),[saving,setSaving]=useState(false);
  const [pending,setPending]=useState<{command:ProjectMemoryCommand;onReceipt?:()=>void}>();
  const path=harnessApi(project.id)+'/memory';
  const refresh=useCallback(async()=>{
    read.current?.abort();
    const controller=new AbortController();read.current=controller;
    setLoadError('');
    try{
      const snapshot=await api(path,undefined,AbortSignal.any([controller.signal,timeout()]));
      if(!Array.isArray(snapshot.entries))throw msg('memory.invalidResponse');
      if(!controller.signal.aborted)setEntries(snapshot.entries);
    }catch(error){if(!controller.signal.aborted)setLoadError(error as UiText);}
  },[path]);

  useEffect(()=>{
    if(opened)void refresh();
    return()=>read.current?.abort();
  },[opened,refresh]);
  useEffect(()=>{if(saved&&dialog.current?.open)feedback.current?.focus();},[saved]);

  const send:SendMemory=async(command,onReceipt)=>{
    if(locked.current)return;
    locked.current=true;setSaving(true);setWriteError('');setSaved(0);
    const auth=authenticationVersion();
    try{
      const {entry}:{entry:ProjectMemoryEntry}=await api(path+'/commands',command,timeout());
      if(auth!==authenticationVersion()||!dialog.current)return;
      if(typeof entry?.id!=='string'||!Number.isSafeInteger(entry.version))throw msg('memory.invalidResponse');
      setEntries(previous=>{
        if(!previous||previous.some(item=>item.id===entry.id&&item.version>entry.version))return previous;
        return [entry,...previous.filter(item=>item.id!==entry.id)];
      });
      setPending(undefined);
      setSaved(value=>value+1);
      onReceipt?.();
      if(dialog.current.open)void refresh();
    }catch(error){
      if(auth!==authenticationVersion()||!dialog.current)return;
      const problem=error as Error & {status?:number};
      if(submissionUnknown(problem)){
        setPending({command,onReceipt});setWriteError(msg('memory.unknown'));
      }else{
        setPending(undefined);
        const status=problem.status;
        setWriteError(status===409?msg(command.type==='propose'?'memory.sourceChanged':'memory.conflict'):
          status===404?msg('memory.unavailable'):status===422?msg('memory.rejected'):problem);
        if(command.type!=='propose'&&(status===409||status===404))await refresh();
      }
    }finally{locked.current=false;setSaving(false);}
  };

  const disabled=saving||!!pending;
  return <>
    <button type="button" className="quiet project-memory-trigger" aria-haspopup="dialog" onClick={event=>{
      returnFocus.current=beforeOpen?.()??event.currentTarget;
      dialog.current?.showModal();setOpened(true);
    }}>{t('memory.title')}</button>
    {createPortal(<dialog ref={dialog} className="project-memory" aria-labelledby={id} aria-describedby={id+'-scope'}
      onClose={()=>{setOpened(false);returnFocus.current?.focus({preventScroll:true});}}>
      <header className="project-memory-heading">
        <div><h2 id={id}>{t('memory.title')}</h2><p className="muted small">{t('memory.project',project.name)}</p></div>
        <button type="button" autoFocus onClick={()=>dialog.current?.close()}>{t('common.close')}</button>
      </header>
      <div className="project-memory-content">
        <p id={id+'-scope'}>{t('memory.scope')}</p>
        {nextTurn&&(nextTurn.selected||entries?.some(entry=>entry.status==='active'))?<div className="project-memory-next-turn">
          <p id={id+'-next'} className="muted small">{t(nextTurn.attachments?'memory.nextTurnAttachments':
            !nextTurn.available&&!nextTurn.selected?'memory.nextTurnUnavailable':'memory.nextTurnHelp')}</p>
          <button type="button" aria-describedby={id+'-next'} disabled={!nextTurn.selected&&(!nextTurn.available||nextTurn.attachments)}
            onClick={()=>nextTurn.toggle(!nextTurn.selected)}>{t(nextTurn.selected?'memory.turnOffNext':'memory.useNext')}</button>
        </div>:null}
        {nextProposal?<div className="project-memory-next-turn">
          <p id={id+'-proposal'} className="muted small">{t(nextProposal.attachments?'memory.proposalAttachments':
            !nextProposal.available&&!nextProposal.selected?'memory.proposalUnavailable':'memory.proposalHelp')}</p>
          <button type="button" aria-describedby={id+'-proposal'} disabled={!nextProposal.selected&&(!nextProposal.available||nextProposal.attachments)}
            onClick={()=>nextProposal.toggle(!nextProposal.selected)}>{t(nextProposal.selected?'memory.cancelProposalRequest':'memory.requestProposal')}</button>
        </div>:null}
        {timeline?.projectId===project.id&&loadSources?<ProjectMemoryProposal timeline={timeline} loadSources={loadSources} visible={opened} disabled={disabled} send={send}/>:null}
        {saving?<p role="status" className="muted small">{t('memory.saving')}</p>:null}
        {saved?<p role="status" ref={feedback} tabIndex={-1}>{t('memory.saved')}</p>:null}
        {writeError?<div className="notice error" role="alert">{text(writeError)}
          {pending?<button type="button" disabled={saving} onClick={()=>void send(pending.command,pending.onReceipt)}>{t('memory.retryCommand')}</button>:null}</div>:null}
        {loadError?<div className="notice error" role="alert">{text(loadError)}
          <button type="button" disabled={saving} onClick={()=>void refresh()}>{t('common.retry')}</button></div>:null}
        {entries?.length?<ul className="project-memory-entries">{entries.map(entry=><ProjectMemoryItem key={entry.id} entry={entry} projectId={project.id} path={path} disabled={disabled} send={send}/>)}</ul>:
          entries?<p className="muted small">{t('memory.empty')}</p>:!loadError?<p className="muted small" role="status">{t('common.loading')}</p>:null}
      </div>
    </dialog>,document.body)}
  </>;
}

const roleLabel={user:'memory.user',assistant:'memory.assistant'} as const;
const sourcePreview=(text:string)=>text.length>72?text.slice(0,72).trimEnd()+'…':text;
function ProjectMemoryProposal({timeline,loadSources,visible,disabled,send}:{timeline:ConversationTimeline;loadSources:ConversationRounds['loadSources'];visible:boolean;disabled:boolean;send:SendMemory}){
  const {t,text}=useLocale(),id=useId();
  const [open,setOpen]=useState(false),[selected,setSelected]=useState(''),[quote,setQuote]=useState('');
  const [hashing,setHashing]=useState(false);
  const needsSources=!!timeline.window?.nextCursor;
  const history=useConversationSources(visible&&open&&needsSources,loadSources,timeline.version);
  const verified=needsSources?history.value:timeline;
  const sources=open&&verified?verified.turns.flatMap((turn,index)=>{
    if(turn.deliveryState!=='received')return [];
    return (['user','assistant'] as const).flatMap(role=>{
      if(role==='assistant'&&turn.status!=='completed')return [];
      const text=role==='user'?turn.text:turn.reply;
      return text.trim()?[{key:JSON.stringify([turn.id,role]),turnId:turn.id,role,text,index:index+1}]:[];
    });
  }):[];
  const source=sources.find(item=>item.key===selected);
  const tooLong=exceedsLimit(quote),notExcerpt=!!source&&!!quote.trim()&&!source.text.includes(quote);
  const ready=!!source&&!!quote.trim()&&!tooLong&&!notExcerpt;
  async function propose(){
    if(!source||!ready||hashing)return;
    setHashing(true);
    try{
      const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',encoder.encode(quote))),byte=>byte.toString(16).padStart(2,'0')).join('');
      const selection:ProjectMemorySelection={conversationId:timeline.conversationId,turnId:source.turnId,role:source.role,quote,digest};
      await send({type:'propose',commandId:crypto.randomUUID(),expectedVersion:0,source:selection},()=>{
        setQuote('');setSelected('');setOpen(false);
      });
    }finally{setHashing(false);}
  }
  return <details open={open} onToggle={event=>setOpen(event.currentTarget.open)} className="project-memory-proposal">
    <summary>{t('memory.new')}</summary>
    {history.error?<p role="alert" className="notice error">{text(history.error)} <button type="button" onClick={history.retry}>{t('common.retry')}</button></p>:
      !verified?<p role="status" className="muted small">{t('round.loadingSources')}</p>:sources.length?<form onSubmit={event=>{event.preventDefault();void propose();}}>
      <div><label htmlFor={id+'-source'}>{t('memory.source')}</label><select id={id+'-source'} value={selected} disabled={disabled||hashing} onChange={event=>{
        const next=sources.find(item=>item.key===event.target.value);
        setSelected(next?.key??'');setQuote(next&&!exceedsLimit(next.text)?next.text:'');
      }}>
        <option value="">{t('memory.choose')}</option>
        {sources.map(item=><option key={item.key} value={item.key}>{t('memory.turn',item.index,t(roleLabel[item.role]))} · {sourcePreview(item.text)}</option>)}
      </select></div>
      {source?<><div><label htmlFor={id+'-original'}>{t('memory.original')}</label><textarea id={id+'-original'} rows={3} readOnly value={source.text}/></div>
        <div><label htmlFor={id+'-excerpt'}>{t('memory.excerpt')}</label><textarea id={id+'-excerpt'} rows={3} aria-describedby={id} value={quote} readOnly={disabled||hashing} onChange={event=>setQuote(event.target.value)}/></div>
        <p id={id} className="muted small">{t(tooLong?'memory.tooLong':notExcerpt?'memory.invalidExcerpt':'memory.excerptHint')}</p>
        <div className="project-memory-actions"><button type="submit" className="primary" disabled={disabled||hashing||!ready}>{t('memory.propose')}</button></div>
      </>:null}
    </form>:<p className="muted small">{t('memory.noSource')}</p>}
  </details>;
}

function ProjectMemoryItem({entry,projectId,path,disabled,send}:{entry:ProjectMemoryEntry;projectId:string;path:string;disabled:boolean;send:SendMemory}){
  const {t,text}=useLocale();
  const replacementId=useId();
  const [replacement,setReplacement]=useState<string>(),[historyOpen,setHistoryOpen]=useState(false),[history,setHistory]=useState<ProjectMemoryEntry[]>();
  const [error,setError]=useState<UiText>(''),[retry,setRetry]=useState(0);
  const editButton=useRef<HTMLButtonElement>(null),field=useRef<HTMLTextAreaElement>(null);
  const {id,version,status}=entry;
  useEffect(()=>{
    if(!historyOpen)return;
    const controller=new AbortController();
    void api(path+'/'+encodeURIComponent(id),undefined,AbortSignal.any([controller.signal,timeout()]))
      .then(result=>{
        if(!Array.isArray(result.entries))throw msg('memory.invalidResponse');
        if(!controller.signal.aborted){setHistory(result.entries);setError('');}
      })
      .catch(error=>{if(!controller.signal.aborted)setError(error as UiText);});
    return()=>controller.abort();
  },[id,path,version,historyOpen,retry]);
  const writing=replacement!==undefined&&status==='active';
  useEffect(()=>{if(writing)field.current?.focus();},[writing]);
  const tooLong=replacement!==undefined&&exceedsLimit(replacement);
  return <li className="project-memory-entry">
    <ProjectMemoryRevision entry={entry} projectId={projectId}/>
    {status!=='revoked'?<div className="project-memory-actions">
      {status==='proposed'?<button type="button" className="primary" disabled={disabled} onClick={()=>void send({type:'confirm',id,expectedVersion:version,commandId:crypto.randomUUID()})}>{t('memory.confirm')}</button>:
        <button ref={editButton} type="button" aria-expanded={writing} disabled={disabled} onClick={()=>setReplacement(writing?undefined:entry.text)}>{t('memory.correct')}</button>}
      <button type="button" className="danger" disabled={disabled} onClick={()=>void send({type:'revoke',id,expectedVersion:version,commandId:crypto.randomUUID()})}>{t('memory.revoke')}</button>
    </div>:null}
    {writing?<form onSubmit={event=>{event.preventDefault();if(!disabled&&!tooLong&&replacement.trim()&&replacement!==entry.text)
      void send({type:'correct',id,expectedVersion:version,commandId:crypto.randomUUID(),text:replacement},()=>setReplacement(undefined));}}>
      <div><label htmlFor={replacementId}>{t('memory.replacement')}</label><textarea id={replacementId} rows={3} ref={field} value={replacement} readOnly={disabled} onChange={event=>setReplacement(event.target.value)}/></div>
      {tooLong?<p className="muted small" role="status">{t('memory.tooLong')}</p>:null}
      <div className="project-memory-actions">
        <button type="submit" className="primary" disabled={disabled||tooLong||!replacement.trim()||replacement===entry.text}>{t('memory.replace')}</button>
        <button type="button" disabled={disabled} onClick={()=>{setReplacement(undefined);editButton.current?.focus();}}>{t('common.cancel')}</button>
      </div>
    </form>:null}
    <details className="project-memory-history" onToggle={event=>setHistoryOpen(event.currentTarget.open)}>
      <summary>{t('memory.history')}</summary>
      {error?<div className="notice error" role="alert">{text(error)} <button type="button" onClick={()=>setRetry(value=>value+1)}>{t('common.retry')}</button></div>:null}
      {history?<ol>{history.map(revision=><li key={revision.version}><ProjectMemoryRevision entry={revision} projectId={projectId} historical={revision.version!==version} provenance/></li>)}</ol>:
        !error?<p className="muted small" role="status">{t('common.loading')}</p>:null}
    </details>
  </li>;
}

function ProjectMemoryRevision({entry,projectId,historical=false,provenance=false}:{entry:ProjectMemoryEntry;projectId:string;historical?:boolean;provenance?:boolean}){
  const {locale,t}=useLocale(),{source}=entry;
  return <>
    <p className="project-memory-meta small"><strong>{t(historical?'memory.superseded':`memory.${entry.status}`)}</strong> · {t('memory.version',entry.version)}
      {provenance?<> · <time dateTime={entry.recordedAt}>{formatDateTime(entry.recordedAt,locale)}</time></>:null}</p>
    <p className="project-memory-text">{entry.text}</p>
    {provenance||entry.status==='proposed'&&(source.kind==='harness'||source.kind==='conversation'&&source.proposedBy)?<p className="muted small">{source.kind==='conversation'?<>
      {t(source.proposedBy?'memory.agentConversation':roleLabel[source.role])} · <a href={'/conversations/'+encodeURIComponent(source.conversationId)}>{t('memory.openSource')}</a>
    </>:source.kind==='harness'?<>
      {t(source.artifact?'memory.agentArtifact':'memory.agentRequest')} · <a download
        href={'/api'+harnessApi(projectId)+'/memory/'+encodeURIComponent(entry.id)+'/'+entry.version+'/evidence'}>{t(source.artifact?'memory.openArtifact':'memory.openHandoff')}</a>
    </>:t('memory.correction')}</p>:null}
  </>;
}
