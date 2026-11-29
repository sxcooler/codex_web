import {memo,useContext,useEffect,useId,useLayoutEffect,useRef,useState,type CSSProperties,type KeyboardEvent,type ReactNode} from 'react';
import {createPortal} from 'react-dom';
import {PreviewFullscreen} from './PreviewShell.tsx';
import {api,authenticationVersion} from './api.ts';
import {useLocale} from './i18n/LocaleProvider.tsx';
import type {UiText} from './i18n/text.ts';
import './editorFileTree.css';

const fileNameOrder=new Intl.Collator('zh-CN',{numeric:true,sensitivity:'base'});
export function compareFileEntries(a:{type:string;path:string},b:{type:string;path:string}){
  return Number(b.type==='directory')-Number(a.type==='directory')||fileNameOrder.compare(a.path,b.path);
}

type Entry={path:string;type:'directory'|'file'};
type Listing={entries:Entry[];error?:never}|{entries?:never;error:UiText};
type Row={entry:Entry;level:number;position:number;count:number};
type Message={directory:string;listing?:Listing};
const parent=(path:string)=>path.slice(0,Math.max(0,path.lastIndexOf('/')));
const name=(path:string)=>path.slice(path.lastIndexOf('/')+1);

function directoriesAbove(path:string){
  const parts=path.split('/');
  return parts.map((_,index)=>parts.slice(0,index).join('/'));
}

const treeWidthKey='codex-web:editor-tree-width:v1';
const minTreeWidth=180;
const minEditorWidth=320;
const treeGap=16;

function EditorTreePanel({children,open,docked,maxWidth,treeId,onKeyDown}:{
  children:ReactNode;open:boolean;docked:boolean;maxWidth:number;treeId:string;onKeyDown:(event:KeyboardEvent)=>void;
}){
  const {t}=useLocale();
  const [preferred,setPreferred]=useState(()=>{
    try{
      const saved=Number(localStorage.getItem(treeWidthKey));
      if(Number.isSafeInteger(saved)&&saved>=minTreeWidth)return saved;
    }catch{}
    return 240;
  });
  const [resizing,setResizing]=useState<number|null>(null);
  const drag=useRef<{id:number;x:number;width:number}|null>(null);
  const clamp=(value:number)=>Math.min(maxWidth,Math.max(minTreeWidth,Math.round(value)));
  const width=clamp(resizing??preferred);
  const save=(value:number)=>{
    setPreferred(value);
    try{localStorage.setItem(treeWidthKey,String(value));}catch{}
  };
  const cancel=()=>{drag.current=null;setResizing(null);};
  const resizable=open&&docked;
  useLayoutEffect(()=>{if(!resizable)cancel();},[resizable]);
  return <div className="editor-tree-panel" hidden={!open} data-docked={docked} style={resizable?{width,marginInlineEnd:treeGap}:undefined} onKeyDown={onKeyDown}>
    {children}
    {resizable?<div role="separator" tabIndex={0} aria-label={t('editor.resizeTree')} title={t('editor.resizeTree')} aria-controls={treeId}
      aria-orientation="vertical" aria-valuemin={minTreeWidth} aria-valuemax={maxWidth} aria-valuenow={width} aria-valuetext={width+' px'}
      className="editor-tree-separator"
      onPointerDown={event=>{
        if(event.button!==0||drag.current)return;
        event.preventDefault();event.currentTarget.focus({preventScroll:true});event.currentTarget.setPointerCapture(event.pointerId);
        drag.current={id:event.pointerId,x:event.clientX,width};
      }}
      onPointerMove={event=>{
        const start=drag.current;
        if(start?.id===event.pointerId)setResizing(clamp(start.width+event.clientX-start.x));
      }}
      onPointerUp={event=>{
        const start=drag.current;
        if(start?.id!==event.pointerId)return;
        const next=clamp(start.width+event.clientX-start.x);
        if(next!==start.width)save(next);
        cancel();
      }}
      onPointerCancel={cancel} onLostPointerCapture={cancel}
      onKeyDown={event=>{
        if(event.key!=='ArrowLeft'&&event.key!=='ArrowRight'&&event.key!=='Home'&&event.key!=='End')return;
        event.preventDefault();
        const next=event.key==='Home'?minTreeWidth:event.key==='End'?maxWidth:clamp(width+(event.key==='ArrowRight'?16:-16));
        if(next!==width)save(next);
      }}/>:null}
  </div>;
}

