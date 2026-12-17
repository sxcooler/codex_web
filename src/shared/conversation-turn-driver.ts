import type {EditorPermission,EditorPermissionActivity,EditorToolStep} from './agents.ts';
import type {ConversationAgent,ConversationCapabilities,ConversationPending,ConversationTurn,HandoffStatus,ProjectMemoryReadState,TurnSelection,TurnSettings,TurnWriterProof} from './conversation-turns.ts';
import type {FixedConversationWriteCeiling} from './conversation-write-ceiling.ts';
import type {AcpReplayFingerprint,AcpReplayGap,AcpReplayObservation} from './acp-replay.ts';
import type {AgyAttachment} from './agy-attachments.ts';
import type {AgentOperation,AgentOperations,EditorAgent} from './agents.ts';

export type ConversationBinding={id:string;agentId:ConversationAgent;scope?:string;account?:string;nativeSessionId?:string;legacy?:boolean;delivered:string[];projectMemory?:ProjectMemoryReadState;retired?:true;
  topicId?:string;acpKnown?:AcpReplayFingerprint[];acpReplayGap?:AcpReplayGap};
export type ConversationTarget={agentId:ConversationAgent;cwd:string;projectId?:string;nativeProjectId?:string;nativeArchived?:boolean;scope?:string;nativeSessionId?:string;legacy?:boolean;legacyId?:string;archived?:boolean;turns?:ObservedTurn[];
  verifyAcpProbe?:(agentId:string,scope:string,sessionId:string,existing:boolean)=>void;
  recordAcpTitle?:(nativeId:string,title:string)=>void;
  latestEditorTurn?:()=>{id:string;status:HandoffStatus}|undefined;
  readImportedGap?:()=>AcpReplayGap|undefined;
  loadTurns?:()=>ObservedTurn[];current?:()=>boolean;unverifiedNativeAccount?:true};
export type ObservedTurn={nativeTurnId:string;clientRequestId?:string;text:string;reply:string;status:HandoffStatus;configured?:TurnSettings;actual?:TurnSettings;routedModel?:string;legacyWeb?:true;
  deliveryState?:ConversationTurn['deliveryState'];error?:string;
  toolSteps?:EditorToolStep[];permissionHistory?:EditorPermissionActivity[];
  projectMemory?:ConversationTurn['projectMemory'];projectMemoryState?:ConversationTurn['deliveryState'];unsharedAttachments?:true;
  attachments?:ConversationTurn['attachments'];
  sourceAttachments?:ConversationTurn['sourceAttachments'];historyIncomplete?:true;
  acpPrompt?:AcpReplayFingerprint;acpReplayGap?:AcpReplayGap};
