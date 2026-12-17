import {useRef,useState,type FormEvent} from 'react';
import {reviewHarnessWorkflow,type Finding,type HarnessCommand,type HarnessTask,type ReviewResponse} from '../harness.ts';
import {notificationTarget} from '../codex/notificationTarget.ts';
import {useLocale} from './i18n/LocaleProvider.tsx';
import {needsAttention} from './harnessProject.tsx';
import {ReviewHandoff} from './HarnessEvidence.tsx';
import {navigate} from './navigation.ts';

export type Decision=(type:HarnessCommand['type'],text?:string)=>void;

export function HarnessDecisions({task,busy,decide}:{task:HarnessTask;busy:boolean;decide:Decision}){
  const {t}=useLocale();
  const [reason,setReason]=useState(''),[showReasonError,setShowReasonError]=useState(false),[manual,setManual]=useState(false);
  const reasonField=useRef<HTMLTextAreaElement>(null);
  const disagreement=task.gate==='disagreement';
  const reviewOnly=task.template?.workflow===reviewHarnessWorkflow;
  const join=task.joins?.at(-1);
  const awaitingJoin=task.status==='ready'&&!task.forkedFrom&&(join||task.template?.parallelJoin)
    && (!join || !['succeeded','collected'].includes(join.status));
  const lastRun=task.runs.at(-1);
  const attention=task.attention&&notificationTarget({...task.attention,threadId:task.attention.nativeSessionId});
  if(!needsAttention(task))return null;
  const send=(type:HarnessCommand['type'])=>{
    if((type==='revise'||disagreement)&&!reason.trim()){
      setShowReasonError(true);reasonField.current?.focus();return;
    }
    decide(type,reason.trim()||undefined);
  };
  return <section className="harness-section harness-decisions" aria-labelledby="harness-actions">
    <h3 id="harness-actions" tabIndex={-1}>{t('harness.actions')}</h3>
    {attention&&<NativeAttentionLink attention={attention}/>}
    {lastRun?.error&&<p className="notice error harness-reason">{lastRun.error}</p>}
    {task.status==='needs_you'||task.status==='ready'?<>
      {task.note&&task.note!==lastRun?.error?<p>{task.note}</p>:null}
      {task.status==='needs_you'&&<a href="#harness-review">{t('harness.openReview')}</a>}
      <label>{t(disagreement?'harness.reasonRequired':'harness.reason')}
        <textarea ref={reasonField} rows={2} maxLength={20_000} value={reason} disabled={busy} aria-invalid={showReasonError||undefined} aria-describedby={showReasonError?'harness-reason-error':undefined} onChange={event=>{setReason(event.target.value);setShowReasonError(false);}}/>
      </label>
      {showReasonError&&<p role="alert" className="notice error" id="harness-reason-error">{t(disagreement?'harness.disagreementReason':'harness.reviseReason')}</p>}
      <div className="harness-controls">
        <button type="button" className="primary" disabled={busy||!!awaitingJoin} onClick={()=>send(task.status==='ready'?'accept':'approve')}>{t(task.status==='ready'?'harness.accept':disagreement?'harness.resolve':reviewOnly?'harness.approveReview':'harness.approve')}</button>
        <button type="button" disabled={busy} onClick={()=>send('revise')}>{t('harness.revise')}</button>
      </div>
      {awaitingJoin?<p className="muted small">{t('harness.joinRequired')}</p>:null}
    </>:null}
    {task.status==='blocked'&&<>
      {task.note&&task.note!==lastRun?.error?<p>{task.note}</p>:null}
      {task.step==='review'&&task.runs.some(run=>run.step==='review'&&typeof run.manifest.handoffDigest==='string')&&<ReviewHandoff task={task}/>}
      <div className="harness-controls">
        {(task.step==='review'||task.step==='respond')&&<button type="button" aria-expanded={manual} aria-controls="harness-manual" disabled={busy} onClick={()=>setManual(value=>!value)}>{t(task.step==='review'?'harness.manualReview':'harness.manualRespond')}</button>}
        <button type="button" disabled={busy} onClick={()=>decide('retry')}>{t('harness.retry')}</button>
      </div>
      {manual&&(task.step==='review'||task.step==='respond')&&<ManualReview task={task} busy={busy} decide={decide}/>}
      {(task.step==='review'||task.step==='respond')&&<ImportReview task={task} busy={busy} decide={decide}/>}
    </>}
    {task.status==='unknown'&&<Reconcile allowSuccess={task.step!=='verify'} busy={busy} decide={decide}/>}
  </section>;
}

