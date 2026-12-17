import {useCallback,useEffect,useLayoutEffect,useRef,useState} from 'react';
import {api,type Json} from './api.ts';
import {useLocale} from './i18n/LocaleProvider.tsx';
import {formatDateTime} from './i18n/format.ts';
import {msg,type UiText} from './i18n/text.ts';

export function restartAvailabilityMessage(reason:string):UiText{
 return msg(reason==='protocol'?'settings.restart.protocol':reason==='identity'?'settings.restart.identity':reason==='pending'?'settings.restart.pending':'settings.restart.unavailable');
}

export function WebRestartStatus({state,requested,onChange}:{state:Json;requested:boolean;onChange:(state:Json)=>void}){
 const {t,text,locale}=useLocale();
 const [dismissed,setDismissed]=useState(''),[checking,setChecking]=useState(false),[readError,setReadError]=useState<UiText>('');
 const pending=state.status==='scheduled'||state.status==='unknown',terminal=state.status==='success'||state.status==='failed';
 const attemptId=state.attemptId as string|undefined;
 const identity=attemptId??state.scheduledAt??'',resultKey=identity+'|'+state.status;
 const currentIdentity=useRef(identity),update=useRef(onChange),inflight=useRef<AbortController|null>(null);
 const currentState=useRef(state);
 const currentNotice=useRef<HTMLDivElement>(null),historySummary=useRef<HTMLElement>(null),focusHistory=useRef(false);
 currentIdentity.current=identity;currentState.current=state;update.current=onChange;
 const read=useCallback(async()=>{
  if(inflight.current)return;
  const controller=new AbortController(),startedFor=currentIdentity.current,source=document.activeElement,fromNotice=!!currentNotice.current?.contains(source);inflight.current=controller;setChecking(true);setReadError('');
  const id=currentState.current.attemptId;
  try{
   const next=await api('/server/restart'+(id?'?attemptId='+encodeURIComponent(id):''),undefined,AbortSignal.any([controller.signal,AbortSignal.timeout(30000)]));
   if(!controller.signal.aborted&&startedFor===currentIdentity.current&&(!id||next.attemptId===id)){
    if(fromNotice&&['success','failed'].includes(next.status)&&(document.activeElement===source||document.activeElement===document.body))focusHistory.current=true;
    update.current(next);
   }
  }
  catch(error:any){if(!controller.signal.aborted&&startedFor===currentIdentity.current)setReadError(error);}
  finally{if(inflight.current===controller){inflight.current=null;if(!controller.signal.aborted)setChecking(false);}}
 },[]);
 useEffect(()=>{inflight.current?.abort();inflight.current=null;setChecking(false);setReadError('');return()=>{inflight.current?.abort();inflight.current=null;};},[identity]);
 useEffect(()=>{
  if(!pending)return;
  const resume=()=>{if(document.visibilityState!=='hidden')void read();};
  window.addEventListener('focus',resume);window.addEventListener('online',resume);document.addEventListener('visibilitychange',resume);
  return()=>{window.removeEventListener('focus',resume);window.removeEventListener('online',resume);document.removeEventListener('visibilitychange',resume);};
 },[pending,read]);
 useEffect(()=>{
  if(!pending||state.status==='unknown'&&!attemptId)return;
  const scheduled=Date.parse(state.scheduledAt??''),due=Number.isFinite(scheduled)?scheduled:Date.now();
  let stopped=false,timer:ReturnType<typeof setTimeout>;
  // A hanging read must not extend the existing result-verification window.
  const timeout=()=>{inflight.current?.abort();inflight.current=null;setChecking(false);update.current({...currentState.current,status:'unknown'});};
  const deadline=setTimeout(timeout,Math.max(0,due+120000-Date.now()));
  const verify=async()=>{
   if(stopped)return;
   if(Date.now()>due+120000)return;
   if(document.visibilityState!=='hidden')await read();
   if(!stopped)timer=setTimeout(()=>void verify(),5000);
  };
  timer=setTimeout(()=>void verify(),Math.max(0,due-Date.now()));
  return()=>{stopped=true;clearTimeout(timer);clearTimeout(deadline);};
 },[pending,attemptId,state.status,state.scheduledAt,read]);
 useEffect(()=>{if(!requested||state.status!=='success')return;const timer=setTimeout(()=>setDismissed(resultKey),5000);return()=>clearTimeout(timer);},[requested,state.status,resultKey]);
 useLayoutEffect(()=>{if(terminal&&focusHistory.current){focusHistory.current=false;historySummary.current?.focus({preventScroll:true});}},[terminal,resultKey]);
 const showCurrent=pending||(requested&&terminal&&!state.legacy&&dismissed!==resultKey);
 const detail=(entry:Json)=>{
  if(entry.legacy)return t('settings.restart.legacyReceipt');
  if(entry.status==='success')return t('settings.restart.webSuccess');
  if(entry.reasonCode==='protocol'||entry.reasonCode==='identity')return text(restartAvailabilityMessage(entry.reasonCode));
  if(entry.reasonCode==='activity')return t('settings.restart.activityRefused');
  if(entry.stage==='precheck')return t('settings.restart.precheckFailed');
  if(entry.stage==='schedule')return t('settings.restart.schedulingFailed');
  if(entry.stage==='not-stopped')return t('settings.restart.notStopped');
  if(entry.stage==='stop-unconfirmed')return t('settings.restart.stopUnconfirmed');
  if(entry.stage==='startup')return t('settings.restart.startupFailed');
  if(entry.stage==='verification')return t('settings.restart.verificationFailed');
  return t('settings.restart.noReason');
 };
 const message=state.status==='scheduled'?t('settings.restart.scheduled',formatDateTime(state.scheduledAt,locale,{timeStyle:'medium'})):state.status==='unknown'?t('settings.restart.webUnknown'):state.status==='success'?t('settings.restart.webSuccess'):t('settings.restart.webFailed');
 const history=terminal?state:state.history;
 return <>
  {showCurrent?<div ref={currentNotice} role={state.status==='failed'?'alert':'status'} className={'notice web-restart-current'+(state.status==='failed'?' error':'')}>
   <div className="operation-notice"><div className="operation-notice-text">{message}{state.status==='failed'?<p className="small">{detail(state)}</p>:null}</div>{state.status==='failed'?<button type="button" className="quiet" aria-label={t('common.closeNotice')} onClick={event=>{setDismissed(resultKey);event.currentTarget.closest('.settings-maintenance')?.querySelector<HTMLButtonElement>('button.danger')?.focus({preventScroll:true});}}>{t('common.close')}</button>:null}</div>
   {pending?<button type="button" disabled={checking} onClick={()=>void read()}>{checking?t('settings.loading'):t('settings.restart.checkResult')}</button>:null}
   {readError?<p role="alert" className="small">{text(readError)}</p>:null}
  </div>:null}
  {history?<details className="web-restart-history"><summary ref={historySummary}>{t('settings.restart.history')} · {history.status==='success'?t('settings.restart.succeeded'):t('settings.restart.failed')} · {formatDateTime(history.finishedAt??history.scheduledAt,locale,{dateStyle:'medium',timeStyle:'short'})}{history.legacy?' · '+t('settings.restart.legacyLabel'):null}</summary><p>{detail(history)}</p></details>:null}
 </>;
}
