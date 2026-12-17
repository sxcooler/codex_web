import type {ConversationDriver,ConversationTarget} from './conversation-turn-driver.ts';
import type {AcpReplayFingerprint,AcpReplayGap,AcpReplayObservation} from './acp-replay.ts';
import type {AgentUsageReading,AgentUsageRequest} from './agent-usage.ts';
import type {AgyAttachment,AgyAttachmentFile} from './agy-attachments.ts';

export type NativeHistoryRow={sessionId:string;title?:string;updatedAt?:string};
export type NativeHistoryPage={sessions:NativeHistoryRow[];nextCursor?:string;canFork:boolean};
export type NativeHistoryMessage={role:'user'|'assistant';text:string};
export type NativeHistoryRequest={sessionId:string;fork:boolean;beforeFork?:()=>void;beforeRead:(id:string)=>void};
export type NativeHistory={
  list:(cwd:string,cursor?:string)=>Promise<NativeHistoryPage>;
  read:(cwd:string,request:NativeHistoryRequest)=>Promise<{sessionId:string;messages:NativeHistoryMessage[]}>;
};
export type AgentOperation={
  state:'supported'|'unsupported'|'unknown'|'unavailable';
  reason?:string;
  types?:('image'|'text'|'file')[];
  discovery?:true;
  passiveSampling?:true;
};
export type AgentOperations=Record<'models'|'efforts'|'attachments'|'history'|'queue'|'steer'|'cancel'|'approval'|'input'|'resume'|'writeCeiling'|'plugins'|'nativeSettings',AgentOperation>&{
  usage:AgentOperation&{source?:'native-account'};
};
export type AgentDescriptor = {
  id: string;
  label: string;
  view: 'native' | 'standard';
  available: boolean;
  conversation?: boolean;
  permissionModes?:readonly string[];
  configured?: boolean;
  reason?: string;
  operations?:AgentOperations;
};

export type AgentModel = {id: string; label: string; efforts?: string[];inputModalities?:readonly string[]};
export type AgentModelDiscovery = {
  source: 'cli'|'session';
  current?: {model:string;effort?:string};
  failure?: 'not-installed'|'unsupported-version'|'not-signed-in'|'read-failed';
  candidates: {id:string;label:string;availability:'unverified'|'cli-only'}[];
};
export type AgentCatalog = {models: AgentModel[]; defaultModel?: string; defaultEffort?: string; discovery?:AgentModelDiscovery; sessionDetails?:EditorSessionDetails;
  defaultPermissionMode?:string;nativePermissions?:NativePermissionEvidence;
  operations?:AgentOperations;attachmentTypes?:('image'|'text')[];sessionCapabilities?:{resume:boolean;close:boolean}};
export type AgentCatalogOptions = {model?:string;mode?:'discovery'|'session';refresh?:number};
export type AgentPlugin = {name:string;version?:string;enabled?:boolean};
export type NativePermissionPreset='auto'|'default'|'review'|'accept-edits'|'plan'|'turbo'|'strict';
export type NativePermissionSource={state:'configured'|'default'|'unverified';preset?:NativePermissionPreset;categories:string[]};
export type NativePermissionEvidence={
  app:NativePermissionSource;cli:NativePermissionSource;project:NativePermissionSource;
  session?:{state:'reported';modeId:string;autoConfirmed?:true;source?:'cli-settings'|'session'};
  approvals:('allow_once'|'reject_once'|'allow_always'|'reject_always')[];
  writeScope:'unknown';
};
export type EditorPermission = {id: string; title: string;
  native?:{sessionId:string;rpcId:string|number;toolCallId?:string;action?:string};
  options: {id: string; label: string; kind?:'allow_once'|'reject_once'|'allow_always'|'reject_always'}[]};
export type EditorPermissionActivity={request:EditorPermission;response?:'written'|'cancelled';
  automatic?:true;clientRequestId?:string;decision?:NonNullable<EditorPermission['options'][number]['kind']>;toolState?:'in_progress'|'completed'|'failed'};
export type EditorSessionEvent={kind:'reply'|'tool'|'plan'|'context'|'request'|'title';text:string;time:number};
export type EditorSessionDetails={
  title?:string;
  mode?:{selected:string;available:{id:string;label:string;description?:string}[]};
  commands?:{name:string;description?:string}[];
};
export type EditorToolStep={id:string;title:string;status?:'pending'|'in_progress'|'completed'|'failed';detail?:string};