export function NativeAttentionLink({attention}:{attention:NonNullable<ReturnType<typeof notificationTarget>>}){
  const {t}=useLocale();
  const query=new URLSearchParams({notification:'1'});
  if(attention.requestId)query.set('requestId',attention.requestId);
  if(attention.turnId)query.set('turnId',attention.turnId);
  if(attention.kind)query.set('kind',attention.kind);
  const href=`/sessions/${attention.threadId}?${query}`;
  return <a href={href} onClick={event=>{
    if(event.defaultPrevented||event.button||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return;
    event.preventDefault();navigate(href);
  }}>{t(attention.kind==='approval'?'harness.openApproval':'harness.openInput')}</a>;
}

function ImportReview({task,busy,decide}:{task:HarnessTask;busy:boolean;decide:Decision}){
  const {t}=useLocale();
  const [source,setSource]=useState(''),[invalid,setInvalid]=useState(false);
  const limit=96*1024;
  const respond=task.step==='respond';
  const submit=(event:FormEvent<HTMLFormElement>)=>{
    event.preventDefault();
    try{
      const payload=JSON.parse(source);
      if(new TextEncoder().encode(source).length>limit||!payload||!(respond?typeof payload.spec==='string'&&Array.isArray(payload.responses):Array.isArray(payload.findings)))throw new Error('Invalid review import');
      setInvalid(false);decide('manual_review',source);
    }catch{setInvalid(true);}
  };
  return <details>
    <summary>{t(respond?'harness.importResponse':'harness.importReview')}</summary>
    <form className="harness-form" onSubmit={submit}><fieldset disabled={busy}>
      <label>{t('harness.jsonFile')}<input type="file" accept=".json,application/json" onChange={async(event)=>{
        const file=event.target.files?.[0];
        if(!file)return;
        try{
          if(file.size>limit)throw new Error('Oversized review import');
          setSource(await file.text());setInvalid(false);
        }catch{setInvalid(true);}
      }}/></label>
      <label>{t('harness.reviewJson')}<textarea name="json" rows={7} required value={source} aria-invalid={invalid||undefined} aria-describedby={invalid?'harness-json-error':undefined} onChange={event=>{setSource(event.target.value);setInvalid(false);}}/></label>
      {invalid&&<p id="harness-json-error" role="alert" className="notice error">{t(respond?'harness.invalidResponseJson':'harness.invalidReviewJson')}</p>}
      <div className="harness-form-submit"><button type="submit" className="primary">{t('harness.submitJson')}</button></div>
    </fieldset></form>
  </details>;
}

function ManualReview({task,busy,decide}:{task:HarnessTask;busy:boolean;decide:Decision}){
  const {t}=useLocale();
  const nextId=useRef(0),[fields,setFields]=useState<number[]>([]);
  const respond=task.step==='respond';
  const submit=(event:FormEvent<HTMLFormElement>)=>{
    event.preventDefault();
    const data=new FormData(event.currentTarget),read=(name:string)=>String(data.get(name)??'').trim();
    const payload=respond?{
      spec:read('spec'),
      responses:task.findings.map(finding=>({findingId:finding.findingId,disposition:read(finding.findingId+'-disposition') as ReviewResponse['disposition'],reason:read(finding.findingId+'-reason')})),
    }:{findings:fields.map(id=>({findingId:read(id+'-id'),severity:read(id+'-severity') as Finding['severity'],location:read(id+'-location'),evidence:read(id+'-evidence'),suggestion:read(id+'-suggestion')}))};
    decide('manual_review',JSON.stringify(payload));
  };
  return <form id="harness-manual" className="harness-form" onSubmit={submit}>
    <fieldset disabled={busy}>
      {respond?<>
        <label>{t('harness.revisedSpec')}<textarea name="spec" rows={7} required/></label>
        {task.findings.map(finding=><fieldset className="harness-finding-form" key={finding.findingId}>
          <legend>{finding.findingId}</legend>
          <p>{finding.evidence}</p>
          <label>{t('harness.response')}<select name={finding.findingId+'-disposition'}><option value="accept">{t('harness.disposition.accept')}</option><option value="dispute">{t('harness.disposition.dispute')}</option></select></label>
          <label>{t('harness.reasonRequired')}<textarea name={finding.findingId+'-reason'} rows={2} required/></label>
        </fieldset>)}
      </>:<>
        <p className="muted small">{t('harness.noFindingOption')}</p>
        {fields.map(id=><fieldset className="harness-finding-form" key={id}>
          <div className="harness-two-fields">
            <label>{t('harness.findingId')}<input name={id+'-id'} required/></label>
            <label>{t('harness.severity')}<select name={id+'-severity'} defaultValue="major">{(['blocker','major','minor'] as const).map(level=><option key={level} value={level}>{t(`harness.severity.${level}`)}</option>)}</select></label>
          </div>
          <label>{t('harness.location')}<input name={id+'-location'} required/></label>
          <label>{t('harness.evidence')}<textarea name={id+'-evidence'} rows={2} required/></label>
          <label>{t('harness.suggestion')}<textarea name={id+'-suggestion'} rows={2} required/></label>
          <button type="button" onClick={()=>setFields(values=>values.filter(value=>value!==id))}>{t('harness.removeFinding')}</button>
        </fieldset>)}
        <button type="button" onClick={()=>{const id=nextId.current++;setFields(values=>[...values,id]);}}>{t('harness.addFinding')}</button>
      </>}
      <div className="harness-form-submit"><button className="primary" type="submit">{t(respond?'harness.submitResponse':'harness.submitReview')}</button></div>
    </fieldset>
  </form>;
}

function Reconcile({allowSuccess,busy,decide}:{allowSuccess:boolean;busy:boolean;decide:Decision}){
  const {t}=useLocale();
  const [outcome,setOutcome]=useState<'stopped'|'succeeded'>('stopped');
  const succeeded=allowSuccess&&outcome==='succeeded';
  const submit=(event:FormEvent<HTMLFormElement>)=>{
    event.preventDefault();
    const data=new FormData(event.currentTarget),evidence=String(data.get('evidence')??'').trim();
    if(!evidence)return;
    const output=succeeded?String(data.get('output')??''):undefined;
    decide('reconcile',JSON.stringify({outcome:succeeded?'succeeded':'stopped',evidence,output}));
  };
  return <form className="harness-form" onSubmit={submit}>
    <fieldset disabled={busy}>
      <h4>{t('harness.reconcile')}</h4>
      <p className="muted small">{t(allowSuccess?'harness.reconcileHint':'harness.reconcileVerifyHint')}</p>
      {allowSuccess&&<label>{t('harness.reconcileOutcome')}<select value={outcome} onChange={event=>setOutcome(event.target.value==='succeeded'?'succeeded':'stopped')}>
        <option value="stopped">{t('harness.stopped')}</option><option value="succeeded">{t('harness.succeeded')}</option>
      </select></label>}
      <label>{t('harness.terminalEvidence')}<textarea name="evidence" rows={3} required/></label>
      {succeeded&&<label>{t('harness.reconcileOutput')}<textarea name="output" rows={7} required/></label>}
      <div className="harness-form-submit"><button className="primary" type="submit">{t('harness.submitReconcile')}</button></div>
    </fieldset>
  </form>;
}
