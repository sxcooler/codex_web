import {createContext,lazy,Suspense,useContext,useEffect,useId,useLayoutEffect,useRef,useState,useSyncExternalStore,type ReactNode} from 'react';
import {api,authenticationVersion} from './api.ts';
import {setNavigationFallback} from './navigation.ts';
import {useLocale} from './i18n/LocaleProvider.tsx';
import {msg,type UiText} from './i18n/text.ts';
import type {MessageKey} from './i18n/messages.ts';
import {projectRootKey} from './ProjectPicker.tsx';
import './workspaceEditor.css';

const CodeEditor=lazy(()=>import('./CodeEditor.tsx'));
type Draft={path:string;original:string;text:string;version:string;key:number;fromTree?:boolean};
type FileReadRequest={controller:AbortController;onError:(message:UiText)=>void};
type PendingLeave={proceed:()=>void;action:'leave'|'switch'|'reload'};
export type FileOperation={action:'create';directory:string}|{action:'rename'|'delete';path:string;type:string};
export type FileMutation={action:'create'|'rename'|'delete';type:string;path:string;previous?:string};
const errorMessages:Record<string,MessageKey>={FILE_VERSION_CONFLICT:'editor.conflict',FILE_EXISTS:'editor.exists',DIRECTORY_NOT_EMPTY:'editor.nonempty',WORKSPACE_CHANGED:'editor.scope',FILE_READ_ONLY:'editor.unsupported',FILE_TOO_LARGE:'editor.large',FILE_WRITE_FORBIDDEN:'editor.forbidden'};
function fileError(error:any):UiText{
  const key=errorMessages[error?.data?.code];
  if(key)return {key,args:[]};
  if(error?.status===404)return msg('editor.unavailable');
  if(error?.status===403)return msg('editor.forbidden');
  if(error?.status===413)return msg('editor.large');
  if(error?.status===415)return msg('editor.unsupported');
  return error;
}

type RetainedDraft={draft:Draft;root:string;acknowledged:boolean};
type ActiveEditor={scope:string;leave:(proceed:()=>void)=>void};

function createDraftStore(){
  const listeners=new Set<()=>void>();
  let revision=0;
  return {
    drafts:new Map<string,RetainedDraft>(),
    active:null as ActiveEditor|null,
    login:authenticationVersion(),
    subscribe(listener:()=>void){listeners.add(listener);return()=>{listeners.delete(listener);};},
    revision:()=>revision,
    changed(){revision++;for(const listener of listeners)listener();},
  };
}
const FileDrafts=createContext<ReturnType<typeof createDraftStore>|null>(null);

export function WorkspaceFileDrafts({children}:{children:ReactNode}){
  const [store]=useState(createDraftStore);
  return <FileDrafts.Provider value={store}>{children}</FileDrafts.Provider>;
}

