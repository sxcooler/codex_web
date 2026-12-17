import {useCallback,useEffect,useLayoutEffect,useMemo,useState,useSyncExternalStore} from 'react';
import type {ModelCatalog} from '../codex/model-catalog.ts';
import {api,authenticationVersion,type Json,type ReadMode} from './api.ts';
import {msg,type UiText} from './i18n/text.ts';
import {sharedStateEvent,type SharedStateChange} from './sharedState.ts';
import {observeViewer,viewerAvailable,whenViewerAvailable} from './viewer.ts';

type Catalog=Partial<ModelCatalog>&{data:Json[]};
type CatalogRead<T>={catalog?:T;error?:boolean;until?:number;loading?:boolean;verifying?:boolean};
const catalogLifetime=5*60_000;

export function useCatalogReads<T>(scope:string){
 const login=authenticationVersion();
 const owner=useMemo(()=>({reads:new Map<string,AbortController>(),results:new Map<string,CatalogRead<T>>()}),[scope,login]);
 const [,render]=useState(0);
 const update=useCallback(()=>render(version=>version+1),[]);
 useLayoutEffect(()=>{
  let mounted=true;
  const stop=observeViewer(()=>{},()=>{
   if(!owner.reads.size)return;
   for(const [path,request] of owner.reads){
    request.abort();
    owner.results.set(path,{catalog:owner.results.get(path)?.catalog});
   }
   owner.reads.clear();
   if(mounted)update();
  });
  return()=>{mounted=false;stop();};
 },[owner,update]);
 const load=useCallback((path:string,read:(signal:AbortSignal)=>Promise<T|undefined>,force=false,verifying=false)=>{
  if(!viewerAvailable()||login!==authenticationVersion()||owner.reads.has(path))return;
  const previous=owner.results.get(path);
  if(!force&&previous?.until&&previous.until>Date.now())return;
  const request=new AbortController();
  owner.reads.set(path,request);
  owner.results.set(path,{catalog:previous?.catalog,loading:true,verifying});
  update();
  const settle=(catalog?:T)=>{
   if(request.signal.aborted||owner.reads.get(path)!==request)return;
   owner.reads.delete(path);
   if(login!==authenticationVersion())return;
   owner.results.set(path,catalog?{catalog,until:Date.now()+catalogLifetime}:{catalog:previous?.catalog,error:true});
   update();
  };
  void read(AbortSignal.any([request.signal,AbortSignal.timeout(30_000)])).then(settle,()=>settle());
 },[login,owner,update]);
 const invalidate=(path:string)=>{
  owner.reads.get(path)?.abort();
  owner.reads.delete(path);
  if(owner.results.delete(path))update();
 };
 return {results:owner.results,load,invalidate};
}
let catalog:Catalog|undefined,authGeneration=0;
const listeners=new Set<()=>void>();
const subscribe=(listener:()=>void)=>{listeners.add(listener);return()=>{listeners.delete(listener);};};
const snapshot=()=>catalog;
function update(value:Catalog|undefined){catalog=value;for(const listener of listeners)listener();}

function accept(value:Json,request?:{before:Catalog|undefined}){
 const data=value?.data??value?.models;
 if(!Array.isArray(data)||value.deferred)return;
 const same=typeof value.instance==='string'&&value.instance===catalog?.instance&&Number.isSafeInteger(value.revision)&&Number.isSafeInteger(catalog?.revision);
 if(same){if(value.revision<catalog!.revision!)return;if(value.revision===catalog!.revision)return catalog;}
 else if(request&&catalog!==request.before)return;
 const next={...value,data} as Catalog;update(next);return next;
}

window.addEventListener(sharedStateEvent,event=>{
 const {kind,value}=(event as CustomEvent<SharedStateChange>).detail;
 if(kind==='models')accept(value);
 if(kind==='shared-state-reset')clearModelCatalog();
});
export function clearModelCatalog(){authGeneration++;if(catalog)update(undefined);}
window.addEventListener('auth-lost',clearModelCatalog);

export async function readModelCatalog(refresh=false,mode:ReadMode='foreground',signal?:AbortSignal){
 const before=catalog,generation=authGeneration;
 try{
  const value=await api(refresh?'/models?refresh=true':'/models',undefined,signal,mode);
  return !signal?.aborted&&generation===authGeneration?accept(value,{before}):undefined;
 }catch(error){if(!signal?.aborted&&generation===authGeneration&&before===catalog)throw error;}
}

export function modelCatalogNotice(value:Catalog|undefined):UiText{
 if(value?.error?.code==='RUNTIME_MODEL_PROVIDER_RESTART')return msg('session.models.providerChanged');
 if(value?.stale)return msg('session.models.stale');
 if(value?.error)return msg('session.models.unavailable');
 return '';
}

export function useModelCatalog(readOnView=true){
 const value=useSyncExternalStore(subscribe,snapshot);
 const [failure,setFailure]=useState<{before:Catalog|undefined;error:UiText}>();
 useEffect(()=>{
  if(!readOnView)return;
  const controller=new AbortController();
  const stop=whenViewerAvailable(()=>{
   const before=catalog;
   void readModelCatalog(false,'foreground',controller.signal).then(result=>{if(result)setFailure(undefined);}).catch(error=>setFailure({before,error}));
  });
  return ()=>{stop();controller.abort();};
 },[readOnView]);
 return {value,notice:modelCatalogNotice(value)||(failure&&failure.before===value?msg(value?'session.models.failed':'session.options.failed',failure.error):'')};
}

export function useDemandModelCatalog(scope:string,enabled=true){
 const {value,notice}=useModelCatalog(false);
 const {results,load}=useCatalogReads<Catalog>(scope);
 const state=results.get('/models');
 const [refreshed,setRefreshed]=useState<Catalog>();
 useEffect(()=>{
  if(!refreshed)return;
  const timer=setTimeout(()=>setRefreshed(undefined),5000);
  return()=>clearTimeout(timer);
 },[refreshed]);
 const read=async(refresh:boolean,signal:AbortSignal)=>{
  const before=catalog,accepted=await readModelCatalog(refresh,'foreground',signal);
  if(signal.aborted)return;
  if(accepted&&!accepted.error&&!accepted.stale){
   if(refresh)setRefreshed(accepted);
   return accepted;
  }
  if(!accepted&&catalog!==before&&catalog?.source?.readAt&&!catalog.error)return catalog;
 };
 const open=()=>{if(enabled)load('/models',signal=>read(false,signal),!!state?.catalog&&!value?.source?.readAt&&state.catalog!==value);};
 const retry=()=>{if(enabled){setRefreshed(undefined);load('/models',signal=>read(true,signal),true);}};
 return {value,notice:notice||(state?.error?msg('session.models.unavailable'):''),open,retry,loading:!!state?.loading,
  refreshed:!!value&&refreshed===value};
}
