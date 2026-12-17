import { mkdir, realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { harnessAgentCapabilities,harnessStepRoles as roles, type AgentExecutor, type HarnessDispatchQuota, type HarnessRun, type HarnessStep, type HarnessTask, type RunResult } from '../harness.ts';
import type { Projects } from '../projects.ts';
import { artifactLimit, checkedContent, HarnessKnowledge, sha256 } from '../shared/knowledge.ts';
import { loadRunCapabilities } from '../shared/capabilities.ts';
import { HarnessGateway } from '../shared/gateway.ts';
import { HarnessStore } from './store.ts';
import { assertStepCapabilities, reviewRoundLimit, workflowPolicy } from './workflow.ts';
import { diffLimit, frozenSource, projectBrief, taskWorkspace, workspaceDiff } from './workspace.ts';
import type {MaintenanceAdmission as Maintenance} from '../shared/maintenance.ts';

type Executors = Record<'codex'|'antigravity'|'local',AgentExecutor>;
const instructions: Record<HarnessStep,string> = {
  spec:'Write a specification with scope, constraints and verifiable acceptance criteria. Return the complete Markdown document.',
  review:'Independently review the supplied specification. Return only JSON {"findings":[{"findingId":"F1","severity":"blocker|major|minor","location":"…","evidence":"…","suggestion":"…"}]}. Preserve IDs for unresolved findings; use an empty list for no findings.',
  respond:'Revise the specification and answer every finding by ID. Return only JSON {"spec":"complete revised specification","responses":[{"findingId":"…","disposition":"accept|dispute","reason":"…"}]}.',
  plan:'Produce an actionable implementation plan for the human-approved specification. Return the complete Markdown plan.',
  implement:'Implement the approved specification and plan in the assigned worktree. Leave the changes there for verification and human inspection. Return a summary of changes and any gaps.',
  verify:'Verify the worktree changes against the approved specification and record each check and result.',
};
const successful = (task:HarnessTask) => task.runs.filter(run=>run.status==='succeeded' && run.output && run.digest);

function handoff(task:HarnessTask,step:HarnessStep,brief:string, rules:string, skills:{name:string;digest:string}[],sources:HarnessRun[]) {
  const latest = (steps:HarnessStep[]) => sources.findLast(run=>steps.includes(run.step));
  const spec = latest(['spec','respond']);
  const chosen = [spec, ...(step==='respond' || (step==='spec' && task.gate) ? [latest(['review'])] : []),
    ...(step==='implement' || step==='verify' ? [latest(['plan'])] : []), ...(step==='verify' ? [latest(['implement'])] : [])];
  const inputs:Record<string,string> = Object.create(null);
  const artifacts = [...new Set(chosen.filter((entry):entry is HarnessRun=>!!entry))].map(run=>{
    inputs[run.id]=run.digest!;
    return {id:run.id,step:run.step,sha256:run.digest,content:run.output};
  });
  for (const skill of skills) inputs['skill/'+skill.name]=skill.digest;
  const packet = {
    task:task.title,requirements:task.requirements,variant:task.variant,step,role:roles[step],criteria:instructions[step],brief,
    operatorDecision:step==='review'?undefined:task.note,
    rules,skills:skills.map(skill=>({id:'skill/'+skill.name,sha256:skill.digest})),artifacts,
  };
  // Larger documents stay available by exact ID over MCP. Preserve complete evidence in the archive.
  for (const item of [...artifacts].sort((a,b)=>(b.content?.length??0)-(a.content?.length??0))) {
    if (Buffer.byteLength(JSON.stringify(packet)) <= 80*1024) break;
    item.content=undefined;
  }
  const referencedRules=Buffer.byteLength(JSON.stringify(packet))>80*1024 && !!packet.rules;
  if (referencedRules) {
    inputs['rules/project']=sha256(packet.rules);
    packet.rules='Read the frozen rules with artifact_read, id rules/project';
  }
  const prompt=JSON.stringify(packet);
  if (Buffer.byteLength(prompt)>artifactLimit) throw new Error('Project handoff metadata exceeds the context budget');
  return {prompt,inputs,requiresArtifactRead:referencedRules || artifacts.some(item=>item.content===undefined)};
}

type Options = {dir:string;projects:Projects;store:HarnessStore;knowledge:HarnessKnowledge;gateway:HarnessGateway;executors:Executors;foregroundBusy?:()=>boolean;maintenance?:Maintenance;
  quota?:(adapter:keyof Executors)=>Promise<HarnessDispatchQuota>;
  inspect?:(run:HarnessRun,signal:AbortSignal)=>Promise<RunResult|{status:'observing'}|undefined>|undefined;observationIntervalMs?:number};
export class HarnessDispatcher {
  private options: Options;
  private active=new Map<keyof Executors,{account?:string;cancel:AbortController;done:Promise<void>}>();
  private waiting=new Map<keyof Executors,{reason:'foreground'|'quota'|'uncertain'|'occupied'; retryAt?:number}>();
  private scheduling?:Promise<void>;
  private rescan=false;
  private timer?:NodeJS.Timeout;
  private closed = false;
  private recovery:HarnessTask[];
  private observers=new Map<string,NodeJS.Timeout>();
  private unsubscribe: () => void;
  constructor(options:Options) {
    this.options = options;
    this.recovery=options.store.unknownTasks();
    this.unsubscribe = options.store.onChange(()=>this.wake());
    this.wake();
  }
  wake() {
    if (this.closed) return;
    if (this.scheduling) {this.rescan=true;return;}
    clearTimeout(this.timer);
    let retry=Infinity;
    const schedule=async()=>{
      for (const task of this.recovery.splice(0)) {
        if (this.closed) return;
        await this.inspectInterrupted(task);
      }
      const candidates=[...this.options.store.queuedSteps()].filter(([adapter])=>!this.active.has(adapter));
      this.waiting.clear();
      await Promise.all(candidates.map(async([adapter,job])=>{
        const retryMaintenance=()=>{retry=Math.min(retry,500);};
        if(this.options.maintenance?.accepting===false)return retryMaintenance();
        const foreground=()=>adapter!=='local'&&harnessAgentCapabilities[adapter].foregroundPriority&&this.options.foregroundBusy?.();
        const retryForeground=()=>{this.waiting.set(adapter,{reason:'foreground'});retry=Math.min(retry,500);};
        if (foreground()) return retryForeground();
        const dispatch:HarnessDispatchQuota=await this.options.quota?.(adapter).catch(()=>({quota:'unknown'}))??{quota:'unknown'};
        if (this.closed) return;
        if (foreground()) return retryForeground();
        const {account,quota,retryAt}=dispatch;
        if (quota==='exhausted') {
          this.waiting.set(adapter,{reason:'quota',retryAt});
          retry=Math.min(retry,Math.max(1000,Math.min(30_000,(retryAt??Date.now()+30_000)-Date.now())));
          return;
        }
        if (account && this.options.store.accountHeld(account)) {
          this.waiting.set(adapter,{reason:'uncertain'});
          return;
        }
        if (account && [...this.active.values()].some(run=>run.account===account)) {
          this.waiting.set(adapter,{reason:'occupied'});
          return;
        }
        const release=this.options.maintenance?.tryAdmit({source:adapter,operationId:job.taskId,kind:'writing'});
        if(this.options.maintenance&&!release)return retryMaintenance();
        const cancel=new AbortController();
        let failed=false;
        const done=this.execute(job.projectId,job.taskId,dispatch,cancel).catch(error=>{
          failed=true;
          process.emitWarning('Harness dispatch stopped: '+(error instanceof Error?error.message:'storage unavailable'));
        }).finally(()=>{
          this.active.delete(adapter);
          if (!failed) this.wake();
        });
        this.active.set(adapter,{account,cancel,done});
        release?.();
      }));
    };
    // Defer dispatch until the accepting command and its HTTP receipt have returned.
    this.scheduling=Promise.resolve().then(schedule).catch(error=>{
      process.emitWarning('Harness scheduling stopped: '+(error instanceof Error?error.message:'storage unavailable'));
    }).finally(()=>{
      this.scheduling=undefined;
      if (this.closed) return;
      if (this.rescan) {
        this.rescan=false;
        this.wake();
      } else if (Number.isFinite(retry)) {
        this.timer=setTimeout(()=>this.wake(),retry).unref();
      }
    });
  }
  async settled() {
    while (this.scheduling || this.active.size) {
      await this.scheduling;
      await Promise.all([...this.active.values()].map(run=>run.done));
    }
  }
  capacity() {
    return (['codex','antigravity','local'] as const).map(adapter=>({
      adapter,backgroundLimit:1,active:this.active.has(adapter)?1:0,...this.waiting.get(adapter),
    }));
  }
  async close() {
    this.closed = true;
    for(const timer of this.observers.values())clearTimeout(timer);
    this.observers.clear();
    clearTimeout(this.timer);
    this.unsubscribe();
    for (const run of this.active.values()) run.cancel.abort();
    await this.settled();
  }
  private async beforeCodexPrompt(cancel:AbortSignal) {
    while (this.options.foregroundBusy?.()) {
      await delay(500,undefined,{signal:cancel,ref:false});
    }
    cancel.throwIfAborted();
  }
  private async inspectInterrupted(task:HarnessTask) {
    const {inspect,store,dir,projects,knowledge}=this.options, run=task.runs.at(-1);
    if (!inspect || !run?.binding || run.status!=='unknown') return;
    try {
      const observed=await inspect(run,AbortSignal.timeout(10_000));
      if (!observed || observed.status==='unknown' || observed.status==='blocked' || this.closed) return;
      if(observed.status==='observing'){
        const timer=setTimeout(()=>{
          this.observers.delete(run.id);
          if(this.closed)return;
          const latest=store.get(task.projectId,task.id);
          if(latest.status==='unknown'&&latest.runs.at(-1)?.id===run.id){this.recovery.push(latest);this.wake();}
        },this.options.observationIntervalMs??3000);
        this.observers.set(run.id,timer.unref());
        return;
      }
      const evidence='Native inspection confirmed the exact bound turn and workspace after restart';
      const receipt:Record<string,string>={evidence,outcome:'stopped'};
      if (observed.status==='succeeded') {
        const output=checkedContent(observed.output??'');
        if (run.step==='implement') {
          const workspace=await taskWorkspace(dir,projects,task,false);
          if (!(await workspaceDiff(workspace.worktree,workspace.baseCommit)).files.length) return;
        }
        await knowledge.archive(sha256(output),output);
        Object.assign(receipt,{outcome:'succeeded',output});
      }
      store.command(task.projectId,{type:'reconcile',commandId:'inspect-'+run.id,expectedVersion:task.version,taskId:task.id,text:JSON.stringify(receipt)});
    } catch { /* Inconclusive evidence and concurrent operator decisions leave the recorded task authoritative. */ }
  }
  private async execute(projectId:string,taskId:string,dispatch:HarnessDispatchQuota,cancel:AbortController) {
    const {dir,store,projects,executors,gateway,knowledge} = this.options;
    const task = store.get(projectId,taskId), step=task.step;
    const claim = store.claim(projectId,taskId,{workflow:task.template?.workflow??workflowPolicy.id,dispatchPhase:'not_sent',
      role:roles[step],dispatch,reviewRounds:reviewRoundLimit(task),hardTimeoutMs:workflowPolicy.hardTimeoutMs,progressTimeoutMs:workflowPolicy.progressTimeoutMs});
    if (!claim) return;
    const adapter=claim.adapter;
    if (adapter==='human') throw new Error('Human decisions cannot be dispatched');
    let outcomeUncertain = false;
    let timer:NodeJS.Timeout|undefined;
    const hard = setTimeout(()=>cancel.abort(),workflowPolicy.hardTimeoutMs);
    const progress = ()=>{clearTimeout(timer);timer=setTimeout(()=>cancel.abort(),workflowPolicy.progressTimeoutMs);};
    let result: RunResult;
    try {
      const workspace = await taskWorkspace(dir,projects,task,true);
      const projection = await loadRunCapabilities({dataDir:dir,cwd:workspace.worktree,projectId,adapter,step});
      const repositoryBrief=await projectBrief(workspace.worktree,workspace.baseCommit);
      const memoryRevision=knowledge.memoryRevision(projectId);
      const brief = [repositoryBrief,knowledge.brief(projectId,memoryRevision)].filter(Boolean).join('\n\n') || 'Empty project brief';
      const briefRevision = sha256(brief);
      await knowledge.archive(briefRevision,brief);
      const spec=store.specification(projectId,taskId);
      const evidence = [...store.checkpointEvidence(projectId,taskId),...successful(task)].map(run=>
        spec && run.id===spec.runId ? {...run,step:'spec' as const,output:spec.text,digest:spec.digest} : run);
      const packet = handoff(task,step,brief,projection.rules,projection.skills,evidence);
      const ref = sha256(packet.prompt);
      // The handoff itself is immutable and downloadable even when automatic review admission fails.
      await knowledge.archive(ref,packet.prompt);
      if (packet.inputs['rules/project']) await knowledge.archive(packet.inputs['rules/project'],projection.rules);
      for (const run of evidence) {
        if (Object.hasOwn(packet.inputs,run.id)) await knowledge.archive(run.digest!,run.output!);
      }
      for (const skill of projection.skills) await knowledge.archive(skill.digest,skill.text);
      let verifiedDiff:{digest:string;files:string[]}|undefined;
      if (step==='verify') {
        const {patch,files}=await workspaceDiff(workspace.worktree,workspace.baseCommit);
        if (!files.length) throw new Error('No worktree changes to verify');
        verifiedDiff={digest:sha256(patch),files};
        await knowledge.archive(verifiedDiff.digest,patch,diffLimit);
      }
      const cwd = step==='implement' || step==='verify' ? workspace.worktree : join(dir,'harness-sessions',claim.id);
      const run = store.prepare(projectId,taskId,claim.id,{
        ...workspace,executionCwd:cwd,briefRevision,memoryRevision,inputs:packet.inputs,handoffDigest:ref,
        projection:projection.manifest,...(verifiedDiff?{verifiedDiff,scriptChecks:task.template?.scriptChecks??['test']}:{}),
      });
      if (packet.requiresArtifactRead && !projection.tools.includes('artifact_read')) throw new Error('Frozen inputs require artifact_read for automatic execution. The review handoff remains available for manual review.');
      assertStepCapabilities(adapter,step);
      const grant = await gateway.issue({projectId,runId:run.id,step,brief,memoryRevision,artifacts:packet.inputs,policyCurrent:projection.policyCurrent,
        ...(adapter==='local'?{tools:['artifact_read'] as const}:{source:await frozenSource(workspace.worktree,workspace.baseCommit),tools:projection.tools,
          externalTools:projection.externalTools,memoryProposal:{taskId,handoffDigest:ref}})});
      // Pre-plan authors and independent reviewers see frozen inputs; only implementation gets the writable checkout.
      if (cwd!==workspace.worktree) {
        await mkdir(cwd,{recursive:true,mode:0o700});
        if (relative(cwd,await realpath(cwd))!=='') throw new Error('Run workspace is linked');
      }
      if (this.closed || cancel.signal.aborted) throw new Error('Run stopped before dispatch');
      progress();
      const execute=executors[adapter];
      let dispatched=false;
      const beforeDispatch=()=>{
        if (this.closed || cancel.signal.aborted) throw new Error('Run stopped before dispatch');
        if (dispatched) return;
        store.recordDispatch(projectId,taskId,run.id);
        dispatched=outcomeUncertain=true;
        progress();
      };
      if (!execute.recordsDispatch) {
        if (run.binding) throw new Error('The unsent native binding cannot be safely reused by this executor.');
        beforeDispatch();
      }
      result = await execute({task,run,cwd,prompt:packet.prompt,gateway:grant,projection:projection.nativeProjection,signal:cancel.signal,beforeDispatch,
        ...(adapter!=='local'&&harnessAgentCapabilities[adapter].foregroundPriority&&{beforePrompt:()=>this.beforeCodexPrompt(cancel.signal)}),
        onProgress:progress,onBinding:binding=>{store.bind(projectId,taskId,run.id,binding);progress();}});
      if (!dispatched && result.status==='unknown') result={status:'blocked',error:result.error??'The native operation was never dispatched.'};
      if (!dispatched && result.status==='succeeded') throw new Error('The executor returned success without recording native dispatch.');
      outcomeUncertain = result.status==='unknown';
      if (grant && [result.output,result.error,gateway.submitted(run.id)].some(value=>value?.includes(grant.token))) {
        result={status:result.status==='unknown'?'unknown':'failed',error:'Run-scoped credential detected in output'};
      }
      if (result.status==='succeeded') {
        const output = checkedContent(gateway.submitted(run.id)??result.output??'');
        let diffDigest:string|undefined;
        if (step==='implement' || step==='verify') {
          const inspected = await workspaceDiff(workspace.worktree,workspace.baseCommit);
          if (!inspected.files.length && step==='implement') throw new Error('Implementation produced no inspectable changes');
          if (verifiedDiff && sha256(inspected.patch)!==verifiedDiff.digest) throw new Error('Worktree changed during verification');
          if (step==='implement') {
            diffDigest=sha256(inspected.patch);
            await knowledge.archive(diffDigest,inspected.patch,diffLimit);
          }
        }
        await knowledge.archive(sha256(output),output);
        result = {status:'succeeded',output,subagents:result.subagents,diffDigest};
      } else {
        // Diagnostics may originate in native tooling. Reject credential-bearing text before persistence.
        result = {status:result.status,subagents:result.subagents,...(result.error?{error:checkedContent(result.error)}:{}),
          ...(result.output?{output:checkedContent(result.output)}:{})};
      }
    } catch (error) {
      let message = error instanceof Error ? error.message : 'Run preparation failed';
      try { checkedContent(message); } catch { message='Run evidence could not be recorded safely'; }
      result = {status:outcomeUncertain?'unknown':'blocked',error:message};
    } finally {
      clearTimeout(hard);clearTimeout(timer);gateway.revoke(claim.id);
    }
    const finished=store.finish(projectId,taskId,claim.id,result);
    if (!this.closed && this.options.inspect && finished.status==='unknown' && finished.runs.at(-1)?.binding?.turnId) {
      this.recovery.push(finished);
      this.wake();
    }
  }
}