export function useFileEditing(base:string,workspaceId:string|undefined,projectRoot:string|undefined,onSelected:(path:string,fromTree?:boolean)=>void,onSaved:()=>void){
  const drafts=useContext(FileDrafts);
  const scope=JSON.stringify([base,workspaceId,projectRoot?projectRootKey(projectRoot):null]),login=authenticationVersion();
  const [draft,setDraft]=useState<Draft|null>(()=>drafts?.drafts.get(scope)?.draft??null);
  const current=useRef(draft),alive=useRef(true),request=useRef<AbortController|undefined>(undefined),sequence=useRef(draft?.key??0);
  const [loading,setLoading]=useState(false),[saving,setSaving]=useState(false),[error,setError]=useState<UiText>(''),[conflict,setConflict]=useState(false);
  const [pending,setPending]=useState<PendingLeave|null>(null),write=useRef<Promise<boolean>|null>(null);
  const dirty=!!draft&&draft.text!==draft.original;
  const store=(next:Draft|null)=>{
    current.current=next;setDraft(next);
    if(!drafts||authenticationVersion()!==login)return;
    if(next&&next.text!==next.original){
      drafts.drafts.set(scope,{draft:next,root:projectRoot??'',acknowledged:false});drafts.changed();
    }else if(drafts.drafts.delete(scope))drafts.changed();
  };
  const cancelRead=()=>{if(request.current){request.current.abort();request.current=undefined;setLoading(false);}};
  const dismiss=()=>{cancelRead();store(null);setConflict(false);setError('');};
  const leave=(proceed:()=>void,action:PendingLeave['action']='leave')=>{
    cancelRead();
    const d=current.current;
    if(d&&d.text!==d.original){setPending({proceed,action});return;}
    if(action==='leave')dismiss();
    proceed();
  };
  const guard=useRef(leave);
  useLayoutEffect(()=>{guard.current=leave;});
  useLayoutEffect(()=>{
    alive.current=true;
    const attached={scope,leave:(go:()=>void)=>guard.current(go)};
    if(drafts&&workspaceId){drafts.active=attached;drafts.changed();}
    if(current.current)onSelected(current.current.path,current.current.fromTree);
    return()=>{
      alive.current=false;request.current?.abort();
      if(drafts?.active===attached){drafts.active=null;drafts.changed();}
    };
  },[drafts,scope,workspaceId]);
  const read=async(path:string,fromTree=false,source?:FileReadRequest)=>{
    if(!workspaceId||source?.controller.signal.aborted)return;
    cancelRead();const controller=source?.controller??new AbortController();request.current=controller;setLoading(true);setError('');
    try{
      const doc=await api(base+'/edit?'+new URLSearchParams({path,workspaceId}),undefined,AbortSignal.any([controller.signal,AbortSignal.timeout(30_000)]));
      if(!alive.current||controller.signal.aborted||authenticationVersion()!==login)return;
      if(doc.workspaceId!==workspaceId||doc.path!==path||typeof doc.text!=='string'||typeof doc.version!=='string')throw Object.assign(Error(),{data:{code:'WORKSPACE_CHANGED'}});
      store({path,original:doc.text,text:doc.text,version:doc.version,key:++sequence.current,fromTree});setConflict(false);onSelected(path,fromTree);
    }catch(e){if(alive.current&&!controller.signal.aborted)(source?.onError??setError)(fileError(e));}
    finally{if(alive.current&&request.current===controller){request.current=undefined;setLoading(false);}}
  };
  const save=async():Promise<boolean>=>{
    if(write.current)return write.current;
    const old=current.current;if(!old||old.text===old.original)return true;
    if(!workspaceId)return false;
    cancelRead();
    setSaving(true);setError('');
    const task=(async()=>{
      try{
        const result=await api(base+'/save',{path:old.path,text:old.text,version:old.version,workspaceId},AbortSignal.timeout(30_000));
        if(!alive.current||authenticationVersion()!==login||current.current?.key!==old.key)return false;
        if(typeof result.version!=='string')throw Error('Invalid file version');
        const latest=current.current;store({...latest,original:old.text,version:result.version});setConflict(false);onSaved();return latest.text===old.text;
      }catch(e:any){if(alive.current){setError(fileError(e));setConflict(e?.status===409||e?.status===404);}return false;}
    })();
    write.current=task;
    try{return await task;}finally{write.current=null;if(alive.current)setSaving(false);}
  };
  const resolveLeave=(keepChanges:boolean)=>{
    if(!pending||saving)return;
    const finish=()=>{setPending(null);if(pending.action==='leave')dismiss();pending.proceed();};
    if(keepChanges)void save().then(ok=>{if(ok&&alive.current)finish();});else finish();
  };
  return {draft,dirty,saving,loading,error,conflict,pending,leave,save,
    change:(text:string)=>{if(current.current){cancelRead();store({...current.current,text});}},
    open:(path:string,fromTree=false,source?:FileReadRequest)=>{
      if(current.current?.path===path){cancelRead();return;}
      leave(()=>void read(path,fromTree,source),'switch');
    },
    reload:()=>{const d=current.current;if(d)setPending({action:'reload',proceed:()=>void read(d.path,d.fromTree)});},
    cancelLeave:()=>setPending(null),resolveLeave,
  };
}
type Editor=ReturnType<typeof useFileEditing>;
export function EditingView({editor,onFinish}:{editor:Editor;onFinish:()=>void}){
  const {t}=useLocale(),doc=editor.draft!;
  return <Suspense fallback={<p role="status">{t('editor.loading')}</p>}>
    <CodeEditor key={doc.key} path={doc.path} initialText={doc.text} dirty={editor.dirty} saving={editor.saving}
      onChange={editor.change} onSave={()=>void editor.save()} onFinish={onFinish}/>
  </Suspense>;
}

function Modal({title,onCancel,children}:{title:string;onCancel:()=>void;children:ReactNode}){
  const dialog=useRef<HTMLDialogElement>(null),id=useId();
  useLayoutEffect(()=>{
    const element=dialog.current!,opener=document.activeElement;element.showModal();element.querySelector<HTMLElement>('[data-initial]')?.focus();
    return()=>{element.close();if(opener instanceof HTMLElement&&opener.isConnected&&document.activeElement===document.body)opener.focus({preventScroll:true});};
  },[]);
  return <dialog ref={dialog} className="workspace-file-dialog" style={{pointerEvents:'auto'}} aria-labelledby={id} onCancel={e=>{e.preventDefault();onCancel();}}><h3 id={id}>{title}</h3>{children}</dialog>;
}

