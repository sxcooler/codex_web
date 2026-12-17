import {awaitsUser,isFinished,withEarlierActivity,type ActivityRow,type ActivityState} from '../harness.ts';

// The one-day API starts at local midnight. Rolling windows use the shared cross-midnight history.
const historyDays={'15m':undefined,'60m':3,'240m':3,'1d':1,'1440m':3,'3d':3,'7d':7,'30d':30} as const;
export type Range=keyof typeof historyDays;
export const daysFor=(range:Range)=>historyDays[range];
export function rangeStart(range:Range,now:number){
  if(range==='1d')return new Date(now).setHours(0,0,0,0);
  return now-parseInt(range)*(range.endsWith('d')?86_400_000:60_000);
}
export const states=['all','waiting','running','queued','unknown','recent'] as const;
export type Filter=typeof states[number];
export const group=(state:ActivityState):Filter=>awaitsUser(state)?'waiting':isFinished(state)?'recent':state as Filter;
export const projectKey=(row:ActivityRow)=>row.projectId??'unassigned';

function compare(a:ActivityRow,b:ActivityRow) {
  const first=group(a.state),second=group(b.state);
  // Avoid moving a live button under the pointer on each progress event.
  return states.indexOf(first)-states.indexOf(second)||
    (first==='recent'?b.updatedAt-a.updatedAt:a.startedAt-b.startedAt)||a.id.localeCompare(b.id);
}
export function tasksInRange(live:Map<string,ActivityRow>,history:ActivityRow[],start:number){
  const byId=new Map<string,ActivityRow>();
  const older=new Map(history.map(row=>[row.id,row]));
  for(const row of [...live.values(),...history]){
    if(row.taskId||!(row.conversationId||row.threadId||row.editorId)||isFinished(row.state)&&row.updatedAt<start)continue;
    const key=row.conversationId?'conversation:'+row.conversationId:row.threadId?'native:'+row.threadId:'editor:'+row.editorId;
    if(byId.has(key))continue;
    // A live request always wins. Preserve the earlier sessions' time marks,
    // but never restore an old request, status, or child list from history.
    byId.set(key,withEarlierActivity(row,older.get(row.id),start));
  }
  return [...byId.values()].sort(compare);
}
export type BoardItem={key:string;row:ActivityRow;members?:ActivityRow[]};
export function boardItems(rows:ActivityRow[],byProject:boolean,scope:string[],filter:Filter){
  const projects=new Map<string,ActivityRow[]>(),items:BoardItem[]=[];
  const counts={all:0,waiting:0,running:0,unknown:0,recent:0,queued:0};
  function add(item:BoardItem){
    const status=group(item.row.state);
    counts.all++;
    counts[status]++;
    if(filter==='all'||status===filter)items.push(item);
  }
  for(const row of rows){
    const key=projectKey(row);
    if(scope.length&&!scope.includes(key))continue;
    if(!byProject){add({key:row.id,row});continue;}
    const members=projects.get(key);
    if(members)members.push(row);
    else projects.set(key,[row]);
  }
  // Input is priority sorted, so the first member represents any real outstanding request.
  for(const [key,members] of projects)add({key,row:members[0],members});
  return {items,counts};
}
