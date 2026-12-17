import {execFile} from 'node:child_process';
import {lstat,readdir,realpath,rm} from 'node:fs/promises';
import {dirname,isAbsolute,join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {rootKey} from '../../src/server/project-catalog.ts';

type CleanupOptions={workRoot:string;cwd:string;store:string;dataDir:string;run:(args:string[])=>Promise<string>};
type Summary={conversation_id:string;workspace_uris:string|null;status:string;not_fully_idle:number;
  parent_conversation_id:string|null;winning_conversation_id:string|null;group_id:string|null};
const uuidPattern='[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const uuid=new RegExp('^'+uuidPattern+'$','i');
const isUuid=(id:unknown):id is string=>typeof id==='string'&&uuid.test(id);
const samePath=(a:string,b:string)=>rootKey(a)===rootKey(b);
const notFound=(error:unknown)=>(error as NodeJS.ErrnoException)?.code==='ENOENT';
const statPath=(path:string)=>lstat(path,{bigint:true}).catch(error=>{if(!notFound(error))throw error;return undefined;});

export function agyQaCommand(cli:{file:string;env:NodeJS.ProcessEnv},workRoot:string){
  return (args:string[],cwd=workRoot)=>{
    const child=promisify(execFile)(cli.file,args,{cwd,env:cli.env,encoding:'utf8',windowsHide:true,timeout:120_000,maxBuffer:256*1024});
    child.child.stdin?.end();
    return child;
  };
}

export async function inspectAgyQaCli(run:(args:string[])=>Promise<{stdout:string;stderr:string}>){
  const {stdout,stderr}=await run(['conversations','clean','--help']);
  const help=stdout+'\n'+stderr;
  if(!/--dry-run\b/.test(help))throw Error('The installed agy CLI cannot preview native conversation cleanup');
  if(!/--yes\b/.test(help))throw Error('The installed agy CLI cannot confirm exact-ID native conversation cleanup');
  return (await run(['--version'])).stdout.trim();
}

async function safePath(path:string,directory:boolean){
  const stat=await statPath(path);
  if(stat&&(!isAbsolute(path)||stat.isSymbolicLink()||!(directory?stat.isDirectory():stat.isFile())||!samePath(path,await realpath(path))))
    throw Error('Unsafe agy QA path: '+path);
  return stat;
}

async function readDb<T>(path:string,read:(db:DatabaseSync)=>T){
  if(!await safePath(path,false))return undefined;
  const db=new DatabaseSync(path,{readOnly:true,timeout:5000});
  try{return read(db);}finally{db.close();}
}

function listSummaries(store:string){
  return readDb(join(store,'conversation_summaries.db'),db=>{
    const rows=db.prepare(`SELECT conversation_id,workspace_uris,status,not_fully_idle,parent_conversation_id,winning_conversation_id,group_id
      FROM conversation_summaries`).all() as Summary[];
    const parents=db.prepare('SELECT conversation_id,parent_id FROM conversation_parents').all();
    return {rows,parents};
  });
}

function workspacePaths(row:Summary):string[]{
  if(!row.workspace_uris)return [];
  let uris:unknown;
  try{uris=JSON.parse(row.workspace_uris);}catch{return [];}
  if(!Array.isArray(uris))return [];
  return uris.map(uri=>{
    try{return typeof uri==='string'?fileURLToPath(uri):'';}
    catch{return '';}
  });
}

async function webIds(dataDir:string,cwd:string){
  const editor=await readDb(join(dataDir,'agent-conversations.sqlite'),db=>
    db.prepare("SELECT nativeId,cwd,writerOpen FROM chats WHERE agentId='antigravity' AND nativeId IS NOT NULL").all())??[];
  for(const row of editor)if(row.writerOpen!==0||typeof row.cwd!=='string'||!isAbsolute(row.cwd)||!samePath(row.cwd,cwd))
    throw Error('An agy Web receipt still has a writer or points outside the QA project');
  const owned=await readDb(join(dataDir,'metadata.sqlite'),db=>{
    if(!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='conversation_turn_foreground_owners'").get())return [];
    const rows=db.prepare("SELECT sessionId,contested FROM conversation_turn_foreground_owners WHERE agentId='antigravity'").all();
    if(rows.some(row=>row.contested!==0))throw Error('An agy QA native session has contested ownership');
    return rows;
  })??[];
  return [...editor.map(row=>row.nativeId),...owned.map(row=>row.sessionId)];
}

function previewIds(stdout:string){
  const lines=stdout.trim().split(/\r?\n/).filter(line=>line.trim());
  const count=lines[0]?.match(/^Matched (?:(\d+) conversation\(s\)|(\d+) main conversation\(s\) and (\d+) subagent\(s\)) to delete \([^()]+\):$/);
  if(!count||!/^\s*ID\s+SIZE\s+MODIFIED\s+ROLE\s+TITLE\s*$/.test(lines[1]??'')||lines.at(-1)!=='Dry run only; no changes made.')
    throw Error('Unverified agy QA cleanup preview');
  const rowPattern=new RegExp('^[\\s│├└─]*('+uuidPattern+')\\s{2,}','i');
  const ids=lines.slice(2,-1).map(line=>rowPattern.exec(line)?.[1]?.toLowerCase());
  if(ids.some(id=>!id)||new Set(ids).size!==ids.length||ids.length!==(count[1]?Number(count[1]):Number(count[2])+Number(count[3])))
    throw Error('Unverified agy QA cleanup preview rows');
  return ids as string[];
}

async function baselineIds(store:string,rows:Summary[]){
  const ids=new Set(rows.map(row=>row.conversation_id.toLowerCase()));
  for(const dir of ['brain','conversations','annotations']){
    const path=join(store,dir);
    if(await safePath(path,true))for(const name of await readdir(path)){
      const id=name.split('.')[0];
      if(isUuid(id))ids.add(id.toLowerCase());
    }
  }
  return ids;
}

export async function prepareAgyQaCleanup({workRoot,cwd,store,dataDir,run}:CleanupOptions){
  if(!isAbsolute(workRoot)||!samePath(dirname(cwd),workRoot))throw Error('The agy QA project is outside the run workspace');
  const work=await safePath(cwd,true),home=await safePath(store,true);
  if(!work)throw Error('QA project directory is missing');
  const prior=(await listSummaries(store))?.rows??[];
  const before=await baselineIds(store,prior);
  const external=new Set<string>();
  return {
    recordExternal(id:unknown){
      if(!isUuid(id))throw Error('The independent agy CLI did not report a native conversation ID');
      external.add(id.toLowerCase());
    },
    async remove(){
      const currentWork=await safePath(cwd,true),currentHome=await safePath(store,true);
      if(currentWork?.dev!==work.dev||currentWork.ino!==work.ino||home&&(currentHome?.dev!==home.dev||currentHome.ino!==home.ino))
        throw Error('The agy QA workspace or native store changed');
      const {rows,parents}=await listSummaries(store)??{rows:[],parents:[]};
      const receipts=[...await webIds(dataDir,cwd),...external];
      if(!receipts.every(isUuid))throw Error('Invalid agy QA native conversation ID');
      const registered=new Set(receipts.map(id=>id.toLowerCase()));
      const candidates=new Set<string>();
      const groups=new Set<string>();
      for(const row of rows){
        const paths=workspacePaths(row),inScope=paths.some(path=>path&&samePath(path,cwd));
        if(!inScope||before.has(row.conversation_id.toLowerCase()))continue;
        if(!isUuid(row.conversation_id)||row.conversation_id!==row.conversation_id.toLowerCase()||paths.some(path=>!path||!samePath(path,cwd))||
           row.status!=='CASCADE_RUN_STATUS_IDLE'||row.not_fully_idle!==0)throw Error('agy QA conversation is active or has mixed workspace ownership');
        const id=row.conversation_id.toLowerCase();
        candidates.add(id);
        if(row.group_id)groups.add(row.group_id);
      }
      if(registered.size!==candidates.size||[...registered].some(id=>!candidates.has(id)))
        throw Error('agy QA receipts and new exclusive native conversations do not match');
      if(!candidates.size)return;
      const contains=(id:unknown)=>typeof id==='string'&&candidates.has(id.toLowerCase());
      const linked=(id:unknown,related:unknown)=>typeof related==='string'&&related!==''&&contains(id)!==contains(related);
      if(rows.some(row=>linked(row.conversation_id,row.parent_conversation_id)||linked(row.conversation_id,row.winning_conversation_id)||
        row.group_id&&groups.has(row.group_id)&&!contains(row.conversation_id))||
        parents.some(row=>linked(row.conversation_id,row.parent_id)))throw Error('agy QA conversations share a native tree with unverified history');
      const brain=join(store,'brain'),brainRoot=await safePath(brain,true);
      const artifacts=new Map<string,NonNullable<typeof brainRoot>>();
      for(const id of candidates){
        const path=join(brain,id),stat=await safePath(path,true);
        if(stat)artifacts.set(path,stat);
      }
      const ids=[...candidates];
      const matched=previewIds(await run(['conversations','clean','--dry-run',...ids]));
      if(matched.length!==ids.length||matched.some(id=>!candidates.has(id)))throw Error('agy QA cleanup preview contains unverified conversations');
      let failure:unknown;
      try{await run(['conversations','clean','--yes',...ids]);}catch(error){failure=error;}
      const remaining=await listSummaries(store);
      if(!remaining||remaining.rows.some(row=>contains(row.conversation_id)))throw Error('agy QA summary cleanup could not be verified',{cause:failure});
      for(const id of ids){
        const paths=['.db','.db-shm','.db-wal','.pb'].map(ext=>join(store,'conversations',id+ext));
        paths.push(join(store,'annotations',id+'.pbtxt'));
        for(const file of paths)if(await statPath(file))throw Error('agy QA native history remains after cleanup: '+id,{cause:failure});
      }
      for(const [path,original] of artifacts){
        const parent=await safePath(brain,true),latest=await safePath(path,true);
        if(!latest||latest.dev!==original.dev||latest.ino!==original.ino||parent?.dev!==brainRoot?.dev||parent?.ino!==brainRoot?.ino)
          throw Error('An agy QA artifact directory changed before cleanup: '+path);
        await rm(path,{recursive:true});
        if(await statPath(path))throw Error('An agy QA artifact directory remains after cleanup: '+path);
      }
    },
  };
}
