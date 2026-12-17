import {useEffect,useLayoutEffect,useRef,useState,type CSSProperties,type ReactNode,type RefObject,type UIEventHandler} from 'react';
import {authenticationVersion} from './api.ts';
import {useConversationScope} from './conversationScope.ts';
import {useLocale} from './i18n/LocaleProvider.tsx';
import type {UiText} from './i18n/text.ts';
import {moveFileTreeFocus} from './fileTreeNavigation.ts';

const fileNameOrder=new Intl.Collator('zh-CN',{numeric:true,sensitivity:'base'});
function compareFileEntries(a:{type:string;path:string},b:{type:string;path:string}){
  return Number(b.type==='directory')-Number(a.type==='directory')||fileNameOrder.compare(a.path,b.path);
}

type Entry={path:string;type:'directory'|'file'};
type Listing={entries:Entry[];error?:UiText};
type Row={entry:Entry;level:number;position:number;count:number};
type Message={directory:string;listing?:Listing};
const parent=(path:string)=>path.slice(0,Math.max(0,path.lastIndexOf('/')));
const name=(path:string)=>path.slice(path.lastIndexOf('/')+1);

function directoriesAbove(path:string){
  const parts=path.split('/');
  return parts.map((_,index)=>parts.slice(0,index).join('/'));
}

type TreeProps={
  fileBase:string;selected:string;active:boolean;revision:string;treeRef:RefObject<HTMLDivElement|null>;
  id?:string;directory?:string;onOpen:(path:string)=>void;onDirectory?:(path:string)=>void;
  actions?:(entry:Entry)=>ReactNode;onFocusFallback?:()=>void;onBusy?:(busy:boolean)=>void;
  onScroll?:UIEventHandler<HTMLDivElement>;savedScroll?:()=>number;
};

