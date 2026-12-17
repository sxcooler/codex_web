import {sharedEndpoints,sharedResource,type SharedResource} from '../server/shared-resources.ts';

type Stamp = {instance:string; version:number};
type Read = {pending:boolean; stamp?:Stamp|null};
type Reads = {login:number; endpoints:Map<string,Read>; sessionPages:Map<string,Read>; sessionScope:string; sessionOverflow:boolean; waiting:Map<SharedResource,()=>void>};
const maxSessionPages=64;
const windows=new WeakMap<Window,Reads>();

function readsFor(login:number) {
  let state=windows.get(window);
  if(!state||state.login!==login){
    state={login,endpoints:new Map(),sessionPages:new Map(),sessionScope:'',sessionOverflow:false,waiting:new Map()};
    windows.set(window,state);
  }
  return state;
}

export function beginSharedRead(path:string,login:number) {
  const endpoint=path.split('?',1)[0],resource=sharedResource(endpoint);
  if(!resource||typeof window==='undefined')return;
  const state=readsFor(login),reads=resource==='sessions'?state.sessionPages:state.endpoints;
  let key=endpoint;
  if(resource==='sessions'){
    const query=new URLSearchParams(path.slice(endpoint.length));
    key=query.get('cursor')??'';
    query.delete('cursor');query.delete('refresh');query.delete('recovery');query.sort();
    const scope=query.toString();
    if(scope!==state.sessionScope){reads.clear();state.sessionScope=scope;state.sessionOverflow=false;}
    if(!reads.has(key)&&reads.size>=maxSessionPages){
      state.sessionOverflow=true;
      // Keep the API's auth-generation guard on an untracked page.
      return ()=>{};
    }
  }
  const read:Read={pending:true,stamp:reads.get(key)?.stamp};
  reads.set(key,read);
  return (headers?:Headers)=>{
    if(reads.get(key)!==read||windows.get(window)!==state)return;
    if(headers){
      const instance=headers.get('x-codex-state-instance'),raw=headers.get('x-codex-state-version');
      read.stamp=instance&&raw&&/^\d+$/.test(raw)&&Number.isSafeInteger(Number(raw))?{instance,version:Number(raw)}:null;
    }else if(read.stamp===undefined)read.stamp=null;
    read.pending=false;
    state.waiting.get(resource)?.();
  };
}

// Reconcile the first subscription snapshot with both halves of the directory read.
// Later invalidations immediately revoke existing data even while HTTP is in flight.
export function reconcileFirstRead(resource:SharedResource,login:number,instance:string,generation:number,invalidate:()=>void) {
  const state=readsFor(login);
  const check=()=>{
    const reads=resource==='sessions'?[...state.sessionPages.values()]
      :Object.entries(sharedEndpoints).filter(([,value])=>value===resource).map(([path])=>state.endpoints.get(path));
    const outdated=reads.some(read=>read?.stamp!==undefined&&(read.stamp===null
      ? generation>0 : read.stamp.instance!==instance||read.stamp.version<generation));
    if(!outdated&&reads.some(read=>read?.pending))return;
    state.waiting.delete(resource);
    const missing=resource==='sessions'?!state.sessionPages.has(''):reads.some(read=>!read);
    if(outdated||resource==='sessions'&&state.sessionOverflow||generation>0&&missing)invalidate();
  };
  state.waiting.set(resource,check);
  check();
}

export function cancelFirstRead(resource:SharedResource,login:number) {
  const state=windows.get(window);
  if(state?.login===login)state.waiting.delete(resource);
}
