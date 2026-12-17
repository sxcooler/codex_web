import type { TurnSettings } from './TurnOptions.tsx';
import type { Attachment } from './Attachments.tsx';
import type {UiText} from './i18n/types.ts';
import type {Json} from './api.ts';
import {turnNotStartedErrors} from '../codex/runtime-errors.ts';
export function projectCreationNotStarted(error:{data?:{code?:string;dispatch?:string}}):boolean{
  return error.data?.code==='RUNTIME_PROJECT_SYNC_FAILED'&&error.data.dispatch==='not-started';
}
export function submissionUnknown(error:{status?:number;data?:{code?:string;dispatch?:string};i18n?:{key?:string}}):boolean{
  const code=error.data?.code??'';
  if(code==='RUNTIME_RESULT_UNKNOWN'||error.i18n?.key==='api.submit.invalidJson')return true;
  return (!error.status||error.status>=500)&&!turnNotStartedErrors.has(code)&&!projectCreationNotStarted(error);
}
export type Outgoing = { id:string; text:string; settings:TurnSettings; attachments:Attachment[]; expectedTurnId?:string; position?:{turnId?:string;itemId?:string;followingIds?:string[]}; status:'sending'|'accepted'|'failed'|'unknown'; historyChecked?:boolean; error?:UiText };
export const needsHistoryCheck=(message:Outgoing)=>message.status==='unknown'&&!message.historyChecked;
export function holdUnconfirmedAttachments(draft:Attachment[],submitted:Attachment[]=draft):Attachment[]{
  const ids=new Set(submitted.map(file=>file.uploadId));
  return draft.map(file=>file.uploadId&&ids.has(file.uploadId)?{...file,status:'unconfirmed'}:file);
}
export function reconcileMessages(messages:Outgoing[],items:Array<{type?:string;clientId?:string|null}>):Outgoing[]{
  const confirmed=new Set(items.filter(item=>item.type==='userMessage'&&item.clientId).map(item=>item.clientId));
  const remaining=messages.filter(message=>!confirmed.has(message.id));
  return remaining.length===messages.length?messages:remaining;
}
export function appendOutgoing(messages:Outgoing[],message:Outgoing,turns:Json[]):Outgoing[]{
  const last=turns.at(-1),position={turnId:last?.id,itemId:last?.items?.at(-1)?.id};
  return [...messages.map(previous=>({...previous,position:{...(previous.position??position),followingIds:[...previous.position?.followingIds??[],message.id]}})),{...message,position}];
}
export function mergeOutgoing(turns:Json[],messages:Outgoing[]):Array<{turn:Json;message?:never}|{turn?:never;message:Outgoing}>{
  if(!messages.length)return turns.map(turn=>({turn}));
  const itemSlots=new Map<string,number>(),turnSlots=new Map<string,number>(),clientSlots=new Map<string,number>(),starts:number[]=[];
  let end=0;
  for(const turn of turns){
    starts.push(end);
    for(const [index,item] of (turn.items??[]).entries()){
      if(item.id)itemSlots.set(JSON.stringify([turn.id,item.id]),end+index+1);
      if(item.type==='userMessage'&&item.clientId)clientSlots.set(item.clientId,end+index);
    }
    end+=(turn.items??[]).length;turnSlots.set(turn.id,end++);
  }
  const remaining=reconcileMessages(messages,turns.flatMap(turn=>turn.items??[]));
  const slots=remaining.map(message=>{
    const position=message.position;if(!position)return end;
    const after=position.itemId?itemSlots.get(JSON.stringify([position.turnId,position.itemId])):position.turnId?turnSlots.get(position.turnId):0;
    let slot=after??end;for(const id of position.followingIds??[])slot=Math.min(slot,clientSlots.get(id)??end);return slot;
  });
  // Missing history must not move an earlier local attempt below a later one.
  for(let index=slots.length-2;index>=0;index--)slots[index]=Math.min(slots[index],slots[index+1]);
  const at=new Map<number,Outgoing[]>();remaining.forEach((message,index)=>{const slot=slots[index],bucket=at.get(slot);if(bucket)bucket.push(message);else at.set(slot,[message]);});
  const entries:Array<{turn:Json;message?:never}|{turn?:never;message:Outgoing}>=[];
  const insert=(slot:number)=>{for(const message of at.get(slot)??[])entries.push({message});};
  turns.forEach((turn,index)=>{
    const items=turn.items??[],start=starts[index];if(items.length)insert(start);
    const merged=items.flatMap((item:Json,itemIndex:number)=>[...(itemIndex?(at.get(start+itemIndex)??[]).map(message=>({type:'localSubmission',id:'local-'+message.id,message})):[]),item]);
    entries.push({turn:merged.length===items.length?turn:{...turn,items:merged}});insert(start+items.length);
  });
  insert(end);return entries;
}
export type Submission = { current: { signature: string; id: string; hasAttachments?:boolean; nativeCreation?:{path:string;body:Json} } | null };
// Keep the identity of an ambiguous submission until it is reconciled.
export function submissionId(ref: Submission, payload: unknown): string {
  const signature = JSON.stringify(payload);
  if (ref.current?.signature !== signature) ref.current = { signature, id: crypto.randomUUID() };
  return ref.current!.id;
}
