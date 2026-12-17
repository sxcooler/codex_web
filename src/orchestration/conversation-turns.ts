import {initializeSessionEvents,readSessionEvents,recordSessionEvent} from './editor-session-events.ts';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import type {PrepareAgyAttachments,PreparedAgyAttachments} from '../shared/agy-attachments.ts';
import {conversationRequirementLimit,conversationTopicTitleLimit,type ConversationActionReceipt,type ConversationAgent,type ConversationHandoff,type ConversationTimeline,type ConversationTopic,type ConversationTopicCommand,type ConversationTurn,type HandoffBudgetFailure,type HandoffSelection,type ProjectMemoryDelivery,type TurnAction,type TurnCommand,type TurnInput,type TurnLateEvidence,type TurnRecoveryCommand,type TurnRecoveryKind,type TurnRecoveryReceipt,type TurnRecoveryRelease,type TurnSelection} from '../shared/conversation-turns.ts';
import {conversationOperations,conversationTurnError,type ConversationBinding,type ConversationDriver,type ConversationPromptBudget,type ConversationTarget,type DriverObservation,type TurnUpdate} from '../shared/conversation-turn-driver.ts';
import type {ProjectMemorySnapshot,ProjectMemorySnapshotReader,RecordAgentConversationMemory} from '../shared/project-memory.ts';
import {conversationMemoryProposal,projectMemoryProposalPrompt} from './conversation-memory-proposal.ts';
import {buildConversationHandoff,buildProjectMemoryDelivery,memoryKey,requirementDeliveryKey,validatePromptBudget} from './conversation-handoff.ts';
import {canonicalHandoffSelection,handoffSourceFiles,resolveHandoffDependencies,signHandoffSelection} from './handoff-selection.ts';
import {conversationPageSize,projectConversationRows,readConversationCursor} from './conversation-history.ts';
import {conversationWriteCeilingUnsupported,type ConversationWriteCeilingCommand,type FixedConversationWriteCeiling} from '../shared/conversation-write-ceiling.ts';
import type {ConversationCapabilities,QueueTurnInput,QueuedTurn,RoundNotification} from '../shared/conversation-turns.ts';
import {acpFingerprint,acpReplayEvidenceLimit,mergeAcpReplayGap,observeAcpReplay,reconcileAcpReplayGap,rememberAcpReplay} from './acp-replay.ts';
import {acpReplayBytesLimit} from '../shared/acp-replay.ts';
import {checkedContent,sha256} from '../shared/knowledge.ts';
import type {AgentCatalog,AgentCatalogOptions,EditorAgent} from '../shared/agents.ts';
import {mergeAntigravityCatalog} from '../shared/provider-continuity.ts';
import {measureConversationRead,type ConversationReadTiming} from '../shared/diagnostics.ts';

import type {MaintenanceAdmission as Maintenance,MaintenanceActivity} from '../shared/maintenance.ts';

export type {ConversationAgent,ConversationTurn,TurnInput,TurnCommand,TurnSelection,TurnSettings} from '../shared/conversation-turns.ts';
export {conversationTurnError,type ConversationDriver,type ConversationTarget} from '../shared/conversation-turn-driver.ts';
export type ConversationCapabilityOptions=AgentCatalogOptions|{mode:'controls'};
type WorkspaceMove={cwd:string;projectId:string;submitted?:true};
type State={cwd:string;projectId?:string;nativeProjectId?:string;nativeArchived?:boolean;bindings:ConversationBinding[];writerId?:string;
  writeCeiling?:FixedConversationWriteCeiling;workspaceMove?:WorkspaceMove;workspaceVersion?:number;topic?:ConversationTopic};
type StoredTarget=Pick<State,'cwd'|'projectId'|'nativeProjectId'|'nativeArchived'|'workspaceMove'>&{allowLegacyWorkspaceReconciliation:boolean};
export type ResolvedConversationTarget=ConversationTarget&{nativeAccount?:string;commitWorkspaceReconciliation?:()=>void;restrictedNative?:true};
type MoveOperation={cwd:string;projectId:string;apply:(beforeDispatch:()=>void)=>Promise<unknown>};
type StateRow={data:string;version:number};
type TurnRow={data:string;signature:string|null};
export type ConversationWindow={before?:string;receipt?:string;
  around?:{roundId:string}|{nativeSessionId:string;nativeTurnId:string}};
type ActivityEvidence='dispatch-receipt'|'native-reconciliation';
type ActionRow={clientKey:string;signature:string;receipt:string|null;bindingProof:string|null;subject:string|null};
type QueuedTurnRow={clientKey:string;signature:string;bindingProof:string;data:string;status:'queued'|'held'|'sent'|'withdrawn'};
type PreparedConversationPrompt={prompt:string;handoff:ReturnType<typeof buildConversationHandoff>|null;projectMemory?:ProjectMemoryDelivery};
const conflict=(code:string,message:string)=>conversationTurnError(409,code,message);
const blocked=(message:string)=>conflict('CONVERSATION_TURN_BLOCKED',message);
export const unconfirmedWorkspaceMove=()=>conflict('CONVERSATION_WORKSPACE_MOVE_UNCONFIRMED','The native working directory change is unconfirmed. Refresh the conversation before continuing.');
const ownershipConflict='The native ACP session belongs to another conversation or its owner cannot be verified.';
const topicClosed='Start a new topic before sending another message.';
const active=(turn?:ConversationTurn)=>turn&&turn.recovery?.release?.status!=='verified'&&['preparing','dispatching','running','unknown'].includes(turn.status);
const digest=(input:unknown)=>createHash('sha256').update(JSON.stringify(input)).digest('hex');
const bindingProof=(binding:ConversationBinding)=>digest([binding.id,binding.scope,binding.account,binding.nativeSessionId]);
const confirmedModel="json_extract(data,'$.deliveryState')='received' AND coalesce(json_extract(data,'$.configured.model'),json_extract(data,'$.actual.model')) IS NOT NULL";
const receiptOf=(row:ActionRow):ConversationActionReceipt=>row.receipt?JSON.parse(row.receipt):
  {clientRequestId:row.clientKey,status:'unknown',legacy:true};
const publicHandoff=({prompt,projectMemory,...record}:ReturnType<typeof buildConversationHandoff>)=>
  projectMemory?{...record,projectMemory}:record;
const unprocessedMemoryProposal="json_extract(data,'$.memoryProposal.projectId') IS NOT NULL AND json_extract(data,'$.memoryProposal.processed') IS NULL AND json_extract(data,'$.status')='completed'";
const replayCoverage=(state:State,receiverId?:string)=>state.topic?.closed?[]:state.bindings.flatMap(binding=>
  binding.topicId===state.topic?.id&&binding.id!==receiverId&&binding.acpReplayGap
    ?[{bindingId:binding.id,agentId:binding.agentId,...binding.acpReplayGap}]:[]);

function recordHandoffDelivery(binding:ConversationBinding,handoff?:ConversationTurn['handoff']|null){
  if(!handoff?.included.length)return;
  const delivered=new Set(binding.delivered);
  for(const entry of handoff.included){
    delivered.add(entry.digest);
    if(entry.role==='requirement'&&entry.changeId)delivered.add(requirementDeliveryKey(entry.changeId));
  }
  binding.delivered=[...delivered];
}

function recordProjectMemory(binding:ConversationBinding,delivery?:ProjectMemoryDelivery){
  if(!delivery||!delivery.replacesPrevious&&!delivery.included.length)return;
  const earlier=binding.projectMemory?.entries??[];
  const withdrawn=new Set(delivery.withdrawn?.map(memoryKey));
  const retained=delivery.replacesPrevious&&!delivery.withdrawn?[]:earlier.filter(ref=>!withdrawn.has(memoryKey(ref)));
  binding.projectMemory={revision:delivery.revision,entries:[...retained,...delivery.included]};
}

export class ConversationTurns {
  private readonly db:DatabaseSync;
  private readonly target:(id:string,stored?:StoredTarget,partialRead?:true)=>Promise<ResolvedConversationTarget>;
  private readonly drivers:Map<ConversationAgent,ConversationDriver>;
  private readonly queues=new Map<string,Promise<unknown>>();
  private readonly jobs=new Map<string,Promise<void>>();
  private readonly queuedTimers=new Map<string,ReturnType<typeof setTimeout>>();
  private readonly handoffKey=randomBytes(32);
  private readonly timelineEpoch=randomUUID();
  private readonly submittedAction:ReturnType<DatabaseSync['prepare']>;
  private closing=false;
  private readonly unregisterMaintenance?:()=>void;
  private readonly maintenance?:Maintenance;

  private readonly changed:()=>void;
  private readonly notify:(conversationId:string,notice:RoundNotification)=>void;
  private readonly projectMemorySnapshot?:ProjectMemorySnapshotReader;
  private readonly recordAgentConversationMemory?:RecordAgentConversationMemory;
  private readonly catalogSource?:{get:(agentId:string)=>EditorAgent|undefined;read:(agentId:string,cwd:string,opts:AgentCatalogOptions,owner?:string)=>Promise<AgentCatalog>};
  private acpModelProbe?:string;

  constructor(db:DatabaseSync,target:ConversationTurns['target'],drivers:Readonly<Partial<Record<ConversationAgent,ConversationDriver>>>,changed=()=>{},
    projectMemorySnapshot?:ConversationTurns['projectMemorySnapshot'],notify:ConversationTurns['notify']=()=>{},
    recordAgentConversationMemory?:RecordAgentConversationMemory,catalogSource?:ConversationTurns['catalogSource'],
    maintenance?:Maintenance){
    this.db=db;initializeSessionEvents(db);
    this.maintenance=maintenance;
    this.target=target;
    this.drivers=new Map();
    for(const [agentId,driver] of Object.entries(drivers)){
      if(driver)this.drivers.set(agentId,driver);
    }
    this.changed=changed;
    this.projectMemorySnapshot=projectMemorySnapshot;
    this.catalogSource=catalogSource;
    this.recordAgentConversationMemory=recordAgentConversationMemory;
    this.notify=notify;
    db.exec(`CREATE TABLE IF NOT EXISTS conversation_queued_turns (
      conversationId TEXT NOT NULL,clientKey TEXT NOT NULL,signature TEXT NOT NULL,bindingProof TEXT NOT NULL,
      data TEXT NOT NULL,status TEXT NOT NULL,PRIMARY KEY(conversationId,clientKey)
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS conversation_one_queued_turn ON conversation_queued_turns(conversationId) WHERE status IN ('queued','held');`);
    db.exec(`CREATE TABLE IF NOT EXISTS conversation_turn_state (
      id TEXT PRIMARY KEY, version INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS conversation_turn_records (
      conversationId TEXT NOT NULL, id TEXT NOT NULL, clientKey TEXT, signature TEXT, data TEXT NOT NULL,
      PRIMARY KEY(conversationId,id), UNIQUE(conversationId,clientKey)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS conversation_turn_actions (
      conversationId TEXT NOT NULL, clientKey TEXT NOT NULL, signature TEXT NOT NULL,
      PRIMARY KEY(conversationId,clientKey)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS conversation_turn_native_owners (
      scope TEXT NOT NULL, sessionId TEXT NOT NULL, conversationId TEXT NOT NULL,
      PRIMARY KEY(scope,sessionId)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS conversation_activity (
      conversationId TEXT PRIMARY KEY, turnId TEXT NOT NULL, agentId TEXT NOT NULL,
      observedAt INTEGER NOT NULL, evidence TEXT NOT NULL CHECK(evidence IN ('dispatch-receipt','native-reconciliation'))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS conversation_turn_native_session ON conversation_turn_native_owners(sessionId);
    CREATE TABLE IF NOT EXISTS conversation_turn_foreground_owners (
      agentId TEXT NOT NULL, scope TEXT NOT NULL, sessionId TEXT NOT NULL, conversationId TEXT NOT NULL, contested INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(agentId,scope,sessionId)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS conversation_turn_latest_web ON conversation_turn_records(conversationId) WHERE clientKey IS NOT NULL;
    CREATE INDEX IF NOT EXISTS conversation_turn_history ON conversation_turn_records(conversationId);
    CREATE INDEX IF NOT EXISTS conversation_turn_native_position ON conversation_turn_records(
      conversationId,json_extract(data,'$.nativeSessionId'),json_extract(data,'$.nativeTurnId'))
      WHERE json_extract(data,'$.nativeTurnId') IS NOT NULL;
    CREATE INDEX IF NOT EXISTS conversation_turn_latest_received ON conversation_turn_records(conversationId)
      WHERE json_extract(data,'$.deliveryState')='received';
    CREATE INDEX IF NOT EXISTS conversation_turn_binding_model ON conversation_turn_records(conversationId,json_extract(data,'$.bindingId'))
      WHERE ${confirmedModel};
    CREATE INDEX IF NOT EXISTS conversation_turn_delivered_memory ON conversation_turn_records(conversationId)
      WHERE json_extract(data,'$.deliveryState')='received' AND json_array_length(data,'$.projectMemory.included')>0;
    CREATE INDEX IF NOT EXISTS conversation_turn_memory_proposals ON conversation_turn_records(conversationId)
      WHERE ${unprocessedMemoryProposal};
    CREATE TABLE IF NOT EXISTS conversation_turn_recovery_actions(
      conversationId TEXT NOT NULL, clientKey TEXT NOT NULL, signature TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY(conversationId,clientKey)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS conversation_turn_late_evidence ON conversation_turn_records(json_extract(data,'$.nativeSessionId'))
      WHERE json_extract(data,'$.recovery.tracking')='stopped' AND json_extract(data,'$.recovery.lateEvidence') IS NULL;`);
    if(!db.prepare("SELECT 1 FROM pragma_table_info('conversation_turn_foreground_owners') WHERE name='contested'").get())
      db.exec('ALTER TABLE conversation_turn_foreground_owners ADD COLUMN contested INTEGER NOT NULL DEFAULT 0');
    const columns=new Set(db.prepare("PRAGMA table_info('conversation_turn_actions')").all().map(row=>row.name));
    for(const name of ['receipt','bindingProof','subject'])if(!columns.has(name))db.exec(`ALTER TABLE conversation_turn_actions ADD COLUMN ${name} TEXT`);
    db.exec('CREATE INDEX IF NOT EXISTS conversation_action_subject ON conversation_turn_actions(conversationId,subject)');
    this.submittedAction=db.prepare(`SELECT 1 FROM conversation_turn_actions WHERE conversationId=? AND subject IN (?,?)
      AND json_extract(receipt,'$.status') NOT IN ('not-sent','rejected') LIMIT 1`);
    this.transaction(()=>{
      db.exec(`UPDATE conversation_queued_turns AS queue SET status='sent',data='{}' WHERE status='queued' AND EXISTS (
        SELECT 1 FROM conversation_turn_records WHERE conversationId=queue.conversationId AND clientKey=queue.clientKey
      );
      UPDATE conversation_queued_turns SET status='held' WHERE status='queued';
      UPDATE conversation_turn_actions SET receipt=json_set(receipt,'$.status',
        CASE json_extract(receipt,'$.status') WHEN 'reserved' THEN 'not-sent' ELSE 'unknown' END)
        WHERE json_extract(receipt,'$.status') IN ('reserved','dispatching');`);
      for(const row of db.prepare(`SELECT id,data,EXISTS(
        SELECT 1 FROM conversation_turn_records turn WHERE turn.conversationId=state.id AND turn.clientKey IS NOT NULL
        ) AS managed FROM conversation_turn_state state`).all()){
        const state=JSON.parse(String(row.data)) as State;
        for(const binding of state.bindings){
          if(binding.agentId==='codex'&&row.managed)this.claimNative(String(row.id),binding);
          else if(binding.scope&&binding.nativeSessionId)this.restoreAcpOwner(String(row.id),binding.agentId,binding.scope,binding.nativeSessionId);
        }
      }
      const interrupted=db.prepare("SELECT conversationId,data FROM conversation_turn_records WHERE json_extract(data,'$.status') IN ('preparing','dispatching','running')").all();
      for(const row of interrupted){
        const turn=JSON.parse(String(row.data)) as ConversationTurn;
        const unsent=turn.deliveryState==='reserved';
        turn.status=unsent?'failed':'unknown';
        if(unsent)turn.deliveryState='not-sent';
        turn.error=unsent?'Web restarted before sending this turn.':'Web restarted before the agent confirmed this turn.';
        delete turn.pending;delete turn.permission;
        this.saveTurn(String(row.conversationId),turn);
      }
    });
    this.unregisterMaintenance=maintenance?.register(()=>this.maintenanceActivity());
  }

