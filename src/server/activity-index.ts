import {awaitsUser,isFinished,orderedActivity,recentActivityMs,type ActivityFrame,type ActivityRow,type ActivityKind} from '../shared/workbench.ts';

type Fact=Omit<ActivityRow,'startedAt'|'updatedAt'|'events'>&{
  run:string;previousRun?:string;allowTerminalReopen?:boolean;kind?:ActivityKind;label?:string;at?:number;start?:number;eventId?:string;
};
type Entry={run:string;row:ActivityRow;eventId?:string};
type Send=(frame:ActivityFrame)=>void;

// Only compact, user-visible milestones enter this process-local index. Never retain a turn or its transcript.
export class ActivityIndex {
  private entries=new Map<string,Entry>();
  private dirty=new Set<string>();
  private clients=new Set<Send>();
  private timer?:ReturnType<typeof setTimeout>;
  private version=0;
  private limited=false;
  private nativeOffline=false;
  private summaryRevision=0;
  private visibilityRevision=0;
  private clock:()=>number;
  constructor(clock=Date.now){this.clock=clock;}
  get(id:string){return this.entries.get(id)?.row;}
  rows(){return [...this.entries.values()].map(({row})=>row);}
  put(fact:Fact){
    const {run,previousRun,allowTerminalReopen,at=this.clock(),start,kind=fact.state,label,eventId,...summary}=fact;
    const previous=this.entries.get(summary.id);
    const prior=previous&&(previous.run===run||previous.run===previousRun)?previous.row:undefined;
    if(prior&&isFinished(prior.state)&&!isFinished(summary.state)&&!allowTerminalReopen)return;
    const last=prior?.events.at(-1);
    const same=last&&last.state===summary.state&&last.kind===kind&&last.label===label&&last.step===summary.step
      &&previous?.eventId===eventId;
    const events=same?prior!.events:[...(prior?.events??[]).slice(-47),
      {at,state:summary.state,kind,label,step:summary.step}];
    const row:ActivityRow={...summary,startedAt:prior?.startedAt??Math.min(start??at,at),updatedAt:same?prior!.updatedAt:at,events};
    if(same&&prior&&prior.title===row.title&&prior.agent===row.agent&&prior.projectId===row.projectId&&
      prior.queued===row.queued&&prior.requestId===row.requestId&&prior.turnId===row.turnId&&prior.conversationId===row.conversationId&&
      prior.roundId===row.roundId&&prior.threadId===row.threadId&&prior.editorId===row.editorId&&prior.branch===row.branch&&
      JSON.stringify(prior.runningSubagents)===JSON.stringify(row.runningSubagents))return;
    this.entries.set(row.id,{run,row:orderedActivity(row),eventId});
    this.queue(row.id,awaitsUser(row.state)||row.state!=='running'||!!prior&&prior.state!==row.state);
  }
  move(from:string,to:string,conversationId:string){
    const previous=this.entries.get(from);
    if(!previous||from===to)return false;
    this.entries.delete(from);
    if(!this.entries.has(to))this.entries.set(to,{...previous,row:{...previous.row,id:to,conversationId}});
    this.dirty.add(from);
    return true;
  }
  decorate(id:string,fields:Partial<Pick<ActivityRow,'title'|'branch'|'runningSubagents'>>){
    const entry=this.entries.get(id);
    if(!entry)return;
    const row={...entry.row,...fields};
    if(JSON.stringify(row)===JSON.stringify(entry.row))return;
    this.entries.set(id,{...entry,row});
    this.republish(id);
  }
  summaryChanged(id=''){this.summaryRevision++;this.queue(id,true);}
  // Access changes retire the previous history immediately, even before the next read finishes.
  visibilityChanged(id=''){this.visibilityRevision++;this.summaryChanged(id);}
  remove(id:string){if(this.entries.delete(id))this.queue(id,true);}
  republish(id:string){if(this.entries.has(id))this.queue(id,true);}
  retain(keep:(row:ActivityRow)=>boolean){
    for(const {row} of this.entries.values())if(!keep(row))this.remove(row.id);
  }
  expire(){
    const before=this.clock()-recentActivityMs;
    this.retain(row=>!isFinished(row.state)||row.updatedAt>=before);
  }
  coverage(limited:boolean,nativeOffline:boolean){
    if(this.limited===limited&&this.nativeOffline===nativeOffline)return;
    this.limited=limited;this.nativeOffline=nativeOffline;this.queue('',true);
  }
  private queue(id:string,urgent:boolean){
    if(!this.clients.size)return;
    if(id)this.dirty.add(id);
    if(urgent){clearTimeout(this.timer);this.timer=undefined;this.flush();return;}
    this.timer??=setTimeout(()=>this.flush(),300);
    this.timer.unref();
  }
  private frame(reset:boolean,rows:ActivityRow[],removed:string[]):ActivityFrame{
    return {version:this.version,at:this.clock(),reset,rows,removed,limited:this.limited,nativeOffline:this.nativeOffline,
      summaryRevision:this.summaryRevision,visibilityRevision:this.visibilityRevision};
  }
  private flush(){
    this.timer=undefined;
    const rows:ActivityRow[]=[],removed:string[]=[];
    for(const id of this.dirty){
      const entry=this.entries.get(id);
      if(entry)rows.push(entry.row);else removed.push(id);
    }
    this.dirty.clear();this.version++;
    const frame=this.frame(false,rows,removed);
    for(const send of this.clients)send(frame);
  }
  refresh(){
    if(!this.clients.size)return;
    clearTimeout(this.timer);this.timer=undefined;
    this.dirty.clear();this.version++;
    const frame=this.frame(true,[...this.entries.values()].map(({row})=>row),[]);
    for(const send of this.clients)send(frame);
  }
  subscribe(send:Send){
    this.expire();
    if(this.timer){clearTimeout(this.timer);this.flush();}
    this.clients.add(send);
    send(this.frame(true,[...this.entries.values()].map(({row})=>row),[]));
    return ()=>{this.clients.delete(send);};
  }
  close(){clearTimeout(this.timer);this.clients.clear();this.entries.clear();}
}
