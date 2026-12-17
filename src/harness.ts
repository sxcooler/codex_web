export type HarnessStep = 'spec' | 'review' | 'respond' | 'plan' | 'implement' | 'verify';
export {awaitsUser,isFinished,lastKnownActivity,orderedActivity,withEarlierActivity,
  type ActivityState,type ActivityFrame,type ActivityRow,type ActivityEvent,
  type ActivitySummary,type ActivityHistory,type ActivitySubagent} from './shared/workbench.ts';
export type TaskStatus = 'queued' | 'running' | 'needs_you' | 'ready' | 'completed' | 'blocked' | 'unknown';
export type AdapterId = 'codex' | 'antigravity' | 'local' | 'human';
export {agyPermissionModes,isAgyPermissionMode} from './shared/agy-permissions.ts';
export {providerSelection} from './shared/provider-continuity.ts';
export type {ConversationAttention,ConversationAttentionItem} from './shared/conversation-attention.ts';
export type { AgentDescriptor, AgentModel, AgentCatalog, AgentChatTurn, AgentChatSummary, AgentChatSnapshot, EditorPermission, EditorToolStep, EditorSessionEvent, DirectorySource, DirectorySourceState } from './shared/agents.ts';
export type {AgentUsage,AgentUsageGroup,AgentUsageReason} from './shared/agent-usage.ts';
export type {AgentOperation,AgentOperations} from './shared/agents.ts';
export {agyAttachmentMime,agyPromptBytes} from './shared/agy-attachments.ts';
export type {AgyAttachmentFile} from './shared/agy-attachments.ts';
export type {ManagementCommand,ManagementField,ManagementFlags,ManagementState} from './shared/conversation-management.ts';
export type {ProjectMemoryEntry,ProjectMemoryCommand,ProjectMemorySnapshot,ProjectMemorySelection,ProjectMemorySource,VerifyProjectMemorySource} from './shared/project-memory.ts';
export {projectMemoryTextLimit} from './shared/project-memory.ts';
export {conversationRequirementLimit,conversationTopicTitleLimit} from './shared/conversation-turns.ts';
export type {ConversationTopicChange} from './shared/conversation-turns.ts';
export type {QueueTurnInput} from './shared/conversation-turns.ts';
export type {ConversationActionReceipt,ConversationActionStatus,ConversationAgent,ConversationCapabilities,ConversationHandoff,ConversationTimeline,ConversationTurn,HandoffBudgetFailure,HandoffSelection,TurnAction,TurnCommand,TurnInput,TurnLateEvidence,TurnRecovery,TurnRecoveryCommand,TurnRecoveryKind,TurnRecoveryReceipt,TurnRecoveryRelease,TurnSettings as ConversationTurnSettings} from './shared/conversation-turns.ts';
export type {ConversationWriteCeiling,ConversationWriteCeilingCommand,FixedConversationWriteCeiling} from './shared/conversation-write-ceiling.ts';
export const harnessModelSteps = ['spec', 'review', 'respond', 'plan', 'implement'] as const;
export type HarnessModelStep = typeof harnessModelSteps[number];
export const harnessModelAgents = ['codex', 'antigravity'] as const;
export type HarnessModelAgent = typeof harnessModelAgents[number];
export type HarnessSelection = {agent: HarnessModelAgent; model?: string; effort?: string};
export type HarnessSelections = Partial<Record<HarnessModelStep, HarnessSelection>>;
export const builtinHarnessTemplate = 'spec-review-implement';
export const reviewHarnessWorkflow = 'spec-review-only';
export type HarnessWorkflow = typeof builtinHarnessTemplate | typeof reviewHarnessWorkflow;
export const harnessScriptChecks = ['test','typecheck','build'] as const;
export type HarnessScriptCheck = typeof harnessScriptChecks[number];
export function validHarnessScriptChecks(value:unknown):value is HarnessScriptCheck[] {
  return Array.isArray(value) && value.includes('test') && new Set(value).size===value.length
    && Array.from(value).every(check=>harnessScriptChecks.some(known=>known===check));
}
export type HarnessTemplate = {id:string; version:number; revision:string; defaults:HarnessSelections;
  workflow?:HarnessWorkflow;reviewRounds?:number;parallelJoin?:HarnessJoinStrategy;scriptChecks?:readonly HarnessScriptCheck[]};