  maintenanceActivity():MaintenanceActivity[]{
    const values:MaintenanceActivity[]=[];
    const turns=this.db.prepare(`SELECT conversationId,data FROM conversation_turn_records WHERE clientKey IS NOT NULL
      AND json_extract(data,'$.status') IN ('preparing','dispatching','running','unknown')
      AND json_extract(data,'$.recovery.release.status') IS NOT 'verified'`).iterate();
    for(const row of turns){
      const turn=JSON.parse(String(row.data)) as ConversationTurn;
      const kind=turn.status==='running'
        ? turn.pending?.some(request=>request.kind==='input')?'input':turn.permission||turn.pending?.length?'approval':'running'
        : turn.status==='unknown'?'unknown':'writing';
      values.push({source:turn.agentId,operationId:String(row.conversationId),turnId:turn.id,nativeSessionId:turn.nativeSessionId,nativeTurnId:turn.nativeTurnId,kind});
    }
    for(const row of this.db.prepare("SELECT conversationId,clientKey FROM conversation_queued_turns WHERE status='queued'").iterate()){
      const id=String(row.conversationId),state=this.state(id);
      const source=this.lastCommand(id)?.agentId??state?.bindings.find(binding=>binding.id===state.writerId)?.agentId??'unknown';
      values.push({source,operationId:id,turnId:String(row.clientKey),kind:'queued'});
    }
    return values;
  }

  busy(){return this.jobs.size>0;}
  // A write can be inside a transaction. Readers are notified after the commit and never
  // need to construct a conversation timeline (which also reconciles remote history).
  onActivity?: (id:string,turn?:ConversationTurn)=>void;
  activityDetails(id:string){
    const state=this.state(id);
    if(!state)return;
    const queue=this.db.prepare("SELECT status FROM conversation_queued_turns WHERE conversationId=? AND status IN ('queued','held')").get(id);
    return {title:state.topic?.title,projectId:state.projectId,cwd:state.cwd,bindings:state.bindings,queue:queue?.status,archived:state.nativeArchived};
  }
  activityTurn(id:string){return this.lastCommand(id);}
  activityHistory(before:number,limit:number){
    return this.db.prepare(`SELECT activity.conversationId, activity.observedAt, record.data FROM conversation_activity activity
      JOIN conversation_turn_records record ON record.id=activity.turnId AND record.conversationId=activity.conversationId
      WHERE activity.observedAt>=? AND record.clientKey IS NOT NULL ORDER BY activity.observedAt DESC LIMIT ?`).all(before,limit)
      .map(row=>({id:String(row.conversationId),at:Number(row.observedAt),turn:JSON.parse(String(row.data)) as ConversationTurn}));
  }
  uncertainActivities(){
    return this.db.prepare(`SELECT id FROM conversation_turn_state s WHERE EXISTS (
      SELECT 1 FROM conversation_turn_records t WHERE t.rowid=(SELECT max(rowid) FROM conversation_turn_records
        WHERE conversationId=s.id AND clientKey IS NOT NULL) AND json_extract(t.data,'$.status')='unknown'
        AND json_extract(t.data,'$.recovery.release.status') IS NOT 'verified')
      UNION SELECT conversationId FROM conversation_queued_turns WHERE status IN ('held','queued')`).all().map(row=>String(row.id));
  }
  attentionRequests(){
    return [...this.jobs.keys()].flatMap(conversationId=>{
      const turn=this.lastCommand(conversationId);
      if(turn?.status!=='running')return [];
      const state=this.state(conversationId);
      if(!state)return [];
      const requests=[
        ...(turn.permission?[{id:turn.permission.id,kind:'approval' as const}]:[]),
        ...turn.pending??[],
      ];
      const bindingScope=state.bindings.find(binding=>binding.id===turn.bindingId)?.scope;
      return requests.filter(request=>!this.submittedAction.get(conversationId,digest([turn.id,'permissions',request.id]),digest([turn.id,'cancel',undefined])))
        .map(request=>({conversationId,cwd:state.cwd,projectId:state.projectId,agentId:turn.agentId,bindingScope,
          roundId:turn.id,nativeSessionId:turn.nativeSessionId,requestId:request.id,kind:request.kind}));
    });
  }
  busyConversation(id:string){return this.jobs.has(id)||active(this.lastCommand(id))===true;}
  managed(id:string){
    return !!this.db.prepare(`SELECT 1 FROM conversation_turn_records WHERE conversationId=? AND clientKey IS NOT NULL
      UNION ALL SELECT 1 FROM conversation_turn_state WHERE id=? AND (json_extract(data,'$.writeCeiling') IS NOT NULL OR json_extract(data,'$.topic') IS NOT NULL)
      UNION ALL SELECT 1 FROM conversation_turn_records WHERE conversationId=? AND
      json_extract(data,'$.deliveryState')='received' AND json_array_length(data,'$.projectMemory.included')>0 LIMIT 1`).get(id,id,id);
  }
  nativeOwner(scope:string,nativeSessionId:string){
    const row=this.db.prepare('SELECT conversationId FROM conversation_turn_native_owners WHERE scope=? AND sessionId=?').get(scope,nativeSessionId);
    return row?String(row.conversationId):undefined;
  }
  mayOwnNative(nativeSessionId:string){
    return !!this.db.prepare('SELECT 1 FROM conversation_turn_native_owners WHERE sessionId=? LIMIT 1').get(nativeSessionId);
  }
  bindingCount(id:string){
    return this.state(id)?.bindings.filter(binding=>binding.nativeSessionId).length??0;
  }
  nativeBinding(id:string){
    const binding=this.state(id)?.bindings.find(binding=>binding.agentId==='codex'&&binding.nativeSessionId);
    if(binding?.scope)return {scope:binding.scope,account:binding.account};
  }
  hasVerifiedForegroundBinding(id:string){
    return !!this.state(id)?.bindings.some(binding=>{
      if(!binding.nativeSessionId||!binding.scope||!this.drivers.get(binding.agentId)?.uniqueNativeHandle||!this.verifyForegroundScope(binding))return false;
      const owner=this.acpOwner(binding.agentId,binding.scope,binding.nativeSessionId);
      return owner?.conversationId===id&&!owner.contested;
    });
  }
  latestAgent(id:string){
    const row=this.db.prepare(`SELECT json_extract(data,'$.agentId') AS agent FROM conversation_turn_records
      WHERE conversationId=? AND clientKey IS NOT NULL AND json_extract(data,'$.deliveryState')='received' ORDER BY rowid DESC LIMIT 1`).get(id);
    return typeof row?.agent==='string'?row.agent:undefined;
  }
  assertLegacyWritable(id:string){
    this.assertAcpBindings(id);
    if(this.managed(id))throw conflict('CONVERSATION_USE_CANONICAL_WRITER','Send from the unified conversation to continue this thread.');
  }
  assertWorkspaceWriter(id:string){this.assertAcpBindings(id);}
  workspaceActivity(){return this.maintenanceActivity().map(activity=>this.state(activity.operationId)?.cwd);}
  workspaceAuthority(id:string){
    const version=this.state(id)?.workspaceVersion;
    return ()=>{
      const state=this.state(id);
      if(state?.workspaceMove||state?.workspaceVersion!==version)
        throw conflict('CONVERSATION_WORKSPACE_CHANGED','The working directory changed. Refresh before continuing.');
    };
  }
  legacyWrite<T>(id:string,operation:()=>Promise<T>,native?:{scope:string;nativeSessionId:string;message?:true},checkProjectMemory=false,isMessage=false):Promise<T>{
    return this.workspaceOperation(id,async()=>{
      if(checkProjectMemory&&!this.managed(id)){
        const target=await this.ensure(id);
        if(!target.archived)await this.refreshWriter(id,this.state(id)!,target);
      }
      this.assertLegacyWritable(id);
      if(isMessage)this.assertNoQueuedTurn(id);
      if(native?.message){
        const state=this.state(id);
        const memory=state?.workspaceVersion!==undefined&&state.projectId?this.projectMemorySnapshot?.(state.projectId):undefined;
        if(memory?.outsideCandidateCount||memory?.entries.some(entry=>entry.status==='active')){
          throw conflict('CONVERSATION_USE_CANONICAL_WRITER','Send from the unified conversation to apply the new project memory.');
        }
      }
      this.maintenance?.assertAdmission();
      if(native)this.transaction(()=>this.claimNative(id,{id,agentId:'codex',delivered:[],scope:native.scope,nativeSessionId:native.nativeSessionId}));
      return operation();
    });
  }
  hasWorkspaceChange(id:string){
    const state=this.state(id);
    return state?.workspaceMove!==undefined||state?.workspaceVersion!==undefined;
  }
  workspaceOperation<T>(id:string,operation:()=>Promise<T>):Promise<T>{
    const workspaceVersion=this.state(id)?.workspaceVersion;
    return this.lock(id,async()=>{
      if(this.state(id)?.workspaceMove)await this.ensure(id);
      if(this.state(id)?.workspaceVersion!==workspaceVersion){
        throw conflict('CONVERSATION_WORKSPACE_CHANGED','The working directory changed. Refresh before continuing.');
      }
      return operation();
    });
  }
  archiveWrite<T>(id:string,operation:()=>Promise<T>):Promise<T>{
    return this.workspaceOperation(id,async()=>{
      if(this.busyConversation(id))throw blocked('A round still has active or unresolved work.');
      return operation();
    });
  }

  moveWorkspace(id:string,prepare:(target:ResolvedConversationTarget)=>Promise<MoveOperation>){
    return this.lock(id,async()=>{
      this.assertLegacyWritable(id);
      const target=await this.ensure(id),state=this.state(id)!;
      if(target.archived)throw conflict('CONVERSATION_ARCHIVED','Restore this conversation before moving its working directory.');
      const [binding]=state.bindings;
      if(state.bindings.length!==1||!target.nativeSessionId||target.nativeSessionId!==binding.nativeSessionId){
        throw conflict('CONVERSATION_WORKSPACE_CHANGED','This native conversation cannot change its working directory.');
      }
      const move=await prepare(target);
      if(state.cwd===move.cwd&&state.projectId===move.projectId)return target;
      binding.account??=target.nativeAccount;
      const intent:WorkspaceMove={cwd:move.cwd,projectId:move.projectId};
      state.workspaceMove=intent;
      this.transaction(()=>{this.claimNative(id,binding);this.saveState(id,state);});
      try{
        await move.apply(()=>{
          intent.submitted=true;
          this.saveState(id,state);
        });
      }catch(error){
        if(!intent.submitted||(error as {code?:string})?.code==='RUNTIME_CWD_REJECTED'){
          delete state.workspaceMove;
          this.saveState(id,state);
        }
        throw error;
      }
      return this.ensure(id);
    });
  }

  projectMemorySourceAllowed(id:string,turn:ConversationTurn){
    return this.state(id)?.workspaceVersion===undefined||turn.source==='web';
  }

  read(id:string){
    return this.readVersioned(id,()=>false).then(result=>result.timeline!);
  }

