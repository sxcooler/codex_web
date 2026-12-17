import {useEffect,useRef,useState,type FormEvent} from 'react';
import type {HarnessTask} from '../harness.ts';
import {api} from './api.ts';
import {HarnessTopology,type CheckpointAction} from './HarnessEvidence.tsx';
import {harnessApi} from './harnessProject.tsx';
import {useLocale} from './i18n/LocaleProvider.tsx';
import {formatDisplayError} from './i18n/errors.ts';
import {submissionId,type Submission} from './submission.ts';

type Canvas={id:string;name:string;version:number;taskIds:string[]};
const validCanvas=(canvas:Canvas)=>typeof canvas?.id==='string'&&typeof canvas.name==='string'&&Number.isSafeInteger(canvas.version)&&Array.isArray(canvas.taskIds)&&canvas.taskIds.every(id=>typeof id==='string');

export function HarnessCanvas({projectId,defaultTask,tasks,checkpointAction}:{projectId:string;defaultTask?:HarnessTask;tasks:HarnessTask[];checkpointAction?:CheckpointAction}){
  const {t,locale}=useLocale();
  const path=harnessApi(projectId)+'/canvases';
  const [canvases,setCanvases]=useState<Canvas[]>(),[selectedId,setSelectedId]=useState('');
  const [readError,setReadError]=useState<unknown>(),[writeError,setWriteError]=useState<unknown>();
  const [reload,setReload]=useState(0),[saving,setSaving]=useState(false);
  const [editor,setEditor]=useState<{id?:string;version:number;name:string;taskIds:string[]}>();
  const intent=useRef<Submission['current']>(null);
  const operation=useRef<AbortController|null>(null);
  const editName=useRef<HTMLInputElement>(null),picker=useRef<HTMLSelectElement>(null);
  useEffect(()=>()=>operation.current?.abort(),[]);
  useEffect(()=>{if(editor)editName.current?.focus();},[!!editor]);
  useEffect(()=>{
    const controller=new AbortController();
    void api(path,undefined,AbortSignal.any([controller.signal,AbortSignal.timeout(12_000)])).then(value=>{
      if(!Array.isArray(value.canvases)||!value.canvases.every(validCanvas))throw new Error('Invalid canvas list');
      if(!controller.signal.aborted){setCanvases(value.canvases);setReadError(undefined);}
    }).catch(error=>{if(!controller.signal.aborted)setReadError(error);});
    return()=>controller.abort();
  },[path,reload]);
  const selected=canvases?.find(item=>item.id===selectedId);
  const shown=selected?tasks.filter(task=>selected.taskIds.includes(task.id)):defaultTask?[defaultTask]:tasks;
  const beginEdit=(item?:Canvas)=>{
    setWriteError(undefined);intent.current=null;
    setEditor(item??{name:'',version:0,taskIds:defaultTask?[defaultTask.id]:[]});
  };
  const finishEdit=()=>{setEditor(undefined);setWriteError(undefined);requestAnimationFrame(()=>picker.current?.focus());};
  const save=async(event:FormEvent)=>{
    event.preventDefault();
    if(operation.current||!editor?.name.trim()||!editor.taskIds.length)return;
    const request=new AbortController();operation.current=request;setSaving(true);setWriteError(undefined);
    const body={id:editor.id,name:editor.name.trim(),taskIds:editor.taskIds,expectedVersion:editor.version};
    try{
      const canvas:Canvas=await api(path,{...body,commandId:submissionId(intent,body)},AbortSignal.any([request.signal,AbortSignal.timeout(15_000)]));
      if(!validCanvas(canvas))throw new Error('Invalid canvas save result');
      if(request.signal.aborted)return;
      setCanvases(current=>[...(current??[]).filter(item=>item.id!==canvas.id),canvas]);
      setSelectedId(canvas.id);finishEdit();
    }catch(error){
      if(!request.signal.aborted){setWriteError(error);if((error as {status?:number}).status===409)setReload(value=>value+1);}
    }finally{if(operation.current===request){operation.current=null;if(!request.signal.aborted)setSaving(false);}}
  };
  return <section className="harness-section harness-canvas" aria-labelledby="harness-topology">
    <h3 id="harness-topology">{t('harness.topology')}</h3>
    <div className="harness-canvas-picker">
      <label>{t('harness.canvas.select')}<select ref={picker} aria-label={t('harness.canvas.select')} value={selected?.id??''} disabled={saving} onChange={event=>{setSelectedId(event.target.value);setEditor(undefined);setWriteError(undefined);}}>
        <option value="">{t(defaultTask?'harness.canvas.task':'harness.canvas.project')}</option>
        {canvases?.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
      </select></label>
      <div className="harness-controls">
        <button type="button" disabled={!canvases||saving} onClick={()=>beginEdit()}>{t('harness.canvas.new')}</button>
        {selected?<button type="button" disabled={saving} onClick={()=>beginEdit(selected)}>{t('harness.canvas.edit')}</button>:null}
      </div>
    </div>
    {readError?<div className="notice error" role="alert">{t('harness.canvas.readFailed')}<button type="button" onClick={()=>setReload(value=>value+1)}>{t('common.retry')}</button></div>:!canvases?<p className="muted small" role="status">{t('harness.canvas.loading')}</p>:null}
    {editor?<form className="harness-form harness-canvas-form" onSubmit={save}>
      <fieldset disabled={saving}>
        <label>{t('harness.canvas.name')}<input ref={editName} required maxLength={100} value={editor.name} onChange={event=>setEditor({...editor,name:event.target.value})}/></label>
        <fieldset className="harness-canvas-tasks"><legend>{t('harness.canvas.tasks')}</legend>
          {tasks.map(task=>{
            const checked=editor.taskIds.includes(task.id);
            return <label key={task.id}><input type="checkbox" checked={checked} disabled={!checked&&editor.taskIds.length>=64} onChange={event=>setEditor({...editor,taskIds:event.target.checked?[...editor.taskIds,task.id]:editor.taskIds.filter(id=>id!==task.id)})}/>{task.title}</label>;
          })}
        </fieldset>
        {writeError?<p className="notice error" role="alert">{formatDisplayError(writeError,locale)}</p>:null}
        <div className="harness-controls"><button type="submit" className="primary" disabled={!editor.name.trim()||!editor.taskIds.length}>{t('harness.canvas.save')}</button><button type="button" onClick={finishEdit}>{t('harness.canvas.cancel')}</button></div>
      </fieldset>
    </form>:null}
    <HarnessTopology key={selected?.id??defaultTask?.id??projectId} primaryTask={selected?undefined:defaultTask} shown={shown} tasks={tasks} checkpointAction={checkpointAction}/>
  </section>;
}
