import {createHash} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {checkedContent} from '../shared/knowledge.ts';
import type {ActivityDays,ActivityRow,ActivitySummary,ActivitySummarySource} from '../shared/workbench.ts';

const dayMs=24*60*60_000;
export const activityHistoryStart=(days:ActivityDays,now:number)=>{
  if(days!==1)return now-days*dayMs;
  const today=new Date(now);
  today.setHours(0,0,0,0);
  return Number(today);
};

export type ActivityAccess={scope:string;account?:string};
export type ActivityRecord={row:ActivityRow;access:ActivityAccess;path?:string;result?:string};
export const summarySource=({row}:ActivityRecord):ActivitySummarySource=>({conversationId:row.conversationId,
  threadId:row.threadId,editorId:row.editorId,turnId:row.turnId,roundId:row.roundId,at:row.updatedAt,branch:row.branch});
const runKey=(row:ActivityRow)=>row.roundId??row.turnId??row.id;
export const evidenceKey=(record:ActivityRecord)=>JSON.stringify([record.access.scope,record.access.account,record.row.id,runKey(record.row),record.row.updatedAt]);
export function activityExcerpt(text:unknown){
  if(typeof text!=='string')return;
  try{return checkedContent(text,256*1024).trim().slice(0,900)||undefined;}
  catch{return undefined;}
}

export class WorkbenchHistory {
  readonly since:number;
  private db:DatabaseSync;
  constructor(db:DatabaseSync,now:number){
    this.db=db;
    db.exec(`CREATE TABLE IF NOT EXISTS workbench_coverage(id INTEGER PRIMARY KEY, since INTEGER NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS workbench_activity(scope TEXT NOT NULL, account TEXT NOT NULL, id TEXT NOT NULL, run TEXT NOT NULL,
        updatedAt INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(scope,account,id,run)) STRICT;
      CREATE INDEX IF NOT EXISTS workbench_activity_recent ON workbench_activity(scope,account,updatedAt);
      CREATE TABLE IF NOT EXISTS workbench_summaries(key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, attemptedAt INTEGER NOT NULL,
        data TEXT NOT NULL) STRICT;`);
    db.prepare('INSERT OR IGNORE INTO workbench_coverage VALUES(1,?)').run(now);
    this.since=Number(db.prepare('SELECT since FROM workbench_coverage WHERE id=1').get()?.since);
  }

  record(record:ActivityRecord){
    const {access,row}=record;
    return this.db.prepare(`INSERT INTO workbench_activity VALUES(?,?,?,?,?,?)
      ON CONFLICT(scope,account,id,run) DO UPDATE SET updatedAt=excluded.updatedAt,data=excluded.data
      WHERE excluded.updatedAt>=workbench_activity.updatedAt AND excluded.data<>workbench_activity.data`).run(
      access.scope,access.account??'',row.id,runKey(row),row.updatedAt,JSON.stringify(record)).changes>0;
  }

  list(accesses:ActivityAccess[],before:number,limit:number){
    const select=this.db.prepare('SELECT data FROM workbench_activity WHERE scope=? AND account=? AND updatedAt>=? ORDER BY updatedAt DESC LIMIT ?');
    return accesses.flatMap(({scope,account})=>select.all(scope,account??'',before,limit).map(entry=>JSON.parse(String(entry.data)) as ActivityRecord));
  }

  alias(access:ActivityAccess,id:string,target:Pick<ActivityRow,'id'|'conversationId'>){
    const records=this.db.prepare('SELECT data FROM workbench_activity WHERE scope=? AND account=? AND id=?');
    for(const {data} of records.all(access.scope,access.account??'',id)){
      const record=JSON.parse(String(data)) as ActivityRecord;
      this.record({...record,row:{...record.row,...target}});
    }
    this.db.prepare('DELETE FROM workbench_activity WHERE scope=? AND account=? AND id=?').run(access.scope,access.account??'',id);
  }

  readSummary(key:string){
    const entry=this.db.prepare('SELECT fingerprint,data FROM workbench_summaries WHERE key=?').get(key);
    if(!entry)return;
    return {fingerprint:String(entry.fingerprint),...JSON.parse(String(entry.data)) as SummaryResult};
  }

  saveSummary(key:string,fingerprint:string,value:SummaryResult){
    this.db.prepare(`INSERT INTO workbench_summaries VALUES(?,?,?,?) ON CONFLICT(key) DO UPDATE SET
      fingerprint=excluded.fingerprint,attemptedAt=excluded.attemptedAt,data=excluded.data`).run(key,fingerprint,Date.now(),JSON.stringify(value));
  }