  readVersioned(id:string,matches:(etag:string)=>boolean,window?:ConversationWindow,timing?:ConversationReadTiming):Promise<{timeline?:ConversationTimeline;etag?:string}>{
    return this.lock(id,async()=>{
      const target=await measureConversationRead(timing,'target',()=>this.ensure(id,true));
      let restricted=this.restrictedBindings(id,target);
      const ownershipBlocked=this.hasUnverifiedAcpBinding(id);
      if(!ownershipBlocked&&!restricted.size&&!this.jobs.has(id)){
        await measureConversationRead(timing,'reconcile',()=>this.reconcile(id,target));
        if(this.recordAgentConversationMemory&&target.projectId){
          const proposals=this.db.prepare(`SELECT data FROM conversation_turn_records WHERE conversationId=? AND ${unprocessedMemoryProposal}`).all(id);
          for(const {data} of proposals)this.recordMemoryProposal(id,target,JSON.parse(String(data)));
        }
      }
      let warning:string|undefined;
      const managed=this.managed(id);
      if(!managed&&!target.archived&&!restricted.size){
        try{await measureConversationRead(timing,'writer',()=>this.refreshWriter(id,this.state(id)!,target));}
        catch(error){warning=error instanceof Error?error.message:'The native conversation could not be verified.';}
      }
      if(target.current&&!target.current())throw conflict('CONVERSATION_SCOPE_CHANGED','The verified conversation scope changed.');
      restricted=this.restrictedBindings(id,target);
      // Record changes update the write version. Bindings and target metadata can change independently of it.
      const {before,etag,unchanged}=measureConversationRead(timing,'etag',()=>{
        const {turns,loadTurns,current,...metadata}=target;
        const before=window?.before?readConversationCursor(this.timelineEpoch,this.cursorScope(id,target,restricted),window.before):
          window?.around?this.notificationBoundary(id,window.around,restricted):undefined;
        const etag=managed&&!target.unverifiedNativeAccount&&!restricted.size
          ?`W/"timeline-${digest([this.timelineEpoch,id,this.row(id),metadata,ownershipBlocked,window?before??'latest':'full',window?.receipt,window?.around])}"`
          :undefined;
        return {before,etag,unchanged:etag&&matches(etag)};
      });
      if(unchanged)return {etag};
      return {etag,timeline:measureConversationRead(timing,'projection',()=>this.snapshot(id,target,warning,window?before??true:undefined,window?.receipt,restricted))};
    },timing);
  }

  capabilities(id:string,agentId:ConversationAgent,opts:ConversationCapabilityOptions={},owner?:string,timing?:ConversationReadTiming){
    const agent=this.catalogSource?.get(agentId);
    if(opts.mode!=='controls'&&agent&&(opts.model!==undefined&&agent.openOwned||opts.mode==='discovery'&&agent.discoverModels)){
      timing?.branch('catalog');
      return this.catalogCapabilities(id,agent,opts,owner,timing);
    }
    timing?.branch(opts.mode==='controls'?'controls':'driver');
    return this.lock(id,async()=>{
      const {target,driver,binding}=await measureConversationRead(timing,'target',async()=>{
        const target=await this.ensure(id);
        this.assertAcpBindings(id);
        return {target,driver:this.driver(agentId),binding:this.receivingBinding(id,this.state(id)!,agentId)};
      });
      if(opts.mode==='controls'){
        const metadata:Partial<ConversationCapabilities>|undefined=await measureConversationRead(timing,'driver-read',()=>
          driver.controls?driver.controls(target,binding):driver.liveCapabilities?.(target,binding));
        this.requirePermission(()=>true,target);
        this.assertAcpBindings(id);
        const {models:_models,discovery:_discovery,...controls}={...metadata,permissions:metadata?.permissions??[]};
        return {...controls,models:[],operations:conversationOperations(driver,agent,controls)};
      }
      if(!driver.capabilities)throw conversationTurnError(503,'CONVERSATION_AGENT_UNAVAILABLE','Agent capabilities are unavailable.');
      const caps=await measureConversationRead(timing,'driver-read',()=>driver.capabilities!(target,binding));
      this.requirePermission(()=>true,target);
      this.assertAcpBindings(id);
      const operations=conversationOperations(driver,agent,caps);
      if(opts.model===undefined)return {...caps,operations};
      const model=caps.models.find(model=>model.id===opts.model);
      if(!model)throw conflict('CONVERSATION_CAPABILITY_UNAVAILABLE','The selected model is unavailable.');
      return {...caps,operations,models:[model],defaultModel:caps.defaultModel===model.id?model.id:undefined,
        defaultEffort:caps.defaultModel===model.id?caps.defaultEffort:undefined};
    },timing);
  }
  private async catalogCapabilities(id:string,agent:EditorAgent,opts:AgentCatalogOptions,owner?:string,timing?:ConversationReadTiming){
    const agentId=agent.id;
    const {target,binding}=await this.lock(id,()=>measureConversationRead(timing,'target',async()=>{
      const target=await this.ensure(id);
      this.assertAcpBindings(id);
      this.driver(agentId);
      return {target,binding:this.receivingBinding(id,this.state(id)!,agentId)};
    }),timing);
    if(target.current?.()===false)throw conflict('CONVERSATION_BINDING_CHANGED','The conversation binding changed.');
    const result=await measureConversationRead(timing,'catalog-read',()=>this.catalogSource!.read(agentId,target.cwd,opts,owner));
    return this.lock(id,()=>measureConversationRead(timing,'recheck-target',async()=>{
      if(this.closing)throw conflict('CONVERSATION_CAPABILITY_UNAVAILABLE','The Web server stopped during model discovery.');
      const current=await this.ensure(id);
      this.assertAcpBindings(id);
      if(target.current?.()===false||current.current?.()===false||current.cwd!==target.cwd||current.scope!==target.scope)
        throw conflict('CONVERSATION_BINDING_CHANGED','The conversation binding changed.');
      const currentBinding=this.receivingBinding(id,this.state(id)!,agentId);
      if(currentBinding?.id!==binding?.id||currentBinding?.nativeSessionId!==binding?.nativeSessionId||currentBinding?.scope!==binding?.scope)
        throw conflict('CONVERSATION_BINDING_CHANGED','The conversation binding changed.');
      const driver=this.driver(agentId),live=driver.liveCapabilities?.(current,currentBinding);
      const caps={...live,...(opts.mode==='discovery'?mergeAntigravityCatalog(result,live):result),permissions:live?.permissions??[]};
      return {...caps,operations:conversationOperations(driver,agent,caps)};
    }),timing,'recheck-lock');
  }

  setWriteCeiling(id:string,input:ConversationWriteCeilingCommand,authenticated:()=>boolean,window?:true){
    return this.lock(id,async()=>{
      const authorize=()=>{
        if(!authenticated())throw conversationTurnError(401,'AUTH_REQUIRED','Authentication required');
      };
      authorize();
      const target=await this.ensure(id);
      authorize();
      const signature=digest(['write-ceiling',input.mode,input.expectedVersion]);
      const prior=this.db.prepare('SELECT signature FROM conversation_turn_actions WHERE conversationId=? AND clientKey=?')
        .get(id,input.clientRequestId);
      if(prior){
        if(prior.signature!==signature)throw conflict('CONVERSATION_REQUEST_CONFLICT','Request ID was reused with different inputs.');
        return this.snapshot(id,target,undefined,window);
      }
      this.assertReady(id,target,input.expectedVersion);
      const state=this.state(id)!;
      await this.refreshWriter(id,state,target);
      authorize();
      this.assertReady(id,target,input.expectedVersion);
      const ceiling=input.mode==='inherit'?undefined:input.mode;
      this.transaction(()=>{
        this.db.prepare("INSERT INTO conversation_turn_actions(conversationId,clientKey,signature,subject) VALUES(?,?,?,'write-ceiling')").run(id,input.clientRequestId,signature);
        if(state.writeCeiling!==ceiling){
          state.writeCeiling=ceiling;
          this.saveState(id,state);
          this.touch(id);
        }
      });
      return this.snapshot(id,target,undefined,window);
    });
  }

  changeTopic(id:string,input:ConversationTopicCommand,authenticated:()=>boolean,window?:true){
    return this.lock(id,async()=>{
      this.requirePermission(authenticated);
      const target=await this.ensure(id);
      this.requirePermission(authenticated,target);
      const {clientRequestId,expectedVersion,kind}=input;
      const snapshot=(source?:ConversationTurn)=>{
        const next=this.snapshot(id,target,undefined,window);
        if(source&&next.window&&!next.turns.some(turn=>turn.id===source.id))next.window.requirementSource=source;
        return next;
      };
      const signature=digest(['conversation-topic',kind,expectedVersion,'title' in input?input.title:undefined,
        'turnId' in input?input.turnId:undefined,'text' in input?input.text:undefined]);
      const prior=this.actionRow(id,clientRequestId);
      if(prior){
        if(prior.signature!==signature)throw conflict('CONVERSATION_REQUEST_CONFLICT','Request ID was reused with different inputs.');
        return snapshot('turnId' in input?this.turn(id,input.turnId):undefined);
      }
      const state=this.state(id)!;
      this.assertReady(id,target,expectedVersion);
      await this.refreshWriter(id,state,target);
      this.requirePermission(authenticated,target);
      this.assertReady(id,target,expectedVersion);
      const previousTopic=state.topic;
      const recordedAt=new Date().toISOString();
      let source:ConversationTurn|undefined;
      if(kind==='start'){
        if(input.title.length>conversationTopicTitleLimit)
          throw conversationTurnError(400,'CONVERSATION_TOPIC_TEXT_INVALID','Enter a short topic name suitable for sharing with its agents.');
        try{checkedContent(input.title,conversationTopicTitleLimit*4);}
        catch{throw conversationTurnError(400,'CONVERSATION_TOPIC_TEXT_INVALID','Enter a short topic name suitable for sharing with its agents.');}
        state.topic={id:randomUUID(),title:input.title};
      }else{
        if(state.topic?.closed)throw conflict('CONVERSATION_TOPIC_CLOSED',topicClosed);
        if(kind==='end')state.topic={...state.topic,closed:true};
        else{
          state.topic??={};
          source=this.turn(id,input.turnId);
          if(!source||source.topicId!==state.topic?.id||source.deliveryState!=='received'||source.recovery||!source.text.trim())
            throw conflict('CONVERSATION_REQUIREMENT_SOURCE_INVALID','Choose a received user message from the current topic.');
          if(kind==='replace'){
            try{checkedContent(input.text,conversationRequirementLimit);}
            catch{throw conversationTurnError(400,'CONVERSATION_REQUIREMENT_TEXT_INVALID','Enter a replacement that fits the budget and is suitable for sharing with the agents.');}
          }
          const changes=source.requirementChanges??[];
          source.requirementChanges=[...changes,{id:randomUUID(),kind,sourceDigest:sha256(source.text),recordedAt,
            replaces:changes.at(-1)?.id,...(kind==='replace'&&{text:input.text})}];
        }
      }
      this.transaction(()=>{
        const receipt=source?null:JSON.stringify({kind,recordedAt,previousTopic,topic:state.topic});
        this.db.prepare("INSERT INTO conversation_turn_actions(conversationId,clientKey,signature,receipt,subject) VALUES(?,?,?,?,'conversation-topic')")
          .run(id,clientRequestId,signature,receipt);
        this.saveState(id,state);
        if(source)this.saveTurn(id,source);
        else this.touch(id);
      });
      this.changed();
      return snapshot(source);
    });
  }

  preview(id:string,input:TurnInput,authenticated=()=>true){
    return this.lock(id,async()=>{
      this.requirePermission(authenticated);
      const selection=canonicalHandoffSelection(input.handoffSelection);
      const target=await this.ensure(id);
      this.requirePermission(authenticated,target);
      this.assertReady(id,target,input.expectedVersion);
      if(target.unverifiedNativeAccount&&input.agentId!==target.agentId)throw conflict('CONVERSATION_BINDING_CHANGED','Verify the original account before transferring its history.');
      const state=this.state(id)!;
      if(state.topic?.closed)throw conflict('CONVERSATION_TOPIC_CLOSED',topicClosed);
      const binding=this.receivingBinding(id,state,input.agentId);
      this.assertHistoryAccess(id,state,target,binding);
      const driver=this.driver(input.agentId);
      await this.verifyWriteCeiling(driver,target,binding,state.writeCeiling);
      await this.refreshHistory(id,state,target,binding);
      this.assertVersion(id,input.expectedVersion);
      const providerSelection=await this.validate(id,driver,input,target,binding,state.writeCeiling);
      this.requirePermission(authenticated,target);
      const memory=target.projectId?this.projectMemorySnapshot?.(target.projectId,binding?.projectMemory?.entries):undefined;
      const draft=this.handoff(id,{...input,...providerSelection},target,binding,memory,selection,undefined,undefined,true);
      if(input.proposeProjectMemory===true)
        buildProjectMemoryDelivery(this.prepareMemoryProposal(input.text,target,binding,draft),memory,{previous:binding?.projectMemory});
      return draft?publicHandoff(draft):null;
    });
  }

  send(id:string,input:TurnCommand,window?:true,authenticated=()=>true,prepareAttachments?:PrepareAgyAttachments){
    return this.lock(id,()=>this.sendLocked(id,input,window,authenticated,prepareAttachments));
  }

