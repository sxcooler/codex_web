import { harnessAgentCapabilities, harnessModelAgents, harnessModelSteps, harnessSelection, reviewHarnessWorkflow,
  type Finding, type HarnessCommand, type HarnessStep, type HarnessTask, type ReviewResponse, type RunResult } from '../harness.ts';

export class HarnessStoreError extends Error {
  readonly code = 'HARNESS_ERROR';
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

export const maxOutputBytes = 1024 * 1024;
const maxReasonBytes = 8192;
const maxFindings = 200;
export const workflowPolicy = {id:'spec-review-implement',version:1,reviewRounds:2,hardTimeoutMs:25*60_000,progressTimeoutMs:8*60_000} as const;
export const reviewRoundLimit=(task:HarnessTask)=>task.template?.reviewRounds??workflowPolicy.reviewRounds;

export function boundedText(value: unknown, maxBytes: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && Buffer.byteLength(value) <= maxBytes;
}

export function reason(value: unknown): string {
  if (!boundedText(value, maxReasonBytes)) {
    throw new HarnessStoreError(400, 'Provide a nonempty reason within 8192 bytes');
  }
  return value.trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function jsonObject(text: unknown, name: string): Record<string, unknown> {
  if (boundedText(text, maxOutputBytes)) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (isRecord(parsed)) return parsed;
    } catch {
      // Return the same validation error for invalid JSON and an invalid envelope.
    }
  }
  throw new HarnessStoreError(400, `${name} must be a JSON object within 1 MiB`);
}

function findingsFrom(text: string): Finding[] {
  const { findings } = jsonObject(text, 'Review');
  if (!Array.isArray(findings) || findings.length > maxFindings) {
    throw new HarnessStoreError(400, 'Review must have a findings array of at most 200 entries');
  }
  const ids = new Set<string>();
  return findings.map(finding => {
    if (!isRecord(finding)) throw new HarnessStoreError(400, 'Invalid review finding');
    const { findingId, severity, location, evidence, suggestion } = finding;
    if (!boundedText(findingId, 128) || findingId !== findingId.trim() || ids.has(findingId)
        || (severity !== 'blocker' && severity !== 'major' && severity !== 'minor')
        || !boundedText(location, 4096) || !boundedText(evidence, maxReasonBytes)
        || !boundedText(suggestion, maxReasonBytes)) {
      throw new HarnessStoreError(400, 'Review findings require unique IDs, severity, location, evidence and suggestion');
    }
    ids.add(findingId);
    return { findingId, severity, location, evidence, suggestion };
  });
}

function responsesFrom(text: string, findings: Finding[]): ReviewResponse[] {
  const { spec, responses } = jsonObject(text, 'Review response');
  if (!boundedText(spec, maxOutputBytes) || !Array.isArray(responses) || responses.length !== findings.length) {
    throw new HarnessStoreError(400, 'Review response requires a revised spec and one response per finding');
  }
  const ids = new Set(findings.map(finding => finding.findingId));
  return responses.map(response => {
    if (!isRecord(response)) throw new HarnessStoreError(400, 'Invalid finding response');
    const { findingId, disposition, reason: rationale } = response;
    if (typeof findingId !== 'string' || !ids.delete(findingId) || (disposition !== 'accept' && disposition !== 'dispute')
        || !boundedText(rationale, maxReasonBytes)) {
      throw new HarnessStoreError(400, 'Each response requires the corresponding finding ID, disposition and reason');
    }
    return { findingId, disposition, reason: rationale };
  });
}

export function reconciliationFrom(text: unknown): { evidence: string; result?: RunResult } {
  const { outcome, evidence, output } = jsonObject(text, 'Reconciliation');
  if (outcome === 'stopped') return { evidence: reason(evidence) };
  if (outcome === 'succeeded' && boundedText(output, maxOutputBytes)) {
    return { evidence: reason(evidence), result: { status: 'succeeded', output } };
  }
  throw new HarnessStoreError(400, 'Reconciliation requires a stopped or succeeded outcome, with output for success');
}

export function boundedResult(result: RunResult): RunResult {
  if (result.status !== 'succeeded' && result.status !== 'blocked' && result.status !== 'failed' && result.status !== 'unknown') {
    throw new HarnessStoreError(400, 'Invalid run result');
  }
  if (result.output !== undefined && (typeof result.output !== 'string' || Buffer.byteLength(result.output) > maxOutputBytes)) {
    return {
      status: result.status === 'succeeded' ? 'failed' : result.status,
      error: 'Run output exceeds 1 MiB or has an invalid type',
    };
  }
  const error = result.error === undefined || boundedText(result.error, maxReasonBytes)
    ? result.error : 'Run error exceeds 8192 bytes or has an invalid type';
  const subagents=result.subagents?.slice(0,128).filter(child=>typeof child.nativeSessionId==='string' && /^[a-zA-Z0-9-]{1,128}$/.test(child.nativeSessionId))
    .map(({nativeSessionId,status})=>({nativeSessionId,...(typeof status==='string' && /^[a-zA-Z]{1,24}$/.test(status)?{status}:{})}));
  const diffDigest=result.status==='succeeded'&&typeof result.diffDigest==='string'&&/^[a-f0-9]{64}$/.test(result.diffDigest)
    ?result.diffDigest:undefined;
  return { status: result.status, output: result.output, error,...(subagents?.length?{subagents}:{}),...(diffDigest&&{diffDigest}) };
}

