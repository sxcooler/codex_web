import {useEffect,useRef,useState} from 'react';
import type {ActivityFrame,ActivityRow} from '../harness.ts';
import {authenticationVersion} from './api.ts';
import {forwardSharedState} from './sharedState.ts';
import {observeViewer,viewerAvailable} from './viewer.ts';

type Feed={
  rows:Map<string,ActivityRow>;at?:number;summaryRevision?:number;visibilityRevision?:number;limited?:boolean;nativeOffline?:boolean;status:'loading'|'online'|'offline';
};

export function useActivity(){
  const [feed,setFeed]=useState<Feed>({rows:new Map(),status:'loading'});
  const [now,setNow]=useState(Date.now);
  const refresh=useRef(()=>{});
  useEffect(()=>{
    const login=authenticationVersion();
    let disposed=false,stop:(()=>void)|undefined,timer:number|undefined;
    function connect(){
      if(disposed||!viewerAvailable()||login!==authenticationVersion())return;
      stop?.();
      setFeed(previous=>({...previous,status:'loading'}));
      const stream=new EventSource('/api/state/events?activity=1');
      const detach=forwardSharedState(stream,connect);
      // The server resolves project membership at subscription time.
      let catalogTimer:number|undefined;
      stream.addEventListener('project-catalog-invalidated',()=>{
        clearTimeout(catalogTimer);
        catalogTimer=window.setTimeout(connect,300);
      });
      let version:number|undefined,active=true;
      const current=()=>active&&login===authenticationVersion()&&!disposed;
      const offline=()=>{if(current())setFeed(previous=>({...previous,status:'offline'}));};
      const timeout=window.setTimeout(offline,10_000);
      const update=(event:MessageEvent)=>{
        if(!current())return;
        let frame:ActivityFrame;
        try{frame=JSON.parse(event.data);}catch{offline();return;}
        if(!Number.isSafeInteger(frame?.version)||!Number.isFinite(frame.at)||!Array.isArray(frame.rows)||
          !Array.isArray(frame.removed)||frame.rows.some(row=>!row?.id||!Array.isArray(row.events)||!row.events.length)){
          offline();return;
        }
        if(!frame.reset&&(version===undefined||frame.version!==version+1)){connect();return;}
        clearTimeout(timeout);
        version=frame.version;
        setFeed(previous=>{
          const rows=frame.reset?new Map<string,ActivityRow>():new Map(previous.rows);
          for(const id of frame.removed)rows.delete(id);
          for(const row of frame.rows)rows.set(row.id,row);
          return {rows,at:frame.at,summaryRevision:frame.summaryRevision,visibilityRevision:frame.visibilityRevision,
            limited:frame.limited,nativeOffline:frame.nativeOffline,status:'online'};
        });
        if(frame.reset)setNow(Date.now());
      };
      stream.addEventListener('activity',update);
      stream.addEventListener('error',offline);
      stop=()=>{active=false;clearTimeout(timeout);clearTimeout(catalogTimer);detach();stream.close();};
    }
    refresh.current=connect;
    const unwatch=observeViewer(()=>{
      connect();timer=window.setInterval(()=>setNow(Date.now()),15_000);
    },()=>{stop?.();clearInterval(timer);if(!disposed)setFeed(previous=>({...previous,status:'offline'}));});
    return ()=>{disposed=true;unwatch();};
  },[]);
  return {feed,refresh:()=>refresh.current(),now};
}
