import {useEffect,useLayoutEffect,useRef,useState,type ReactNode,type MouseEvent,type PointerEvent} from 'react';
import {createPortal} from 'react-dom';
import {Maximize2,Minimize2,Users,X} from 'lucide-react';
import type {ActivitySubagent} from '../harness.ts';
import {useLocale} from './i18n/LocaleProvider.tsx';
import {PaneLayout} from './PaneLayout.tsx';
import {dialogPath,restoreWorkbenchFocus} from './navigation.ts';

type Props={children:ReactNode;viewKey?:string;creating:boolean;agents?:ActivitySubagent[];nativeUsage:boolean};
function closeTask(){
  if(dialogPath())history.back();
}

function isBackdrop(event:MouseEvent<HTMLElement>){
  const layer=event.currentTarget;
  if(event.target!==layer)return false;
  // A native dialog receives its own ::backdrop events, including their viewport coordinates.
  if(layer instanceof HTMLDialogElement){
    const rect=layer.getBoundingClientRect();
    return event.clientX<rect.left||event.clientX>=rect.right||event.clientY<rect.top||event.clientY>=rect.bottom;
  }
  return document.elementFromPoint(event.clientX,event.clientY)===layer;
}

export function useBackdropDismiss(close:()=>void){
  const pressed=useRef(false);
  return {
    onPointerDown(event:PointerEvent<HTMLElement>){
      pressed.current=event.isPrimary&&event.button===0&&isBackdrop(event)&&!document.querySelector(':popover-open');
    },
    onPointerCancel(){pressed.current=false;},
    onClick(event:MouseEvent<HTMLElement>){
      const dismiss=pressed.current&&isBackdrop(event);
      pressed.current=false;
      if(dismiss)close();
    },
  };
}

// Both conversation renderers focus the pending request. Keep that request in
// view when the reading area resizes, unless the reader has scrolled away.
function followFocusedRequest(dialog:HTMLElement){
  let release=()=>{};
  const focus=(event:FocusEvent)=>{
    release();
    const target=event.target;
    if(!(target instanceof HTMLElement))return;
    const request=target.closest<HTMLElement>('[data-request-id]'),timeline=request?.closest<HTMLElement>('.timeline');
    if(!request||!timeline)return;
    let width=timeline.clientWidth,height=timeline.clientHeight;
    const scrolled=()=>{
      if(width!==timeline.clientWidth||height!==timeline.clientHeight)return;
      const area=timeline.getBoundingClientRect(),item=request.getBoundingClientRect();
      if(item.bottom<=area.top||item.top>=area.bottom)release();
    };
    const observer=new ResizeObserver(()=>{
      if(document.activeElement!==target||!request.isConnected)return;
      if(width===timeline.clientWidth&&height===timeline.clientHeight)return;
      width=timeline.clientWidth;height=timeline.clientHeight;
      const anchor=request.offsetHeight<=height?request:target===request?request.querySelector('button,input,textarea,select')??target:target;
      anchor.scrollIntoView({block:'nearest'});
    });
    observer.observe(timeline);
    timeline.addEventListener('scroll',scrolled);
    release=()=>{observer.disconnect();timeline.removeEventListener('scroll',scrolled);release=()=>{};};
  };
  dialog.addEventListener('focusin',focus);
  return ()=>{release();dialog.removeEventListener('focusin',focus);};
}

export function WorkbenchDialog({children,viewKey,creating,agents,nativeUsage}:Props){
  const {t}=useLocale();
  const root=useRef<HTMLDivElement>(null),childDialog=useRef<HTMLDialogElement>(null);
  const dismiss=useBackdropDismiss(closeTask);
  const dismissChildren=useBackdropDismiss(()=>childDialog.current?.close());
  const [maximized,maximize]=useState(false);
  const sizeLabel=t(maximized?'activity.restore':'activity.max');
  useLayoutEffect(()=>{
    const dialog=root.current!;
    dialog.focus({preventScroll:true});
    const stop=followFocusedRequest(dialog);
    return ()=>{stop();requestAnimationFrame(restoreWorkbenchFocus);};
  },[]);
  useEffect(()=>{
    const keydown=(event:KeyboardEvent)=>{
      const node=root.current;
      if(!node||event.defaultPrevented||event.isComposing||document.querySelector('dialog:modal')||
        node.querySelector('.shell:not([data-drawer=""])')||document.querySelector(':popover-open'))return;
      if(event.key==='Escape'){
        event.preventDefault();closeTask();
      }else if(event.key==='Tab'){
        const focusable=[...node.querySelectorAll<HTMLElement>('button,a[href],input,select,textarea,summary,[tabindex="0"],[contenteditable=true]')]
          .filter(el=>el.tabIndex>=0&&!el.matches(':disabled')&&!el.closest('[inert]')&&el.getClientRects().length>0);
        const first=focusable[0],last=focusable.at(-1);
        if(event.shiftKey?(document.activeElement===first||document.activeElement===node):document.activeElement===last){
          event.preventDefault();(event.shiftKey?last:first)?.focus();
        }
      }
    };
    window.addEventListener('keydown',keydown);
    return ()=>window.removeEventListener('keydown',keydown);
  },[]);
  const controls=<>
    {!!agents?.length&&<button type="button" className="quiet wb-child" aria-label={t('activity.children',agents.length)} title={t('activity.subagents')} onClick={()=>childDialog.current?.showModal()}>
      <Users size={16}/>{agents.length}
    </button>}
    <button type="button" className="quiet wb-max" title={sizeLabel} aria-label={sizeLabel} onClick={()=>maximize(value=>!value)}>
      {maximized?<Minimize2 size={17}/>:<Maximize2 size={17}/>}
    </button>
    <button type="button" className="quiet wb-close" title={t('activity.close')} aria-label={t('activity.close')} onClick={closeTask}><X size={19}/></button>
  </>;
  return createPortal(<div className="wb-backdrop" {...dismiss}>
    <div className="wb-dialog" data-max={maximized} data-new={creating} ref={root} role="dialog" tabIndex={-1} aria-modal="true" aria-label={t(creating?'activity.start':'activity.conversation')}>
      <PaneLayout area="dialog" nativeUsage={nativeUsage} viewKey={viewKey} className="shell" controls={controls}>{children}</PaneLayout>
      <dialog className="wb-sheet" ref={childDialog} aria-label={t('activity.subagents')} {...dismissChildren}>
        <header><h2>{t('activity.subagents')}</h2><button className="quiet" aria-label={t('common.close')} onClick={()=>childDialog.current?.close()}><X size={18}/></button></header>
        {agents?.map(agent=><p key={agent.id}><strong>{agent.title||agent.id.slice(-6)}</strong><br/>
          {agent.kind?t(`activity.event.${agent.kind}`):t(`activity.${agent.state}`)}{agent.label?' · '+agent.label:''}
          <time className="muted small"> · {new Date(agent.updatedAt).toLocaleTimeString()}</time></p>)}
        {!agents?.length&&<p>{t('activity.empty')}</p>}
      </dialog>
    </div>
  </div>,document.body);
}
