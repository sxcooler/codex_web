import {api,authenticationVersion,setCsrfToken} from './api.ts';
import {eventHeartbeatMs} from '../server/event-stream.ts';
import {cancelFirstRead,reconcileFirstRead} from './sharedReads.ts';

export const sharedStateEvent='shared-state';
export type SharedStateChange={kind:string;value?:any};

const resources=[['project-catalog-invalidated','projectCatalog'],['sessions','sessions'],['usage-invalidated','usage']] as const;
type Resource=typeof resources[number][1];
type Versions={instance:string;git?:number}&Record<Resource,number>;
const observed=new WeakMap<Window,{login:number;versions:Versions;retired:Set<string>;streamOrder:number}>();
// An existing server can still be serving pages while the new client bundle is installed.
export function gitServerMode(){
  const state=observed.get(window);
  if(!state||state.login!==authenticationVersion())return 'pending';
  return state.versions.git===undefined?'legacy':'operations';
}
export function observeGitServer(listener:()=>void){
  window.addEventListener('git-server-ready',listener);
  return ()=>window.removeEventListener('git-server-ready',listener);
}

let nextStreamOrder=0;
const sequence=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0;
const resumeVersions=(value:any):value is Versions=>typeof value?.instance==='string'&&resources.every(([,key])=>sequence(value[key]));

export function forwardSharedState(source:EventSource,reconnect?:()=>void):()=>void {
  const target=window,login=authenticationVersion(),streamOrder=++nextStreamOrder;
  let instance:string|undefined;
  let detached=false;
  let authCheck:AbortController|undefined,retry:ReturnType<typeof setTimeout>|undefined;
  const emit=(detail:SharedStateChange)=>target.dispatchEvent(new CustomEvent<SharedStateChange>(sharedStateEvent,{detail}));
  const current=()=>{const previous=observed.get(target);return previous?.login===login?previous:undefined;};
  const active=()=>!detached&&login===authenticationVersion()&&(current()?.streamOrder??streamOrder)<=streamOrder;
  let deadline:ReturnType<typeof setTimeout>|undefined;
  // An open transport can stop delivering frames without notifying EventSource.
  const expectHeartbeat=()=>{
    clearTimeout(deadline);
    if(reconnect&&active())deadline=setTimeout(()=>{
      if(active()&&source.readyState!==EventSource.CLOSED)reconnect();
    },3*eventHeartbeatMs);
  };
  const retryClosed=()=>{
    if(reconnect&&active()&&retry===undefined)retry=setTimeout(()=>{if(active())reconnect();},5000);
  };
  const disconnected=()=>{
    clearTimeout(deadline);
    if(reconnect&&source.readyState===EventSource.CONNECTING)expectHeartbeat();
    // EventSource retries a broken connection itself. A rejected HTTP response can close it permanently.
    if(!reconnect||!active()||source.readyState!==EventSource.CLOSED||authCheck||retry!==undefined)return;
    authCheck=new AbortController();
    void api('/auth/session',undefined,AbortSignal.any([authCheck.signal,AbortSignal.timeout(15_000)])).then(state=>{
      if(!active())return;
      setCsrfToken(state.csrfToken);
      if(state.authenticated)retryClosed();
      else target.dispatchEvent(new Event('auth-lost'));
    }).catch(retryClosed).finally(()=>{authCheck=undefined;});
  };
  source.addEventListener('error',disconnected);
  source.addEventListener('ping',expectHeartbeat);
  source.addEventListener('ready',expectHeartbeat);
  expectHeartbeat();
  const listeners=['ready','usage','usage-invalidated','usage-error','sessions','project-catalog-invalidated','models','last-task-settings','git-invalidated'].map(kind=>{
    const listener=(event:Event)=>{
      if(!active())return;
      let value;
      try{value=JSON.parse((event as MessageEvent).data);}catch{return;}
      const state=current(),previous=state?.versions;
      if(kind==='ready'){
        if(resumeVersions(value)){
          instance=value.instance;
          const retired=state?.retired??new Set<string>();
          if(retired.has(instance))return;
          const restarted=!!previous&&previous.instance!==instance;
          if(restarted)retired.add(previous.instance);
          const versions:Versions=previous&&!restarted?previous:{instance,projectCatalog:0,sessions:0,usage:0};
          observed.set(target,{login,versions,retired,streamOrder});
          if(restarted)emit({kind:'shared-state-reset'});
          if(sequence(value.git)){
            const missed=!restarted&&value.git>(versions.git??0);
            versions.git=Math.max(value.git,versions.git??0);
            if(missed)emit({kind:'git-resync'});
          }
          target.dispatchEvent(new Event('git-server-ready'));
          for(const [eventKind,key] of resources){
            const generation=value[key];
            const invalidate=()=>emit({kind:eventKind,value:eventKind==='sessions'?{generation,revision:generation}:{generation}});
            if(!previous){
              versions[key]=generation;
              reconcileFirstRead(key,login,instance,generation,()=>{if(login===authenticationVersion()&&current()?.versions.instance===instance)invalidate();});
            }else if(restarted||generation>versions[key]){
              cancelFirstRead(key,login);
              versions[key]=generation;
              invalidate();
            }
          }
        }
        return;
      }
      if(instance&&previous?.instance!==instance)return;
      if(kind==='git-invalidated'&&instance&&previous&&sequence(value?.generation)){
        if(value.generation<=(previous.git??0))return;
        previous.git=value.generation;
      }
      const key=resources.find(([eventKind])=>eventKind===kind)?.[1];
      if(instance&&previous&&key&&sequence(value?.generation)){
        if(value.generation<=previous[key])return;
        cancelFirstRead(key,login);
        previous[key]=value.generation;
      }
      emit({kind,value});
    };
    source.addEventListener(kind,listener);return {kind,listener};
  });
  return()=>{
    detached=true;authCheck?.abort();clearTimeout(retry);clearTimeout(deadline);
    source.removeEventListener('error',disconnected);
    source.removeEventListener('ping',expectHeartbeat);
    source.removeEventListener('ready',expectHeartbeat);
    for(const {kind,listener} of listeners)source.removeEventListener(kind,listener);
  };
}
