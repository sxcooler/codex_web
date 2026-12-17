import type {AgentCatalog,EditorPermission,EditorPermissionActivity} from './agents.ts';
import type {ConversationWriteCeiling,FixedConversationWriteCeiling} from './conversation-write-ceiling.ts';
import type {ProjectMemoryReference} from './project-memory.ts';
import type {AcpReplayCoverage} from './acp-replay.ts';
export type {ProjectMemoryReference} from './project-memory.ts';

export type ConversationAgent=string;
export type TurnSelection={model?:string;effort?:string;permissionMode?:string};
export type HandoffSelection={requiredTurnIds:string[];selectedOnly?:true;acknowledgeAcpReplay?:true};
export const conversationTopicTitleLimit=120;
export const conversationRequirementLimit=8*1024;
export type ConversationTopic={id?:string;title?:string;closed?:true};
export type ConversationTopicChange={kind:'start';title:string}|{kind:'end'}|
  {kind:'replace';turnId:string;text:string}|{kind:'withdraw';turnId:string};
export type ConversationTopicCommand=ConversationTopicChange&{expectedVersion:number;clientRequestId:string};
export type ConversationRequirementChange={id:string;kind:'replace'|'withdraw';sourceDigest:string;recordedAt:string;replaces?:string;text?:string};
export type HandoffBudgetFailure={
  limitBytes:number;requiredBytes:number;
  missing:{turnId?:string;role:'current'|'user'|'assistant'|'status'|'project-memory'|'requirement';bytes:number}[];
};
export type TurnInput=TurnSelection&{agentId:ConversationAgent;text:string;expectedVersion:number;handoffSelection?:HandoffSelection;proposeProjectMemory?:true;attachmentIds?:string[]};
export type TurnCommand=TurnInput&{clientRequestId:string;handoffDigest?:string};
export type TurnAction={clientRequestId:string;turnId:string;expectedVersion:number;requestId?:string;optionId?:string;answer?:unknown};
export type TurnRecoveryCommand=Pick<TurnAction,'clientRequestId'|'turnId'|'expectedVersion'>;
export type TurnRecoveryKind='stop'|'verify-release';
export type TurnWriterProof='codex-writer'|'acp-close';
export type TurnRecoveryRelease={status:'unverified';checkedAt:string;reason:string}|{status:'verified';checkedAt:string;method:TurnWriterProof};
export type TurnLateEvidence={status:'completed'|'failed'|'cancelled';nativeTurnId:string;recordedAt:string;reply:string};
export type TurnRecovery={tracking:'stopped';stoppedAt:string;release?:TurnRecoveryRelease;lateEvidence?:TurnLateEvidence};
export type TurnRecoveryReceipt={kind:TurnRecoveryKind;turnId:string;clientRequestId:string;stoppedAt:string;release?:TurnRecoveryRelease};
export type ConversationActionStatus='reserved'|'dispatching'|'not-sent'|'written'|'accepted'|'rejected'|'unknown';
export type NotificationKind='complete'|'failed'|'approval'|'input';
export type RoundNotification={roundId:string;kind:NotificationKind;requestId?:string;eventKey:string;nativeThreadId?:string};
export type ConversationActionReceipt={
  clientRequestId:string;status:ConversationActionStatus;
  kind?:'approval'|'input'|'cancel';turnId?:string;requestId?:string;legacy?:true;
  evidence?:'local-write'|'native-rpc-reply';
};
export type TurnSettings=TurnSelection&{approval?:'per-item'|'auto-review'|'none';writeScope?:'unknown'|'read-only'|'workspace'|'full'};
export type HandoffStatus='completed'|'failed'|'cancelled'|'unknown'|'running';
export type SourceAttachment={kind:'image'|'file'|'unknown';name?:string;uploadId?:string};
export type HandoffMaterial={turnId:string;agentId:string;role:'user'|'assistant'|'status'|'attachment'|'turn'|'requirement'|'superseded-original';status:HandoffStatus;digest:string;changeId?:string};
export type HandoffOmission=HandoffMaterial&{reason:'already-delivered'|'budget'|'restricted'|'source-only'|'outside-selection'|'superseded'|'history-incomplete';
  attachmentKinds?:SourceAttachment['kind'][]};
