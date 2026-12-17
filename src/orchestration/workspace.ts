import { lstat, mkdir, open, readFile, realpath } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { git, pathKey, Projects } from '../projects.ts';
import type { HarnessTask } from '../harness.ts';
import { checkedContent } from '../shared/knowledge.ts';

const same = (left:string,right:string) => pathKey(resolve(left)) === pathKey(resolve(right));
const forbiddenFile = (path:string) => /(?:^|\/)(?:\.env(?:\.|$)|\.git(?:\/|$)|\.ssh(?:\/|$)|\.aws(?:\/|$)|credentials?(?:[./]|$)|secrets?(?:[./]|$)|auth\.json$)|\.(?:key|pfx|pem)$/i.test(path);
export const diffLimit = 512 * 1024;

async function disabledGitFilters(cwd:string) {
  const keys=(await git(cwd,['config','--null','--name-only','--list'])).split('\0');
  const names=new Set<string>();
  for(const key of keys) {
    const match=/^filter\.(.+)\.(?:clean|smudge|process|required)$/i.exec(key);
    if (!match) continue;
    if (!/^[a-zA-Z0-9_.-]+$/.test(match[1]) || names.size>128) throw new Error('Unsupported Git filter configuration');
    names.add(match[1]);
  }
  return [...names].flatMap(name=>['clean=','smudge=','process=','required=false'].flatMap(setting=>['-c','filter.'+name+'.'+setting]));
}

export async function taskWorkspace(dir:string, projects:Projects, task:HarnessTask, create:boolean) {
  if (!/^[a-f0-9-]{36}$/i.test(task.id)) throw new Error('Invalid task workspace identity');
  const project = await projects.gitRoot(task.projectId);
  const workRoot = join(dir,'harness-worktrees'), cwd = join(workRoot,task.id), branch = 'harness/'+task.id;
  if (create) await mkdir(workRoot,{recursive:true,mode:0o700});
  if (!same(workRoot, await realpath(workRoot))) throw new Error('Task workspace root is linked');
  const stat = await lstat(cwd).catch(error=>{ if (error.code!=='ENOENT') throw error; return null; });
  const prior = task.runs.find(run=>typeof run.manifest.baseCommit === 'string')?.manifest;
  let createdAt:string|undefined;
  if (!stat) {
    if (!create || prior) throw new Error('Task worktree is missing');
    const head = task.forkedFrom?.baseCommit ?? task.workflowBase ?? (await git(project,['rev-parse','--verify','HEAD^{commit}'])).trim();
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)) throw new Error('Project HEAD is unavailable');
    // Hooks belong to the interactive checkout; creating the task checkout must not run them.
    const noHooks = join(dir,'harness-empty-hooks');
    await mkdir(noHooks,{recursive:true,mode:0o700});
    await git(project,[...await disabledGitFilters(project),'-c','core.hooksPath='+noHooks,'worktree','add','--no-track','-b',branch,'--',cwd,head]);
    createdAt=head;
  }
  if (!same(cwd,await realpath(cwd))) throw new Error('Task worktree points outside its directory');
  if ((await git(cwd,['symbolic-ref','--quiet','HEAD'])).trim()!=='refs/heads/'+branch) throw new Error('Task worktree is missing its registered branch');
  const gitDir = (await git(cwd,['rev-parse','--absolute-git-dir'])).trim();
  const common = (await git(project,['rev-parse','--path-format=absolute','--git-common-dir'])).trim();
  if (!same(dirname(gitDir),join(common,'worktrees')) || !same(gitDir,await realpath(gitDir)) ||
      !same(cwd,(await git(cwd,['rev-parse','--show-toplevel'])).trim())) {
    throw new Error('Task Git metadata does not match its registered project');
  }
  const backlink = join(gitDir,'gitdir'), info = await lstat(backlink);
  if (!info.isFile() || info.size > 8192 || !same(resolve(gitDir,(await readFile(backlink,'utf8')).trim()),join(cwd,'.git'))) {
    throw new Error('Task worktree registration points to another checkout');
  }
  const baseCommit = prior?.baseCommit ?? task.forkedFrom?.baseCommit ?? createdAt ?? (await git(cwd,['rev-parse','--verify','HEAD^{commit}'])).trim();
  if (typeof baseCommit !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(baseCommit)) throw new Error('Invalid task base commit');
  return {worktree:cwd,branch,baseCommit};
}

