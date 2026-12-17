import {api,authenticationVersion} from './api.ts';
import {routeThreadId} from '../codex/notificationTarget.ts';

type Source='native'|'editor';
export type ConversationDestination={source:Source;sourceId:string;conversationId?:string};
export type ConversationBinding=ConversationDestination&{conversationId:string;agentId:string;conversationUrl:string;legacyUrl:string;managed?:boolean;aliasUrl?:string};
export type RestrictedConversation={conversationId:string;restrictedSources:string[]};

const sourceIdPattern=/^[a-z0-9-]{1,256}$/i;
const canonicalPathPattern=/^\/conversations\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;
export const canonicalConversationId=(path:string)=>canonicalPathPattern.exec(path)?.[1].toLowerCase();
export const agentConversationId=(path:string)=>/^\/agent-conversations\/([a-z0-9-]{1,256})$/i.exec(path)?.[1];
const legacyPath=({source,sourceId}:ConversationDestination)=>`/${source==='native'?'sessions':'agent-conversations'}/${encodeURIComponent(sourceId)}`;
export const legacyDestination=(path:string):ConversationDestination|undefined=>{
  const nativeId=routeThreadId(path),editorId=agentConversationId(path);
  return nativeId?{source:'native',sourceId:nativeId}:editorId?{source:'editor',sourceId:editorId}:undefined;
};
export const sameSource=(left:ConversationDestination|undefined,right:ConversationDestination|undefined)=>!!left&&!!right&&left.source===right.source&&left.sourceId===right.sourceId;
export const conversationKey=(target:ConversationDestination)=>nativeDraftKey(target.source==='native'?target.sourceId:'agent:'+target.sourceId,target.conversationId);
export const nativeDraftKey=(id:string,conversationId?:string)=>conversationId?'web:'+conversationId:id;
export const preferredConversationUrl=(value:{conversationId?:unknown;canonicalUrl?:unknown},fallback:string)=>
  typeof value.canonicalUrl==='string'&&canonicalConversationId(value.canonicalUrl)&&canonicalConversationId(value.canonicalUrl)===value.conversationId?value.canonicalUrl:fallback;

export function conversationBinding(value:unknown,path:string):ConversationBinding|undefined{
  if(!value||typeof value!=='object')return;
  const binding=value as Partial<ConversationBinding>;
  const id=typeof binding.conversationUrl==='string'?canonicalConversationId(binding.conversationUrl):undefined;
  if(!id||binding.conversationId!==id||
     (binding.source!=='native'&&binding.source!=='editor')||
     typeof binding.sourceId!=='string'||!sourceIdPattern.test(binding.sourceId)||
     typeof binding.agentId!=='string'||!binding.agentId||
     binding.legacyUrl!==legacyPath({source:binding.source,sourceId:binding.sourceId}))return;
  if(path!==binding.legacyUrl&&canonicalConversationId(path)?.toLowerCase()!==id.toLowerCase()&&
    !(binding.managed===true&&binding.aliasUrl===path&&(legacyDestination(path)||canonicalConversationId(path))))return;
  return binding as ConversationBinding;
}

export function restrictedConversation(value:unknown,path:string):RestrictedConversation|undefined{
  if(!value||typeof value!=='object')return;
  const entry=value as Partial<RestrictedConversation>&{conversationUrl?:unknown;managed?:unknown;source?:unknown;sourceId?:unknown};
  const id=canonicalConversationId(path);
  if(id&&entry.managed===true&&entry.conversationId===id&&entry.conversationUrl==='/conversations/'+id&&
    !entry.source&&!entry.sourceId&&Array.isArray(entry.restrictedSources)&&entry.restrictedSources.length&&
    entry.restrictedSources.every(source=>typeof source==='string'&&source.length>0))
    return {conversationId:id,restrictedSources:entry.restrictedSources};
}

export function conversationTransport(target?:ConversationDestination,authentication=authenticationVersion()){
  const conversationId=target?.conversationId,prefix=target&&legacyPath(target);
  const matches=(path:string)=>!!prefix&&(path===prefix||path.startsWith(prefix+'/')||path.startsWith(prefix+'?'));
  return {
    target,
    api:conversationId?((path,payload,signal,readMode,_scope,options)=>{
      if(authentication!==authenticationVersion())return Promise.reject(new DOMException('Authentication changed','AbortError'));
      return api(path,payload,signal,readMode,matches(path)?conversationId:undefined,options);
    }) as typeof api:api,
    url:(url:string)=>{
      if(!conversationId||!url||url.startsWith('#'))return url;
      const local=location.origin;
      let parsed:URL;
      try{parsed=new URL(url,local);}catch{return url;}
      if(parsed.origin!==local||!parsed.pathname.startsWith('/api/')||!matches(parsed.pathname.slice(4)))return url;
      parsed.searchParams.set('webConversation',conversationId);
      return url.startsWith('/')?parsed.pathname+parsed.search+parsed.hash:parsed.href;
    },
  };
}