export type ConversationHandoff={bytes:number;digest:string;included:HandoffMaterial[];omitted:HandoffOmission[];
  ruleVersion?:2;historyBytes?:number;
  topicId?:string;handoffSelection?:HandoffSelection;selectionDigest?:string;sourceVersion?:number;memoryRevision?:number;projectMemory?:ProjectMemoryDelivery;acpReplayGaps?:AcpReplayCoverage[]};
export type ProjectMemoryReadState={revision:number;entries:ProjectMemoryReference[]};
export type ProjectMemoryDelivery={
  revision:number;replacesPrevious:boolean;included:ProjectMemoryReference[];
  omitted:(ProjectMemoryReference&{reason:'already-delivered'|'budget'|'candidate-limit'})[];
  outsideCandidateCount?:number;withdrawn?:ProjectMemoryReference[];
};
export type ConversationPending={id:string;kind:'approval'|'input';method:string;data:unknown};
export type ConversationCapabilities=AgentCatalog&{writeCeilings?:FixedConversationWriteCeiling[];permissions:{
  id:string;available:boolean;reason?:string;writeScope?:TurnSettings['writeScope'];approval?:TurnSettings['approval'];
}[]};
export type ConversationTurn={
  toolSteps?:import('./agents.ts').EditorToolStep[];
  id:string;bindingId:string;agentId:ConversationAgent;text:string;reply:string;nativeSessionId?:string;nativeTurnId?:string;
  clientRequestId?:string;status:HandoffStatus|'preparing'|'dispatching';requested:TurnSelection;configured?:TurnSettings;actual?:TurnSettings;routedModel?:string;
  deliveryState:'reserved'|'not-sent'|'possibly-sent'|'received';
  writeCeiling?:FixedConversationWriteCeiling;
  source:'web'|'native'|'legacy-web';sourceTurnId?:string;handoff?:ConversationHandoff;projectMemory?:ProjectMemoryDelivery;
  memoryProposal?:{projectId:string;processed?:true};
  topicId?:string;requirementChanges?:ConversationRequirementChange[];
  unsharedAttachments?:true;
  sourceAttachments?:SourceAttachment[];historyIncomplete?:true;
  attachments?:import('./agy-attachments.ts').AgyAttachmentFile[];
  recovery?:TurnRecovery;
  permission?:EditorPermission;permissionHistory?:EditorPermissionActivity[];pending?:ConversationPending[];error?:string;errorCode?:string;
  handoffBudget?:HandoffBudgetFailure;
};
export type QueuedTurn={clientRequestId:string;expectedTurnId:string;text:string;state:'queued'|'held'};
export type QueueTurnInput=Omit<QueuedTurn,'state'>&TurnSelection;
export type ConversationTimeline={
  queueAvailable?:true;
  restrictedSources?:ConversationAgent[];
  sessionEvents?:import('./agents.ts').EditorSessionEvent[];
  conversationId:string;version:number;projectId?:string;canSend:boolean;blockReason?:string;managed:boolean;
  activeAgentId?:ConversationAgent;
  activeBindingId?:string;
  topic?:ConversationTopic;
  acpReplayGaps?:AcpReplayCoverage[];
  writeCeiling?:ConversationWriteCeiling;
  bindings:{id:string;agentId:ConversationAgent;nativeSessionId?:string;identity:'verified'|'unknown';retired?:true;topicId?:string}[];
  turns:ConversationTurn[];
  window?:{
    nextCursor?:string;
    positions:number[];
    confirmedSettings:{bindingId:string;settings:TurnSettings}[];
    latestWeb?:ConversationTurn;
    receipt?:ConversationTurn;
    requirementSource?:ConversationTurn;
  };
  recoveryReceipt?:TurnRecoveryReceipt;
  actions?:ConversationActionReceipt[];
  queuedTurn?:QueuedTurn;
};
