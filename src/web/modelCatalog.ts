import {useEffect,useState,useSyncExternalStore} from 'react';
import type {ModelCatalog} from '../codex/model-catalog.ts';
import {api,type Json,type ReadMode} from './api.ts';
import {msg,type UiText} from './i18n/text.ts';
import {sharedStateEvent,type SharedStateChange} from './sharedState.ts';
import {whenViewerAvailable} from './viewer.ts';

type Catalog=Partial<ModelCatalog>&{data:Json[]};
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