  private async sendLocked(id:string,input:TurnCommand,window?:true,authenticated=()=>true,prepareAttachments?:PrepareAgyAttachments,authorizeQueuedWrite?:()=>boolean){
      this.requirePermission(authenticated);
      const target=await this.ensure(id);
      this.requirePermission(authenticated,target);
      const {agentId,text,model,effort,permissionMode,clientRequestId,handoffDigest}=input;
      const selection=canonicalHandoffSelection(input.handoffSelection);
      const ids=input.attachmentIds??[];
      if(!text.trim()&&!ids.length)throw conversationTurnError(400,'CONVERSATION_TURN_INVALID','Enter a message.');
      const signature=digest([agentId,text,model,effort,permissionMode,
        ...(selection||handoffDigest!==undefined?[selection?.requiredTurnIds,handoffDigest,input.expectedVersion]:[]),
        ...(selection?.acknowledgeAcpReplay?[true]:[]),...(selection?.selectedOnly?['selected-only']:[]),
        ...(input.proposeProjectMemory===true?['propose-project-memory']:[]),...(ids.length?[ids]:[])]);
      const existing=this.db.prepare('SELECT data,signature FROM conversation_turn_records WHERE conversationId=? AND clientKey=?')
        .get(id,clientRequestId) as TurnRow|undefined;
      if(existing){
        if(existing.signature!==signature)throw conflict('CONVERSATION_REQUEST_CONFLICT','Request ID was reused with different inputs.');
        this.assertAcpBindings(id);
        return this.snapshot(id,target,undefined,window,clientRequestId);
      }
      if(!authorizeQueuedWrite)this.assertNoQueuedTurn(id);
      this.assertReady(id,target,input.expectedVersion);
      if(target.unverifiedNativeAccount&&agentId!==target.agentId)throw conflict('CONVERSATION_BINDING_CHANGED','Verify the original account before transferring its history.');
      const state=this.state(id)!;
      if(state.topic?.closed)throw conflict('CONVERSATION_TOPIC_CLOSED',topicClosed);
      const driver=this.driver(agentId);
      if(ids.length&&(!driver.attachments||!prepareAttachments))throw conversationTurnError(415,'CONVERSATION_ATTACHMENT_UNSUPPORTED','This agent does not support uploaded attachments here.');
      let binding=this.receivingBinding(id,state,agentId);
      this.assertHistoryAccess(id,state,target,binding);
      const originalVersion=this.row(id)!.version;
      await this.verifyWriteCeiling(driver,target,binding,state.writeCeiling);
      this.assertVersion(id,originalVersion);
      await this.refreshHistory(id,state,target,binding);
      const legacy=!!selection||handoffDigest!==undefined;
      if(legacy)this.assertVersion(id,input.expectedVersion);
      const sourceVersion=this.row(id)!.version;
      const providerSelection=await this.validate(id,driver,input,target,binding,state.writeCeiling);
      this.requirePermission(authenticated,target);
      this.assertVersion(id,sourceVersion);
      this.assertHistoryAccess(id,state,target,binding);
      if(!selection&&handoffDigest!==undefined)throw conflict('HANDOFF_SELECTION_INVALID','This send has no matching cross-agent handoff selection.');
      const release=this.maintenance?.admit({source:agentId,operationId:id,turnId:clientRequestId,kind:'writing'});
      let attachments:PreparedAgyAttachments|undefined;
      let reserved=false;
      try{
        const format=driver.attachments==='native'?'native':'acp';
        attachments=ids.length?await prepareAttachments!(format==='native'?'web:'+id:'agy:web:'+id,clientRequestId,ids,format):undefined;
        const actualInput={...input,...providerSelection,expectedVersion:sourceVersion};
        const memory=target.projectId?this.projectMemorySnapshot?.(target.projectId,binding?.projectMemory?.entries):undefined;
        const preparePrompt=(receiver:ConversationBinding|undefined,promptBudget?:ConversationPromptBudget):PreparedConversationPrompt=>{
          const handoff=this.handoff(id,actualInput,target,receiver,memory,selection,attachments?.files,promptBudget);
          if(selection){
            if(!handoff)throw conflict('HANDOFF_SELECTION_INVALID','This send has no matching cross-agent handoff selection.');
            if(handoff.acpReplayGaps?.length&&!selection.acknowledgeAcpReplay)
              throw conflict('HANDOFF_ACP_REPLAY_CONFIRMATION_REQUIRED','Review the observed ACP replay gap and confirm the known handoff materials before sending.');
            if(!handoffDigest)throw conflict('HANDOFF_DIGEST_REQUIRED','Preview the selected handoff scope before sending.');
            if(handoffDigest!==handoff.selectionDigest)throw conflict('HANDOFF_SELECTION_CHANGED','The reviewed handoff scope changed. Preview it again before sending.');
          }
          const previousMemory=receiver?.projectMemory;
          const requestText=input.proposeProjectMemory===true?this.prepareMemoryProposal(text,target,receiver,handoff):text;
          const draft=handoff??(input.proposeProjectMemory===true
            ?buildProjectMemoryDelivery(requestText,memory,{previous:previousMemory})
            :buildConversationHandoff([],requestText,{automatic:true,projectMemory:memory,previousMemory,promptBudget}));
          if(promptBudget&&input.proposeProjectMemory===true)validatePromptBudget(draft.prompt,promptBudget);
          return {handoff,prompt:draft.prompt,projectMemory:draft.projectMemory};
        };
        this.requirePermission(authenticated,target);
        this.assertVersion(id,sourceVersion);
        this.assertHistoryAccess(id,state,target,binding);
        const prepared=preparePrompt(binding);
        if(!binding){
          const previous=state.bindings.findLast(entry=>entry.agentId===agentId&&entry.nativeSessionId);
          binding={id:randomUUID(),agentId,scope:previous?.scope,account:previous?.account,delivered:[],topicId:state.topic?.id};
          state.bindings.push(binding);
        }
        const turn:ConversationTurn={
          id:randomUUID(),bindingId:binding.id,agentId,text,reply:'',requested:{model,effort,permissionMode},clientRequestId,
          status:'preparing',deliveryState:'reserved',source:'web',projectMemory:prepared.projectMemory,
          ...(attachments&&{unsharedAttachments:true}),
          ...(input.proposeProjectMemory===true&&{memoryProposal:{projectId:target.projectId!}}),
          ...(state.writeCeiling&&{writeCeiling:state.writeCeiling}),
          ...(state.topic?.id&&{topicId:state.topic.id}),
          ...(prepared.handoff&&{handoff:publicHandoff(prepared.handoff)}),
        };
        this.transaction(()=>{
          this.claimNative(id,state.bindings[0]);
          this.saveState(id,state);
          this.db.prepare('INSERT INTO conversation_turn_records VALUES(?,?,?,?,?)').run(id,turn.id,clientRequestId,signature,JSON.stringify(turn));
          this.touch(id,turn);
        });
        reserved=true;
        const job=this.execute(id,state,target,binding,turn,prepared,providerSelection??turn.requested,authorizeQueuedWrite??authenticated,
          attachments,preparePrompt);
        this.jobs.set(id,job);
        void job.finally(()=>this.jobs.delete(id)).catch(()=>{});
        return this.snapshot(id,target,undefined,window,clientRequestId);
      }catch(error){
        if(!reserved)await attachments?.settle('not-sent');
        throw error;
      }finally{release?.();}
  }

  private queuedRow(id:string){
    return this.db.prepare("SELECT * FROM conversation_queued_turns WHERE conversationId=? AND status IN ('queued','held')").get(id) as QueuedTurnRow|undefined;
  }

  private assertNoQueuedTurn(id:string){
    if(this.queuedRow(id)?.status==='queued')throw conflict('CONVERSATION_QUEUE_EXISTS','A queued message is waiting to send.');
  }

  private queueAnchor(id:string,target:ConversationTarget){
    const state=this.state(id)!;
    const turn=this.lastCommand(id);
    if(turn){
      const binding=state.bindings.find(item=>item.id===turn.bindingId);
      const queue=this.drivers.get(turn.agentId)?.queue;
      if(queue&&binding?.nativeSessionId&&binding.scope&&!binding.retired&&state.writerId===binding.id){
        return {id:turn.id,status:turn.status,agentId:turn.agentId,permissionMode:queue.permissionMode,
          proof:digest([bindingProof(binding),state.cwd,state.workspaceVersion,state.topic?.id,state.writeCeiling])};
      }
      return;
    }
    const queue=this.drivers.get(target.agentId)?.queue;
    if(queue&&target.legacy&&target.nativeSessionId){
      const turn=target.latestEditorTurn?.();
      if(turn)return {...turn,agentId:target.agentId,permissionMode:queue.permissionMode,
        proof:digest([target.scope,target.nativeSessionId,state.cwd,state.workspaceVersion])};
    }
  }

  queueTurn(id:string,input:QueueTurnInput,authorized:()=>boolean,window?:true){
    return this.lock(id,async()=>{
      if(!input.text.trim())throw conversationTurnError(400,'CONVERSATION_TURN_INVALID','Enter a message.');
      this.requirePermission(authorized);
      const target=await this.ensure(id);
      this.requirePermission(authorized,target);
      const signature=digest([input.expectedTurnId,input.text,input.model,input.effort,...(input.permissionMode?[input.permissionMode]:[])]);
      const existing=this.db.prepare('SELECT signature FROM conversation_queued_turns WHERE conversationId=? AND clientKey=?').get(id,input.clientRequestId);
      if(existing?.signature!==undefined&&existing.signature!==signature)throw conflict('CONVERSATION_REQUEST_CONFLICT','Request ID was reused with different inputs.');
      if(existing)return this.snapshot(id,target,undefined,window);
      if(this.db.prepare('SELECT 1 FROM conversation_turn_records WHERE conversationId=? AND clientKey=?').get(id,input.clientRequestId)){
        throw conflict('CONVERSATION_REQUEST_CONFLICT','Request ID already belongs to a message.');
      }
      this.assertAcpBindings(id);
      const anchor=this.queueAnchor(id,target);
      if(this.closing||target.archived||anchor?.id!==input.expectedTurnId||anchor.status!=='running'){
        throw blocked('The expected agent round is unavailable for queueing.');
      }
      if(input.permissionMode!==undefined&&!this.drivers.get(anchor.agentId)?.queue?.permissionModes?.includes(input.permissionMode))
        throw conversationTurnError(400,'CONVERSATION_TURN_INVALID','Invalid queued permission mode.');
      if(this.queuedRow(id))throw conflict('CONVERSATION_QUEUE_EXISTS','Withdraw the current queued message before adding another.');
      this.maintenance?.assertAdmission();
      this.db.prepare("INSERT INTO conversation_queued_turns VALUES(?,?,?,?,?,'queued')").run(id,input.clientRequestId,signature,anchor.proof,JSON.stringify(input));
      this.touch(id);this.changed();this.scheduleQueuedTurn(id,authorized,target);
      return this.snapshot(id,target,undefined,window);
    });
  }

  withdrawQueuedTurn(id:string,key:string,authorized:()=>boolean,window?:true){
    return this.lock(id,async()=>{
      this.requirePermission(authorized);
      const target=await this.ensure(id);
      this.requirePermission(authorized,target);
      if(this.db.prepare("UPDATE conversation_queued_turns SET status='withdrawn',data='{}' WHERE conversationId=? AND clientKey=? AND status IN ('queued','held')").run(id,key).changes){
        clearTimeout(this.queuedTimers.get(id));this.queuedTimers.delete(id);this.touch(id);this.changed();
      }
      return this.snapshot(id,target,undefined,window);
    });
  }

  private scheduleQueuedTurn(id:string,authorized:()=>boolean,knownTarget:ConversationTarget){
    if(this.closing||this.queuedTimers.has(id))return;
    const timer=setTimeout(()=>{
      this.queuedTimers.delete(id);
      void this.lock(id,async()=>{
        const entry=this.queuedRow(id);
        if(entry?.status!=='queued'||this.closing)return;
        if(this.maintenance?.accepting===false){this.scheduleQueuedTurn(id,authorized,knownTarget);return;}
        const input=JSON.parse(entry.data) as QueueTurnInput;
        let result:'held'|'sent'='held';
        try{
          this.requirePermission(authorized);
          const waiting=this.queueAnchor(id,knownTarget);
          if(waiting?.id===input.expectedTurnId&&waiting.proof===entry.bindingProof
            &&(waiting.status==='running'||waiting.status==='completed'&&this.jobs.has(id))){
            this.scheduleQueuedTurn(id,authorized,knownTarget);return;
          }
          const target=await this.ensure(id);
          this.requirePermission(authorized,target);
          const anchor=this.queueAnchor(id,target);
          if(!target.archived&&anchor?.id===input.expectedTurnId&&anchor.proof===entry.bindingProof&&anchor.status==='completed'){
            await this.refreshWriter(id,this.state(id)!,target);
            await this.sendLocked(id,{...input,expectedVersion:this.row(id)!.version,agentId:anchor.agentId,permissionMode:input.permissionMode??anchor.permissionMode},true,()=>{
              const current=this.queueAnchor(id,target);
              return authorized()&&current?.id===input.expectedTurnId&&current.proof===entry.bindingProof&&current.status==='completed';
            },undefined,authorized);
            result='sent';
          }
        }catch(error){
          if((error as {code?:string})?.code==='RUNTIME_UPDATING'){this.scheduleQueuedTurn(id,authorized,knownTarget);return;}
          // Keep the submitted text available for explicit recovery.
        }
        this.db.prepare('UPDATE conversation_queued_turns SET status=?,data=? WHERE conversationId=? AND clientKey=?')
          .run(result,result==='sent'?'{}':entry.data,id,input.clientRequestId);
        this.touch(id);this.changed();
      }).catch(()=>{});
    },350).unref();
    this.queuedTimers.set(id,timer);
  }

