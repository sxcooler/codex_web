import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readFile, readdir, realpath, unlink, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import type { AdapterId, HarnessGatewayAudit, HarnessTask } from '../harness.ts';
import { projectMemoryTextLimit, ProjectMemoryError, type AgentConversationMemorySource, type HarnessMemorySource, type ProjectMemoryCommand, type ProjectMemoryEntry, type ProjectMemoryReference, type ProjectMemorySnapshot, type ProjectMemorySource } from './project-memory.ts';

export const artifactLimit = 96 * 1024;
export const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
export function checkedContent(text: string, limit = artifactLimit) {
  if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > limit || text.includes('\0')) {
    throw new Error('Artifact is empty, binary or exceeds its byte limit');
  }
  if (/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{60,}|sk-(?:proj-)?[A-Za-z0-9_-]{35,}|AIza[0-9A-Za-z_-]{35}|harness_run_[A-Za-z0-9_-]{43})|\bBearer\s+[A-Za-z0-9_.~-]{20,}/i.test(text)) {
    throw new Error('Credential detected in artifact');
  }
  return text;
}

export function checkedProjectMemoryText(text:string) {
  try {
    checkedContent(text,projectMemoryTextLimit);
    if(Buffer.from(text).toString('utf8')===text)return text;
  } catch { /* Return one validation error for rejected content. */ }
  throw new ProjectMemoryError(422,'Project memory contains sensitive, empty, binary or oversized text');
}

// Read only regular files in this checkout. A linked ancestor can expose a private host file.
export async function projectFile(root: string, parts: string[], limit: number) {
  let path = root;
  for (const [index, part] of parts.entries()) {
    path = join(path, part);
    const stat = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
    if (!stat) return '';
    if (stat.isSymbolicLink() || relative(resolve(path), await realpath(path)) !== '') throw new Error('Linked projection paths are unavailable');
    if (index === parts.length - 1 ? !stat.isFile() : !stat.isDirectory()) {
      throw new Error('Projection input is not a regular file in a directory');
    }
  }
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const handle = await open(path, flags);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > limit) throw new Error(`Projection input is not a file within its ${limit / 1024} KiB byte budget`);
    const buffer = Buffer.alloc(limit + 1);
    const {bytesRead} = await handle.read(buffer);
    if (bytesRead > limit) throw new Error(`Projection input exceeds its ${limit / 1024} KiB byte budget`);
    const text = new TextDecoder('utf-8', {fatal:true}).decode(buffer.subarray(0,bytesRead));
    return text.trim() ? checkedContent(text,limit) : '';
  } finally { await handle.close(); }
}

export function skillCompatibility(text: string) {
  const meta = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1];
  return meta === undefined ? undefined : /^compat:\s*(\S+)\s*$/m.exec(meta)?.[1] ?? 'portable';
}

export function skillSupported(compat: string, adapter: AdapterId) {
  return (adapter === 'codex' && (compat === 'codex_only' || compat === 'portable'))
    || (adapter === 'antigravity' && (compat === 'agy_only' || compat === 'portable'));
}

export async function projectProjection(cwd: string, adapter: AdapterId) {
  const root = await realpath(cwd);
  const rules = await projectFile(root,['AGENTS.md'],24*1024);
  const dir = join(root,'.agents','skills');
  const actual = await realpath(dir).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
  if (actual && relative(dir,actual) !== '') throw new Error('Linked skill directories are unavailable');
  const entries = actual ? await readdir(dir,{withFileTypes:true}) : [];
  const skills: {name:string; digest:string; text:string; compat:string}[] = [];
  const unavailable: {name:string; compat:string}[] = [];
  let budget = Buffer.byteLength(rules);
  for (const entry of entries.sort((a,b)=>a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || !/^[a-z0-9][a-z0-9_-]{0,79}$/i.test(entry.name)) continue;
    const text = await projectFile(root,['.agents','skills',entry.name,'SKILL.md'],24*1024);
    const compat = skillCompatibility(text);
    if (compat === undefined) continue;
    if (!skillSupported(compat,adapter)) {
      unavailable.push({name:entry.name,compat});
      continue;
    }
    budget += Buffer.byteLength(text);
    if (budget > artifactLimit) throw new Error('Project rules and skills exceed the shared context budget');
    skills.push({name:entry.name,digest:sha256(text),text,compat});
  }
  return {rules,skills,unavailable};
}