export function DetachedFileDrafts(){
  const store=useContext(FileDrafts)!;
  const {t}=useLocale(),textarea=useRef<HTMLTextAreaElement>(null);
  const [pending,setPending]=useState<{scope:string;proceed?:()=>void}|null>(null);
  useSyncExternalStore(store.subscribe,store.revision);
  const detached=[...store.drafts].filter(([scope])=>scope!==store.active?.scope);
  const guarded=store.active!==null&&store.drafts.has(store.active.scope)||detached.some(([,entry])=>!entry.acknowledged);
  const dirty=store.drafts.size>0;
  useLayoutEffect(()=>{
    if(!guarded)return;
    return setNavigationFallback(proceed=>{
      if(authenticationVersion()!==store.login){proceed();return;}
      const active=store.active;
      if(active&&store.drafts.has(active.scope)){active.leave(proceed);return;}
      const orphan=[...store.drafts].find(([scope,entry])=>scope!==active?.scope&&!entry.acknowledged);
      if(orphan)setPending({scope:orphan[0],proceed});else proceed();
    });
  },[store,guarded]);
  useLayoutEffect(()=>{
    if(!dirty)return;
    const warn=(event:BeforeUnloadEvent)=>{
      if(authenticationVersion()===store.login&&store.drafts.size){event.preventDefault();event.returnValue='';}
    };
    window.addEventListener('beforeunload',warn);return()=>window.removeEventListener('beforeunload',warn);
  },[store,dirty]);
  const selected=pending?detached.find(([scope])=>scope===pending.scope)?.[1]:undefined;
  useLayoutEffect(()=>{if(pending&&!selected)setPending(null);},[pending,selected]);
  const finish=(discard:boolean)=>{
    if(!pending||!selected)return;
    if(discard)store.drafts.delete(pending.scope);
    else if(pending.proceed)selected.acknowledged=true;
    setPending(null);store.changed();pending.proceed?.();
  };
  if(!detached.length||authenticationVersion()!==store.login)return null;
  return <>
    <button type="button" className="draft-recovery-button" onClick={()=>setPending({scope:detached[0][0]})}>{t('editor.reviewDraft')}</button>
    {pending&&selected?<Modal title={t('editor.draftsTitle')} onCancel={()=>setPending(null)}>
      <p>{t('editor.detached')}</p>
      {!pending.proceed&&detached.length>1?<label>{t('editor.draftsTitle')}<select value={pending.scope} onChange={event=>setPending({...pending,scope:event.target.value})}>
        {detached.map(([scope,entry])=><option key={scope} value={scope}>{entry.root}/{entry.draft.path}</option>)}
      </select></label>:<p className="path">{selected.root}/{selected.draft.path}</p>}
      <label>{t('editor.draftText')}<textarea ref={textarea} readOnly rows={7} value={selected.draft.text}/></label>
      <div className="file-dialog-actions">
        <button type="button" onClick={()=>{textarea.current?.focus();textarea.current?.select();void navigator.clipboard?.writeText(selected.draft.text).catch(()=>{});}}>{t('editor.copyDraft')}</button>
        <button type="button" onClick={()=>setPending(null)}>{t('editor.cancel')}</button>
        <button type="button" className="danger" onClick={()=>finish(true)}>{t('editor.discard')}</button>
        <button type="button" className="primary" data-initial onClick={()=>finish(false)}>{t(pending.proceed?'editor.keepDraftContinue':'editor.keepDraft')}</button>
      </div>
    </Modal>:null}
  </>;
}

export function UnsavedFileDialog({editor}:{editor:Editor}){
  const {t,text}=useLocale();if(!editor.pending)return null;
  return <Modal title={t('editor.leaveTitle')} onCancel={()=>{if(!editor.saving)editor.cancelLeave();}}><p className="path">{editor.draft?.path}</p>
    {editor.error?<p role="alert" className="notice error">{text(editor.error)}</p>:null}
    <div className="file-dialog-actions"><button type="button" data-initial disabled={editor.saving} onClick={editor.cancelLeave}>{t('editor.keep')}</button>
    <button type="button" disabled={editor.saving} onClick={()=>editor.resolveLeave(false)}>{t('editor.discard')}</button>
    {editor.pending.action!=='reload'?<button type="button" className="primary" disabled={editor.saving} onClick={()=>editor.resolveLeave(true)}>{t(editor.pending.action==='switch'?'editor.saveSwitch':'editor.saveLeave')}</button>:null}</div></Modal>;
}