  action(id:string,kind:'cancel'|'permissions',input:TurnAction,authorized=()=>true,window?:true){
    return this.lock(id,async()=>{
      const requireAuth=()=>{if(!authorized())throw conversationTurnError(401,'AUTH_REQUIRED','Authentication required');};
      requireAuth();
      const target=await this.ensure(id);
      requireAuth();
      const sig=digest([kind,input.turnId,input.requestId,input.optionId,input.answer]);
      const prior=this.actionRow(id,input.clientRequestId);
      if(prior){
        if(prior.signature!==sig)throw conflict('CONVERSATION_REQUEST_CONFLICT','Request ID was reused with different inputs.');
        this.assertActionBinding(id,prior);
        return this.snapshot(id,target,undefined,window);
      }
      this.assertAcpBindings(id);
      const subject=digest([input.turnId,kind,kind==='permissions'?input.requestId:undefined]);
      const cancelSubject=digest([input.turnId,'cancel',undefined]);
      if(this.submittedAction.get(id,subject,cancelSubject)){
        throw conflict('CONVERSATION_ACTION_ALREADY_SUBMITTED','An action was already submitted for this native request.');
      }
      this.assertVersion(id,input.expectedVersion);
      const turn=this.lastCommand(id);
      if(turn?.id!==input.turnId||!(turn.status==='running'||kind==='cancel'&&turn.status==='dispatching'&&this.driver(turn.agentId).cancelWhileDispatching)
        ||!this.jobs.has(id))throw blocked('The requested turn is no longer active.');
      const binding=this.state(id)!.bindings.find(entry=>entry.id===turn.bindingId)!;
      const driver=this.driver(turn.agentId);
      const activePermission=turn.permission&&turn.permission.id===input.requestId?turn.permission:undefined;
      const pending=turn.pending?.find(entry=>entry.id===input.requestId);
      if(kind==='permissions'&&(!driver.answer||!input.requestId||!(activePermission
        ? input.answer===undefined&&activePermission.options.some(option=>option.id===input.optionId)
        : pending&&(pending.kind!=='input'||driver.input)&&input.answer!==undefined&&input.optionId===undefined)))throw blocked('The native request is no longer pending.');
      if(kind==='cancel'&&!driver.cancel)throw blocked('The agent does not confirm cancellation here.');
      const receipt:ConversationActionReceipt={clientRequestId:input.clientRequestId,turnId:turn.id,
        kind:kind==='cancel'?'cancel':activePermission?'approval':pending!.kind,...(input.requestId&&{requestId:input.requestId}),status:'reserved'};
      const release=this.maintenance?.admit({source:turn.agentId,operationId:id,turnId:turn.id,kind:'writing'});
      try{
      this.db.prepare('INSERT INTO conversation_turn_actions(conversationId,clientKey,signature,receipt,bindingProof,subject) VALUES(?,?,?,?,?,?)')
        .run(id,input.clientRequestId,sig,JSON.stringify(receipt),bindingProof(binding),subject);
      const update=(status:ConversationActionReceipt['status'])=>{
        const evidence=status==='written'?'local-write':status==='accepted'||status==='rejected'?'native-rpc-reply':undefined;
        this.transaction(()=>{
          this.db.prepare('UPDATE conversation_turn_actions SET receipt=? WHERE conversationId=? AND clientKey=?')
            .run(JSON.stringify({...receipt,status,evidence}),id,input.clientRequestId);
          this.touch(id);
        });
        receipt.status=status;
      };
      const beforeWrite=()=>{
        this.requirePermission(authorized,target);
        this.assertAcpBindings(id);
        if(receipt.status!=='reserved')throw blocked('This action already crossed its dispatch boundary.');
        update('dispatching');
      };
      try{
        const result=kind==='cancel'?await driver.cancel!({binding,target,turn,beforeWrite}):
          await driver.answer!({binding,target,turn,requestId:input.requestId!,optionId:input.optionId,answer:input.answer,beforeWrite});
        update(receipt.status==='dispatching'?result??'unknown':result==='not-sent'?'not-sent':'unknown');
      }catch{update(receipt.status==='dispatching'?'unknown':'not-sent');}
      this.changed();
      requireAuth();
      return this.snapshot(id,target,undefined,window);
      }finally{release?.();}
    });
  }

  recover(id:string,kind:TurnRecoveryKind,input:TurnRecoveryCommand,window?:true){
    return this.lock(id,async()=>{
      const target=await this.ensure(id);
      const signature=digest([kind,input.turnId,input.expectedVersion]);
      const prior=this.db.prepare('SELECT data,signature FROM conversation_turn_recovery_actions WHERE conversationId=? AND clientKey=?')
        .get(id,input.clientRequestId) as TurnRow|undefined;
      if(prior){
        if(prior.signature!==signature)throw conflict('CONVERSATION_REQUEST_CONFLICT','Request ID was reused with different inputs.');
        return {...this.snapshot(id,target,undefined,window),recoveryReceipt:JSON.parse(prior.data) as TurnRecoveryReceipt};
      }
      this.assertAcpBindings(id);
      this.assertVersion(id,input.expectedVersion);
      if(target.archived)throw conflict('CONVERSATION_ARCHIVED','Restore this conversation before recovering the writer.');
      const turn=this.turn(id,input.turnId);
      if(!turn||turn.status!=='unknown'||turn.source!=='web'||(this.lastCommand(id)?.id!==turn.id&&turn.recovery?.release?.status!=='verified')){
        throw conflict('CONVERSATION_RECOVERY_NOT_UNKNOWN','The specified turn has no unresolved execution outcome.');
      }
      if(kind==='verify-release'&&!turn.recovery)throw conflict('CONVERSATION_RECOVERY_STOP_REQUIRED','Stop tracking the unknown outcome before checking its writer.');
      const stoppedAt=turn.recovery?.stoppedAt??new Date().toISOString();
      const receipt:TurnRecoveryReceipt={kind,turnId:turn.id,clientRequestId:input.clientRequestId,stoppedAt};
      const insert=()=>this.db.prepare('INSERT INTO conversation_turn_recovery_actions VALUES(?,?,?,?)')
        .run(id,input.clientRequestId,signature,JSON.stringify(receipt));
      if(kind==='stop'){
        this.transaction(()=>{
          if(!turn.recovery){turn.recovery={tracking:'stopped',stoppedAt};this.saveTurn(id,turn);}
          insert();
        });
      }else{
        const state=this.state(id)!,binding=state.bindings.find(entry=>entry.id===turn.bindingId)!;
        const checkedAt=new Date().toISOString();
        let release:TurnRecoveryRelease=turn.recovery!.release?.status==='verified'?turn.recovery!.release
          :{status:'unverified',checkedAt,reason:'The previous native writer release has not been confirmed.'};
        receipt.release=release;
        insert();
        if(release.status!=='verified'&&binding.nativeSessionId){
          const proof=await this.driver(binding.agentId).proveRecoveryRelease?.({binding,target}).catch(()=>undefined);
          if(proof)release={status:'verified',checkedAt,method:proof};
        }
        const late=turn.recovery!.lateEvidence??await this.lateEvidence(binding,target,turn);
        this.transaction(()=>{
          if(release.status==='verified'&&!binding.retired){
            binding.retired=true;
            if(state.writerId===binding.id)state.writerId=undefined;
            this.saveState(id,state);
          }
          turn.recovery={...turn.recovery!,release,...(late&&{lateEvidence:late})};
          this.saveTurn(id,turn);
          receipt.release=release;
          this.db.prepare('UPDATE conversation_turn_recovery_actions SET data=? WHERE conversationId=? AND clientKey=?')
            .run(JSON.stringify(receipt),id,input.clientRequestId);
        });
      }
      this.changed();
      return {...this.snapshot(id,target,undefined,window),recoveryReceipt:receipt};
    });
  }

  async noteNativeTerminal(nativeSessionId:string){
    if(this.closing)return;
    const pending=this.db.prepare(`SELECT conversationId,id FROM conversation_turn_records
      WHERE json_extract(data,'$.nativeSessionId')=? AND json_extract(data,'$.recovery.tracking')='stopped'
        AND json_extract(data,'$.recovery.lateEvidence') IS NULL`).all(nativeSessionId);
    await Promise.allSettled(pending.map(row=>{
      const id=String(row.conversationId);
      return this.lock(id,async()=>{
        if(this.closing)return;
        const turn=this.turn(id,String(row.id));
        if(!turn?.recovery||turn.recovery.lateEvidence)return;
        const target=await this.ensure(id),binding=this.state(id)!.bindings.find(entry=>entry.id===turn.bindingId);
        if(!binding||binding.nativeSessionId!==nativeSessionId)return;
        const evidence=await this.lateEvidence(binding,target,turn);
        if(!evidence)return;
        turn.recovery.lateEvidence=evidence;
        this.saveTurn(id,turn);
        this.changed();
      });
    }));
  }

  private actionRow(id:string,key:string){
    return this.db.prepare('SELECT clientKey,signature,receipt,bindingProof,subject FROM conversation_turn_actions WHERE conversationId=? AND clientKey=?')
      .get(id,key) as ActionRow|undefined;
  }

  private assertActionBinding(id:string,row:ActionRow){
    if(row.bindingProof&&!this.state(id)?.bindings.some(binding=>bindingProof(binding)===row.bindingProof&&
      (binding.agentId==='codex'||this.verifyForegroundScope(binding))))
      throw conflict('CONVERSATION_BINDING_CHANGED','This action belongs to a different native binding.');
  }

  actionReceipt(id:string,key:string,authorized=()=>true){
    return this.lock(id,async()=>{
      const target=await this.ensure(id);
      this.requirePermission(authorized,target);
      const row=this.actionRow(id,key);
      if(!row||row.subject==='write-ceiling'||row.subject==='conversation-topic')
        throw conversationTurnError(404,'CONVERSATION_ACTION_NOT_FOUND','No Web receipt for this action.');
      this.assertActionBinding(id,row);
      return receiptOf(row);
    });
  }

  async close(){
    this.closing=true;
    this.unregisterMaintenance?.();
    for(const timer of this.queuedTimers.values())clearTimeout(timer);
    this.queuedTimers.clear();
    await Promise.allSettled([...this.queues.values()]);
    const releases=await Promise.allSettled([...this.drivers.values()].map(driver=>driver.close?.()));
    await Promise.allSettled([...this.jobs.values()]);
    const released=new Set(releases.flatMap(result=>result.status==='fulfilled'&&result.value?[...result.value]:[]));
    if(!released.size)return;
    for(const row of this.db.prepare('SELECT id,data FROM conversation_turn_state').all()){
      const state=JSON.parse(String(row.data)) as State;
      if(!state.writerId||!released.has(state.writerId))continue;
      state.writerId=undefined;
      this.saveState(String(row.id),state);
    }
  }

  private async execute(id:string,state:State,target:ConversationTarget,binding:ConversationBinding,turn:ConversationTurn,initial:PreparedConversationPrompt,
    selection:TurnSelection,authorized:()=>boolean,attachments:PreparedAgyAttachments|undefined,
    preparePrompt:(receiver:ConversationBinding,promptBudget?:ConversationPromptBudget)=>PreparedConversationPrompt){
    const driver=this.driver(binding.agentId);
    let {prompt,handoff}=initial;
    const legacy=!!handoff?.selectionDigest;
    let finished=false;
    const save=(evidence?:ActivityEvidence)=>this.transaction(()=>{
      this.saveState(id,state);this.saveTurn(id,turn);
      if(evidence)this.recordActivity(id,turn,evidence);
    });
    const update=(patch:TurnUpdate,evidence?:ActivityEvidence)=>{
      if(finished)return;
      const {permission,pending,...settings}=patch;
      const priorPermission=turn.permission?.id,priorRequests=new Set(turn.pending?.map(request=>request.id));
      Object.assign(turn,settings);
      if(permission===null)delete turn.permission;
      else if(permission!==undefined)turn.permission=permission;
      if(pending!==undefined)turn.pending=pending;
      if(turn.deliveryState==='possibly-sent'&&(permission||pending?.length||patch.reply||patch.toolSteps?.length)){
        turn.status='running';
      }
      save(evidence);
      // Native Codex requests keep their existing producer and exact native request handle.
      if(driver.nativeRequestNotifications||turn.status!=='running')return;
      if(permission&&permission.id!==priorPermission)this.notify(id,{roundId:turn.id,requestId:permission.id,kind:'approval',eventKey:'round:'+turn.id+':request:'+permission.id});
      for(const request of pending??[])if(!priorRequests.has(request.id))this.notify(id,{roundId:turn.id,requestId:request.id,kind:request.kind,eventKey:'round:'+turn.id+':request:'+request.id});
    };
    const received=(patch?:TurnUpdate)=>{
      if(finished)return;
      if(turn.deliveryState==='reserved')throw conflict('CONVERSATION_RECEIPT_UNVERIFIED','The agent has no matching dispatch receipt.');
      const first=turn.deliveryState!=='received';
      if(first){
        recordProjectMemory(binding,turn.projectMemory);
        if(attachments)turn.attachments=attachments.files;
        if(driver.recordsAcpReplay)binding.acpKnown=rememberAcpReplay(binding.acpKnown,acpFingerprint('user',prompt));
      }
      turn.deliveryState='received';turn.status='running';
      if(first)recordHandoffDelivery(binding,handoff);
      update(patch??{},first?'dispatch-receipt':undefined);
      if(first)this.changed();
    };
    try{
      this.requirePermission(authorized,target);
      this.assertHistoryAccess(id,state,target,binding);
      const previous=state.bindings.find(entry=>entry.id===state.writerId);
      if(previous&&(previous.id!==binding.id||previous.legacy)){
        if(!await this.driver(previous.agentId).release({binding:previous,target}))throw conflict('CONVERSATION_WRITER_HELD','The previous agent has not confirmed release of its writer.');
        previous.legacy=false;
        state.writerId=undefined;
        save();
        if(await this.importHistory(id,previous,target)&&legacy){
          throw conflict('CONVERSATION_HISTORY_CHANGED','The original thread changed during release. Review the new source turns before sending again.');
        }
      }
      if(this.closing)throw blocked('Web is closing before the native prompt was sent.');
      const known=!!binding.nativeSessionId;
      if(known&&state.writerId!==binding.id){
        state.writerId=binding.id;
        save();
      }
      const {replay,...proof}=await driver.open({binding,target,selection,onSessionEvent:event=>{
        if(this.closing||!binding.nativeSessionId||!this.state(id)?.bindings.some(b=>b.id===binding.id&&b.nativeSessionId===binding.nativeSessionId&&!b.retired))return;
        if(event.kind==='title'){
          if(binding.agentId===target.agentId&&(target.nativeSessionId===binding.nativeSessionId||!target.nativeSessionId&&!binding.topicId))
            target.recordAcpTitle?.(binding.nativeSessionId,event.text);
          return;
        }
        this.transaction(()=>{recordSessionEvent(this.db,id,binding.nativeSessionId!,event);this.touch(id);});
        this.changed();
      },writeCeiling:turn.writeCeiling,claimNativeHandle:driver.uniqueNativeHandle?(nativeSessionId,scope)=>{
        this.claimAcpOwner(id,binding.agentId,scope,nativeSessionId,!binding.nativeSessionId);
      }:undefined});
      this.requirePermission(authorized,target);
      this.assertHistoryAccess(id,state,target,binding);
      if(!proof.nativeSessionId||!proof.scope||binding.scope&&proof.scope!==binding.scope||
        binding.account!==undefined&&proof.account!==binding.account||
        binding.nativeSessionId!==undefined&&proof.nativeSessionId!==binding.nativeSessionId){
        throw conflict('CONVERSATION_BINDING_CHANGED','The agent could not verify the expected native binding.');
      }
      if(state.bindings.some(entry=>entry.id!==binding.id&&entry.agentId===binding.agentId&&entry.scope===proof.scope&&entry.nativeSessionId===proof.nativeSessionId)){
        throw conflict('CONVERSATION_BINDING_CHANGED','Recovery requires a new native binding.');
      }
      this.transaction(()=>{
        this.claimNative(id,{...binding,...proof});
        Object.assign(binding,proof);
        if(known&&replay){
          const coverage=observeAcpReplay(replay,this.replayEvidence(id,binding));
          binding.acpReplayGap=mergeAcpReplayGap(binding.acpReplayGap,coverage);
        }
        state.writerId=binding.id;
        turn.nativeSessionId=binding.nativeSessionId;
        if(handoff)turn.handoff=publicHandoff(handoff);
        this.saveState(id,state);
        this.saveTurn(id,turn);
      });
      if(known&&await this.importHistory(id,binding,target)&&legacy){
        throw conflict('CONVERSATION_HISTORY_CHANGED','The native thread changed during resume. Review the new source turns before sending again.');
      }
      this.requirePermission(authorized,target);
      this.assertHistoryAccess(id,state,target,binding);
      const promptBudget=driver.promptBudget?.(binding,attachments?.blocks??[]);
      if(legacy){
        if(promptBudget)validatePromptBudget(prompt,promptBudget);
      }else{
        const prepared=preparePrompt(binding,promptBudget);
        ({prompt,handoff}=prepared);
        turn.handoff=handoff?publicHandoff(handoff):undefined;
        turn.projectMemory=prepared.projectMemory;
        save();
      }
      const result=await driver.run({
        binding,target,selection,writeCeiling:turn.writeCeiling,clientRequestId:turn.id,prompt,
        attachments:attachments?.blocks,nativeInput:attachments?.nativeInput,
        events:{
          dispatch:patch=>{
            if(finished||this.closing)throw blocked('Web is closing before the native prompt was sent.');
            this.requirePermission(authorized,target);
            this.assertHistoryAccess(id,state,target,binding);
            if(attachments&&!attachments.current())throw conversationTurnError(401,'AUTH_REQUIRED','Authentication required');
            if(turn.deliveryState!=='reserved')throw conflict('CONVERSATION_DISPATCH_CONFLICT','This command has already entered the native dispatch path.');
            turn.status='dispatching';turn.deliveryState='possibly-sent';update(patch??{});
          },
          receive:received,update,
        },
      });
      const {status,error,received:confirmed,...patch}=result;
      if(confirmed)received(patch);
      else update(patch);
      if(turn.deliveryState==='reserved'||turn.deliveryState==='possibly-sent'&&confirmed===false&&status==='failed'){
        turn.deliveryState='not-sent';turn.status='failed';
      }
      else turn.status=status==='running'||turn.deliveryState==='possibly-sent'?'unknown':status;
      if(driver.recordsAcpReplay&&turn.deliveryState==='received'&&turn.status!=='unknown'&&turn.reply)
        binding.acpKnown=rememberAcpReplay(binding.acpKnown,acpFingerprint('assistant',turn.reply));
      if(error)turn.error=error;
    }catch(error){
      const failure=error as {code?:string;message?:string;partial?:{handoffBudget?:HandoffBudgetFailure}};
      turn.status=turn.deliveryState==='reserved'?'failed':'unknown';
      if(turn.deliveryState==='reserved')turn.deliveryState='not-sent';
      turn.error=failure.message??'The agent could not confirm this turn.';
      turn.errorCode=failure.code;
      if(failure.partial?.handoffBudget)turn.handoffBudget=failure.partial.handoffBudget;
    }finally{
      finished=true;
      if(attachments){
        if(turn.deliveryState==='not-sent')delete turn.unsharedAttachments;
        const delivery=turn.deliveryState==='reserved'?'not-sent':turn.deliveryState;
        await attachments.settle(delivery).catch(()=>{});
      }
      delete turn.pending;delete turn.permission;
      save();
      this.recordMemoryProposal(id,target,turn);
      this.notifyTerminal(id,turn);
      this.changed();
    }
  }

