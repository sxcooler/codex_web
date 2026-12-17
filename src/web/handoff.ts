import {api,type Json} from './api.ts';
import {conversationTransport,nativeDraftKey} from './conversationIdentity.ts';
const operations=new Map<string,Promise<Json>>();
const written=new Set<string>();
function enqueue(id:string,work:()=>Promise<Json>):Promise<Json>{
  const previous=operations.get(id);
  const pending=(previous??Promise.resolve()).catch(()=>{}).then(work);
  operations.set(id,pending);
  void pending.finally(()=>{if(operations.get(id)===pending)operations.delete(id);}).catch(()=>{});
  return pending;
}
export function markSessionWrite(id:string,conversationId?:string){written.add(nativeDraftKey(id,conversationId));}
export function clearSessionWrite(id:string,conversationId?:string){written.delete(nativeDraftKey(id,conversationId));}
export function adoptSessionWrite(id:string,conversationId:string){
  const key=nativeDraftKey(id,conversationId);
  if(written.delete(id))written.add(key);
  const operation=operations.get(id);
  if(operation&&!operations.has(key))void enqueue(key,()=>operation).catch(()=>{});
}
export function releaseOnLeave(id:string,force=false,conversationId?:string):Promise<Json>{
  const key=nativeDraftKey(id,conversationId);
  if(!force&&!written.has(key))return Promise.resolve({});
  written.delete(key);
  const scoped=conversationTransport({source:'native',sourceId:id,conversationId}).api;
  return enqueue(key,()=>scoped('/sessions/'+id+'/release-on-leave',{},AbortSignal.timeout(30_000)));
}
export function writeSession(id:string,work:()=>Promise<Json>,conversationId?:string,request=api){
  markSessionWrite(id,conversationId);
  return enqueue(nativeDraftKey(id,conversationId),async()=>{await request('/sessions/'+id+'/cancel-release',{},AbortSignal.timeout(30_000));return work();});
}
