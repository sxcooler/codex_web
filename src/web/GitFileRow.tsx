import {useId,type MouseEventHandler,type ReactNode} from 'react';
import {useLocale} from './i18n/LocaleProvider.tsx';
import type {UiText} from './i18n/text.ts';
import {EditFileButton} from './WorkspaceFileActions.tsx';

export type GitFileAction={path:string;buttonId:string;action:'open'|'edit'};
export type GitFileError=GitFileAction&{message:UiText};
export const gitFileButtonId=(listId:string,path:string,action:GitFileAction['action'])=>listId+'-'+action+'-'+encodeURIComponent(path);

const revealError=(notice:HTMLParagraphElement|null)=>notice?.scrollIntoView({block:'nearest'});

export function GitFileRow({listId,path,treePath,level,tabIndex,label,title,summary,active,stageAction,compact,onDiff,onOpenFile,onEditFile,error}:{
  listId:string;
  path:string;
  treePath:string;
  level:number;
  tabIndex:number;
  label:string;
  title:string;
  summary:ReactNode;
  stageAction?:ReactNode;
  compact?:boolean;
  active:boolean;
  onDiff:MouseEventHandler<HTMLButtonElement>;
  onOpenFile?:(action:GitFileAction)=>void;
  onEditFile?:(action:GitFileAction)=>void;
  error?:GitFileError;
}){
  const {t,text,locale}=useLocale(),errorId=useId(),moreId=useId();
  const diff=<button type="button" role="treeitem" data-path={treePath} aria-level={level} aria-selected={active} tabIndex={tabIndex} className={active?'git-file-diff active':'git-file-diff'} title={title} onClick={onDiff}>
    <span className="git-file-path">{label}</span>{summary}
  </button>;
  if(!onOpenFile&&!stageAction)return diff;
  const action=t('panels.files.openInFiles',path),openId=gitFileButtonId(listId,path,'open'),editId=gitFileButtonId(listId,path,'edit');
  const rowError=error?.buttonId===(error?.action==='edit'?editId:openId)?error:undefined;
  const commands=<>
    {onOpenFile?<button type="button" id={openId} className="git-file-open" aria-label={action} title={action} aria-describedby={rowError?.action==='open'?errorId:undefined} onClick={()=>onOpenFile({path,buttonId:openId,action:'open'})}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M13 5h6v6m0-6-7 7m7 1v5a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5"/>
      </svg>
    </button>:null}
    {onOpenFile&&onEditFile?<EditFileButton label={t('editor.editWorkingCopy',path)} id={editId} className="git-file-edit" describedBy={rowError?.action==='edit'?errorId:undefined} onClick={()=>onEditFile({path,buttonId:editId,action:'edit'})}/>:null}
  </>;
  return <div className="git-file-row" role="presentation">
    {diff}
    {stageAction}
    {compact&&onOpenFile?<><button type="button" className="git-row-more" popoverTarget={moreId}
      aria-label={(locale==='zh-CN'?'更多操作 ':'More actions for ')+path}>⋯</button>
      <div id={moreId} popover="auto" className="git-row-menu" onClick={event=>event.currentTarget.hidePopover()}>
        <strong>{path}</strong><div>{commands}</div>
      </div></>:commands}
    {rowError?<p ref={revealError} id={errorId} className="notice error" role="alert">{text(rowError.message)}</p>:null}
  </div>;
}
