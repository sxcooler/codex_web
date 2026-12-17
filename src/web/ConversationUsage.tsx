import {useCallback,useEffect,useEffectEvent,useId,useRef,useState,type CSSProperties} from 'react';
import type {AgentOperations,AgentUsage,AgentUsageGroup,AgentUsageReason} from '../harness.ts';
import {AccountUsageButton} from './AccountUsage.tsx';
import {absoluteTime,finite,nativeUsageTarget,windowLabel} from './accountUsage.ts';
import {api,authenticationVersion} from './api.ts';
import {useLocale} from './i18n/LocaleProvider.tsx';
import {legacyAcp} from './AgentOptions.tsx';

export type ConversationUsageTarget={agentId:string;label:string;phase:'active'|'next'|'recent'|'account';model?:string;usage?:AgentOperations['usage'];available?:boolean};
type UnavailableReason='unsupported'|'unavailable'|'agentUnavailable';

const percent=(value:unknown)=>finite(value)&&value>=0&&value<=100?value:null;
const percentText=(value:number)=>value>0&&value<.5?'<1%':`${Math.round(value)}%`;

function badgePercent(group:AgentUsageGroup|undefined){
  if(!group?.windows.length||group.windows.length<(group.expectedWindows??1))return null;
  const values=group.windows.map(window=>percent(window.remainingPercent));
  return values.every(value=>value!==null)?Math.min(...values):null;
}

function expiresAt(reading:AgentUsage){
  const groups=reading.scope==='view'&&reading.groups?reading.groups:reading.group?[reading.group]:[];
  const resets=groups.flatMap(group=>group.windows.flatMap(window=>finite(window.resetsAt)&&window.resetsAt>0?[window.resetsAt*1000]:[]));
  return Math.min((reading.readAt??0)+60_000,reading.expiresAt??Infinity,...resets);
}

function UsageGroup({group,current}:{group:AgentUsageGroup;current:boolean}){
  const {locale,t}=useLocale();
  return <section className="usage-group">
    <h3>{group.label}{current?<span className="small muted">{t('account.agentUsage.currentGroup')}</span>:null}</h3>
    {group.windows.length<(group.expectedWindows??1)?<p className="small muted">{t('account.agentUsage.incompleteWindows')}</p>:null}
    {group.windows.map((window,index)=>{
      const value=percent(window.remainingPercent),label=windowLabel(window.durationMinutes,locale);
      const count=window.remaining;
      return <div className="usage-window" key={index} data-status={value===null?'unknown':'current'} style={value===null?undefined:{'--usage-hue':value*1.5} as CSSProperties}>
        <div><strong>{label}</strong><span className="usage-remaining">{value!==null?t('account.agentUsage.percent',percentText(value)):
          finite(count?.value)&&count.value>=0&&count.unit?`${count.value.toLocaleString(locale)} ${count.unit}`:t('account.unavailable')}</span></div>
        {value===null?null:<progress max={100} value={value} aria-label={t('account.remaining.aria',group.label,label)}/>}
        <p className="small muted">{t('account.agentUsage.resetAt',absoluteTime(window.resetsAt,locale))}</p>
      </div>;
    })}
  </section>;
}

