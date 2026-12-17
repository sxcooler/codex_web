import {useEffect,useRef,useState,type RefObject} from 'react';
import type {NotificationTarget} from '../codex/notificationTarget.ts';
import type {ConversationTurn} from '../harness.ts';
import {msg,type UiText} from './i18n/text.ts';
import {observeViewer} from './viewer.ts';
import {findRoundTarget,focusRoundTarget} from './roundTarget.ts';

export type ActiveNotification=NotificationTarget&{token:number};

export function notificationRoundId(turns:ConversationTurn[]|undefined,target:NotificationTarget){
  return turns?.find(turn=>{
    const sameRound=target.roundId?turn.id===target.roundId:
      !!target.threadId&&turn.nativeSessionId===target.threadId&&(!target.turnId||turn.nativeTurnId===target.turnId);
    return sameRound&&(target.requestId
      ?turn.permission?.id===target.requestId||turn.pending?.some(request=>request.id===target.requestId)
      :!!(target.roundId||target.turnId));
  })?.id;
}

const delay=(milliseconds:number)=>new Promise<void>(resolve=>setTimeout(resolve,milliseconds));

export function useRoundNotification(target:ActiveNotification|undefined,timeline:RefObject<HTMLDivElement|null>,
  read:(target:ActiveNotification,signal:AbortSignal)=>Promise<string|undefined>,
  handled:(target:ActiveNotification)=>void,onLocate:()=>void){
  const callbacks=useRef({read,handled,onLocate});callbacks.current={read,handled,onLocate};
  const [notice,setNotice]=useState<UiText>('');
  useEffect(()=>{
    setNotice('');
    if(!target)return;
    let controller:AbortController|undefined,done=false;
    let element:HTMLElement|undefined,timer:ReturnType<typeof setTimeout>|undefined;
    const stop=()=>{controller?.abort();controller=undefined;};
    const unwatch=observeViewer(()=>{
      if(done)return;
      controller=new AbortController();
      const {signal}=controller;
      if(!target.roundId&&!target.turnId&&!target.requestId){done=true;callbacks.current.handled(target);return;}
      callbacks.current.onLocate();
      setNotice(msg('session.notification.locating'));
      void (async()=>{
        try{
          let id=await callbacks.current.read(target,signal);
          // A genuine native notification can reach the browser before the Web receipt commits.
          for(let attempt=0;!id&&target.threadId&&attempt<3;attempt++){
            await delay(250);signal.throwIfAborted();
            id=await callbacks.current.read(target,signal);
          }
          for(let attempt=0;id&&attempt<12;attempt++){
            await delay(25);signal.throwIfAborted();
            const focus=findRoundTarget(timeline.current,id,target.requestId);
            if(!focus)continue;
            element=focus;
            if(!target.requestId){
              const details=focus.querySelector<HTMLDetailsElement>(':scope > details.round-turn-meta');
              if(details)details.open=true;
            }
            focusRoundTarget(focus);
            setNotice('');timer=setTimeout(()=>focus.classList.remove('notification-target'),3000);
            return;
          }
          if(!signal.aborted)setNotice(msg(target.requestId?'session.notification.requestMissing':'session.notification.notFound'));
        }catch(error){if(!signal.aborted)setNotice(msg('session.notification.failed',error instanceof Error?error:String(error)));}
        finally{if(!signal.aborted){done=true;callbacks.current.handled(target);}}
      })();
    },stop);
    return()=>{unwatch();clearTimeout(timer);element?.classList.remove('notification-target');};
  },[target,timeline]);
  return notice;
}
