import type {ExtensionReadError,ExtensionReadErrorCode,ExtensionSection,ExtensionItem,ExtensionSource} from './extensions.ts';

export function extensionMembershipComplete(sources:ExtensionSource[],kind:ExtensionItem['kind']){
 const required=kind==='plugin'?['plugins','plugin-directories']:kind==='skill'?['skills','skill-directories']:kind==='app'?['apps']:['mcp'];
 return required.every(id=>sources.some(source=>source.id===id&&source.status==='ok'));
}
export function mergeExtensionItems(previous:ExtensionItem[],incoming:ExtensionItem[],sources:ExtensionSource[],owned:(item:ExtensionItem)=>boolean){
 const items=previous.filter(item=>!owned(item)||!extensionMembershipComplete(sources,item.kind)).map(item=>owned(item)?{...item,stale:true,writable:false,policyWritable:false}:item);
 for(const entry of incoming){
  const primary=entry.kind==='plugin'?'plugins':entry.kind==='skill'?'skills':entry.kind==='app'?'apps':sources.some(source=>source.id==='mcp'&&source.status==='ok')?'mcp':'mcp-definitions';
  const stale=entry.stale===true||!sources.some(source=>source.id===primary&&source.status==='ok');
  const index=items.findIndex(item=>item.key===entry.key),earlier=previous.find(item=>item.key===entry.key),next={...earlier,...entry,stale,...(stale?{writable:false,policyWritable:false}:{}),...(entry.config===undefined&&earlier?.config?{config:earlier.config}:{})};if(index>=0)items[index]=next;else items.push(next);
 }
 return items;
}
export function mergeExtensionSources(previous:ExtensionSource[],incoming:ExtensionSource[]){
 const sources=incoming.map(source=>{
  const kind=source.id==='plugins'?'plugin':source.id==='skills'?'skill':null;
  if(source.status==='ok'&&(!kind||extensionMembershipComplete(incoming,kind)))return source;
  const lastSuccessAt=previous.find(old=>old.id===source.id)?.lastSuccessAt;
  const {lastSuccessAt:ignored,...rest}=source;return {...rest,...(lastSuccessAt===undefined?{}:{lastSuccessAt})};
 });
 for(const source of previous)if(!incoming.some(next=>next.id===source.id))sources.push({...source,status:'notLoaded',count:null,reason:null});
 return sources;
}

export type ExtensionReadContext={epoch:string;home:string;cwd:string;authRevision:number;configGeneration:number};
export type ExtensionCachePolicy={ttlMs:number;maxAgeMs:number};
export type ExtensionCached<T>={data:T;fetchedAt:number;lastSuccessAt:number|null;stale:boolean;error?:ExtensionReadError};
type Entry={context:string;key:string;data?:unknown;hasData:boolean;successAt:number|null;attemptAt:number;dataAt:number;complete:boolean;error?:ExtensionReadError;pending?:Promise<ExtensionCached<any>>;forced?:boolean;queued?:Promise<ExtensionCached<any>>;invalidated:boolean};
const codes=new Set<ExtensionReadErrorCode>(['UPSTREAM_CHALLENGE','UPSTREAM_FORBIDDEN','UNAUTHENTICATED','UNSUPPORTED','TIMEOUT','INVALID_RESPONSE','CATALOG_LIMIT','UNAVAILABLE']);
const contextChanged=()=>Object.assign(new Error('原生上下文已变化，请重新读取。'),{code:'EXTENSION_CONTEXT_CHANGED',statusCode:503});
function safeError(value:any):ExtensionReadError{return {code:codes.has(value?.code)?value.code:'UNAVAILABLE',...(Number.isSafeInteger(value?.rpcCode)?{rpcCode:value.rpcCode}:{}),...(Number.isInteger(value?.httpStatus)&&value.httpStatus>=100&&value.httpStatus<=599?{httpStatus:value.httpStatus}:{})};}

