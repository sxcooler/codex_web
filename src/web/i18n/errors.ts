import {createTranslator,type MessageKey} from './messages.ts';
import type {Locale,LocalizedMessage} from './types.ts';
const codes:Record<string,MessageKey>={
 AUTH_INVALID_CREDENTIALS:'error.auth.invalid',AUTH_REQUIRED:'error.auth.required',AUTH_RATE_LIMITED:'error.auth.rateLimited',AUTH_PASSWORD_BUSY:'error.auth.busy',
 REQUEST_FORBIDDEN:'error.request.forbidden',REQUEST_VALIDATION_FAILED:'error.request.invalid',ROUTE_NOT_FOUND:'error.route.missing',INTERNAL_ERROR:'error.internal',
 RUNTIME_THREAD_BUSY:'error.thread.busy',
 RUNTIME_ABORT_CONFLICT:'error.thread.abortConflict',
 RUNTIME_TURN_REJECTED:'error.thread.turnRejected',
 RUNTIME_EXIT_UNCONFIRMED:'error.runtime.exitPending',
 RUNTIME_CLEANUP_PENDING:'error.runtime.cleanupPending',
 RUNTIME_UPDATING:'error.runtime.updating',
 HANDOFF_REQUIRED_CONTENT_TOO_LARGE:'round.budgetExceeded',
 CONVERSATION_MEMORY_PROPOSAL_UNAVAILABLE:'memory.proposalUnavailable',
 CONVERSATION_MEMORY_PROPOSAL_TOO_LARGE:'memory.proposalTooLarge',
 HANDOFF_ATTACHMENT_CONFIRMATION_REQUIRED:'round.sourceAttachmentReview',
 HANDOFF_ATTACHMENT_DEPENDENCY_MISSING:'round.attachmentNeeded',
 HANDOFF_DEPENDENCY_MISSING:'round.sourceNeeded',
 CONVERSATION_MODEL_IMAGE_UNSUPPORTED:'round.chooseImageModel',
 HANDOFF_SELECTION_INVALID:'round.scopeInvalid',
 HANDOFF_DIGEST_REQUIRED:'round.scopeChanged',
 HANDOFF_SELECTION_CHANGED:'round.scopeChanged',
 HANDOFF_ACP_REPLAY_CONFIRMATION_REQUIRED:'round.acpReplayConfirmationRequired',
 CONVERSATION_RECOVERY_NOT_UNKNOWN:'round.recoveryUnavailable',
 CONVERSATION_RECOVERY_STOP_REQUIRED:'round.recoveryUnavailable',
 CONVERSATION_RECOVERY_RELEASE_REQUIRED:'round.waitingRelease',
 CONVERSATION_WRITE_CEILING_UNSUPPORTED:'round.ceilingUnsupported',
 CONVERSATION_TOPIC_CLOSED:'round.topicClosed',
 CONVERSATION_TOPIC_TEXT_INVALID:'round.topicTextInvalid',
 CONVERSATION_REQUIREMENT_SOURCE_INVALID:'round.requirementSourceInvalid',
 CONVERSATION_REQUIREMENT_TEXT_INVALID:'round.requirementTextInvalid',
 CONVERSATION_MODEL_RESELECT:'agents.modelReselect',
 CONVERSATION_EFFORT_RESELECT:'agents.effortReselect',
 ACCOUNT_IDENTITY_UNVERIFIED:'account.identity.unverified',
 ACCOUNT_RESET_NOT_STARTED:'account.reset.notStarted',
 ACCOUNT_USAGE_UNAVAILABLE:'account.update.unavailable',
 ACCOUNT_USAGE_TIMEOUT:'account.update.timeout',
 RUNTIME_INVALID_MODEL:'session.models.invalid',
 RUNTIME_INVALID_EFFORT:'session.models.invalidEffort',
 RUNTIME_MODEL_INPUT_UNSUPPORTED:'session.models.imagesUnsupported',
 RUNTIME_MODEL_UNVERIFIED:'session.models.unverified',
 RUNTIME_MODEL_PROVIDER_RESTART:'session.models.providerChanged',
};
export function formatDisplayError(error:unknown,locale:Locale):string{
 const t=createTranslator(locale);
 if(error&&typeof error==='object'){
  const value=error as {i18n?:LocalizedMessage;data?:{code?:string;nativeReason?:unknown;partial?:{handoffBudget?:{requiredBytes:number;limitBytes:number}}};code?:string;message?:unknown};
  if(value.i18n&&typeof value.i18n.key==='string'&&Array.isArray(value.i18n.args))return (t as (key:string,...args:unknown[])=>string)(value.i18n.key,...value.i18n.args);
  const code=value.data?.code??value.code??'',key=Object.hasOwn(codes,code)?codes[code]:undefined;
  const budget=value.data?.partial?.handoffBudget;
  if(code==='HANDOFF_REQUIRED_CONTENT_TOO_LARGE'&&budget&&Number.isFinite(budget.requiredBytes)&&Number.isFinite(budget.limitBytes))
    return t('round.budgetTotals',budget.requiredBytes,budget.limitBytes)+' '+t('round.budgetExceeded');
  if(code==='RUNTIME_TURN_REJECTED'&&value.data?.nativeReason==='inputTooLarge')return t('error.thread.inputTooLarge');
  if(key)return (t as (key:string)=>string)(key);
  if(typeof value.message==='string')return value.message;
 }
 return typeof error==='string'?error:t('common.unknownError');
}
