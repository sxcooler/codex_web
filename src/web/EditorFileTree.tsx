import {memo,useContext,useId,useLayoutEffect,useRef,useState,type ReactNode} from 'react';
import {createPortal} from 'react-dom';
import {PreviewFullscreen} from './PreviewShell.tsx';
import {ProjectFileTree} from './ProjectFileTree.tsx';
import {useLocale} from './i18n/LocaleProvider.tsx';
import './editorFileTree.css';

const treeWidthKey='codex-web:editor-tree-width:v1';
const minTreeWidth=180;
const minEditorWidth=320;
const treeGap=16;

function EditorTreePanel({children,open,docked,maxWidth,treeId}:{
  children:ReactNode;open:boolean;docked:boolean;maxWidth:number;treeId:string;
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
  return <div className="editor-tree-panel" hidden={!open} data-docked={docked} style={resizable?{width,marginInlineEnd:treeGap}:undefined}>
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

export const EditorFileTree=memo(function EditorFileTree({controlsHost,fileBase,selected,active,revision,onOpen}:{controlsHost:HTMLDivElement|null;fileBase:string;selected:string;active:boolean;revision:string;onOpen:(path:string)=>void}){
  const {t}=useLocale(),treeId=useId();
  const tree=useRef<HTMLDivElement>(null),toggle=useRef<HTMLButtonElement>(null);
  const fullscreen=useContext(PreviewFullscreen);
  const [maxWidth,setMaxWidth]=useState(0);
  const [dockOpen,setDockOpen]=useState(true),[pickerOpen,setPickerOpen]=useState(false);
  const docked=maxWidth>=minTreeWidth;
  const open=active&&(docked?dockOpen:pickerOpen);
  const setOpen=docked?setDockOpen:setPickerOpen;
  useLayoutEffect(()=>{setPickerOpen(false);},[fullscreen,docked]);
  const previous=useRef(selected);

  useLayoutEffect(()=>{
    const element=tree.current?.closest<HTMLElement>('.editor-layout');
    if(!element)return;
    const updateWidth=(width:number)=>{
      const sideWidth=Math.floor((width-minEditorWidth)/2);
      setMaxWidth(Math.max(0,sideWidth-treeGap));
    };
    // Update docking before CodeMirror measures the layout after switching fullscreen.
    updateWidth(element.getBoundingClientRect().width);
    const observer=new ResizeObserver(([entry])=>updateWidth(entry.contentRect.width));
    observer.observe(element);
    return()=>observer.disconnect();
  },[fullscreen]);

  const focusEditor=()=>tree.current?.closest('.editor-layout')?.querySelector<HTMLElement>('.cm-content')?.focus({preventScroll:true});
  useLayoutEffect(()=>{
    if(previous.current===selected)return;
    previous.current=selected;
    if(!docked&&open){
      setPickerOpen(false);
      const frame=requestAnimationFrame(focusEditor);
      return()=>cancelAnimationFrame(frame);
    }
  },[selected]);

  const closeTree=()=>{setOpen(false);toggle.current?.focus({preventScroll:true});};
  return <>
    {controlsHost?createPortal(
      <button ref={toggle} type="button" className="editor-tree-toggle" aria-controls={treeId} aria-expanded={open}
        aria-label={t('editor.projectFiles')} title={t('editor.projectFiles')}
        onClick={()=>open?closeTree():setOpen(true)}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16M12 9h5m-5 4h5m-5 4h3"/>
        </svg>
      </button>,controlsHost):null}
    <EditorTreePanel open={open} docked={docked} maxWidth={maxWidth} treeId={treeId}>
      <h4>{t('editor.projectFiles')}</h4>
      <ProjectFileTree id={treeId} treeRef={tree} active={open} fileBase={fileBase} selected={selected} revision={revision}
        onFocusFallback={()=>toggle.current?.focus({preventScroll:true})}
        onOpen={path=>{
          onOpen(path);
          if(path!==selected)return;
          if(docked)focusEditor();else {setPickerOpen(false);requestAnimationFrame(focusEditor);}
        }}/>
    </EditorTreePanel>
  </>;
});
