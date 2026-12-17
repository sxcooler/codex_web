import { createHash, randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canForkHarnessCheckpoint, reviewHarnessWorkflow, type Binding, type HarnessCommand, type HarnessJoin, type HarnessRun,
  type HarnessSelections, type HarnessSnapshot, type HarnessTask, type HarnessTemplate, type NativeAttention, type RunResult } from '../harness.ts';
import { compareHarnessBranches } from './comparison.ts';
import {
  executionFor, applySuccess, boundedResult, boundedText, HarnessStoreError, maxOutputBytes, reason, reconciliationFrom, validateSelections, workflowPolicy,
} from './workflow.ts';

export { HarnessStoreError };

type TaskData = Omit<HarnessTask, 'runs'>;
type Outcome = RunResult & Pick<HarnessRun, 'endedAt' | 'digest'>;
type RunRow = {
  data: string;
  prepared: string | null;
  binding: string | null;
  outcome: string | null;
  reconciliation: string | null;
};
type Decision = {
  commandId: string;
  type: 'approve' | 'revise' | 'accept' | 'reconcile';
  reason: string;
  task: HarnessTask;
};
type Listener = (projectId: string, taskId: string) => void;
type Specification = { runId: string; text: string; digest: string };
const eventWindow = 1024;
const commandTypes = new Set(['create', 'approve', 'revise', 'manual_review', 'accept', 'retry', 'reconcile', 'fork','freeze_join','resolve_join']);
function provenUnsent(run:HarnessRun) {
  return !run.binding?.turnId && (run.manifest.dispatchPhase==='not_sent'||run.manifest.dispatchPhase==='bound_not_sent');
}

export class HarnessStore {
  readonly #db: DatabaseSync;
  readonly #lease?: DatabaseSync;
  readonly #epoch = randomUUID();
  readonly #listeners = new Set<Listener>();
  #closed = false;

