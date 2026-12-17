import {createContext,useContext,useEffect,useMemo,useRef,useState,type ReactNode} from 'react';
import type {HarnessRun,HarnessSnapshot,HarnessTask} from '../harness.ts';
import {api} from './api.ts';
import {useLocale} from './i18n/LocaleProvider.tsx';
import {navigate} from './navigation.ts';
import {useConversationAttention} from './ConversationAttention.tsx';

type Connection='connecting'|'online'|'stale';
type State={projectId:string;snapshot?:HarnessSnapshot;connection:Connection;error?:unknown;syncedAt?:string};
const initial={projectId:'',connection:'connecting'} as const;
const HarnessContext=createContext<{state:State;refresh:()=>Promise<void>}>({state:initial,refresh:async()=>{}});
export const useHarnessProject=()=>useContext(HarnessContext);
export const allHarnessProjects='all';
export const harnessApi=(projectId:string)=>'/harness/v1/projects/'+encodeURIComponent(projectId);
export function harnessRoute(projectId?:string,taskId?:string){
  const query=new URLSearchParams();
  if(projectId)query.set('project',projectId);
  if(taskId)query.set('task',taskId);
  return '/harness'+(query.size?'?'+query:'');
}
export const needsAttention=(task:Pick<HarnessTask,'attention'|'status'>)=>!!task.attention||task.status==='needs_you'||task.status==='ready'||task.status==='blocked'||task.status==='unknown';
export function harnessAttentionId(task:HarnessTask){
  return task.attention?
    `${task.id}:${task.attention.nativeSessionId}:${task.attention.requestId}`:
    `${task.id}:${task.runs.at(-1)?.id??task.step}:${task.status}:${task.gate??''}`;
}

export function HarnessProjectProvider({projectId,children}:{projectId:string;children:ReactNode}){
  const [state,setState]=useState<State>(initial);
  const refresh=useRef(()=>Promise.resolve());
  useEffect(()=>{
    if(!projectId)return;
    const controller=new AbortController();
    const root=harnessApi(projectId);
    let source:EventSource|undefined,timer:number|undefined,busy:Promise<void>|undefined,dirty=false;
    let snapshot:HarnessSnapshot|undefined,backoff=1000;
    setState({projectId,connection:'connecting'});
    const update=(patch:Partial<State>)=>{
      if(!controller.signal.aborted)setState(current=>current.projectId===projectId?{...current,...patch}:current);
    };
    const retry=()=>{
      if(timer!==undefined||controller.signal.aborted)return;
      timer=window.setTimeout(()=>{timer=undefined;void sync();},backoff);
      backoff=Math.min(backoff*2,10_000);
    };
    const connect=()=>{
      if(!snapshot||source||controller.signal.aborted)return;
      const current=new EventSource(`/api${root}/events?after=${snapshot.cursor}`);
      source=current;
      current.onopen=()=>{
        if(source!==current)return;
        backoff=1000;
        update({connection:'online'});
      };
      current.addEventListener('change',event=>{
        if(source!==current)return;
        const position=Number((event as MessageEvent).lastEventId);
        if(!position||position>(snapshot?.cursor??0))void sync();
      });
      current.addEventListener('snapshot_required',()=>{
        if(source!==current)return;
        current.close();source=undefined;
        update({connection:'stale'});
        void sync();
      });
      current.onerror=()=>{
        if(source!==current)return;
        current.close();source=undefined;
        update({connection:'stale'});
        retry();
      };
    };
    const sync=()=>{
      dirty=true;
      if(busy)return busy;
      clearTimeout(timer);timer=undefined;
      busy=(async()=>{
        while(dirty&&!controller.signal.aborted){
          dirty=false;
          try{
            const data:HarnessSnapshot=await api(root+'/snapshot',undefined,AbortSignal.any([controller.signal,AbortSignal.timeout(12_000)]));
            if(!Number.isSafeInteger(data.cursor)||!Array.isArray(data.tasks)||!data.tasks.every(task=>task.projectId===projectId))throw new Error('Invalid Harness snapshot');
            snapshot=data;
            update({snapshot,error:undefined,syncedAt:new Date().toISOString()});
          }catch(error){
            dirty=false;
            update({error});
            retry();
            return;
          }
        }
        connect();
      })().finally(()=>{busy=undefined;});
      return busy;
    };
    refresh.current=sync;
    void sync();
    return()=>{
      controller.abort();
      clearTimeout(timer);
      source?.close();source=undefined;
      refresh.current=()=>Promise.resolve();
    };
  },[projectId]);
  const value=useMemo(()=>({state:state.projectId===projectId?state:{...initial,projectId},refresh:()=>refresh.current()}),[state,projectId]);
  return <HarnessContext.Provider value={value}>{children}</HarnessContext.Provider>;
}