  private async reconcile(id:string,target:ConversationTarget){
    const turn=this.lastCommand(id);
    if(turn?.status!=='unknown'||turn.recovery)return;
    const state=this.state(id)!;
    const binding=state.bindings.find(entry=>entry.id===turn.bindingId)!;
    const native=await this.terminalObservation(binding,target,turn);
    if(!native)return;
    this.transaction(()=>{
      if(turn.deliveryState!=='received')this.recordActivity(id,turn,'native-reconciliation');
      turn.status=native.status;
      turn.nativeTurnId=native.nativeTurnId;
      turn.reply=native.reply;
      if(turn.deliveryState!=='received')recordProjectMemory(binding,turn.projectMemory);
      turn.deliveryState='received';
      if(native.actual)turn.actual=native.actual;
      if(native.configured)turn.configured=native.configured;
      if(native.routedModel)turn.routedModel=native.routedModel;
      delete turn.error;delete turn.errorCode;
      recordHandoffDelivery(binding,turn.handoff);
      this.saveState(id,state);
      this.saveTurn(id,turn);
    });
    this.recordMemoryProposal(id,target,turn);
    this.notifyTerminal(id,turn);
    this.changed();
  }

  private prepareMemoryProposal(text:string,target:ConversationTarget,binding:ConversationBinding|undefined,handoff:ConversationHandoff|null) {
    if(!this.recordAgentConversationMemory||!target.projectId||!binding?.nativeSessionId||handoff)
      throw conflict('CONVERSATION_MEMORY_PROPOSAL_UNAVAILABLE','Project memory proposals require an established text turn in the current project.');
    const prompt=projectMemoryProposalPrompt(text);
    if(Buffer.byteLength(prompt)>24*1024)
      throw conflict('CONVERSATION_MEMORY_PROPOSAL_TOO_LARGE','Shorten the message to leave room for the project memory request.');
    return prompt;
  }

  private recordMemoryProposal(id:string,target:ConversationTarget,turn:ConversationTurn) {
    if(!this.recordAgentConversationMemory||!turn.memoryProposal||turn.memoryProposal.processed||turn.status!=='completed'||
      turn.memoryProposal.projectId!==target.projectId||target.current&&!target.current())return;
    const source=conversationMemoryProposal(id,turn);
    try{
      if(source)this.recordAgentConversationMemory(turn.memoryProposal.projectId,source);
      turn.memoryProposal.processed=true;
      this.saveTurn(id,turn);
    }catch{ /* A later read can replay the same terminal proposal receipt. */ }
  }

  private async terminalObservation(binding:ConversationBinding,target:ConversationTarget,turn:ConversationTurn){
    const result=await this.inspect(binding,target).catch(()=>undefined);
    if(!result||result.blocked)return undefined;
    const matching=result.turns.filter(native=>!native.legacyWeb&&(turn.nativeTurnId
      ?turn.nativeTurnId===native.nativeTurnId&&(!native.clientRequestId||native.clientRequestId===turn.id)
      :native.clientRequestId===turn.id));
    const observed=matching.length===1?matching[0]:undefined;
    return observed&&['completed','failed','cancelled'].includes(observed.status)?observed:undefined;
  }

  private async lateEvidence(binding:ConversationBinding,target:ConversationTarget,turn:ConversationTurn):Promise<TurnLateEvidence|undefined>{
    const native=await this.terminalObservation(binding,target,turn);
    if(!native)return undefined;
    return {status:native.status as TurnLateEvidence['status'],nativeTurnId:native.nativeTurnId,reply:native.reply,recordedAt:new Date().toISOString()};
  }

  private notifyTerminal(id:string,turn:ConversationTurn){
    if(turn.deliveryState!=='received'||turn.status!=='completed'&&turn.status!=='failed')return;
    const nativeThreadId=turn.agentId==='codex'&&turn.nativeTurnId?turn.nativeSessionId:undefined;
    const eventKey=nativeThreadId?'turn:'+turn.nativeTurnId:'round:'+turn.id;
    this.notify(id,{roundId:turn.id,kind:turn.status==='completed'?'complete':'failed',eventKey,nativeThreadId});
  }

  private async inspect(binding:ConversationBinding,target:ConversationTarget){
    const result=await this.driver(binding.agentId).inspect({binding,target});
    if(binding.scope&&result.scope!==binding.scope||binding.account!==undefined&&result.account!==binding.account){
      throw conflict('CONVERSATION_BINDING_CHANGED','The agent login or data scope changed.');
    }
    return result;
  }

  private async refreshWriter(id:string,state:State,target:ConversationTarget){
    const writer=state.bindings.find(entry=>entry.id===state.writerId);
    if(writer)await this.importHistory(id,writer,target);
  }

  private async refreshHistory(id:string,state:State,target:ConversationTarget,receiving?:ConversationBinding){
    for(const binding of state.bindings){
      if(binding.id===state.writerId||binding.nativeSessionId&&
        (binding.id===receiving?.id||binding.topicId===state.topic?.id&&!binding.retired)){
        await this.importHistory(id,binding,target);
      }
    }
    this.saveState(id,state);
  }

  private replayEvidence(id:string,binding:ConversationBinding){
    const rows=this.db.prepare(`
      SELECT json_extract(data,'$.handoff.digest') AS digest,json_extract(data,'$.handoff.bytes') AS bytes,
        CASE WHEN json_type(data,'$.handoff') IS NULL AND json_type(data,'$.projectMemory') IS NULL
          AND json_type(data,'$.unsharedAttachments') IS NULL THEN json_extract(data,'$.text') END AS user,
        CASE WHEN length(CAST(json_extract(data,'$.reply') AS BLOB))<=? THEN json_extract(data,'$.reply') END AS reply
      FROM (SELECT data FROM conversation_turn_records WHERE conversationId=? ORDER BY rowid DESC LIMIT ?)
      WHERE json_extract(data,'$.bindingId')=? AND json_extract(data,'$.deliveryState')='received'
        AND json_extract(data,'$.recovery.tracking') IS NOT 'stopped'`).all(acpReplayBytesLimit,id,acpReplayEvidenceLimit,binding.id);
    return [...binding.acpKnown??[],...rows.flatMap(row=>{
      const user=typeof row.digest==='string'&&typeof row.bytes==='number'?{role:'user' as const,bytes:row.bytes,digest:row.digest}:
        typeof row.user==='string'?acpFingerprint('user',row.user):undefined;
      return [...(user?[user]:[]),...(typeof row.reply==='string'&&row.reply?[acpFingerprint('assistant',row.reply)]:[])];
    })];
  }

  private async importHistory(id:string,binding:ConversationBinding,target:ConversationTarget){
    const result=await this.inspect(binding,target);
    if(result.blocked||result.turns.some(turn=>turn.status==='running'||turn.status==='unknown')){
      throw blocked(result.blocked??'The native thread has active or unresolved work.');
    }
    const priorAccount=binding.account;
    binding.account??=result.account;
    const saved=this.turns(id).filter(turn=>turn.bindingId===binding.id);
    const known=new Map(saved.map(turn=>[turn.sourceTurnId??turn.nativeTurnId,turn]));
    const commandIds=new Set(saved.filter(turn=>turn.source==='web').map(turn=>turn.id));
    const previousReplay=binding.acpReplayGap;
    if(this.drivers.get(binding.agentId)?.recordsAcpReplay){
      if(target.agentId===binding.agentId&&target.nativeSessionId===binding.nativeSessionId){
        binding.acpReplayGap=mergeAcpReplayGap(binding.acpReplayGap,target.readImportedGap?.());
      }
      for(const observed of result.turns.slice(-acpReplayEvidenceLimit)){
        if(observed.legacyWeb)binding.acpReplayGap=mergeAcpReplayGap(binding.acpReplayGap,observed.acpReplayGap);
        if(observed.historyIncomplete||observed.projectMemoryState&&observed.projectMemoryState!=='received'||
          observed.status!=='completed'&&!observed.acpPrompt)continue;
        const user=observed.acpPrompt??(!observed.projectMemory?acpFingerprint('user',observed.text):undefined);
        binding.acpKnown=rememberAcpReplay(binding.acpKnown,...(user?[user]:[]),...(observed.reply?[acpFingerprint('assistant',observed.reply)]:[]));
      }
      binding.acpReplayGap=reconcileAcpReplayGap(binding.acpReplayGap,this.replayEvidence(id,binding));
    }
    let changed=priorAccount!==binding.account||JSON.stringify(previousReplay)!==JSON.stringify(binding.acpReplayGap);
    this.transaction(()=>{
      for(const observed of result.turns){
        const previous=known.get(observed.nativeTurnId);
        if(previous||observed.clientRequestId&&commandIds.has(observed.clientRequestId)){
          if(previous&&previous.source!=='web'&&(previous.historyIncomplete||observed.historyIncomplete||observed.sourceAttachments?.length||
            observed.permissionHistory?.length&&!previous.permissionHistory?.length||
            observed.deliveryState&&observed.deliveryState!==previous.deliveryState||observed.error&&observed.error!==previous.error)){
            const next={...previous,historyIncomplete:observed.historyIncomplete,
              ...(observed.deliveryState&&{deliveryState:observed.deliveryState}),...(observed.error&&{error:observed.error}),
              ...(observed.permissionHistory?.length&&{permissionHistory:observed.permissionHistory,toolSteps:observed.toolSteps}),
              ...(!observed.historyIncomplete&&{text:observed.text,reply:observed.reply,
                unsharedAttachments:observed.unsharedAttachments,sourceAttachments:observed.sourceAttachments})};
            if(JSON.stringify(next)!==JSON.stringify(previous)){
              this.saveTurn(id,next);
              changed=true;
            }
          }
          continue;
        }
        const turn:ConversationTurn={
          id:binding.id+'/'+observed.nativeTurnId,bindingId:binding.id,agentId:binding.agentId,nativeSessionId:binding.nativeSessionId,
          ...(binding.topicId&&{topicId:binding.topicId}),
          ...(observed.legacyWeb?{sourceTurnId:observed.nativeTurnId}:{nativeTurnId:observed.nativeTurnId}),
          text:observed.text,reply:observed.reply,status:observed.status,
          configured:observed.configured,actual:observed.actual,routedModel:observed.routedModel,
          requested:{},deliveryState:observed.deliveryState??observed.projectMemoryState??'received',source:observed.legacyWeb?'legacy-web':'native',
          ...(observed.error&&{error:observed.error}),
          ...(observed.projectMemory&&{projectMemory:observed.projectMemory}),...(observed.unsharedAttachments&&{unsharedAttachments:true}),
          ...(observed.attachments?.length&&{attachments:observed.attachments}),
          ...(observed.toolSteps?.length&&{toolSteps:observed.toolSteps}),
          ...(observed.permissionHistory?.length&&{permissionHistory:observed.permissionHistory}),
          ...(observed.sourceAttachments?.length&&{sourceAttachments:observed.sourceAttachments}),
          ...(observed.historyIncomplete&&{historyIncomplete:true}),
        };
        if(turn.deliveryState==='received')recordProjectMemory(binding,turn.projectMemory);
        this.db.prepare('INSERT INTO conversation_turn_records VALUES(?,?,NULL,NULL,?)').run(id,turn.id,JSON.stringify(turn));
        known.set(observed.nativeTurnId,turn);
        changed=true;
      }
      if(changed){
        const stored=this.state(id)!;
        const index=stored.bindings.findIndex(entry=>entry.id===binding.id);
        if(index>=0){
          stored.bindings[index]=binding;
          this.saveState(id,stored);
        }
        this.touch(id);
      }
    });
    return changed;
  }

