import {cp,lstat,mkdir,mkdtemp,open,realpath,readdir,rm} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createServer} from 'node:net';
import {delimiter,isAbsolute,join,relative,resolve,sep,toNamespacedPath} from 'node:path';
import {statSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {isDeepStrictEqual} from 'node:util';
import {AppServer} from '../../src/codex/app-server.ts';
import {WEB_CLIENT_NAME} from '../../src/codex/client-info.ts';
import {assertCodexVersion,resolveCodexExecutable} from '../../src/codex/executable.ts';
import {Projects} from '../../src/projects.ts';
import {rootKey} from '../../src/server/project-catalog.ts';
import {discoverPortableCodex} from '../../scripts/portable.ts';

type NativePeer={initialize:()=>Promise<unknown>;request:(method:string,params:unknown,timeoutMs?:number)=>Promise<unknown>;close:()=>Promise<void>};
type NativeProject={id:string;roots:Array<{path:string}>};
type Mapping={native_home:string;workspace_id:string;native_project_id:string|null;idempotency_key:string;suppressed:number};
type Account={userId:string;accountId:string;origin:string};
type NativeThread={id:string;cwd:string;path:string|null;projectId:string|null;createdAt:number;ephemeral:boolean;archived:boolean};
type ThreadFilter={cwd:string[]}|{projectId:string}|{includedThreadIds:string[]};
type Snapshot={home:string;projects:NativeProject[];account?:Account;threads:Set<string>;startedAt:number};
type Receipt={scope:string;threadId:string;account:string|null};
type OpenNative=(cwd:string)=>Promise<NativePeer|undefined>;
type QaPaths={root:string;workRoot:string;dataDir:string;portable?:string;port:number;origin:string};
export type RealCliQa=QaPaths&{startWeb:(launch:()=>Promise<void>,stop:()=>Promise<void>)=>Promise<void>;stopWeb:()=>Promise<void>;
  registerNativeCleanup:(cleanup:()=>Promise<void>)=>void};

const isRecord=(value:unknown):value is Record<string,unknown>=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const notFound=(error:unknown)=>(error as NodeJS.ErrnoException)?.code==='ENOENT';
const samePath=(left:string,right:string)=>rootKey(left)===rootKey(right);
const cwdFilter=(dirs:string[]):ThreadFilter=>({cwd:[...new Set(dirs.flatMap(cwd=>[cwd,toNamespacedPath(cwd)]))]});
const sourceKinds=['cli','vscode','exec','appServer','subAgent','subAgentReview','subAgentCompact','subAgentThreadSpawn','subAgentOther','unknown'];
const threadDeleteTimeoutMs=240_000;
const within=(root:string,path:string)=>{
  const rel=relative(rootKey(root),rootKey(path));
  return !isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+sep);
};

async function directory(path:string){
  const stat=await lstat(path,{bigint:true});
  if(!stat.isDirectory()||stat.isSymbolicLink()||!samePath(path,await realpath(path)))throw Error('Unsafe QA directory: '+path);
  return ()=>verifyDirectory(path,stat.dev,stat.ino);
}

async function verifyDirectory(path:string,device:bigint,inode:bigint){
  const current=await lstat(path,{bigint:true});
  if(!current.isDirectory()||current.isSymbolicLink()||current.dev!==device||current.ino!==inode||!samePath(path,await realpath(path)))
    throw Error('QA directory was moved or replaced: '+path);
}

async function reservePort(){
  const socket=createServer();
  await new Promise<void>((done,fail)=>socket.once('error',fail).listen(0,'127.0.0.1',done));
  const address=socket.address();
  await new Promise<void>((done,fail)=>socket.close(error=>error?fail(error):done()));
  if(!address||typeof address==='string')throw Error('Could not allocate a QA loopback port');
  return address.port;
}

function sourceCodexExecutable(){
  const command=resolveCodexExecutable();
  const names=process.platform==='win32'&&!/\.(?:exe|com)$/i.test(command)?[command,command+'.exe']:[command];
  const paths=names.flatMap(name=>isAbsolute(name)?[name]:(process.env.PATH??'').split(delimiter).filter(isAbsolute).map(dir=>join(dir,name)));
  const executable=paths.find(path=>{try{return statSync(path).isFile();}catch{return false;}});
  if(executable)try{
    assertCodexVersion(execFileSync(executable,['--version'],{encoding:'utf8',timeout:10_000,maxBuffer:16_384,windowsHide:true}));
    return executable;
  }catch{/* Source Web has no active Codex adapter for an invalid executable. */}
}