export function FileOperationDialog({operation,base,workspaceId,editor,onClose,onChanged}:{operation:FileOperation;base:string;workspaceId:string;editor:Editor;onClose:()=>void;onChanged:(change:FileMutation)=>void}){
  const {t,text}=useLocale(),[name,setName]=useState(operation.action==='rename'?operation.path.split('/').at(-1)??'':'');
  const [type,setType]=useState('file'),[busy,setBusy]=useState(false),[error,setError]=useState<UiText>('');
  const inflight=useRef(false),alive=useRef(true);
  useEffect(()=>{alive.current=true;return()=>{alive.current=false;};},[]);
  const write=async()=>{
    if(inflight.current)return;inflight.current=true;setBusy(true);setError('');
    try{
      const body=operation.action==='create'?{directory:operation.directory,type,name}:operation.action==='rename'?{path:operation.path,name}:{path:operation.path};
      const result=await api(base+'/'+operation.action,{...body,workspaceId},AbortSignal.timeout(30_000));
      if(!alive.current)return;
      onChanged({action:operation.action,path:operation.action==='delete'?operation.path:result.path,type:operation.action==='create'?type:operation.type,previous:operation.action==='create'?undefined:operation.path});
      onClose();
    }catch(e){if(alive.current)setError(fileError(e));}finally{inflight.current=false;if(alive.current)setBusy(false);}
  };
  const submit=()=>{
    if(operation.action!=='delete'&&(!name.trim()||name.includes('/')||name.includes('\\')||name==='.'||name==='..')){setError(msg('editor.invalid'));return;}
    const edited=editor.draft?.path;
    if(edited&&(operation.action==='create'?type==='file':edited===operation.path||edited.startsWith(operation.path+'/')))editor.leave(()=>void write());else void write();
  };
  const title=t(operation.action==='create'?'editor.createTitle':operation.action==='delete'?'editor.deleteTitle':'editor.rename');
  return <Modal title={title} onCancel={()=>{if(!busy)onClose();}}><form onSubmit={e=>{e.preventDefault();submit();}}>
    <p className="path">{operation.action==='create'?operation.directory||'/':operation.path}</p>
    {operation.action==='create'?<label>{t('editor.type')}<select value={type} disabled={busy} onChange={e=>setType(e.target.value)}><option value="file">{t('editor.file')}</option><option value="directory">{t('editor.directory')}</option></select></label>:null}
    {operation.action==='delete'?<p>{t('editor.deleteNote')}</p>:<label>{t('editor.name')}<input data-initial required maxLength={255} value={name} disabled={busy} onChange={e=>setName(e.target.value)} onFocus={e=>e.currentTarget.select()}/></label>}
    {error?<p role="alert" className="notice error">{text(error)}</p>:null}
    <div className="file-dialog-actions"><button type="button" data-initial={operation.action==='delete'||undefined} disabled={busy} onClick={onClose}>{t('editor.cancel')}</button>
    <button type="submit" className={operation.action==='delete'?'danger':'primary'} disabled={busy}>{busy?t('editor.working'):t(operation.action==='create'?'editor.create':operation.action==='delete'?'editor.delete':'editor.rename')}</button></div>
  </form></Modal>;
}

export function EditFileButton({label,id,className='directory-action',describedBy,onClick}:{label:string;id?:string;className?:string;describedBy?:string;onClick:()=>void}){
  return <button type="button" id={id} className={className} title={label} aria-label={label} aria-describedby={describedBy} onClick={onClick}>
    <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.75"><path d="m4 16-1 5 5-1L20 8l-4-4L4 16ZM13 7l4 4"/></svg>
  </button>;
}

export function DirectoryFileRow({path,type,active,writable,onOpen,onEdit,onAction}:{path:string;type:string;active:boolean;writable:boolean;onOpen:()=>void;onEdit:()=>void;onAction:(op:FileOperation)=>void}){
  const {t}=useLocale(),id=useId(),popover=useRef<HTMLDivElement>(null);
  const choose=(action:'rename'|'delete')=>{popover.current?.hidePopover();onAction({action,path,type});};
  const entry=<button type="button" className={'directory-entry'+(active?' active':'')} title={path} onClick={onOpen}><span className="file-name"><span className="file-kind" aria-hidden="true">{type==='directory'?'▸':''}</span><span className="file-name-text">{path.split('/').at(-1)}</span></span></button>;
  if(!writable)return entry;
  return <div className={'directory-row'+(active?' active':'')}>{entry}
    {type==='file'?<EditFileButton label={t('editor.editPath',path)} onClick={onEdit}/>:null}
    <button type="button" className="directory-action" popoverTarget={id} aria-label={t('editor.actions',path)} title={t('editor.more')}>⋯</button>
    <div id={id} ref={popover} popover="auto" className="entry-operations" aria-label={t('editor.actions',path)}><button type="button" onClick={()=>choose('rename')}>{t('editor.rename')}</button><button type="button" onClick={()=>choose('delete')}>{t('editor.delete')}</button></div>
  </div>;
}
