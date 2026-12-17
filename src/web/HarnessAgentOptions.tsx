import {useEffect,useState} from 'react';
import {builtinHarnessTemplate,harnessAgentCapabilities,harnessModelAgents,harnessSelection,modelStepsForWorkflow,reviewHarnessWorkflow,
  type HarnessCommand,type HarnessModelAgent,type HarnessModelStep,type HarnessSelection,type HarnessTask,type HarnessTemplate} from '../harness.ts';
import {AgentModelOptions,useAgentModels} from './AgentOptions.tsx';
import {api} from './api.ts';
import {harnessApi} from './harnessProject.tsx';
import {useLocale} from './i18n/LocaleProvider.tsx';

type Selections=NonNullable<HarnessCommand['selections']>;
type Templates={defaultId:string;templates:HarnessTemplate[]};

export function readHarnessAgentOptions(form:FormData):Pick<HarnessCommand,'selections'|'templateId'|'templateRevision'>{
  const selections=JSON.parse(String(form.get('workflow-selections')??'{}')) as Selections;
  const templateId=String(form.get('workflow-template')??'');
  const templateRevision=String(form.get('workflow-template-revision')??'');
  return {...(Object.keys(selections).length&&{selections}),...(templateId&&{templateId,templateRevision})};
}

export function HarnessAgentConfiguration({task}:{task:HarnessTask}){
  const {t}=useLocale();
  return <details className="harness-agent-options">
    <summary>{t('harness.executionOptions')}</summary>
    <div>
      {task.template&&<p className="muted small">{t('harness.workflowTemplate')} · <code>{task.template.id} v{task.template.version}</code></p>}
      <ul className="harness-execution-summary">{modelStepsForWorkflow(task.template).map(step=>{
        const {agent,model,effort}=harnessSelection(task,step);
        return <li className="muted small" key={step}>{t(`harness.step.${step}`)} · {t(`harness.adapter.${agent}`)} · <code>{model??t('harness.nativeModel')}</code> · <code>{effort??t('harness.nativeEffort')}</code></li>;
      })}</ul>
    </div>
  </details>;
}

export function HarnessAgentOptions({projectId,source}:{projectId:string;source?:HarnessTask}){
  const {t}=useLocale();
  const [open,setOpen]=useState(false),[step,setStep]=useState<HarnessModelStep>('spec');
  const [selections,setSelections]=useState<Selections>({}),[list,setList]=useState<Templates>();
  const [adapters,setAdapters]=useState<Record<string,readonly string[]>|undefined>();
  useEffect(()=>{
    if(!open)return;
    const controller=new AbortController();
    void api('/harness/v1/adapters',undefined,controller.signal).then(({adapters:rows})=>{
      if(!controller.signal.aborted)setAdapters(Object.fromEntries(rows.filter((row:{steps?:string[]})=>Array.isArray(row.steps)).map((row:{id:string;steps:string[]})=>[row.id,row.steps])));
    }).catch(()=>{});
    return ()=>controller.abort();
  },[open]);
  const [templateId,setTemplateId]=useState(''),[templateError,setTemplateError]=useState(false),[reload,setReload]=useState(0);
  useEffect(()=>{
    if (source) return;
    const controller=new AbortController();
    void api(harnessApi(projectId)+'/templates',undefined,AbortSignal.any([controller.signal,AbortSignal.timeout(12_000)])).then((value:Templates)=>{
      if (!Array.isArray(value.templates) || !value.templates.some(template=>template.id===value.defaultId)) throw new Error('Invalid workflow templates');
      if (!controller.signal.aborted) {setList(value);setTemplateError(false);}
    }).catch(()=>{if(!controller.signal.aborted)setTemplateError(true);});
    return ()=>controller.abort();
  },[projectId,source,reload]);
  const template=source?.template??list?.templates.find(item=>item.id===(templateId||list.defaultId));
  const steps=modelStepsForWorkflow(template);
  const inherited=harnessSelection(source??{template},step);
  const projectDefault=harnessSelection({template,model:source?.model,effort:source?.effort},step);
  const override=selections[step], effective=override===null?projectDefault:override??inherited;
  const state=useAgentModels(open?effective.agent:undefined,projectId);
  const setSelection=(value:HarnessSelection|null|undefined)=>setSelections(prior=>{
    const next={...prior};
    if(value===undefined) delete next[step];
    else next[step]=value;
    return next;
  });
  return <>
    <input type="hidden" name="workflow-selections" value={JSON.stringify(selections)}/>
    {!source&&template&&<>
      <input type="hidden" name="workflow-template" value={template.id}/>
      <input type="hidden" name="workflow-template-revision" value={template.revision}/>
    </>}
    {templateError&&<div role="alert" className="notice error">{t('harness.templatesUnavailable')} <button type="button" className="quiet" onClick={()=>setReload(value=>value+1)}>{t('common.retry')}</button></div>}
    <details className="harness-agent-options" onToggle={event=>setOpen(event.currentTarget.open)}>
      <summary>{t('harness.executionOptions')}</summary>
      <div>
        {!source&&list&&<label>{t('harness.workflowTemplate')}<select value={template?.id??''} onChange={event=>{
          const id=event.target.value;
          setTemplateId(id);
          if (list.templates.find(item=>item.id===id)?.workflow===reviewHarnessWorkflow) {
            setStep('spec');
            setSelections(({spec,review,respond})=>({spec,review,respond}));
          }
        }}>
          {list.templates.map(item=><option key={item.id} value={item.id}>{item.id===builtinHarnessTemplate?t('harness.builtinTemplate'):item.id} · v{item.version}</option>)}
        </select></label>}
        <div className="harness-two-fields">
          <label>{t('harness.workflowStep')}<select value={step} onChange={event=>setStep(event.target.value as HarnessModelStep)}>
            {steps.map(item=><option key={item} value={item}>{t(`harness.step.${item}`)}</option>)}
          </select></label>
          <label>{t('agents.select')}<select value={override===null?'reset':override?.agent??''} onChange={event=>{
            const next=event.target.value;
            setSelection(next==='reset'?null:next?{agent:next as HarnessModelAgent}:undefined);
          }}>
            <option value="">{t(source?'harness.inheritSource':'harness.inheritTemplate')} · {t(`harness.adapter.${inherited.agent}`)}</option>
            {source&&<option value="reset">{t('harness.inheritTemplate')} · {t(`harness.adapter.${projectDefault.agent}`)}</option>}
            {harnessModelAgents.map(agent=><option key={agent} value={agent} disabled={adapters?.[agent]?!adapters[agent].includes(step):step==='implement'&&!harnessAgentCapabilities[agent].isolatedWrite}>{t(`harness.adapter.${agent}`)}</option>)}
          </select></label>
        </div>
        {adapters?.[effective.agent]&&!adapters[effective.agent].includes(step)&&<p className="notice" role="status">{t('harness.executorUnavailable')}</p>}
        {open&&<AgentModelOptions state={state} value={effective} onChange={choice=>setSelection({agent:effective.agent,...choice})}/>}
        {effective.agent==='antigravity'&&<p className="muted small">{t('harness.managedAgy')}</p>}
      </div>
    </details>
  </>;
}
