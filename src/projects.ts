import { createHash, randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { access, lstat, mkdir, readdir, realpath, open, rename, rmdir, unlink, type FileHandle } from 'node:fs/promises';
import { constants, type BigIntStats, type Dirent } from 'node:fs';
import { basename, dirname, join, isAbsolute, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import sharp from 'sharp';
import {gitEnvironment} from './server/git/context.ts';

const run = promisify(execFile);
export const pathKey = (path: string, platform: string = process.platform) => platform === 'win32' ? path.toLowerCase() : path;
const fold = pathKey;
export const sensitivePath = (path: string) => /(?:^|\/)\.git(?:\/|$)/i.test(path) || /(?:^|\/)\.env(?:\.|\/|$)/i.test(path) || /(?:^|\/)(?:credentials?|secrets?)(?:\.|\/|$)/i.test(path) || /(?:^|\/)\.codex-uploads(?:\/|$)/i.test(path)
  || /(?:^|\/)\.codex-web-(?:save|resolve)-[a-f0-9-]{36}\.tmp(?:\/|$)/i.test(path);
const MAX_VIEW_BYTES = 1024 * 1024;
const MAX_VIEW_LINES = 20_000;
export const FILE_SAVE_BODY_LIMIT = 6 * MAX_VIEW_BYTES + 4096;
const MAX_PATCH_BYTES = 5 * 1024 * 1024;
const imagePath = (path: string) => /\.(png|jpe?g|webp|gif|avif|svg)$/i.test(path);
const HISTORY_PAGE_SIZE = 100;
export type Project = { id: string; name: string; path: string };
export type GitRepository = { path: string; name: string; kind: 'main'|'submodule'|'nested'; available: boolean; reason?: string };
type GitStatusEntry={path:string;index:string;worktree:string;originalPath?:string};
export const gitUnmerged=({index,worktree}:GitStatusEntry)=>/^(DD|AU|UD|UA|DU|AA|UU)$/.test(index+worktree);
const hiddenChange=({path,originalPath}:GitStatusEntry)=>sensitivePath(path)||!!originalPath&&sensitivePath(originalPath);
export function parseGitStatus(raw:string){
  const parts=raw.split('\0'),entries:GitStatusEntry[]=[];
  for(let i=0;i<parts.length;i++){
    const part=parts[i];if(!part)continue;
    const entry:GitStatusEntry={index:part[0],worktree:part[1],path:part.slice(3)};
    if(/[RC]/.test(part.slice(0,2)))entry.originalPath=parts[++i];
    if(!entry.path||part[2]!==' '||(/[RC]/.test(part.slice(0,2))&&!entry.originalPath))throw problem('Invalid Git file status',409);
    entries.push(entry);
  }
  return entries;
}
const inside = (root: string, path: string) => { const rel=relative(root,path);return rel!== '..'&&!rel.startsWith('..'+sep)&&!isAbsolute(rel); };
function parsePatch(path: string, patch: string, extra: Record<string, unknown> = {}) {
  const binary=/Binary files |GIT binary patch/.test(patch); const hunks:any[]=[]; let h:any;
  let oldLine=0,newLine=0,count=0,truncated=Buffer.byteLength(patch)>MAX_VIEW_BYTES;
  let parsedBytes=0; for(const line of patch.replace(/\n$/,'').split('\n')) {
    parsedBytes+=Buffer.byteLength(line)+1;if(parsedBytes>MAX_VIEW_BYTES){truncated=true;break;}
    const m=/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if(m){h={oldStart:+m[1],oldLines:+(m[2]??1),newStart:+(m[3]),newLines:+(m[4]??1),lines:[]};hunks.push(h);oldLine=h.oldStart;newLine=h.newStart;continue;}
    if(!h||line.startsWith('\\ No newline'))continue; if(++count>MAX_VIEW_LINES){truncated=true;break;}
    if(line.startsWith('+'))h.lines.push({kind:'add',text:line.slice(1),newLine:newLine++});
    else if(line.startsWith('-'))h.lines.push({kind:'delete',text:line.slice(1),oldLine:oldLine++});
    else {h.lines.push({kind:'context',text:line.startsWith(' ')?line.slice(1):line,oldLine:oldLine++,newLine:newLine++});}
  }
  return {path,...extra,hunks,binary,truncated};
}
function parseNumstat(parts:string[],start=0){
  const stats=new Map<string,{added:number;deleted:number;binary:boolean}>();
  for(let i=start;i<parts.length;){
    const record=parts[i++];if(!record)continue;
    const first=record.indexOf('\t'),second=record.indexOf('\t',first+1);if(first<0||second<0)throw problem('Git returned invalid diff data',409);
    const added=record.slice(0,first),deleted=record.slice(first+1,second);let path=record.slice(second+1);
    if(!path){i++;path=parts[i++]??'';}if(!path)throw problem('Git returned invalid diff data',409);
    stats.set(path,{added:Number(added)||0,deleted:Number(deleted)||0,binary:added==='-'||deleted==='-'});
  }
  return stats;
}
function problem(message: string, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode, code: 'PROJECT_ERROR' });
}

type EntryType = 'file' | 'directory';
type WriteLocation = { id: string; rel: string; target: string; parent: string; directories: BigIntStats[] };
const fileProblem = (statusCode: number, code: string, message: string) => Object.assign(new Error(message), { statusCode, code });
const fileConflict = () => fileProblem(409, 'FILE_VERSION_CONFLICT', 'The file changed. Reload it before saving.');
const fileExists = () => fileProblem(409, 'FILE_EXISTS', 'An entry with this name already exists.');
const fileTooLarge = () => fileProblem(413, 'FILE_TOO_LARGE', 'Editable text is limited to 1 MiB and 20,000 lines.');
const fileReadOnly = () => fileProblem(415, 'FILE_READ_ONLY', 'This file has binary content, an unsupported encoding or mixed line endings.');
const unsafeFilePath = () => fileProblem(403, 'FILE_WRITE_FORBIDDEN', 'File mutations require an accessible project path without links.');
const fileVersion = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const sameEntry = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino;
const sameFile = (a: BigIntStats, b: BigIntStats) => sameEntry(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
const noEntry = (error: NodeJS.ErrnoException) => error.code === 'ENOENT' || error.code === 'ENOTDIR';
const statEntry = (path: string) => lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
  if (noEntry(error)) return null;
  throw error;
});
const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
async function readSnapshotBytes(handle: FileHandle, size: number) {
  const bytes = Buffer.allocUnsafe(size + 1);
  let length = 0;
  while (length < bytes.length) {
    const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
    if (!bytesRead) break;
    length += bytesRead;
  }
  return bytes.subarray(0, length);
}
const textControls = /[\x00-\x08\x0b\x0e-\x1f\x7f]/;
const checkTextLines = (text: string) => { if (text.split('\n').length > MAX_VIEW_LINES) throw fileTooLarge(); };

export function editableText(bytes: Buffer) {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
    : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  const bomLength = encoding !== 'utf-8' ? 2 : bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  let text: string;
  try { text = new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(bytes.subarray(bomLength)); }
  catch { throw fileReadOnly(); }
  if (textControls.test(text)) throw fileReadOnly();
  let newline: string | undefined;
  const normalized = text.replace(/\r\n|\r|\n/g, ending => {
    if (newline !== undefined && ending !== newline) throw fileReadOnly();
    newline = ending;
    return '\n';
  });
  checkTextLines(normalized);
  return { text: normalized, encoding, bom: bytes.subarray(0, bomLength), newline: newline ?? '\n' };
}

