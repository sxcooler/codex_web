import {useEffect,useState} from 'react';
import {isLastTaskSettings,type LastTaskSettings} from '../codex/last-task-settings.ts';
import {api,authenticationVersion} from './api.ts';
import {sharedStateEvent,type SharedStateChange} from './sharedState.ts';
import {whenViewerAvailable} from './viewer.ts';

export function useLastTaskSettings() {
  const [snapshot,setSnapshot]=useState<LastTaskSettings>();
  const [unavailable,setUnavailable]=useState(false);
  useEffect(()=>{
    const login=authenticationVersion();
    const controller=new AbortController();
    let revision=-1;
    const accept=(data:LastTaskSettings)=>{
      if(data.revision<revision)return;
      if(data.revision>revision){
        revision=data.revision;
        setSnapshot(data);
      }
      setUnavailable(false);
    };
    const read=()=>{
      void api('/last-task-settings',undefined,AbortSignal.any([controller.signal,AbortSignal.timeout(15_000)])).then(data=>{
        if(controller.signal.aborted||login!==authenticationVersion())return;
        if(isLastTaskSettings(data))accept(data);
        else if(revision<0)setUnavailable(true);
      }).catch(()=>{if(!controller.signal.aborted&&login===authenticationVersion()&&revision<0)setUnavailable(true);});
    };
    const unwatch=whenViewerAvailable(read);
    const changed=(event:Event)=>{
      if(login!==authenticationVersion())return;
      const {kind,value}=(event as CustomEvent<SharedStateChange>).detail;
      if(kind==='shared-state-reset'){controller.abort();revision=-1;setSnapshot(undefined);setUnavailable(true);return;}
      if(kind==='last-task-settings'&&isLastTaskSettings(value))accept(value);
    };
    window.addEventListener(sharedStateEvent,changed);
    return ()=>{unwatch();controller.abort();window.removeEventListener(sharedStateEvent,changed);};
  },[]);
  return {lastUsed:snapshot?.lastUsed,unavailable};
}
