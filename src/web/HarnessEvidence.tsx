import {useEffect,useMemo,useRef,useState,type ReactNode} from 'react';
import type {HarnessGatewayAudit,HarnessRun,HarnessTask} from '../harness.ts';
import {api} from './api.ts';
import {DiffView} from './GitHistory.tsx';
import {HarnessArtifacts} from './HarnessArtifacts.tsx';
import {harnessApi,harnessRoute} from './harnessProject.tsx';
import {useLocale} from './i18n/LocaleProvider.tsx';
import {formatDisplayError} from './i18n/errors.ts';
import {navigate} from './navigation.ts';
import {textDiff} from './textDiff.ts';

export function HarnessTime({value}:{value:string}){
  const {locale}=useLocale(),date=new Date(value);
  return <time dateTime={value}>{Number.isFinite(date.valueOf())?date.toLocaleString(locale):value}</time>;
}

export function savedSpec(run?:HarnessRun):string|undefined{
  if(run?.status!=='succeeded'||!run.output)return;
  if(run.step==='spec')return run.output;
  if(run.step!=='respond')return;
  try{const value=JSON.parse(run.output);if(typeof value?.spec==='string')return value.spec;}catch{/* Raw output remains available in the run inspector. */}
}

export function ReviewComparison({task,baseline}:{task:HarnessTask;baseline?:string}){
  const {t}=useLocale(),[showDiff,setShowDiff]=useState(false);
  const [original,current,completedReview]=useMemo(()=>{
    const runs=new Map(task.runs.map(run=>[run.id,run]));
    const latestReview=task.runs.filter(run=>run.step==='review').at(-1);
    const latest=task.runs.map(savedSpec).filter(Boolean).at(-1)??baseline;
    const seen=new Set<string>();
    let source=latestReview,parentSpec:string|undefined;
    while(source?.parentId&&!seen.has(source.parentId)){
      seen.add(source.parentId);source=runs.get(source.parentId);
      parentSpec=savedSpec(source);
      if(parentSpec)break;
    }
    return [parentSpec??baseline??latest,latest,latestReview?.status==='succeeded'||!!task.forkedFrom] as const;
  },[task.runs,task.forkedFrom,baseline]);
  const diff=useMemo(()=>showDiff&&original!==undefined&&current!==undefined?textDiff(original,current):null,[showDiff,original,current]);
  return <section id="harness-review" className="harness-section" aria-labelledby="harness-review-heading" tabIndex={-1}>
    <h3 id="harness-review-heading">{t('harness.review')}</h3>
    <div className="harness-columns">
      <div>
        <h4>{t('harness.originalSpec')}</h4>
        {original?<pre tabIndex={0} aria-label={t('harness.originalSpec')}>{original}</pre>:<p className="muted">{t('harness.noSpec')}</p>}
        {current&&current!==original&&<>
          <details><summary>{t('harness.currentSpec')}</summary><pre tabIndex={0} aria-label={t('harness.currentSpec')}>{current}</pre></details>
          <details onToggle={event=>setShowDiff(event.currentTarget.open)}><summary>{t('harness.specDiff')}</summary>
            {diff?.truncated?<p className="muted small">{t('harness.diffTruncated')}</p>:null}
            {diff?<div className="harness-diff" tabIndex={0} aria-label={t('harness.specDiff')}><DiffView content={diff}/></div>:null}
          </details>
        </>}
      </div>
      <div>
        <h4>{t('harness.findings')}</h4>
        {task.findings.length?<ul className="harness-findings">{task.findings.map(finding=>{
          const response=task.responses.find(item=>item.findingId===finding.findingId);
          return <li key={finding.findingId}>
            <h5>{finding.findingId} <span className="harness-chip" data-tone={finding.severity==='minor'?'neutral':'warning'}>{t(`harness.severity.${finding.severity}`)}</span></h5>
            <dl className="harness-metadata">
              <dt>{t('harness.location')}</dt><dd>{finding.location}</dd>
              <dt>{t('harness.evidence')}</dt><dd>{finding.evidence}</dd>
              <dt>{t('harness.suggestion')}</dt><dd>{finding.suggestion}</dd>
              <dt>{t('harness.response')}</dt><dd>{response?<><strong>{t(`harness.disposition.${response.disposition}`)}</strong><p>{response.reason}</p></>:<span className="muted">{t('harness.noResponse')}</span>}</dd>
            </dl>
          </li>;
        })}</ul>:<p className="muted">{t(completedReview?'harness.noFindings':'harness.findingsPending')}</p>}
      </div>
    </div>
  </section>;
}