  private handoff(id:string,input:TurnInput,target:ConversationTarget,binding:ConversationBinding|undefined,
    projectMemory?:ProjectMemorySnapshot,selection?:HandoffSelection,currentFiles?:ConversationTurn['attachments'],
    promptBudget?:ConversationPromptBudget,preview=false){
    const state=this.state(id)!,topic=state.topic;
    const turns=this.turns(id,topic?.id).filter(turn=>turn.deliveryState==='received'||turn.recovery?.release?.status==='verified');
    const lastWeb=turns.filter(turn=>turn.source==='web').at(-1);
    const known=new Set(binding?.delivered);
    const staying=!!binding?.nativeSessionId&&(lastWeb?lastWeb.bindingId===binding.id:turns.length>0&&turns.every(turn=>turn.bindingId===binding.id));
    const pendingRequirement=turns.some(turn=>{
      const change=turn.requirementChanges?.at(-1);
      return change&&!known.has(requirementDeliveryKey(change.id));
    });
    if(selection&&staying&&!pendingRequirement)return null;
    const configured=staying&&binding?this.confirmedSettings(id,binding.id):undefined;
    const adjustingModel=!!configured&&(input.model!==undefined&&input.model!==configured.model||
      input.effort!==undefined&&input.effort!==configured.effort);
    const requirementsOnly=staying&&(!!selection||adjustingModel||input.proposeProjectMemory===true);
    const acpReplayGaps=requirementsOnly?[]:replayCoverage(state,binding?.id);
    const referenceTurnIds=selection||preview?undefined:resolveHandoffDependencies(input.text,turns,binding?.nativeSessionId?binding.id:undefined,currentFiles);
    if(!turns.length&&!acpReplayGaps.length&&!topic?.id)return null;
    const availableAttachments=new Set(!selection?[...currentFiles??[],...turns.flatMap(turn=>
      turn.bindingId===binding?.id&&turn.deliveryState==='received'?handoffSourceFiles(turn):[])].map(file=>file.uploadId):[]);
    if(selection)for(const turn of turns){
      if(turn.bindingId===binding?.id&&turn.reply){
        known.add(digest({turnId:turn.id,agentId:turn.agentId,role:'assistant',status:turn.status,text:turn.reply}));
      }
    }
    const draft=buildConversationHandoff(turns.map(turn=>{
      const attachmentKinds=handoffSourceFiles(turn).filter(file=>!file.uploadId||!availableAttachments.has(file.uploadId)).map(file=>file.kind);
      return {
        id:turn.id,agentId:turn.agentId,user:turn.recovery?'':turn.text,reply:turn.recovery?'':turn.reply,
        requirementChange:turn.requirementChanges?.at(-1),ownBinding:!!binding?.nativeSessionId&&turn.bindingId===binding.id,
        attachmentKinds,historyIncomplete:turn.historyIncomplete,
        sourceOnlyAttachments:attachmentKinds.length>0&&turn.bindingId!==binding?.id,
        lateTerminal:turn.recovery?.lateEvidence&&{status:turn.recovery.lateEvidence.status,nativeTurnId:turn.recovery.lateEvidence.nativeTurnId},
        status:turn.status==='preparing'||turn.status==='dispatching'?'unknown':turn.status,
      };
    }),input.text,{known,topic,projectMemory,previousMemory:binding?.projectMemory,requiredTurnIds:selection?.requiredTurnIds,
      selectedOnly:selection?.selectedOnly,requirementsOnly:requirementsOnly||undefined,
      ...(!selection&&{automatic:true,referenceTurnIds,acpReplayGaps,promptBudget})});
    if(!selection)return draft.included.length||acpReplayGaps.length||draft.omitted.some(entry=>entry.reason!=='already-delivered')
      ?{...draft,sourceVersion:this.row(id)!.version}:null;
    if(acpReplayGaps.length)draft.acpReplayGaps=acpReplayGaps;
    if(acpReplayGaps.length&&!selection.acknowledgeAcpReplay)return draft;
    const memoryRevision=projectMemory?.revision;
    const selectionDigest=signHandoffSelection(this.handoffKey,{conversationId:id,input,target,binding,selection,draft,memoryRevision});
    return {...draft,handoffSelection:selection,selectionDigest,sourceVersion:input.expectedVersion,memoryRevision};
  }

  private async ensure(id:string,partialRead?:true){
    const state=this.state(id);
    if(state?.workspaceMove&&!state.workspaceMove.submitted){
      delete state.workspaceMove;
      this.saveState(id,state);
    }
    const allowLegacyWorkspaceReconciliation=!!state&&state.bindings.length===1&&!this.managed(id);
    const resolved=await this.target(id,state&&{
      cwd:state.cwd,projectId:state.projectId,nativeProjectId:state.nativeProjectId,nativeArchived:state.nativeArchived,
      workspaceMove:state.workspaceMove,allowLegacyWorkspaceReconciliation,
    },partialRead);
    const target:ResolvedConversationTarget={...resolved,verifyAcpProbe:(agentId,scope,nativeSessionId,existing)=>
      this.verifyAcpOwner(existing?id:undefined,agentId,scope,nativeSessionId)};
    if(target.agentId==='codex'&&target.scope&&target.nativeSessionId){
      this.assertNativeOwner(id,target.scope,target.nativeSessionId);
    }
    if(state){
      if(target.scope!==undefined&&state.bindings[0].scope!==undefined&&state.bindings[0].scope!==target.scope)
        throw conflict('CONVERSATION_BINDING_CHANGED','The conversation scope changed.');
      const first=state.bindings[0];
      if(state.cwd!==target.cwd||state.projectId!==target.projectId||state.nativeProjectId!==target.nativeProjectId){
        const commit=target.commitWorkspaceReconciliation;
        if(!allowLegacyWorkspaceReconciliation||!commit||first.nativeSessionId!==target.nativeSessionId
          ||first.scope!==target.scope||first.account!==undefined&&first.account!==target.nativeAccount){
          throw conflict('CONVERSATION_WORKSPACE_CHANGED','The verified conversation workspace changed.');
        }
        if(state.cwd!==target.cwd||state.projectId!==target.projectId)state.workspaceVersion=this.row(id)!.version+1;
        state.cwd=target.cwd;state.projectId=target.projectId;state.nativeProjectId=target.nativeProjectId;state.nativeArchived=target.nativeArchived;
        first.account??=target.nativeAccount;
        delete state.workspaceMove;
        this.transaction(()=>{commit();this.claimNative(id,first);this.saveState(id,state);this.touch(id);});
        this.changed();
      }
      if(state.workspaceMove)throw unconfirmedWorkspaceMove();
      if(first.legacy&&target.nativeSessionId!==first.nativeSessionId){
        first.nativeSessionId=target.nativeSessionId;
        this.saveState(id,state);
      }
      return target;
    }
    const root:ConversationBinding={
      id:randomUUID(),agentId:target.agentId,scope:target.scope,account:target.nativeAccount,nativeSessionId:target.nativeSessionId,legacy:target.legacy,delivered:[],
    };
    const fresh:State={cwd:target.cwd,projectId:target.projectId,nativeProjectId:target.nativeProjectId,nativeArchived:target.nativeArchived,bindings:[root],writerId:root.id};
    this.db.prepare('INSERT INTO conversation_turn_state VALUES(?,0,?)').run(id,JSON.stringify(fresh));
    return target;
  }

  private assertVersion(id:string,expected:number){
    if(this.row(id)!.version!==expected)throw conflict('CONVERSATION_VERSION_CONFLICT','Conversation changed. Refresh before sending.');
  }

  private assertHistoryAccess(id:string,expected:State,target:ConversationTarget,receiver?:ConversationBinding){
    this.assertAcpBindings(id);
    if(target.unverifiedNativeAccount&&receiver?.nativeSessionId!==target.nativeSessionId){
      throw conflict('CONVERSATION_BINDING_CHANGED','Verify the original account before transferring its history.');
    }
    const stored=this.state(id)!;
    const authority=(state:State)=>digest([state.cwd,state.projectId,state.nativeProjectId,state.nativeArchived,state.workspaceVersion,
      state.workspaceMove,state.topic,state.writeCeiling,state.bindings.map(binding=>[bindingProof(binding),binding.retired])]);
    if(target.archived||authority(expected)!==authority(stored)||
      receiver&&!stored.bindings.some(entry=>entry.id===receiver.id&&!entry.retired&&bindingProof(entry)===bindingProof(receiver))){
      throw conflict('CONVERSATION_HISTORY_CHANGED','The verified topic, workspace or native binding changed before dispatch. Refresh before sending.');
    }
  }

  private requirePermission(authenticated:()=>boolean,target?:ConversationTarget){
    if(!authenticated())throw conversationTurnError(401,'AUTH_REQUIRED','Authentication required');
    if(target?.current&&!target.current())throw conflict('CONVERSATION_SCOPE_CHANGED','The verified conversation scope changed.');
  }

  private async verifyWriteCeiling(driver:ConversationDriver,target:ConversationTarget,binding:ConversationBinding|undefined,ceiling?:FixedConversationWriteCeiling){
    if(!ceiling)return;
    if(!driver.verifyWriteCeiling)throw conflict(conversationWriteCeilingUnsupported,'This agent cannot verify the conversation file write ceiling.');
    await driver.verifyWriteCeiling(target,ceiling,binding);
  }

  private validate(id:string,driver:ConversationDriver,input:TurnInput,target:ConversationTarget,binding?:ConversationBinding,ceiling?:FixedConversationWriteCeiling){
    if(driver.validate){
      const configured=binding&&this.confirmedSettings(id,binding.id);
      return driver.validate(input,target,binding,configured,ceiling);
    }
    if(input.model!==undefined||input.effort!==undefined||input.permissionMode!==undefined){
      throw conflict('CONVERSATION_CAPABILITY_UNAVAILABLE','This agent could not verify the requested model, effort or permission.');
    }
  }

  private assertReady(id:string,target:ConversationTarget,expected:number){
    this.assertAcpBindings(id);
    this.assertVersion(id,expected);
    if(target.archived)throw conflict('CONVERSATION_ARCHIVED','Restore this conversation before sending.');
    const previous=this.lastCommand(id);
    if(previous?.recovery&&previous.recovery.release?.status!=='verified'){
      throw conflict('CONVERSATION_RECOVERY_RELEASE_REQUIRED','Confirm that the previous native writer was released before sending.');
    }
    if(this.closing||this.busyConversation(id)){
      throw blocked('The previous turn is still active or its outcome must be verified.');
    }
  }

