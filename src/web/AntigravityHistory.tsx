import {useEffect,useId,useRef,useState} from 'react';
import {api,authenticationVersion} from './api.ts';
import {useLocale} from './i18n/LocaleProvider.tsx';
import type {UiText} from './i18n/text.ts';
import {navigate,requestLeave} from './navigation.ts';
import type {AgentDescriptor} from '../harness.ts';

type Entry={sessionId:string;title?:string;updatedAt?:string;conversationUrl?:string;cursor?:string};
const reviewUrl=(value:unknown):value is string=>typeof value==='string'&&
  /^\/(?:conversations|agent-conversations)\/[a-f\d-]{36}$/i.test(value);

export function AgentHistory({agent,projectId,disabled=false}:{agent:AgentDescriptor;projectId?:string;disabled?:boolean}){
  const {t,text,locale}=useLocale(),heading=useId();
  const screenPath='/agents/'+encodeURIComponent(agent.id)+'/history';
  const dialog=useRef<HTMLDialogElement>(null),trigger=useRef<HTMLButtonElement>(null);
  const request=useRef<AbortController>(undefined),receipts=useRef(new Map<string,string>());
  const [entries,setEntries]=useState<Entry[]>([]),[cursor,setCursor]=useState<string>();
  const [canFork,setCanFork]=useState(false),[loading,setLoading]=useState(false),[pending,setPending]=useState<string>();
  const [error,setError]=useState<UiText>(''),[failedPage,setFailedPage]=useState<{cursor?:string}>();
  useEffect(()=>()=>request.current?.abort(),[]);

  const go=(path:string)=>requestLeave(()=>navigate(path));
  const load=async(from?:string)=>{
    request.current?.abort();
    const operation=new AbortController(),login=authenticationVersion();
    request.current=operation;
    setLoading(true);setError('');setFailedPage(undefined);
    const query=new URLSearchParams();
    if(projectId)query.set('projectId',projectId);
    if(from)query.set('cursor',from);
    const current=()=>!operation.signal.aborted&&login===authenticationVersion();
    try{
      const result=await api(screenPath+(query.size?'?'+query:''),undefined,
        AbortSignal.any([operation.signal,AbortSignal.timeout(30_000)]));
      if(!current())return;
      if(!Array.isArray(result.sessions))throw new Error(t('agents.cliHistoryFailed'));
      const page:Entry[]=result.sessions.flatMap((row:Entry)=>row&&typeof row.sessionId==='string'&&row.sessionId?
        [{sessionId:row.sessionId,title:typeof row.title==='string'?row.title:undefined,updatedAt:typeof row.updatedAt==='string'?row.updatedAt:undefined,
          conversationUrl:reviewUrl(row.conversationUrl)?row.conversationUrl:undefined,cursor:from}]:[]);
      setEntries(previous=>[...new Map([...(from?previous:[]),...page].map(row=>[row.sessionId,row])).values()]);
      setCursor(typeof result.nextCursor==='string'&&result.nextCursor!==from?result.nextCursor:undefined);
      setCanFork(result.canFork===true);
    }catch(error){if(current()){setError(error instanceof Error?error:String(error));setFailedPage({cursor:from});}}
    finally{if(current())setLoading(false);if(request.current===operation)request.current=undefined;}
  };
  const close=()=>{
    if(pending)return;
    request.current?.abort();request.current=undefined;
    dialog.current?.close();
  };
  const choose=async(entry:Entry,fork:boolean)=>{
    if(request.current||pending)return;
    if(!fork&&entry.conversationUrl){close();go(entry.conversationUrl);return;}
    const key=JSON.stringify([entry.sessionId,fork,entry.cursor]);
    const clientRequestId=receipts.current.get(key)??crypto.randomUUID();
    receipts.current.set(key,clientRequestId);
    const operation=new AbortController(),login=authenticationVersion();
    request.current=operation;
    setError('');setPending(key);
    const current=()=>!operation.signal.aborted&&login===authenticationVersion();
    try{
      const result=await api(screenPath+'/open',{projectId,sessionId:entry.sessionId,cursor:entry.cursor,fork,clientRequestId},
        AbortSignal.any([operation.signal,AbortSignal.timeout(30_000)]));
      if(!current())return;
      if(!reviewUrl(result.conversationUrl))throw new Error(t('agents.cliHistoryOpenFailed'));
      receipts.current.delete(key);
      if(!fork)setEntries(previous=>previous.map(row=>row.sessionId===entry.sessionId?{...row,conversationUrl:result.conversationUrl}:row));
      dialog.current?.close();go(result.conversationUrl);
    }catch(error){if(current())setError(error instanceof Error?error:String(error));}
    finally{if(current())setPending(undefined);if(request.current===operation)request.current=undefined;}
  };
  return <div className="agent-cli-history">
    <button type="button" className="quiet" ref={trigger} disabled={disabled} onClick={()=>{
      setEntries([]);setCursor(undefined);dialog.current?.showModal();void load();
    }}>{t('agents.cliHistoryOpen')}</button>
    <dialog ref={dialog} className="cli-history-dialog" aria-labelledby={heading} onClose={()=>trigger.current?.focus({preventScroll:true})}
      onCancel={event=>{event.preventDefault();close();}}>
      <div className="cli-history-heading">
        <h2 id={heading}>{t('agents.historyTitle',agent.label)}</h2>
        <button type="button" autoFocus disabled={!!pending} onClick={close}>{t('common.close')}</button>
      </div>
      <p className="muted small">{t('agents.historyScope')}</p>
      {error?<div className="notice error" role="alert">{text(error)}{failedPage?
        <button type="button" onClick={()=>void load(failedPage.cursor)}>{t('common.retry')}</button>:null}</div>:null}
      {loading?<p className="muted small" role="status">{t('agents.cliHistoryLoading')}</p>:null}
      {pending?<p className="muted small" role="status">{t('agents.cliHistoryOpening')}</p>:null}
      {entries.length?<ul className="cli-history-list">{entries.map(entry=>{
        const date=entry.updatedAt&&new Date(entry.updatedAt);
        const stamp=date&&Number.isFinite(date.getTime())?date.toLocaleString(locale):undefined;
        const name=entry.title?.trim()||entry.sessionId;
        return <li key={entry.sessionId}>
          <div><strong>{name}</strong>{stamp?<time className="muted small" dateTime={entry.updatedAt}>{stamp}</time>:null}</div>
          <div className="cli-history-actions">
            <button type="button" disabled={loading||!!pending} aria-label={t(
              entry.conversationUrl?'agents.cliHistoryResumeNamed':'agents.cliHistoryOpenNamed',name)} onClick={()=>void choose(entry,false)}>
              {t(entry.conversationUrl?'agents.cliHistoryResume':'agents.cliHistoryOpenItem')}</button>
            {canFork?<button type="button" disabled={loading||!!pending} aria-label={t('agents.cliHistoryForkNamed',name)}
              onClick={()=>void choose(entry,true)}>{t('agents.cliHistoryFork')}</button>:null}
          </div>
        </li>;
      })}</ul>:!loading&&!error?<p className="muted">{t('agents.cliHistoryEmpty')}</p>:null}
      {cursor?<button type="button" disabled={loading||!!pending} onClick={()=>void load(cursor)}>{t('agents.cliHistoryMore')}</button>:null}
    </dialog>
  </div>;
}
