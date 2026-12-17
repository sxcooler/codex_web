import type {HarnessStep} from '../harness.ts';

export type ActivityState='running'|'queued'|'approval'|'input'|'review'|'unknown'|'failed'|'completed'|'cancelled';
export type ActivityKind=ActivityState|'thinking'|'reply'|'command'|'edited'|'tool'|'toolDone'|'toolFailed'|'plan'|'stage';
export type ActivityEvent={at:number;state:ActivityState;kind:ActivityKind;label?:string;step?:HarnessStep};
export type ActivitySubagent={id:string;title:string;state:ActivityState;updatedAt:number;kind?:ActivityKind;label?:string};
export type ActivityRow={
  id:string;title:string;agent:string;projectId?:string;startedAt:number;updatedAt:number;
  state:ActivityState;events:ActivityEvent[];
  conversationId?:string;threadId?:string;editorId?:string;roundId?:string;turnId?:string;requestId?:string;
  taskId?:string;step?:HarnessStep;queued?:boolean;
  branch?:string;runningSubagents?:ActivitySubagent[];
};
export type ActivityFrame={
  version:number;at:number;reset:boolean;rows:ActivityRow[];removed:string[];
  limited:boolean;nativeOffline:boolean;
  summaryRevision?:number;
  visibilityRevision?:number;
};
export type ActivityDays=1|3|7|30;
export type ActivitySummarySource={conversationId?:string;threadId?:string;editorId?:string;turnId?:string;roundId?:string;at:number;branch?:string};
export type ActivitySummary={text:string;updatedAt:number;status?:'pending'|'ready'|'failed';sources:ActivitySummarySource[];
  claims?:{text:string;sources:ActivitySummarySource[]}[]};
export type ActivityHistory={rows:ActivityRow[];limited:boolean;limitedByStartOnly?:boolean;nativeStale?:boolean;coverageSince?:number;summaries:Record<string,ActivitySummary>};
export function lastKnownActivity(row:ActivityRow):ActivityRow{
  return row.requestId||row.runningSubagents?{...row,requestId:undefined,runningSubagents:undefined}:row;
}
export const recentActivityMs=30*60_000;
export const isFinished=(state:ActivityState)=>state==='completed'||state==='cancelled'||state==='failed';
export const awaitsUser=(state:ActivityState)=>state==='input'||state==='approval'||state==='review';

// Native end times can be rounded to seconds while progress is observed in milliseconds.
// Keep the reported finish time and the order of the events that led to it.
export function orderedActivity(row:ActivityRow):ActivityRow{
  const {state,updatedAt}=row;
  if(!isFinished(state))return row;
  let events=row.events;
  const last=events.at(-1);
  if(last?.kind!==state||last.at!==updatedAt){
    // Older servers sorted multiple turns together, sometimes putting a reply after its finish.
    events=events.slice();
    for(let i=events.length-1;i>=0;i--){
      if(events[i].kind===state&&events[i].at===updatedAt){events.splice(i,1);break;}
    }
    events.push({at:updatedAt,kind:state,state});
  }
  for(let i=events.length-2;i>=0;i--){
    const at=events[i+1].at;
    if(events[i].at<=at)continue;
    if(events===row.events)events=events.slice();
    events[i]={...events[i],at};
  }
  const startedAt=Math.min(row.startedAt,updatedAt);
  return events===row.events&&startedAt===row.startedAt?row:{...row,startedAt,events};
}

// Keep earlier turns on the chart without replacing the current turn's duration, status or actions.
export function withEarlierActivity(row:ActivityRow,previous:ActivityRow|undefined,since:number){
  if(!previous||previous===row)return row;
  const earlier=previous.events.filter(event=>event.at>=since&&event.at<row.startedAt);
  return earlier.length?{...row,events:[...earlier,...row.events].slice(-96)}:row;
}
