import {useId,type MouseEventHandler,type ReactNode} from 'react';
import {useLocale} from './i18n/LocaleProvider.tsx';
import type {UiText} from './i18n/text.ts';
import {EditFileButton} from './WorkspaceFileActions.tsx';

export type GitFileError={path:string;message:UiText;editButtonId?:string};

const revealError=(notice:HTMLParagraphElement|null)=>notice?.scrollIntoView({block:'nearest'});

export function GitFileRow({listId,path,label,title,summary,active,onDiff,onOpenFile,onEditFile,error}:{
  listId:string;
  path:string;
  label:string;
  title:string;
  summary:ReactNode;
  active:boolean;
  onDiff:MouseEventHandler<HTMLButtonElement>;
  onOpenFile?:(path:string)=>void;
  onEditFile?:(path:string,buttonId:string)=>void;
  error?:GitFileError;
}){
  const {t,text}=useLocale(),errorId=useId();
  const diff=<button type="button" className={active?'git-file-diff active':'git-file-diff'} aria-pressed={active} title={title} onClick={onDiff}>
    <span className="git-file-path">{label}</span>{summary}
  </button>;
  if(!onOpenFile)return diff;
  const action=t('panels.files.openInFiles',path),editId=listId+'-edit-'+encodeURIComponent(path);
  const rowError=error?.path===path&&(!error.editButtonId||error.editButtonId===editId)?error:undefined;
  return <div className="git-file-row">
    {diff}
    <button type="button" className="git-file-open" aria-label={action} title={action} aria-describedby={rowError&&!rowError.editButtonId?errorId:undefined} onClick={()=>onOpenFile(path)}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M13 5h6v6m0-6-7 7m7 1v5a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5"/>
      </svg>
    </button>
    {onEditFile?<EditFileButton label={t('editor.editWorkingCopy',path)} id={editId} className="git-file-edit" describedBy={rowError?.editButtonId?errorId:undefined} onClick={()=>onEditFile(path,editId)}/>:null}
    {rowError?<p ref={revealError} id={errorId} className="notice error" role="alert">{text(rowError.message)}</p>:null}
  </div>;
}