const runTone=(status:HarnessRun['status'])=>status==='succeeded'?'success':status==='failed'||status==='unknown'||status==='blocked'?'warning':'neutral';
export function RunStatus({run}:{run:Pick<HarnessRun,'status'>}){
  const {t}=useLocale();
  return <span className="harness-chip" data-tone={runTone(run.status)}>{t(`harness.run.${run.status}`)}</span>;
}

type RunNode={key:string;run:HarnessRun;task:HarnessTask;fork:boolean};
const nodeKey=(taskId:string,runId:string)=>taskId+'/'+runId;
export type CheckpointAction=(task:HarnessTask,run:HarnessRun)=>ReactNode;

export function HarnessTopology({primaryTask,shown,tasks,checkpointAction}:{primaryTask?:HarnessTask;shown:HarnessTask[];tasks:HarnessTask[];checkpointAction?:CheckpointAction}){
  const {t}=useLocale(),[selected,setSelected]=useState<{key:string;subagentId?:string}>(),[zoom,setZoom]=useState(1);
  const viewport=useRef<HTMLDivElement>(null);
  const origin=primaryTask?.forkedFrom&&tasks.find(item=>item.id===primaryTask.forkedFrom?.taskId);
  const {nodes,descendants}=useMemo(()=>{
    const nodes=shown.flatMap(task=>task.runs.map(run=>({key:nodeKey(task.id,run.id),run,task,fork:false})));
    const ids=new Set(nodes.map(node=>node.key)),descendants=new Map<string|undefined,RunNode[]>();
    for(const node of nodes){
      const parentId=node.run.parentId&&nodeKey(node.task.id,node.run.parentId);
      const source=node.task.runs[0]?.id===node.run.id?node.task.forkedFrom:undefined;
      const checkpoint=source&&nodeKey(source.taskId,source.runId);
      const parent=parentId&&ids.has(parentId)?parentId:checkpoint&&ids.has(checkpoint)?checkpoint:undefined;
      node.fork=!!parent&&parent===checkpoint;
      const siblings=descendants.get(parent);
      if(siblings)siblings.push(node);else descendants.set(parent,[node]);
    }
    return {nodes,descendants};
  },[shown]);
  const included=new Set(shown.filter(task=>task.runs.length).map(task=>task.id));
  const current=nodes.find(node=>node.key===selected?.key)??nodes.at(-1);
  const subagent=current?.run.subagents?.find(item=>item.nativeSessionId===selected?.subagentId);
  const select=(key:string,subagentId?:string)=>{
    setSelected({key,subagentId});
    if(matchMedia('(max-width: 820px)').matches)requestAnimationFrame(()=>document.getElementById('harness-run-detail')?.focus());
  };
  const renderNodes=(parent?:RunNode)=>{
    const branches=descendants.get(parent?.key)??[];
    return branches.length?<ul className="harness-run-tree" data-branch={branches.length>1} data-edge={branches.length===1&&branches[0].fork?'fork':undefined}>
      {branches.map(node=>{
        const {key,run,task,fork}=node;
        const branchForks=tasks.filter(item=>item.forkedFrom?.taskId===task.id&&item.forkedFrom.runId===run.id&&!included.has(item.id));
        const subagents=run.subagents?.filter(item=>/^[a-zA-Z0-9-]{1,128}$/.test(item.nativeSessionId))??[];
        const elapsed=(run.endedAt?Date.parse(run.endedAt)-Date.parse(run.startedAt):NaN)/1000;
        const handoff=typeof run.manifest.handoffDigest==='string'?run.manifest.handoffDigest:undefined;
        return <li key={key} data-edge={fork?'fork':undefined}>
        <button type="button" className="harness-run-node" data-run-id={run.id} data-parent-id={parent?.run.id} aria-pressed={current?.key===key&&!subagent} aria-controls="harness-run-detail" onClick={()=>select(key)}>
          <span>{shown.length>1?<small>{task.title}</small>:null}<strong>{t(`harness.step.${run.step}`)}</strong><small>{t(`harness.adapter.${run.adapter}`)}{run.round>0?` · ${t('harness.round',run.round)}`:''}{elapsed>=0?` · ${t('harness.seconds',Math.round(elapsed))}`:''}</small>
            {parent?<small title={handoff}>{t(fork?'harness.topologyFork':'harness.topologyHandoff')}</small>:null}
          </span>
          <RunStatus run={run}/>
        </button>
        {renderNodes(node)}
        {!!branchForks.length&&<ul className="harness-topology-related">{branchForks.map(item=><li className="harness-fork-edge" key={item.id}><TopologyLink href={harnessRoute(item.projectId,item.id)} title={t('harness.topologyFork')} detail={item.title}/></li>)}</ul>}
        {!!subagents.length&&<ul className="harness-topology-related">{subagents.map(child=><li className="harness-subagent-edge" key={child.nativeSessionId}>
          <button type="button" className="harness-topology-link" aria-controls="harness-run-detail" aria-pressed={current?.key===key&&subagent?.nativeSessionId===child.nativeSessionId} onClick={()=>select(key,child.nativeSessionId)}>
            <span><strong>{t('harness.topologySubagent')}</strong><small>{child.nativeSessionId}</small></span>
            {child.status?<span className="harness-chip">{child.status}</span>:null}
          </button>
        </li>)}</ul>}
      </li>;})}
    </ul>:null;
  };
  return <>
    {current||origin?<>
      <div className="harness-controls harness-zoom-controls">
        <button type="button" onClick={()=>{setZoom(1);viewport.current?.scrollTo(0,0);}}>{t('harness.fitView')}</button>
        <button type="button" aria-label={t('harness.zoomOut')} disabled={zoom<=.75} onClick={()=>setZoom(value=>Math.max(.75,value-.25))}>−</button>
        <output aria-label={t('harness.zoomLevel')}>{zoom*100}%</output>
        <button type="button" aria-label={t('harness.zoomIn')} disabled={zoom>=2} onClick={()=>setZoom(value=>Math.min(2,value+.25))}>+</button>
      </div>
      <div className="harness-topology-grid">
        <div role="region" aria-label={t('harness.scrollableTopology')} className="harness-topology-viewport" tabIndex={0} ref={viewport}>
          <div className="harness-topology-canvas" style={{zoom,width:`${zoom*100}%`}}>
            {origin&&<div className="harness-fork-source"><TopologyLink href={harnessRoute(origin.projectId,origin.id)} title={t('harness.topologyForkSource')} detail={origin.title}/></div>}
            {current?renderNodes():<p className="muted">{t('harness.noRuns')}</p>}
          </div>
        </div>
        {current?<RunInspector key={current.key} task={current.task} run={current.run} parent={current.task.runs.find(run=>run.id===current.run.parentId)} subagent={subagent} checkpoint={subagent?null:checkpointAction?.(current.task,current.run)}/>:null}
      </div>
    </>:<p className="muted">{t('harness.noRuns')}</p>}
  </>;
}