async function readProjects(peer:NativePeer){
  const projects:NativeProject[]=[],ids=new Set<string>(),cursors=new Set<string>();
  let cursor:string|null=null;
  for(let n=0;n<100;n++){
    const value=await peer.request('project/list',{cursor,limit:100});
    if(!isRecord(value)||!Array.isArray(value.data))throw Error('Invalid QA native project directory');
    for(const row of value.data){
      if(!isRecord(row)||typeof row.id!=='string'||!row.id||ids.has(row.id)||!Array.isArray(row.roots)||
         !row.roots.every(root=>isRecord(root)&&typeof root.path==='string'&&isAbsolute(root.path)))throw Error('Invalid QA native project');
      ids.add(row.id);projects.push({id:row.id,roots:row.roots as NativeProject['roots']});
    }
    if(value.nextCursor==null)return projects;
    if(typeof value.nextCursor!=='string'||!value.nextCursor||cursors.has(value.nextCursor))throw Error('Invalid QA native project cursor');
    cursor=value.nextCursor;cursors.add(cursor);
  }
  throw Error('QA native project directory exceeded its page limit');
}

async function nativeHome(peer:NativePeer){
  const init=await peer.initialize();
  if(!isRecord(init)||typeof init.codexHome!=='string'||!isAbsolute(init.codexHome))throw Error('Could not verify the QA native home');
  return init.codexHome;
}

async function nativeAccount(peer:NativePeer):Promise<Account|undefined>{
  const reply=await peer.request('account/read',{refreshToken:false});
  if(!isRecord(reply)||!isRecord(reply.account)||reply.account.type!=='chatgpt'||!isRecord(reply.workspaceRouting))return;
  const {userId,workspaceRouting:{chatgptAccountId:accountId,backendOrigin:origin}}=reply;
  if(typeof userId==='string'&&userId&&typeof accountId==='string'&&accountId&&typeof origin==='string'&&origin)return {userId,accountId,origin};
}

function threadHeader(row:unknown,archived:boolean):NativeThread{
  if(!isRecord(row)||typeof row.id!=='string'||!row.id||typeof row.cwd!=='string'||!isAbsolute(row.cwd)||
     !(row.path==null||typeof row.path==='string'&&isAbsolute(row.path))||!(row.projectId==null||typeof row.projectId==='string')||
     typeof row.createdAt!=='number'||!Number.isSafeInteger(row.createdAt)||typeof row.ephemeral!=='boolean')throw Error('Invalid QA native thread header');
  return {id:row.id,cwd:row.cwd,path:row.path??null,projectId:row.projectId??null,createdAt:row.createdAt,ephemeral:row.ephemeral,archived};
}

function sameThread(left:NativeThread,right:NativeThread){
  const comparable=({cwd,path,...thread}:NativeThread)=>({...thread,cwd:rootKey(cwd),path:path&&rootKey(path)});
  return isDeepStrictEqual(comparable(left),comparable(right));
}

async function readThreads(peer:NativePeer,filter:ThreadFilter){
  const threads=new Map<string,NativeThread>();
  for(const archived of [false,true]){
    const cursors=new Set<string>();
    let cursor:string|null=null;
    for(let page=0;;page++){
      if(page===100)throw Error('QA native thread directory exceeded its page limit');
      const value=await peer.request('thread/list',{...filter,archived,cursor,limit:100,sourceKinds,modelProviders:[],useStateDbOnly:true});
      if(!isRecord(value)||!Array.isArray(value.data))throw Error('Invalid QA native thread directory');
      for(const row of value.data){
        const thread=threadHeader(row,archived);
        const matches='cwd' in filter?filter.cwd.some(cwd=>samePath(cwd,thread.cwd)):
          'projectId' in filter?filter.projectId===thread.projectId:filter.includedThreadIds.includes(thread.id);
        if(!matches||threads.has(thread.id))throw Error('Invalid QA native thread directory scope: '+thread.id);
        threads.set(thread.id,thread);
      }
      if(value.nextCursor==null)break;
      if(typeof value.nextCursor!=='string'||!value.nextCursor||cursors.has(value.nextCursor))throw Error('Invalid QA native thread cursor');
      cursor=value.nextCursor;cursors.add(cursor);
    }
  }
  return [...threads.values()];
}

