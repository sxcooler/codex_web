export type PanelTab='files'|'history';
type Reading={collapsed:boolean;listScroll:number;contentScroll:number};
type FileVisit={path:string;fragment:string;mode:'preview'|'source';contentScroll:number};
export type PanelState={tab:PanelTab;files:{directory:string;back:FileVisit[];forward:FileVisit[];recent:string[]}&FileVisit&Reading;history:{repository:string;ref:string;commit:string;parent:string;path:string;scroll:number;listScroll:number;pages:number;listCollapsed:boolean;filesCollapsed:boolean;filesScroll:number;uncommitted:boolean;changes:{staged:boolean;path:string;split:boolean}&Reading}};
export type StorageLike=Pick<Storage,'getItem'|'setItem'>;
// ponytail: panel responses are refetchable; keep 20 recent entries unless measured navigation needs more.
export function cacheEntry<T>(cache:Record<string,T>,entryKey:string,value:T,limit=20):Record<string,T>{const next={...cache};delete next[entryKey];next[entryKey]=value;for(const key of Object.keys(next).slice(0,-limit))delete next[key];return next;}
export const initialGitChanges=():PanelState['history']['changes']=>({collapsed:false,staged:false,path:'',split:false,listScroll:0,contentScroll:0});
const initial=():PanelState=>({tab:'history',files:{collapsed:false,directory:'',path:'',fragment:'',back:[],forward:[],recent:[],mode:'preview',listScroll:0,contentScroll:0},history:{repository:'',listCollapsed:false,filesCollapsed:false,filesScroll:0,ref:'HEAD',commit:'',parent:'',path:'',scroll:0,listScroll:0,pages:1,uncommitted:false,changes:initialGitChanges()}});
const key=(projectId:string)=>'codex.project-panel.'+projectId;
const string=(value:unknown,fallback='')=>typeof value==='string'?value:fallback;
const number=(value:unknown)=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:0;
const reading=(value:any):Reading=>({collapsed:value?.collapsed===true,listScroll:number(value?.listScroll),contentScroll:number(value?.contentScroll)});
const fileVisit=(value:any):FileVisit=>({path:string(value?.path),fragment:string(value?.fragment),mode:value?.mode==='source'?'source':'preview',contentScroll:number(value?.contentScroll)});
const visits=(value:any):FileVisit[]=>Array.isArray(value)?value.map(fileVisit).filter(visit=>visit.path).slice(-20):[];
const recentFiles=(value:any,path:string):string[]=>[...new Set([path,...(Array.isArray(value)?value:[])].filter((path):path is string=>typeof path==='string'&&!!path))].slice(0,20);
export function loadPanelState(storage:StorageLike,projectId:string):PanelState{
 try{
  const value=JSON.parse(storage.getItem(key(projectId))??'null');
  if(!value||!['changes','files','history'].includes(value.tab))return initial();
  const legacyChanges=value.tab==='changes',savedHistory=value.history;
  const history=legacyChanges&&savedHistory?.repository
   ?{listCollapsed:savedHistory.listCollapsed,filesCollapsed:savedHistory.filesCollapsed}
   :savedHistory;
  const changes=legacyChanges?value.changes:history?.changes??(!history?.repository?value.changes:undefined);
  return {
   tab:legacyChanges?'history':value.tab,
   files:{directory:string(value.files?.directory),...fileVisit(value.files),back:visits(value.files?.back),forward:visits(value.files?.forward),recent:recentFiles(value.files?.recent,string(value.files?.path)),...reading(value.files)},
   history:{
    repository:string(history?.repository),listCollapsed:history?.listCollapsed===true,filesCollapsed:history?.filesCollapsed===true,filesScroll:number(history?.filesScroll),
    ref:string(history?.ref,'HEAD'),commit:string(history?.commit),parent:string(history?.parent),path:string(history?.path),scroll:number(history?.scroll),listScroll:number(history?.listScroll),
    pages:Number.isInteger(history?.pages)&&history.pages>=1&&history.pages<=100?history.pages:1,
    uncommitted:legacyChanges||history?.uncommitted===true,
    changes:{staged:changes?.staged===true,path:string(changes?.path),split:changes?.split===true,...reading(changes)}
   }
  };
 }catch{return initial();}
}
export function savePanelState(storage:StorageLike,projectId:string,state:PanelState){try{storage.setItem(key(projectId),JSON.stringify(state));}catch{}}

export function openPanelFile(state:PanelState,path:string,fragment='',direction?:'back'|'forward'):PanelState{
 const files=state.files,here={...fileVisit(files),path:files.path||files.recent[0]||''};
 const target=direction?files[direction].at(-1):{path,fragment,mode:'preview' as const,contentScroll:0};
 if(!target?.path)return state;
 const changed=here.path!==target.path;
 // ponytail: retain 20 file visits per direction; increase only if longer browsing sessions need it.
 const push=(stack:FileVisit[])=>here.path?[...stack,here].slice(-20):stack;
 const back=direction==='back'?files.back.slice(0,-1):direction==='forward'||changed?push(files.back):files.back;
 const forward=direction==='forward'?files.forward.slice(0,-1):direction==='back'?push(files.forward):changed?[]:files.forward;
 return {...state,tab:'files',files:{...files,...target,directory:target.path.split('/').slice(0,-1).join('/'),back,forward,recent:recentFiles(files.recent,target.path),listScroll:0}};
}