function AdapterUsage({target,caption,unavailable}:{target:ConversationUsageTarget;caption:string;unavailable?:UnavailableReason}){
  const {agentId,model,label}=target,{locale,t}=useLocale(),title=useId();
  const samples=target.usage?target.usage.passiveSampling===true:legacyAcp(agentId);
  const [reading,setReading]=useState<AgentUsage|null>(null),[loading,setLoading]=useState(false),[open,setOpen]=useState(false);
  const trigger=useRef<HTMLButtonElement>(null),dialog=useRef<HTMLDialogElement>(null),pending=useRef<AbortController|null>(null),authorized=useRef(true);
  const retired=useRef(false),refreshOnSettle=useRef(false);
  const observing=useRef(false),failures=useRef(0);
  const [observed,setObserved]=useState(false);

  const cancel=useCallback(()=>{pending.current?.abort();pending.current=null;},[]);
  const close=()=>{
    if(!samples){cancel();setLoading(false);setReading(current=>current?.scope==='account'?current:null);}
    setOpen(false);
    dialog.current?.close();trigger.current?.focus({preventScroll:true});
  };

  const read=useCallback(async(passive:boolean,fresh=false):Promise<void>=>{
    if(unavailable||!authorized.current||samples&&(!observing.current||pending.current))return;
    cancel();if(!samples)setReading(null);setLoading(true);
    retired.current=false;
    refreshOnSettle.current=false;
    const controller=new AbortController(),authentication=authenticationVersion();pending.current=controller;
    const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(samples?35_000:18_000)]);
    const failed=(reason:AgentUsageReason):AgentUsage=>({agentId,model,status:'unavailable',reason});
    const current=()=>pending.current===controller&&!retired.current&&authentication===authenticationVersion();
    try{
      const query=new URLSearchParams();
      if(model!==undefined)query.set('model',model);
      if(fresh)query.set('fresh','true');
      const path=`/agents/${encodeURIComponent(agentId)}/usage${query.size?'?'+query:''}`;
      let value:AgentUsage=await api(path,undefined,signal,passive?'passive':'foreground',undefined,{});
      if(!current())return;
      if(value.agentId!==agentId||value.model!==model)value=failed('unrecognized-output');
      else if(value.status==='ready'){
        const validScope=value.scope==='read'||value.scope==='account'&&!!value.accountKey||
          samples&&value.scope==='view'&&!!value.source;
        if(value.scope==='read'&&passive)value=failed('requires-detail');
        else if(!validScope)value=failed('identity-unverified');
        else if(!finite(value.readAt))value=failed('unrecognized-output');
        else if(expiresAt(value)<=Date.now())value={...failed('expired'),readAt:value.readAt,source:value.source};
      }
      failures.current=value.status==='ready'?0:failures.current+1;
      setReading(value);
    }catch(error){
      if(current()){
        failures.current++;
        const network=(error as {i18n?:{key?:string}})?.i18n?.key==='api.read.disconnected';
        setReading(failed(network?'network-failed':'read-failed'));
      }
    }finally{
      if(pending.current===controller){
        pending.current=null;
        if(refreshOnSettle.current&&!document.hidden)void read(!dialog.current?.open);
        else setLoading(false);
      }
    }
  },[agentId,model,samples,cancel,unavailable]);

  const refresh=useEffectEvent(()=>{
    if(document.hidden)return;
    if(pending.current){
      if(retired.current)refreshOnSettle.current=true;
      return;
    }
    const open=dialog.current?.open;
    if(open&&!retired.current&&reading?.status==='ready'&&reading.scope==='read'&&expiresAt(reading)>Date.now())return;
    void read(!open);
  });

  useEffect(()=>{
    const lost=()=>{
      authorized.current=false;cancel();setReading(null);setLoading(false);setOpen(false);dialog.current?.close();
    };
    window.addEventListener('auth-lost',lost);
    if(unavailable)return()=>window.removeEventListener('auth-lost',lost);
    if(samples){
      let freshOnResume=document.hidden||!document.hasFocus();
      const pause=()=>{
        freshOnResume=true;observing.current=false;failures.current=0;
        cancel();setObserved(false);setReading(null);setLoading(false);
      };
      const resume=()=>{
        if(!authorized.current||observing.current||document.hidden||!document.hasFocus())return;
        observing.current=true;setObserved(true);void read(true,freshOnResume);
      };
      const visibility=()=>{if(document.hidden)pause();else resume();};
      const online=()=>{if(observing.current){failures.current=0;void read(true,true);}};
      resume();
      window.addEventListener('focus',resume);window.addEventListener('blur',pause);
      window.addEventListener('pageshow',resume);window.addEventListener('pagehide',pause);
      window.addEventListener('online',online);document.addEventListener('visibilitychange',visibility);
      return()=>{
        observing.current=false;cancel();window.removeEventListener('auth-lost',lost);
        window.removeEventListener('focus',resume);window.removeEventListener('blur',pause);
        window.removeEventListener('pageshow',resume);window.removeEventListener('pagehide',pause);
        window.removeEventListener('online',online);document.removeEventListener('visibilitychange',visibility);
      };
    }
    const pause=(hidden:boolean)=>{
      retired.current=hidden||pending.current!==null||retired.current;
      refreshOnSettle.current=false;
      setReading(current=>!hidden&&current?.scope==='read'&&current.status==='ready'?current:null);
    };
    const blur=()=>pause(false);
    const focus=()=>refresh();
    const visibility=()=>{
      if(document.hidden)pause(true);
      else focus();
    };
    focus();
    document.addEventListener('visibilitychange',visibility);
    window.addEventListener('blur',blur);
    window.addEventListener('focus',focus);
    return()=>{
      cancel();document.removeEventListener('visibilitychange',visibility);
      window.removeEventListener('blur',blur);
      window.removeEventListener('focus',focus);window.removeEventListener('auth-lost',lost);
    };
  },[read,cancel,samples,unavailable]);

  useEffect(()=>{
    if(!reading||samples&&!observed)return;
    if(reading.status!=='ready'){
      if(!samples||loading)return;
      const timer=setTimeout(()=>void read(true),15_000*2**Math.min(2,Math.max(0,failures.current-1)));
      return()=>clearTimeout(timer);
    }
    const timer=setTimeout(()=>{
      setReading(current=>current===reading?{agentId,model,status:'unavailable',reason:'expired',readAt:reading.readAt,source:reading.source}:current);
      if(samples)void read(true);
    },Math.max(0,expiresAt(reading)-Date.now()));
    return()=>clearTimeout(timer);
  },[reading,agentId,model,read,samples,observed,loading]);

  const viewSample=reading?.status==='ready'&&reading.scope==='view';
  const accountSample=reading?.status==='ready'&&reading.scope==='account'&&!!reading.accountKey;
  const value=badgePercent(viewSample||accountSample?reading.group:undefined);
  const source=reading?.source==='antigravity-cli'?'Antigravity CLI':reading?.source==='adapter-native'?t('account.agentUsage.native'):undefined;
  const reason=unavailable??reading?.reason??(reading?.status==='unavailable'?'read-failed':undefined);
  const groups=reading?.status==='ready'?(viewSample&&reading.groups?reading.groups:reading.group?[reading.group]:reading.groups??[]):[];
  const unknown=t('account.agentUsage.unknown');
  const summary=(short:boolean)=>groups.map(group=>{
    const remaining=badgePercent(group);
    return `${(short?group.shortLabel:undefined)??group.label} ${remaining===null?unknown:percentText(remaining)}`;
  }).join(' · ');
  const grouped=viewSample&&!reading.group&&groups.length>0;
  const sampledStatus=samples&&reading?.status==='unavailable'?t(reason==='expired'?'account.agentUsage.expiredBadge':'account.unavailable'):null;
  const headline=grouped?summary(true):value===null?viewSample?unknown:sampledStatus:percentText(value);
  const buttonLabel=grouped?`${label} · ${t('account.badge')} · ${summary(false)}`:
    value===null&&headline?`${label} · ${t('account.badge')} · ${headline}`:t('account.agentUsage.button',label,headline);
  return <>
    <button ref={trigger} type="button" className="account-usage-button" data-conversation-usage data-status={value!==null?'current':grouped?'grouped':headline?'labelled':'unknown'}
      style={value===null?undefined:{'--usage-hue':value*1.5} as CSSProperties} aria-label={buttonLabel} aria-haspopup="dialog" aria-expanded={open}
      title={grouped?summary(false):undefined}
      onClick={()=>{dialog.current?.showModal();setOpen(true);if(!samples||!reading&&!pending.current)void read(false);}}>
      <span className="usage-badge"><span className="usage-badge-name">{t('account.badge')}</span><span className="usage-headline">{headline===null?null:<><span className="usage-separator"> · </span>{headline}</>}</span></span>
    </button>
    <dialog ref={dialog} className="account-usage-dialog" aria-labelledby={title} onCancel={event=>{event.preventDefault();close();}} onClick={event=>{if(event.target===event.currentTarget)close();}}>
      <div className="usage-content">
        <div className="usage-heading"><h2 id={title}>{t('account.title')}</h2><button type="button" className="quiet" aria-label={t('account.close.title')} onClick={close}>{t('account.close')}</button></div>
        <p className="small muted">{caption}</p>
        {!unavailable?<div className="usage-heading">
          <p className="small muted">{t('account.agentUsage.readAt',finite(reading?.readAt)?absoluteTime(Math.floor(reading.readAt/1000),locale):t('account.unavailable'))}</p>
          <button type="button" disabled={loading||samples&&!observed} onClick={()=>void read(false,samples)}>{t(loading?'account.refreshing':'account.refresh')}</button>
        </div>:null}
        {loading?<p role="status">{t('account.reading')}</p>:null}
        {source?<p className="small muted">{t('account.agentUsage.source',source)}</p>:null}
        {reading?.scope==='read'?<p className="small muted">{t('account.agentUsage.oneRead')}</p>:null}
        {viewSample?<p className="small muted">{t('account.agentUsage.viewSample')}</p>:null}
        {reason?<p role={unavailable||reason==='requires-detail'?undefined:'alert'} className="usage-stale">{t(`account.agentUsage.${reason}`)}</p>:null}
        {groups.map(group=><UsageGroup key={group.id} group={group} current={viewSample&&group.id===reading.group?.id}/>)}
        {(reading?.source==='antigravity-cli'||legacyAcp(agentId))&&reason&&reason!=='no-matching-group'?<p className="small muted">{t('account.agentUsage.details')}</p>:null}
      </div>
    </dialog>
  </>;
}

export function ConversationUsageButton({target}:{target:ConversationUsageTarget}){
  const {t}=useLocale();
  const {agentId,usage,available,model,phase,label}=target;
  const native=available!==false&&nativeUsageTarget(agentId,usage);
  const adapter=available!==false&&usage?.source!=='native-account'&&(usage?.state==='supported'||!usage&&legacyAcp(agentId));
  const unavailable=available===false||usage?.reason==='agent-unavailable'?'agentUnavailable':
    usage?.state==='unsupported'||!usage&&!native?'unsupported':'unavailable';
  const blocked=adapter?undefined:unavailable;
  const caption=phase==='account'?label:t('account.agentUsage.target',t(`account.agentUsage.${phase}`),label,model);
  const details=<AdapterUsage key={JSON.stringify([agentId,model,blocked])} target={target} caption={caption} unavailable={blocked}/>;
  return native?<AccountUsageButton caption={caption} targetKey={JSON.stringify([agentId,phase,model])} fallback={details}/>:details;
}