export function applySuccess(task: HarnessTask, output: unknown): void {
  if (!boundedText(output, maxOutputBytes)) {
    throw new HarnessStoreError(400, `A successful ${task.step} run requires nonempty output within 1 MiB`);
  }

  task.note = undefined;
  task.status = 'queued';
  const limit=reviewRoundLimit(task);
  const nextGate=task.template?.workflow===reviewHarnessWorkflow?'review_complete':'before_plan';
  switch (task.step) {
    case 'spec':
      if (task.gate && task.round >= limit) {
        task.status = 'needs_you';
        task.note = 'Revised specification needs a human decision after the review limit';
        break;
      }
      task.round = task.gate ? task.round + 1 : 1;
      task.gate = undefined;
      task.step = 'review';
      break;
    case 'review':
      task.findings = findingsFrom(output);
      task.responses = [];
      if (task.findings.length) task.step = 'respond';
      else gate(task, nextGate);
      break;
    case 'respond': {
      task.responses = responsesFrom(output, task.findings);
      const highPriority = task.findings.filter(finding => finding.severity !== 'minor');
      const disputes = new Set(task.responses.filter(item => item.disposition === 'dispute').map(item => item.findingId));
      if (highPriority.some(finding => disputes.has(finding.findingId))) {
        gate(task, 'disagreement', 'Author disputes a high-priority finding');
      } else if (task.round >= limit) {
        if (!highPriority.length) {
          gate(task, nextGate);
          break;
        }
        const previous = task.runs.findLast(run => run.step === 'review' && run.round === task.round - 1
          && run.status === 'succeeded')?.output;
        const previousHigh = previous ? findingsFrom(previous).filter(finding => finding.severity !== 'minor') : [];
        const stalled = highPriority.length >= previousHigh.length && previousHigh.some(finding =>
          highPriority.some(current => current.findingId === finding.findingId
            || (current.location === finding.location && current.evidence === finding.evidence)));
        gate(task, 'disagreement', stalled
          ? 'High-priority findings persist after the review limit'
          : 'High-priority findings still need a decision at the review limit');
      } else {
        task.round++;
        task.step = 'review';
      }
      break;
    }
    case 'plan':
      task.step = 'implement';
      break;
    case 'implement':
      task.step = 'verify';
      break;
    case 'verify':
      task.status = 'ready';
      break;
  }
}

function gate(task: HarnessTask, decision: NonNullable<HarnessTask['gate']>, note?: string): void {
  task.status = 'needs_you';
  task.gate = decision;
  task.note = note;
}

export function executionFor(task: Pick<HarnessTask,'step'|'model'|'effort'|'selections'|'template'>, step = task.step) {
  return step === 'verify' ? {agent:'local' as const,model:undefined,effort:undefined} : harnessSelection(task,step);
}

export function validateSelections(value: unknown, allowReset: boolean): NonNullable<HarnessCommand['selections']> {
  if (!isRecord(value)) throw new HarnessStoreError(400,'Invalid workflow selections');
  const selections: NonNullable<HarnessCommand['selections']> = {};
  for (const step of Object.keys(value)) {
    if (!harnessModelSteps.some(item=>item===step)) throw new HarnessStoreError(400,'Invalid workflow step for agent selection');
  }
  for (const step of harnessModelSteps) {
    if (!Object.hasOwn(value,step)) continue;
    const config=value[step];
    if (allowReset && config===null) {
      selections[step]=null;
      continue;
    }
    if (!isRecord(config) || Object.keys(config).some(key=>!['agent','model','effort'].includes(key))) {
      throw new HarnessStoreError(400,'Invalid workflow agent selection');
    }
    const agent=harnessModelAgents.find(candidate=>candidate===config.agent);
    if (!agent) throw new HarnessStoreError(400,'Unknown workflow agent');
    for (const value of [config.model,config.effort]) {
      if (value!==undefined && (!boundedText(value,120) || value.trim()!==value || /[\u0000-\u001f\u007f]/.test(value))) {
        throw new HarnessStoreError(400,'Invalid native model or reasoning effort');
      }
    }
    const {model,effort}=config as {model?:string;effort?:string};
    selections[step]={agent,...(model!==undefined&&{model}),...(effort!==undefined&&{effort})};
  }
  return selections;
}

export function assertStepCapabilities(agent: ReturnType<typeof executionFor>['agent'], step: HarnessStep) {
  if (step === 'verify' && agent === 'local') return;
  const requirement=step==='implement'?'isolatedWrite':'frozenRead';
  if (agent==='local' || !harnessAgentCapabilities[agent]?.[requirement] || !(harnessAgentCapabilities[agent].steps as readonly HarnessStep[]).includes(step)) {
    throw new HarnessStoreError(409, step==='implement'
      ? 'The selected agent does not enforce isolated workspace writes for automatic implementation.'
      : 'The selected agent does not enforce read-only access to frozen inputs.');
  }
}