type Decision = {commandId:string;type:string;reason:string;task:HarnessTask};
type DecisionSource = {taskId:string;taskVersion:number;recordedAt:string;kind:string;artifact?:{runId:string;digest:string}};
type Audit = Pick<HarnessGatewayAudit,'step'|'tool'|'outcome'> & {runId:string;projectId:string;source?:string};
type MemoryRow = Record<string,SQLOutputValue>;
type MemoryCitation = ProjectMemorySource & {id:string;version:number};
type MemoryWrite = ProjectMemoryCommand | {type:'propose-agent';commandId:string;expectedVersion:0;source:HarnessMemorySource|AgentConversationMemorySource;text:string};
const visibleAtRevision = "decisions.rowid<=? AND (retired_at IS NULL OR retired_at>?) AND (memory_status IS NULL OR memory_status='active')";

function sourceFrom(row:MemoryRow):DecisionSource|MemoryCitation|undefined {
  if(typeof row.source!=='string')return undefined;
  if(typeof row.memory_id!=='string')return JSON.parse(row.source) as DecisionSource;
  return {...JSON.parse(row.source) as ProjectMemorySource,id:row.memory_id,version:Number(row.memory_version)};
}

function projectMemoryEntry(row:MemoryRow):ProjectMemoryEntry {
  const version=Number(row.memory_version);
  return {id:String(row.memory_id),version,status:row.memory_status as ProjectMemoryEntry['status'],
    text:String(row.body),source:JSON.parse(String(row.source)) as ProjectMemorySource,recordedAt:String(row.memory_recorded_at),
    ...(version>1&&{supersedesVersion:version-1})};
}

function memoryBrief(entry:ProjectMemoryEntry) {
  const {source}=entry;
  const origin=source.kind==='conversation'
    ? 'conversation '+source.conversationId+'/'+source.turnId+' ('+source.role+')'
    : source.kind==='harness' ? 'workflow task '+source.taskId+', run '+source.runId+
      (source.artifact?', artifact '+source.artifact.id+' SHA-256 '+source.artifact.digest:'')+', handoff SHA-256 '+source.handoffDigest
    : 'user correction';
  return '['+entry.id+'@'+entry.version+', '+origin+', SHA-256 '+source.digest+']\n'+entry.text;
}

function boundedBrief(rows:MemoryRow[]) {
  const entries:ProjectMemoryEntry[]=[];
  const parts:string[]=[];
  let budget=16*1024;
  for(const row of rows){
    const entry=row.memory_id===null?undefined:projectMemoryEntry(row);
    const part=entry?memoryBrief(entry):String(row.body).slice(0,1000);
    budget-=Buffer.byteLength(JSON.stringify(part))+2;
    if(budget<0)break;
    if(entry)entries.push(entry);
    parts.push(part);
  }
  return {entries:entries.reverse(),brief:parts.reverse().join('\n\n')};
}

function commandSignature(input:MemoryWrite) {
  const change = input.type==='propose'
    ? [input.source.conversationId,input.source.turnId,input.source.role,input.source.quote,input.source.digest]
    : input.type==='propose-agent'?[input.source,input.text]:input.type==='correct'?[input.id,input.text]:[input.id];
  return sha256(JSON.stringify([input.type,input.expectedVersion,...change]));
}

