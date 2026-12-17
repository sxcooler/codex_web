import {useEffect,useRef,useState,type FormEvent,type MouseEvent} from 'react';
import {canForkHarnessCheckpoint,harnessArtifacts,harnessSelection,type HarnessCommand,type HarnessComparison,type HarnessJoinStrategy,type HarnessOverviewTask,type HarnessRun,type HarnessTask} from '../harness.ts';
import {api} from './api.ts';
import {HarnessAgentConfiguration,HarnessAgentOptions,readHarnessAgentOptions} from './HarnessAgentOptions.tsx';
import {HarnessDecisions,NativeAttentionLink} from './HarnessDecisions.tsx';
import {HarnessCoverage} from './HarnessCoverage.tsx';
import {HarnessCanvas} from './HarnessCanvas.tsx';
import {ProjectMemory} from './ProjectMemory.tsx';
import {HarnessTime,ReviewComparison,RunStatus,VerificationEvidence,savedSpec} from './HarnessEvidence.tsx';
import {allHarnessProjects,harnessApi,harnessAttentionId,harnessRoute,needsAttention,useHarnessProject} from './harnessProject.tsx';
import {notificationTarget} from '../codex/notificationTarget.ts';
import {formatDisplayError} from './i18n/errors.ts';
import {useLocale} from './i18n/LocaleProvider.tsx';
import {msg} from './i18n/messages.ts';
import {navigate} from './navigation.ts';
import {submissionUnknown} from './submission.ts';
import {observeViewer,viewerAvailable} from './viewer.ts';
import {ConversationAttentionSection} from './ConversationAttention.tsx';
import type {AgentDescriptor} from '../harness.ts';
import './harness.css';

