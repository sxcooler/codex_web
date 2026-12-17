import { createRequire } from 'node:module';
import { lstat,readFile,realpath,readlink } from 'node:fs/promises';
import { dirname,join,resolve } from 'node:path';
import { gitUnmerged,parseGitStatus,pathKey,sensitivePath,type Projects } from '../../projects.ts';
import type { GitProgress,GitState } from './contracts.ts';
import { fail,gitRunner,sha256,type GitContext } from './context.ts';

const require=createRequire(import.meta.url);
const semver=require('semver') as {gte:(a:string,b:string)=>boolean;valid:(value:string)=>string|null};
const minimum=require('../../../package.json').gitMinimumVersions as {write:string;push:string;rebase:string};
export function gitSupports(version:string,action:keyof typeof minimum='write'){
  return !!semver.valid(version)&&semver.gte(version,minimum[action]);
}
export type Location=Awaited<ReturnType<Projects['gitLocation']>>;
type Runner=ReturnType<typeof gitRunner>;
const lines=(value:string)=>value.split(/\r?\n/).filter(Boolean);
const oid=/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
export const restricted=(name:string)=>!name||/[\\:\x00-\x1f\x7f]/.test(name)||name.split('/').some(p=>!p||p==='.'||p==='..')||sensitivePath(name);
async function fileStamp(root:string,name:string){
  const file=join(root,name);
  try{
    const stat=await lstat(file,{bigint:true});
    if(pathKey(await realpath(dirname(file)))!==pathKey(resolve(dirname(file))))fail('A changed file is outside the worktree.');
    const stamp=[stat.mode,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(':');
    if(stat.isSymbolicLink())return stamp+sha256(await readlink(file));
    if(!stat.isFile()||stat.size>12*1024*1024)return stamp;
    return stamp+sha256(await readFile(file));
  }catch(error:any){if(error.code==='ENOENT'||error.code==='ENOTDIR')return 'absent';throw error;}
}

async function readFiles(root:string,runner:Runner){
  const [status,index]=await Promise.all([
    runner.bytes(['status','--porcelain=v1','-z','--untracked-files=all','--renames','--ignore-submodules=none']),
    runner.bytes(['ls-files','--stage','-z']),
  ]);
  if(!status.equals(Buffer.from(status.toString())))fail('Unsupported filename encoding. Use Git locally.');
  const entries=parseGitStatus(status.toString()),files:GitState['files']=[],conflicts=new Set<string>(),unmerged=new Set<string>();
  let hidden=0,restrictedStaged=0,restrictedConflicts=0;
  for(const record of index.toString().split('\0')){
    if(/^\d+ [\da-f]+ [123]\t/.test(record))unmerged.add(record.slice(record.indexOf('\t')+1));
  }
  const stamps:string[]=[];
  for(let i=0;i<entries.length;i+=8){
    await Promise.all(entries.slice(i,i+8).map(async(entry,offset)=>{
      const conflict=unmerged.has(entry.path)||gitUnmerged(entry);
      if(restricted(entry.path)||entry.originalPath&&restricted(entry.originalPath)){
        hidden++;
        if(conflict)restrictedConflicts++;
        else if(![' ','?'].includes(entry.index))restrictedStaged++;
      }else{
        if(conflict)conflicts.add(entry.path);else files.push(entry);
        stamps[i+offset]=await fileStamp(root,entry.path);
      }
    }));
  }
  if(unmerged.size!==conflicts.size+restrictedConflicts)fail('Git index changed during the read. Refresh to retry.');
  return {files,conflicts:[...conflicts],restricted:hidden,restrictedStaged,restrictedConflicts,
    digest:sha256(JSON.stringify([sha256(status),sha256(index),stamps]))};
}

export type Pause={target?:string;kind:string;marker:string;owner:string;id:string};
async function operation(dir:string,runner:Runner,state:GitState,pause?:Pause){
  const read=async(name:string)=>{
    try{
      const path=join(dir,name),info=await lstat(path);
      if(!info.isFile()||info.size>1024*1024||pathKey(await realpath(path))!==pathKey(resolve(path)))fail('Invalid Git operation metadata.');
      return (await readFile(path,'utf8')).trim();
    }catch(error:any){if(error.code==='ENOENT')return '';throw error;}
  };
  const incarnation=async(name:string)=>{
    try{
      const info=await lstat(join(dir,name),{bigint:true});
      return [info.dev,info.ino,info.birthtimeNs].join(':');
    }catch(error:any){if(error.code==='ENOENT')return '';throw error;}
  };
  let marker='',progress:GitProgress|undefined;
  const [base,original,target,merge,pick,revert,am,sequencer]=await Promise.all(
    ['rebase-merge/onto','rebase-merge/orig-head','rebase-merge/head-name','MERGE_HEAD','CHERRY_PICK_HEAD','REVERT_HEAD','rebase-apply/next','sequencer/head'].map(read));
  const conflicted=!!(state.conflicts.length||state.restrictedConflicts);
  const staged=!!state.restrictedStaged||state.files.some(file=>file.index!==' '&&file.index!=='?');
  if(base){
    const [step,total,current]=await Promise.all(['rebase-merge/msgnum','rebase-merge/end','REBASE_HEAD'].map(read));
    marker=sha256(JSON.stringify([base,original,target,step,current,await incarnation('rebase-merge')]));
    progress={kind:'rebase',step:Number(step),total:Number(total),current:oid.test(current)?current:undefined,target:base,
      owned:false,empty:!!current&&!conflicted&&!staged};
    if(progress.current)progress.subject=(await runner.git(['log','-1','--format=%s',progress.current,'--'])).trim();
  }else if(merge){
    marker=sha256(state.head+'\0'+merge+'\0'+await incarnation('MERGE_HEAD'));
    progress={kind:'merge',current:state.head,target:merge,owned:false};
  }else if(pick||revert||am||sequencer){
    progress={kind:'conflict',owned:false};
  }else if(pause?.kind==='squash'&&(staged||conflicted)){
    marker=sha256('squash:'+state.head+':'+await incarnation('SQUASH_MSG')+':'+await incarnation('index'));
    progress={kind:'merge',current:state.head,owned:false,squash:true,target:pause.target,
      message:pause.target?'Squash merge '+pause.target.slice(0,12):undefined};
  }else if(conflicted){
    marker=sha256('stash:'+state.head+':'+await incarnation('index'));
    progress={kind:pause?.kind==='stash'?'stash':'conflict',owned:false};
  }
  return {progress,marker};
}

export async function readState(location:Location,pause?:Pause){
  if(!location.isRepository)fail('Select a Git repository.');
  const runner=gitRunner(location.path),{git}=runner;
  const [versionText,symbol,headText,refsText,remoteText,config,changes,stashText,policy]=await Promise.all([
    git(['--version']),git(['symbolic-ref','-q','HEAD'],{allowed:[1]}),
    git(['rev-parse','--verify','--quiet','HEAD^{commit}'],{allowed:[1]}),
    git(['for-each-ref','--format=%(refname)%00%(objectname)%00%(symref)%00%(upstream)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(worktreepath)',
      'refs/heads','refs/remotes','refs/tags','refs/codex-web/recovery']),
    git(['remote']),git(['config','-z','--list']),readFiles(location.path,runner),
    git(['stash','list','--format=%H%x00%s']),git(['config','--get-all','codexweb.protectedBranch'],{allowed:[1]}),
  ]);
  const gitVersion=versionText.match(/^git version (\d+\.\d+\.\d+)(?=\.windows\.|\s|$)/)?.[1]??'';
  const writable=gitSupports(gitVersion);
  const branch=symbol.trim().replace(/^refs\/heads\//,''),head=headText.trim();
  const rules=new Set(['main','master',...lines(policy)]),remotes=lines(remoteText);
  const rows=lines(refsText).map(row=>row.split('\0'));
  const protectedName=(name:string)=>rules.has(name)||[...rules].some(rule=>rule.endsWith('/*')&&name.startsWith(rule.slice(0,-1)));
  for(const [ref,,sym] of rows)if(ref.startsWith('refs/remotes/')&&ref.endsWith('/HEAD')&&sym.startsWith(ref.slice(0,-4)))rules.add(sym.slice(ref.length-4));
  const {digest,...visible}=changes;
  const state:GitState={identity:location.identity,gitVersion,writable,version:'',head,branch,
    ...visible,refs:[],remotes,stashes:[],recovery:[],message:'',subject:'',protected:protectedName(branch)};
  if(!writable)state.reason='Git '+minimum.write+' or later is required.';
  const recoveries=new Map<string,string>();
  for(const [ref,id,sym,upstream,remote,remoteRef,occupied] of rows){
    if(ref.startsWith('refs/codex-web/recovery/')){if(!sym)recoveries.set(ref.slice('refs/codex-web/recovery/'.length),id);continue;}
    if(sym)continue;
    const name=ref.replace(/^refs\/(?:heads|remotes|tags)\//,''),local=ref.startsWith('refs/heads/');
    const short=upstream.replace(/^refs\/(?:heads|remotes)\//,'');
    const remoteName=remotes.find(r=>name.startsWith(r+'/'));
    state.refs.push({name,ref,oid:id,protected:protectedName(!local&&remoteName?name.slice(remoteName.length+1):name),occupied:!!occupied,upstream:short||undefined});
    if(ref===symbol.trim()&&upstream){
      state.upstream=short;state.upstreamRef=upstream;state.upstreamRemote=remote;state.upstreamRemoteRef=remoteRef;
    }
  }
  for(const record of lines(stashText)){
    const [id,subject]=record.split('\0');
    if(oid.test(id))state.stashes.push({oid:id,subject});
  }
  const upstream=state.refs.find(ref=>ref.ref===state.upstreamRef);
  if(head){
    const [message,counts]=await Promise.all([git(['log','-1','--format=%B',head,'--']),
      upstream?git(['rev-list','--left-right','--count',head+'...'+upstream.oid,'--']):'']);
    state.message=message.replace(/\n+$/,'');state.subject=state.message.split('\n')[0];
    if(counts)[state.ahead,state.behind]=counts.trim().split(/\s+/).map(Number);
  }else if(!branch||state.refs.some(r=>r.ref===symbol.trim()))fail('Cannot verify Git HEAD.');
  const {progress,marker}=await operation(location.gitDir,runner,state,pause);
  state.progress=progress;
  // Hash configuration (including remote destinations), never return it to the client.
  state.version=sha256(JSON.stringify([state.identity,gitVersion,head,symbol,digest,refsText,stashText,sha256(config),progress,marker]));
  const remoteVersion=sha256(JSON.stringify([config.split('\0').filter(key=>/^(remote\.|url\.)/.test(key)),remotes]));
  return {state,runner,recoveries,marker,remoteVersion};
}

// A local branch or an unpublished tag keeps its old history and must be called out
// in the review. Only verified publication evidence is a reason to forbid a rewrite.
export async function retainedRefs(c:GitContext,base?:string){
  const branch='refs/heads/'+c.state.branch;
  const oldest=base?lines(await c.git(['rev-list','--reverse',base+'..'+c.state.head,'--']))[0]:c.state.head;
  if(!oldest)return [];
  return lines(await c.git(['for-each-ref','--format=%(refname)','--contains',oldest,'refs/heads','refs/tags']))
    .filter(ref=>ref!==branch);
}

export async function checkRewrite(context:GitContext,knownTips:string[],base?:string){
  const {state,git}=context;
  if(!state.head||!state.branch||state.protected)fail('Choose a local, unprotected branch before rewriting history.');
  if(base&&!gitSupports(state.gitVersion,'rebase'))fail('Rebase requires Git '+minimum.rebase+' or later.');
  if(state.remotes.length&&(!state.fetchedAt||Date.now()-state.fetchedAt>15*60_000))fail('Fetch all remotes to verify shared history before rewriting.');
  if((await git(['rev-parse','--is-shallow-repository'])).trim()!=='false')fail('Shared history cannot be verified in a shallow repository.');
  if(base&&!oid.test(base))fail('Invalid rebase base.');
  const range=base?['rev-list',base+'..'+state.head]:['rev-list','--max-count=1',state.head];
  const affected=base?lines(await git(range)):[state.head];
  if(!affected.length)return;
  // A shared ancestor can be in the middle of a rebase range. Exclude every known publication tip.
  const local=new Set(lines(await git([...range,'--not','--remotes','--stdin'],{input:knownTips.map(id=>'^'+id+'\n').join('')})));
  if(affected.some(commit=>!local.has(commit)))fail('This history is already shared. Create a new commit instead.');
}
