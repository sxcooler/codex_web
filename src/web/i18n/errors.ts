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
  const value=error as {i18n?:LocalizedMessage;data?:{code?:string;nativeReason?:unknown};code?:string;message?:unknown};
  if(value.i18n&&typeof value.i18n.key==='string'&&Array.isArray(value.i18n.args))return (t as (key:string,...args:unknown[])=>string)(value.i18n.key,...value.i18n.args);
  const code=value.data?.code??value.code??'',key=Object.hasOwn(codes,code)?codes[code]:undefined;
  if(code==='RUNTIME_TURN_REJECTED'&&value.data?.nativeReason==='inputTooLarge')return t('error.thread.inputTooLarge');
  if(key)return (t as (key:string)=>string)(key);
  if(typeof value.message==='string')return value.message;
 }
 return typeof error==='string'?error:t('common.unknownError');
}
