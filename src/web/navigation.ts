type NavigationGuard=((proceed:()=>void)=>void)|null;
let guard:NavigationGuard=null;
let fallback:NavigationGuard=null;
let position=typeof history.state?.settingsPosition==='number'?history.state.settingsPosition:0;
history.replaceState({...history.state,settingsPosition:position},'');
let restoring=false,approved=false;
export function setNavigationGuard(next:NavigationGuard){guard=next;return()=>{if(guard===next)guard=null;};}
export function setNavigationFallback(next:NavigationGuard){fallback=next;return()=>{if(fallback===next)fallback=null;};}
export function requestLeave(proceed:()=>void){const check=guard??fallback;if(check)check(proceed);else proceed();}
window.addEventListener('popstate',event=>{
  if(restoring){restoring=false;event.stopImmediatePropagation();return;}
  const next=history.state?.settingsPosition;
  if(typeof next!=='number')return;
  const check=guard??fallback;
  if(check&&!approved&&next!==position){
    event.stopImmediatePropagation();const delta=next-position;restoring=true;history.go(-delta);
    check(()=>{approved=true;history.go(delta);});return;
  }
  approved=false;position=next;
},{capture:true});
export function navigate(path:string,replace=false){
  const proceed=()=>{if(!replace)position++;history[replace?'replaceState':'pushState']({...history.state,settingsPosition:position},'',path);window.dispatchEvent(new PopStateEvent('popstate'));};
  if(path!==location.pathname+location.search)requestLeave(proceed);else proceed();
}