export const EditorFileTree=memo(function EditorFileTree({controlsHost,fileBase,selected,active,onOpen}:{controlsHost:HTMLDivElement|null;fileBase:string;selected:string;active:boolean;onOpen:(path:string)=>void}){
  const {t,text}=useLocale(),treeId=useId();
  const tree=useRef<HTMLDivElement>(null),toggle=useRef<HTMLButtonElement>(null);
  const fullscreen=useContext(PreviewFullscreen);
  const [maxWidth,setMaxWidth]=useState(0);
  const [dockOpen,setDockOpen]=useState(true),[pickerOpen,setPickerOpen]=useState(false);
  const docked=maxWidth>=minTreeWidth;
  const open=active&&(docked?dockOpen:pickerOpen);
  const setOpen=docked?setDockOpen:setPickerOpen;
  useLayoutEffect(()=>{setPickerOpen(false);},[fullscreen,docked]);
  const [expanded,setExpanded]=useState(()=>new Set(directoriesAbove(selected)));
  const [listings,setListings]=useState(()=>new Map<string,Listing>());
  const requests=useRef(new Map<string,AbortController>());
  const [focused,setFocused]=useState(selected);
  const previous=useRef(selected);

  useLayoutEffect(()=>{
    const element=tree.current?.closest<HTMLElement>('.editor-layout');
    if(!element)return;
    const observer=new ResizeObserver(([entry])=>{
      const sideWidth=Math.floor((entry.contentRect.width-minEditorWidth)/2);
      setMaxWidth(Math.max(0,sideWidth-treeGap));
    });
    observer.observe(element);
    return()=>observer.disconnect();
  },[]);

  const focusEditor=()=>tree.current?.closest('.editor-layout')?.querySelector<HTMLElement>('.cm-content')?.focus({preventScroll:true});
  useLayoutEffect(()=>{
    if(previous.current===selected)return;
    previous.current=selected;
    setExpanded(current=>new Set([...current,...directoriesAbove(selected)]));
    setFocused(selected);
    if(!docked&&open){
      setPickerOpen(false);
      const frame=requestAnimationFrame(focusEditor);
      return()=>cancelAnimationFrame(frame);
    }
  },[selected]);

  useLayoutEffect(()=>{
    const pending=requests.current;
    return()=>{for(const request of pending.values())request.abort();pending.clear();};
  },[]);

  const read=(directory:string)=>{
    if(requests.current.has(directory))return;
    const request=new AbortController(),login=authenticationVersion();
    requests.current.set(directory,request);
    const current=()=>!request.signal.aborted&&authenticationVersion()===login;
    const record=(listing:Listing)=>{
      if(current())setListings(cache=>new Map(cache).set(directory,listing));
    };
    setListings(cache=>{if(!cache.has(directory))return cache;const next=new Map(cache);next.delete(directory);return next;});
    void api(fileBase+'?directory='+encodeURIComponent(directory),undefined,AbortSignal.any([request.signal,AbortSignal.timeout(30_000)]))
      .then(result=>record({entries:result.files.filter((entry:any):entry is Entry=>typeof entry?.path==='string'&&entry.path.length>0&&parent(entry.path)===directory&&['directory','file'].includes(entry.type)).sort(compareFileEntries)}))
      .catch(error=>record({error}))
      .finally(()=>{if(requests.current.get(directory)===request)requests.current.delete(directory);});
  };

  const items:(Row|Message)[]=[];
  const collect=(directory:string,level:number)=>{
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
    if(open)for(const item of items)if('directory' in item&&!item.listing)read(item.directory);
  });

  function focusItem(path:string){
    tree.current?.querySelector<HTMLElement>('[data-path="'+CSS.escape(path)+'"]')?.focus();
  }

  function toggleDirectory(path:string){
    setExpanded(current=>{
      const next=new Set(current);
      if(!next.delete(path))next.add(path);
      return next;
    });
  }

  function activate(entry:Entry){
    if(entry.type==='directory'){setFocused(entry.path);toggleDirectory(entry.path);return;}
    if(entry.path===selected){
      onOpen(entry.path);
      if(!docked){setPickerOpen(false);requestAnimationFrame(focusEditor);}else focusEditor();
      return;
    }
    onOpen(entry.path);
  }

  const move=(event:KeyboardEvent<HTMLDivElement>)=>{
    const path=(event.target as HTMLElement).closest<HTMLElement>('[data-path]')?.dataset.path;
    const index=rows.findIndex(({entry})=>entry.path===path);
    if(index<0)return;
    const row=rows[index],entry=row.entry,isDirectory=entry.type==='directory';
    let destination:string|undefined;
    switch(event.key){
      case 'ArrowDown':destination=rows[index+1]?.entry.path;break;
      case 'ArrowUp':destination=rows[index-1]?.entry.path;break;
      case 'Home':destination=rows[0]?.entry.path;break;
      case 'End':destination=rows.at(-1)?.entry.path;break;
      case 'ArrowLeft':
        if(isDirectory&&expanded.has(entry.path))toggleDirectory(entry.path);
        else destination=parent(entry.path);
        break;
      case 'ArrowRight':
        if(isDirectory&&!expanded.has(entry.path))toggleDirectory(entry.path);
        else if(rows[index+1]?.level>row.level)destination=rows[index+1]?.entry.path;
        break;
      default:return;
    }
    event.preventDefault();
    if(destination)focusItem(destination);
  };

  const closeTree=()=>{setOpen(false);toggle.current?.focus({preventScroll:true});};
  const escapeTree=(event:KeyboardEvent)=>{
    if(event.key==='Escape'&&open&&!docked){event.preventDefault();event.stopPropagation();closeTree();}
  };
  return <>
    {controlsHost?createPortal(
      <button ref={toggle} type="button" className="editor-tree-toggle" aria-controls={treeId} aria-expanded={open}
        aria-label={t('editor.projectFiles')} title={t('editor.projectFiles')} onKeyDown={escapeTree}
        onClick={()=>open?closeTree():setOpen(true)}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16M12 9h5m-5 4h5m-5 4h3"/>
        </svg>
      </button>,controlsHost):null}
    <EditorTreePanel open={open} docked={docked} maxWidth={maxWidth} treeId={treeId} onKeyDown={escapeTree}>
      <h4>{t('editor.projectFiles')}</h4>
      <div id={treeId} ref={tree} role="tree" aria-label={t('editor.projectFiles')} className="editor-file-tree" onKeyDown={move}>
        {items.map(item=>{
          if('directory' in item){
            const {directory,listing}=item;
            return <div key={'listing:'+directory} className="editor-tree-message">
              {!listing?<p role="status">{t('panels.files.loading')}</p>:listing.error?<><p role="alert">{text(listing.error)}</p>
                <button type="button" onClick={()=>{if(directory)focusItem(directory);else toggle.current?.focus();read(directory);}}>{t('common.retry')}</button></>:t('panels.files.empty')}
            </div>;
          }
          const {entry,level,position,count}=item,directory=entry.type==='directory',isExpanded=directory&&expanded.has(entry.path);
          return <button key={'entry:'+entry.path} type="button" role="treeitem" data-path={entry.path} aria-level={level} aria-posinset={position} aria-setsize={count}
            aria-label={name(entry.path)} aria-expanded={directory?isExpanded:undefined} aria-selected={directory?undefined:selected===entry.path}
            style={{'--tree-depth':level-1} as CSSProperties} tabIndex={activePath===entry.path?0:-1} title={entry.path}
            onFocus={()=>setFocused(entry.path)} onClick={()=>activate(entry)}>
            <span aria-hidden="true">{directory?(isExpanded?'▾':'▸'):'·'}</span>{name(entry.path)}
          </button>;
        })}
      </div>
    </EditorTreePanel>
  </>;
});
