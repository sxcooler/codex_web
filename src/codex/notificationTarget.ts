import type {NotificationKind} from '../shared/conversation-turns.ts';
export type {NotificationKind,RoundNotification} from '../shared/conversation-turns.ts';
export type NotificationTarget={threadId?:string;conversationId?:string;turnId?:string;roundId?:string;itemId?:string;requestId?:string;kind?:NotificationKind};
const kinds=new Set(['complete','failed','approval','input']);
const conversationPattern=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const positionFields=['turnId','roundId','itemId','requestId','kind'] as const;
export const notificationQueryFields=['notification','nativeThreadId',...positionFields] as const;
export function notificationTarget(value:unknown):NotificationTarget|null{
 if(!value||typeof value!=='object')return null;const input=value as Record<string,unknown>;
 const target:NotificationTarget={};
 if(input.threadId!==undefined){
  if(typeof input.threadId!=='string'||! /^[a-zA-Z0-9-]{1,256}$/.test(input.threadId))return null;
  target.threadId=input.threadId;
 }
 if(input.conversationId!==undefined){
  if(typeof input.conversationId!=='string'||!conversationPattern.test(input.conversationId))return null;
  target.conversationId=input.conversationId.toLowerCase();
 }
 if(!target.threadId&&!target.conversationId)return null;
 for(const key of ['turnId','roundId','itemId','requestId'] as const){if(input[key]===undefined)continue;if(typeof input[key]!=='string'||! /^[a-zA-Z0-9:_-]{1,256}$/.test(input[key]))return null;target[key]=input[key];}
 if(target.roundId&&(!target.conversationId||target.threadId||target.turnId||target.itemId))return null;
 if(input.kind!==undefined){if(typeof input.kind!=='string'||!kinds.has(input.kind))return null;target.kind=input.kind as NotificationTarget['kind'];}
 return target;
}
export function routeThreadId(route:string){return /^\/sessions\/([a-zA-Z0-9-]{1,256})$/.exec(route.split(/[?#]/,1)[0])?.[1];}
export function notificationFromRoute(route:string,threadId=routeThreadId(route),conversationId?:string):NotificationTarget|null{
 const url=new URL(route,'http://notification.local'),query=url.searchParams;
 if(query.get('notification')!=='1')return null;
 const canonical=/^\/conversations\/([^/]+)$/.exec(url.pathname)?.[1];
 const id=conversationId??canonical;
 const source=id&&query.has('nativeThreadId')?query.get('nativeThreadId')!:query.has('roundId')?undefined:threadId;
 const input:Record<string,string>={...(source?{threadId:source}:{}),...(id?{conversationId:id}:{})};
 if(id&&query.has('nativeThreadId')&&!source)return null;
 for(const key of positionFields)if(query.has(key))input[key]=query.get(key)!;
 return notificationTarget(input);
}
export function setNotificationQuery(url:URL,target:NotificationTarget){
 for(const key of notificationQueryFields)url.searchParams.delete(key);
 if(!positionFields.some(key=>target[key]))return;
 url.searchParams.set('notification','1');
 if(target.conversationId&&target.threadId)url.searchParams.set('nativeThreadId',target.threadId);
 for(const key of positionFields)if(target[key])url.searchParams.set(key,target[key]);
}
export function consumedNotificationRoute(route:string,target:NotificationTarget,threadId=routeThreadId(route),conversationId?:string):string|null{
 const current=notificationFromRoute(route,threadId,conversationId);if(!current||current.threadId!==target.threadId||target.conversationId&&current.conversationId!==target.conversationId||positionFields.some(key=>current[key]!==target[key]))return null;
 const url=new URL(route,'http://notification.local');for(const key of notificationQueryFields)url.searchParams.delete(key);
 return url.pathname+url.search+url.hash;
}