  prune(now:number){
    this.db.prepare('DELETE FROM workbench_activity WHERE updatedAt<?').run(now-31*dayMs);
    this.db.prepare('DELETE FROM workbench_summaries WHERE attemptedAt<?').run(now-31*dayMs);
  }
}

type SummaryResult={summary?:ActivitySummary;sourceKeys:string[]};
type Summarize=(cwd:string,prompt:string,evidenceCount:number,signal:AbortSignal)=>Promise<{text:string;evidence:number[]}[]|null>;
type SummaryJob={key:string;fingerprint:string;cwd:string;records:ActivityRecord[];prompt:string;valid:()=>boolean;fallback:SummaryResult};

export class WorkbenchSummaries {
  private queued=new Map<string,SummaryJob>();
  private active?:{job:SummaryJob;controller:AbortController};
  private timer?:ReturnType<typeof setTimeout>;
  private history:WorkbenchHistory;
  private generate:Summarize;
  private ready:()=>boolean;
  private changed:()=>void;
  constructor(history:WorkbenchHistory,generate:Summarize,ready:()=>boolean,changed:()=>void){
    this.history=history;
    this.generate=generate;
    this.ready=ready;
    this.changed=changed;
  }

  request(key:string,cwd:string,records:ActivityRecord[],valid:(records:ActivityRecord[])=>boolean,force=false,cacheOnly=false):ActivitySummary|undefined {
    if(!records.length)return;
    const cached=this.history.readSummary(key);
    const allowed=new Set(records.map(evidenceKey));
    const fallback:SummaryResult=cached?.summary&&cached.sourceKeys.every(id=>allowed.has(id))?cached:{sourceKeys:[]};
    if(cacheOnly)return fallback.summary;
    const inputs=records.slice(0,10);
    const prompt=JSON.stringify(inputs.map((record,index)=>({number:index+1,...summarySource(record),
      title:activityExcerpt(record.row.title),agent:record.row.agent,state:record.row.state,result:record.result?.slice(0,600)})));
    const fingerprint=createHash('sha256').update(prompt).digest('hex');
    const active=this.active?.job.key===key?this.active.job:undefined;
    const queued=this.queued.get(key);
    if(active?.fingerprint===fingerprint||queued?.fingerprint===fingerprint){
      return {...(fallback.summary??{text:'',updatedAt:0,sources:[]}),status:'pending'};
    }
    if(!force&&fingerprint===cached?.fingerprint)return fallback.summary??{text:'',updatedAt:0,sources:[],status:'failed'};
    if(active)this.active?.controller.abort();
    this.queued.set(key,{key,fingerprint,cwd,records:inputs,prompt,valid:()=>valid(inputs),fallback});
    this.schedule();
    return {...(fallback.summary??{text:'',updatedAt:0,sources:[]}),status:'pending'};
  }

  invalidate(){
    for(const [key,job] of this.queued)if(!job.valid())this.queued.delete(key);
    if(this.active&&!this.active.job.valid())this.active.controller.abort();
  }

  private schedule(){
    if(this.timer||this.active||!this.queued.size)return;
    this.timer=setTimeout(()=>{this.timer=undefined;void this.next();},750);
    this.timer.unref();
  }

  private async next(){
    const job=this.queued.values().next().value;
    if(!job)return;
    if(!this.ready()){this.schedule();return;}
    this.queued.delete(job.key);
    const controller=new AbortController();
    this.active={job,controller};
    try{
      if(!job.valid())return;
      const sentences=await this.generate(job.cwd,job.prompt,job.records.length,controller.signal).catch(()=>null);
      if(controller.signal.aborted||!job.valid())return;
      const cited=sentences&&[...new Set(sentences.flatMap(sentence=>sentence.evidence))].map(number=>job.records[number-1]);
      const value:SummaryResult=cited?.length&&cited.every(Boolean)?{summary:{text:sentences!.map(line=>line.text).join('\n'),
        updatedAt:Date.now(),status:'ready',sources:cited.map(summarySource),claims:sentences!.map(sentence=>({text:sentence.text,
          sources:sentence.evidence.map(number=>summarySource(job.records[number-1]))}))},sourceKeys:cited.map(evidenceKey)}:
        {summary:job.fallback.summary?{...job.fallback.summary,status:'failed'}:undefined,sourceKeys:job.fallback.sourceKeys};
      this.history.saveSummary(job.key,job.fingerprint,value);
    }finally{
      this.active=undefined;
      this.changed();
      this.schedule();
    }
  }

  close(){clearTimeout(this.timer);this.queued.clear();this.active?.controller.abort();}
}
