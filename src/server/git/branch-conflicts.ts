import {randomUUID} from 'node:crypto';
import {lstat,open,rename,unlink} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {editableText} from '../../projects.ts';
import type {GitCommand,GitPreview,GitResult} from './contracts.ts';
import {fail,sha256,type GitContext} from './context.ts';

const maxBytes=1024*1024;
const maxLines=20_000;
const textControls=/[\x00-\x08\x0b-\x1f\x7f]/;
type Stage={mode:string;oid:string};
type TextSnapshot=ReturnType<typeof editableText>;

async function stat(path:string){
  try{return await lstat(path);}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;return fail('The conflict file is unavailable. Check the worktree locally.');}
}

async function diskFile(c:GitContext,path:string){
  const components=path.split('/');
  let target=c.path;
  for(const part of components.slice(0,-1)){
    target=join(target,part);
    const parent=await stat(target);
    if(parent&&!parent.isDirectory())fail('The conflict path crosses an unsupported directory entry');
  }
  target=join(target,components.at(-1)!);
  const info=await stat(target);
  if(info&&!info.isFile())fail('Resolve this special conflict path in the local Git client');
  return {target,info};
}

function decode(bytes:Buffer):TextSnapshot|undefined{
  try{
    const value=editableText(bytes);
    if(value.text.split('\n').length<=maxLines&&encode(value,value.text).equals(bytes))return value;
  }catch{/* The file stays available for a verified whole-side choice. */}
}

function encode(file:TextSnapshot,content:string){
  const endingText=content.replaceAll('\n',file.newline);
  const bytes=Buffer.from(endingText,file.encoding==='utf-8'?'utf8':'utf16le');
  if(file.encoding==='utf-16be')bytes.swap16();
  return Buffer.concat([file.bom,bytes]);
}

async function readDisk(c:GitContext,path:string){
  const {target,info}=await diskFile(c,path);
  if(!info||info.size>maxBytes)return {target,info};
  const handle=await open(target,'r').catch(()=>fail('The conflict file could not be opened. Reload it before editing.'));
  try{
    const actual=await handle.stat();
    if(actual.dev!==info.dev||actual.ino!==info.ino||actual.size!==info.size||actual.mtimeMs!==info.mtimeMs)fail('The conflict file changed. Reload it before editing.');
    const buffer=Buffer.alloc(actual.size+1);
    const {bytesRead}=await handle.read(buffer,0,buffer.length,0);
    if(bytesRead!==actual.size)fail('The conflict file changed. Reload it before editing.');
    const bytes=buffer.subarray(0,bytesRead);
    return {target,info,bytes,text:decode(bytes)};
  }catch(error){
    if(error instanceof Error&&'statusCode' in error)throw error;
    return fail('The conflict file could not be read. Reload it before editing.');
  }finally{await handle.close().catch(()=>{});}
}

async function conflict(c:GitContext,q:GitCommand){
  if(!Array.isArray(q.paths)||q.paths.length!==1)fail('Select one visible conflict file',400);
  const path=q.paths[0];
  if(typeof path!=='string'||!path||path.length>1024||!path.isWellFormed()||path.split('/').some(part=>!part||part==='.'||part==='..'||part.toLowerCase()==='.git')
    ||(process.platform==='win32'&&/[\\:]/.test(path))||!c.state.conflicts.includes(path)||c.restricted(path))fail('Select one visible conflict file',400);
  if(q.side!==undefined&&!['ours','theirs','manual','delete'].includes(q.side))fail('Select a valid conflict resolution',400);
  if(q.side!=='manual'&&q.content!==undefined)fail('Text is only accepted for manual conflict resolutions',400);
  const raw=await c.bytes(['ls-files','--unmerged','-z','--',path]);
  const parsed=new Map<number,Stage>();
  for(const record of raw.toString('utf8').split('\0').filter(Boolean)){
    const match=/^(\d{6}) ([a-f0-9]{40}|[a-f0-9]{64}) ([123])\t([\s\S]+)$/.exec(record);
    if(!match||match[4]!==path||!['100644','100755'].includes(match[1]))fail('Resolve this special conflict path in the local Git client');
    parsed.set(Number(match[3]),{mode:match[1],oid:match[2]});
  }
  if(!parsed.has(2)&&!parsed.has(3))fail('This file is no longer conflicted');
  const disk=await readDisk(c,path);
  const version=sha256(JSON.stringify([sha256(raw),disk.info?.size,disk.info?.mode,disk.info?.ino,disk.info?.mtimeMs,disk.info?.ctimeMs,disk.bytes&&sha256(disk.bytes)]));
  if(q.side?version!==q.sourceVersion:q.sourceVersion!==undefined)fail('The conflict file changed. Reload it before choosing a resolution.');
  const [base,ours,theirs]=[parsed.get(1),parsed.get(2),parsed.get(3)];
  if(q.side==='delete'&&ours&&theirs)fail('Choose a side or edit the result for this conflict',400);
  if(q.side==='ours'&&!ours||q.side==='theirs'&&!theirs)fail('The selected side has no file. Confirm the deletion instead.',400);
  return {path,base,ours,theirs,disk,version};
}

