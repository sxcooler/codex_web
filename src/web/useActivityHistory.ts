import {useCallback,useEffect,useRef,useState} from 'react';
import {lastKnownActivity,orderedActivity,type ActivityHistory} from '../harness.ts';
import {api} from './api.ts';
import {observeViewer} from './viewer.ts';
import {daysFor,type Range} from './workbenchModel.ts';

const empty:ActivityHistory={rows:[],summaries:{},limited:false};
export function useActivityHistory(range:Range,summarize:boolean,revision:number|undefined,visibility=0){
  const days=daysFor(range);
  const key=days?String(days)+(summarize?'':'&summaries=0'):'';
  const [result,setResult]=useState<{key:string;visibility:number;data:ActivityHistory;failed?:boolean}>();
  const [refreshId,refresh]=useState(0);
  const [job,setJob]=useState<{id:string;failed?:boolean}>();
  const request=useRef<AbortController|null>(null);
  useEffect(()=>{
    setJob(undefined);
    return ()=>request.current?.abort();
  },[key,visibility]);
  useEffect(()=>{
    if(!key)return;
    let controller:AbortController|undefined,timer:number|undefined;
    const cancel=()=>{controller?.abort();clearTimeout(timer);};
    return observeViewer(()=>{
      cancel();
      const read=controller=new AbortController();
      timer=window.setTimeout(async()=>{
        try{
          const data:ActivityHistory=await api('/workbench/history?days='+key,undefined,AbortSignal.any([read.signal,AbortSignal.timeout(30_000)]));
          if(!Array.isArray(data.rows)||!data.summaries)throw Error();
          if(!read.signal.aborted)setResult({key,visibility,data:{...data,rows:data.rows.map(orderedActivity)}});
        }catch(error){
          const status=(error as {status?:number})?.status;
          const denied=status===401||status===403;
          if(!read.signal.aborted)setResult(previous=>{
            const saved=!denied&&previous?.key===key&&previous.visibility===visibility?previous.data:undefined;
            return {key,visibility,failed:true,data:saved?{...saved,rows:saved.rows.map(lastKnownActivity)}:empty};
          });
        }
      },120);
    },cancel);
  },[key,visibility,revision,refreshId]);
  const regenerate=useCallback(async(id:string)=>{
    if(!days||request.current&&!request.current.signal.aborted)return;
    const controller=request.current=new AbortController();
    setJob({id});
    try{
      await api('/workbench/summary',{projectId:id==='unassigned'?null:id,days},AbortSignal.any([controller.signal,AbortSignal.timeout(30_000)]));
      if(!controller.signal.aborted){setJob(undefined);refresh(n=>n+1);}
    }catch{if(!controller.signal.aborted)setJob({id,failed:true});}
    finally{if(request.current===controller)request.current=null;}
  },[days]);
  const current=result?.key===key&&result.visibility===visibility?result:undefined;
  return {data:current?.data??empty,loading:!!key&&!current,failed:current?.failed,job,regenerate,refresh:()=>refresh(n=>n+1)};
}
