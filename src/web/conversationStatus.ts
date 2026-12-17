import type {AgentChatTurn,ConversationTimeline,ConversationTurn} from '../harness.ts';
import type {MessageKey} from './i18n/messages.ts';

type ModelReceipt={name:string;evidence:'routed'|'reported'|'configured';effort?:string};

function modelReceipt({routedModel,actual,configured}:ConversationTurn):ModelReceipt|undefined{
  if(routedModel)return {name:routedModel,evidence:'routed',effort:actual?.model===routedModel?actual.effort:undefined};
  if(actual?.model)return {name:actual.model,evidence:'reported',effort:actual.effort};
  if(configured?.model)return {name:configured.model,evidence:'configured',effort:configured.effort};
}

export type ConversationStatus={
  state:'checking'|'unavailable'|'empty'|'approval'|'input'|'not-sent'|'connecting'|ConversationTurn['status'];
  turn?:ConversationTurn;agentId?:string;confirmed?:boolean;requestId?:string;model?:ModelReceipt;
};

type ExecutionTurn=Pick<ConversationTurn,'status'|'reply'|'pending'|'permission'|'permissionHistory'|'toolSteps'> & Pick<AgentChatTurn,'tools'>;

export function executionRequest(turn:ExecutionTurn){
  if(turn.status==='running')return turn.pending?.[0]??(turn.permission&&{id:turn.permission.id,kind:'approval' as const});
}

export function executionState(turn:ExecutionTurn,agentId?:string,confirmed=true):ConversationStatus['state']{
  const request=executionRequest(turn);
  if(request)return request.kind;
  if(agentId==='antigravity'){
    if(turn.status==='preparing'||turn.status==='dispatching')return 'connecting';
    if(turn.status==='running'&&!turn.reply&&!turn.toolSteps?.length&&!turn.tools?.length&&!turn.permissionHistory?.length)return 'connecting';
  }else if(turn.status==='running'&&!confirmed)return 'unknown';
  return turn.status;
}

const stateLabels:Record<ConversationStatus['state'],MessageKey>={
  checking:'round.header.checking',unavailable:'round.header.unavailable',empty:'round.header.empty',
  approval:'session.phase.approval',input:'session.phase.input','not-sent':'round.notSent',
  preparing:'round.preparing',dispatching:'round.dispatching',connecting:'agents.connecting',running:'agents.running',completed:'round.completed',
  failed:'agents.failed',cancelled:'agents.cancelled',unknown:'agents.unknown',
};

export function executionLabel(state:ConversationStatus['state'],agentId?:string):MessageKey{
  if(agentId==='antigravity'){
    if(state==='running')return 'agents.executionRunning';
    if(state==='unknown')return 'agents.executionUnknown';
  }
  return stateLabels[state];
}

export function conversationStatus(timeline?:ConversationTimeline,unavailable=false):ConversationStatus{
  const turn=timeline?.turns.at(-1);
  if(unavailable)return {state:'unavailable',turn};
  if(!timeline)return {state:'checking'};
  if(!turn)return {state:'empty'};

  const confirmed=turn.deliveryState==='received';
  const request=executionRequest(turn);
  const state=turn.deliveryState==='not-sent'?'not-sent':executionState(turn,turn.agentId,confirmed);
  return {state,turn,agentId:turn.agentId,confirmed,requestId:request?.id,model:confirmed?modelReceipt(turn):undefined};
}
