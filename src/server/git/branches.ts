import type {GitAction,GitCommand,GitPreview,GitRef,GitResult} from './contracts.ts';
import {fail,type GitContext} from './context.ts';
import {executeConflict,previewConflict} from './branch-conflicts.ts';

const params:Partial<Record<GitAction,readonly string[]>>={
  switch:['ref'],create:['ref','name','track'],rename:['ref','name'],delete:['ref'],compare:['ref'],
  merge:['ref','ffOnly'],squashMerge:['ref'],rebase:['ref'],stash:['includeUntracked','message'],
  apply:['ref'],pop:['ref'],dropStash:['ref'],resolve:['paths','side','content','sourceVersion'],continue:[],abort:[],skip:[],
};
const mergeOptions=['-c','merge.renames=false','-c','merge.directoryRenames=false','-c','merge.conflictStyle=diff3','-c','rerere.enabled=false'];
const objectId=/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const diffOptions=['--no-ext-diff','--no-textconv','--no-color','--no-renames','--submodule=short'];
const basicDiff=['diff',...diffOptions];
const bounds={commits:200,files:4096,display:128*1024};

function validate(command:GitCommand){
  const allowed=params[command.action];
  if(!allowed || Object.keys(command).some(key=>key!=='action' && !allowed.includes(key)))fail('Unexpected branch operation parameters',400);
  for(const flag of [command.includeUntracked,command.track,command.ffOnly]){
    if(flag!==undefined && typeof flag!=='boolean')fail('Invalid branch operation option',400);
  }
  if(command.message!==undefined && (typeof command.message!=='string'||command.message.length>12000||command.message.includes('\0')))fail('Invalid stash message',400);
}

export function nulFields(bytes:Buffer){
  if(!bytes.length)return [];
  if(bytes.at(-1)!==0)fail('Git returned an incomplete list');
  try{return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes.subarray(0,-1)).split('\0');}
  catch{return fail('Git returned paths that are not representable as UTF-8');}
}

async function diffPaths(c:GitContext,old:string,next:string){
  return nulFields(await c.bytes([...basicDiff,'--name-only','-z',old,next,'--']));
}

function guardPaths(c:GitContext,paths:string[]){
  const unique=[...new Set(paths)];
  if(unique.length>bounds.files)fail('The affected path set exceeds the preview limit');
  if(unique.some(path=>c.restricted(path)))fail('This operation affects restricted paths. Handle it locally.');
  return unique;
}

