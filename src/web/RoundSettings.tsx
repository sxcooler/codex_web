import type {ConversationTurnSettings as RecordedSettings} from '../harness.ts';
import type {MessageKey,Translator} from './i18n/messages.ts';
import type {TurnSettings} from './TurnOptions.tsx';
import './RoundSettings.css';

const modes:Record<string,MessageKey>={auto:'agents.permissions.auto','accept-edits':'agents.permissions.edits',ask:'session.permission.ask','auto-review':'session.permission.auto','full-access':'session.permission.full',custom:'session.permission.custom',prompt:'round.perItem',native:'agents.permissions.inherit'};
const scopes:Record<NonNullable<RecordedSettings['writeScope']>,MessageKey>={unknown:'round.scopeUnknown','read-only':'round.scopeReadOnly',workspace:'round.scopeWorkspace',full:'round.scopeFull'};
const approvals:Record<NonNullable<RecordedSettings['approval']>,MessageKey>={'per-item':'round.perItem','auto-review':'round.autoReview',none:'round.noApproval'};

export function permissionModeLabel(t:Translator,id?:string){
  return id&&modes[id]?t(modes[id]):id??t('round.unverified');
}

export const writeScopeLabel=(t:Translator,scope?:RecordedSettings['writeScope'])=>t(scopes[scope??'unknown']);
export const approvalLabel=(t:Translator,mode?:RecordedSettings['approval'])=>mode?t(approvals[mode]):t('round.unverified');

export function permissionSummary(t:Translator,policy?:{approval?:RecordedSettings['approval'];writeScope?:RecordedSettings['writeScope']}){
  return [policy?.approval?approvalLabel(t,policy.approval):null,writeScopeLabel(t,policy?.writeScope)].filter(Boolean).join(' · ');
}

export function settingSummary(t:Translator,settings?:TurnSettings){
  return [settings?.model,settings?.effort===''?t('agents.modelDefaultEffort'):settings?.effort,settings?.permissionMode?permissionModeLabel(t,settings.permissionMode):null].filter(Boolean).join(' · ')||t('round.unverified');
}