type Project={id:string;name:string;path:string};
type Target=Omit<HarnessCommand,'commandId'>;
type BoardTask=HarnessTask|HarnessOverviewTask;
type OverviewResponse={projectId:string;tasks:HarnessOverviewTask[]}|{projectId:string;unavailable:true};
type OverviewRow={tasks:HarnessOverviewTask[];syncedAt?:string;available:boolean};
const lanes=['queued','working','inReview','needs','ready','completed','exception'] as const;
function laneOf(task:BoardTask):typeof lanes[number]{
  if(task.status==='queued')return 'queued';
  if(task.status==='running')return task.step==='review'||task.step==='respond'?'inReview':'working';
  if(task.status==='needs_you')return 'needs';
  if(task.status==='blocked'||task.status==='unknown')return 'exception';
  return task.status;
}
function taskLabel(task:BoardTask){
  if(task.attention)return `harness.native.${task.attention.kind}` as const;
  if(task.status==='needs_you')return task.gate==='disagreement'?'harness.disagreement':task.gate==='review_complete'?'harness.reviewComplete':'harness.beforePlan';
  if(task.status==='blocked'||task.status==='unknown')return `harness.${task.status}` as const;
  return `harness.${laneOf(task)}` as const;
}
function openTask(event:MouseEvent<HTMLAnchorElement>,href:string){
  if(event.defaultPrevented||event.button||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return;
  event.preventDefault();navigate(href);
}

export function HarnessWorkbench({projects,projectId,taskId,projectsReady,agents=null}:{projects:Project[];projectId:string;taskId:string;projectsReady:boolean;agents?:AgentDescriptor[]|null}){
  const {t}=useLocale();
  const project=projects.find(item=>item.id===projectId);
  const overview=projectId===allHarnessProjects;
  return <main className="harness">
    <header className="harness-header">
      <h1>{t('activity.workflows')}</h1>
      <label className="harness-project-select">{t('harness.project')}
        <select aria-label={t('harness.project')} disabled={!projectsReady||!projects.length} value={overview?allHarnessProjects:project?.id??''} onChange={event=>navigate(harnessRoute(event.target.value))}>
          {!project&&!overview&&<option value="" disabled>{t('harness.selectProject')}</option>}
          <option value={allHarnessProjects}>{t('harness.allProjects')}</option>
          {projects.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </label>
      {projectsReady&&project?<ProjectMemory key={project.id} project={project}/>:null}
    </header>
    {projectsReady&&(overview||!!project)?<ConversationAttentionSection projects={projects} agents={agents}/>:null}
    {!projectsReady?<p role="status" className="muted">{t('harness.projectPending')}</p>:overview&&projects.length?<OverviewWorkbench projects={projects}/>:!project?<p role="status" className="notice">{t(projectId&&!overview?'harness.projectMissing':'harness.noProjects')}</p>:<ProjectWorkbench key={project.id} project={project} taskId={taskId}/>}
  </main>;
}

function OverviewWorkbench({projects}:{projects:Project[]}){
  const {t}=useLocale();
  const [snapshot,setSnapshot]=useState<{rows:Map<string,OverviewRow>;syncedAt:string}>();
  const [error,setError]=useState(false),[loading,setLoading]=useState(false);
  const refresh=useRef<()=>void>(()=>{});
  useEffect(()=>{
    const controller=new AbortController();
    let inFlight=false,timer:number|undefined;
    async function sync(){
      if(inFlight||!viewerAvailable())return;
      inFlight=true;setLoading(true);
      try{
        const result=await api('/harness/v1/overview',undefined,AbortSignal.any([controller.signal,AbortSignal.timeout(10_000)]));
        const rows:OverviewResponse[]=result.projects;
        if(!Array.isArray(rows)||!rows.every(row=>typeof row?.projectId==='string'&&('unavailable' in row?row.unavailable===true:Array.isArray(row.tasks)&&row.tasks.every(task=>task?.projectId===row.projectId&&typeof task.id==='string'))))throw new Error('Invalid cross-project snapshot');
        if(controller.signal.aborted)return;
        const syncedAt=new Date().toISOString();
        setSnapshot(previous=>{
          const next=new Map<string,OverviewRow>();
          for(const [id,row] of previous?.rows??[])next.set(id,{tasks:[],available:false,syncedAt:row.syncedAt});
          for(const row of rows){
            const id=row.projectId;
            if(!('unavailable' in row))next.set(id,{tasks:row.tasks,syncedAt,available:true});
            else next.set(id,{tasks:[],available:false,syncedAt:next.get(id)?.syncedAt});
          }
          return {rows:next,syncedAt};
        });
        setError(false);
      }catch{if(!controller.signal.aborted)setError(true);}
      finally{inFlight=false;if(!controller.signal.aborted)setLoading(false);}
    }
    refresh.current=()=>void sync();
    const unwatch=observeViewer(()=>{void sync();timer=window.setInterval(()=>void sync(),15_000);},()=>{
      window.clearInterval(timer);
      if(!controller.signal.aborted&&!navigator.onLine)setError(true);
    });
    return()=>{controller.abort();unwatch();refresh.current=()=>{};};
  },[]);

  const projectNames=new Map(projects.map(project=>[project.id,project.name]));
  const unavailable=snapshot?projects.filter(project=>!snapshot.rows.get(project.id)?.available):[];
  const tasks=projects.flatMap(project=>snapshot?.rows.get(project.id)?.tasks??[]).sort((left,right)=>right.updatedAt.localeCompare(left.updatedAt)||left.id.localeCompare(right.id));
  return <section className="harness-section harness-board" aria-labelledby="harness-board">
    <div className="harness-section-heading"><h2 id="harness-board">{t('harness.overview')}</h2>
      <div className="harness-controls">
        {snapshot?<span className="small muted">{t('harness.lastSnapshot')} <HarnessTime value={snapshot.syncedAt}/></span>:null}
        <button type="button" aria-disabled={loading} onClick={()=>refresh.current()}>{t('harness.refreshOverview')}</button>
      </div>
    </div>
    {error?<p className="notice error" role="alert">{t(snapshot?'harness.overviewStale':'harness.overviewFailed')}</p>:!snapshot?<p className="muted" role="status">{t('harness.overviewLoading')}</p>:null}
    {unavailable.length?<ul className="harness-overview-gaps" role="status">{unavailable.map(project=>{
      const syncedAt=snapshot?.rows.get(project.id)?.syncedAt;
      return <li key={project.id}><strong>{t('harness.overviewProjectUnavailable',project.name)}</strong>{syncedAt?<span className="small">{t('harness.lastSnapshot')} <HarnessTime value={syncedAt}/></span>:null}</li>;
    })}</ul>:null}
    <ExecutorDiagnostics/>
    {tasks.length?<BoardLanes tasks={tasks} projectNames={projectNames} stale={error}/>:snapshot&&!error&&!unavailable.length?<p className="muted">{t('harness.overviewEmpty')}</p>:null}
  </section>;
}

function ExecutorDiagnostics(){
  const {t}=useLocale(),[open,setOpen]=useState(false);
  return <details className="workbench-diagnostics" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary>{t('activity.diagnostics')}</summary>
    {open&&<HarnessCoverage/>}
  </details>;
}

function ProjectWorkbench({project,taskId}:{project:Project;taskId:string}){
  const {t,locale}=useLocale(),{state,refresh}=useHarnessProject();
  const [createOpen,setCreateOpen]=useState(false),[sending,setSending]=useState(false),[commandError,setCommandError]=useState<unknown>(),[unconfirmed,setUnconfirmed]=useState<HarnessCommand>();
  const active=useRef(true),lock=useRef<AbortController|null>(null);
  useEffect(()=>{
    active.current=true;
    return()=>{active.current=false;lock.current?.abort();};
  },[]);
  const tasks=state.snapshot?.tasks;
  const selected=tasks?.find(task=>task.id===taskId);
  const pending=sending||!!unconfirmed;
  const submit=async(command:HarnessCommand)=>{
    if(lock.current)return;
    const request=new AbortController();lock.current=request;setSending(true);setCommandError(undefined);
    try{
      const result:HarnessTask=await api(harnessApi(project.id)+'/commands',command,AbortSignal.any([request.signal,AbortSignal.timeout(15_000)]));
      if(result?.projectId!==project.id||typeof result?.id!=='string')throw new Error('Invalid Harness command result');
      if(!active.current)return;
      setUnconfirmed(undefined);
      await refresh();
      if(!active.current)return;
      if(command.type==='create'||command.type==='fork'){
        setCreateOpen(false);
        navigate(harnessRoute(project.id,result.id));
      }else if(taskId===result.id)document.getElementById('harness-detail-title')?.focus({preventScroll:true});
    }catch(error){
      if(!active.current)return;
      if(submissionUnknown(error as Parameters<typeof submissionUnknown>[0]))setUnconfirmed(command);
      else setUnconfirmed(undefined);
      const conflict=(error as {status?:number;message?:string});
      setCommandError(conflict.status===409&&conflict.message==='Task version has changed'?msg('harness.versionChanged'):error);
      await refresh();
    }finally{
      if(active.current){lock.current=null;setSending(false);}
    }
  };
  const send=(target:Target)=>void submit({...target,commandId:crypto.randomUUID()});
  const checkpointAction=(task:HarnessTask,run:HarnessRun)=>forkableReview(task)?.id===run.id?<ForkForm task={task} busy={pending} send={send}/>:null;
  const create=(event:FormEvent<HTMLFormElement>)=>{
    event.preventDefault();
    const data=new FormData(event.currentTarget),title=String(data.get('title')??'').trim(),text=String(data.get('text')??'').trim();
    if(title&&text)send({type:'create',expectedVersion:0,title,text,...readHarnessAgentOptions(data)});
  };
  const inbox=tasks?.filter(needsAttention)??[];
  const showCreate=createOpen||!!tasks&&!tasks.length;
  return <>
    <div className="harness-toolbar">
      <p className="harness-project-path path">{project.path}</p>
      <div className="harness-controls">
        <span className={'connection'+(state.connection==='online'&&!state.error?' online':'')} role="status">{t(!tasks?(state.error?'harness.unavailable':'harness.loading'):state.error?'harness.snapshotStale':state.connection==='stale'?'harness.stale':state.connection==='online'?'harness.online':'harness.connecting')}</span>
        {state.syncedAt?<span className="muted small">{t('harness.lastSnapshot')} <HarnessTime value={state.syncedAt}/></span>:null}
        <button type="button" className="quiet" onClick={()=>void refresh()}>{t('harness.refresh')}</button>
      </div>
    </div>
    {state.error?<p role="alert" className="notice error">{formatDisplayError(state.error,locale)}</p>:null}
    {sending||commandError||unconfirmed?<div className="harness-command-status" aria-live="polite">
      {sending?<p role="status">{t('harness.commandPending')}</p>:null}
      {commandError?<p role="alert" className="notice error">{formatDisplayError(commandError,locale)}</p>:null}
      {unconfirmed?<div className="notice"><p>{t('harness.commandUnknown')}</p><button type="button" disabled={sending} onClick={()=>void submit(unconfirmed)}>{t('harness.resend')}</button></div>:null}
    </div>:null}
    {tasks&&<>
      <section className="harness-section harness-inbox" aria-labelledby="harness-inbox">
        <div className="harness-section-heading"><h2 id="harness-inbox">{t('harness.workflowRequests')}</h2>
          {!!tasks.length&&<button type="button" className="primary" aria-expanded={showCreate} aria-controls="harness-create" onClick={()=>setCreateOpen(value=>!value)}>{t('harness.newTask')}</button>}
        </div>
        {inbox.length?<ul className="harness-inbox-list">{inbox.map(task=><InboxCard key={harnessAttentionId(task)} task={task} active={taskId===task.id}/>)}</ul>:<p className="muted">{t(state.error||state.connection!=='online'?'harness.inboxUnconfirmed':'harness.queueEmpty')}</p>}
      </section>
      {showCreate&&<section className="harness-section" id="harness-create" aria-labelledby="harness-create-heading">
        <h2 id="harness-create-heading">{t('harness.newTask')}</h2>
        <form className="harness-form" onSubmit={create}><fieldset disabled={pending}>
          <label>{t('harness.taskTitle')}<input name="title" maxLength={4096} required/></label>
          <label>{t('harness.requirements')}<textarea name="text" rows={4} required/></label>
          <HarnessAgentOptions projectId={project.id}/>
          <div className="harness-form-submit"><button className="primary" type="submit">{t('harness.create')}</button></div>
        </fieldset></form>
      </section>}
      <section className="harness-section harness-board" aria-labelledby="harness-board">
        <h2 id="harness-board">{t('harness.board')}</h2>
        <ExecutorDiagnostics/>
        {tasks.length?<BoardLanes tasks={tasks} activeTaskId={taskId}/>:<p className="muted">{t('harness.empty')}</p>}
      </section>
      {tasks.length>0&&!selected?<HarnessCanvas projectId={project.id} tasks={tasks} checkpointAction={checkpointAction}/>:null}
      {selected?<TaskDetail key={selected.id} task={selected} tasks={tasks} busy={pending} send={send} checkpointAction={checkpointAction}/>:taskId?<p role="status" className="notice">{t(state.error||state.connection==='stale'?'harness.taskUnsynced':'harness.taskMissing')}</p>:null}
    </>}
  </>;
}

function BoardLanes({tasks,activeTaskId,projectNames,stale}:{tasks:BoardTask[];activeTaskId?:string;projectNames?:Map<string,string>;stale?:boolean}){
  const {t}=useLocale();
  return <div className="harness-board-lanes">{lanes.map(lane=>{
    const cards=tasks.filter(task=>laneOf(task)===lane);
    return cards.length?<section className="harness-lane" key={lane}>
      <h3>{t(`harness.${lane}`)}</h3>
      <ul>{cards.map(task=><li key={task.projectId+'/'+task.id}><TaskLink task={task} active={activeTaskId===task.id} projectName={projectNames?.get(task.projectId)} stale={stale}/></li>)}</ul>
    </section>:null;
  })}</div>;
}

function TaskLink({task,active,compact=false,projectName,stale=false}:{task:BoardTask;active:boolean;compact?:boolean;projectName?:string;stale?:boolean}){
  const {t}=useLocale();
  const href=harnessRoute(task.projectId,task.id),latest=task.runs.at(-1),verify=task.runs.filter(run=>run.step==='verify').at(-1);
  const evidence=task.runs.filter(run=>run.endedAt&&run.digest).at(-1);
  const current=task.status!=='queued'&&latest?.step===task.step&&latest.round===task.round?latest:undefined;
  const selection=task.step==='verify'?undefined:harnessSelection(task,task.step);
  const currentAdapter=current?.adapter??(task.step==='verify'?'local':selection?.agent);
  const frozen=current?.manifest.selection as {model?:unknown}|undefined;
  const currentModel=typeof current?.manifest.model==='string'?current.manifest.model:typeof frozen?.model==='string'?frozen.model:undefined;
  const model=current?currentModel:selection?.model;
  const confirmed=!!currentModel&&(current?.manifest.modelConfirmed===true||current?.adapter==='codex'&&!!current.binding?.turnId||current?.adapter==='antigravity'&&current.status==='succeeded'&&!!current.binding&&!current.reconciliation);
  return <a href={href} className="harness-task-link" aria-current={active?'page':undefined} onClick={event=>openTask(event,href)}>
    <div className="harness-card-heading"><strong>{task.title}</strong><span className="harness-chip" data-tone={needsAttention(task)?'warning':task.status==='completed'?'success':'neutral'}>{t(taskLabel(task))}</span></div>
    {projectName?<span className="harness-card-project small">{projectName}</span>:null}
    {stale?<span className="muted small">{t('harness.lastKnown')}</span>:null}
    <span className="muted small">{t(`harness.step.${task.step}`)}{currentAdapter?` · ${t(`harness.adapter.${currentAdapter}`)}`:''}{task.round>0?` · ${t('harness.round',task.round)}`:''}</span>
    {model?<span className="muted small">{t(confirmed?'harness.modelConfirmed':'harness.modelSelected',model)}</span>:null}
    {!compact&&<>
      <span className="muted small">{t(task.forkedFrom?'harness.forkSource':task.intake?`harness.source.${task.intake.source}`:'harness.manualSource')}</span>
      {typeof latest?.manifest.branch==='string'&&<code>{latest.manifest.branch}</code>}
      {verify&&!(verify.status==='unknown'&&task.status==='unknown')&&<RunStatus run={verify}/>}
      <span className="muted small">{evidence?.endedAt?<>{t('harness.finished')} <HarnessTime value={evidence.endedAt}/></>:t('harness.noProgress')}</span>
    </>}
  </a>;
}

function InboxCard({task,active}:{task:HarnessTask;active:boolean}){
  const {t}=useLocale();
  const href=harnessRoute(task.projectId,task.id),lastRun=task.runs.at(-1);
  const attention=task.attention&&notificationTarget({...task.attention,threadId:task.attention.nativeSessionId});
  const dispute=task.gate==='disagreement'?task.responses.find(item=>item.disposition==='dispute'):undefined;
  const finding=dispute&&task.findings.find(item=>item.findingId===dispute.findingId);
  const review=task.status==='needs_you'?task.runs.filter(run=>run.step==='review'&&run.status==='succeeded').at(-1):undefined;
  const reviewedSource=review&&task.runs.slice(0,task.runs.indexOf(review)).filter(run=>savedSpec(run)).at(-1);
  const specArtifact=reviewedSource&&harnessArtifacts(reviewedSource).find(file=>file.name==='spec.md'||file.name.startsWith('response-r'));
  const verification=task.status==='ready'?task.runs.filter(run=>run.step==='verify').at(-1):undefined;
  return <li className="harness-inbox-card" data-attention-id={harnessAttentionId(task)}>
    <TaskLink task={task} active={active} compact/>
    <div className="harness-inbox-evidence">
      {task.note||lastRun?.error?<p>{task.note??lastRun?.error}</p>:null}
      {finding&&dispute?<details><summary>{finding.findingId} · {finding.location}</summary><dl className="harness-metadata">
        <dt>{t('harness.findings')}</dt><dd>{finding.evidence}</dd>
        <dt>{t('harness.response')}</dt><dd>{dispute.reason}</dd>
      </dl></details>:null}
      {verification?<div className="harness-controls"><RunStatus run={verification}/>{verification.endedAt?<HarnessTime value={verification.endedAt}/>:null}</div>:null}
      {reviewedSource&&specArtifact?<a href={'/api'+harnessApi(task.projectId)+'/tasks/'+encodeURIComponent(task.id)+'/runs/'+encodeURIComponent(reviewedSource.id)+'/artifacts/'+encodeURIComponent(specArtifact.name)} download={specArtifact.name}>{t('harness.downloadReviewedSpec')}</a>:null}
      {attention?<NativeAttentionLink attention={attention}/>:<a href={href} onClick={event=>{
        openTask(event,href);
        if(active)requestAnimationFrame(()=>document.querySelector<HTMLElement>('#harness-actions')?.focus());
      }}>{t(task.status==='unknown'||task.status==='blocked'?'harness.openRecovery':'harness.openDecision')}</a>}
    </div>
  </li>;
}

function TaskDetail({task,tasks,busy,send,checkpointAction}:{task:HarnessTask;tasks:HarnessTask[];busy:boolean;send:(target:Target)=>void;checkpointAction:Parameters<typeof HarnessCanvas>[0]['checkpointAction']}){
  const {t}=useLocale(),heading=useRef<HTMLHeadingElement>(null);
  const baseline=task.forkedFrom&&savedSpec(tasks.find(item=>item.id===task.forkedFrom?.taskId)?.runs.find(run=>run.id===task.forkedFrom?.runId));
  useEffect(()=>{heading.current?.focus();heading.current?.scrollIntoView({block:'nearest'});},[]);
  return <article className="harness-task-detail" aria-labelledby="harness-detail-title">
    <header className="harness-detail-heading">
      <h2 id="harness-detail-title" ref={heading} tabIndex={-1}>{task.title}</h2>
      <span className="harness-chip" data-tone={needsAttention(task)?'warning':task.status==='completed'?'success':'neutral'}>{t(taskLabel(task))}</span>
    </header>
    <p className="muted small">{t(`harness.step.${task.step}`)}{task.round>0?` · ${t('harness.round',task.round)}`:''} · <HarnessTime value={task.updatedAt}/></p>
    <HarnessAgentConfiguration task={task}/>
    {!needsAttention(task)&&task.note?<p>{task.note}</p>:null}
    <HarnessDecisions key={harnessAttentionId(task)} task={task} busy={busy} decide={(type,text)=>send({type,text,taskId:task.id,expectedVersion:task.version})}/>
    {task.requirements&&<details><summary>{t('harness.originalRequirements')}</summary><pre tabIndex={0} aria-label={t('harness.originalRequirements')}>{task.requirements}</pre></details>}
    {task.variant&&<details><summary>{t('harness.variant')}</summary><pre tabIndex={0} aria-label={t('harness.variant')}>{task.variant}</pre></details>}
    <CheckpointFork task={task} tasks={tasks} busy={busy} send={send}/>
    <ReviewComparison task={task} baseline={baseline}/>
    <HarnessCanvas projectId={task.projectId} defaultTask={task} tasks={tasks} checkpointAction={checkpointAction}/>
    <VerificationEvidence task={task}/>
  </article>;
}

function forkableReview(task:HarnessTask){
  if(!canForkHarnessCheckpoint(task))return;
  const priorReview=task.runs.filter(run=>run.step==='review'&&run.status==='succeeded').at(-1);
  if(!priorReview)return;
  const priorSpec=task.runs.slice(0,task.runs.indexOf(priorReview)).map(savedSpec).filter(Boolean).at(-1);
  const latestSpec=task.runs.filter(run=>savedSpec(run)).at(-1);
  const baseCommit=latestSpec?.manifest.baseCommit??task.runs.filter(run=>run.step==='spec'&&run.status==='succeeded').at(-1)?.manifest.baseCommit;
  if(priorSpec&&savedSpec(latestSpec)===priorSpec&&typeof baseCommit==='string'&&/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(baseCommit))return priorReview;
}

function CheckpointFork({task,tasks,busy,send}:{task:HarnessTask;tasks:HarnessTask[];busy:boolean;send:(target:Target)=>void}){
  const {t}=useLocale(),canFork=!!forkableReview(task);
  const checkpoint=task.forkedFrom??tasks.find(item=>item.forkedFrom?.taskId===task.id)?.forkedFrom;
  const origin=checkpoint&&tasks.find(item=>item.id===checkpoint.taskId);
  if(!canFork&&!checkpoint)return null;
  return <section className="harness-section" aria-labelledby="harness-checkpoint">
    <h3 id="harness-checkpoint">{t('harness.checkpoint')}</h3>
    {task.forkedFrom&&origin&&<a className="harness-origin" href={harnessRoute(origin.projectId,origin.id)} onClick={event=>openTask(event,harnessRoute(origin.projectId,origin.id))}>{t('harness.openOrigin')} · {origin.title}</a>}
    {checkpoint&&<p className="muted small">{t('harness.base')} <code>{checkpoint.baseCommit}</code> · {t('harness.digest')} <code>{checkpoint.specDigest}</code></p>}
    {canFork&&<ForkForm key={task.id} task={task} busy={busy} send={send}/>}
    {checkpoint&&<CheckpointComparison task={task}/>}
    {!task.forkedFrom&&checkpoint&&<CheckpointJoin task={task} tasks={tasks} busy={busy} send={send}/>}
  </section>;
}

function CheckpointJoin({task,tasks,busy,send}:{task:HarnessTask;tasks:HarnessTask[];busy:boolean;send:(target:Target)=>void}){
  const {t}=useLocale(),[name,setName]=useState(''),[included,setIncluded]=useState<string[]>([]);
  const latest=task.joins?.at(-1),required=task.template?.parallelJoin;
  const forks=tasks.filter(item=>item.forkedFrom?.taskId===task.id);
  if (task.status==='completed'&&!latest) return null;
  const freeze=(event:FormEvent<HTMLFormElement>)=>{
    event.preventDefault();
    if (name.trim()&&included.length) {
      const strategy=required??(new FormData(event.currentTarget).get('strategy')==='collect_all'?'collect_all':'all_success');
      send({type:'freeze_join',expectedVersion:task.version,taskId:task.id,join:{name:name.trim(),branchIds:[task.id,...included],strategy}});
    }
  };
  return <div className="harness-comparison">
    {latest&&<p role="status">{latest.name} · {t(`harness.joinStatus.${latest.status}`)}</p>}
    {latest?.status==='pending'?<div className="harness-controls">
      <button type="button" disabled={busy} onClick={()=>send({type:'resolve_join',expectedVersion:task.version,taskId:task.id,joinId:latest.id})}>{t('harness.resolveJoin')}</button>
    </div>:task.status!=='completed'&&<details>
      <summary>{t('harness.freezeJoin')}</summary>
      <form className="harness-form" onSubmit={freeze}><fieldset disabled={busy}>
        <label>{t('harness.joinName')}<input maxLength={120} required value={name} onChange={event=>setName(event.target.value)}/></label>
        {!required&&<label>{t('harness.joinGateStrategy')}<select name="strategy">
          <option value="all_success">{t('harness.joinStrategy.all_success')}</option>
          <option value="collect_all">{t('harness.joinStrategy.collect_all')}</option>
        </select></label>}
        <p className="muted small">{t('harness.joinMembers',task.title)}</p>
        <select aria-label={t('harness.joinBranches')} size={Math.min(5,forks.length)} multiple value={included}
          onChange={event=>setIncluded(Array.from(event.target.selectedOptions,option=>option.value))}>
          {forks.map(item=><option key={item.id} value={item.id}>{item.title}</option>)}
        </select>
        <div className="harness-form-submit"><button type="submit" disabled={!name.trim()||!included.length||included.length>7}>{t('harness.freezeJoin')}</button></div>
      </fieldset></form>
    </details>}
  </div>;
}

function ForkForm({task,busy,send}:{task:HarnessTask;busy:boolean;send:(target:Target)=>void}){
  const {t}=useLocale();
  const fork=(event:FormEvent<HTMLFormElement>)=>{
    event.preventDefault();
    const data=new FormData(event.currentTarget),title=String(data.get('title')??'').trim(),text=String(data.get('text')??'').trim();
    if(title)send({type:'fork',expectedVersion:task.version,taskId:task.id,title,text:text||undefined,...readHarnessAgentOptions(data)});
  };
  return <details>
    <summary>{t('harness.fork')}</summary>
    <form className="harness-form" onSubmit={fork}><fieldset disabled={busy}>
      <p className="muted small">{t('harness.forkHint')}</p>
      <label>{t('harness.forkTitle')}<input name="title" maxLength={4096} required/></label>
      <label>{t('harness.variant')}<textarea name="text" rows={2}/></label>
      <HarnessAgentOptions projectId={task.projectId} source={task}/>
      <div className="harness-form-submit"><button className="primary" type="submit">{t('harness.createFork')}</button></div>
    </fieldset></form>
  </details>;
}

function CheckpointComparison({task}:{task:HarnessTask}){
  const {t,locale}=useLocale(),{state}=useHarnessProject();
  const [strategy,setStrategy]=useState<HarnessJoinStrategy>('all_success'),[retry,setRetry]=useState(0);
  const [read,setRead]=useState<{key:string;result?:HarnessComparison;error?:unknown}>();
  const path=harnessApi(task.projectId)+'/tasks/'+encodeURIComponent(task.id)+'/comparison?strategy='+strategy;
  const key=JSON.stringify([path,state.snapshot?.cursor,retry]);
  useEffect(()=>{
    const controller=new AbortController();
    void api(path,undefined,AbortSignal.any([controller.signal,AbortSignal.timeout(12_000)])).then((result:HarnessComparison)=>{
      if(result.strategy!==strategy||!Number.isSafeInteger(result.cursor)||!Array.isArray(result.groups))throw new Error('Invalid Harness comparison');
      if(!controller.signal.aborted)setRead({key,result});
    }).catch(error=>{if(!controller.signal.aborted)setRead({key,error});});
    return()=>controller.abort();
  },[path,key,strategy]);
  const current=read?.key===key?read:undefined,groups=current?.result?.groups;
  return <section className="harness-comparison" aria-labelledby="harness-comparison">
    <h4 id="harness-comparison">{t('harness.compareBranches')}</h4>
    <label className="harness-project-select">{t('harness.joinStrategy')}
      <select value={strategy} onChange={event=>setStrategy(event.target.value==='collect_all'?'collect_all':'all_success')}>
        <option value="all_success">{t('harness.joinStrategy.all_success')}</option>
        <option value="collect_all">{t('harness.joinStrategy.collect_all')}</option>
      </select>
    </label>
    {!current?<p role="status" className="muted">{t('harness.comparisonLoading')}</p>:null}
    {current?.error?<div role="alert" className="notice error">{formatDisplayError(current.error,locale)}<button type="button" onClick={()=>setRetry(value=>value+1)}>{t('common.retry')}</button></div>:null}
    {groups?.length===0?<p role="status" className="muted">{t('harness.comparisonEmpty')}</p>:null}
    {groups?.map(group=><div className="harness-comparison" key={group.checkpoint.reviewRunId}>
      {(groups.length>1||!task.forkedFrom)&&<p className="muted small">{t('harness.base')} <code>{group.checkpoint.baseCommit}</code> · {t('harness.digest')} <code>{group.checkpoint.specDigest}</code></p>}
      <p role="status"><span className="harness-chip" data-tone={group.status==='blocked'?'warning':group.status==='succeeded'?'success':'neutral'}>{t(`harness.joinStatus.${group.status}`)}</span></p>
      <div className="harness-columns">{group.branches.map(branch=>{
        const verify=branch.verification,href=harnessRoute(task.projectId,branch.taskId);
        const branchTask=state.snapshot?.tasks.find(item=>item.id===branch.taskId);
        return <section className="harness-run-inspector" key={branch.taskId}>
          <h5><a href={href} onClick={event=>openTask(event,href)}>{branch.title}</a></h5>
          {branchTask&&<HarnessAgentConfiguration task={branchTask}/>}
          <p className="muted small">{t(`harness.branchOutcome.${branch.outcome}`)}{branch.accepted?` · ${t('harness.completed')}`:''}</p>
          {verify&&<>
            <RunStatus run={verify}/>
            {!verify.current&&<p className="muted small">{t('harness.verificationHistorical')}</p>}
            {verify.error&&<p className="notice error">{verify.error}</p>}
            {verify.output?<pre tabIndex={0} aria-label={t('harness.verify')}>{verify.output}</pre>:<p className="muted">{t('harness.noOutput')}</p>}
            {verify.outputTruncated&&<p className="muted small">{t('harness.verificationPreview')}</p>}
          </>}
        </section>;
      })}</div>
    </div>)}
  </section>;
}