export function modelStepsForWorkflow(template?:HarnessTemplate) {
  return template?.workflow===reviewHarnessWorkflow?harnessModelSteps.slice(0,3):harnessModelSteps;
}
export const harnessStepRoles = {
  spec:'author',review:'independent_reviewer',respond:'author',plan:'planner',implement:'implementer',verify:'verifier',
} as const satisfies Record<HarnessStep,string>;
export const harnessDefaultAgents:Record<HarnessModelStep,HarnessModelAgent> = {
  spec: 'codex', review: 'antigravity', respond: 'codex', plan: 'codex', implement: 'codex',
};
export const harnessAgentCapabilities = {
  codex: {frozenRead:true, isolatedWrite:true,steps:['spec','review','respond','plan','implement'],foregroundPriority:true},
  antigravity: {frozenRead:true, isolatedWrite:false,steps:['spec','review','respond','plan'],foregroundPriority:false},
} as const;
export function harnessSelection(task: Pick<HarnessTask,'model'|'effort'|'selections'|'template'>,step:HarnessModelStep): HarnessSelection {
  const declared=task.template?.defaults[step];
  const agent=declared?.agent??harnessDefaultAgents[step];
  return task.selections?.[step] ?? (task.template?.id!==builtinHarnessTemplate?declared:undefined) ?? {
    agent,
    ...(agent==='codex' && {
      ...(task.model!==undefined && {model:task.model}), ...(task.effort!==undefined && {effort:task.effort}),
    }),
  };
}
export type RunStatus = 'running' | 'succeeded' | 'blocked' | 'failed' | 'unknown';
export type Binding = { nativeSessionId: string; turnId?: string; epoch?: string; scope?:string };
export type NativeAttention = {nativeSessionId:string;requestId:string;turnId?:string;kind:'approval'|'input'};
export type SubagentRef = {nativeSessionId:string;status?:string};
export type HarnessRun = {
  id: string; conversationId: string; step: HarnessStep; adapter: AdapterId; round: number;
  status: RunStatus; startedAt: string; endedAt?: string; binding?: Binding; subagents?:SubagentRef[];
  output?: string; digest?: string; error?: string; parentId?: string; manifest: Record<string, unknown>;
  diffDigest?:string;
  reconciliation?: { evidence: string; outcome: 'stopped' | 'succeeded'; previousError?: string };
};
export type HarnessArtifact = {name:string; digest:string; mediaType:'text/markdown'|'application/json'|'text/plain'|'text/x-diff'};
export function harnessArtifacts(run:HarnessRun):HarnessArtifact[] {
  const files:HarnessArtifact[]=[];
  const add=(name:string,digest:unknown,mediaType:HarnessArtifact['mediaType'])=>{
    if (typeof digest==='string'&&/^[a-f0-9]{64}$/.test(digest)) files.push({name,digest,mediaType});
  };
  if (run.output!==undefined) {
    if (run.status!=='succeeded' && run.step!=='verify') add('run.log',run.digest,'text/plain');
    else if (run.step==='review') add(`review-r${run.round}.json`,run.digest,'application/json');
    else if (run.step==='respond') add(`response-r${run.round}.json`,run.digest,'application/json');
    else if (run.step==='verify') add('verification.txt',run.digest,'text/plain');
    else add(`${run.step}.md`,run.digest,'text/markdown');
  }
  add('handoff.json',run.manifest.handoffDigest,'application/json');
  add('project-brief.md',run.manifest.briefRevision,'text/markdown');
  const proof=run.manifest.verifiedDiff as {digest?:unknown}|undefined;
  add('worktree.diff',proof?.digest??run.diffDigest,'text/x-diff');
  return files;
}
export type Finding = { findingId: string; severity: 'blocker' | 'major' | 'minor'; location: string; evidence: string; suggestion: string };
export type ReviewResponse = { findingId: string; disposition: 'accept' | 'dispute'; reason: string };
export type HarnessCheckpoint = { taskId: string; runId: string; reviewRunId: string; baseCommit: string; specDigest: string };
export type LocalIntakeSource='timer'|'ci'|'local';
export type HarnessIntake = {source:'web'|'cli'|LocalIntakeSource; key:string; receivedAt:string; digest:string;ruleId?:string;policyCommit?:string};
export type HarnessTask = {
  id: string; projectId: string; title: string; version: number; status: TaskStatus; step: HarnessStep;
  requirements?:string; variant?:string;
  intake?:HarnessIntake;
  model?:string; effort?:string;
  selections?: HarnessSelections; template?: HarnessTemplate; workflowBase?:string;
  gate?: 'before_plan' | 'disagreement' | 'review_complete'; round: number; updatedAt: string; runs: HarnessRun[]; attention?:NativeAttention;
  findings: Finding[]; responses: ReviewResponse[]; note?: string; forkedFrom?: HarnessCheckpoint;
  joins?:HarnessJoin[];
};
export function canForkHarnessCheckpoint(task:HarnessTask):boolean {
  return (task.status==='needs_you'&&task.gate==='before_plan') || (!task.forkedFrom && !!task.template?.parallelJoin
    && ['plan','implement','verify'].includes(task.step) && ['queued','running','ready','blocked'].includes(task.status));
}
export type HarnessSnapshot = {cursor: number; tasks: HarnessTask[]};
export type HarnessOverviewTask = Pick<HarnessTask,'id'|'projectId'|'title'|'version'|'status'|'step'|'gate'|'round'|'updatedAt'
  |'attention'|'forkedFrom'|'model'|'effort'|'selections'> & {
  intake?:Pick<HarnessIntake,'source'>; findings:[]; responses:[]; runs:HarnessRun[];
};
export type HarnessJoinStrategy = 'all_success' | 'collect_all';
export type HarnessJoin = {
  id:string;name:string;strategy:HarnessJoinStrategy;checkpoint:HarnessCheckpoint;branchIds:string[];
  status:'pending'|'succeeded'|'collected'|'blocked'; openedAt:string; closedAt?:string;
  evidence?:{taskId:string;outcome:HarnessComparisonBranch['outcome'];runId?:string;digest?:string;diffDigest?:string}[];
};
export type HarnessComparisonBranch = {
  taskId: string; title: string; taskStatus: TaskStatus; step: HarnessStep; comparable: boolean; accepted: boolean;
  outcome: 'pending' | 'blocked' | 'unknown' | 'verified' | 'unverified' | 'scope_changed';
  verification?: {runId: string; status: RunStatus; current: boolean; endedAt?: string; digest?: string; diffDigest?: string;
    output?: string; outputTruncated?: boolean; error?: string};
};
export type HarnessComparison = {
  strategy: HarnessJoinStrategy; cursor: number;
  groups: {checkpoint: HarnessCheckpoint; status: 'insufficient' | 'pending' | 'blocked' | 'succeeded' | 'collected';
    branches: HarnessComparisonBranch[]}[];
};
export type HarnessCommand = {
  commandId: string; expectedVersion: number; type: 'create' | 'approve' | 'revise' | 'manual_review' | 'accept' | 'retry' | 'reconcile' | 'fork' | 'freeze_join' | 'resolve_join';
  taskId?: string; title?: string; text?: string;
  model?:string|null; effort?:string|null;
  selections?: Partial<Record<HarnessModelStep, HarnessSelection|null>>; templateId?:string; templateRevision?:string;
  intakeSource?:'web'|'cli';
  join?:{name:string;branchIds:string[];strategy?:HarnessJoinStrategy};
  joinId?:string;
};
export type RunResult = {status: Exclude<RunStatus, 'running'>; output?: string; error?: string;subagents?:SubagentRef[];diffDigest?:string};
export type GatewayAccess = {url: string; token: string; tools?: readonly string[]; wasDiscovered?:()=>boolean};
export type HarnessGatewayAudit = {
  tool:string; step:HarnessStep; outcome:'allowed'|'denied'|'revoked'|'expired'|'policy_changed'; time:number; source:string|null;
};
export type NativeProjection = {
  projectRules:string;
  managedRules:readonly {name:string;text:string}[];
  skills:readonly {name:string;digest:string;text:string;compat:string;scope:'project'|'managed'}[];
};
export type HarnessDispatchQuota = {account?:string; identity?:string; quota:'available'|'exhausted'|'unknown'; retryAt?:number};
export type AdapterInput = {
  task: HarnessTask; run: HarnessRun; cwd: string; prompt: string; signal: AbortSignal;
  gateway?: GatewayAccess; projection?: NativeProjection;
  onBinding: (binding: Binding) => void; onProgress?: () => void; beforePrompt?:()=>Promise<void>; beforeDispatch?:()=>void;
};
export type AgentExecutor = ((input: AdapterInput) => Promise<RunResult>) & {recordsDispatch?:true;quota?:()=>Promise<HarnessDispatchQuota>;inspectRun?:(run:HarnessRun,signal:AbortSignal)=>Promise<RunResult|{status:'observing'}|undefined>|undefined};
