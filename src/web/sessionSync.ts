import type {Json} from './api.ts';
import {msg} from './i18n/messages.ts';
const object=(value:unknown):value is Json=>!!value&&typeof value==='object'&&!Array.isArray(value);
const terminal=(turn:Json)=>['completed','interrupted','failed'].includes(turn.status);
export function hasActiveTurnConflict(snapshot:Json):boolean{
  if(snapshot.syncConflict===true)return true;
  const active=snapshot.activeTurnId;
  let running=false;
  for(const turn of snapshot.thread?.turns??[]){
    if(turn.status==='inProgress'){
      if(running||active&&turn.id!==active)return true;
      running=true;
    }else if(active&&turn.id===active&&terminal(turn))return true;
  }
  return false;
}
// A recent window refreshes live state without collapsing the history already expanded here.
export function mergeSnapshot(previous:Json|null,next:Json):Json{
  if(!previous?.history||!next.history?.nextCursor||previous.historyPending||next.historyPending||previous.thread?.id!==next.thread?.id)return next;
  const turns:Json[]=previous.thread.turns??[],start=turns.findIndex(turn=>turn.id===next.thread.turns?.[0]?.id);
  if(start<1)return next;
  const attachments=new Map((previous.attachmentPreviews??[]).map((file:Json)=>[file.path,file]));
  for(const file of next.attachmentPreviews??[])attachments.set(file.path,file);
  return {...next,history:previous.history,inputAnswers:{...previous.inputAnswers,...next.inputAnswers},attachmentPreviews:[...attachments.values()],thread:{...next.thread,turns:[...turns.slice(0,start),...next.thread.turns]}};
}
const invalidHistoryPage=()=>Object.assign(new Error('历史分页无效，请刷新会话后重试'),{i18n:msg('session.history.invalidPage')});
function validateHistoryPage(page:Json,cursor:string){
  if(!Array.isArray(page.turns)||!page.turns.every((turn:Json)=>object(turn)&&typeof turn.id==='string'&&Array.isArray(turn.items))||(page.nextCursor!==null&&typeof page.nextCursor!=='string')||page.nextCursor===cursor)throw invalidHistoryPage();
}