export class ExtensionCatalogCache {
 private entries=new Map<string,Entry>();
 private contexts=new Map<string,true>();
 private now:()=>number;
 private maxContexts:number;
 private maxSearchPages:number;
 constructor(options:{now?:()=>number;maxContexts?:number;maxSearchPages?:number}={}){this.now=options.now??Date.now;this.maxContexts=options.maxContexts??32;this.maxSearchPages=options.maxSearchPages??64;}
 private id(context:ExtensionReadContext){return JSON.stringify([context.epoch,context.home,context.cwd,context.authRevision,context.configGeneration]);}
 private touch(context:string,key:string,entry:Entry){
  this.contexts.delete(context);this.contexts.set(context,true);this.entries.delete(key);this.entries.set(key,entry);
  while(this.contexts.size>this.maxContexts){const oldest=this.contexts.keys().next().value!;this.contexts.delete(oldest);for(const [id,item]of this.entries)if(item.context===oldest)this.entries.delete(id);}
  const pages=[...this.entries].filter(([,item])=>item.key.startsWith('search:'));
  for(let i=0;i<pages.length-this.maxSearchPages;i++)this.entries.delete(pages[i][0]);
 }
 private result<T>(entry:Entry,stale:boolean):ExtensionCached<T>{return {data:entry.data as T,fetchedAt:entry.attemptAt,lastSuccessAt:entry.successAt,stale,...(entry.error?{error:entry.error}:{})};}
 seed<T>(context:ExtensionReadContext,key:string,value:ExtensionCached<T>){
  if(value.error)return;
  const ctx=this.id(context),id=JSON.stringify([ctx,key]);if(this.entries.has(id))return;
  this.touch(ctx,id,{context:ctx,key,data:value.data,hasData:true,successAt:value.lastSuccessAt,attemptAt:value.fetchedAt,dataAt:value.fetchedAt,complete:!value.stale,invalidated:false});
 }
 async read<T>(context:ExtensionReadContext,key:string,policy:ExtensionCachePolicy,load:()=>Promise<T>,refresh=false,reconcile?:(previous:T|undefined,incoming:T)=>{data:T;complete:boolean}):Promise<ExtensionCached<T>>{
  const ctx=this.id(context),id=JSON.stringify([ctx,key]),now=this.now();let entry=this.entries.get(id);
  if(!entry){entry={context:ctx,key,hasData:false,successAt:null,attemptAt:0,dataAt:0,complete:false,invalidated:false};}
  this.touch(ctx,id,entry);
  if(entry.pending){
   if(!refresh||entry.forced)return entry.pending;
   const current=entry;
   if(!current.queued)current.queued=entry.pending.then(()=>{},()=>{}).then(()=>{if(current.invalidated)throw contextChanged();return this.read(context,key,policy,load,true,reconcile);}).finally(()=>{current.queued=undefined;});
   return current.queued;
  }
  const age=now-(entry.successAt??entry.dataAt),usable=entry.hasData&&age<=policy.maxAgeMs;
  if(!refresh&&entry.error&&now-entry.attemptAt<5000){if(usable)return this.result<T>(entry,true);throw Object.assign(new Error('扩展来源暂时不可用。'),entry.error,{statusCode:503});}
  if(!refresh&&usable&&!entry.error&&now-entry.attemptAt<policy.ttlMs)return this.result<T>(entry,!entry.complete);
  const current=entry;
  current.forced=refresh;
  current.pending=Promise.resolve().then(()=>{if(current.invalidated)throw contextChanged();return load();}).then(data=>{
   if(current.invalidated)throw contextChanged();
   const next=reconcile?reconcile(current.hasData?current.data as T:undefined,data):{data,complete:true};
   current.data=next.data;current.hasData=true;current.complete=next.complete;current.attemptAt=this.now();current.dataAt=current.attemptAt;if(next.complete)current.successAt=current.attemptAt;current.error=undefined;
   return this.result<T>(current,!next.complete);
  },error=>{
   if(current.invalidated)throw contextChanged();
   current.attemptAt=this.now();current.error=safeError(error);
   if(current.hasData&&current.attemptAt-(current.successAt??current.dataAt)<=policy.maxAgeMs)return this.result<T>(current,true);
   current.hasData=false;current.data=undefined;
   throw Object.assign(new Error('扩展来源暂时不可用。'),current.error,{statusCode:503});
  }).finally(()=>{current.pending=undefined;});
  return current.pending;
 }
 invalidate(context?:ExtensionReadContext,namespaces?:Array<ExtensionSection|'search'>){
  const ctx=context?this.id(context):null;
  for(const [id,entry]of this.entries){if((ctx===null||entry.context===ctx)&&(!namespaces||namespaces.some(n=>entry.key===n||entry.key.startsWith(n+':')))){entry.invalidated=true;this.entries.delete(id);}}
  if(!namespaces){if(ctx===null)this.contexts.clear();else this.contexts.delete(ctx);}
 }
}
