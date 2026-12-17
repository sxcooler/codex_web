import type {Json} from './api.ts';

// Runtime.change sends this metadata even on a plain text delta. Compare only
// the metadata on the wire. New protocol fields take the immediate path.
const stateFields=new Set(['phase','activeTurnId','syncConflict','pending','error','permissions','retry',
  'release','model','reasoningEffort','titlePending','unmaterialized']);
const eventFields=new Set(['id','threadId','kind','revision','patch']);
const deltaFields=new Set(['turnId','itemId','field','offset','text']);
function sameValue(a:unknown,b:unknown):boolean{
  if(a===b)return true;
  if(!a||!b||typeof a!=='object'||typeof b!=='object')return false;
  if(Array.isArray(a)||Array.isArray(b))return Array.isArray(a)&&Array.isArray(b)
    &&a.length===b.length&&a.every((value,index)=>sameValue(value,b[index]));
  const left=a as Json,right=b as Json,keys=Object.keys(left);
  return keys.length===Object.keys(right).length&&keys.every(key=>Object.hasOwn(right,key)&&sameValue(left[key],right[key]));
}
function sameStateField(key:string,before:Json,after:Json){
  // A native snapshot omits these when empty. Runtime.change explicitly sends null.
  if((key==='error'||key==='permissions')&&before[key]==null&&after[key]==null)return true;
  return sameValue(before[key],after[key]);
}

export function sameCommandScope(displayed:Json|null,current:Json|null):boolean{
  if(!displayed||!current||displayed.thread?.id!==current.thread?.id||displayed.epoch!==current.epoch)return false;
  return displayed===current||displayed.archived===current.archived&&displayed.thread?.cwd===current.thread?.cwd
    &&sameValue(displayed.thread?.status,current.thread?.status)&&displayed.unfinishedEarlierTurnId===current.unfinishedEarlierTurnId
    &&Array.from(stateFields).every(key=>sameStateField(key,displayed,current));
}

function textAppend(previous:Json,event:Json){
  const patch=event.patch,delta=patch?.delta;
  if(event.kind!=='delta'||!delta||delta.field!=='text'||previous.activeTurnId!==delta.turnId||
    Object.keys(patch).some(key=>key!=='delta'&&key!=='state')||
    Object.keys(event).some(key=>!eventFields.has(key))||Object.keys(delta).some(key=>!deltaFields.has(key)))return;
  if(patch.state&&Object.keys(patch.state).some(key=>!stateFields.has(key)||!sameStateField(key,previous,patch.state)))return;
  const turn=previous.thread.turns.findLast((candidate:Json)=>candidate.id===delta.turnId);
  const item=turn?.status==='inProgress'&&turn.items?.findLast((candidate:Json)=>candidate.id===delta.itemId);
  if(item?.type==='agentMessage'&&!item._syncCompleted&&typeof item.text==='string')return delta;
}

export function createSessionPublication(publish:(snapshot:Json|null)=>void,
  request:(callback:FrameRequestCallback)=>number=requestAnimationFrame,
  cancel:(frame:number)=>void=cancelAnimationFrame){
  let frame:number|undefined,pending:Json|undefined,lastItem:string|undefined,lastTurn:string|undefined;
  const suspend=()=>{if(frame!==undefined){cancel(frame);frame=undefined;}};
  const discard=()=>{suspend();pending=undefined;lastItem=lastTurn=undefined;};
  const flush=()=>{suspend();if(pending){const next=pending;pending=undefined;publish(next);}};
  return {
    accept(next:Json|null,previous?:Json|null,event?:Json){
      const delta=next&&previous&&event&&textAppend(previous,event);
      if(!delta){discard();publish(next);return;}
      const changedItem=lastItem!==undefined&&(lastItem!==delta.itemId||lastTurn!==delta.turnId);
      lastItem=delta.itemId;lastTurn=delta.turnId;pending=next!;
      if(changedItem){flush();return;}
      if(frame===undefined){
        const scheduled=request(()=>{if(frame===scheduled){frame=undefined;flush();}});
        frame=scheduled;
      }
    },
    suspend,flush,discard,
  };
}