export function HarnessSidebarLink({href,active}:{href:string;active:boolean}){
  const {t}=useLocale(),{state}=useHarnessProject();
  const {state:ordinary}=useConversationAttention();
  const count=(state.snapshot?.tasks.filter(needsAttention).length??0)+(ordinary.snapshot?.items.length??0);
  const workflowStale=!!state.error||state.connection==='stale';
  const conversationLimited=ordinary.error||!!ordinary.snapshot&&Object.values(ordinary.snapshot.coverage).some(status=>status!=='observed');
  const unavailable=workflowStale?t('harness.inboxUnconfirmed'):conversationLimited?t('harness.conversationAttentionScopeUnconfirmed'):undefined;
  const label=t(href==='/workbench'?'activity.home':'harness.needs');
  return <a className="harness-sidebar-link" href={href} title={label} aria-current={active?'page':undefined} onClick={event=>{
    if(event.defaultPrevented||event.button||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return;
    event.preventDefault();navigate(href);
  }}>
    <svg className="sidebar-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 4h16l2 10v5a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-5l2-10Zm-2 10h6l2 3h4l2-3h6"/></svg>
    <span className="footer-label">{label}</span>
    {count>0||unavailable?<span className={'harness-sidebar-count'+(unavailable?' unavailable':'')} title={unavailable}>{count||'!'}{unavailable?<span className="sr-only"> {unavailable}</span>:null}</span>:null}
  </a>;
}

type RunContext={projectId:string;taskId:string;step:HarnessRun['step'];adapter:HarnessRun['adapter'];title?:string};
export function useHarnessSessionContext(id:string,ready:boolean){
  const {state}=useHarnessProject();
  const [lookup,setLookup]=useState<RunContext>();
  let cached:RunContext|undefined;
  for(const task of state.snapshot?.tasks??[]){
    const run=task.runs.find(item=>item.binding?.nativeSessionId===id);
    if(run){cached={projectId:task.projectId,taskId:task.id,title:task.title,step:run.step,adapter:run.adapter};break;}
  }
  const cachedBinding=!!cached;
  useEffect(()=>{
    if(cachedBinding||!ready)return;
    const controller=new AbortController();
    void api('/harness/v1/conversations/'+encodeURIComponent(id),undefined,AbortSignal.any([controller.signal,AbortSignal.timeout(8000)])).then(value=>{
      if(!controller.signal.aborted&&value.kind==='run'&&value.projectId&&value.taskId)setLookup(value);
    }).catch(()=>{});
    return()=>controller.abort();
  },[id,ready,cachedBinding]);
  return cached??lookup;
}

export function HarnessSessionContext({context}:{context:RunContext|undefined}){
  const {t}=useLocale();
  if(!context)return null;
  const href=harnessRoute(context.projectId,context.taskId);
  return <nav className="harness-session-context" aria-label={t('harness.sessionContext')}>
    <span>{t(`harness.adapter.${context.adapter}`)} · {t(`harness.step.${context.step}`)}</span>
    <a href={href} title={context.title} onClick={event=>{
      if(event.defaultPrevented||event.button||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return;
      event.preventDefault();navigate(href);
    }}>{t('harness.backToTask')}</a>
  </nav>;
}
