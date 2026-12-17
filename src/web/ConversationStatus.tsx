import type {RefObject} from 'react';
import type {ConversationTurn} from '../harness.ts';
import {conversationStatus,executionLabel} from './conversationStatus.ts';
import {findRoundTarget,focusRoundTarget} from './roundTarget.ts';
import {useLocale} from './i18n/LocaleProvider.tsx';
import type {ConversationRounds} from './useConversationRounds.ts';
import './ConversationStatus.css';

const modelLabels={routed:'round.header.modelRouted',reported:'round.header.modelReported',configured:'round.header.modelConfigured'} as const;

export function ConversationStatusHeader({rounds,timeline,onLocate,legacyTurnId}:{
  rounds:ConversationRounds;timeline:RefObject<HTMLDivElement|null>;onLocate:()=>void;
  legacyTurnId?:(turn:ConversationTurn)=>string|undefined;
}){
  const {t}=useLocale();
  const receipt=conversationStatus(rounds.timeline,!!rounds.readError);
  const label=t(executionLabel(receipt.state,receipt.agentId));
  const agent=rounds.agents?.find(agent=>agent.id===receipt.agentId)?.label??receipt.agentId;
  const status=agent?`${receipt.confirmed||receipt.requestId||receipt.state==='running'?agent:t('round.header.target',agent)} · ${label}`:label;
  const model=receipt.model&&t(modelLabels[receipt.model.evidence],[receipt.model.name,receipt.model.effort].filter(Boolean).join(' · '));
  const title=[status,model].filter(Boolean).join(' · ');
  const contents=<><span className="conversation-status-label">{status}</span>{model?<span className="conversation-status-model">{model}</span>:null}</>;
  const turn=receipt.turn;
  if(!turn)return <span className="conversation-status" data-state={receipt.state} role="status" aria-busy={rounds.refreshing}>{contents}</span>;

  const locate=()=>{
    const fallback=legacyTurnId?.(turn);
    const target=findRoundTarget(timeline.current,turn.id,receipt.requestId)
      ??(fallback?findRoundTarget(timeline.current,fallback,receipt.requestId):undefined);
    if(!target)return;
    onLocate();
    focusRoundTarget(target);
  };
  return <>
    <span className="sr-only" role="status" aria-atomic="true">{title}</span>
    <button type="button" className="conversation-status" data-state={receipt.state} title={title}
      aria-label={t(receipt.requestId?'round.header.locateRequest':'round.header.locateTurn',title)}
      aria-busy={rounds.refreshing} onClick={locate}>{contents}</button>
  </>;
}