async function readWebEvidence(dataDir:string):Promise<{mappings:Mapping[];receipts:Receipt[]}>{
  const path=join(dataDir,'metadata.sqlite');
  const stat=await lstat(path).catch(error=>{if(notFound(error))return null;throw error;});
  if(!stat)return {mappings:[],receipts:[]};
  if(!stat.isFile()||stat.isSymbolicLink()||!samePath(path,await realpath(path)))throw Error('Invalid QA Web metadata database');
  const db=new DatabaseSync(path,{readOnly:true});
  try{
    const mappings=db.prepare('SELECT native_home, workspace_id, native_project_id, idempotency_key, suppressed FROM project_sync').all() as Mapping[];
    const receipts=db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name='native_creation_receipts'").get()?
      db.prepare('SELECT DISTINCT scope, threadId, account FROM native_creation_receipts WHERE threadId IS NOT NULL').all() as Receipt[]:[];
    return {mappings,receipts};
  }
  finally{db.close();}
}

async function nativeDatabases(peer:NativePeer,home:string,cwd:string,sqliteHome?:string){
  const reply=await peer.request('config/read',{cwd,includeLayers:false});
  if(!isRecord(reply)||!isRecord(reply.config))throw Error('Could not verify the QA native SQLite configuration');
  const dirs=new Set<string>();
  for(const path of [reply.config.sqlite_home,sqliteHome,home]){
    if(path==null)continue;
    if(typeof path!=='string'||!isAbsolute(path))throw Error('Could not verify the QA native SQLite directory');
    const resolved=await realpath(path).catch(error=>{if(notFound(error))return null;throw error;});
    if(resolved)dirs.add(resolved);
  }
  const files:string[]=[];
  for(const dir of dirs)for(const entry of await readdir(dir,{withFileTypes:true})){
    if(entry.isFile()&&/^state_\d+\.sqlite$/.test(entry.name))files.push(join(dir,entry.name));
  }
  return files;
}