export class HarnessKnowledge {
  readonly db: DatabaseSync;
  readonly archiveDir: string;
  constructor(dir: string) {
    this.archiveDir = join(dir,'artifacts');
    this.db = new DatabaseSync(join(dir,'harness-knowledge.sqlite'));
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS decisions(project TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, source TEXT, PRIMARY KEY(project,id));
      CREATE VIRTUAL TABLE IF NOT EXISTS decision_fts USING fts5(project UNINDEXED,id UNINDEXED,body);
      CREATE TABLE IF NOT EXISTS gateway_audit(run TEXT,tool TEXT,allowed INTEGER,time INTEGER,project TEXT,step TEXT,outcome TEXT,source TEXT);`);
    const decisionColumns = new Set(this.db.prepare('PRAGMA table_info(decisions)').all().map(column=>column.name));
    for(const [column,type] of [['source','TEXT'],['memory_id','TEXT'],['memory_version','INTEGER'],
      ['memory_status','TEXT'],['memory_recorded_at','TEXT'],['retired_at','INTEGER']]){
      if(!decisionColumns.has(column))this.db.exec('ALTER TABLE decisions ADD COLUMN '+column+' '+type);
    }
    this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS project_memory_versions ON decisions(project,memory_id,memory_version)
        WHERE memory_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS project_memory_receipts(
        project TEXT NOT NULL,command_id TEXT NOT NULL,signature TEXT NOT NULL,decision_id TEXT NOT NULL,PRIMARY KEY(project,command_id));`);
    const auditColumns = new Set(this.db.prepare('PRAGMA table_info(gateway_audit)').all().map(column=>column.name));
    for (const column of ['project','step','outcome','source']) {
      if (!auditColumns.has(column)) this.db.exec('ALTER TABLE gateway_audit ADD COLUMN '+column+' TEXT');
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS gateway_audit_scope ON gateway_audit(project,run)');
  }
  async archive(digest: string, text: string, maxBytes=artifactLimit) {
    checkedContent(text,maxBytes);
    if (digest !== sha256(text)) throw new Error('Artifact digest mismatch');
    await mkdir(this.archiveDir,{recursive:true,mode:0o700});
    const file = join(this.archiveDir,digest), temp = join(this.archiveDir,randomUUID()+'.tmp');
    await writeFile(temp,text,{flag:'wx',mode:0o600});
    try {
      try { await link(temp,file); }
      catch (error:any) { if (error.code !== 'EEXIST') throw error; await this.artifact(digest,maxBytes); }
    } finally { await unlink(temp); }
  }
  async artifact(digest: string,maxBytes=artifactLimit) {
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('Invalid artifact reference');
    const file = join(this.archiveDir,digest), stat = await lstat(file);
    if (!stat.isFile() || stat.size > maxBytes) throw new Error('Invalid artifact file');
    const text = await readFile(file,'utf8');
    if (sha256(text) !== digest) throw new Error('Stored artifact digest mismatch');
    return text;
  }
  indexDecisions(projectId:string, decisions:Decision[]) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const decision of decisions) {
        if (decision.task.projectId !== projectId || !['approve','accept','revise'].includes(decision.type)) continue;
        const source=decision.task.runs.findLast(run=>run.status==='succeeded' && run.digest);
        const body = [decision.task.title,decision.type,decision.reason,source && 'Evidence '+source.id+' '+source.digest].filter(Boolean).join('\n');
        const provenance: DecisionSource = {taskId:decision.task.id,taskVersion:decision.task.version,recordedAt:decision.task.updatedAt,
          kind:decision.type,...(source?.digest && {artifact:{runId:source.id,digest:source.digest}})};
        checkedContent(body);
        const evidence = JSON.stringify(provenance);
        const inserted = this.db.prepare('INSERT OR IGNORE INTO decisions(project,id,body,source) VALUES(?,?,?,?)')
          .run(projectId,decision.commandId,body,evidence);
        if (inserted.changes) this.db.prepare('INSERT INTO decision_fts VALUES(?,?,?)').run(projectId,decision.commandId,body);
        else this.db.prepare('UPDATE decisions SET source=? WHERE project=? AND id=? AND body=? AND source IS NULL')
          .run(evidence,projectId,decision.commandId,body);
      }
      this.db.exec('COMMIT');
    } catch(error) { this.db.exec('ROLLBACK'); throw error; }
  }
  memoryRevision(projectId:string) {
    return Number(this.db.prepare('SELECT coalesce(max(rowid),0) AS revision FROM decisions WHERE project=?').get(projectId)?.revision);
  }
  projectMemoryEntries(projectId:string,id?:string) {
    const rows=id===undefined
      ? this.db.prepare('SELECT * FROM decisions WHERE project=? AND memory_id IS NOT NULL AND retired_at IS NULL ORDER BY rowid DESC').all(projectId)
      : this.db.prepare('SELECT * FROM decisions WHERE project=? AND memory_id=? ORDER BY memory_version DESC').all(projectId,id);
    return rows.map(projectMemoryEntry);
  }
  projectMemoryReceipt(projectId:string,input:MemoryWrite) {
    const row=this.db.prepare(`SELECT decisions.*,receipt.signature FROM project_memory_receipts receipt
      JOIN decisions ON decisions.project=receipt.project AND decisions.id=receipt.decision_id
      WHERE receipt.project=? AND receipt.command_id=?`).get(projectId,input.commandId);
    if(!row)return undefined;
    if(row.signature!==commandSignature(input))throw new ProjectMemoryError(409,'This command ID was used with different project memory input');
    return projectMemoryEntry(row);
  }
  writeProjectMemory(projectId:string,input:MemoryWrite):ProjectMemoryEntry {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const prior=this.projectMemoryReceipt(projectId,input);
      if(prior){
        this.db.exec('COMMIT');
        return prior;
      }
      let entry:ProjectMemoryEntry;
      let previousId:SQLOutputValue|undefined;
      const recordedAt=new Date().toISOString();
      if(input.type==='propose'){
        entry={id:randomUUID(),version:1,status:'proposed',text:input.source.quote,source:{kind:'conversation',...input.source},recordedAt};
      }else if(input.type==='propose-agent'){
        entry={id:randomUUID(),version:1,status:'proposed',text:input.text,source:input.source,recordedAt};
      }else{
        const row=this.db.prepare('SELECT * FROM decisions WHERE project=? AND memory_id=? AND retired_at IS NULL').get(projectId,input.id);
        if(!row)throw new ProjectMemoryError(404,'Project memory was not found');
        const previous=projectMemoryEntry(row);
        if(previous.version!==input.expectedVersion)throw new ProjectMemoryError(409,'Project memory changed. Reload the latest version.');
        if(previous.status==='revoked' || input.type==='confirm'&&previous.status!=='proposed' || input.type==='correct'&&previous.status!=='active'){
          throw new ProjectMemoryError(409,'This project memory status no longer allows that command');
        }
        previousId=row.id;
        entry={...previous,version:previous.version+1,supersedesVersion:previous.version,
          status:input.type==='revoke'?'revoked':'active',recordedAt};
        if(input.type==='correct')Object.assign(entry,{text:input.text,source:{kind:'correction',digest:sha256(input.text)}});
      }
      const decisionId='memory:'+entry.id+':'+entry.version;
      const revision=this.db.prepare(`INSERT INTO decisions(project,id,body,source,memory_id,memory_version,memory_status,memory_recorded_at)
        VALUES(?,?,?,?,?,?,?,?)`).run(projectId,decisionId,entry.text,JSON.stringify(entry.source),entry.id,entry.version,entry.status,recordedAt).lastInsertRowid;
      if(previousId!==undefined)this.db.prepare('UPDATE decisions SET retired_at=? WHERE project=? AND id=?').run(revision,projectId,previousId);
      if(entry.status==='active')this.db.prepare('INSERT INTO decision_fts VALUES(?,?,?)').run(projectId,decisionId,entry.text);
      this.db.prepare('INSERT INTO project_memory_receipts VALUES(?,?,?,?)').run(projectId,input.commandId,commandSignature(input),decisionId);
      this.db.exec('COMMIT');
      return entry;
    }catch(error){
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  search(projectId:string, query:string, revision=Number.MAX_SAFE_INTEGER) {
    const terms = query.match(/[\p{L}\p{N}_]+/gu)?.slice(0,16);
    if (!terms?.length) return [];
    // unicode61 keeps continuous Han characters in one token, including whole sentences.
    const han = /\p{Script=Han}/u;
    const fragments = terms.filter(term=>han.test(term));
    const words = terms.filter(term=>!han.test(term));
    const position = (fragment:string)=>/[a-z]/i.test(fragment)?'instr(lower(decisions.body),lower(?))':'instr(decisions.body,?)';
    const filters = ['decisions.project=?',visibleAtRevision,...fragments.map(term=>position(term)+'>0')];
    const values:(string|number)[] = [projectId,revision,revision,...fragments];
    let from = 'decisions', order = 'decisions.rowid DESC';
    if (words.length) {
      from = 'decision_fts JOIN decisions ON decisions.project=decision_fts.project AND decisions.id=decision_fts.id';
      filters.push('decision_fts MATCH ?');
      values.push(words.map(word=>'"'+word+'"').join(' AND '));
      if (!fragments.length) order = 'rank';
    }
    const start = fragments.length ? `max(1,${position(fragments[0])}-96)` : '1';
    if (fragments.length) values.unshift(fragments[0]);
    return this.db.prepare(`SELECT coalesce(decisions.memory_id,decisions.id) AS id,substr(decisions.body,${start},512) AS text,
      decisions.source,decisions.memory_id,decisions.memory_version
      FROM ${from} WHERE ${filters.join(' AND ')} ORDER BY ${order} LIMIT 10`)
      .all(...values).map(row=>({id:row.id as string,text:row.text as string,source:sourceFrom(row)}));
  }
  memory(projectId:string,id:string) {
    return this.memoryEntry(projectId,id)?.text;
  }
  memoryEntry(projectId:string,id:string,revision=Number.MAX_SAFE_INTEGER) {
    const lookup=(column:'id'|'memory_id')=>this.db.prepare(`SELECT body,source,memory_id,memory_version FROM decisions
      WHERE project=? AND ${column}=? AND ${visibleAtRevision}`).get(projectId,id,revision,revision);
    const row=lookup('id')??lookup('memory_id');
    return row && {text:row.body as string,source:sourceFrom(row)};
  }
  brief(projectId:string,revision=Number.MAX_SAFE_INTEGER) {
    const rows=this.db.prepare(`SELECT * FROM decisions WHERE project=? AND ${visibleAtRevision} ORDER BY rowid DESC LIMIT 12`)
      .all(projectId,revision,revision);
    return boundedBrief(rows).brief;
  }
  projectMemorySnapshot(projectId:string,previous:readonly ProjectMemoryReference[]=[]):ProjectMemorySnapshot {
    const revision=this.memoryRevision(projectId);
    const candidates=`project=? AND memory_id IS NOT NULL AND ${visibleAtRevision}`;
    const rows=this.db.prepare(`SELECT * FROM decisions WHERE ${candidates} ORDER BY rowid DESC LIMIT 12`)
      .all(projectId,revision,revision);
    const sampled=boundedBrief(rows);
    const activeCount=rows.length<12?rows.length:Number(this.db.prepare(`SELECT count(*) AS total FROM decisions WHERE ${candidates}`)
      .get(projectId,revision,revision)?.total);
    const outsideCandidateCount=activeCount-sampled.entries.length;
    if(!outsideCandidateCount)return {revision,...sampled};
    const sampledIds=new Set(sampled.entries.map(entry=>entry.id));
    const current=this.db.prepare(`SELECT 1 FROM decisions WHERE ${candidates}
      AND memory_id=? AND memory_version=? AND json_extract(source,'$.digest')=?`);
    const retained=previous.filter(ref=>!sampledIds.has(ref.id)&&current.get(projectId,revision,revision,ref.id,ref.version,ref.sourceDigest));
    return {revision,...sampled,outsideCandidateCount,...(retained.length&&{retained})};
  }
  audit({runId,projectId,step,tool,outcome,source}: Audit) {
    this.db.prepare('INSERT INTO gateway_audit(run,tool,allowed,time,project,step,outcome,source) VALUES(?,?,?,?,?,?,?,?)')
      .run(runId,tool,Number(outcome==='allowed'),Date.now(),projectId,step,outcome,source??null);
  }
  auditForRun(projectId:string,runId:string): HarnessGatewayAudit[] {
    return this.db.prepare('SELECT tool,step,outcome,source,time FROM gateway_audit WHERE project=? AND run=? ORDER BY rowid DESC LIMIT 200')
      .all(projectId,runId).reverse() as HarnessGatewayAudit[];
  }
  close() { this.db.close(); }
}