function TopologyLink({href,title,detail}:{href:string;title:string;detail:string}){
  return <a href={href} className="harness-topology-link" onClick={event=>{
    if(event.defaultPrevented||event.button||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return;
    event.preventDefault();navigate(href);
  }}><span><strong>{title}</strong><small>{detail}</small></span></a>;
}

function RunInspector({task,run,parent,subagent,checkpoint}:{task:HarnessTask;run:HarnessRun;parent?:HarnessRun;subagent?:NonNullable<HarnessRun['subagents']>[number];checkpoint?:ReactNode}){
  const {t}=useLocale();
  const elapsed=run.endedAt?Date.parse(run.endedAt)-Date.parse(run.startedAt):NaN;
  return <section id="harness-run-detail" className="harness-run-inspector" aria-labelledby="harness-run-heading" tabIndex={-1}>
    <h4 id="harness-run-heading">{t('harness.runDetail')} · {t(`harness.step.${run.step}`)}</h4>
    <dl className="harness-metadata">
      <dt>{t('harness.conversation')}</dt><dd><code>{run.conversationId}</code></dd>
      {run.parentId&&<><dt>{t('harness.parent')}</dt><dd>{parent?t(`harness.step.${parent.step}`):''} <code>{run.parentId}</code></dd></>}
      <dt>{t('harness.started')}</dt><dd><HarnessTime value={run.startedAt}/></dd>
      {run.endedAt&&<><dt>{t('harness.ended')}</dt><dd><HarnessTime value={run.endedAt}/></dd></>}
      {elapsed>=0&&<><dt>{t('harness.duration')}</dt><dd>{t('harness.seconds',Math.round(elapsed/1000))}</dd></>}
      {run.digest&&<><dt>{t('harness.digest')}</dt><dd><code>{run.digest}</code></dd></>}
      {typeof run.manifest.branch==='string'&&<><dt>{t('harness.branch')}</dt><dd><code>{run.manifest.branch}</code></dd></>}
      {typeof run.manifest.worktree==='string'&&<><dt>{t('harness.worktree')}</dt><dd><code>{run.manifest.worktree}</code></dd></>}
      {typeof run.manifest.model==='string'&&<><dt>{t('session.model')}</dt><dd><code>{run.manifest.model}</code></dd></>}
      {typeof run.manifest.effort==='string'&&<><dt>{t('session.effort')}</dt><dd><code>{run.manifest.effort}</code></dd></>}
      {subagent&&<><dt>{t('harness.topologySubagent')}</dt><dd><code>{subagent.nativeSessionId}</code>{subagent.status?` · ${subagent.status}`:''}</dd></>}
    </dl>
    <NativeRunEvidence key={subagent?.nativeSessionId??run.id} task={task} run={run} subagentId={subagent?.nativeSessionId}/>
    <HarnessArtifacts projectId={task.projectId} taskId={task.id} run={run}/>
    {checkpoint}
    {run.adapter==='codex'||run.adapter==='antigravity'?<RunGatewayAudit task={task} run={run}/>:null}
    {typeof run.manifest.worktree==='string'?<HarnessTaskDiff task={task} inInspector/>:null}
    {run.error?<p className="notice error">{run.error}</p>:null}
    {run.reconciliation&&<>
      <h5>{t(`harness.receipt.${run.reconciliation.outcome}`)}</h5>
      <p className="harness-receipt">{run.reconciliation.evidence}</p>
      {run.reconciliation.previousError&&run.reconciliation.previousError!==run.error&&<p className="muted small">{run.reconciliation.previousError}</p>}
    </>}
    <h5>{t('harness.output')}</h5>
    {run.output?<pre tabIndex={0} aria-label={t('harness.output')}>{run.output}</pre>:<p className="muted">{t('harness.noOutput')}</p>}
    <details><summary>{t('harness.manifest')}</summary><SecurityRequirements projection={run.manifest.projection}/><pre tabIndex={0}>{JSON.stringify(run.manifest,null,2)}</pre></details>
  </section>;
}

type NativeRun={conversationUrl?:string;reason?:string;messages?:{id:string;role:'user'|'agent';text:string}[]};
function NativeRunEvidence({task,run,subagentId}:{task:HarnessTask;run:HarnessRun;subagentId?:string}){
  const {t}=useLocale();
  const [evidence,setEvidence]=useState<NativeRun>(),[failed,setFailed]=useState(false),[reload,retry]=useState(0);
  const path=harnessApi(task.projectId)+'/tasks/'+encodeURIComponent(task.id)+'/runs/'+encodeURIComponent(run.id)+'/conversation'+(subagentId?'?subagentId='+encodeURIComponent(subagentId):'');
  const nativeId=run.binding?.nativeSessionId;
  useEffect(()=>{
    if(!nativeId)return;
    const controller=new AbortController();
    void api(path,undefined,AbortSignal.any([controller.signal,AbortSignal.timeout(12_000)])).then((value:NativeRun)=>{
      if(!controller.signal.aborted){setEvidence(value);setFailed(false);}
    }).catch(()=>{if(!controller.signal.aborted){setEvidence(undefined);setFailed(true);}});
    return()=>controller.abort();
  },[path,nativeId,run.status,reload]);
  const href=evidence?.conversationUrl;
  return <section className="harness-native-run">
    <h5>{t('harness.nativeEvidence')}</h5>
    {!nativeId||evidence&&!href?<p className="muted small">{t('harness.noNativeEvidence')}{evidence?.reason?<><br/>{evidence.reason}</>:null}</p>:null}
    {nativeId&&!evidence&&!failed?<p className="muted small" role="status">{t('harness.nativeLoading')}</p>:null}
    {failed?<div className="notice error" role="alert">{t('harness.nativeReadFailed')} <button type="button" onClick={()=>retry(value=>value+1)}>{t('common.retry')}</button></div>:null}
    {href&&/^\/(?:sessions|agent-conversations)\/[a-zA-Z0-9-]+$/.test(href)?<a href={href} onClick={event=>{
      if(event.defaultPrevented||event.button||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return;
      event.preventDefault();navigate(href);
    }}>{t('harness.openSession')}</a>:null}
    {evidence?.messages?.length?<details><summary>{t('harness.nativePreview')}</summary><ol className="harness-native-messages">{evidence.messages.map(message=><li key={message.id}><strong>{message.role==='user'?t('agents.you'):t(`harness.adapter.${run.adapter}`)}</strong><div className="prose">{message.text}</div></li>)}</ol></details>:null}
  </section>;
}

function RunGatewayAudit({task,run}:{task:HarnessTask;run:HarnessRun}){
  const {t}=useLocale();
  const [open,setOpen]=useState(false),[reload,retry]=useState(0);
  const [records,setRecords]=useState<HarnessGatewayAudit[]>(),[failed,setFailed]=useState(false);
  const path=harnessApi(task.projectId)+'/tasks/'+encodeURIComponent(task.id)+'/runs/'+encodeURIComponent(run.id)+'/gateway-audit';
  useEffect(()=>{
    if(!open)return;
    const controller=new AbortController();
    void api(path,undefined,AbortSignal.any([controller.signal,AbortSignal.timeout(12_000)])).then(value=>{
      if(!Array.isArray(value.records))throw new Error('Invalid audit');
      if(!controller.signal.aborted){setRecords(value.records);setFailed(false);}
    }).catch(()=>{if(!controller.signal.aborted)setFailed(true);});
    return()=>controller.abort();
  },[open,path,reload,run.status]);
  return <details onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary>{t('harness.gatewayAudit')}</summary>
    {failed?<p className="notice error" role="alert">{t('harness.gatewayAuditFailed')}</p>:null}
    {records?.length?<ul className="harness-gateway-audit">{records.map((item,index)=><li key={index}>
      <strong>{item.tool}</strong> <span className="harness-chip" data-tone={item.outcome==='allowed'?'success':'warning'}>{t(`harness.gateway.${item.outcome}`)}</span>
      <p className="muted small">{t(`harness.step.${item.step}`)} · <HarnessTime value={new Date(item.time).toISOString()}/></p>
      {item.source?<code title={t('harness.evidence')}>{item.source}</code>:null}
    </li>)}</ul>:!failed?<p className="muted small" role="status">{t(records?'harness.gatewayAuditEmpty':'harness.gatewayAuditLoading')}</p>:null}
    {records||failed?<button type="button" onClick={()=>retry(value=>value+1)}>{t('common.refresh')}</button>:null}
  </details>;
}

const securityRequirements={admission:'harness.securityAdmission',requiredDuringExecution:'harness.securityDuringExecution',outputInspection:'harness.securityOutputInspection'} as const;
function SecurityRequirements({projection}:{projection:unknown}){
  const {t}=useLocale();
  if(!projection||typeof projection!=='object'||!('security' in projection)||!projection.security||typeof projection.security!=='object')return null;
  const security=projection.security as Record<string,unknown>;
  return Object.entries(securityRequirements).map(([key,label])=>{
    const value=security[key],requirements=Array.isArray(value)?value.filter((item):item is string=>typeof item==='string'):[];
    return requirements.length?<div key={key}><h5>{t(label)}</h5><ul className="harness-files">{requirements.map(item=><li key={item}>{item}</li>)}</ul></div>:null;
  });
}

type GitDiff={baseCommit:string;files:string[];patch:string};
export function VerificationEvidence({task}:{task:HarnessTask}){
  const {t}=useLocale();
  const verify=task.runs.filter(run=>run.step==='verify');
  return <section className="harness-section" aria-labelledby="harness-verify">
    <h3 id="harness-verify">{t('harness.verify')}</h3>
    {!verify.length?<p className="muted">{t('harness.noVerify')}</p>:verify.reverse().map((run,index)=><details key={run.id} open={index===0||undefined}>
      <summary><RunStatus run={run}/> <HarnessTime value={run.endedAt??run.startedAt}/></summary>
      {run.error?<p className="notice error">{run.error}</p>:null}
      {run.output?<pre tabIndex={0} aria-label={t('harness.verify')}>{run.output}</pre>:<p className="muted">{t('harness.noOutput')}</p>}
    </details>)}
    {task.runs.some(run=>typeof run.manifest.worktree==='string')&&<HarnessTaskDiff task={task}/>}
  </section>;
}

function HarnessTaskDiff({task,inInspector=false}:{task:HarnessTask;inInspector?:boolean}){
  const {t,locale}=useLocale();
  const controller=useRef<AbortController|null>(null);
  const [diff,setDiff]=useState<GitDiff>(),[loading,setLoading]=useState(false),[error,setError]=useState<unknown>();
  useEffect(()=>()=>controller.current?.abort(),[]);
  const loadDiff=async()=>{
    if(controller.current)return;
    const request=new AbortController();controller.current=request;setLoading(true);setError(undefined);
    try{
      const path=harnessApi(task.projectId)+'/tasks/'+encodeURIComponent(task.id)+'/diff';
      const value:GitDiff=await api(path,undefined,AbortSignal.any([request.signal,AbortSignal.timeout(12_000)]));
      if(typeof value.baseCommit!=='string'||typeof value.patch!=='string'||!Array.isArray(value.files))throw new Error('Invalid Git diff');
      if(!request.signal.aborted)setDiff(value);
    }catch(cause){if(!request.signal.aborted)setError(cause);}
    finally{if(!request.signal.aborted){controller.current=null;setLoading(false);}}
  };
  return <details>
      <summary>{t(inInspector?'harness.nodeWorkspaceDiff':'harness.gitDiff')}</summary>
      <button type="button" disabled={loading} onClick={()=>void loadDiff()}>{t(loading?'common.refreshing':'harness.loadDiff')}</button>
      {error?<p role="alert" className="notice error">{formatDisplayError(error,locale)}</p>:null}
      {diff&&<>
        <p className="harness-diff-base muted small">{t('harness.base')} <code>{diff.baseCommit}</code></p>
        {diff.files.length?<ul className="harness-files">{diff.files.map(file=><li key={file}><code>{file}</code></li>)}</ul>:<p className="muted">{t('harness.noDiff')}</p>}
        {diff.patch?<pre className="harness-patch" tabIndex={0} aria-label={t('harness.gitDiff')}>{diff.patch}</pre>:null}
      </>}
    </details>;
}

type Handoff={text:string;digest:string;runId:string};
export function ReviewHandoff({task}:{task:HarnessTask}){
  const {t,locale}=useLocale();
  const [handoff,setHandoff]=useState<Handoff>(),[loading,setLoading]=useState(false),[error,setError]=useState<unknown>(),[copied,setCopied]=useState<'success'|'select'>();
  const controller=useRef<AbortController|null>(null),source=useRef<HTMLTextAreaElement>(null);
  useEffect(()=>()=>controller.current?.abort(),[]);
  const load=async()=>{
    if(controller.current)return;
    const request=new AbortController();controller.current=request;setLoading(true);setError(undefined);setCopied(undefined);
    try{
      const path=harnessApi(task.projectId)+'/tasks/'+encodeURIComponent(task.id)+'/handoff';
      const value:Handoff=await api(path,undefined,AbortSignal.any([request.signal,AbortSignal.timeout(12_000)]));
      if(typeof value.text!=='string'||typeof value.digest!=='string'||typeof value.runId!=='string')throw new Error('Invalid review handoff');
      if(!request.signal.aborted)setHandoff(value);
    }catch(cause){if(!request.signal.aborted)setError(cause);}
    finally{if(!request.signal.aborted){controller.current=null;setLoading(false);}}
  };
  const copy=async()=>{
    if(!handoff)return;
    try{await navigator.clipboard.writeText(handoff.text);setCopied('success');}
    catch{source.current?.focus();source.current?.select();setCopied('select');}
  };
  return <details className="harness-handoff">
    <summary>{t('harness.handoff')}</summary>
    <div>
      <p className="muted small">{t('harness.handoffHint')}</p>
      <p className="muted small">{t('harness.personalTier')}</p>
      <button type="button" disabled={loading} onClick={()=>void load()}>{t(loading?'common.refreshing':'harness.loadHandoff')}</button>
      {error?<p role="alert" className="notice error">{formatDisplayError(error,locale)}</p>:null}
      {handoff&&<>
        <p className="muted small">{t('harness.handoffDigest')} <code>{handoff.digest}</code> · <code>{handoff.runId}</code></p>
        <label>{t('harness.handoff')}<textarea ref={source} value={handoff.text} readOnly rows={8}/></label>
        <div className="harness-controls"><button type="button" onClick={()=>void copy()}>{t('harness.copyHandoff')}</button>{copied&&<span role="status">{t(`panels.copy.${copied}`)}</span>}</div>
      </>}
    </div>
  </details>;
}
