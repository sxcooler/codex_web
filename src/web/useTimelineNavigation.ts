import {useRef,type HTMLAttributes,type RefObject} from 'react';

export const atHistoryTop=(timeline:HTMLElement)=>timeline.scrollTop<=1;

function scrollsInsideTimeline(target:EventTarget,timeline:HTMLElement){
  if(!(target instanceof Element)||!timeline.contains(target))return true;
  for(let element:Element|null=target;element&&element!==timeline;element=element.parentElement){
    if(element.scrollHeight>element.clientHeight+1&&/^(auto|scroll|overlay)$/.test(getComputedStyle(element).overflowY))return true;
  }
  return false;
}

export function useTimelineNavigation(previousTop:RefObject<number>,up:(el:HTMLElement)=>void,home:(el:HTMLElement)=>void,down?:(el:HTMLElement)=>boolean):
  Pick<HTMLAttributes<HTMLDivElement>,'onFocusCapture'|'onWheel'|'onTouchStart'|'onTouchMove'|'onKeyDown'>{
  const touchStart=useRef<{x:number;y:number}|null>(null);
  const scroll=(el:HTMLElement,target:EventTarget,upward:boolean)=>{
    if(scrollsInsideTimeline(target,el))return;
    if(upward)up(el);else down?.(el);
  };
  return {
    onFocusCapture(event){
      // Focusing a message action can scroll it into view before the scroll event arrives.
      if(event.target!==event.currentTarget&&atHistoryTop(event.currentTarget))previousTop.current=event.currentTarget.scrollTop;
    },
    onWheel(event){
      if(!event.ctrlKey&&!event.shiftKey&&Math.abs(event.deltaY)>Math.abs(event.deltaX))scroll(event.currentTarget,event.target,event.deltaY<0);
    },
    onTouchStart(event){
      const touch=event.touches[0];touchStart.current=event.touches.length===1?{x:touch.clientX,y:touch.clientY}:null;
    },
    onTouchMove(event){
      const start=touchStart.current,touch=event.touches[0];
      if(!start||event.touches.length!==1)return;
      const delta=touch.clientY-start.y;
      if(Math.abs(delta)>Math.max(8,Math.abs(touch.clientX-start.x))){
        touchStart.current=null;scroll(event.currentTarget,event.target,delta>0);
      }
    },
    onKeyDown(event){
      if(event.target!==event.currentTarget||event.altKey||event.ctrlKey||event.metaKey)return;
      if(event.key==='Home'&&!event.shiftKey){
        event.preventDefault();if(!event.repeat)home(event.currentTarget);
      }else if(['PageUp','ArrowUp'].includes(event.key)||event.key===' '&&event.shiftKey){
        if(atHistoryTop(event.currentTarget))event.preventDefault();
        up(event.currentTarget);
      }else if((['End','PageDown','ArrowDown'].includes(event.key)||event.key===' '&&!event.shiftKey)&&down?.(event.currentTarget))event.preventDefault();
    },
  };
}