async function blobText(c:GitContext,stage:Stage|undefined){
  if(!stage)return;
  const size=Number((await c.git(['cat-file','-s',stage.oid])).trim());
  if(!Number.isSafeInteger(size)||size<0||size>maxBytes)return;
  return decode(await c.bytes(['cat-file','blob',stage.oid]))?.text;
}

async function manualBytes(c:GitContext,q:GitCommand,path:string,disk:Awaited<ReturnType<typeof readDisk>>){
  if(!disk.text||typeof q.content!=='string'||!q.content.isWellFormed()||q.content.length>maxBytes||q.content.split('\n').length>maxLines||textControls.test(q.content))fail('This conflict cannot be edited as bounded text',400);
  const attr=(await c.git(['check-attr','-z','conflict-marker-size','--',path])).split('\0')[2];
  const size=Number(attr);
  const marker=(count:number)=>new RegExp(`^(?:<{${count},}|\\|{${count},}|={${count},}|>{${count},})(?:[^\\S\\n]|$)`,'m');
  if(marker(7).test(q.content)||(Number.isSafeInteger(size)&&size>0&&size<=1024&&marker(size).test(q.content)))fail('Remove all unresolved conflict markers before staging the result');
  const bytes=encode(disk.text,q.content);
  if(bytes.length>maxBytes||decode(bytes)?.text!==q.content)fail('The edited text cannot be saved without changing its encoding',400);
  return bytes;
}

export async function previewConflict(c:GitContext,q:GitCommand):Promise<GitPreview>{
  const {path,base,ours,theirs,disk,version}=await conflict(c,q);
  if(q.side==='manual')await manualBytes(c,q,path,disk);
  const [baseText,oursText,theirsText]=await Promise.all([blobText(c,base),blobText(c,ours),blobText(c,theirs)]);
  const binary=Boolean((base&&baseText===undefined)||(ours&&oursText===undefined)||(theirs&&theirsText===undefined)||!disk.text);
  const result=q.side==='manual'?q.content:q.side==='ours'?oursText:q.side==='theirs'?theirsText:q.side==='delete'?undefined:disk.text?.text;
  return {title:`Resolve ${path}`,files:[path],base:baseText,ours:oursText,theirs:theirsText,result,binary,
    oursExists:Boolean(ours),theirsExists:Boolean(theirs),sourceVersion:version};
}

async function saveDisk(c:GitContext,path:string,disk:Awaited<ReturnType<typeof readDisk>>,bytes:Buffer){
  if(!disk.info||!disk.bytes)fail('The conflict file is no longer editable');
  if(disk.bytes.equals(bytes))return;
  const temporary=join(dirname(disk.target),`.codex-web-resolve-${randomUUID()}.tmp`);
  const handle=await open(temporary,'wx',0o600).catch(()=>fail('Could not prepare a saved conflict result. Check file permissions locally.'));
  try{
    await handle.writeFile(bytes);
    await handle.chmod(disk.info.mode&0o777);
    await handle.sync();
    await handle.close();
    const current=await readDisk(c,path);
    if(!current.bytes?.equals(disk.bytes)||current.info?.ino!==disk.info.ino||current.info?.dev!==disk.info.dev)fail('The conflict file changed. Reload it before editing.');
    await rename(temporary,disk.target);
  }catch(error){
    if(error instanceof Error&&'statusCode' in error)throw error;
    fail('Could not replace the conflict file. Check file permissions and locks locally.');
  }finally{
    await handle.close().catch(()=>{});
    await unlink(temporary).catch(()=>{});
  }
}

export async function executeConflict(c:GitContext,q:GitCommand):Promise<GitResult>{
  const {path,ours,theirs,disk}=await conflict(c,q);
  if(!q.side)fail('Choose a conflict resolution before saving',400);
  if(q.side==='delete'){
    await c.git(['rm','--',path]);
    return {status:'success'};
  }
  if(q.side==='manual')await saveDisk(c,path,disk,await manualBytes(c,q,path,disk));
  else await c.git(['checkout',`--${q.side}`,'--',path]);
  await c.git(['add','--',path]);
  const remaining=await c.bytes(['ls-files','--unmerged','-z','--',path]);
  if(remaining.length)fail('Git did not resolve the index entry');
  if(q.side==='ours'||q.side==='theirs'){
    const expected=q.side==='ours'?ours:theirs;
    const record=(await c.bytes(['ls-files','--stage','-z','--',path])).toString('utf8');
    if(record!==`${expected!.mode} ${expected!.oid} 0\t${path}\0`)return {status:'partial',message:'Git staged a different file mode or object. Review the index before continuing.'};
  }
  return {status:'success'};
}