  private snapshot(id:string,target:ConversationTarget,warning?:string,before?:number|true,receiptKey?:string,restricted=new Set<string>()):ConversationTimeline{
    const state=this.state(id)!;
    const page=before===undefined?undefined:this.historyPage(id,target,before,restricted);
    const all=restricted.size||!page?this.turns(id):undefined;
    const sensitiveAfter=new Set<string>();
    if(restricted.size&&all){
      let restrictedContext=false;
      for(const turn of all){
        if(restricted.has(turn.bindingId)){restrictedContext=true;continue;}
        if(restrictedContext)sensitiveAfter.add(turn.id);
      }
    }
    const turns=(page?.turns??all!).flatMap(turn=>{
      if(restricted.has(turn.bindingId))return [];
      if(!sensitiveAfter.has(turn.id))return [turn];
      const {id,bindingId,agentId,text,requested,status,deliveryState,source}=turn;
      return [{id,bindingId,agentId,text,requested,status,deliveryState,source,reply:''}];
    });
    const lastWeb=page?this.lastCommand(id):turns.findLast(turn=>turn.source==='web');
    const receipt=page&&receiptKey&&!turns.some(turn=>turn.clientRequestId===receiptKey)
      ?this.db.prepare('SELECT data FROM conversation_turn_records WHERE conversationId=? AND clientKey=?').get(id,receiptKey):undefined;
    const lastReceived=page?this.db.prepare(`SELECT json_extract(data,'$.agentId') AS agentId,json_extract(data,'$.bindingId') AS bindingId
      FROM conversation_turn_records WHERE conversationId=? AND json_extract(data,'$.deliveryState')='received' ORDER BY rowid DESC LIMIT 1`)
      .get(id) as {agentId:string;bindingId:string}|undefined:turns.findLast(turn=>turn.deliveryState==='received');
    const liveBindings=state.bindings.filter(binding=>!binding.retired&&binding.topicId===state.topic?.id&&!restricted.has(binding.id));
    const acpReplayGaps=restricted.size?[]:replayCoverage(state);
    const activeBinding=liveBindings.find(binding=>binding.id===state.writerId)
      ??liveBindings.find(binding=>binding.id===lastReceived?.bindingId)??liveBindings[0];
    const blockReason=restricted.size?'Some conversation sources could not be verified. Restore their connections before sending.':
      this.hasUnverifiedAcpBinding(id,state)?ownershipConflict:target.archived?'Restore this conversation before sending.':active(lastWeb)?
      lastWeb?.recovery?'Confirm that the previous native writer was released before sending.':'The previous turn is still active or its outcome must be verified.':state.topic?.closed?topicClosed:warning;
    const actions=(this.db.prepare("SELECT clientKey,signature,receipt,bindingProof,subject FROM conversation_turn_actions WHERE conversationId=? AND subject IS NOT 'write-ceiling' AND subject IS NOT 'conversation-topic' ORDER BY rowid DESC LIMIT 100")
      .all(id) as ActionRow[]).reverse().filter(row=>!row.bindingProof||state.bindings.some(binding=>bindingProof(binding)===row.bindingProof)).map(receiptOf);
    const queued=this.queuedRow(id);
    const queuedTurn:QueuedTurn|undefined=queued&&(()=>{
      const {clientRequestId,expectedTurnId,text}=JSON.parse(queued.data) as QueueTurnInput;
      return {clientRequestId,expectedTurnId,text,state:queued.status==='held'?'held':'queued'};
    })();
    return {conversationId:id,...(!restricted.size&&readSessionEvents(this.db,id)),version:this.row(id)!.version,projectId:state.projectId,canSend:!blockReason,blockReason,
      managed:this.managed(id),
      ...(restricted.size&&{restrictedSources:[...new Set(state.bindings.filter(binding=>restricted.has(binding.id)).map(binding=>binding.agentId))]}),
      ...(!restricted.size&&!target.archived&&this.queueAnchor(id,target)?.status==='running'&&{queueAvailable:true}),
      ...(queuedTurn&&!restricted.size&&{queuedTurn}),
      ...(state.topic&&{topic:state.topic}),
      writeCeiling:state.writeCeiling??'inherit',
      activeAgentId:activeBinding?.agentId??(!restricted.size?lastReceived?.agentId??target.agentId:undefined),
      ...(activeBinding&&{activeBindingId:activeBinding.id}),
      ...(acpReplayGaps.length&&{acpReplayGaps}),
      bindings:state.bindings.filter(binding=>binding.nativeSessionId&&!restricted.has(binding.id)).map(({id,agentId,nativeSessionId,account,retired,topicId})=>
        ({id,agentId,nativeSessionId,identity:account?'verified':'unknown',...(retired&&{retired}),...(topicId&&{topicId})})),
      turns,...(actions.length&&!restricted.size&&{actions}),
      ...(page&&{window:{nextCursor:page.nextCursor,positions:page.positions.filter((_position,index)=>!restricted.has(page.turns[index].bindingId)),
        confirmedSettings:restricted.size?[]:liveBindings.flatMap(binding=>{
          const settings=this.confirmedSettings(id,binding.id);
          return settings?[{bindingId:binding.id,settings}]:[];
        }),
        ...(lastWeb&&!restricted.size&&!turns.some(turn=>turn.id===lastWeb.id)&&{latestWeb:lastWeb}),
        ...(receipt&&!restricted.size&&{receipt:JSON.parse(String(receipt.data)) as ConversationTurn}),
      }}),
    };
  }

  private confirmedSettings(id:string,bindingId:string){
    const row=this.db.prepare(`SELECT data FROM conversation_turn_records WHERE conversationId=?
      AND json_extract(data,'$.bindingId')=? AND ${confirmedModel} ORDER BY rowid DESC LIMIT 1`).get(id,bindingId);
    if(!row)return;
    const turn=JSON.parse(String(row.data)) as ConversationTurn;
    return turn.configured?.model?turn.configured:turn.actual;
  }

  private historyPage(id:string,target:ConversationTarget,before:number|true,restricted:ReadonlySet<string>){
    const rows=this.db.prepare(`SELECT rowid AS position,data FROM conversation_turn_records WHERE conversationId=?
      ${before===true?'':'AND rowid<?'} ORDER BY rowid DESC LIMIT ${conversationPageSize+1}`)
      .all(...(before===true?[id]:[id,before])) as {position:number;data:string}[];
    return projectConversationRows<ConversationTurn>(rows,this.timelineEpoch,this.cursorScope(id,target,restricted));
  }

  private cursorScope(id:string,target:ConversationTarget,restricted:ReadonlySet<string>){
    return [id,target.scope,target.projectId,this.nativeBinding(id)?.account,[...restricted]];
  }

  private notificationBoundary(id:string,around:NonNullable<ConversationWindow['around']>,restricted:ReadonlySet<string>){
    const row='roundId' in around
      ?this.db.prepare("SELECT rowid AS position,json_extract(data,'$.bindingId') AS bindingId FROM conversation_turn_records WHERE conversationId=? AND id=?").get(id,around.roundId)
      :this.db.prepare(`SELECT rowid AS position,json_extract(data,'$.bindingId') AS bindingId FROM conversation_turn_records WHERE conversationId=?
        AND json_extract(data,'$.nativeSessionId')=? AND json_extract(data,'$.nativeTurnId')=? ORDER BY rowid DESC LIMIT 1`)
        .get(id,around.nativeSessionId,around.nativeTurnId);
    if(row&&typeof row.bindingId==='string'&&restricted.has(row.bindingId))throw conflict('CONVERSATION_SCOPE_CHANGED','This notification belongs to a restricted conversation source.');
    return row?Number(row.position)+1:0;
  }

  private row(id:string){return this.db.prepare('SELECT data,version FROM conversation_turn_state WHERE id=?').get(id) as StateRow|undefined;}
  private claimNative(id:string,binding:ConversationBinding){
    const {agentId,scope,nativeSessionId}=binding;
    if(!scope||!nativeSessionId)return;
    if(agentId==='codex'){
      if(!this.assertNativeOwner(id,scope,nativeSessionId)){
        this.db.prepare('INSERT INTO conversation_turn_native_owners VALUES(?,?,?)').run(scope,nativeSessionId,id);
      }
    }else if(this.drivers.get(agentId)?.uniqueNativeHandle)this.claimAcpOwner(id,agentId,scope,nativeSessionId);
  }
  restoreAcpOwner(id:string,agentId:string,scope:string,nativeSessionId:string){
    if(!this.drivers.get(agentId)?.uniqueNativeHandle)return;
    this.db.prepare(`INSERT INTO conversation_turn_foreground_owners(agentId,scope,sessionId,conversationId) VALUES(?,?,?,?)
      ON CONFLICT(agentId,scope,sessionId) DO UPDATE SET contested=1 WHERE conversationId<>excluded.conversationId`)
      .run(agentId,scope,nativeSessionId,id);
  }
  private acpOwner(agentId:string,scope:string,nativeSessionId:string){
    return this.db.prepare('SELECT conversationId,contested FROM conversation_turn_foreground_owners WHERE agentId=? AND scope=? AND sessionId=?')
      .get(agentId,scope,nativeSessionId);
  }
  reserveAcpModelProbe(agentId:string,scope:string,nativeSessionId:string){
    if(this.acpModelProbe)throw conflict('CONVERSATION_BINDING_CONFLICT',ownershipConflict);
    this.verifyAcpOwner(undefined,agentId,scope,nativeSessionId);
    this.acpModelProbe=JSON.stringify([agentId,scope,nativeSessionId]);
    return ()=>{this.acpModelProbe=undefined;};
  }
  verifyAcpOwner(id:string|undefined,agentId:string,scope:string,nativeSessionId:string){
    const owner=this.acpOwner(agentId,scope,nativeSessionId);
    if(this.acpModelProbe===JSON.stringify([agentId,scope,nativeSessionId])||(id===undefined?!!owner:!owner||owner.contested||owner.conversationId!==id))
      throw conflict('CONVERSATION_BINDING_CONFLICT',ownershipConflict);
  }
  claimAcpOwner(id:string,agentId:string,scope:string,nativeSessionId:string,fresh=false){
    if(this.acpModelProbe===JSON.stringify([agentId,scope,nativeSessionId]))throw conflict('CONVERSATION_BINDING_CONFLICT',ownershipConflict);
    const owner=this.acpOwner(agentId,scope,nativeSessionId);
    if(owner){
      if(fresh||owner.contested||owner.conversationId!==id)throw conflict('CONVERSATION_BINDING_CONFLICT',ownershipConflict);
      return;
    }
    this.db.prepare('INSERT INTO conversation_turn_foreground_owners(agentId,scope,sessionId,conversationId) VALUES(?,?,?,?)')
      .run(agentId,scope,nativeSessionId,id);
  }
  private hasUnverifiedAcpBinding(id:string,state=this.state(id)){
    return state?.bindings.some(binding=>{
      if(!binding.nativeSessionId||binding.retired||!this.drivers.get(binding.agentId)?.uniqueNativeHandle)return false;
      const owner=binding.scope&&this.acpOwner(binding.agentId,binding.scope,binding.nativeSessionId);
      return !owner||owner.contested||owner.conversationId!==id;
    })??false;
  }
  private verifyForegroundScope(binding:ConversationBinding){
    const driver=this.drivers.get(binding.agentId);
    return !!driver&&(driver.bindingCurrent?.(binding)??true);
  }
  private restrictedBindings(id:string,target:ResolvedConversationTarget){
    return new Set(this.state(id)?.bindings.filter(binding=>binding.nativeSessionId&&(
      target.restrictedNative&&binding.agentId==='codex'||binding.agentId!=='codex'&&!this.verifyForegroundScope(binding)
    )).map(binding=>binding.id));
  }
  private assertAcpBindings(id:string){
    if(this.hasUnverifiedAcpBinding(id))throw conflict('CONVERSATION_BINDING_CONFLICT',ownershipConflict);
    if(this.state(id)?.bindings.some(binding=>binding.nativeSessionId&&binding.agentId!=='codex'&&!this.verifyForegroundScope(binding)))
      throw conflict('CONVERSATION_BINDING_CHANGED','A conversation source could not verify its original binding.');
  }
  private assertNativeOwner(id:string,scope:string,nativeSessionId:string){
    const owner=this.nativeOwner(scope,nativeSessionId);
    if(owner&&owner!==id)throw conflict('CONVERSATION_BINDING_CONFLICT','This native thread already belongs to another conversation.');
    return owner;
  }
  private driver(agentId:ConversationAgent){
    const driver=this.drivers.get(agentId);
    if(!driver)throw conversationTurnError(404,'CONVERSATION_AGENT_UNAVAILABLE','No conversation driver is registered for this agent.');
    return driver;
  }
  private state(id:string){const row=this.row(id);return row?JSON.parse(row.data) as State:undefined;}
  private receivingBinding(id:string,state:State,agentId:ConversationAgent){
    if(this.lastCommand(id)?.recovery?.release?.status==='verified')return undefined;
    return state.bindings.findLast(binding=>binding.agentId===agentId&&!binding.retired&&binding.topicId===state.topic?.id);
  }
  private turn(id:string,turnId:string){
    const row=this.db.prepare('SELECT data FROM conversation_turn_records WHERE conversationId=? AND id=?').get(id,turnId);
    return row?JSON.parse(String(row.data)) as ConversationTurn:undefined;
  }
  private lastCommand(id:string){
    const row=this.db.prepare('SELECT data FROM conversation_turn_records WHERE conversationId=? AND clientKey IS NOT NULL ORDER BY rowid DESC LIMIT 1').get(id);
    return row?JSON.parse(String(row.data)) as ConversationTurn:undefined;
  }
  private turns(id:string,topicId?:string){
    const rows=topicId===undefined
      ?this.db.prepare('SELECT data FROM conversation_turn_records WHERE conversationId=? ORDER BY rowid').all(id)
      :this.db.prepare("SELECT data FROM conversation_turn_records WHERE conversationId=? AND json_extract(data,'$.topicId')=? ORDER BY rowid").all(id,topicId);
    return rows.map(row=>JSON.parse(String(row.data)) as ConversationTurn);
  }
  private touch(id:string,turn?:ConversationTurn){
    this.db.prepare('UPDATE conversation_turn_state SET version=version+1 WHERE id=?').run(id);
    if(this.onActivity)queueMicrotask(()=>this.onActivity?.(id,turn));
  }
  private saveState(id:string,state:State){this.db.prepare('UPDATE conversation_turn_state SET data=? WHERE id=?').run(JSON.stringify(state),id);}
  private saveTurn(id:string,turn:ConversationTurn){
    this.db.prepare('UPDATE conversation_turn_records SET data=? WHERE conversationId=? AND id=?').run(JSON.stringify(turn),id,turn.id);
    this.touch(id,turn);
  }
  private recordActivity(id:string,turn:ConversationTurn,evidence:ActivityEvidence){
    // Observation time belongs to Web, even when the native receipt is only found by reconciliation.
    this.db.prepare(`INSERT INTO conversation_activity VALUES(?,?,?,?,?) ON CONFLICT(conversationId) DO UPDATE SET
      turnId=excluded.turnId,agentId=excluded.agentId,observedAt=excluded.observedAt,evidence=excluded.evidence
      WHERE conversation_activity.turnId<>excluded.turnId`).run(id,turn.id,turn.agentId,Date.now(),evidence);
  }
  private transaction<T>(operation:()=>T){
    this.db.exec('BEGIN IMMEDIATE');
    try{const result=operation();this.db.exec('COMMIT');return result;}
    catch(error){this.db.exec('ROLLBACK');throw error;}
  }
  private lock<T>(id:string,operation:()=>Promise<T>,timing?:ConversationReadTiming,phase:'lock'|'recheck-lock'='lock'):Promise<T>{
    const queued=timing?.start(phase);
    const result=(this.queues.get(id)??Promise.resolve()).catch(()=>{}).then(queued?()=>{queued('ok');return operation();}:operation);
    this.queues.set(id,result);
    void result.finally(()=>{if(this.queues.get(id)===result)this.queues.delete(id);}).catch(()=>{});
    return result;
  }
}
