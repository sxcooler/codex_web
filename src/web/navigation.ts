type NavigationGuard=((proceed:()=>void)=>void)|null;
let guard:NavigationGuard=null;
let fallback:NavigationGuard=null;
let position=typeof history.state?.settingsPosition==='number'?history.state.settingsPosition:0;
history.replaceState({...history.state,settingsPosition:position},'');
let restoring=false,approved=false;
// Keep the address of the board while giving a dialog its own Back entry. Only
// local task routes can be presented this way. Direct links remain full pages.
const taskPath=(path:string)=>/^\/(?:new(?:\?|$)|(?:sessions|conversations|agent-conversations)\/[^/?#]+(?:\?|$))/.test(path);
export function dialogPath():string|undefined{
  const path=history.state?.workbenchDialog;
  return ['/','/workbench','/harness'].includes(location.pathname)&&typeof path==='string'&&taskPath(path)?path:undefined;
}
export const pageUrl=()=>new URL(dialogPath()??location.href,location.origin);
export function replacePage(path:string){
  if(dialogPath())history.replaceState({...history.state,workbenchDialog:path},'');
  else history.replaceState(history.state,'',path);
}
let opener:HTMLElement|undefined;
export function restoreWorkbenchFocus(){
  if(dialogPath())return;
  const target=opener?.isConnected&&opener.getClientRects().length?opener:document.querySelector<HTMLElement>('.activity-scroll');
  opener=undefined;
  target?.focus({preventScroll:true});
}
export function openWorkbenchTask(path:string){
  if(!taskPath(path))return;
  const trigger=document.activeElement;
  requestLeave(()=>{
    opener=trigger instanceof HTMLElement?trigger:undefined;
    history.pushState({...history.state,settingsPosition:++position,workbenchDialog:path},'');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
}
export function setNavigationGuard(next:NavigationGuard){guard=next;return()=>{if(guard===next)guard=null;};}
export function setNavigationFallback(next:NavigationGuard){fallback=next;return()=>{if(fallback===next)fallback=null;};}
export function requestLeave(proceed:()=>void){const check=guard??fallback;if(check)check(proceed);else proceed();}
window.addEventListener('popstate',event=>{
  if(restoring){restoring=false;event.stopImmediatePropagation();return;}
  const next=history.state?.settingsPosition;
  if(typeof next!=='number')return;
  // Browser Back should dismiss a preview, help or a drawer before the task.
  if(next<position&&!approved&&document.querySelector('.wb-dialog')){
    const top=[...document.querySelectorAll<HTMLDialogElement>('dialog:modal')].at(-1);
    const drawer=document.querySelector<HTMLButtonElement>('.wb-dialog .drawer-backdrop');
    if(top||drawer){
      event.stopImmediatePropagation();restoring=true;history.go(position-next);
      if(top){
        if(typeof top.requestClose==='function')top.requestClose();
        else if(top.dispatchEvent(new Event('cancel',{cancelable:true})))top.close();
      }else drawer?.click();
      return;
    }
  }
  const check=guard??fallback;
  if(check&&!approved&&next!==position){
    event.stopImmediatePropagation();const delta=next-position;restoring=true;history.go(-delta);
    check(()=>{approved=true;history.go(delta);});return;
  }
  approved=false;position=next;
},{capture:true});
export function navigate(path:string,replace=false){
  if(dialogPath()&&path==='/'){history.back();return;}
  const proceed=()=>{
    if(dialogPath()&&taskPath(path))replacePage(path);
    else {
      if(!replace)position++;
      history[replace?'replaceState':'pushState']({...history.state,workbenchDialog:undefined,settingsPosition:position},'',path);
    }
    window.dispatchEvent(new PopStateEvent('popstate'));
  };
  if(path!==location.pathname+location.search)requestLeave(proceed);else proceed();
}
