import { createHash } from 'node:crypto';
import type { HarnessCheckpoint, HarnessComparison, HarnessComparisonBranch, HarnessSnapshot, HarnessTask } from '../harness.ts';
import { HarnessStoreError } from './workflow.ts';

const previewLimit = 4096;
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const isDigest = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const key = ({taskId,runId,reviewRunId,baseCommit,specDigest}: HarnessCheckpoint) =>
  JSON.stringify([taskId,runId,reviewRunId,baseCommit,specDigest]);

export function compareHarnessBranches(
  selected: HarnessTask, snapshot: HarnessSnapshot, strategy: unknown = 'collect_all',
): HarnessComparison {
  if (strategy !== 'all_success' && strategy !== 'collect_all') throw new HarnessStoreError(400, 'Invalid comparison strategy');
  const tasks = snapshot.tasks.filter(task => task.projectId === selected.projectId);
  const grouped = new Map<string, {checkpoint: HarnessCheckpoint; branches: HarnessTask[]}>();
  const selectedGroup = selected.forkedFrom && key(selected.forkedFrom);
  for (const task of tasks) {
    const checkpoint = task.forkedFrom;
    if (!checkpoint) continue;
    const identity = key(checkpoint);
    if (checkpoint.taskId !== selected.id && identity !== selectedGroup) continue;
    if (!grouped.has(identity)) grouped.set(identity, {checkpoint,branches:[]});
    grouped.get(identity)!.branches.push(task);
  }
  const groups: HarnessComparison['groups'] = [];
  for (const identity of [...grouped.keys()].sort()) {
    const {checkpoint,branches} = grouped.get(identity)!;
    const origin = tasks.find(task => task.id === checkpoint.taskId);
    const members = branches.sort((left,right) => left.id < right.id ? -1 : Number(left.id > right.id));
    if (origin && specificationDigest(origin) === checkpoint.specDigest) members.unshift(origin);
    const states = members.map(task => summarize(task,checkpoint));
    const terminal = states.every(branch => branch.outcome !== 'pending' && branch.outcome !== 'unknown');
    const knownFailure = states.some(branch => ['blocked','scope_changed','unverified'].includes(branch.outcome));
    let status: HarnessComparison['groups'][number]['status'] = 'insufficient';
    if (states.length >= 2) {
      if (strategy === 'collect_all') status = terminal ? 'collected' : 'pending';
      else status = knownFailure ? 'blocked' : terminal ? 'succeeded' : 'pending';
    }
    groups.push({checkpoint,status,branches:states});
  }
  return {strategy,cursor:snapshot.cursor,groups};
}

function specificationDigest(task: HarnessTask): string | undefined {
  const run = task.runs.findLast(run => (run.step === 'spec' || run.step === 'respond') && run.status === 'succeeded');
  if (!run) return task.forkedFrom?.specDigest;
  if (!run.output?.trim()) return undefined;
  if (run.step === 'spec') return sha256(run.output);
  try {
    const spec = JSON.parse(run.output)?.spec;
    return typeof spec === 'string' && spec.trim() ? sha256(spec) : undefined;
  } catch {
    return undefined;
  }
}

function summarize(task: HarnessTask, checkpoint: HarnessCheckpoint): HarnessComparisonBranch {
  const comparable = specificationDigest(task) === checkpoint.specDigest;
  const run = task.runs.findLast(item => item.step === 'verify');
  const current = !!run && task.step === 'verify' && task.status !== 'queued' && task.runs.at(-1)?.id === run.id;
  const diff = run?.manifest.verifiedDiff as {digest?: unknown; files?: unknown} | undefined;
  const diffDigest = run?.manifest.baseCommit === checkpoint.baseCommit && isDigest(diff?.digest)
    && Array.isArray(diff.files) ? diff.digest : undefined;
  const verified = current && run?.adapter==='local' && !run.reconciliation && run.status === 'succeeded' && !!run.endedAt && !!run.output?.trim()
    && run.digest === sha256(run.output) && !!diffDigest;

  let outcome: HarnessComparisonBranch['outcome'] = 'pending';
  if (task.status === 'unknown') outcome = 'unknown';
  else if (task.status === 'blocked') outcome = 'blocked';
  else if (task.status === 'ready' || task.status === 'completed') {
    outcome = !comparable ? 'scope_changed' : verified ? 'verified' : 'unverified';
  }

  return {
    taskId:task.id,title:task.title,taskStatus:task.status,step:task.step,comparable,accepted:task.status === 'completed',outcome,
    verification:run && {runId:run.id,status:run.status,current,endedAt:run.endedAt,digest:run.digest,diffDigest,
      output:run.output?.slice(0,previewLimit),outputTruncated:!!run.output && run.output.length > previewLimit,
      error:run.error?.slice(0,previewLimit)},
  };
}
