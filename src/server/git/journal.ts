import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import type { GitCommand,GitResult,GitState } from './contracts.ts';
import { fail,sha256,type GitContext } from './context.ts';
import type { Pause } from './state.ts';

const recoveryRef=(id:string)=>'refs/codex-web/recovery/'+id;
type Receipt={id:string;owner:string;identity:string;digest:string;status:string;head:string;result:string|null};
type Recovery=GitState['recovery'][number];

// Store receipts, not command arguments, patches, prompts, URLs or Git process output.
export class GitJournal {
  private db:DatabaseSync;
  constructor(directory:string){
    this.db=new DatabaseSync(join(directory,'metadata.sqlite'));
    this.db.exec('PRAGMA busy_timeout=5000');
    this.db.exec([
      'CREATE TABLE IF NOT EXISTS git_operations (id TEXT PRIMARY KEY, owner TEXT NOT NULL, identity TEXT NOT NULL, shared TEXT NOT NULL, digest TEXT NOT NULL, action TEXT NOT NULL, status TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL, original TEXT, head TEXT, before_version TEXT, after_version TEXT, result TEXT, recovery INTEGER NOT NULL DEFAULT 0)',
      'CREATE INDEX IF NOT EXISTS git_recovery ON git_operations(shared,recovery,updated)',
      'CREATE TABLE IF NOT EXISTS git_progress (identity TEXT PRIMARY KEY, id TEXT NOT NULL, owner TEXT NOT NULL, kind TEXT NOT NULL, marker TEXT NOT NULL)',
      'CREATE TABLE IF NOT EXISTS git_resolution_scope (id TEXT PRIMARY KEY, target TEXT, paths TEXT NOT NULL)',
      'CREATE TABLE IF NOT EXISTS git_publications (shared TEXT NOT NULL, tip TEXT NOT NULL, PRIMARY KEY(shared,tip))',
      'CREATE TABLE IF NOT EXISTS git_default_branches (shared TEXT NOT NULL, remote TEXT NOT NULL, branch TEXT NOT NULL, PRIMARY KEY(shared,remote))',
      'CREATE TABLE IF NOT EXISTS git_fetches (shared TEXT NOT NULL, remote TEXT NOT NULL, config TEXT NOT NULL, fetched INTEGER NOT NULL, PRIMARY KEY(shared,remote))',
    ].join(';\n'));
  }
  close(){this.db.close();}
  lookup(id:string,owner:string,identity:string,digest?:string):GitResult|undefined{
    const row=this.db.prepare('SELECT id,owner,identity,digest,status,head,result FROM git_operations WHERE id=?').get(id) as Receipt|undefined;
    if(!row)return;
    if(row.owner!==owner||row.identity!==identity||digest&&row.digest!==digest)fail('Operation ID already belongs to a different request.');
    return {id,status:row.status,head:row.head||undefined,...(row.result?JSON.parse(row.result):{})};
  }
  start(id:string,owner:string,identity:string,shared:string,digest:string,action:string,version:string){
    const now=Date.now();
    this.db.prepare("INSERT INTO git_operations(id,owner,identity,shared,digest,action,status,created,updated,before_version) VALUES(?,?,?,?,?,?,'queued',?,?,?)")
      .run(id,owner,identity,shared,digest,action,now,now,version);
  }
  running(id:string,head:string){
    this.db.prepare("UPDATE git_operations SET status='running',original=?,updated=? WHERE id=?").run(head,Date.now(),id);
  }
  finish(id:string,status:string,state?:GitState,result?:GitResult){
    const summary=result?JSON.stringify({remotes:result.remotes?.map(({name,status})=>({name,status})),
      progress:result.progress,progressTarget:result.progressTarget,message:result.message}):null;
    this.db.prepare('UPDATE git_operations SET status=?,head=?,after_version=?,result=?,updated=? WHERE id=?')
      .run(status,state?.head??null,state?.version??null,summary,Date.now(),id);
  }
  completePause(id:string,state:GitState,aborted:boolean){
    const row=this.db.prepare('SELECT action FROM git_operations WHERE id=?').get(id);
    const kept=row?.action==='pop';
    this.finish(id,aborted?'aborted':kept?'partial':'success',state,
      kept?{message:'Resolved the conflicts. The original stash is still available.'}:undefined);
  }
  progress(identity:string){
    return this.db.prepare('SELECT p.id,p.owner,p.kind,p.marker,s.target FROM git_progress p LEFT JOIN git_resolution_scope s ON p.id=s.id WHERE p.identity=?').get(identity) as Pause|undefined;
  }
  resolutionScope(id:string){
    const row=this.db.prepare('SELECT paths FROM git_resolution_scope WHERE id=?').get(id);
    const allowed=new Set<string>(row?JSON.parse(String(row.paths)):[]);
    return (path:string)=>allowed.has(sha256(path));
  }
  checkpoint(identity:string,pause?:Pause,paths?:string[]){
    const previous=this.progress(identity);
    if(previous&&previous.id!==pause?.id)this.db.prepare('DELETE FROM git_resolution_scope WHERE id=?').run(previous.id);
    if(pause&&paths)this.db.prepare('INSERT OR REPLACE INTO git_resolution_scope(id,target,paths) VALUES(?,?,?)')
      .run(pause.id,pause.target??null,JSON.stringify(paths.map(sha256)));
    if(pause)this.db.prepare('INSERT OR REPLACE INTO git_progress(identity,id,owner,kind,marker) VALUES(?,?,?,?,?)')
      .run(identity,pause.id,pause.owner,pause.kind,pause.marker);
    else this.db.prepare('DELETE FROM git_progress WHERE identity=?').run(identity);
  }
  fetched(shared:string,config:string,remotes:string[]){
    if(!remotes.length)return;
    const rows=this.db.prepare('SELECT remote,fetched FROM git_fetches WHERE shared=? AND config=?').all(shared,config);
    const time=Math.min(...remotes.map(remote=>Number(rows.find(row=>row.remote===remote)?.fetched??0)));
    return time||undefined;
  }
  defaultBranches(shared:string){
    return this.db.prepare('SELECT branch FROM git_default_branches WHERE shared=?').all(shared).map(row=>String(row.branch));
  }
  recordFetch(shared:string,config:string,remote:string,updated:boolean,defaultBranch?:string){
    if(defaultBranch)this.db.prepare('INSERT OR REPLACE INTO git_default_branches(shared,remote,branch) VALUES(?,?,?)').run(shared,remote,defaultBranch);
    this.db.prepare('INSERT OR REPLACE INTO git_fetches(shared,remote,config,fetched) VALUES(?,?,?,?)')
      .run(shared,remote,config,updated?Date.now():0);
  }
  remember(shared:string,tips:string[]){
    if(!tips.length)return;
    const insert=this.db.prepare('INSERT OR IGNORE INTO git_publications(shared,tip) VALUES(?,?)');
    this.db.exec('BEGIN IMMEDIATE');
    try{
      for(const tip of new Set(tips))insert.run(shared,tip);
      this.db.exec('COMMIT');
    }catch(error){this.db.exec('ROLLBACK');throw error;}
  }
  knownTips(shared:string){
    return this.db.prepare('SELECT tip FROM git_publications WHERE shared=?').all(shared).map(row=>String(row.tip));
  }
  async protect(c:GitContext){
    const {head}=c.state;
    if(!head||!c.operationId)fail('Cannot create a recovery reference.');
    this.db.prepare('UPDATE git_operations SET recovery=1 WHERE id=? AND original=?').run(c.operationId,head);
    await c.git(['update-ref','--no-deref',recoveryRef(c.operationId),head,'0'.repeat(head.length)]);
  }
  recoveries(shared:string,refs:Map<string,string>){
    const rows=this.db.prepare('SELECT id,original AS head,action,created FROM git_operations WHERE shared=? AND recovery=1 ORDER BY created DESC').all(shared) as Recovery[];
    return rows.filter(row=>refs.get(row.id)===row.head);
  }
  async clear(c:GitContext,point:Recovery){
    await c.git(['update-ref','--no-deref','-d',recoveryRef(point.id),point.head]);
    this.db.prepare('UPDATE git_operations SET recovery=0 WHERE id=? AND original=?').run(point.id,point.head);
  }
  async trim(c:GitContext,shared:string){
    const rows=this.db.prepare("SELECT id,original AS head,action,created,updated FROM git_operations WHERE shared=? AND recovery=1 AND status IN ('success','aborted','failed') ORDER BY updated DESC").all(shared) as (Recovery&{updated:number})[];
    for(const [i,row] of rows.entries()){
      if(i>=30||row.updated<Date.now()-7*86400_000)await this.clear(c,row).catch(()=>{ /* Retry on a later mutation. */ });
    }
  }
}

export async function recoveryPlan(c:GitContext,q:GitCommand){
  const point=c.state.recovery.find(item=>item.id===q.ref);
  if(!point)fail('Recovery point changed. Refresh the recovery list.');
  if(q.action==='recover'){
    if(!q.name||q.name.startsWith('-')||q.name.startsWith('refs/')||(await c.git(['check-ref-format','--branch',q.name])).trim()!==q.name)fail('Invalid recovery branch.');
    if(c.state.refs.some(ref=>ref.ref==='refs/heads/'+q.name))fail('The recovery branch already exists.');
  }
  return point;
}
