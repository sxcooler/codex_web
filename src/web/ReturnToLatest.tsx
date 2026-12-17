import type {RefObject} from 'react';
import {useLocale} from './i18n/LocaleProvider.tsx';

export const awayFromLatest=(timeline:HTMLElement)=>timeline.scrollHeight-timeline.clientHeight-timeline.scrollTop>24;

export function ReturnToLatest({timeline,onReturn}:{
  timeline:RefObject<HTMLDivElement|null>;onReturn:(timeline:HTMLDivElement)=>void;
}){
  const {t}=useLocale(),label=t('session.history.latest');
  return <button type="button" className="timeline-return" aria-label={label} title={label} onClick={event=>{
    const el=timeline.current;
    if(!el)return;
    if(event.currentTarget===document.activeElement)el.focus({preventScroll:true});
    onReturn(el);
  }}>
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 5v14m-6-6 6 6 6-6"/>
    </svg>
  </button>;
}
