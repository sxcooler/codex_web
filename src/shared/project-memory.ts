import type {ProjectMemoryDelivery} from './conversation-turns.ts';

export const projectMemoryTextLimit = 2048;

export type ProjectMemorySelection = {
  conversationId:string;turnId:string;role:'user'|'assistant';quote:string;digest:string;
};
export type VerifyProjectMemorySource = (projectId:string,selection:Pick<ProjectMemorySelection,'conversationId'|'turnId'|'role'>)=>
  Promise<(Pick<ProjectMemorySelection,'conversationId'|'turnId'|'role'> & {projectId:string;text:string})|undefined>;

export type HarnessMemorySource = {kind:'harness';taskId:string;runId:string;handoffDigest:string;digest:string;
  artifact?:{id:string;digest:string}};
type ConversationMemorySource = {kind:'conversation';proposedBy?:string} & ProjectMemorySelection;
export type AgentConversationMemorySource = ConversationMemorySource & {proposedBy:string};
export type RecordAgentConversationMemory = (projectId:string,source:AgentConversationMemorySource)=>void;
export type ProjectMemorySource = ConversationMemorySource | HarnessMemorySource | {kind:'correction';digest:string};
export type ProjectMemoryEntry = {
  id:string;version:number;status:'proposed'|'active'|'revoked';text:string;source:ProjectMemorySource;
  supersedesVersion?:number;recordedAt:string;
};
export type ProjectMemoryReference = {id:string;version:number;sourceDigest:string};
export type ProjectMemorySnapshot = {revision:number;entries:ProjectMemoryEntry[];brief:string;
  outsideCandidateCount?:number;retained?:ProjectMemoryReference[]};
export type ProjectMemorySnapshotReader = (projectId:string,previous?:readonly ProjectMemoryReference[])=>ProjectMemorySnapshot;
export type FirstMemoryPrompt = {prompt:string;projectMemory?:ProjectMemoryDelivery};
export type NativeFirstMemory = {
  threadId:string;projectId:string;clientRequestId:string;signature:string;text:string;promptDigest:string;projectMemory:ProjectMemoryDelivery;
  turnId?:string;status?:string;
};
export type NativeFirstMemoryReader=(scope:string,threadId:string)=>NativeFirstMemory|undefined;
export type ProjectMemoryCommand = {commandId:string;expectedVersion:number} & (
  {type:'propose';source:ProjectMemorySelection} |
  {type:'confirm'|'revoke';id:string} |
  {type:'correct';id:string;text:string}
);

export class ProjectMemoryError extends Error {
  readonly code = 'SHARED_MEMORY_ERROR';
  readonly statusCode:number;
  constructor(statusCode:number,message:string) { super(message);this.statusCode=statusCode; }
}
