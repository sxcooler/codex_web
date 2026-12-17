import {useLayoutEffect,useRef,useState} from 'react';
import {X} from 'lucide-react';
import {useBackdropDismiss} from './WorkbenchDialog.tsx';
import {useLocale} from './i18n/LocaleProvider.tsx';
import type {Workspace} from './ProjectPicker.tsx';
import {requestLeave} from './navigation.ts';

export type SavedScope={id:string;name:string;roots:string[]};
const storageKey=(root:string)=>'codex-web:workspaces:v1:'+root;
export function readScopes(root:string):SavedScope[]{
  try{
    const value=JSON.parse(localStorage.getItem(storageKey(root))??'[]');
    return Array.isArray(value)?value.filter(entry=>typeof entry?.id==='string'&&entry.id.startsWith('ws-')&&
      typeof entry.name==='string'&&Array.isArray(entry.roots)&&entry.roots.every((id:unknown)=>typeof id==='string')):[];
  }catch{return [];}
}

type Props={root:string;projects:Workspace[];scopes:SavedScope[];value:string;onChange:(id:string)=>void;onSaved:(scopes:SavedScope[])=>void};
export function WorkbenchScope({root,projects,scopes,value,onChange,onSaved}:Props){
  const [edit,setEdit]=useState<SavedScope>();
  const {t}=useLocale();
  const picker=useRef<HTMLSelectElement>(null);
  const selected=scopes.find(item=>item.id===value);
  const close=()=>{setEdit(undefined);picker.current?.focus({preventScroll:true});};
  return <>
    <select value={value} aria-label={t('activity.project')} onChange={e=>{
      const id=e.currentTarget.value;
      if(id==='create'||id==='edit'){
        setEdit(id==='edit'?selected:{id:'ws-'+crypto.randomUUID(),name:'',roots:projects.some(p=>p.id===value)?[value]:[]});
      }else requestLeave(()=>onChange(id));
    }} ref={picker}>
      <option value="">{t('harness.allProjects')}</option>
      <option value="unassigned">{t('activity.none')}</option>
      {value&&!selected&&value!=='unassigned'&&!projects.some(p=>p.id===value)&&<option value={value}>{t('activity.missing')}</option>}
      {projects.length>0&&<optgroup label={t('activity.projects')}>{projects.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</optgroup>}
      {root&&<optgroup label={t('activity.scope')}>
        {scopes.map(item=><option value={item.id} key={item.id}>{item.name}</option>)}
        {selected&&<option value="edit">{t('activity.editScope')}</option>}
        <option value="create" disabled={!projects.length}>{t('activity.createScope')}</option>
      </optgroup>}
    </select>
    {value&&<button type="button" className="quiet wb-clear" title={t('activity.projectTasks')} aria-label={t('activity.projectTasks')} onClick={()=>requestLeave(()=>onChange(''))}><X size={16}/></button>}
    {edit&&<EditWorkspace root={root} scopes={scopes} draft={edit} projects={projects} close={close} save={(list,id)=>{
      close();onSaved(list);onChange(id);
    }}/>}
  </>;
}

function EditWorkspace({root,projects,scopes,draft,save,close}:Pick<Props,'root'|'projects'|'scopes'>&{
  draft:SavedScope;save:(list:SavedScope[],id:string)=>void;close:()=>void;
}){
  const ref=useRef<HTMLDialogElement>(null);
  const dismiss=useBackdropDismiss(close);
  const {t}=useLocale();
  const [name,setName]=useState(draft.name);
  const [roots,setRoots]=useState(()=>draft.roots.filter(id=>projects.some(p=>p.id===id)));
  const [error,setError]=useState(false);
  const duplicate=scopes.some(s=>s.id!==draft.id&&s.name===name.trim());
  useLayoutEffect(()=>{
    const dialog=ref.current!;
    dialog.showModal();
    dialog.querySelector('input')?.focus();
    return ()=>dialog.close();
  },[]);
  function persist(remove=false){
    if(remove&&!window.confirm(t('activity.confirmRemove')))return;
    const list=scopes.filter(s=>s.id!==draft.id);
    if(!remove)list.push({id:draft.id,name:name.trim(),roots});
    requestLeave(()=>{
      try{localStorage.setItem(storageKey(root),JSON.stringify(list));}
      catch{setError(true);return;}
      save(list,remove?'':draft.id);
    });
  }
  return <dialog ref={ref} className="wb-sheet" aria-labelledby="workspace-title" onCancel={close} {...dismiss}>
    <form onSubmit={e=>{e.preventDefault();persist();}}>
      <h2 id="workspace-title">{t(draft.name?'activity.editScope':'activity.createScope').replace(/…$/,'')}</h2>
      <label>{t('activity.scopeTitle')}<input value={name} required maxLength={64} onChange={e=>setName(e.currentTarget.value)}/></label>
      <fieldset><legend>{t('activity.directories')}</legend><RootChoices projects={projects} selected={roots} onChange={setRoots}/></fieldset>
      {(error||duplicate)&&<p role="alert" className="notice error">{t(error?'activity.saveError':'activity.alreadyUsed')}</p>}
      <footer>{draft.name&&<button className="quiet" type="button" onClick={()=>persist(true)}>{t('activity.remove')}</button>}
        <button type="button" onClick={close}>{t('common.cancel')}</button>
        <button type="submit" className="primary" disabled={!roots.length||duplicate||!name.trim()}>{t('activity.save')}</button></footer>
    </form>
  </dialog>;
}
export function RootChoices({projects,selected,onChange}:{projects:Workspace[];selected:string[];onChange:(ids:string[])=>void}){
  return <div className="wb-folders">
    {projects.map(p=><label key={p.id}><input type="checkbox" checked={selected.includes(p.id)}
      onChange={e=>onChange(e.target.checked?[...selected,p.id]:selected.filter(id=>id!==p.id))}/>
      <span>{p.name}<small>{p.path}</small></span>
    </label>)}
  </div>;
}
