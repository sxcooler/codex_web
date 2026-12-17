import {msg} from './i18n/messages.ts';
import {beginSharedRead} from './sharedReads.ts';
export type Json=Record<string,any>;
let token='',authenticationGeneration=0;
export const setCsrfToken=(value:string)=>{token=value;};
export const invalidateAuthentication=()=>{++authenticationGeneration;};
export const authenticationVersion=()=>authenticationGeneration;
export type ReadMode='foreground'|'passive';
export const notModified=Symbol('notModified');
type ApiOptions={etag?:string;received?:(etag:string|undefined)=>void;timelineWindow?:true};
export async function api(path:string,payload?:unknown,signal?:AbortSignal,readMode:ReadMode='foreground',webConversation?:string,conditional?:ApiOptions):Promise<any>{
  const generation=authenticationGeneration;
  const finishRead=payload===undefined?beginSharedRead(path,generation):undefined;
  let response:Response|undefined,data:any;
  try{
    // A pending cached catalog GET can otherwise hold its replacement behind the old response.
    const headers:Record<string,string>={};
    if(webConversation)headers['X-Web-Conversation']=webConversation;
    if(conditional?.etag)headers['If-None-Match']=conditional.etag;
    if(conditional?.timelineWindow)headers['X-Codex-Timeline-Window']='latest';
    if(payload===undefined&&readMode==='passive')headers['X-Codex-Read-Mode']='passive';
    if(payload!==undefined){
      headers['x-csrf-token']=token;
      if(!(payload instanceof FormData))headers['content-type']='application/json';
    }
    response=await fetch('/api'+path,{credentials:'same-origin',signal,headers,...(payload===undefined?{
      ...(['/project-catalog','/projects','/last-task-settings'].includes(path)||path.startsWith('/harness/v1/')||path.startsWith('/agents')||path.startsWith('/agent-conversations')||path.startsWith('/conversation')||webConversation?{cache:'no-store' as const}:{}),
    }:{method:'POST',body:payload instanceof FormData?payload:JSON.stringify(payload)})});
    if(response.status===401&&generation===authenticationGeneration&&!signal?.aborted&&(path==='/auth/renew'||!path.startsWith('/auth/')))window.dispatchEvent(new Event('auth-lost'));
    if(response.status===204)return;
    if(response.status!==304||!conditional?.etag){
      data=await response.json();
      const emptyPreview=data===null&&/^\/conversations\/[^/]+\/handoff\/preview$/.test(path);
      if(!emptyPreview&&(data===null||typeof data!=='object'||Array.isArray(data)))throw new Error('Invalid JSON response object');
    }
  }catch(error){
    if(signal?.aborted&&signal.reason?.name==='TimeoutError')throw Object.assign(new Error(payload===undefined?'读取超时，未能在限定时间内取得完整响应，请重试。':'等待服务器响应超时，提交结果待核实。请先核对历史，不要重复发送。'),{i18n:msg(payload===undefined?'api.read.timeout':'api.submit.timeout')});
    if(signal?.aborted)throw error;
    if(response)throw Object.assign(new Error(`服务器响应不完整或不是有效的 JSON${response.ok?'':` (${response.status})`}。`+(payload===undefined?'请重新同步；若持续失败，请检查服务状态。':'提交结果待核实。请先核对历史，不要重复发送。')),{...(response.ok?{}:{status:response.status}),i18n:msg(payload===undefined?'api.read.invalidJson':'api.submit.invalidJson',response.ok?'':` (${response.status})`)});
    throw Object.assign(new Error(payload===undefined?'无法连接服务器，请检查网络并确认开发机和服务在线。':'连接中断，提交结果待核实。请先核对历史，不要重复发送。'),{i18n:msg(payload===undefined?'api.read.disconnected':'api.submit.disconnected')});
  }finally{
    finishRead?.(response?.ok&&data&&!data.stale&&!data.deferred&&!data.pending&&generation===authenticationGeneration&&!signal?.aborted?response.headers:undefined);
  }
  if(conditional&&generation!==authenticationGeneration)throw new DOMException('Authentication changed','AbortError');
  if(response.status===304&&conditional?.etag)return notModified;
  if(!response.ok)throw Object.assign(new Error(typeof data.error==='string'?data.error:`请求失败 (${response.status})`),{data,status:response.status,...(typeof data.error==='string'?{}:{i18n:msg('api.http.failed',response.status)})});
  if((finishRead||webConversation||path==='/auth/session')&&generation!==authenticationGeneration)throw new DOMException('Authentication changed','AbortError');
  if(generation===authenticationGeneration&&['/auth/login','/auth/logout','/auth/password'].includes(path))invalidateAuthentication();
  conditional?.received?.(response.headers.get('etag')??undefined);
  return data;
}