export function ProjectFileTree({fileBase,selected,active,revision,treeRef,id,directory,onOpen,onDirectory,actions,onFocusFallback,onBusy,onScroll,savedScroll}:TreeProps){
  const {api}=useConversationScope(),{t,text}=useLocale();
  const reveal=directory===undefined?selected:directory+'/';
  const [expanded,setExpanded]=useState(()=>new Set(directoriesAbove(reveal)));
  const [listings,setListings]=useState(()=>new Map<string,Listing>());
  const requests=useRef(new Map<string,{controller:AbortController;pending:boolean}>());
  const focusBeforeUpdate=useRef<HTMLElement|null>(null);
  const [focused,setFocused]=useState(selected);

  useLayoutEffect(()=>{
    setExpanded(current=>new Set([...current,...directoriesAbove(reveal)]));
  },[reveal]);
  useLayoutEffect(()=>{setFocused(selected);},[selected]);
  useLayoutEffect(()=>{
    const reads=requests.current;
    return()=>{for(const {controller,pending} of reads.values())if(pending)controller.abort();reads.clear();onBusy?.(false);};
  },[active,revision,onBusy]);

  const read=(directory:string,retry=false)=>{
    const previous=requests.current.get(directory);
    if(previous&&(!retry||previous.pending))return;
    // Retain the attempt until the next refresh, even if the result is waiting to render.
    const controller=new AbortController(),request={controller,pending:true},login=authenticationVersion();
    requests.current.set(directory,request);
    onBusy?.(true);
    const record=(entries?:Entry[],error?:UiText)=>{
      if(controller.signal.aborted||requests.current.get(directory)!==request||authenticationVersion()!==login)return;
      const activeItem=document.activeElement?.closest<HTMLElement>('[data-path]');
      if(activeItem&&treeRef.current?.contains(activeItem))focusBeforeUpdate.current=activeItem;
      setListings(cache=>new Map(cache).set(directory,{entries:entries??cache.get(directory)?.entries??[],error}));
    };
    void api(fileBase+'?directory='+encodeURIComponent(directory),undefined,AbortSignal.any([controller.signal,AbortSignal.timeout(30_000)]))
      .then(result=>record(result.files.filter((entry:any):entry is Entry=>typeof entry?.path==='string'&&entry.path.length>0&&parent(entry.path)===directory&&['directory','file'].includes(entry.type)).sort(compareFileEntries)))
      .catch(error=>record(undefined,error))
      .finally(()=>{
        request.pending=false;
        if(requests.current.get(directory)===request)onBusy?.([...requests.current.values()].some(read=>read.pending));
      });
  };

  const items:(Row|Message)[]=[],visibleDirectories:string[]=[];
  const collect=(directory:string,level:number)=>{
    visibleDirectories.push(directory);
    const listing=listings.get(directory);
    const visibleEntries=listing?.entries??[];
    if(!listing||listing.error||!visibleEntries.length)items.push({directory,listing});
    for(const [index,entry] of visibleEntries.entries()){
      items.push({entry,level,position:index+1,count:visibleEntries.length});
      if(entry.type==='directory'&&expanded.has(entry.path))collect(entry.path,level+1);
    }
  };
  collect('',1);
  const rows=items.filter((item):item is Row=>'entry' in item);
  const activePath=rows.some(({entry})=>entry.path===focused)?focused:rows[0]?.entry.path;
  useEffect(()=>{
    if(!active)return;
    const visible=new Set(visibleDirectories);
    for(const [path,request] of requests.current){
      if(!request.pending||visible.has(path))continue;
      request.controller.abort();
      requests.current.delete(path);
    }
    for(const directory of visible)read(directory);
    onBusy?.([...requests.current.values()].some(request=>request.pending));
  });
  useLayoutEffect(()=>{
    const removed=focusBeforeUpdate.current;
    focusBeforeUpdate.current=null;
    if(!active||!removed||removed.isConnected||document.activeElement!==document.body)return;
    let path=parent(removed.dataset.path??'');
    while(path&&!rows.some(({entry})=>entry.path===path))path=parent(path);
    if(path)focusItem(path);else if(onFocusFallback)onFocusFallback();else if(rows.length)focusItem(rows[0].entry.path);
  },[listings,active]);

  function focusItem(path:string){
    treeRef.current?.querySelector<HTMLElement>('[data-path="'+CSS.escape(path)+'"]')?.focus();
  }

  function toggleDirectory(path:string){
    onDirectory?.(expanded.has(path)?parent(path):path);
    setExpanded(current=>{
      const next=new Set(current);
      if(!next.delete(path))next.add(path);
      return next;
    });
  }

  useLayoutEffect(()=>{
    if(active&&savedScroll&&treeRef.current)treeRef.current.scrollTop=savedScroll();
  },[listings,active]);

  return <div id={id} ref={treeRef} role="tree" aria-label={t(directory===undefined?'editor.projectFiles':'panels.files.list')}
    className={directory===undefined?'editor-file-tree':'file-list directory-list'} onScroll={onScroll} onKeyDown={moveFileTreeFocus}>
    {items.map(item=>{
      if('directory' in item){
        const {directory,listing}=item;
        return <div key={'listing:'+directory} className="editor-tree-message">
          {!listing?<p role="status">{t('panels.files.loading')}</p>:listing.error?<><p role="alert">{text(listing.error)}</p>
            <button type="button" onClick={()=>{if(directory)focusItem(directory);else onFocusFallback?.();read(directory,true);}}>{t('common.retry')}</button></>:t('panels.files.empty')}
        </div>;
      }
      const {entry,level,position,count}=item,folder=entry.type==='directory',isExpanded=folder&&expanded.has(entry.path);
      const isSelected=entry.path===selected;
      const button=<button key={entry.path} type="button" className="directory-entry" role="treeitem" data-path={entry.path} aria-level={level} aria-posinset={position} aria-setsize={count}
        aria-label={name(entry.path)} aria-expanded={folder?isExpanded:undefined} aria-selected={folder?undefined:isSelected}
        style={{'--tree-depth':level-1} as CSSProperties} tabIndex={activePath===entry.path?0:-1} title={entry.path}
        onFocus={()=>setFocused(entry.path)} onClick={()=>folder?toggleDirectory(entry.path):onOpen(entry.path)}>
        <span className="file-kind" aria-hidden="true">{folder?(isExpanded?'▾':'▸'):'·'}</span>{directory===undefined?name(entry.path):<span className="file-name-text">{name(entry.path)}</span>}
      </button>;
      return directory===undefined?button:<div key={entry.path} className={'directory-row'+(isSelected?' active':'')}>{button}{actions?.(entry)}</div>;
    })}
  </div>;
}
