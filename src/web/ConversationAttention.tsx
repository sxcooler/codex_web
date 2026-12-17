import {createContext,useContext,useEffect,useRef,useState,type ReactNode} from 'react';
import {notificationTarget,setNotificationQuery} from '../codex/notificationTarget.ts';
import type {AgentDescriptor,ConversationAttention as Snapshot,ConversationAttentionItem} from '../harness.ts';
import {api,authenticationVersion} from './api.ts';
import {useLocale} from './i18n/LocaleProvider.tsx';
import {navigate} from './navigation.ts';
import {observeViewer,viewerAvailable} from './viewer.ts';
import {sharedStateEvent,type SharedStateChange} from './sharedState.ts';

type State={projectId?:string;snapshot?:Snapshot;error?:boolean};
const Attention=createContext<{state:State;refresh:()=>void}>({state:{},refresh:()=>{}});
export const useConversationAttention=()=>useContext(Attention);

function validSnapshot(data:Snapshot,projectId?:string){
  const statuses=['observed','limited','unavailable'];
  return ['native','editor','canonical'].every(source=>statuses.includes(data?.coverage?.[source as keyof Snapshot['coverage']]))
    &&Array.isArray(data?.items)&&data.items.every(item=>{
      const target=notificationTarget(item);
      return !!target?.conversationId&&!!target.requestId&&(!!target.roundId||!!target.threadId&&!!target.turnId)
        &&(item.kind==='approval'||item.kind==='input')&&typeof item.agentId==='string'&&(!projectId||item.projectId===projectId);
    });
}

export function ConversationAttentionProvider({projectId,enabled,children}:{projectId?:string;enabled:boolean;children:ReactNode}){
  const [state,setState]=useState<State>({projectId});
  const refresh=useRef(()=>{});
  useEffect(()=>{
    setState({projectId});
    if(!enabled)return;
    const login=authenticationVersion(),path='/conversation-attention'+(projectId?'?projectId='+encodeURIComponent(projectId):'');
    let request:AbortController|undefined,timer:ReturnType<typeof setTimeout>|undefined;
    const load=()=>{
      if(request||!viewerAvailable())return;
      clearTimeout(timer);
      const current=new AbortController();request=current;
      const active=()=>!current.signal.aborted&&login===authenticationVersion();
      void api(path,undefined,AbortSignal.any([current.signal,AbortSignal.timeout(7000)]),'passive').then(data=>{
        if(!active())return;
        if(!validSnapshot(data,projectId))throw Error('Invalid conversation attention snapshot');
        setState(old=>old.projectId===projectId&&JSON.stringify(old.snapshot)===JSON.stringify(data)?old:{projectId,snapshot:data});
      }).catch(()=>{if(active())setState({projectId,error:true});}).finally(()=>{
        if(!active())return;
        request=undefined;timer=setTimeout(load,4000);
      });
    };
    refresh.current=load;
    const reset=()=>{
      request?.abort();request=undefined;clearTimeout(timer);
      setState({projectId});
    };
    const invalidated=(event:Event)=>{if((event as CustomEvent<SharedStateChange>).detail?.kind==='usage-invalidated'){reset();load();}};
    window.addEventListener('auth-lost',reset);window.addEventListener(sharedStateEvent,invalidated);
    const unwatch=observeViewer(load,reset);
    return()=>{unwatch();window.removeEventListener('auth-lost',reset);window.removeEventListener(sharedStateEvent,invalidated);refresh.current=()=>{};};
  },[projectId,enabled]);
  return <Attention.Provider value={{state:enabled&&state.projectId===projectId?state:{projectId},refresh:()=>refresh.current()}}>{children}</Attention.Provider>;
}

function requestUrl(item:ConversationAttentionItem){
  const url=new URL('/conversations/'+item.conversationId,location.origin);
  setNotificationQuery(url,item);
  return url.pathname+url.search;
}

export function ConversationAttentionSection({projects,agents}:{projects:{id:string;name:string}[];agents:AgentDescriptor[]|null}){
  const {t}=useLocale(),{state,refresh}=useConversationAttention();
  const {snapshot,error}=state;
  const projectNames=new Map(projects.map(project=>[project.id,project.name]));
  return <section className="harness-section" aria-labelledby="conversation-attention">
    <div className="harness-section-heading">
      <h2 id="conversation-attention">{t('harness.conversationAttention')}</h2>
      <button type="button" className="quiet" onClick={refresh}>{t('harness.refreshConversationAttention')}</button>
    </div>
    {error?<p role="alert" className="notice error">{t('harness.conversationAttentionFailed')}</p>:!snapshot?
      <p role="status" className="muted">{t('harness.conversationAttentionLoading')}</p>:<>
        <p className="small muted">{t('harness.conversationAttentionObserved')}</p>
        {Object.entries(snapshot.coverage).some(([,status])=>status!=='observed')?<ul className="harness-overview-gaps" role="status">
          {snapshot.coverage.native!=='observed'&&<li>{t(snapshot.coverage.native==='limited'?'harness.conversationAttentionNativeLimited':'harness.conversationAttentionNativeOffline')}</li>}
          {snapshot.coverage.editor!=='observed'&&<li>{t('harness.conversationAttentionEditorLimited')}</li>}
          {snapshot.coverage.canonical!=='observed'&&<li>{t('harness.conversationAttentionCanonicalLimited')}</li>}
        </ul>:null}
        {snapshot.items.length?<ul className="conversation-attention-items">{snapshot.items.map(item=>{
          const href=requestUrl(item),project=item.projectId?projectNames.get(item.projectId):undefined;
          const agent=agents?.find(agent=>agent.id===item.agentId)?.label??item.agentId;
          const kind=t(item.kind==='approval'?'harness.conversationApproval':'harness.conversationInput');
          return <li key={item.conversationId+':'+item.requestId}>
            <div><strong>{kind}</strong><p className="muted small">{[agent,project??t('app.noProject')].join(' · ')}</p></div>
            <a href={href} onClick={event=>{
              if(event.defaultPrevented||event.button||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return;
              event.preventDefault();navigate(href);
            }}>{t(item.kind==='approval'?'harness.openConversationApproval':'harness.openConversationInput')}</a>
          </li>;
        })}</ul>:<p className="muted">{t('harness.conversationAttentionEmpty')}</p>}
      </>}
  </section>;
}