export function validateFolder(name: string, platform: string = process.platform): string {
  if (typeof name !== 'string' || !name || name.startsWith('.') || name.length > 80 || /[\x00-\x1f/\\]/.test(name)
    || (platform === 'win32' && (/[<>:"|?*]/.test(name) || /[. ]$/.test(name) || /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|clock\$)(\.|$)/i.test(name)))) {
    throw problem('Invalid project folder name');
  }
  return name;
}

export function validateRepoUrl(value: string): string {
  if (typeof value !== 'string' || value.length > 2048 || /[\s\x00-\x1f\\]/.test(value)) throw problem('Invalid repository URL');
  if (/^[a-zA-Z0-9_.]+@[a-zA-Z0-9.-]+:[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/.test(value)) return value;
  try {
    const url = new URL(value);
    if (!['https:', 'ssh:'].includes(url.protocol) || !url.hostname || url.password || url.hash || url.search
      || (url.protocol === 'https:' && url.username) || !/^\/[a-zA-Z0-9_]/.test(url.pathname)) throw new Error();
    return value;
  } catch { throw problem('Use an HTTPS or SSH repository URL without embedded credentials'); }
}

function fetchProcess(cwd:string,args:string[],env:NodeJS.ProcessEnv,timeout:number,maxBuffer:number):Promise<Buffer>{
  return new Promise((resolve,reject)=>{
    const child=spawn('git',args,{cwd,env,windowsHide:true,detached:process.platform!=='win32',stdio:['ignore','pipe','pipe']});
    const chunks:Buffer[]=[];let size=0,failure:Error|undefined;
    const stop=(error:Error)=>{
      if(failure)return;failure=error;const pid=child.pid;if(!pid)return;
      if(process.platform==='win32')void run('taskkill',['/PID',String(pid),'/T','/F'],{windowsHide:true,timeout:5000}).catch(()=>child.kill('SIGKILL'));
      else {try{process.kill(-pid,'SIGKILL');}catch{child.kill('SIGKILL');}}
    };
    const timer=setTimeout(()=>stop(problem('Git fetch timed out',504)),timeout);
    child.stdout.on('data',(chunk:Buffer)=>{size+=chunk.length;if(size>maxBuffer)stop(problem('Git output exceeds the response limit',413));else chunks.push(chunk);});
    child.stderr.on('data',(chunk:Buffer)=>{size+=chunk.length;if(size>maxBuffer)stop(problem('Git output exceeds the response limit',413));});
    child.on('error',error=>{clearTimeout(timer);reject(error);});
    child.on('close',code=>{clearTimeout(timer);if(failure)reject(failure);else if(code!==0)reject(problem('Git fetch failed',409));else resolve(Buffer.concat(chunks));});
  });
}

async function gitBytes(cwd: string, args: string[], timeout = 30_000, maxBuffer = 2 * 1024 * 1024, killTree = false): Promise<Buffer> {
  try {
    const env:NodeJS.ProcessEnv = { ...gitEnvironment(), GIT_CEILING_DIRECTORIES: dirname(cwd), GIT_TERMINAL_PROMPT:'0', GCM_INTERACTIVE:'never', GIT_OPTIONAL_LOCKS:'0', GIT_SSH_COMMAND:'ssh -o BatchMode=yes -o StrictHostKeyChecking=yes' };
    // Preserve opt-in local Trace2 diagnostics on the existing read path only.
    if(!killTree&&process.env.GIT_TRACE2_EVENT)env.GIT_TRACE2_EVENT=process.env.GIT_TRACE2_EVENT;
    const command=['-c','core.fsmonitor=false',...args];
    if(killTree)return await fetchProcess(cwd,command,{...env,GIT_ASKPASS:'',SSH_ASKPASS:'',SSH_ASKPASS_REQUIRE:'never'},timeout,maxBuffer);
    return (await run('git',command,{cwd,env,windowsHide:true,timeout,maxBuffer,encoding:'buffer'})).stdout;
  } catch (error: any) {
    if(error.code==='PROJECT_ERROR')throw error;
    if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw problem('Git output exceeds the response limit; narrow changes locally', 413);
    throw problem(error.killed ? 'Git timed out; inspect the project before retrying' : 'Git failed; check the repository and local Git credentials', 409);
  }
}

export async function git(cwd: string, args: string[], timeout = 30_000, maxBuffer = 2 * 1024 * 1024, killTree = false) {
  return (await gitBytes(cwd, args, timeout, maxBuffer, killTree)).toString('utf8');
}

export class Projects {
  root: string;
  #items = new Map<string, Project>();
  #allowDirectoryLinks: boolean;
  #fileWrites = new Map<string, Promise<void>>();
  // One server process owns project refreshes; share work and briefly retain its result.
  #fetches = new Map<string, Promise<{skipped?:string;remotes:{name:string;status:'updated'|'failed'|'timeout';error?:string}[]}>>();
  constructor(root: string, allowProjectDirectoryLinks = false) {
    this.root = root;
    if(typeof allowProjectDirectoryLinks!=='boolean')throw problem('allowProjectDirectoryLinks must be a boolean');
    this.#allowDirectoryLinks=allowProjectDirectoryLinks;
  }

  async refresh(): Promise<Project[]> {
    this.root = await realpath(this.root);
    const next = new Map<string, Project>();
    for (const entry of await readdir(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
      const path = join(this.root, entry.name);
      try {
        await this.#check(path);
        const id = createHash('sha256').update(fold(path)).digest('hex').slice(0, 24);
        next.set(id, { id, name: this.#items.get(id)?.name ?? entry.name, path });
      } catch { /* Reparse points and unsafe directories are not selectable. */ }
    }
    this.#items = next;
    return [...next.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  async list() { return this.refresh(); }

  async #check(path: string) {
    const info = await lstat(path);
    if (sensitivePath(basename(path)) || !info.isDirectory() || info.isSymbolicLink() || fold(dirname(await realpath(path))) !== fold(this.root)) {
      throw problem('Project is no longer within WORK_ROOT', 409);
    }
    const marker = await lstat(join(path, '.git')).catch((error:any) => { if(error.code==='ENOENT')return null; throw error; });
    if (marker && (marker.isSymbolicLink() || (!marker.isDirectory() && !marker.isFile()))) throw problem('Invalid Git repository', 409);
  }

  async resolve(id: string): Promise<Project> {
    if (!this.#items.has(id)) await this.refresh();
    const item = this.#items.get(id);
    if (!item) throw problem('Project not found', 404);
    try { await this.#check(item.path); } catch { throw problem('Project moved or is no longer a safe repository', 409); }
    return item;
  }

  async create(input: { name: string; folderName: string; repoUrl?: string }): Promise<Project> {
    const folder = validateFolder(input.folderName);
    if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 120) throw problem('Invalid project name');
    if (input.repoUrl !== undefined) validateRepoUrl(input.repoUrl);
    this.root = await realpath(this.root);
    if ((await readdir(this.root)).some(name => fold(name) === fold(folder))) throw problem('Folder already exists', 409);
    const path = join(this.root, folder);
    try { await mkdir(path); } catch { throw problem('Cannot create project directory', 409); }
    try {
      if (input.repoUrl) await git(this.root, ['-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always', '-c', 'protocol.ssh.allow=always', 'clone', '--', input.repoUrl, path], 180_000);
      else await git(path, ['init']);
    } catch (error: any) {
      // Preserve a partial clone: never delete files that Git or the user may have created.
      error.partial = { path, folderName: folder };
      throw error;
    }
    const project = (await this.refresh()).find(item => fold(item.path) === fold(path))!;
    project.name = input.name.trim();
    return project;
  }

  async fetchRemotes(id: string, repository = '') {
    const project=await this.#repository(await this.resolve(id),repository),key=fold(project.path);
    if(!project.isRepository)return {skipped:'not-repository',remotes:[]};
    let pending=this.#fetches.get(key);
    if(!pending){
      pending=this.withGitWrite(id,project,()=>this.fetchGitLocked(project.path));this.#fetches.set(key,pending);
      const expire=()=>{setTimeout(()=>{if(this.#fetches.get(key)===pending)this.#fetches.delete(key);},10_000).unref();};
      void pending.then(expire,expire);
    }
    return pending;
  }

  #repositoryPath(value: string) {
    if(typeof value!=='string'||value.length>1024||/[\\\x00-\x1f:]/.test(value)||value.startsWith('/')||value&&value.split('/').some(part=>!part||part==='.'||part==='..'))throw problem('Invalid repository path');
    this.#validateRelative(value);this.#checkVisible(value);return value;
  }

  async #repositoryDirectory(projectPath: string, repository: string) {
    let path=projectPath;
    for(const part of repository ? repository.split('/') : []){
      path=join(path,part);const info=await lstat(path).catch(()=>{throw problem('Repository directory not found',404);});
      if(!info.isDirectory()||info.isSymbolicLink()||fold(await realpath(path))!==fold(path))throw problem('Repository directory links are not allowed',403);
    }
    return path;
  }

  async #metadataFile(path: string, maxBytes = 8192) {
    const info=await lstat(path).catch((error:any)=>{if(error.code==='ENOENT')return null;throw error;});
    if(!info)return null;
    if(!info.isFile()||info.isSymbolicLink()||info.size>maxBytes)throw problem('Unsafe Git metadata',403);
    return (await this.#readBounded(path,maxBytes)).toString('utf8').trim();
  }

  async #gitMetadata(projectPath: string, path: string, mainCommon?: string) {
    const marker=join(path,'.git'),info=await lstat(marker).catch((error:any)=>{if(error.code==='ENOENT')return null;throw error;});
    if(!info)return null;
    if(info.isSymbolicLink()||!info.isDirectory()&&!info.isFile())throw problem('Unsafe Git metadata',403);
    const text=info.isFile()?await this.#metadataFile(marker):null;
    if(text!==null&&!/^gitdir: [^\r\n\0]+$/.test(text))throw problem('Invalid Git metadata',409);
    const gitDir=text===null?marker:resolve(path,text!.slice(8));
    const directory=async(target:string)=>{const stat=await lstat(target);if(!stat.isDirectory()||stat.isSymbolicLink()||fold(await realpath(target))!==fold(resolve(target)))throw problem('Unsafe Git metadata',403);};
    await directory(gitDir);
    const commonValue=await this.#metadataFile(join(gitDir,'commondir'));
    const commonDir=commonValue===null?gitDir:resolve(gitDir,commonValue);await directory(commonDir);
    if(!inside(projectPath,gitDir)||!inside(projectPath,commonDir)){
      const backlink=await this.#metadataFile(join(gitDir,'gitdir'));
      const linked=fold(dirname(gitDir))===fold(join(commonDir,'worktrees'))&&backlink!==null&&fold(resolve(gitDir,backlink))===fold(marker);
      const module=mainCommon!==undefined&&fold(commonDir)===fold(gitDir)&&inside(join(mainCommon,'modules'),gitDir);
      if(path===projectPath ? !linked : !mainCommon||!module&&!(linked&&fold(commonDir)===fold(mainCommon)))throw problem('Git metadata escapes the project',403);
    }
    return {gitDir,commonDir};
  }

  async #repository(project: Project, value: string, deadline = Infinity) {
    try{
      const repository=this.#repositoryPath(value),path=await this.#repositoryDirectory(project.path,repository);
      let mainCommon:string|undefined;
      if(repository)mainCommon=(await this.#gitMetadata(project.path,project.path))?.commonDir;
      const metadata=await this.#gitMetadata(project.path,path,mainCommon);
      if(!metadata){if(repository)throw problem('Directory is not a repository root',409);return {...project,repository,path,isRepository:false,identity:'',gitDir:'',commonDir:''};}
      const remaining=deadline-Date.now();if(remaining<=0)throw problem('Repository scan timed out',504);
      const [top,gitDir,commonDir]=(await git(path,['rev-parse','--show-toplevel','--absolute-git-dir','--git-common-dir'],Math.min(5000,remaining))).trimEnd().split(/\r?\n/);
      if(!gitDir||!commonDir||fold(resolve(path,gitDir))!==fold(metadata.gitDir)||fold(resolve(path,commonDir))!==fold(metadata.commonDir))throw problem('Git metadata changed',409);
      if(fold(await realpath(top))!==fold(path))throw problem('Directory is not a repository root',409);
      const directories=await Promise.all([path,metadata.gitDir,metadata.commonDir].map(async dir=>{
        const info=await lstat(dir,{bigint:true});
        return [fold(dir),String(info.dev),String(info.ino),String(info.birthtimeNs)];
      }));
      return {...project,...metadata,repository,path,isRepository:true,identity:createHash('sha256').update(JSON.stringify(directories)).digest('hex')};
    }catch(error:any){if(error.code==='PROJECT_ERROR')throw error;throw problem('Repository is unavailable or its Git metadata is invalid',409);}
  }

  async gitRepositories(id: string) {
    const project=await this.resolve(id),deadline=Date.now()+5000;
    const repositories=new Map<string,GitRepository>();let complete=true,visited=0;
    const pending:{path:string;depth:number}[]=[{path:'',depth:0}];
    const add=async(path:string,kind:GitRepository['kind']):Promise<void>=>{
      if(repositories.has(path)){if(kind==='submodule')repositories.get(path)!.kind=kind;return;}
      if(repositories.size>=200||Date.now()>=deadline){complete=false;return;}
      const entry:GitRepository={path,name:path?basename(path):project.name,kind,available:false};repositories.set(path,entry);
      let selected:{path:string;isRepository:boolean};
      try{selected=await this.#repository(project,path,deadline);entry.available=selected.isRepository;if(!entry.available)entry.reason='目录不是 Git 仓库';}
      catch{entry.reason='仓库未初始化或不可访问';if(Date.now()>=deadline)complete=false;return;}
      if(!selected.isRepository)return;
      const remaining=()=>Math.max(1,Math.min(5000,deadline-Date.now()));
      const declared:string[]=[];
      try{
        const moduleFile=join(selected.path,'.gitmodules');
        if(await this.#metadataFile(moduleFile,MAX_VIEW_BYTES)!==null){
          const config=await git(selected.path,['config','--no-includes','-z','--file',moduleFile,'--list'],remaining());
          declared.push(...config.split('\0').filter(record=>/^submodule\..*\.path\n/.test(record)).map(record=>record.slice(record.indexOf('\n')+1)));
        }
      }catch{complete=false;}
      try{
        const index=await git(selected.path,['ls-files','--stage','-z'],remaining());
        declared.push(...index.split('\0').filter(record=>record.startsWith('160000 ')).map(record=>record.slice(record.indexOf('\t')+1)));
      }catch{complete=false;}
      for(const value of declared){
        try{this.#repositoryPath(value);if(!value)throw new Error();}catch{complete=false;continue;}
        await add(path?path+'/'+value:value,'submodule');
      }
    };
    await add('','main');
    while(pending.length){
      if(Date.now()>=deadline||visited>=20000||repositories.size>=200){complete=false;break;}
      const current=pending.pop()!;visited++;
      let path:string,entries:Dirent[];
      try{path=await this.#repositoryDirectory(project.path,current.path);entries=await readdir(path,{withFileTypes:true});}catch{complete=false;continue;}
      if(current.path&&entries.some(entry=>entry.name==='.git'))await add(current.path,'nested');
      for(const entry of entries){
        if(!entry.isDirectory()||entry.isSymbolicLink()||['.git','node_modules','.local'].includes(entry.name)||sensitivePath(entry.name))continue;
        if(current.depth>=12){complete=false;continue;}
        pending.push({path:current.path?current.path+'/'+entry.name:entry.name,depth:current.depth+1});
      }
    }
    return {repositories:[...repositories.values()].sort((a,b)=>a.path===''?-1:b.path===''?1:a.path.localeCompare(b.path)),complete};
  }

  async fetchGitLocked(path: string,remote?:string) {
    const remotes:{name:string;status:'updated'|'failed'|'timeout';error?:string}[]=[];
    const deadline=Date.now()+60_000;
    if(!(await git(path,['rev-parse','--is-inside-work-tree'],5000).catch(()=>'')).trim())return {skipped:'not-repository',remotes};
    const names=(await git(path,['remote'],5000)).split('\n').filter(Boolean);
    if(!names.length)return {skipped:'no-remotes',remotes};
    if(remote!==undefined&&!names.includes(remote))throw problem('Remote changed',409);
    for(const name of remote===undefined?names:[remote]){
      const remaining=deadline-Date.now();
      if(remaining<=0){remotes.push({name,status:'timeout',error:'获取超时，保留本地记录。'});continue;}
      try {
        if(name.startsWith('-')||/[\x00-\x20\x7f:*?\[\\]/.test(name))throw problem('Invalid remote');
        if(names.some(other=>other!==name&&(other.startsWith(name+'/')||name.startsWith(other+'/'))))throw problem('Overlapping remote namespaces');
        await git(path,['check-ref-format','refs/remotes/'+name+'/branch'],Math.min(5000,remaining));
        const prefix='refs/remotes/'+name+'/';
        const symbolic=(await git(path,['for-each-ref','--format=%(symref)',prefix],Math.max(1,Math.min(5000,deadline-Date.now())))).split('\n').filter(Boolean);
        if(symbolic.some(target=>!target.startsWith(prefix)))throw problem('Remote ref points outside its namespace');
        await git(path,[
          '-c','protocol.allow=never','-c','protocol.https.allow=always','-c','protocol.ssh.allow=always','-c','protocol.file.allow=always',
          '-c','core.askPass=','-c','credential.interactive=false','-c','fetch.pruneTags=false','-c','remote.'+name+'.pruneTags=false',
          'fetch','--quiet','--prune','--no-prune-tags','--no-tags','--no-recurse-submodules','--no-write-fetch-head','--no-auto-maintenance',
          '--refmap=','--',name,'+refs/heads/*:refs/remotes/'+name+'/*',
        ],Math.max(1,Math.min(30_000,deadline-Date.now())),2*1024*1024,true);
        remotes.push({name,status:'updated'});
      } catch(error:any){remotes.push({name,status:error.statusCode===504?'timeout':'failed',error:error.statusCode===504?'获取超时，保留本地记录。':'获取失败，请检查网络、远程配置和本机 Git 凭据。'});}
    }
    return {remotes};
  }

  async gitLocation(id:string,repository:string){return this.#repository(await this.resolve(id),repository);}

  async withGitWrite<T>(id:string,location:{gitDir:string;commonDir:string},mutate:()=>Promise<T>):Promise<T>{
    // File mutations use the same outer queue. Distinct worktrees can share references.
    return this.#mutateFiles(id,()=>this.#mutateFiles('common:'+fold(location.commonDir),
      ()=>this.#mutateFiles('worktree:'+fold(location.gitDir),mutate)));
  }

  async #gitWorktree(id:string,repository:string) {
    const project=await this.gitLocation(id,repository);
    if(!project.isRepository)throw problem('Directory is not a repository root',409);
    return project;
  }

  async gitStatus(id: string) {
    const project = await this.#gitWorktree(id,'');
    return {project:{id:project.id,name:project.name,path:project.path},entries:(await this.#gitStatusAt(project.path)).filter(entry=>!hiddenChange(entry))};
  }

  async gitRoot(id: string) {
    return (await this.#gitWorktree(id,'')).path;
  }

  async #gitStatusAt(path:string) {
    return parseGitStatus(await git(path,['status','--porcelain=v1','-z','--untracked-files=all','--renames']));
  }

  async gitDiff(id: string, staged = false, repository = '') {
    const project = await this.#gitWorktree(id,repository);
    if((await this.#gitStatusAt(project.path)).some(hiddenChange))throw problem('Use a visible file preview for this repository',403);
    const text = await git(project.path, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', ...(staged ? ['--cached'] : []), '--']);
    return { text, staged, untrackedIncluded: false };
  }

  async #safePath(id: string|undefined, value: string, file: boolean|null = false) {
    const project = id===undefined ? {id:'',name:basename(this.root),path:this.root} : await this.resolve(id);
    this.#validateRelative(value);
    this.#checkVisible(value.split(sep).join('/'));
    const requested = value ? join(project.path, value) : project.path;
    const target = await realpath(requested).catch(() => { throw problem('File not found', 404); });
    this.#checkVisible(target.split(sep).join('/'));
    const rel = relative(await realpath(project.path), target);
    if (rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel)) {
      if(!this.#allowDirectoryLinks)throw problem('Path escapes project',403);
      if((await lstat(requested)).isSymbolicLink()&&!(await lstat(target)).isDirectory())throw problem('File links outside project are not allowed',403);
    }
    if(this.#allowDirectoryLinks){
      const parts=relative(project.path,requested).split(sep);let prefix=project.path;
      for(const part of parts){prefix=join(prefix,part);this.#checkVisible((await realpath(prefix)).split(sep).join('/'));}
    }
    const info = await lstat(target);
    if (info.isSymbolicLink() || (file===null ? !info.isFile()&&!info.isDirectory() : file ? !info.isFile() : !info.isDirectory())) throw problem(file ? 'Not a regular file' : 'Not a directory', 400);
    return { project, target, rel: (this.#allowDirectoryLinks?relative(project.path,requested):rel).split(sep).join('/') };
  }

  #validateRelative(value: string) {
    const windows = process.platform === 'win32';
    if (typeof value !== 'string' || value.includes('\0') || isAbsolute(value) || /^[\\/]{2}|^[a-z]:[\\/]/i.test(value)
      || (value && value.split(windows ? /[\\/]/ : /\//).some(part => !part || part === '..'
        || (windows && (part.includes(':') || /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(part)))))) {
      throw problem('Invalid project-relative path');
    }
  }
  async #safeGitPath(root:string,rel:string) {
    let parent=dirname(join(root,rel));
    while(parent!==root){
      try {
        if(!inside(root,await realpath(parent)))throw problem('Path escapes project',403);
        break;
      } catch(error:any){
        if(!noEntry(error))throw error;
        parent=dirname(parent);
      }
    }
  }

  async listFiles(id: string|undefined, directory = '') {
    const { target, rel } = await this.#safePath(id, directory, false);
    this.#checkVisible(rel);
    const files: { path: string; type: 'file'|'directory'; size: number }[] = [];
    for (const entry of await readdir(target, { withFileTypes: true })) {
      if ((!this.#allowDirectoryLinks&&entry.isSymbolicLink()) || entry.name === '.git' || /^\.env(?:\.|$)/i.test(entry.name)
        || /^(?:credentials?|secrets?)(?:\.|$)/i.test(entry.name) || entry.name === '.codex-uploads') continue;
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      const safe = await this.#safePath(id,path,null).catch(()=>null);if(!safe)continue;
      const info = await lstat(safe.target);
      files.push({ path, type: info.isDirectory() ? 'directory' : 'file', size: info.isFile() ? info.size : 0 });
    }
    return { files: files.sort((a,b) => a.path.localeCompare(b.path)) };
  }

  async readImage(id: string|undefined, path: string, revision?: string, repository = '') {
    if(id===undefined&&(revision!==undefined||repository))throw problem('Root file previews do not support Git versions');
    const limit = 20 * 1024 * 1024;
    let bytes: Buffer;
    if (revision !== undefined) {
      const project = await this.#repository(await this.resolve(id!),repository), rel = this.#historyPath(path);
      if (revision !== 'index') {
        this.#historyCommit(revision);
        const commit = (await git(project.path, ['rev-parse','--verify',revision+'^{commit}']).catch(()=>'')).trim();
        if (commit !== revision.toLowerCase()) throw problem('Commit not found',404);
      }
      const listing = await git(project.path, revision === 'index'
        ? ['ls-files','--stage','-z','--',':(literal)'+rel]
        : ['--literal-pathspecs','ls-tree','-z',revision,'--',rel]);
      const entry = listing.split('\0').find(line => line.slice(line.indexOf('\t')+1) === rel);
      if (!entry) throw problem('Image version not found',404);
      const [mode, second, third] = entry.slice(0,entry.indexOf('\t')).split(' ');
      if (!['100644','100755'].includes(mode) || (revision === 'index' ? third !== '0' : second !== 'blob')) throw problem('Not a regular file version',400);
      const object = revision === 'index' ? second : third;
      if (!/^[0-9a-f]{40,64}$/.test(object)) throw problem('Invalid Git object',400);
      if (Number((await git(project.path,['cat-file','-s',object])).trim()) > limit) throw problem('Image exceeds 20 MiB',413);
      bytes = await gitBytes(project.path,['cat-file','blob',object],30_000,limit+1);
    } else {
      const { target, rel } = await this.#safePath(id, path, true);
      this.#checkVisible(rel);
      if ((await lstat(target)).size > limit) throw problem('Image exceeds 20 MiB',413);
      bytes = await this.#readBounded(target, limit);
    }
    if (bytes.length > limit) throw problem('Image exceeds 20 MiB', 413);
    try {
      const image = sharp(bytes, { limitInputPixels:40_000_000, failOn:'error' });
      const metadata = await image.metadata();
      if (!['png','jpeg','webp','gif','avif','heif','svg'].includes(metadata.format ?? '')) throw new Error('Unsupported image');
      // Rasterize SVG and the first animation frame; never serve executable source.
      return await image.rotate().resize({ width:2048, height:2048, fit:'inside', withoutEnlargement:true }).webp({ quality:85 }).toBuffer();
    } catch { throw problem('Image is invalid, unsupported or exceeds 40 megapixels', 415); }
  }

  async readRawImage(id:string|undefined,path:string) {
    const {target,rel}=await this.#safePath(id,path,true);this.#checkVisible(rel);
    const limit=20*1024*1024;
    if((await lstat(target)).size>limit)throw problem('Image exceeds 20 MiB',413);
    const bytes=await this.#readBounded(target,limit);
    if(bytes.length>limit)throw problem('Image exceeds 20 MiB',413);
    try {
      const image=sharp(bytes,{limitInputPixels:40_000_000,failOn:'error'}),metadata=await image.metadata();
      if(!['png','jpeg'].includes(metadata.format??''))throw new Error('Unsupported original image');
      await image.stats();
      return {bytes,type:metadata.format==='png'?'image/png':'image/jpeg'};
    } catch {throw problem('Original image must be a valid PNG or JPEG within 40 megapixels',415);}
  }

  async fileEntry(id:string|undefined,path:string) {
    const {target,rel}=await this.#safePath(id,path,null);
    return {path:rel,type:(await lstat(target)).isDirectory()?'directory':'file'};
  }

  async readFile(id: string|undefined, path: string) {
    const { target, rel } = await this.#safePath(id, path, true);
    this.#checkVisible(rel);
    return this.#readFileContent(target,rel);
  }

  async #readFileContent(target:string,rel:string) {
    const info = await lstat(target); const bytes = await this.#readBounded(target,MAX_VIEW_BYTES);
    let truncated = info.size > MAX_VIEW_BYTES;
    const encoding=bytes[0]===0xff&&bytes[1]===0xfe?'utf-16le':bytes[0]===0xfe&&bytes[1]===0xff?'utf-16be':'utf-8';
    let text:string;try{text=new TextDecoder(encoding,{fatal:true}).decode(bytes.subarray(0,MAX_VIEW_BYTES),{stream:truncated});}catch{return {path:rel,text:'',size:info.size,truncated,binary:true};}
    if(text.includes('\0'))return {path:rel,text:'',size:info.size,truncated,binary:true};
    const lines = text.split('\n');
    if (lines.length > MAX_VIEW_LINES) { text = lines.slice(0,MAX_VIEW_LINES).join('\n'); truncated = true; }
    return { path: rel, text, size: info.size, truncated, binary: false };
  }

  #writableRelative(value: string) {
    this.#validateRelative(value);
    const rel = process.platform === 'win32' ? value.replaceAll('\\', '/') : value;
    if (rel.length > 1024 || !rel.isWellFormed() || rel.split('/').some(part => part === '.'
      || /[\x00-\x1f]/.test(part)
      || (process.platform === 'win32' && (/[<>"|?*]|[. ]$/.test(part)
        || /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|clock\$)(?: *\.|$)/i.test(part))))) {
      throw problem('Invalid project-relative path');
    }
    this.#checkVisible(rel);
    return rel;
  }

  #newEntryPath(directory: string, name: string) {
    if (typeof name !== 'string' || !name || name.length > 255 || /[\\/]/.test(name) || name === '..') throw problem('Invalid entry name');
    return directory ? directory + '/' + name : name;
  }

  async #writeLocation(id: string, path: string): Promise<WriteLocation> {
    const rel = this.#writableRelative(path);
    if (!rel) throw problem('A project-relative entry is required');
    const project = await this.resolve(id);
    const parts = rel.split('/'), target = join(project.path, ...parts);
    if (!inside(project.path, target)) throw unsafeFilePath();
    this.#checkVisible(target.split(sep).join('/'));
    let parent = project.path;
    const directories: BigIntStats[] = [];
    for (const part of ['', ...parts.slice(0, -1)]) {
      parent = join(parent, part);
      const info = await statEntry(parent);
      if (!info) throw problem('Parent directory not found', 404);
      if (!info.isDirectory() || info.isSymbolicLink() || fold(await realpath(parent)) !== fold(parent)) throw unsafeFilePath();
      directories.push(info);
    }
    return { id, rel, target, parent, directories };
  }

  async #recheckWriteLocation(location: WriteLocation) {
    const current = await this.#writeLocation(location.id, location.rel);
    if (fold(current.target) !== fold(location.target) || !current.directories.every((info, index) => sameEntry(info, location.directories[index]))) throw unsafeFilePath();
  }

  async #writableEntry(location: WriteLocation) {
    const info = await statEntry(location.target);
    if (!info) return null;
    if ((!info.isFile() && !info.isDirectory()) || info.isSymbolicLink() || (info.isFile() && info.nlink !== 1n)
      || fold(await realpath(location.target)) !== fold(location.target)) throw unsafeFilePath();
    return info;
  }

  async #editSnapshot(location: WriteLocation, expectedVersion?: string) {
    const info = await this.#writableEntry(location);
    if (!info) throw expectedVersion ? fileConflict() : problem('File not found', 404);
    if (!info.isFile()) throw expectedVersion ? fileConflict() : problem('Not a regular file');
    if (info.size > MAX_VIEW_BYTES) throw expectedVersion ? fileConflict() : fileTooLarge();
    const handle = await open(location.target, readFlags);
    try {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile() || opened.nlink !== 1n || !sameFile(info, opened)) throw fileConflict();
      const bytes = await readSnapshotBytes(handle, Number(opened.size));
      const after = await handle.stat({ bigint: true });
      await this.#recheckWriteLocation(location);
      const current = await this.#writableEntry(location);
      if (!current || !sameFile(opened, after) || !sameFile(after, current) || BigInt(bytes.length) !== after.size) throw fileConflict();
      const version = fileVersion(bytes);
      if (expectedVersion && version !== expectedVersion) throw fileConflict();
      return { ...editableText(bytes), version, info: current };
    } finally { await handle.close(); }
  }

  async editFile(id: string, path: string) {
    const location = await this.#writeLocation(id, path);
    const { text, version } = await this.#editSnapshot(location);
    return { path: location.rel, text, version, workspaceId: id };
  }

  async #mutateFiles<T>(id: string, mutate: () => Promise<T>): Promise<T> {
    const pending = (this.#fileWrites.get(id) ?? Promise.resolve()).then(mutate);
    const settled = pending.then(() => {}, () => {});
    this.#fileWrites.set(id, settled);
    try { return await pending; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') throw fileExists();
      if (code === 'ENOTEMPTY') throw fileProblem(409, 'DIRECTORY_NOT_EMPTY', 'The directory must be empty before deletion.');
      if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS' || code === 'ELOOP') throw unsafeFilePath();
      if (noEntry(error as NodeJS.ErrnoException)) throw problem('File or parent directory not found', 404);
      if (code === 'ENAMETOOLONG' || code === 'EINVAL') throw problem('Invalid project-relative path');
      throw error;
    } finally { if (this.#fileWrites.get(id) === settled) this.#fileWrites.delete(id); }
  }

  async saveFile(id: string, { path, text, version }: { path: string; text: string; version: string }) {
    if (typeof text !== 'string' || !text.isWellFormed() || text.includes('\r') || textControls.test(text)
      || typeof version !== 'string' || !/^[a-f0-9]{64}$/.test(version)) throw problem('Expected LF text and a file version');
    if (text.length > MAX_VIEW_BYTES) throw fileTooLarge();
    checkTextLines(text);
    return this.#mutateFiles(id, async () => {
      const location = await this.#writeLocation(id, path).catch(error => { if (error.statusCode === 404) throw fileConflict(); throw error; });
      const before = await this.#editSnapshot(location, version).catch(error => { if (noEntry(error)) throw fileConflict(); throw error; });
      const content = text.replaceAll('\n', before.newline);
      const encoded = Buffer.from(content, before.encoding === 'utf-8' ? 'utf8' : 'utf16le');
      if (before.encoding === 'utf-16be') encoded.swap16();
      const bytes = Buffer.concat([before.bom, encoded]);
      if (bytes.length > MAX_VIEW_BYTES) throw fileTooLarge();
      await access(location.target, constants.W_OK).catch(error => { if (noEntry(error)) throw fileConflict(); throw error; });
      const savedVersion = fileVersion(bytes);
      if (savedVersion === version) return { path: location.rel, version };

      const temporary = join(location.parent, '.codex-web-save-' + randomUUID() + '.tmp');
      const handle = await open(temporary, 'wx', 0o600);
      let tempInfo: BigIntStats | undefined, writerClosed = false, replaced = false;
      try {
        tempInfo = await handle.stat({ bigint: true });
        await handle.writeFile(bytes);
        await handle.chmod(Number(before.info.mode & 0o777n));
        await handle.sync();
        await handle.close();
        writerClosed = true;
        await this.#recheckWriteLocation(location);
        const staged = await statEntry(temporary);
        if (!staged?.isFile() || staged.nlink !== 1n || !sameEntry(staged, tempInfo) || staged.size !== BigInt(bytes.length)) throw unsafeFilePath();
        const verification = await open(temporary, readFlags);
        try {
          const opened = await verification.stat({ bigint: true });
          if (!opened.isFile() || opened.nlink !== 1n || !sameFile(staged, opened)
            || !(await readSnapshotBytes(verification, bytes.length)).equals(bytes)) throw unsafeFilePath();
        } finally { await verification.close(); }
        const current = await this.#editSnapshot(location, version).catch(error => { if (noEntry(error)) throw fileConflict(); throw error; });
        const currentTemp = await statEntry(temporary);
        if (!sameFile(before.info, current.info)) throw fileConflict();
        if (!currentTemp?.isFile() || currentTemp.nlink !== 1n || !sameFile(currentTemp, staged)) throw unsafeFilePath();
        // The version is rechecked before rename; Node has no atomic filesystem compare-and-swap.
        await rename(temporary, location.target).catch(error => { if (noEntry(error)) throw fileConflict(); throw error; });
        replaced = true;
        return { path: location.rel, version: savedVersion };
      } finally {
        if (!writerClosed) await handle.close().catch(() => {});
        if (!replaced && tempInfo) {
          try {
            await this.#recheckWriteLocation(location);
            const current = await statEntry(temporary);
            if (current?.isFile() && sameEntry(current, tempInfo)) await unlink(temporary);
          } catch { /* Leave a path whose identity can no longer be established untouched. */ }
        }
      }
    });
  }

  async createFileEntry(id: string, { directory, name, type }: { directory: string; name: string; type: EntryType }) {
    const parent = directory === '.' ? '' : this.#writableRelative(directory);
    if (type !== 'directory' && type !== 'file') throw problem('Invalid entry type');
    return this.#mutateFiles(id, async () => {
      const location = await this.#writeLocation(id, this.#newEntryPath(parent, name));
      await this.#recheckWriteLocation(location);
      if (type === 'directory') await mkdir(location.target);
      else await (await open(location.target, 'wx')).close();
      return { path: location.rel, type };
    });
  }

  async renameFileEntry(id: string, { path, name }: { path: string; name: string }) {
    return this.#mutateFiles(id, async () => {
      const location = await this.#writeLocation(id, path);
      const destination = await this.#writeLocation(id, this.#newEntryPath(location.rel.split('/').slice(0, -1).join('/'), name));
      await this.#recheckWriteLocation(location);
      const info = await this.#writableEntry(location);
      if (!info) throw problem('File not found', 404);
      const existing = await statEntry(destination.target);
      if (existing) {
        const actualName = basename(await realpath(location.target));
        const entries = await readdir(location.parent);
        if (!sameEntry(existing, info) || actualName.toLowerCase() !== name.toLowerCase()
          || !entries.includes(actualName) || entries.includes(name)) throw fileExists();
      }
      await rename(location.target, destination.target);
      return { path: destination.rel, type: info.isDirectory() ? 'directory' : 'file' };
    });
  }

  async deleteFileEntry(id: string, path: string) {
    return this.#mutateFiles(id, async () => {
      const location = await this.#writeLocation(id, path);
      await this.#recheckWriteLocation(location);
      const info = await this.#writableEntry(location);
      if (!info) throw problem('File not found', 404);
      if (info.isDirectory()) await rmdir(location.target);
      else await unlink(location.target);
      return { path: location.rel };
    });
  }

  #checkVisible(rel:string){if(sensitivePath(rel))throw problem('Sensitive file is not readable',403);}
  async #readBounded(path:string,maxBytes:number){const handle=await open(path,'r');try{const bytes=Buffer.allocUnsafe(maxBytes+1);const {bytesRead}=await handle.read(bytes,0,bytes.length,0);return bytes.subarray(0,bytesRead);}finally{await handle.close();}}
  async readReportFile(id:string,path:string,maxBytes:number){const {project,target,rel}=await this.#safePath(id,path,true);this.#checkVisible(rel);const info=await lstat(target);if(info.size>maxBytes)throw problem('Report exceeds size limit',413);const bytes=await this.#readBounded(target,maxBytes);if(bytes.length>maxBytes)throw problem('Report exceeds size limit',413);return {path:rel,bytes,mtimeMs:info.mtimeMs};}

  async #revision(projectPath: string) { try { return (await git(projectPath,['rev-parse','HEAD'])).trim(); } catch { return null; } }

  async #changedFileTarget(id:string,root:string,repository:string,rel:string) {
    const {target}=await this.#safePath(id,repository?repository+'/'+rel:rel,true);
    if(!inside(root,target))throw problem('Path escapes repository',403);
    return target;
  }

  async gitFiles(id: string, staged = false, repository = '') {
    const {path}=await this.#gitWorktree(id,repository),entries=await this.#gitStatusAt(path);
    return {files:await this.#gitFileGroup(id,path,repository,entries,staged),revision:await this.#revision(path)};
  }

  async gitFileGroups(id:string,repository='') {
    const {path}=await this.#gitWorktree(id,repository),head=await this.#revision(path);
    const entries=await this.#gitStatusAt(path);
    const [worktree,staged]=await Promise.all([
      this.#gitFileGroup(id,path,repository,entries,false),
      this.#gitFileGroup(id,path,repository,entries,true),
    ]);
    const count=new Set([...worktree,...staged].map(file=>file.path)).size;
    // HEAD can move while the two groups' diff stats are being read.
    return {worktree,staged,count,revision:head===await this.#revision(path)?head:null};
  }

  async #gitFileGroup(id:string,root:string,repository:string,entries:GitStatusEntry[],staged:boolean) {
    const files=[];
    const changed=entries.filter(entry=>!gitUnmerged(entry)&&!hiddenChange(entry)).map(entry=>{const selected=staged?entry.index:entry.worktree;return {...entry,status:entry.index==='?'?(staged?'unchanged':'untracked'):selected.trim()?selected:'unchanged'};}).filter(entry=>entry.status!=='unchanged');
    const stats=changed.some(entry=>entry.status!=='untracked')?parseNumstat((await git(root,['diff','--numstat','-z','-M','--no-ext-diff','--no-textconv','--no-color',...(staged?['--cached']:[]),'--'])).split('\0')):new Map();
    for (const entry of changed) {
      const {status,path}=entry;
      // Git reports untracked embedded repositories as slash-terminated directory entries.
      if (status === 'untracked' && path.endsWith('/')) continue;
      let added=0, deleted=0, binary=false;
      if (status === 'untracked') {
        const target=await this.#changedFileTarget(id,root,repository,path).catch((error:any)=>{
          if(error.code==='PROJECT_ERROR'&&[400,403,404].includes(error.statusCode))return null;
          throw error;
        });
        if(target){const content=await this.#readFileContent(target,path);binary=content.binary;if(!binary)added=content.text.split('\n').length-(content.text.endsWith('\n')?1:0);}
      }
      else {const stat=stats.get(path);if(stat){({added,deleted,binary}=stat);}}
      files.push({path, ...(entry.originalPath?{oldPath:entry.originalPath}:{}), status: status === 'R' ? 'renamed' : status, added, deleted, binary});
    }
    return files;
  }

  async gitPatch(id: string, path: string, staged = false, repository = '') {
    const project=await this.#gitWorktree(id,repository),rel=this.#historyPath(path);
    return this.#gitPatchAt(id,project.path,repository,rel,staged);
  }

  async #gitPatchAt(id:string,root:string,repository:string,rel:string,staged:boolean) {
    await this.#safeGitPath(root,rel);
    const entry=(await this.#gitStatusAt(root)).find(e=>e.path===rel);
    if(entry&&(hiddenChange(entry)||gitUnmerged(entry)))throw problem('Path is unavailable in ordinary changes',409);
    const untracked=!staged&&entry?.index==='?';
    if (untracked) {
      const target=await this.#changedFileTarget(id,root,repository,rel);const info=await lstat(target);if(info.size>MAX_PATCH_BYTES)throw problem('Patch exceeds 5 MiB',413);const bytes=await this.#readBounded(target,MAX_PATCH_BYTES);if(bytes.subarray(0,8192).includes(0))return '';let text:string;try{text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);}catch{return '';}const finalNewline=text.endsWith('\n');const lines=text.split('\n');if(finalNewline)lines.pop();const body=lines.map(line=>`+${line}`).join('\n');return `diff --git a/${rel} b/${rel}\nnew file mode 100644\n--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${lines.length} @@\n${body}${finalNewline?'\n':'\n\\ No newline at end of file\n'}`;
    }
    const paths=[':(literal)'+rel];
    if(entry?.originalPath&&/[RC]/.test(staged?entry.index:entry.worktree))paths.push(':(literal)'+this.#historyPath(entry.originalPath));
    const patch=await git(root,['diff','--no-ext-diff','--no-textconv','--no-color',...(staged?['--cached']:[]),'--',...paths],30_000,MAX_PATCH_BYTES+1);if(Buffer.byteLength(patch)>MAX_PATCH_BYTES)throw problem('Patch exceeds 5 MiB',413);return patch;
  }

  async gitFileDiff(id: string, path: string, staged = false, repository = '') {
    const rel=this.#historyPath(path),project=await this.#gitWorktree(id,repository);
    if (imagePath(rel)) {
      const entries=await this.#gitStatusAt(project.path);
      const entry = entries.find(item => item.path === rel), code = entry && (staged ? entry.index : entry.worktree);
      if(entry&&(hiddenChange(entry)||gitUnmerged(entry)))throw problem('Path is unavailable in ordinary changes',409);
      if (!entry || !code?.trim() || (staged && code === '?')) throw problem('Path is not a changed file');
      const head = await this.#revision(project.path);
      const oldPath = /[RC]/.test(code) && entry.originalPath ? this.#historyPath(entry.originalPath) : rel;
      return {path:rel,staged,revision:head,images:{
        before: code === 'A' || code === '?' || (staged && !head) ? null : {path:oldPath,revision:staged ? head : 'index'},
        after: code === 'D' ? null : staged ? {path:rel,revision:'index'} : {path:repository?repository+'/'+rel:rel},
      }};
    }
    const patch=await this.#gitPatchAt(id,project.path,repository,rel,staged);
    return parsePatch(rel,patch,{staged,revision:await this.#revision(project.path)});
  }

  async #historyRefs(projectPath:string,withBranches=true) {
    const current=withBranches?(await git(projectPath,['symbolic-ref','--quiet','HEAD']).catch(()=>'')).trim():'';
    const text=await git(projectPath,['for-each-ref','--format=%(objectname)%00%(refname)%00%(*objectname)%00%(symref)','refs/heads','refs/remotes','refs/tags']);
    const refs=new Map<string,string[]>(); const branches:{name:string;ref:string;current:boolean}[]=[];
    for(const line of text.split('\n')){if(!line)continue;const [object,ref,peeled,symbolic]=line.split('\0');const id=peeled||object;if(!refs.has(id))refs.set(id,[]);refs.get(id)!.push(ref);if(withBranches&&(ref.startsWith('refs/heads/')||ref.startsWith('refs/remotes/')&&!symbolic))branches.push({name:ref.replace(/^refs\/(heads|remotes)\//,''),ref,current:ref===current});}
    if(current&&!branches.some(branch=>branch.ref===current))branches.push({name:current.slice(11),ref:current,current:true});
    return {refs,branches:branches.sort((a,b)=>a.name.localeCompare(b.name))};
  }

  #historyCommit(value:string) { if(!/^[0-9a-f]{40,64}$/i.test(value))throw problem('Invalid commit'); return value; }
  #historyPath(value:string,sensitive=true) { this.#validateRelative(value); const rel=value.split(sep).join('/'); if(sensitive&&this.#sensitiveHistoryPath(rel))throw problem('Sensitive file is not readable',403); return rel; }
  #sensitiveHistoryPath(rel:string){return sensitivePath(rel);}

  async gitLog(id:string,ref='HEAD',cursor?:string,repository='') {
    const {path,identity,isRepository}=await this.#repository(await this.resolve(id),repository);
    if(!isRepository)return {repository:false,commits:[],branches:[],nextCursor:null};
    const revision=await this.#revision(path);
    let tips:string[]; let skip=0;
    if(cursor){try{if(typeof cursor!=='string'||cursor.length>4096)throw new Error();const value=JSON.parse(inflateRawSync(Buffer.from(cursor,'base64url'),{maxOutputLength:64*1024}).toString());if(Object.keys(value).sort().join(',')!=='order,ref,repository,skip,tips'||value.repository!==identity||value.order!=='committer-date-v1'||value.ref!==ref||!Array.isArray(value.tips)||value.tips.length>512||!value.tips.every((tip:any)=>/^[0-9a-f]{40,64}$/i.test(tip))||!Number.isSafeInteger(value.skip)||value.skip<1)throw new Error();({tips,skip}=value);}catch{throw problem('Invalid history cursor; refresh the history');}}
    else if(ref==='HEAD') tips=revision?[revision]:[];
    else if(ref==='all') { tips=[...new Set((await git(path,['for-each-ref','--format=%(objectname)','refs/heads','refs/remotes','refs/tags'])).split(/\s+/).filter(Boolean))]; }
    else { if(!/^refs\/(?:heads|tags|remotes)\//.test(ref)||/[\x00-\x1f]/.test(ref))throw problem('Invalid Git ref');await git(path,['check-ref-format',ref]).catch(()=>{throw problem('Invalid Git ref')});const tip=(await git(path,['rev-parse','--verify',ref+'^{commit}']).catch(()=>'')).trim();if(!tip)throw problem('Git ref not found',404);tips=[tip]; }
    if(tips.length>512)throw problem('分支过多，请选择具体分支',409);
    const {refs,branches}=await this.#historyRefs(path);
    if(!tips.length)return {repository:true,commits:[],branches,nextCursor:null};
    // ponytail: scan all reachable timestamps per page, bounded by Git's 2 MiB/30 s limits;
    // use a persisted sorted index if larger histories need support. Never return a partial scan.
    const order=(await git(path,['rev-list','--date-order','--timestamp',...tips])).trim().split('\n').filter(Boolean).map(line=>{const [date,id]=line.split(' ');return {date:Number(date),id};}).sort((a,b)=>b.date-a.date);
    const selected=order.slice(skip,skip+HISTORY_PAGE_SIZE),more=order.length>skip+HISTORY_PAGE_SIZE;
    const raw=selected.length?await git(path,['log','--no-walk=unsorted','--format=%H%x00%P%x00%s%x00%an%x00%cI%x00',...selected.map(item=>item.id)]):'';
    const fields=raw.split('\0'); const commits:any[]=[];
    for(let i=0;i+4<fields.length;i+=5){const commitId=fields[i].replace(/^\s+/,'');if(!commitId)continue;commits.push({id:commitId,parents:fields[i+1].trim().split(/\s+/).filter(Boolean),subject:fields[i+2],author:fields[i+3],date:fields[i+4],refs:refs.get(commitId)??[]});}
    const nextCursor=more?deflateRawSync(JSON.stringify({order:'committer-date-v1',ref,tips,skip:skip+HISTORY_PAGE_SIZE,repository:identity})).toString('base64url'):null;if(nextCursor&&nextCursor.length>4096)throw problem('分支过多，请选择具体分支',409);return {repository:true,commits,branches,nextCursor,revision};
  }

  async #commitInfo(projectPath:string,value:string,withRefs=true) {
    const requested=this.#historyCommit(value);const raw=await git(projectPath,['show','-s','--format=%H%x00%P%x00%s%x00%B%x00%an%x00%cI%x00',`${requested}^{commit}`]).catch(()=>{throw problem('Commit not found',404)});
    const [commitId,parents,subject,message,author,date]=raw.split('\0');const refs=withRefs?(await this.#historyRefs(projectPath,false)).refs:new Map<string,string[]>();
    return {id:commitId,parents:parents.trim().split(/\s+/).filter(Boolean),subject,message:message.replace(/\n$/,''),author,date,refs:refs.get(commitId)??[]};
  }

  async #historyPatch(projectPath:string,commit:string,parent:string|null,paths:string[]){const pathspecs=paths.map(path=>':(literal)'+path);return parent?git(projectPath,['diff','--no-ext-diff','--no-textconv','--no-color','-M',parent,commit,'--',...pathspecs],30_000,MAX_PATCH_BYTES+1):git(projectPath,['diff-tree','--root','--no-commit-id','-r','-p','--no-ext-diff','--no-textconv','--no-color',commit,'--',...pathspecs],30_000,MAX_PATCH_BYTES+1);}

  async #historyChanges(projectPath:string,commit:string,parent:string|null,withStats=true){
    const args=parent
      ?['diff','--raw',...(withStats?['--numstat']:[]),'-z','-M','--no-ext-diff','--no-textconv','--no-color',parent,commit,'--']
      :['diff-tree','--root','--no-commit-id','-r','--raw',...(withStats?['--numstat']:[]),'-z','-M','--no-ext-diff','--no-textconv','--no-color',commit,'--'];
    const parts=(await git(projectPath,args,30_000,MAX_PATCH_BYTES+1)).split('\0');let i=0;
    const changes:{path:string;oldPath?:string;statusCode:string}[]=[];
    while(parts[i]?.startsWith(':')){
      const header=parts[i++],statusCode=header.slice(header.lastIndexOf(' ')+1)[0];if(!statusCode)throw problem('Git returned invalid diff data',409);
      const oldPath=/^[RC]/.test(statusCode)?this.#historyPath(parts[i++],false):undefined;
      const path=this.#historyPath(parts[i++],false);changes.push({path,...(oldPath?{oldPath}:{}),statusCode});
    }
    const stats=withStats?parseNumstat(parts,i):new Map<string,{added:number;deleted:number;binary:boolean}>(),paths=new Set(changes.flatMap(change=>change.oldPath?[change.oldPath,change.path]:[change.path])),trees=new Set<string>();
    for(const path of paths)for(let slash=path.indexOf('/');slash>=0;slash=path.indexOf('/',slash+1)){const ancestor=path.slice(0,slash);if(paths.has(ancestor))trees.add(ancestor);}
    return changes.filter(change=>!this.#sensitiveHistoryPath(change.path)&&!(change.oldPath&&this.#sensitiveHistoryPath(change.oldPath))&&!trees.has(change.path)&&!(change.oldPath&&trees.has(change.oldPath))).map(change=>{
      const stat=stats.get(change.path)??{added:0,deleted:0,binary:false};
      return {path:change.path,...(change.oldPath?{oldPath:change.oldPath}:{}),status:change.statusCode==='A'?'added':change.statusCode==='D'?'deleted':change.statusCode==='R'?'renamed':change.statusCode==='C'?'copied':'modified',...stat};
    });
  }

  async gitCommit(id:string,commit:string,parent?:string,repository='') {
    const {path}=await this.#repository(await this.resolve(id),repository);const info=await this.#commitInfo(path,commit);const selected=parent===undefined?info.parents[0]??null:this.#historyCommit(parent);
    if(selected&&!info.parents.includes(selected))throw problem('Parent is not a parent of commit');
    return {commit:info,parent:selected,files:await this.#historyChanges(path,info.id,selected)};
  }

  async gitCommitDiff(id:string,commit:string,parent:string|undefined,pathValue:string,repository=''){const project=await this.#repository(await this.resolve(id),repository);const path=this.#historyPath(pathValue);const info=await this.#commitInfo(project.path,commit,false);const parentId=parent===undefined?info.parents[0]??null:this.#historyCommit(parent);if(parentId&&!info.parents.includes(parentId))throw problem('Parent is not a parent of commit');const file=(await this.#historyChanges(project.path,info.id,parentId,false)).find(item=>item.path===path);if(!file)throw problem('Path is not a changed file');if(imagePath(path))return {path,commit:info.id,parent:parentId,images:{before:!parentId||file.status==='added'?null:{path:file.oldPath??path,revision:parentId,...(repository?{repository}:{})},after:file.status==='deleted'?null:{path,revision:info.id,...(repository?{repository}:{})}}};const patch=await this.#historyPatch(project.path,info.id,parentId,[...(file.oldPath?[file.oldPath]:[]),path]);return parsePatch(path,patch,{commit:info.id,parent:parentId});}
}
