import {createHmac,timingSafeEqual} from 'node:crypto';
import {conversationTurnError} from '../shared/conversation-turn-driver.ts';

export const conversationPageSize=40;
const pageBytes=256*1024,cursorLifetime=30*60*1000;
type CursorScope=readonly unknown[];
type HistoryRow={position:number;data:string};

function signature(key:string,scope:CursorScope,payload:string){
  return createHmac('sha256',key).update(JSON.stringify([scope,payload])).digest();
}

export function readConversationCursor(key:string,scope:CursorScope,cursor:string){
  const match=/^(\d{1,16})\.(\d{13})\.([a-f0-9]{64})$/.exec(cursor);
  if(!match||!Number.isSafeInteger(Number(match[1]))||
    !timingSafeEqual(Buffer.from(match[3],'hex'),signature(key,scope,match[1]+'.'+match[2]))){
    throw conversationTurnError(400,'CONVERSATION_TIMELINE_CURSOR_INVALID','This conversation history cursor is invalid.');
  }
  if(Number(match[2])<=Date.now()){
    throw conversationTurnError(410,'CONVERSATION_TIMELINE_CURSOR_EXPIRED','This conversation history cursor expired. Refresh the latest rounds.');
  }
  return Number(match[1]);
}

export function projectConversationRows<T>(rows:HistoryRow[],key:string,scope:CursorScope){
  const turns:T[]=[];
  let bytes=0;
  for(const row of rows){
    bytes+=Buffer.byteLength(row.data);
    if(turns.length&&(bytes>pageBytes||turns.length===conversationPageSize))break;
    turns.push(JSON.parse(row.data) as T);
  }
  const boundary=rows[turns.length-1]?.position;
  const payload=boundary===undefined||turns.length===rows.length?undefined:`${boundary}.${Date.now()+cursorLifetime}`;
  const positions=rows.slice(0,turns.length).map(row=>row.position).reverse();
  return {turns:turns.reverse(),positions,nextCursor:payload&&payload+'.'+signature(key,scope,payload).toString('hex')};
}