export async function workspaceDiff(cwd:string,baseCommit:string) {
  const limit=diffLimit;
  const safe=await disabledGitFilters(cwd);
  const tracked = (await git(cwd,[...safe,'diff','--no-ext-diff','--no-textconv','--no-renames','--name-only','-z',baseCommit,'--'])).split('\0').filter(Boolean);
  const added = (await git(cwd,['ls-files','--others','--exclude-standard','-z'])).split('\0').filter(Boolean);
  const files = [...new Set([...tracked,...added])];
  if (files.length > 512 || files.some(path=>forbiddenFile(path) || path.split('/').some(part=>part==='..' || !part))) {
    throw new Error('Changed paths are sensitive or exceed the inspection limit');
  }
  let patch = tracked.length ? await git(cwd,[...safe,'diff','--no-color','--no-ext-diff','--no-textconv','--no-renames',baseCommit,'--'],30_000,limit) : '';
  let bytes = Buffer.byteLength(patch);
  for (const name of added) {
    const path = join(cwd,name);
    if (relative(cwd,path).startsWith('..') || !same(path,await realpath(path))) throw new Error('Linked output paths cannot be inspected');
    const info = await lstat(path);
    if (!info.isFile() || info.size+bytes > limit) throw new Error('Task diff exceeds its inspection limit');
    const file = await open(path,'r');
    let buf: Buffer;
    try {
      const raw = Buffer.alloc(info.size+1), {bytesRead} = await file.read(raw);
      if (bytesRead!==info.size) throw new Error('Output changed while reading its diff');
      buf = raw.subarray(0,bytesRead);
    } finally { await file.close(); }
    const label = name.replace(/[\r\n\t]/g,' ');
    if (buf.includes(0)) throw new Error('Binary task output requires manual inspection');
    const value = new TextDecoder('utf-8',{fatal:true}).decode(buf);
    const lines = value.replace(/\n$/,'').split('\n');
    const change = `diff --git a/${label} b/${label}\nnew file\n--- /dev/null\n+++ b/${label}\n@@ -0,0 +1,${value?lines.length:0} @@\n` +
      (value ? lines.map(line=>'+'+line).join('\n')+'\n' : '');
    bytes += Buffer.byteLength(change);
    if (bytes > limit) throw new Error('Task diff exceeds its inspection limit');
    patch += change;
  }
  if (/^Binary files .* differ$/m.test(patch)) throw new Error('Binary task output requires manual inspection');
  if (patch) checkedContent(patch,limit);
  return {patch,files,baseCommit};
}

export async function projectBrief(cwd:string,commit:string) {
  const path='.agents/project-brief.md';
  const entry=await git(cwd,['ls-tree','-z',commit,'--',path]);
  if (!entry) return '';
  const blob=/^100(?:644|755) blob ([0-9a-f]+)\t\.agents\/project-brief\.md\0$/.exec(entry)?.[1];
  if (!blob) throw new Error('The committed project brief must be a regular file');
  const limit=24*1024;
  if (Number((await git(cwd,['cat-file','-s',blob])).trim())>limit) throw new Error('The committed project brief exceeds 24 KiB');
  const body=await git(cwd,['cat-file','blob',blob],5000,limit);
  return body.trim()?checkedContent(body,limit):'';
}

export async function frozenSource(cwd:string,commit:string) {
  const entries = new Map<string,string>();
  const tree = await git(cwd,['ls-tree','-rz','--full-tree',commit],30_000,8*1024*1024);
  for (const record of tree.split('\0')) {
    const match = /^100(?:644|755) blob ([0-9a-f]+)\t([^\r\n\t]+)$/.exec(record);
    if (!match) continue;
    const [,blob,name] = match;
    if (name.split('/').some(part=>part.startsWith('.')) || forbiddenFile(name)) continue;
    if (/\.(?:md|txt|[cm]?[jt]sx?|py|rs|go|c|cc|cpp|h|hpp|css|html|java|kt|rb|cs|swift|toml|ya?ml|json)$/i.test(name)) entries.set(name,blob);
  }
  return {
    list:(prefix:string)=>[...entries.keys()].filter(name=>name.startsWith(prefix)).slice(0,100),
    read:async(name:string)=>{
      const blob = entries.get(name);
      if (!blob) throw new Error('File is outside the frozen source tree');
      const size = Number((await git(cwd,['cat-file','-s',blob])).trim());
      if (size>64*1024) throw new Error('Source file exceeds the read limit');
      return checkedContent(await git(cwd,['cat-file','blob',blob],5_000,64*1024),64*1024);
    },
  };
}