  constructor(file: string) {
    // The local SQLite lock is released by the OS on process exit, even before recovery can run.
    if (file !== ':memory:') {
      file = existsSync(file) ? realpathSync(file) : join(realpathSync(dirname(file)), basename(file));
      const lease = new DatabaseSync(file + '.writer');
      try {
        lease.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
      } catch (error) {
        lease.close();
        throw new Error('Unable to acquire the harness database writer lease', { cause: error });
      }
      this.#lease = lease;
    }
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(file);
      this.#db = db;
      const journal = this.#db.prepare('PRAGMA journal_mode=WAL').get();
      if (file !== ':memory:' && journal?.journal_mode !== 'wal') throw new Error('Harness database requires WAL mode');
      this.#db.exec(`
        PRAGMA synchronous=FULL;
        PRAGMA foreign_keys=ON;
        CREATE TABLE IF NOT EXISTS harness_tasks (
          project_id TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL,
          PRIMARY KEY(project_id, id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS harness_runs (
          ordinal INTEGER PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL, id TEXT NOT NULL,
          data TEXT NOT NULL, prepared TEXT, binding TEXT, outcome TEXT, reconciliation TEXT,
          FOREIGN KEY(project_id, task_id) REFERENCES harness_tasks(project_id, id),
          UNIQUE(project_id, task_id, id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS harness_run_order ON harness_runs(project_id, task_id, ordinal);
        CREATE TABLE IF NOT EXISTS harness_events (
          project_id TEXT NOT NULL, cursor INTEGER NOT NULL, task_id TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL,
          PRIMARY KEY(project_id, cursor),
          FOREIGN KEY(project_id, task_id) REFERENCES harness_tasks(project_id, id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS harness_receipts (
          project_id TEXT NOT NULL, command_id TEXT NOT NULL, request TEXT NOT NULL, result TEXT NOT NULL,
          decision TEXT, cursor INTEGER NOT NULL, PRIMARY KEY(project_id, command_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS harness_canvases (
          project_id TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(project_id,id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS harness_canvas_receipts (
          project_id TEXT NOT NULL, command_id TEXT NOT NULL, request TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY(project_id,command_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS harness_local_intake (
          project_id TEXT NOT NULL, source TEXT NOT NULL, rule_id TEXT NOT NULL, event_key TEXT NOT NULL,
          task_id TEXT NOT NULL, command_id TEXT NOT NULL, received_at INTEGER NOT NULL,
          PRIMARY KEY(project_id,source,rule_id,event_key), FOREIGN KEY(project_id,task_id) REFERENCES harness_tasks(project_id,id)
        ) STRICT;
      `);
      this.#recover();
    } catch (error) {
      try {
        db?.close();
      } finally {
        this.#lease?.close();
      }
      throw error;
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#listeners.clear();
    try {
      this.#db.close();
    } finally {
      this.#lease?.close();
    }
  }

  onChange(listener: Listener): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  activeBinding(nativeSessionId:string) {
    return this.#db.prepare(`SELECT project_id,task_id FROM harness_runs
      WHERE json_extract(binding,'$.nativeSessionId')=? AND json_extract(data,'$.adapter')='codex'
      AND (outcome IS NULL OR (json_extract(outcome,'$.status')='unknown' AND reconciliation IS NULL)) LIMIT 1`)
      .get(nativeSessionId) as {project_id:string;task_id:string}|undefined;
  }

  conversation(nativeSessionId:string) {
    const row=this.#db.prepare(`SELECT project_id,task_id,data FROM harness_runs
      WHERE json_extract(binding,'$.nativeSessionId')=? AND json_extract(data,'$.adapter')='codex' ORDER BY ordinal DESC LIMIT 1`).get(nativeSessionId);
    if (!row) return {kind:'legacy_native' as const,conversationId:nativeSessionId};
    const run=JSON.parse(String(row.data)) as HarnessRun;
    return {kind:'run' as const,projectId:String(row.project_id),taskId:String(row.task_id),runId:run.id,
      conversationId:run.conversationId,step:run.step,adapter:run.adapter};
  }

  setAttention(nativeSessionId:string,attention:NativeAttention|undefined) {
    const owner=this.activeBinding(nativeSessionId);
    if (!owner) return;
    const task=this.get(owner.project_id,owner.task_id);
    if (task.status!=='running' || task.attention?.requestId===attention?.requestId) return;
    task.attention=attention;
    this.#transaction(()=>this.#save(task,attention?'native.requested':'native.resolved',attention?{requestId:attention.requestId}:{}));
    this.#notify(task.projectId,task.id);
  }

  canvases(projectId:string){
    return this.#db.prepare('SELECT data FROM harness_canvases WHERE project_id=? ORDER BY rowid').all(projectId).map(row=>JSON.parse(String(row.data)) as {id:string;name:string;version:number;taskIds:string[]});
  }

  saveCanvas(projectId:string,input:{commandId:string;id?:string;name:string;taskIds:string[];expectedVersion:number}){
    const name=input.name.trim();
    if(!name||name.length>100||/[\u0000-\u001f\u007f]/.test(name)||new Set(input.taskIds).size!==input.taskIds.length)throw new HarnessStoreError(400,'Invalid canvas name or task selection');
    const request=JSON.stringify([input.id,name,input.taskIds,input.expectedVersion]);
    return this.#transaction(()=>{
      const prior=this.#db.prepare('SELECT request,result FROM harness_canvas_receipts WHERE project_id=? AND command_id=?').get(projectId,input.commandId);
      if(prior){
        if(prior.request!==request)throw new HarnessStoreError(409,'Canvas command ID was reused with different inputs');
        return JSON.parse(String(prior.result));
      }
      const id=input.id??randomUUID(),row=this.#db.prepare('SELECT data FROM harness_canvases WHERE project_id=? AND id=?').get(projectId,id);
      if(input.id&&!row)throw new HarnessStoreError(410,'Canvas is no longer available in this project');
      const version=row?JSON.parse(String(row.data)).version:0;
      if(input.expectedVersion!==version)throw new HarnessStoreError(409,'Canvas was changed in another client');
      const exists=this.#db.prepare('SELECT 1 FROM harness_tasks WHERE project_id=? AND id=?');
      if(!input.taskIds.every(task=>exists.get(projectId,task)))throw new HarnessStoreError(410,'Selected task is no longer available in this project');
      const canvas={id,name,version:version+1,taskIds:input.taskIds},data=JSON.stringify(canvas);
      this.#db.prepare('INSERT INTO harness_canvases VALUES(?,?,?) ON CONFLICT(project_id,id) DO UPDATE SET data=excluded.data').run(projectId,id,data);
      this.#db.prepare('INSERT INTO harness_canvas_receipts VALUES(?,?,?,?)').run(projectId,input.commandId,request,data);
      return canvas;
    });
  }

  snapshot(projectId: string): HarnessSnapshot {
    const rows = this.#db.prepare('SELECT data FROM harness_tasks WHERE project_id=? ORDER BY id').all(projectId);
    return { cursor: this.#cursor(projectId), tasks: rows.map(row => this.#task(row.data as string)) };
  }

  unknownTasks():HarnessTask[] {
    return this.#db.prepare("SELECT data FROM harness_tasks WHERE json_extract(data,'$.status')='unknown'").all().map(row=>this.#task(row.data as string));
  }

  activityTasks(since:string){
    // Bootstrap the index once, excluding outputs, manifests, requirements and review bodies.
    return this.#db.prepare(`SELECT project_id, id, json_extract(data,'$.title') AS title,
      json_extract(data,'$.step') AS step, json_extract(data,'$.status') AS status,
      json_extract(data,'$.updatedAt') AS updatedAt, json_extract(data,'$.attention.kind') AS attention,
      json_extract(data,'$.runs[#-1].adapter') AS adapter, json_extract(data,'$.runs[0].startedAt') AS startedAt
      FROM harness_tasks WHERE json_extract(data,'$.status')!='completed' OR json_extract(data,'$.updatedAt')>=?`).all(since);
  }
  maintenanceTasks(){
    return this.#db.prepare(`SELECT data FROM harness_tasks WHERE json_extract(data,'$.status') IN ('queued','running','needs_you','unknown')`)
      .all().map(row=>{
        const task=this.#task(String(row.data));
        return {task,agent:executionFor(task).agent};
      });
  }

  get(projectId: string, taskId: string): HarnessTask {
    const row = this.#db.prepare('SELECT data FROM harness_tasks WHERE project_id=? AND id=?').get(projectId, taskId);
    if (!row) throw new HarnessStoreError(410, 'Task is no longer available in this project');
    return this.#task(row.data as string);
  }

  events(projectId: string, after: number): { reset: boolean; events: Array<{ cursor: number; taskId: string }> } {
    const cursor = this.#cursor(projectId);
    if (!Number.isSafeInteger(after) || after < Math.max(0, cursor - eventWindow) || after > cursor) {
      return { reset: true, events: [] };
    }
    const rows = this.#db.prepare(
      'SELECT cursor, task_id FROM harness_events WHERE project_id=? AND cursor>? ORDER BY cursor',
    ).all(projectId, after);
    return { reset: false, events: rows.map(row => ({ cursor: row.cursor as number, taskId: row.task_id as string })) };
  }

  decisions(projectId: string): Decision[] {
    return this.#db.prepare(
      'SELECT command_id, result, decision FROM harness_receipts WHERE project_id=? AND decision IS NOT NULL ORDER BY cursor',
    ).all(projectId).map(row => ({
      commandId: row.command_id as string,
      ...(JSON.parse(row.decision as string) as Pick<Decision, 'type' | 'reason'>),
      task: JSON.parse(row.result as string) as HarnessTask,
    }));
  }

  specification(projectId: string, taskId: string): Specification | undefined {
    const task = this.get(projectId, taskId);
    const own = latestSpecification(task.runs);
    if (own) return own;
    const source = task.forkedFrom;
    if (!source) return undefined;
    const specification = specificationOf(this.#loadRun(projectId, source.taskId, source.runId));
    if (specification?.digest !== source.specDigest) {
      throw new HarnessStoreError(410, 'Fork specification evidence is no longer available');
    }
    return specification;
  }

  checkpointEvidence(projectId: string, taskId: string): HarnessRun[] {
    const checkpoint = this.get(projectId, taskId).forkedFrom;
    if (!checkpoint) return [];
    const source = this.get(projectId, checkpoint.taskId);
    const specIndex = source.runs.findIndex(run => run.id === checkpoint.runId);
    const reviewIndex = source.runs.findIndex(run => run.id === checkpoint.reviewRunId
      && run.step === 'review' && run.status === 'succeeded');
    if (specIndex === -1 || reviewIndex === -1 || specificationOf(source.runs[specIndex])?.digest !== checkpoint.specDigest) {
      throw new HarnessStoreError(410, 'Fork checkpoint evidence is no longer available');
    }
    return source.runs.slice(0, Math.max(specIndex, reviewIndex) + 1).filter(run => run.status === 'succeeded');
  }

  receipt(projectId:string,input:HarnessCommand):HarnessTask|undefined {
    return this.#receipt(projectId,input.commandId,commandRequest(projectId,input).request);
  }

  #receipt(projectId:string,commandId:string,request:string):HarnessTask|undefined {
    const receipt=this.#db.prepare('SELECT request, result FROM harness_receipts WHERE project_id=? AND command_id=?').get(projectId,commandId);
    if (!receipt) return;
    if (receipt.request!==request) throw new HarnessStoreError(409,'Command ID already used for different input');
    return JSON.parse(receipt.result as string) as HarnessTask;
  }

  localIntakeReceipt(projectId:string,source:string,rule:string,key:string):HarnessTask|undefined{
    const row=this.#db.prepare(`SELECT r.result FROM harness_local_intake e JOIN harness_receipts r
      ON r.project_id=e.project_id AND r.command_id=e.command_id WHERE e.project_id=? AND e.source=? AND e.rule_id=? AND e.event_key=?`).get(projectId,source,rule,key);
    return row?JSON.parse(String(row.result)) as HarnessTask:undefined;
  }

  intakeItem(projectId:string,taskId:string){
    const task=this.get(projectId,taskId),intake=task.intake;
    if(!intake)return {available:false as const,reason:'No intake provenance was recorded for this legacy task.'};
    const row=this.#db.prepare(`SELECT request,result FROM harness_receipts WHERE project_id=? AND json_extract(request,'$.type')='create'
      AND json_extract(result,'$.intake.key')=? AND json_extract(result,'$.intake.digest')=? AND json_extract(result,'$.intake.source')=?
      AND json_extract(result,'$.intake.ruleId') IS ? ORDER BY cursor LIMIT 1`).get(projectId,intake.key,intake.digest,intake.source,intake.ruleId??null);
    if(!row)throw new HarnessStoreError(410,'The original intake receipt is unavailable');
    const input=JSON.parse(String(row.request)),original=JSON.parse(String(row.result)) as HarnessTask;
    const raw={title:input.title as string,text:input.text as string|undefined};
    if(createHash('sha256').update(JSON.stringify(raw)).digest('hex')!==intake.digest)throw new HarnessStoreError(409,'The original intake digest does not match');
    return {available:true as const,projectId,taskId:original.id,...original.intake,raw};
  }

  command(projectId: string, input: HarnessCommand, projectWorkflow?: {template:HarnessTemplate; baseCommit?:string}, event?:{
    source:import('../harness.ts').LocalIntakeSource;ruleId:string;key:string;policyCommit:string;cooldownMs:number;maxPending:number;
  }): HarnessTask {
    const {request,selections}=commandRequest(projectId,input);
    const { task, changed } = this.#transaction(() => {
      const receipt=event?this.localIntakeReceipt(projectId,event.source,event.ruleId,event.key):this.#receipt(projectId,input.commandId,request);
      if (receipt) return {task:receipt,changed:false};

      let task: HarnessTask;
      let decision: Pick<Decision, 'type' | 'reason'> | undefined;
      if (input.type === 'create') {
        if (!boundedText(input.title, 4096)) throw new HarnessStoreError(400, 'A task title within 4096 bytes is required');
        if (input.expectedVersion !== 0) throw new HarnessStoreError(409, 'Create requires version 0');
        if (projectWorkflow?.template.workflow===reviewHarnessWorkflow && (selections?.plan||selections?.implement)) {
          throw new HarnessStoreError(400,'A review-only workflow cannot select delivery-step agents');
        }
        if(event){
          const last=this.#db.prepare('SELECT max(received_at) AS at FROM harness_local_intake WHERE project_id=? AND source=? AND rule_id=?').get(projectId,event.source,event.ruleId);
          const active=this.#db.prepare(`SELECT count(*) AS total FROM harness_local_intake e JOIN harness_tasks t ON t.project_id=e.project_id AND t.id=e.task_id
            WHERE e.project_id=? AND json_extract(t.data,'$.status')!='completed'`).get(projectId);
          if((last?.at!==null&&Number(last?.at)+event.cooldownMs>Date.now())||Number(active?.total)>=event.maxPending)throw new HarnessStoreError(429,'Local intake cooldown or project pending limit reached');
        }
        task = {
          id: randomUUID(), projectId, title: input.title.trim(), version: 0, status: 'queued', step: 'spec',
          round: 0, updatedAt: '', findings: [], responses: [], runs: [],
          model: input.model ?? undefined, effort: input.effort ?? undefined,
          selections:mergeSelections(undefined,selections),
          intake:{source:event?.source??input.intakeSource??'web',key:event?.key??input.commandId,receivedAt:new Date().toISOString(),
            ...(event&&{ruleId:event.ruleId,policyCommit:event.policyCommit}),
            digest:createHash('sha256').update(JSON.stringify({title:input.title,text:input.text})).digest('hex')},
          ...(projectWorkflow&&{template:projectWorkflow.template,workflowBase:projectWorkflow.baseCommit}),
        };
        if (input.text?.trim()) task.requirements = reason(input.text);
      } else {
        task = this.get(projectId, input.taskId!);
        if (task.version !== input.expectedVersion) throw new HarnessStoreError(409, 'Task version has changed');
        if (input.type === 'fork') task = this.#fork(task, input, selections);
        else decision = this.#applyCommand(task, input);
      }
      const cursor = this.#save(task, 'command.' + input.type, { commandId:input.commandId,...(input.type==='create'&&{intake:task.intake}) });
      if(event)this.#db.prepare('INSERT INTO harness_local_intake VALUES(?,?,?,?,?,?,?)').run(projectId,event.source,event.ruleId,event.key,task.id,input.commandId,Date.now());
      this.#db.prepare(`
        INSERT INTO harness_receipts(project_id, command_id, request, result, decision, cursor) VALUES (?,?,?,?,?,?)
      `).run(projectId, input.commandId, request, JSON.stringify(task), decision ? JSON.stringify(decision) : null, cursor);
      return { task: this.get(projectId, task.id), changed: true };
    });
    if (changed) this.#notify(projectId, task.id);
    return task;
  }

  next() {
    return this.queuedSteps().values().next().value;
  }

  queuedSteps() {
    const jobs=new Map<ReturnType<typeof executionFor>['agent'],{projectId:string;taskId:string}>();
    const rows=this.#db.prepare(`
      SELECT data FROM harness_tasks WHERE json_extract(data,'$.status')='queued'
      ORDER BY json_extract(data,'$.updatedAt'), project_id, id
    `).iterate();
    for (const row of rows) {
      const task=JSON.parse(row.data as string) as TaskData, {agent}=executionFor(task);
      if (!jobs.has(agent)) jobs.set(agent,{projectId:task.projectId,taskId:task.id});
      if (jobs.size===3) break;
    }
    return jobs;
  }

  accountHeld(account:string) {
    return !!this.#db.prepare(`
      SELECT 1 FROM harness_tasks task
      JOIN harness_runs run ON task.project_id=run.project_id AND task.id=run.task_id
      WHERE json_extract(task.data,'$.status')='unknown'
        AND json_extract(run.data,'$.manifest.dispatch.account')=? AND run.reconciliation IS NULL
        AND json_extract(run.outcome,'$.status')='unknown' LIMIT 1
    `).get(account);
  }

  claim(projectId: string, taskId: string, manifest: Record<string, unknown>): HarnessRun | undefined {
    let blocked=false;
    const run = this.#transaction(() => {
      const task = this.get(projectId, taskId);
      if (task.status !== 'queued') return undefined;
      const pending=task.runs.at(-1);
      if(pending?.status==='running'&&provenUnsent(pending)){
        const prior=pending.manifest.dispatch as {account?:string}|undefined,next=manifest.dispatch as {account?:string}|undefined;
        if(prior?.account!==next?.account){
          this.#finish(task,pending.id,{status:'blocked',error:'The dispatch account changed before this saved request was sent.'});
          this.#save(task,'run.account_changed',{runId:pending.id});blocked=true;return;
        }
        this.#db.prepare("UPDATE harness_runs SET data=json_set(data,'$.manifest.writerEpoch',?) WHERE project_id=? AND task_id=? AND id=?")
          .run(this.#epoch,projectId,taskId,pending.id);
        task.status='running';
        this.#save(task,'run.reclaimed',{runId:pending.id});
        return this.#loadRun(projectId,taskId,pending.id);
      }
      const run = this.#newRun(task, executionFor(task).agent, manifest);
      task.status = 'running';
      this.#insertRun(task, run);
      this.#save(task, 'run.claimed', { runId: run.id });
      return this.#loadRun(projectId, taskId, run.id);
    });
    if (run||blocked) this.#notify(projectId, taskId);
    return run;
  }

  prepare(projectId: string, taskId: string, runId: string, prepared: Record<string, unknown>): HarnessRun {
    const run = this.#transaction(() => {
      const { task, run, row } = this.#active(projectId, taskId, runId);
      const encoded = recordJson(prepared);
      if (row.prepared === encoded) return undefined;
      if (row.prepared || run.binding || Object.keys(JSON.parse(encoded)).some(key => Object.hasOwn(run.manifest, key))) {
        throw new HarnessStoreError(409, 'Run manifest is already frozen or contains conflicting fields');
      }
      this.#db.prepare('UPDATE harness_runs SET prepared=? WHERE project_id=? AND task_id=? AND id=?')
        .run(encoded, projectId, taskId, runId);
      this.#save(task, 'run.prepared', { runId });
      return this.#loadRun(projectId, taskId, runId);
    });
    if (run) this.#notify(projectId, taskId);
    return run ?? this.#loadRun(projectId, taskId, runId);
  }

  recordDispatch(projectId:string,taskId:string,runId:string){
    this.#transaction(()=>{
      const {task,run}=this.#active(projectId,taskId,runId);
      if(!provenUnsent(run))throw new HarnessStoreError(409,'This run may already have been sent');
      this.#db.prepare("UPDATE harness_runs SET data=json_set(data,'$.manifest.dispatchPhase','possibly_sent') WHERE project_id=? AND task_id=? AND id=?").run(projectId,taskId,runId);
      this.#save(task,'run.dispatching',{runId});
    });
    this.#notify(projectId,taskId);
  }

  bind(projectId: string, taskId: string, runId: string, binding: Binding): void {
    if (!binding || !boundedText(binding.nativeSessionId, 1024)
        || (binding.turnId !== undefined && !boundedText(binding.turnId, 1024))
        || (binding.epoch !== undefined && !boundedText(binding.epoch, 1024))) {
      throw new HarnessStoreError(400, 'Invalid native run binding');
    }
    const changed = this.#transaction(() => {
      const { task, run } = this.#active(projectId, taskId, runId);
      const previous = run.binding;
      const rebind=!!previous?.scope && !binding.turnId && provenUnsent(run) && previous.scope===binding.scope;
      if (previous && (previous.nativeSessionId !== binding.nativeSessionId
          || (previous.turnId && binding.turnId && previous.turnId !== binding.turnId)
          || (!rebind && previous.epoch && binding.epoch && previous.epoch !== binding.epoch)
          || (previous.scope && binding.scope && previous.scope!==binding.scope))) {
        throw new HarnessStoreError(410, 'Native binding changed for the active run');
      }
      const merged: Binding = {
        nativeSessionId: binding.nativeSessionId,
        epoch: (rebind?binding.epoch:undefined) ?? previous?.epoch ?? binding.epoch,
        turnId: previous?.turnId ?? binding.turnId,
        ...(previous?.scope || binding.scope ? {scope:previous?.scope??binding.scope} : {}),
      };
      if (previous && merged.epoch === previous.epoch && merged.turnId === previous.turnId) return false;
      this.#db.prepare('UPDATE harness_runs SET binding=? WHERE project_id=? AND task_id=? AND id=?')
        .run(JSON.stringify(merged), projectId, taskId, runId);
      if (provenUnsent(run)) {
        this.#db.prepare("UPDATE harness_runs SET data=json_set(data,'$.manifest.dispatchPhase',?) WHERE project_id=? AND task_id=? AND id=?")
          .run(merged.turnId?'possibly_sent':'bound_not_sent',projectId,taskId,runId);
      }
      this.#save(task, 'run.bound', { runId, binding: merged });
      return true;
    });
    if (changed) this.#notify(projectId, taskId);
  }

  finish(projectId: string, taskId: string, runId: string, result: RunResult): HarnessTask {
    const task = this.#transaction(() => {
      const { task } = this.#active(projectId, taskId, runId);
      this.#finish(task, runId, result);
      this.#save(task, 'run.finished', { runId });
      return this.get(projectId, taskId);
    });
    this.#notify(projectId, taskId);
    return task;
  }

  #applyCommand(task: HarnessTask, input: HarnessCommand): Pick<Decision, 'type' | 'reason'> | undefined {
    const { type, text } = input;
    switch (type) {
      case 'approve':
        if (task.status === 'needs_you' && task.gate) {
          const decision = task.gate === 'disagreement' || text !== undefined ? reason(text) : 'Specification approved';
          if (task.template?.workflow===reviewHarnessWorkflow) task.status='completed';
          else {
            task.status = 'queued';
            task.step = 'plan';
          }
          task.gate = undefined;
          task.note = decision;
          return { type, reason: decision };
        }
        break;
      case 'revise':
        if (task.status === 'needs_you' || task.status === 'ready') {
          const decision = reason(text);
          task.step = task.status === 'ready' ? 'implement' : 'spec';
          task.status = 'queued';
          task.note = decision;
          return { type, reason: decision };
        }
        break;
      case 'accept':
        if (task.status === 'ready') {
          const join=task.joins?.at(-1);
          if (!task.forkedFrom && (join || task.template?.parallelJoin)) {
            const evidence=join&&this.#checkJoin(task,join);
            if (!evidence || !['succeeded','collected'].includes(join!.status) || evidence.status!==join!.status
                || JSON.stringify(evidence.evidence)!==JSON.stringify(join!.evidence)) {
              throw new HarnessStoreError(409,'Acceptance requires a resolved join with current evidence for its frozen branches');
            }
          }
          const verification=task.runs.at(-1);
          if (verification?.step!=='verify' || verification.adapter!=='local' || verification.status!=='succeeded' || verification.reconciliation) {
            throw new HarnessStoreError(409,'Acceptance requires a completed local verification. Send the task back to verify.');
          }
          const decision = text === undefined ? 'Verified implementation accepted' : reason(text);
          task.status = 'completed';
          task.note = decision;
          return { type, reason: decision };
        }
        break;
      case 'freeze_join':
        this.#freezeJoin(task,input.join!);
        return;
      case 'resolve_join': {
        const join=task.joins?.at(-1);
        if (!join || join.id!==input.joinId || join.status!=='pending') throw new HarnessStoreError(409,'This join is not open');
        const result=this.#checkJoin(task,join);
        if (result.status==='pending') throw new HarnessStoreError(409,'The frozen join still has pending or unconfirmed branches');
        Object.assign(join,result,{closedAt:new Date().toISOString()});
        return;
      }
      case 'retry':
        if (task.status === 'blocked') {
          task.status = 'queued';
          if (text !== undefined) task.note = reason(text);
          return;
        }
        break;
      case 'manual_review':
        if (task.status === 'blocked' && (task.step === 'review' || task.step === 'respond')) {
          const run = this.#newRun(task, 'human', { source: 'manual_review' });
          applySuccess(task, text);
          this.#insertRun(task, run);
          this.#recordOutcome(task, run.id, { status: 'succeeded', output: text });
          task.runs.push(this.#loadRun(task.projectId, task.id, run.id));
          return;
        }
        break;
      case 'reconcile':
        if (task.status === 'unknown') {
          const { evidence, result } = reconciliationFrom(text);
          const run = task.runs.at(-1)!;
          if (run.status !== 'unknown') throw new HarnessStoreError(410, 'Unknown run is no longer available');
          if (run.step==='verify' && result) throw new HarnessStoreError(409,'Confirm the verifier stopped, then retry the local check to obtain its result.');
          if (result) applySuccess(task, result.output);
          else task.status = 'blocked';
          task.note = evidence;
          this.#db.prepare('UPDATE harness_runs SET reconciliation=? WHERE project_id=? AND task_id=? AND id=?')
            .run(JSON.stringify({ evidence, outcome: result && outcome(result) }), task.projectId, task.id, run.id);
          task.runs[task.runs.length - 1] = this.#loadRun(task.projectId, task.id, run.id);
          return { type, reason: evidence };
        }
        break;
    }
    throw new HarnessStoreError(409, 'Command conflicts with the current task state');
  }

  #fork(source: HarnessTask, input: HarnessCommand, selections:HarnessCommand['selections']): HarnessTask {
    if (!canForkHarnessCheckpoint(source)) {
      throw new HarnessStoreError(409, 'Fork requires an eligible reviewed specification checkpoint');
    }
    const spec = latestSpecification(source.runs);
    const specRun = source.runs.find(run => run.id === spec?.runId);
    const reviewIndex = source.runs.findLastIndex(run => run.step === 'review' && run.status === 'succeeded');
    const reviewed = reviewIndex === -1 ? undefined : latestSpecification(source.runs.slice(0, reviewIndex));
    const baseCommit = specRun?.manifest.baseCommit
      ?? source.runs.findLast(run => run.status === 'succeeded' && run.step === 'spec')?.manifest.baseCommit;
    if (!spec || spec.digest !== reviewed?.digest || typeof baseCommit !== 'string'
        || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(baseCommit)) {
      throw new HarnessStoreError(409, 'Fork requires the exact reviewed specification and a frozen Git base commit');
    }
    if (!boundedText(input.title, 4096)) throw new HarnessStoreError(400, 'Provide a title for the fork');
    return {
      ...source,
      id: randomUUID(),
      title: input.title.trim(),
      version: 0,
      status:'needs_you',gate:'before_plan',step:source.status==='needs_you'?source.step:'review',
      runs: [],
      note: undefined,
      variant: input.text === undefined ? undefined : reason(input.text),
      model: input.model === undefined ? source.model : input.model ?? undefined,
      effort: input.effort === undefined ? source.effort : input.effort ?? undefined,
      selections:mergeSelections(source.selections,selections),
      joins:undefined,
      forkedFrom: { taskId: source.id, runId: spec.runId, reviewRunId: source.runs[reviewIndex].id, baseCommit, specDigest: spec.digest },
    };
  }

  #freezeJoin(task:HarnessTask, input:NonNullable<HarnessCommand['join']>) {
    const strategy=input.strategy??task.template?.parallelJoin??'all_success', name=input.name.trim();
    if (task.forkedFrom || task.template?.workflow===reviewHarnessWorkflow
      || task.status==='completed' || task.joins?.at(-1)?.status==='pending' || task.joins?.some(join=>join.name===name)
      || (task.joins?.length??0)>=16 || !input.branchIds.includes(task.id)) {
      throw new HarnessStoreError(409,'Freeze a distinct join on the source task with its reviewed branches');
    }
    if (task.template?.parallelJoin && task.template.parallelJoin!==strategy) {
      throw new HarnessStoreError(409,'Use the strategy required by this task’s workflow template');
    }
    const branchIds=[...input.branchIds].sort();
    const {group}=this.#compareJoin(task,branchIds,strategy);
    task.joins=[...(task.joins??[]),{id:randomUUID(),name,strategy,checkpoint:group.checkpoint,branchIds,
      status:'pending',openedAt:new Date().toISOString()}];
  }

  #compareJoin(task:HarnessTask, branchIds:string[], strategy:HarnessJoin['strategy']) {
    const tasks=branchIds.map(id=>id===task.id?task:this.get(task.projectId,id));
    const comparison=compareHarnessBranches(task,{cursor:0,tasks},strategy);
    const group=comparison.groups.find(candidate=>candidate.branches.length===branchIds.length);
    if (!group) throw new HarnessStoreError(409,'Selected branches must share one exact reviewed specification and Git base');
    return {group,tasks};
  }

  #checkJoin(task:HarnessTask, join:HarnessJoin) {
    const {group,tasks}=this.#compareJoin(task,join.branchIds,join.strategy);
    if (group.checkpoint.reviewRunId!==join.checkpoint.reviewRunId || group.checkpoint.baseCommit!==join.checkpoint.baseCommit
      || group.checkpoint.specDigest!==join.checkpoint.specDigest || group.status==='insufficient') {
      throw new HarnessStoreError(409,'Join checkpoint evidence has changed');
    }
    const evidence=group.branches.map(({taskId,outcome,verification})=>{
      const latest=tasks.find(item=>item.id===taskId)?.runs.at(-1);
      return {taskId,outcome,runId:outcome==='verified'?verification?.runId:latest?.id,
        digest:outcome==='verified'?verification?.digest:latest?.digest,diffDigest:verification?.diffDigest};
    });
    return {status:group.status,evidence};
  }

  #newRun(task: HarnessTask, adapter: HarnessRun['adapter'], manifest: Record<string, unknown>): HarnessRun {
    const userManifest = JSON.parse(recordJson(manifest)) as Record<string, unknown>;
    const selection = adapter === 'human' || adapter === 'local' ? undefined : executionFor(task);
    return {
      id: randomUUID(), conversationId: randomUUID(), parentId: task.runs.at(-1)?.id,
      step: task.step, adapter, status: 'running', round: task.round, startedAt: new Date().toISOString(),
      manifest: {
        ...userManifest, workflowVersion: workflowPolicy.version, writerEpoch: this.#epoch, taskVersion: task.version, taskNote: task.note,
        selection, model:selection?.model, effort:selection?.effort,
        template:task.template && {id:task.template.id,version:task.template.version,revision:task.template.revision},
        intake:task.intake,
        ...(task.forkedFrom && { forkedFrom: task.forkedFrom }),
        inputDigests: task.runs.flatMap(run => run.status === 'succeeded' && run.digest ? [{ runId: run.id, digest: run.digest }] : []),
      },
    };
  }

  #insertRun(task: HarnessTask, run: HarnessRun): void {
    this.#db.prepare('INSERT INTO harness_runs(project_id, task_id, id, data) VALUES (?,?,?,?)')
      .run(task.projectId, task.id, run.id, JSON.stringify(run));
  }

  #recordOutcome(task: HarnessTask, runId: string, result: RunResult): void {
    const update = this.#db.prepare('UPDATE harness_runs SET outcome=? WHERE project_id=? AND task_id=? AND id=? AND outcome IS NULL')
      .run(JSON.stringify(outcome(result)), task.projectId, task.id, runId);
    if (update.changes !== 1) throw new HarnessStoreError(410, 'Run outcome is already recorded');
  }

  #finish(task: HarnessTask, runId: string, input: RunResult): void {
    delete task.attention;
    let result = boundedResult(input);
    if (result.status === 'succeeded') {
      try {
        applySuccess(task, result.output);
      } catch (error) {
        if (!(error instanceof HarnessStoreError)) throw error;
        result = { status: 'failed', output: result.output, error: error.message };
      }
    }
    if (result.status !== 'succeeded') {
      task.status = result.status === 'unknown' ? 'unknown' : 'blocked';
      task.note = result.error ?? (result.status === 'unknown'
        ? 'Run outcome is unknown. Verify the former execution stopped before reconciliation.'
        : 'Run did not succeed');
    }
    this.#recordOutcome(task, runId, result);
  }

  #task(raw: string): HarnessTask {
    const data = JSON.parse(raw) as TaskData;
    const runs = this.#db.prepare(
      'SELECT data, prepared, binding, outcome, reconciliation FROM harness_runs WHERE project_id=? AND task_id=? ORDER BY ordinal',
    ).all(data.projectId, data.id);
    return { ...data, runs: runs.map(row => asRun(row as RunRow)) };
  }

  #loadRun(projectId: string, taskId: string, runId: string): HarnessRun {
    const row = this.#runRow(projectId, taskId, runId);
    if (!row) throw new HarnessStoreError(410, 'Run is no longer available in this project');
    return asRun(row);
  }

  #runRow(projectId: string, taskId: string, runId: string): RunRow | undefined {
    return this.#db.prepare(`
      SELECT data, prepared, binding, outcome, reconciliation FROM harness_runs WHERE project_id=? AND task_id=? AND id=?
    `).get(projectId, taskId, runId) as RunRow | undefined;
  }

  #active(projectId: string, taskId: string, runId: string): { task: HarnessTask; run: HarnessRun; row: RunRow } {
    const task = this.get(projectId, taskId);
    const row = this.#runRow(projectId, taskId, runId);
    const run = task.runs.at(-1);
    if (task.status !== 'running' || !row || run?.id !== runId || run.status !== 'running'
        || run.manifest.writerEpoch !== this.#epoch) {
      throw new HarnessStoreError(410, 'Run is no longer active for this task');
    }
    return { task, run, row };
  }

  #cursor(projectId: string): number {
    const row = this.#db.prepare(
      'SELECT COALESCE(MAX(cursor), 0) AS cursor FROM harness_events WHERE project_id=?',
    ).get(projectId);
    return row!.cursor as number;
  }

  #save(task: HarnessTask, kind: string, detail: Record<string, unknown>): number {
    task.version++;
    task.updatedAt = new Date().toISOString();
    const { runs: _runs, ...data } = task;
    this.#db.prepare(`
      INSERT INTO harness_tasks(project_id, id, data) VALUES (?,?,?)
      ON CONFLICT(project_id, id) DO UPDATE SET data=excluded.data
    `).run(task.projectId, task.id, JSON.stringify(data));
    const cursor = this.#cursor(task.projectId) + 1;
    this.#db.prepare('INSERT INTO harness_events(project_id,cursor,task_id,kind,detail) VALUES (?,?,?,?,?)')
      .run(task.projectId, cursor, task.id, kind, JSON.stringify(detail));
    this.#db.prepare('DELETE FROM harness_events WHERE project_id=? AND cursor<=?').run(task.projectId, cursor - eventWindow);
    return cursor;
  }

  #recover(): void {
    this.#transaction(() => {
      const unfinished = this.#db.prepare("SELECT data FROM harness_tasks WHERE json_extract(data,'$.status')='running'").all();
      for (const row of unfinished) {
        const task = this.#task(row.data as string);
        const run = task.runs.at(-1);
        if (run?.status !== 'running') throw new Error('Inconsistent harness task/run state');
        if(provenUnsent(run)){
          task.status='queued';
          this.#save(task,'run.requeued_before_dispatch',{runId:run.id});
          continue;
        }
        this.#finish(task, run.id, {
          status: 'unknown', error: 'Service restarted before a terminal run result was recorded',
        });
        this.#save(task, 'run.recovered', { runId: run.id });
      }
    });
  }

  #transaction<T>(action: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  #notify(projectId: string, taskId: string): void {
    for (const listener of this.#listeners) {
      try {
        listener(projectId, taskId);
      } catch (error) {
        process.emitWarning(error instanceof Error ? error : String(error));
      }
    }
  }
}

function commandRequest(projectId: string, input: HarnessCommand) {
  if (!input || !boundedText(projectId, 1024) || !boundedText(input.commandId, 200) || !commandTypes.has(input.type)
      || !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0
      || (input.type !== 'create' && !boundedText(input.taskId, 128))
      || (input.type === 'create' && input.taskId !== undefined)
      || (input.title !== undefined && !boundedText(input.title, 4096))
      || (input.text !== undefined && (typeof input.text !== 'string' || Buffer.byteLength(input.text) > maxOutputBytes))) {
    throw new HarnessStoreError(400, 'Invalid harness command');
  }
  if ((input.model!==undefined || input.effort!==undefined || input.selections!==undefined) && input.type !== 'create' && input.type !== 'fork') {
    throw new HarnessStoreError(400, 'Agent and model settings can only be selected when creating or forking a task');
  }
  if (input.templateId!==undefined && (input.type!=='create' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(input.templateId))) {
    throw new HarnessStoreError(400,'A valid workflow template can only be selected when creating a task');
  }
  if (input.templateRevision!==undefined && (input.type!=='create' || !/^[a-f0-9]{64}$/.test(input.templateRevision))) {
    throw new HarnessStoreError(400,'Invalid workflow template revision');
  }
  if (input.intakeSource!==undefined && (input.type!=='create' || !['web','cli'].includes(input.intakeSource))) {
    throw new HarnessStoreError(400,'Invalid manual intake source');
  }
  if (input.type==='freeze_join') {
    const join=input.join;
    if (!join || !boundedText(join.name,120) || Object.keys(join).some(key=>!['name','branchIds','strategy'].includes(key))
        || !Array.isArray(join.branchIds) || join.branchIds.length<2 || join.branchIds.length>8
        || new Set(join.branchIds).size!==join.branchIds.length || join.branchIds.some(id=>!boundedText(id,128))
        || (join.strategy!==undefined && !['all_success','collect_all'].includes(join.strategy))) {
      throw new HarnessStoreError(400,'Provide a join name and two to eight distinct branches');
    }
  } else if (input.join!==undefined) throw new HarnessStoreError(400,'Join settings belong to a freeze command');
  if (input.type==='resolve_join'?!boundedText(input.joinId,128):input.joinId!==undefined) {
    throw new HarnessStoreError(400,'Provide the frozen join ID when resolving');
  }
  for (const value of [input.model, input.effort]) {
    if (value === undefined || value === null) continue;
    if (!boundedText(value, 120) || value.trim() !== value || /[\u0000-\u001f\u007f]/.test(value)) {
      throw new HarnessStoreError(400, 'Invalid Codex model or reasoning effort');
    }
  }
  const selections=input.selections===undefined?undefined:validateSelections(input.selections,input.type==='fork');
  const request=JSON.stringify({
    type:input.type,expectedVersion:input.expectedVersion,taskId:input.taskId,title:input.title,text:input.text,
    model:input.model,effort:input.effort,selections,templateId:input.templateId,templateRevision:input.templateRevision,
    join:input.join&&{name:input.join.name,strategy:input.join.strategy,branchIds:[...input.join.branchIds].sort()},joinId:input.joinId,
  });
  return {request,selections};
}

function mergeSelections(source:HarnessSelections|undefined,patch:HarnessCommand['selections']):HarnessSelections|undefined {
  if (patch===undefined) return source;
  const next={...source};
  for (const rawStep of Object.keys(patch)) {
    const step=rawStep as keyof HarnessSelections, value=patch[step];
    if (value===null) delete next[step];
    else if (value) next[step]=value;
  }
  return Object.keys(next).length?next:undefined;
}

function recordJson(value: Record<string, unknown>): string {
  let encoded: string | undefined;
  try {
    if (value && typeof value === 'object' && !Array.isArray(value)) encoded = JSON.stringify(value);
  } catch {
    // Invalid caller input is reported along with unbounded or unsupported manifests.
  }
  if (!encoded?.startsWith('{') || Buffer.byteLength(encoded) > maxOutputBytes) {
    throw new HarnessStoreError(400, 'Run manifest must be a JSON object within 1 MiB');
  }
  return encoded;
}

function outcome(result: RunResult): Outcome {
  return {
    ...result,
    endedAt: new Date().toISOString(),
    digest: result.output === undefined ? undefined : createHash('sha256').update(result.output).digest('hex'),
  };
}

function asRun(row: RunRow): HarnessRun {
  const run = JSON.parse(row.data) as HarnessRun;
  if (row.prepared) run.manifest = { ...run.manifest, ...JSON.parse(row.prepared) };
  if (row.binding) run.binding = JSON.parse(row.binding) as Binding;
  if (row.outcome) Object.assign(run, JSON.parse(row.outcome));
  if (row.reconciliation) {
    const receipt = JSON.parse(row.reconciliation) as { evidence: string; outcome?: Outcome };
    run.reconciliation = {
      evidence: receipt.evidence, outcome: receipt.outcome ? 'succeeded' : 'stopped',
      ...(run.error && { previousError: run.error }),
    };
    if (receipt.outcome) {
      delete run.error;
      Object.assign(run, receipt.outcome);
    }
  }
  return run;
}

function latestSpecification(runs: HarnessRun[]): Specification | undefined {
  const run = runs.findLast(run => run.status === 'succeeded' && (run.step === 'spec' || run.step === 'respond'));
  return run && specificationOf(run);
}

function specificationOf(run: HarnessRun): Specification | undefined {
  if (run.status !== 'succeeded' || !run.output || (run.step !== 'spec' && run.step !== 'respond')) return undefined;
  const text = run.step === 'respond' ? JSON.parse(run.output).spec as string : run.output;
  return { runId: run.id, text, digest: createHash('sha256').update(text).digest('hex') };
}