export type EditorNativeSession = {
  onSessionEvent?:(event:EditorSessionEvent)=>void;
  nativeSessionId: string;
  sessionCapabilities?: {resume:boolean;close:boolean};
  attachmentTypes?:('image'|'text')[];
  takeReplay?():AcpReplayObservation|undefined;
  catalog: AgentCatalog;
  select(model?: string, effort?: string, permissionMode?:string): Promise<{model?: string; effort?: string}>;
  checkPrompt?(text:string,attachments:readonly AgyAttachment[]):void;
  prompt(text: string, events: {
    text: (delta: string) => void;
    pending?: (requests:import('./conversation-turns.ts').ConversationPending[])=>void;
    permission: (request: EditorPermission) => void;
    permissionCleared?: () => void;
    permissionHistory?: (history:EditorPermissionActivity[]) => void;
    tool: (summary: string, steps?:EditorToolStep[]) => void;
  },attachments?:readonly AgyAttachment[]): Promise<{status: 'completed' | 'cancelled' | 'failed' | 'unknown'; error?: string; received?: false}>;
  respond?(requestId:string,answer:unknown,beforeWrite?:()=>void):void;
  answer(requestId: string, optionId: string, beforeWrite?:()=>void): void;
  cancel(beforeWrite?:()=>void): boolean|void;
  close(requireNativeConfirmation?: boolean): Promise<void>;
  closeForRecovery?():Promise<boolean>;
};

export type OwnedAcpSession=EditorNativeSession&{disconnect():Promise<void>};

export type AgentChatTurn = {
  id: string; clientRequestId?: string; text: string; reply: string;
  status: 'running' | 'completed' | 'cancelled' | 'failed' | 'unknown';
  permissionMode?:string; model?: string; effort?: string; error?: string; tools?: string[]; toolSteps?:EditorToolStep[]; permission?: EditorPermission;
  permissionHistory?:EditorPermissionActivity[];
  pending?:import('./conversation-turns.ts').ConversationPending[];
  projectMemory?:import('./conversation-turns.ts').ProjectMemoryDelivery;
  projectMemoryState?:import('./conversation-turns.ts').ConversationTurn['deliveryState'];
  unsharedAttachments?:true;
  attachmentDelivery?:'pending'|'received'|'not-sent';
  attachments?:AgyAttachmentFile[];
  acpPrompt?:AcpReplayFingerprint;
  acpReplayGap?:AcpReplayGap;
};
export type AgentChatSummary = {
  id: string; agentId: string; title: string; updatedAt: string; projectId?: string; model?: string; effort?: string;
};
export type AgentChatSnapshot = AgentChatSummary & {nativeHistory?:NativeHistoryMessage[];sessionEvents?:EditorSessionEvent[];version:number;turns:AgentChatTurn[];catalog?:AgentCatalog;archived?:boolean;
  window?:{nextCursor?:string;positions:number[];receipt?:AgentChatTurn}};

export type DirectorySource = 'native' | 'editor';
export type ConversationNavigation = {
  conversationId:string; source:DirectorySource; sourceId:string; agentId:string;
  conversationUrl:string; legacyUrl:string;
};
export type DirectorySourceState = 'ready' | 'pending' | 'stale' | 'unavailable';
export type ConversationDirectoryRow = {
  source: DirectorySource; id: string; conversationUrl: string; conversationId?:string; canonicalUrl?:string;
  agentId: string; agentLabel: string; workspaceId: string | null; name: string;
  createdAt: number | null; recencyAt: number | null;
  management?:import('./conversation-management.ts').ManagementState;
  legacyPreferenceRecovery?:string;
};

export type DirectorySort = 'updated_at' | 'created_at';
export type DirectoryPosition = {id: string; time: number | null; favorite:boolean};

export type LegacyEditorBinding={
  scope:()=>string|undefined;
  releaseLegacy:(target:ConversationTarget)=>Promise<boolean>;
  legacyCatalog:(id:string)=>Promise<AgentCatalog|undefined>;
  legacyLiveCatalog?:(id:string)=>AgentCatalog|undefined;
};

export type EditorAgent = {
  id: string;
  label: string;
  view: AgentDescriptor['view'];
  available(): Promise<boolean>;
  unavailableReason?:string;
  history?:NativeHistory;
  models(cwd: string,opts?:AgentCatalogOptions): Promise<AgentCatalog>;
  discoverModels?(cwd:string,owner:string,refresh?:number):Promise<AgentCatalog>;
  plugins?():Promise<AgentPlugin[]>;
  usage?(model:string|undefined,options:AgentUsageRequest):Promise<AgentUsageReading>;
  nativeAccountUsage?:true;
  passiveUsage?:true;
  nativeSettings?:true;
  permissionModes?:readonly string[];
  attachmentUploads?:true;
  open?(cwd: string, nativeSessionId?: string): Promise<EditorNativeSession>;
  openOwned?(cwd:string,nativeSessionId:string|undefined,beforeBind:(id:string)=>void):Promise<OwnedAcpSession>;
  conversation?: ConversationDriver|((legacy:LegacyEditorBinding)=>ConversationDriver);
  commandIdentity?:()=>string|undefined;
};
