export function findRoundTarget(timeline:HTMLElement|null,roundId:string,requestId?:string){
  const round=timeline?.querySelector<HTMLElement>('[data-turn-id="'+CSS.escape(roundId)+'"][tabindex="-1"]');
  const target=requestId?round?.querySelector<HTMLElement>('[data-request-id="'+CSS.escape(requestId)+'"]'):round;
  if(target?.getClientRects().length&&!target.closest('[inert]'))return target;
}

export function focusRoundTarget(target:HTMLElement){
  if(!target.classList.contains('notification-target')){
    target.classList.add('notification-target');
    target.addEventListener('blur',()=>target.classList.remove('notification-target'),{once:true});
  }
  target.scrollIntoView({block:'center'});
  target.focus({preventScroll:true});
}