async function listedRef(c:GitContext,ref:unknown){
  if(typeof ref!=='string' || !/^refs\/(heads|remotes|tags)\//.test(ref))fail('Select a listed Git reference',400);
  const entry=c.state.refs.find(item=>item.ref===ref);
  if(!entry)fail('The selected Git reference is unavailable');
  const raw=(await c.git(['rev-parse','--verify','--end-of-options',ref])).trim();
  if(raw!==entry.oid||!objectId.test(raw))fail('The selected Git reference changed. Review it again.');
  const current=(await c.git(['rev-parse','--verify','--end-of-options',`${raw}^{commit}`])).trim();
  if(!objectId.test(current))fail('Git did not return a commit for the selected reference');
  return {...entry,oid:current};
}

async function target(c:GitContext,ref:unknown,allowCommit=false):Promise<GitRef>{
  if(allowCommit && typeof ref==='string' && objectId.test(ref)){
    const oid=(await c.git(['rev-parse','--verify','--end-of-options',`${ref}^{commit}`])).trim();
    if(oid!==ref)fail('Select a commit ID',400);
    return {name:ref.slice(0,12),ref,oid};
  }
  return listedRef(c,ref);
}

async function localBranch(c:GitContext,ref:unknown){
  const entry=await listedRef(c,ref);
  if(!entry.ref.startsWith('refs/heads/'))fail('Select a local branch',400);
  return entry;
}

async function newBranchName(c:GitContext,name:unknown){
  if(typeof name!=='string'||!name||name.length>255||name[0]==='-'||name==='HEAD'||name==='@')fail('Enter a valid branch name',400);
  await c.git(['check-ref-format',`refs/heads/${name}`]);
  if(c.state.refs.some(item=>item.ref===`refs/heads/${name}`))fail('The branch already exists');
  return name;
}

async function cleanTracked(c:GitContext){
  if((await c.bytes(['status','--porcelain=v1','-z','--untracked-files=no','--ignore-submodules=none'])).length){
    const detail=c.state.files.filter(item=>item.index!=='?'||item.worktree!=='?').map(item=>item.path);
    fail(`Save or stash tracked changes before integrating or switching.${detail.length?` Affected files: ${detail.slice(0,8).join(', ')}`:''}`);
  }
}

async function guardUntracked(c:GitContext,paths:string[]){
  if(!paths.length)return;
  const ignoreCase=process.platform==='win32'||(await c.git(['config','--bool','--get','core.ignorecase'],{allowed:[1]})).trim()==='true';
  const normalize=(path:string)=>ignoreCase?path.toLowerCase():path;
  const affected=new Set(paths.map(normalize)),ancestors=new Set<string>();
  for(const path of affected){
    for(let slash=path.indexOf('/');slash>=0;slash=path.indexOf('/',slash+1))ancestors.add(path.slice(0,slash));
  }
  const overlaps=(path:string)=>{
    if(affected.has(path)||ancestors.has(path))return true;
    for(let slash=path.indexOf('/');slash>=0;slash=path.indexOf('/',slash+1)){
      if(affected.has(path.slice(0,slash)))return true;
    }
    return false;
  };
  const flags=nulFields(await c.bytes(['ls-files','-v','-z']));
  if(flags.some(record=>/^[Sa-z] /.test(record)&&overlaps(normalize(record.slice(2)))))fail('The affected index contains hidden working tree entries. Handle them locally.');
  // Without excludes this includes ignored files. Collapsed untracked directories are treated conservatively.
  const untracked=nulFields(await c.bytes(['ls-files','--others','--directory','--no-empty-directory','-z']));
  const collisions=untracked.filter(item=>overlaps(normalize(item.replace(/\/$/,''))));
  if(collisions.length){
    const visible=collisions.filter(path=>!c.restricted(path.replace(/\/$/,''))&&!path.endsWith('/')).slice(0,8);
    fail(`Untracked or ignored entries overlap the affected paths.${visible.length?` Visible files: ${visible.join(', ')}`:''}`);
  }
}

async function commitList(c:GitContext,include:string,exclude:string){
  const fields=nulFields(await c.bytes(['log','-z',`--max-count=${bounds.commits+1}`,'--format=%H%x00%s',include,'--not',exclude,'--']));
  if(fields.length%2||fields.length>bounds.commits*2)fail('The commit list exceeds the preview limit');
  const commits=[];
  for(let i=0;i<fields.length;i+=2){
    if(!objectId.test(fields[i]))fail('Git returned an invalid commit list');
    commits.push({id:fields[i],subject:fields[i+1]});
  }
  return commits;
}

async function compare(c:GitContext,ref:GitRef):Promise<GitPreview>{
  if(!c.state.head)fail('Create the first commit before comparing branches');
  const paths=await diffPaths(c,c.state.head,ref.oid);
  const visible=paths.filter(path=>!c.restricted(path));
  if(visible.length>bounds.files)fail('The changed file set exceeds the preview limit');
  const [incoming,outgoing]=await Promise.all([commitList(c,ref.oid,c.state.head),commitList(c,c.state.head,ref.oid)]);
  const hidden=paths.length-visible.length;
  const diff=hidden?'':await c.git([...basicDiff,c.state.head,ref.oid,'--']);
  const detail=hidden?`Diff omitted because ${hidden} changed paths are restricted.`:diff.length>bounds.display?'The diff preview is truncated.':undefined;
  return {title:`${c.state.branch?`refs/heads/${c.state.branch}`:`HEAD ${c.state.head}`} ↔ ${ref.ref}`,detail,files:visible,incoming,outgoing,diff:diff.slice(0,bounds.display)};
}

async function headPaths(c:GitContext,oid:string){
  return c.state.head?diffPaths(c,c.state.head,oid):nulFields(await c.bytes(['ls-tree','-r','--name-only','-z',oid]));
}

async function integrationPaths(c:GitContext,ref:GitRef,command:GitCommand){
  if(!c.state.head||!c.state.branch)fail('Check out a branch with at least one commit before integrating changes');
  await cleanTracked(c);
  const bases=(await c.git(['merge-base','--all',c.state.head,ref.oid],{allowed:[1]})).trim().split(/\s+/);
  if(!bases.every(base=>objectId.test(base)))fail('The branches do not share a verifiable merge base');
  if(command.ffOnly && !bases.includes(c.state.head))fail('The upstream cannot be fast-forwarded. Review a merge or rebase.');
  const paths=await headPaths(c,ref.oid);
  if(!command.ffOnly){
    for(const base of bases){
      paths.push(...await diffPaths(c,base,ref.oid),...await diffPaths(c,base,c.state.head));
    }
  }
  if(command.action==='rebase'){
    await c.checkRewrite(ref.oid);
    const commits=await commitList(c,c.state.head,ref.oid);
    if(commits.length){
      const history=await c.bytes(['diff-tree','--stdin','--root','-r','-m','--no-commit-id','--name-only','--no-renames','-z'],{input:commits.map(commit=>commit.id).join('\n')+'\n'});
      paths.push(...nulFields(history));
      if((await c.git(['rev-list','--merges','-1',c.state.head,'--not',ref.oid,'--'])).trim())fail('This rebase would replay merge commits. Use the local Git client to preserve their topology.');
    }
  }
  const files=guardPaths(c,paths);
  await guardUntracked(c,files);
  return files;
}

async function stashEntry(c:GitContext,ref:unknown){
  if(typeof ref!=='string'||!objectId.test(ref))fail('Select a listed stash',400);
  const stash=c.state.stashes.find(entry=>entry.oid===ref);
  if(!stash)fail('The selected stash is unavailable');
  return stash;
}

async function stashFiles(c:GitContext,oid:string){
  const ids=(await c.git(['rev-list','--parents','-1',oid])).trim().split(' ');
  if(ids[0]!==oid||ids.length<3||ids.length>4||!ids.every(id=>objectId.test(id)))fail('Git returned an unsupported stash structure');
  const [,base,index,untracked]=ids;
  const files=guardPaths(c,[...await diffPaths(c,base,oid),...await diffPaths(c,base,index),
    ...(untracked?nulFields(await c.bytes(['ls-tree','-r','--name-only','-z',untracked])):[])]);
  if(c.state.head){
    const currentChanges=await diffPaths(c,base,c.state.head);
    const protectedPaths=currentChanges.filter(c.restricted).map(path=>path.toLowerCase());
    if(protectedPaths.some(path=>files.some(file=>file.toLowerCase().startsWith(`${path}/`)||path.startsWith(`${file.toLowerCase()}/`)))){
      fail('The stash overlaps a restricted path in the current branch. Apply it locally.');
    }
  }
  return files;
}

function stashScope(c:GitContext,q:GitCommand){
  if(!c.state.head)fail('Create the first commit before stashing changes');
  if(c.state.restrictedStaged||c.state.restrictedConflicts)fail('There are restricted staged or conflicted changes. Handle them locally.');
  const files=c.state.files.filter(file=>q.includeUntracked||file.index!=='?'||file.worktree!=='?');
  const paths=guardPaths(c,files.flatMap(file=>file.originalPath?[file.path,file.originalPath]:[file.path]));
  if(!paths.length)fail('There are no visible changes to stash');
  return paths;
}

async function currentStashIndex(c:GitContext,oid:string){
  const oids=(await c.git(['stash','list','--format=%H'])).trim().split(/\r?\n/);
  const index=oids.indexOf(oid);
  if(index<0||oids.lastIndexOf(oid)!==index)fail('The stash is missing or appears multiple times');
  const ref=`stash@{${index}}`;
  if((await c.git(['rev-parse','--verify',ref])).trim()!==oid)fail('The stash list changed. Refresh and review it again.');
  return ref;
}

async function knownResolutionPaths(c:GitContext){
  const progress=c.state.progress!;
  if(progress.squash)return c.state.conflicts;
  if(progress.kind==='rebase'&&progress.current&&objectId.test(progress.current)){
    const bytes=await c.bytes(['diff-tree','--root','-r','--no-commit-id','--name-only','--no-renames','-z',progress.current,'--']);
    return nulFields(bytes);
  }
  if(progress.kind==='merge'&&progress.target&&objectId.test(progress.target)){
    const target=progress.target;
    const bases=(await c.git(['merge-base','--all',c.state.head,target])).trim().split(/\s+/);
    if(!bases.every(id=>objectId.test(id)))fail('The original merge paths cannot be verified');
    const files=[];
    for(const base of bases)files.push(...await diffPaths(c,base,target));
    return files;
  }
  return [];
}

async function progressFiles(c:GitContext,q:GitCommand){
  const {progress,restrictedConflicts,restrictedStaged,conflicts}=c.state;
  if(!progress?.owned||(progress.kind!=='merge'&&progress.kind!=='rebase'))fail('The operation must be continued or stopped in the local Git client');
  if(restrictedConflicts||restrictedStaged)fail('Restricted staged or conflicted changes must be handled locally');
  const staged=nulFields(await c.bytes([...basicDiff,'--cached','--name-only','-z','HEAD','--']));
  const resolutionPaths=new Set([...conflicts,...await knownResolutionPaths(c)]);
  if(staged.some(path=>!resolutionPaths.has(path)&&!c.resolutionPath?.(path)))fail('Some staged paths cannot be verified as part of the current operation. Review them in the local Git client.');
  if(q.action==='continue'){
    if(conflicts.length)fail('Resolve the remaining conflicts first');
    if(progress.kind==='rebase'&&progress.empty)fail('This replay is empty. Skip it or stage a change before continuing.');
  }else {
    if(q.action==='skip'&&(progress.kind!=='rebase'||!progress.current))fail('No rebase commit can be skipped');
    const unstaged=nulFields(await c.bytes([...basicDiff,'--name-only','-z','--']));
    if(unstaged.some(path=>!conflicts.includes(path)))fail('Save the extra working tree changes before dropping the current resolutions');
    const origin=progress.kind==='merge'?c.state.head:(await c.git(['rev-parse','--verify','ORIG_HEAD^{commit}'])).trim();
    if(!objectId.test(origin))fail('The original commit could not be verified');
    const paths=guardPaths(c,[...conflicts,...staged,...(q.action==='abort'?await diffPaths(c,c.state.head,origin):[])]);
    await guardUntracked(c,paths);
    return paths;
  }
  return guardPaths(c,staged);
}

export async function previewBranches(c:GitContext,q:GitCommand):Promise<GitPreview>{
  validate(q);
  const {state}=c;
  if(q.action==='compare')return compare(c,await target(c,q.ref,true));
  if(q.action==='resolve')return previewConflict(c,q);
  const progress=state.progress;
  if(q.action==='continue'||q.action==='abort'||q.action==='skip'){
    const files=await progressFiles(c,q);
    const diff=q.action==='continue'?await c.git([...basicDiff,'--cached','HEAD','--']):undefined;
    return {title:`${q.action} ${progress?.kind}`,detail:[progress?.current,progress?.subject].filter(Boolean).join(' '),files,diff:diff?.slice(0,bounds.display)};
  }
  if(progress||state.conflicts.length||state.restrictedConflicts)fail('Finish the current Git operation before starting another one');
  switch(q.action){
    case 'switch': {
      const ref=await target(c,q.ref);
      if(ref.ref.startsWith('refs/remotes/'))fail('Create a local tracking branch for this remote branch');
      if(ref.ref===`refs/heads/${state.branch}`)fail('This branch is already checked out');
      if(ref.occupied)fail('The branch is checked out in another worktree');
      await cleanTracked(c);
      const files=guardPaths(c,await headPaths(c,ref.oid));
      await guardUntracked(c,files);
      return {title:`Switch to ${ref.name}`,detail:ref.ref,files};
    }
    case 'create': {
      const name=await newBranchName(c,q.name);
      const ref=q.ref===undefined?undefined:await target(c,q.ref,true);
      if(!ref&&!state.head)fail('Create the first commit before creating another branch');
      if(q.track&&!ref?.ref.startsWith('refs/remotes/'))fail('Select a remote branch to track');
      await cleanTracked(c);
      const files=ref?guardPaths(c,await headPaths(c,ref.oid)):[];
      await guardUntracked(c,files);
      return {title:`Create and switch to ${name}`,detail:ref?.ref||state.head,files};
    }
    case 'rename': {
      const ref=await localBranch(c,q.ref);
      if(ref.protected||(ref.occupied&&ref.name!==state.branch))fail('The branch is protected or checked out elsewhere');
      const name=await newBranchName(c,q.name);
      return {title:`Rename ${ref.name} to ${name}`,detail:ref.oid};
    }
    case 'delete': {
      const ref=await localBranch(c,q.ref);
      if(ref.protected||ref.occupied||state.branch===ref.name)fail('The branch is protected or checked out');
      if(!state.head||(await c.git(['rev-list','-1',ref.oid,'--not',state.head,'--'])).trim())fail('The branch is not fully merged into HEAD');
      return {title:`Delete ${ref.name}`,detail:ref.oid};
    }
    case 'merge':case 'squashMerge':case 'rebase': {
      const ref=await target(c,q.ref);
      if(ref.oid===state.head)fail('The selected reference already points to HEAD');
      const files=await integrationPaths(c,ref,q);
      const comparison=await compare(c,ref);
      const direction=q.action==='rebase'?`Rebase ${state.branch} onto ${ref.name}`:`${q.action==='squashMerge'?'Squash merge':q.ffOnly?'Fast-forward from':'Merge'} ${ref.name} into ${state.branch}`;
      return {...comparison,title:direction,files};
    }
    case 'stash':return {title:'Stash visible changes',files:stashScope(c,q)};
    case 'apply':case 'pop':case 'dropStash': {
      const stash=await stashEntry(c,q.ref);
      if(q.action==='dropStash'){
        await currentStashIndex(c,stash.oid);
        return {title:'Delete stash',detail:stash.oid};
      }
      await cleanTracked(c);
      const files=await stashFiles(c,stash.oid);
      await guardUntracked(c,files);
      return {title:q.action==='apply'?'Apply stash':'Apply and remove stash',files,detail:stash.oid};
    }
    default:return fail('Unsupported branch operation',400);
  }
}

async function runWithPause(c:GitContext,args:string[],kind:'merge'|'rebase'|'squash'|'stash',mayPause=false,env?:Record<string,string>):Promise<GitResult>{
  try{await c.git(args,{timeout:120_000,env});return {status:'success'};}
  catch(error){
    const unmerged=await c.bytes(['ls-files','--unmerged','-z']);
    if(unmerged.length || mayPause)return {status:'paused',message:mayPause&&error instanceof Error?error.message:'Git paused. Review the current operation before continuing.',progress:kind==='stash'||kind==='squash'?kind:undefined};
    if(kind==='rebase'&&(await c.git(['rev-parse','--verify','REBASE_HEAD'],{allowed:[1,128]})).trim())return {status:'paused'};
    if(kind==='merge'&&(await c.git(['rev-parse','--verify','MERGE_HEAD'],{allowed:[1,128]})).trim())return {status:'paused'};
    throw error;
  }
}

export async function executeBranches(c:GitContext,q:GitCommand):Promise<GitResult>{
  switch(q.action){
    case 'switch': {
      const ref=await target(c,q.ref);
      await c.git(ref.ref.startsWith('refs/heads/')?['switch','--no-guess','--no-overwrite-ignore','--',ref.ref.slice(11)]:['switch','--detach','--no-overwrite-ignore','--',ref.oid]);
      if((await c.git(['rev-parse','--verify','HEAD'])).trim()!==ref.oid)return {status:'partial',message:'The checked-out reference moved during the operation. Review HEAD.'};
      break;
    }
    case 'create': {
      const name=await newBranchName(c,q.name);
      const ref=q.ref===undefined?undefined:await target(c,q.ref,true);
      await c.git(['switch','--no-guess','--no-overwrite-ignore',q.track?'--track':'--no-track','-c',name,'--',ref?q.track?ref.ref:ref.oid:c.state.head]);
      if((await c.git(['rev-parse','--verify','HEAD'])).trim()!==(ref?.oid??c.state.head))return {status:'partial',message:'The branch was created from a changed reference. Review HEAD.'};
      break;
    }
    case 'rename':case 'delete': {
      const ref=await localBranch(c,q.ref);
      const name=ref.ref.slice(11);
      await c.git(q.action==='rename'?['branch','-m','--',name,await newBranchName(c,q.name)]:['branch','-d','--',name]);
      break;
    }
    case 'merge':case 'squashMerge': {
      const ref=await target(c,q.ref);
      const squash=q.action==='squashMerge';
      const affected=squash?new Set(await integrationPaths(c,ref,q)):undefined;
      const result=await runWithPause(c,[...mergeOptions,'-c',`branch.${c.state.branch}.mergeOptions=`,
        'merge','--no-edit','--no-autostash','--no-overwrite-ignore','-s','ort',squash?'--squash':q.ffOnly?'--ff-only':'--ff','--',ref.oid],squash?'squash':'merge');
      if(!squash)return result;
      if(result.status==='paused')return {...result,progressTarget:ref.oid};
      const staged=await c.bytes([...basicDiff,'--cached','--name-only','-z','HEAD','--']);
      if(!staged.length)return result;
      const paths=guardPaths(c,nulFields(staged));
      if(paths.some(path=>!affected?.has(path)))return {status:'paused',progress:'squash',progressTarget:ref.oid,message:'The index contains files outside the reviewed squash merge.'};
      const commit=await runWithPause(c,['commit','-m',`Squash merge ${ref.ref}`],'squash',true);
      return commit.status==='paused'?{...commit,progressTarget:ref.oid}:commit;
    }
    case 'rebase': {
      const ref=await target(c,q.ref);
      await c.recovery();
      return runWithPause(c,[...mergeOptions,'rebase','--merge','--strategy=ort','--no-autostash','--no-autosquash','--no-update-refs','--no-rebase-merges','--no-fork-point','--reapply-cherry-picks','--keep-empty','--empty=stop','--',ref.oid],'rebase');
    }
    case 'stash': {
      const files=stashScope(c,q);
      await c.git(['stash','push',...(q.includeUntracked?['--include-untracked']:[]),...(q.message?['-m',q.message]:[]),'--pathspec-from-file=-','--pathspec-file-nul'],{input:files.join('\0')+'\0'});
      break;
    }
    case 'apply':case 'pop':case 'dropStash': {
      const stash=await stashEntry(c,q.ref);
      if(q.action!=='dropStash'){
        const result=await runWithPause(c,[...mergeOptions,'stash','apply','--',stash.oid],'stash');
        if(result.status==='paused'||q.action==='apply')return result;
      }
      try{await c.git(['stash','drop','--',await currentStashIndex(c,stash.oid)]);}
      catch(error){if(q.action==='pop')return {status:'partial',message:'The stash was applied. Recheck the stash list before removing the saved entry.'};throw error;}
      break;
    }
    case 'resolve':return executeConflict(c,q);
    case 'continue':case 'skip':case 'abort': {
      const progress=c.state.progress!;
      if(progress.squash){
        if(q.action==='abort'){
          const files=await progressFiles(c,q);
          if(files.length)await c.git(['restore','--source=HEAD','--staged','--worktree','--pathspec-from-file=-','--pathspec-file-nul'],{input:files.join('\0')+'\0'});
          await c.git(['merge','--quit']);
          break;
        }
        return runWithPause(c,['commit','-m',progress.target?`Squash merge ${progress.target.slice(0,12)}`:'Squash merge'],'squash',true);
      }
      if(progress.kind==='rebase')return runWithPause(c,[...mergeOptions,'rebase',`--${q.action}`],'rebase',false,{GIT_EDITOR:':'});
      if(q.action==='continue')return runWithPause(c,['commit','--no-edit'],'merge');
      return runWithPause(c,[...mergeOptions,'merge',`--${q.action}`],'merge');
    }
    default:return fail('Unsupported branch operation',400);
  }
  return {status:'success'};
}