export type TurnUpdate={
  toolSteps?:EditorToolStep[];
  permissionHistory?:EditorPermissionActivity[];
  nativeTurnId?:string;reply?:string;configured?:TurnSettings;actual?:TurnSettings;routedModel?:string;permission?:EditorPermission|null;pending?:ConversationPending[];
};
type TurnResult=TurnUpdate&{status:HandoffStatus;error?:string;received?:boolean};
type DriverTarget={binding:ConversationBinding;target:ConversationTarget};
type DriverAction=DriverTarget&{turn:ConversationTurn;beforeWrite:()=>void};
export type NativeActionEvidence='not-sent'|'written'|'accepted'|'rejected';
export type DriverObservation={scope?:string;account?:string;blocked?:string;turns:ObservedTurn[]};
export type ConversationPromptBudget={limitBytes:number;bytes:(prompt:string)=>number};
export type ConversationDriver={
  attachments?:true|'native';
  queue?:{permissionMode:string;permissionModes?:readonly string[]};
  steer?:true;
  input?:true;
  uniqueNativeHandle?: true;
  recordsAcpReplay?: true;
  cancelWhileDispatching?: true;
  nativeRequestNotifications?:true;
  promptBudget?(binding:ConversationBinding,attachments:readonly AgyAttachment[]):ConversationPromptBudget;
  inspect(input:DriverTarget):Promise<DriverObservation>;
  bindingCurrent?(binding:ConversationBinding):boolean;
  controls?(target:ConversationTarget,binding?:ConversationBinding):Promise<ConversationControlMetadata>;
  capabilities?(target:ConversationTarget,binding?:ConversationBinding):Promise<ConversationCapabilities>;
  liveCapabilities?(target:ConversationTarget,binding?:ConversationBinding):ConversationCapabilities;
  verifyWriteCeiling?(target:ConversationTarget,ceiling:FixedConversationWriteCeiling,binding?:ConversationBinding):Promise<void>;
  validate?(input:TurnSelection,target:ConversationTarget,binding?:ConversationBinding,previous?:TurnSettings,writeCeiling?:FixedConversationWriteCeiling):Promise<TurnSelection|void>;
  open(input:DriverTarget&{onSessionEvent?:(event:import('./agents.ts').EditorSessionEvent)=>void;selection:TurnSelection;writeCeiling?:FixedConversationWriteCeiling;claimNativeHandle?:(sessionId:string,scope:string)=>void}):Promise<Pick<ConversationBinding,'scope'|'account'|'nativeSessionId'>&{replay?:AcpReplayObservation}>;
  release(input:DriverTarget):Promise<boolean>;
  proveRecoveryRelease?(input:DriverTarget):Promise<TurnWriterProof|undefined>;
  run(input:DriverTarget&{selection:TurnSelection;writeCeiling?:FixedConversationWriteCeiling;clientRequestId:string;prompt:string;attachments?:readonly AgyAttachment[];nativeInput?:import('./native-upload.ts').NativeUploadInput[];events:{
    dispatch:(update?:TurnUpdate)=>void;receive:(update?:TurnUpdate)=>void;update:(update:TurnUpdate)=>void;
  }}):Promise<TurnResult>;
  cancel?(input:DriverAction):Promise<NativeActionEvidence|void>;
  answer?(input:DriverAction&{requestId:string;optionId?:string;answer?:unknown}):Promise<NativeActionEvidence|void>;
  close?():Promise<ReadonlySet<string>|void>;
};
export const conversationTurnError=(statusCode:number,code:string,message:string)=>Object.assign(new Error(message),{statusCode,code});

type ConversationControlMetadata=Omit<ConversationCapabilities,'models'|'discovery'>;

export function conversationOperations(driver:ConversationDriver|undefined,agent?:EditorAgent,caps?:ConversationControlMetadata&Partial<Pick<ConversationCapabilities,'models'|'discovery'>>,available=true):AgentOperations{
  const operation=(supported:boolean|undefined,reason?:string):AgentOperation=>!available?{state:'unavailable',reason:'agent-unavailable'}:
    supported===true?{state:'supported'}:supported===false?{state:'unsupported',reason:reason??'not-declared'}:{state:'unknown',reason:reason??'requires-session'};
  const entries=caps?.models;
  const models:AgentOperation=available&&entries&&!entries.length&&caps?.discovery?.failure?
    {state:'unavailable',reason:caps.discovery.failure}:operation(entries?entries.length>0:!!(agent||driver?.capabilities));
  const nativeAccountUsage=agent?.nativeAccountUsage;
  // Distinguish custom Codex registrations from the older undeclared account usage response.
  const usageReason=agent?.id==='codex'&&agent.view==='native'?'native-account-not-managed':undefined;
  return {
    models:{...models,...(agent?.discoverModels&&{discovery:true})},
    efforts:operation(entries?.some(model=>!!model.efforts?.length)),
    attachments:driver?.attachments==='native'?{...operation(true),types:['image','text','file']}:
      driver?.attachments&&caps?.attachmentTypes===undefined?{...operation(undefined),types:['image','text']}:
      driver?.attachments&&caps?.attachmentTypes?.length?{...operation(true),types:caps.attachmentTypes}:operation(false),
    history:operation(!!agent?.history),
    queue:operation(!!driver?.queue),
    steer:operation(!!driver?.steer),
    cancel:operation(!!driver?.cancel),
    approval:operation(!!driver?.answer),
    input:operation(!!driver?.input),
    resume:operation(caps?.sessionCapabilities?.resume??(driver?undefined:false)),
    writeCeiling:operation(driver?.verifyWriteCeiling?(caps?.writeCeilings===undefined?undefined:caps.writeCeilings.length>0):false),
    usage:{...operation(!!(nativeAccountUsage||agent?.usage),usageReason),
      ...(nativeAccountUsage&&{source:'native-account'}),...(agent?.passiveUsage&&{passiveSampling:true})},
    plugins:operation(!!agent?.plugins),
    nativeSettings:operation(!!agent?.nativeSettings),
  };
}