function stateThreads(databases:string[],filter:ThreadFilter){
  const [column,values]='cwd' in filter?['cwd',filter.cwd]:'projectId' in filter?['project_id',[filter.projectId]]:['id',filter.includedThreadIds];
  const collation=column==='cwd'&&process.platform==='win32'?' COLLATE NOCASE':'';
  const threads:NativeThread[]=[];
  for(const path of databases){
    const db=new DatabaseSync(path,{readOnly:true});
    try{
      if(!db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name='threads'").get())continue;
      const rows=db.prepare(`SELECT id,cwd,rollout_path,project_id,created_at,archived FROM threads
        WHERE ${column}${collation} IN (${values.map(()=>'?').join(',')})`).all(...values);
      for(const row of rows){
        if(row.archived!==0&&row.archived!==1)throw Error('Invalid QA native thread state');
        threads.push(threadHeader({id:row.id,cwd:row.cwd,path:row.rollout_path,projectId:row.project_id,createdAt:row.created_at,ephemeral:false},row.archived===1));
      }
    }finally{db.close();}
  }
  return threads;
}

async function discoverThreads(peer:NativePeer,databases:string[],filter:ThreadFilter){
  const threads=new Map((await readThreads(peer,filter)).map(thread=>[thread.id,thread]));
  // Native listings can omit threads that never received a first user message.
  for(const thread of stateThreads(databases,filter)){
    const known=threads.get(thread.id);
    if(known&&!sameThread(known,thread))throw Error('QA thread does not match native state: '+thread.id);
    if(!known)threads.set(thread.id,thread);
  }
  return [...threads.values()];
}

function verifyKey(databases:string[],key:string,id:string){
  // A matching workspace can also be adopted by synchronization. The native key proves creation.
  const found=new Set<unknown>();
  for(const path of databases){
    const db=new DatabaseSync(path,{readOnly:true});
    try{
      if(!db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name='project_idempotency_keys'").get())continue;
      for(const row of db.prepare('SELECT project_id FROM project_idempotency_keys WHERE key=?').all(key))found.add(row.project_id);
    }finally{db.close();}
  }
  if(found.size!==1||!found.has(id))throw Error('Could not prove registration of QA project '+id);
}

function verifyProjects(before:Snapshot,current:NativeProject[],workRoot:string,workspaces:Awaited<ReturnType<Projects['list']>>,mappings:Mapping[],databases:string[]){
  const original=new Set(before.projects.map(row=>row.id));
  const candidates=current.filter(row=>row.roots.some(root=>within(workRoot,root.path))||
    mappings.some(mapping=>mapping.native_project_id===row.id));
  if(mappings.some(mapping=>mapping.native_project_id&&!current.some(row=>row.id===mapping.native_project_id)))
    throw Error('QA project mapping could not be located in the native directory');
  return candidates.map(project=>{
    const path=project.roots[0]?.path;
    const workspace=path&&workspaces.find(row=>samePath(row.path,path));
    const match=workspace&&mappings.find(row=>row.workspace_id===workspace.id);
    if(!workspace||!match||match.suppressed||!match.idempotency_key||match.native_project_id&&match.native_project_id!==project.id||
       original.has(project.id)||project.roots.length!==1||current.some(row=>row.id!==project.id&&row.roots.some(root=>samePath(root.path,path))))
      throw Error('QA project does not own one private workspace: '+project.id);
    verifyKey(databases,match.idempotency_key,project.id);
    return {id:project.id,path};
  });
}

async function removeProjects(peer:NativePeer,databases:string[],verified:{id:string;path:string}[]){
  for(const {id,path} of verified){
    const latest=await readProjects(peer),project=latest.find(row=>row.id===id);
    if(project?.roots.length!==1||!samePath(project.roots[0].path,path)||!samePath(path,await realpath(path))||
       latest.some(row=>row.id!==id&&row.roots.some(root=>samePath(root.path,path))))throw Error('QA project roots changed before cleanup: '+id);
    if((await discoverThreads(peer,databases,{projectId:id})).length)throw Error('QA project contains threads before cleanup: '+id);
    await peer.request('project/delete',{projectId:id});
    if((await readProjects(peer)).some(row=>row.id===id||row.roots.some(root=>samePath(root.path,path))))throw Error('QA project cleanup could not be verified: '+id);
  }
}

async function verifyThread(peer:NativePeer,before:Snapshot,thread:NativeThread,dirs:string[],projects:{id:string;path:string}[],receiptOwned:boolean){
  const {id,cwd,path,projectId,createdAt,archived}=thread;
  const fail=()=>Error('Could not prove ownership of QA thread '+id);
  if(before.threads.has(id)||!dirs.some(dir=>samePath(dir,cwd))||!samePath(cwd,await realpath(cwd))||
     thread.ephemeral||createdAt<Math.floor(before.startedAt/1000)||!path?.endsWith('.jsonl')||
     (projectId&&!projects.some(project=>project.id===projectId&&samePath(project.path,cwd))))throw fail();
  const header=await peer.request('thread/read',{threadId:id,includeTurns:false});
  if(!isRecord(header)||!isRecord(header.thread)||!isRecord(header.thread.status)||
     !['idle','notLoaded'].includes(String(header.thread.status.type))||!sameThread(threadHeader(header.thread,archived),thread))throw fail();
  const rolloutRoot=join(before.home,archived?'archived_sessions':'sessions');
  if(!within(rolloutRoot,path)||!samePath(rolloutRoot,await realpath(rolloutRoot))||!samePath(path,await realpath(path))||!(await lstat(path)).isFile())throw fail();
  const file=await open(path,'r');
  try{
    const bytes=Buffer.alloc(64*1024);
    const {bytesRead}=await file.read(bytes);
    const end=bytes.subarray(0,bytesRead).indexOf(10);
    if(end<0)throw fail();
    const row:unknown=JSON.parse(bytes.subarray(0,end).toString('utf8'));
    if(!isRecord(row)||row.type!=='session_meta'||!isRecord(row.payload))throw fail();
    const {payload:meta}=row;
    const started=typeof meta.timestamp==='string'?Date.parse(meta.timestamp):NaN;
    const ownerMatches=before.account&&meta.creator_user_id===before.account.userId&&meta.creator_account_id===before.account.accountId;
    const verifiedReceipt=receiptOwned&&meta.creator_user_id==null&&meta.creator_account_id==null;
    if(meta.id!==id||meta.originator!==WEB_CLIENT_NAME||typeof meta.cwd!=='string'||!isAbsolute(meta.cwd)||!samePath(cwd,meta.cwd)||
       !(started>=before.startedAt)||!(ownerMatches||verifiedReceipt))throw fail();
  }finally{await file.close();}
  return path;
}

async function collectThreads(peer:NativePeer,databases:string[],dirs:string[],projects:{id:string;path:string}[],ids:string[]){
  const candidates=new Map<string,NativeThread>();
  const filters:ThreadFilter[]=[cwdFilter(dirs),...projects.map(({id})=>({projectId:id}))];
  for(let i=0;i<ids.length;i+=100)filters.push({includedThreadIds:ids.slice(i,i+100)});
  for(const filter of filters)for(const thread of await discoverThreads(peer,databases,filter)){
    const known=candidates.get(thread.id);
    if(known&&!sameThread(known,thread))throw Error('QA thread changed while verifying cleanup: '+thread.id);
    candidates.set(thread.id,thread);
  }
  return [...candidates.values()];
}

async function removeNative(peer:NativePeer,before:Snapshot,workRoot:string,dataDir:string,sqliteHome?:string){
  const {mappings,receipts}=await readWebEvidence(dataDir);
  const home=await nativeHome(peer);
  if(!samePath(home,before.home)||mappings.some(row=>!samePath(row.native_home,home))||receipts.some(row=>!samePath(row.scope,home)))
    throw Error('QA native home changed');
  const assertAccount=async()=>{
    if(!isDeepStrictEqual(await nativeAccount(peer),before.account))throw Error('QA native account changed');
  };
  await assertAccount();
  const workspaces=await new Projects(workRoot).list(),dirs=[workRoot,...workspaces.map(workspace=>workspace.path)];
  const databases=await nativeDatabases(peer,home,workRoot,sqliteHome);
  const projects=verifyProjects(before,await readProjects(peer),workRoot,workspaces,mappings,databases);
  const ids=receipts.map(row=>row.threadId);
  const account=before.account;
  // Web creation receipts bind the native thread to the account even on rollouts without creator fields.
  const accountKey=account&&'account-v2:'+createHash('sha256').update(JSON.stringify([account.userId,account.accountId,account.origin])).digest('hex');
  const receiptOwners=new Set(receipts.filter(row=>accountKey&&row.account===accountKey).map(row=>row.threadId));
  const threads=await collectThreads(peer,databases,dirs,projects,ids);
  for(const thread of threads)await verifyThread(peer,before,thread,dirs,projects,receiptOwners.has(thread.id));
  for(const thread of threads){
    const {id}=thread;
    await assertAccount();
    const path=await verifyThread(peer,before,thread,dirs,projects,receiptOwners.has(id));
    let unknown:unknown;
    try{await peer.request('thread/delete',{threadId:id},threadDeleteTimeoutMs);}
    catch(error){if((error as {code?:unknown})?.code===-32601)throw Error('QA thread deletion is unsupported: '+id,{cause:error});unknown=error;}
    const stillListed=(await discoverThreads(peer,databases,{includedThreadIds:[id]})).length>0;
    const fileRemains=await lstat(path).then(()=>true,error=>{if(notFound(error))return false;throw error;});
    if(stillListed||fileRemains)throw Error('QA thread cleanup could not be verified: '+id,{cause:unknown});
  }
  if((await collectThreads(peer,databases,dirs,projects,ids)).length)throw Error('QA threads appeared during cleanup');
  await assertAccount();
  await removeProjects(peer,databases,projects);
  if((await collectThreads(peer,databases,dirs,[],ids)).length)throw Error('QA threads appeared after project cleanup');
}

export async function withRealCliQa<T>(options:{portableDir?:string;openNative?:OpenNative},run:(qa:RealCliQa)=>Promise<T>):Promise<T>{
  const local=join(await realpath(resolve(import.meta.dirname,'../..')),'.local');
  await mkdir(local,{recursive:true});
  await directory(local);
  const root=await mkdtemp(join(local,'real-cli-qa-'));
  const verifyRoot=await directory(root);
  let verifyWork:Awaited<ReturnType<typeof directory>>|undefined,verifyData:typeof verifyWork;
  const portable=options.portableDir?join(root,'installation'):undefined;
  const workRoot=join(root,'work'),dataDir=portable?join(portable,'.local','web'):join(root,'web');
  let executable:Promise<string|undefined>|undefined;
  const sqliteHome=options.openNative?undefined:process.env.CODEX_SQLITE_HOME;
  const openNative=options.openNative??(async cwd=>{
    const path=await(executable??=portable?discoverPortableCodex():Promise.resolve(sourceCodexExecutable()));
    return path?new AppServer({executable:path,cwd}):undefined;
  });
  let before:Snapshot|undefined,started=false,stop:(()=>Promise<void>)|undefined,nativeCleanup:(()=>Promise<void>)|undefined;
  let failed=false,testError:unknown;
  const stopWeb=async()=>{
    const shutdown=stop;
    if(!shutdown)return;
    for(let attempt=0;;attempt++){
      try{await shutdown();stop=undefined;return;}
      catch(error){
        if(attempt===11||!(error instanceof Error)||!error.message.includes('Waiting for the owned native Codex process to confirm exit'))throw error;
        await delay(500);
      }
    }
  };
  try{
    if(portable){
      const source=await realpath(resolve(options.portableDir!));
      if(!(await lstat(join(source,'manifest.json'))).isFile()||await lstat(join(source,'.local')).catch(error=>{if(notFound(error))return null;throw error;}))
        throw Error('Supply a freshly extracted portable package');
      await cp(source,portable,{recursive:true});
    }
    await Promise.all([mkdir(workRoot),mkdir(dataDir,{recursive:true})]);
    [verifyWork,verifyData]=await Promise.all([directory(workRoot),directory(dataDir)]);
    const port=await reservePort();
    const paths={root,portable,workRoot,dataDir,port,origin:'http://localhost:'+port};
    return await run({...paths,stopWeb,registerNativeCleanup:cleanup=>{
      if(nativeCleanup)throw Error('QA native cleanup is already registered');
      nativeCleanup=cleanup;
    },startWeb:async(launch,shutdown)=>{
      if(stop)throw Error('QA Web is already running');
      if(!started){
        const peer=await openNative(workRoot);
        if(peer)try{
          const home=await nativeHome(peer),projects=await readProjects(peer),account=await nativeAccount(peer);
          const workspaces=await new Projects(workRoot).list();
          const databases=await nativeDatabases(peer,home,workRoot,sqliteHome);
          const threads=await discoverThreads(peer,databases,cwdFilter([workRoot,...workspaces.map(workspace=>workspace.path)]));
          before={home,projects,account,threads:new Set(threads.map(thread=>thread.id)),startedAt:Date.now()};
        }finally{await peer.close();}
        started=true;
      }
      stop=shutdown;
      await launch();
    }});
  }catch(error){failed=true;testError=error;throw error;}
  finally{
    try{
      await stopWeb();
      await verifyRoot();await verifyWork?.();await verifyData?.();
      await nativeCleanup?.();
      if(started){
        if(before){
          const peer=await openNative(workRoot);
          if(!peer)throw Error('Could not reopen the QA native directory');
          try{await removeNative(peer,before,workRoot,dataDir,sqliteHome);}finally{await peer.close();}
        }else{
          const {mappings,receipts}=await readWebEvidence(dataDir);
          if(mappings.length||receipts.length)throw Error('QA native mapping has no initial directory evidence');
        }
      }
      await verifyRoot();
      await rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:100});
    }catch(error){
      const cleanup=new Error(`QA cleanup could not be verified, retained ${root}. ${error instanceof Error?error.message:String(error)}`,{cause:error});
      if(failed)throw new AggregateError([testError,cleanup],cleanup.message);
      throw cleanup;
    }
  }
}