export async function refreshRetainedHistory(previous:Json|null,next:Json,readPage:(before:string)=>Promise<Json>):Promise<Json>{
  if(!previous?.history||!next.history?.nextCursor||previous.historyPending||next.historyPending||previous.thread?.id!==next.thread?.id)return next;
  const oldest=previous.thread.turns[0]?.id;
  if(!oldest||next.thread.turns.some((turn:Json)=>turn.id===oldest))return next;

  const seen=new Set<string>();
  const readVerifiedPage=async(cursor:string)=>{
    seen.add(cursor);
    const page=await readPage(cursor);
    if(page.deferred)throw Object.assign(new Error('History verification deferred'),{code:'RUNTIME_BACKGROUND_DEFERRED'});
    validateHistoryPage(page,cursor);
    if(seen.has(page.nextCursor)||new Set(page.turns.map((turn:Json)=>turn.id)).size!==page.turns.length)throw invalidHistoryPage();
    return page;
  };

  // A runtime restart or a gap can replace the live window, but the reading boundary belongs to the thread.
  let merged=mergeSnapshot(previous,next);
  while(merged===next){
    const cursor=next.history.nextCursor,page=await readVerifiedPage(cursor);
    const boundary=page.turns.findIndex((turn:Json)=>turn.id===oldest);
    next=prependHistory(next,boundary>0?{...page,turns:page.turns.slice(boundary),nextCursor:oldest}:page,cursor);
    if(boundary>=0||!next.history.nextCursor)return next;
    merged=mergeSnapshot(previous,next);
  }

  // A retained running turn may have completed while the stream was disconnected.
  const current=new Set(next.thread.turns.map((turn:Json)=>turn.id));
  const pending=new Set(merged.thread.turns.filter((turn:Json)=>!current.has(turn.id)&&turn.status==='inProgress'&&turn.id!==next.activeTurnId).map((turn:Json)=>turn.id));
  if(!pending.size)return merged;
  let older=previous,cursor=next.thread.turns[0]?.id;
  while(cursor&&pending.size){
    const page=await readVerifiedPage(cursor);
    const turns=new Map<string,Json>();
    for(const turn of page.turns){
      if(!pending.delete(turn.id))continue;
      if(!terminal(turn))throw invalidHistoryPage();
      turns.set(turn.id,turn);
    }
    const attachments=new Map((older.attachmentPreviews??[]).map((file:Json)=>[file.path,file]));
    for(const file of page.attachmentPreviews??[])attachments.set(file.path,file);
    older={...older,inputAnswers:{...older.inputAnswers,...page.inputAnswers},attachmentPreviews:[...attachments.values()],thread:{...older.thread,turns:older.thread.turns.map((turn:Json)=>turns.get(turn.id)??turn)}};
    cursor=page.nextCursor;
  }
  if(pending.size)throw invalidHistoryPage();
  return mergeSnapshot(older,next);
}
function cursorSequence(cursor:unknown,epoch:string):number|undefined{
  if(typeof cursor!=='string'||!cursor.startsWith(epoch+':'))return;
  const suffix=cursor.slice(epoch.length+1),sequence=Number(suffix);
  if(/^\d+$/.test(suffix)&&Number.isSafeInteger(sequence))return sequence;
}
// Returns null when this event cannot safely extend the current baseline.
export function applyChange(snapshot:Json,event:Json):Json|null{
  if(!object(event)||event.threadId!==snapshot.thread?.id||event.kind==='resync'||!Number.isSafeInteger(event.revision)||event.revision<0)return null;
  const sequence=cursorSequence(event.id,snapshot.epoch),current=cursorSequence(snapshot.syncCursor,snapshot.epoch);
  if(sequence===undefined)return null;
  if(event.revision<=snapshot.revision)return current===undefined||sequence<=current?snapshot:null;
  if(current!==undefined&&sequence<=current)return null;
  if(event.revision!==snapshot.revision+1||!object(event.patch))return null;
  const patch=event.patch;if(!['state','thread','turn','item','delta'].some(key=>object(patch[key])))return null;
  if(patch.thread?.id!==undefined&&patch.thread.id!==snapshot.thread.id)return null;
  const next={...snapshot,...patch.state,revision:event.revision,syncCursor:event.id,thread:{...snapshot.thread,...patch.thread,turns:snapshot.thread.turns??[]}};
  const incoming=patch.turn,record=patch.item,delta=patch.delta;
  const turnId=incoming?.id??record?.turnId??delta?.turnId;
  if(!incoming&&!record&&!delta)return hasActiveTurnConflict(next)?null:next;
  if(typeof turnId!=='string')return null;
  const turns:Json[]=[...next.thread.turns],index=turns.findIndex(turn=>turn.id===turnId),previous=index<0?{id:turnId,status:'inProgress',items:[]}:turns[index];
  let turn={...previous,items:[...(previous.items??[])]};
  if(incoming){
    if(!object(incoming)||incoming.id!==turnId||incoming.items!==undefined&&!Array.isArray(incoming.items))return null;
    if(!terminal(previous)||terminal(incoming)){
      turn={...turn,...incoming,items:turn.items};
      for(const item of incoming.items??[]){if(!object(item)||typeof item.id!=='string')return null;const n=turn.items.findIndex((old:Json)=>old.id===item.id);if(n<0)turn.items.push(item);else if(!turn.items[n]._syncCompleted||terminal(incoming))turn.items[n]=item;}
    }
  }
  if(record){
    if(!object(record.item)||typeof record.item.id!=='string')return null;
    const n=turn.items.findIndex((old:Json)=>old.id===record.item.id);
    const item={...record.item,...(record.completed?{_syncCompleted:true}:{})};
    if(!terminal(turn)||record.completed){if(n<0)turn.items.push(item);else if(!turn.items[n]._syncCompleted||record.completed)turn.items[n]=item;}
  }
  if(delta){
    const reasoning=delta.field==='summary'||delta.field==='content';
    if(!['text','aggregatedOutput','summary','content'].includes(delta.field)||typeof delta.itemId!=='string'||typeof delta.text!=='string'||!Number.isSafeInteger(delta.offset)||delta.offset<0)return null;
    if(reasoning?(!Number.isSafeInteger(delta.index)||delta.index<0||delta.index>10000):delta.index!==undefined)return null;
    const n=turn.items.findIndex((item:Json)=>item.id===delta.itemId),old=n<0?reasoning?{id:delta.itemId,type:'reasoning',summary:[],content:[]}:{id:delta.itemId,type:delta.field==='text'?'agentMessage':'commandExecution',status:'inProgress',[delta.field]:''}:turn.items[n];
    if(!terminal(turn)&&!old._syncCompleted){
      if(reasoning&&(old.type!=='reasoning'||!Array.isArray(old[delta.field])))return null;
      const text=(reasoning?old[delta.field][delta.index]:old[delta.field])??'';if(typeof text!=='string'||text.length<delta.offset)return null;
      const overlap=Math.min(text.length-delta.offset,delta.text.length);if(text.slice(delta.offset,delta.offset+overlap)!==delta.text.slice(0,overlap))return null;
      const value=text+delta.text.slice(overlap),parts=reasoning?[...old[delta.field]]:null;
      if(parts){while(parts.length<=delta.index)parts.push('');parts[delta.index]=value;}
      const item={...old,[delta.field]:parts??value};if(n<0)turn.items.push(item);else turn.items[n]=item;
    }
  }
  if(index<0)turns.push(turn);else turns[index]=turn;
  next.thread.turns=turns;return hasActiveTurnConflict(next)?null:next;
}

// Older pages add history only; live state and the SSE cursor stay authoritative.
export function prependHistory(snapshot:Json,page:Json,cursor:string):Json {
  if(snapshot.history?.nextCursor!==cursor)return snapshot;
  validateHistoryPage(page,cursor);
  const ids=new Set((snapshot.thread.turns??[]).map((turn:Json)=>turn.id));
  const older=page.turns.filter((turn:Json)=>{if(ids.has(turn.id))return false;ids.add(turn.id);return true;});
  const attachments=new Map((snapshot.attachmentPreviews??[]).map((file:Json)=>[file.path,file]));
  for(const file of page.attachmentPreviews??[])if(!attachments.has(file.path))attachments.set(file.path,file);
  return {...snapshot,inputAnswers:{...snapshot.inputAnswers,...page.inputAnswers},history:{nextCursor:page.nextCursor},attachmentPreviews:[...attachments.values()],thread:{...snapshot.thread,turns:[...older,...snapshot.thread.turns]}};
}
