let pageHidden=false,offline=false;
const trackTransport=(event:Event)=>{if(event.type==='pagehide')pageHidden=true;if(event.type==='pageshow')pageHidden=false;if(event.type==='offline')offline=true;if(event.type==='online')offline=false;};
for(const event of ['pagehide','pageshow','offline','online'])window.addEventListener(event,trackTransport);
export const viewerAvailable=()=>!pageHidden&&!offline&&document.visibilityState==='visible'&&navigator.onLine!==false;
function onViewerChange(update:()=>void){
  const events=['pagehide','pageshow','online','offline'];
  for(const event of events)window.addEventListener(event,update);
  document.addEventListener('visibilitychange',update);
  return ()=>{
    for(const event of events)window.removeEventListener(event,update);
    document.removeEventListener('visibilitychange',update);
  };
}

// Initial loads may be deferred for a tab opened in the background.
export function whenViewerAvailable(read:()=>void){
  if(viewerAvailable()){read();return ()=>{};}
  const stop=onViewerChange(()=>{if(viewerAvailable()){stop();read();}});
  return stop;
}

export function observeViewer(resume:(initial:boolean)=>void,pause:()=>void=()=>{}){
  let active=false,first=true;
  const update=()=>{
    const next=viewerAvailable();
    if(next===active)return;
    active=next;
    if(active){const initial=first;first=false;resume(initial);}
    else pause();
  };
  const stop=onViewerChange(update);
  update();
  return ()=>{stop();pause();};
}
