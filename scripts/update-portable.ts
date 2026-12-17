import {readFile,writeFile,mkdir,mkdtemp,copyFile,rename,unlink,readdir,lstat,link} from 'node:fs/promises';
import {join,resolve,dirname,basename} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {inflateRawSync} from 'node:zlib';
import {spawnSync} from 'node:child_process';
import {request} from 'node:http';
import {createServer} from 'node:net';
import {digest,environmentFile,appFile,safePath,checkedPath,verifyFiles,validateManifest,runtimeFingerprint,type Manifest} from './portable-manifest.ts';
import {claimUpdateLaunch,instanceFingerprint,readManagedInstance,sameManagedInstance,supportsMaintenance,managedProcessExited,waitForManagedExit,type ManagedInstance} from './managed-instance.ts';

type Ownership={originalFingerprint?:string;originalPid?:number;launchId?:string;launchPid?:number};
type Launch={id:string;legacy:boolean;leaveRunning:boolean;recordPid:(pid:number)=>Promise<void>};
type Lifecycle={prepare:(ownership?:Ownership)=>Promise<boolean|ManagedInstance>;stop:()=>Promise<void>;start:(launch:Launch)=>Promise<void>;assertStopped?:()=>Promise<void>;cancelPreparation?:()=>Promise<void>};
type Journal=Ownership&{old:Manifest;next:Manifest;backup:string;wasRunning:boolean;phase:'backup'|'applying'|'complete'};
const runnerFiles=['update-portable.ts','portable-manifest.ts','managed-instance.ts'];
const exists=async(path:string)=>lstat(path).then(()=>true,(e:any)=>{if(e.code==='ENOENT')return false;throw e;});
const json=async(path:string)=>JSON.parse(await readFile(path,'utf8'));
async function save(path:string,value:any){const temporary=path+'.tmp';await writeFile(temporary,JSON.stringify(value),{mode:0o600});await rename(temporary,path);}
async function localDirectory(root:string,path:string){
  let current=root;if((await lstat(root)).isSymbolicLink())throw Error('Installation root must not be a link');
  for(const part of path.split('/')){current=join(current,part);await mkdir(current).catch((e:any)=>{if(e.code!=='EEXIST')throw e;});if(!(await lstat(current)).isDirectory()||(await lstat(current)).isSymbolicLink())throw Error('Unsafe local update directory');}
  return current;
}
async function locked<T>(root:string,recover:boolean,job:(directory:string,token:string)=>Promise<T>){
  root=resolve(root);const directory=await localDirectory(root,'.local/updates'),lock=join(root,'.local/update-lock.json');
  if(recover&&await exists(lock)){const old=await json(lock);if(!Number.isInteger(old.pid)||old.pid<1||old.pid>0x7fffffff||!managedProcessExited(old.pid))throw Error('An updater is still running');await unlink(lock);}
  const token=randomUUID(),owner=join(directory,'owner-'+token+'.json');
  try{
    await writeFile(owner,JSON.stringify({pid:process.pid,token}),{flag:'wx',mode:0o600});
    // Publish a complete owner atomically; interruption cannot leave an empty lock.
    await link(owner,lock).catch((error:any)=>{if(error.code==='EEXIST')throw Error('Update already in progress; use --recover after an interrupted update.');throw Error('Atomic update locking requires a filesystem with hard-link support: '+error.message);});
  }finally{await unlink(owner).catch((error:any)=>{if(error.code!=='ENOENT')throw error;});}
  try{return await job(directory,token);}
  finally{if((await json(lock).catch(()=>({}))).token===token)await unlink(lock);}
}

// Only the ZIP subset emitted by our release build is accepted. No extraction tools or dependencies required.
export async function extractUpdate(archive:Buffer,destination:string){
  if(archive.length>128*1024*1024)throw Error('Update archive too large');
  let end=archive.length-22;while(end>=Math.max(0,archive.length-65557)&&archive.readUInt32LE(end)!==0x06054b50)end--;
  if(end<0||archive.readUInt32LE(end)!==0x06054b50||end+22+archive.readUInt16LE(end+20)!==archive.length)throw Error('Invalid ZIP directory');
  const count=archive.readUInt16LE(end+10),central=archive.readUInt32LE(end+16);
  if(archive.readUInt16LE(end+4)||archive.readUInt16LE(end+6)||count!==archive.readUInt16LE(end+8)||count>10000||central+archive.readUInt32LE(end+12)!==end)throw Error('Unsupported ZIP format');
  let offset=central,total=0,prefix='';const names=new Set<string>(),entries:{path:string;start:number;length:number;size:number;method:number}[]=[];
  for(let i=0;i<count;i++){
    if(offset+46>end||archive.readUInt32LE(offset)!==0x02014b50)throw Error('Invalid ZIP entry');
    const flags=archive.readUInt16LE(offset+8),method=archive.readUInt16LE(offset+10),length=archive.readUInt32LE(offset+20),size=archive.readUInt32LE(offset+24),n=archive.readUInt16LE(offset+28),extra=archive.readUInt16LE(offset+30),comment=archive.readUInt16LE(offset+32),attributes=archive.readUInt32LE(offset+38),local=archive.readUInt32LE(offset+42);
    const name=archive.subarray(offset+46,offset+46+n).toString('utf8'),directory=name.endsWith('/'),parts=name.replace(/\/$/,'').split('/');
    safePath(parts.join('/'));if(!prefix)prefix=parts[0];if(parts[0]!==prefix||flags&1||![0,8].includes(method)||((attributes>>>16)&0xf000)===0xa000)throw Error('Unsupported update entry');
    offset+=46+n+extra+comment;if(offset>end||names.has(name.toLowerCase()))throw Error('Duplicate update entry');names.add(name.toLowerCase());
    if(directory)continue;const path=parts.slice(1).join('/');if(path!=='manifest.json'&&!appFile(path))throw Error('Unexpected update file: '+path);
    if(local+30>central||archive.readUInt32LE(local)!==0x04034b50||archive.readUInt16LE(local+8)!==method||archive.readUInt16LE(local+6)!==flags)throw Error('Invalid ZIP local header');
    const localN=archive.readUInt16LE(local+26),start=local+30+localN+archive.readUInt16LE(local+28);
    if(archive.subarray(local+30,local+30+localN).toString('utf8')!==name||start+length>central||size>64*1024*1024||(total+=size)>256*1024*1024)throw Error('Invalid update size');
    entries.push({path,start,length,size,method});
  }
  if(offset!==end||!entries.some(e=>e.path==='manifest.json'))throw Error('Missing update manifest');
  for(const e of entries){const compressed=archive.subarray(e.start,e.start+e.length),bytes=e.method===0?compressed:inflateRawSync(compressed,{maxOutputLength:Math.max(1,e.size)});if(bytes.length!==e.size)throw Error('Invalid ZIP output size');const path=await checkedPath(destination,e.path);await mkdir(dirname(path),{recursive:true});await writeFile(path,bytes,{flag:'wx',mode:e.path.endsWith('.sh')?0o755:0o644});}
}

async function payloadFiles(root:string,prefix=''):Promise<string[]>{let paths:string[]=[];for(const e of await readdir(join(root,prefix),{withFileTypes:true})){const path=prefix?prefix+'/'+e.name:e.name;safePath(path);if(e.isSymbolicLink())throw Error('Update payload contains links');if(e.isDirectory())paths.push(...await payloadFiles(root,path));else if(e.isFile())paths.push(path);else throw Error('Unsupported update file');}return paths;}
async function prepareRecovery(directory:string){
  const runner=await mkdtemp(join(directory,'recovery-'));
  for(const file of runnerFiles)await copyFile(new URL(file,import.meta.url),join(runner,file));
  const entry=join(directory,'recover.mjs');
  await writeFile(entry+'.tmp',`import {fileURLToPath} from 'node:url';\nimport {recoverUpdate} from './${basename(runner)}/update-portable.ts';\nrecoverUpdate(fileURLToPath(new URL('../..',import.meta.url))).catch(error=>{console.error(error.message);process.exitCode=1;});\n`,{mode:0o600});
  await rename(entry+'.tmp',entry);
}
async function startForUpdate(control:Lifecycle,pending:string,journal:Journal,manifest:Manifest){
  journal.launchId=randomUUID();
  delete journal.launchPid;
  await save(pending,journal);
  const legacy=!manifest.files.some(file=>file.path==='scripts/managed-instance.ts');
  await control.start({id:journal.launchId,legacy,leaveRunning:journal.wasRunning,recordPid:async pid=>{
    journal.launchPid=pid;
    await save(pending,journal);
  }});
}
async function restore(root:string,directory:string,journal:Journal){
  if(!/^backup-[a-f0-9-]+$/.test(journal.backup))throw Error('Invalid recovery backup');
  const old=validateManifest(journal.old),next=validateManifest(journal.next),backup=join(directory,journal.backup);
  const previous=old.files.filter(e=>!environmentFile(e.path));await verifyFiles(backup,previous);
  for(const path of new Set([...previous,...next.files.filter(e=>!environmentFile(e.path))].map(e=>e.path))){const target=await checkedPath(root,path);if(previous.some(e=>e.path===path)){await mkdir(dirname(target),{recursive:true});await copyFile(await checkedPath(backup,path),target);}else await unlink(target).catch((e:any)=>{if(e.code!=='ENOENT')throw e;});}
  await save(join(root,'manifest.json'),old);
}

export async function applyUpdate(root:string,payload:string,lifecycle?:Lifecycle){
  root=resolve(root);payload=resolve(payload);
  return locked(root,false,async(directory,token)=>{
    const pending=join(directory,'pending.json');if(await exists(pending))throw Error('Interrupted update found; run --recover first');
    const old=validateManifest(await json(await checkedPath(root,'manifest.json'))),next=validateManifest(await json(await checkedPath(payload,'manifest.json')));
    if(old.platform!==process.platform+'-'+process.arch||runtimeFingerprint(old)!==runtimeFingerprint(next))throw Error('运行环境不兼容，请下载完整便携包 (runtime mismatch)');
    const application=next.files.filter(e=>!environmentFile(e.path));
    const paths=await payloadFiles(payload),expected=new Set(['manifest.json',...application.map(e=>e.path)]);if(paths.length!==expected.size||paths.some(p=>!expected.has(p)))throw Error('Update payload does not match manifest');
    await verifyFiles(payload,application);await verifyFiles(root,old.files);
    // npm bookkeeping is not executable runtime content; preserve the installed environment's exact manifest.
    next.files=[...old.files.filter(e=>environmentFile(e.path)),...application];
    for(const e of application)if(!old.files.some(old=>old.path===e.path)&&await exists(await checkedPath(root,e.path)))throw Error('Update would overwrite an unmanaged file: '+e.path);
    await prepareRecovery(directory);
    const control=lifecycle??nativeLifecycle(root,token),original=await control.prepare();
    const backup='backup-'+randomUUID(),journal:Journal={old,next,backup,wasRunning:!!original,phase:'backup'};
    if(typeof original==='object'){
      journal.originalFingerprint=instanceFingerprint(original);
      journal.originalPid=original.pid;
    }
    try{await save(pending,journal);}
    catch(error){await control.cancelPreparation?.().catch(()=>{});throw error;}
    // A failed first stop may already have been accepted. Preserve the recovery record without retrying it.
    await control.stop();
    let starting=false;
    try{
      await mkdir(join(directory,backup));
      for(const e of old.files.filter(e=>!environmentFile(e.path))){const to=join(directory,backup,e.path);await mkdir(dirname(to),{recursive:true});await copyFile(await checkedPath(root,e.path),to);}
      journal.phase='applying';await save(pending,journal);
      await control.assertStopped?.();
      for(const e of application){const to=await checkedPath(root,e.path);await mkdir(dirname(to),{recursive:true});await copyFile(await checkedPath(payload,e.path),to);}
      for(const e of old.files.filter(e=>!environmentFile(e.path)&&!application.some(next=>next.path===e.path)))await unlink(await checkedPath(root,e.path));
      await save(join(root,'manifest.json'),next);await verifyFiles(root,application);
      starting=true;
      await startForUpdate(control,pending,journal,next);
    }catch(error){
      try{
        if(starting)await control.stop();
        await control.assertStopped?.();
        if(journal.phase==='applying')await restore(root,directory,journal);
        if(journal.wasRunning)await startForUpdate(control,pending,journal,old);
        await unlink(pending);
      }catch(rollbackError){throw Error(`${error instanceof Error?error.message:error}. Rollback incomplete: ${rollbackError instanceof Error?rollbackError.message:rollbackError}. Run Update --recover after verifying the installation is idle.`);}
      throw error;
    }
    if(!journal.wasRunning)await control.stop();
    // Keep the journal if final bookkeeping fails; recovery decides from its durable phase.
    journal.phase='complete';await save(pending,journal);await rename(pending,join(directory,'last-update.json'));
    process.stdout.write('Application update verified. Previous application files retained in '+backup+'\n');
  });
}
export async function recoverUpdate(root:string,lifecycle?:Lifecycle){
  root=resolve(root);return locked(root,true,async(directory,token)=>{
    const pending=join(directory,'pending.json');if(!await exists(pending))return;
    const journal:Journal=await json(pending),control=lifecycle??nativeLifecycle(root,token);
    if(!['backup','applying','complete'].includes(journal.phase))throw Error('Unknown recovery phase');
    await control.prepare(journal);await control.stop();
    if(journal.phase==='applying'){await control.assertStopped?.();await restore(root,directory,journal);}
    if(journal.wasRunning)await startForUpdate(control,pending,journal,validateManifest(journal.phase==='complete'?journal.next:journal.old));
    await unlink(pending);
  });
}

function nativeLifecycle(root:string,token:string):Lifecycle{
  let target:ManagedInstance|null=null;
  let unconfirmedLaunch=false;
  const recoveryPids=new Set<number>();
  const rememberRecoveryPid=(pid:unknown)=>{
    if(pid===undefined)return;
    if(typeof pid!=='number'||!Number.isInteger(pid)||pid<1||pid>0x7fffffff)throw Error('Invalid Web process PID in update recovery.');
    recoveryPids.add(pid);
  };
  const assertRecoveryProcessesExited=(except?:number)=>{
    for(const pid of recoveryPids){
      if(pid!==except&&!managedProcessExited(pid))throw Error(`A previously recorded Web process (PID ${pid}) is still running; recovery halted.`);
    }
  };
  const identityChanged=()=>Error('Managed server identity changed; update halted.');
  const call=async(path:string,state:ManagedInstance)=>{
    if(!sameManagedInstance(state,await readManagedInstance(root)))throw identityChanged();
    const response=await new Promise<unknown>((done,reject)=>{
      const preparation=path==='/prepare-update'||path==='/cancel-update';
      const req=request({hostname:'127.0.0.1',port:state.port,path,method:path==='/status'?'GET':'POST',headers:{Authorization:'Bearer '+state.token,Connection:'close',...(preparation&&{'X-Codex-Web-Update':token})},timeout:path==='/status'?3000:45_000},res=>{
        if(res.statusCode!==200){res.resume();reject(Error(`Service rejected ${path} (HTTP ${res.statusCode}); finish active work before updating.`));return;}
        let body='';
        res.on('data',chunk=>{body+=chunk;if(body.length>4096)res.destroy(Error('Invalid service response size'));});
        res.on('error',reject);
        res.on('end',()=>{try{done(JSON.parse(body));}catch{reject(Error('Invalid service response'));}});
      });
      req.on('error',reject);req.on('timeout',()=>req.destroy(Error(`Control request timed out: ${path}`)));req.end();
    });
    if(!sameManagedInstance(state,response))throw Error(`Managed server response identity did not match ${path}.`);
    if(path!=='/stop'&&!sameManagedInstance(state,await readManagedInstance(root)))throw identityChanged();
  };
  const assertStopped=async()=>{
    if(unconfirmedLaunch)throw Error('Could not verify ownership or exit of the startup attempt.');
    const current=await readManagedInstance(root);
    if(current&&(!target||!sameManagedInstance(target,current)))throw identityChanged();
    if(target&&!managedProcessExited(target.pid))throw Error('The original Web process is still running; update halted.');
    assertRecoveryProcessesExited();
    const config=await json(join(root,'.local/web/config.json')).catch((error:any)=>{if(error.code==='ENOENT')return undefined;throw error;});
    if(config===undefined&&!await exists(join(root,'.local/web/auth.json')))return;
    if(config!==undefined&&(!config||typeof config!=='object'||Array.isArray(config)))throw Error('Invalid Web configuration.');
    const portText=String(config?.port??3000),port=Number(portText);
    if(!/^\d{1,5}$/.test(portText)||port<1||port>65535)throw Error('Invalid configured Web port.');
    await new Promise<void>((done,reject)=>{
      const socket=createServer();
      socket.once('error',(error:NodeJS.ErrnoException)=>reject(error.code==='EADDRINUSE'?Error('Web port is occupied by an unmanaged instance.'):error));
      socket.listen(port,'127.0.0.1',()=>socket.close(error=>error?reject(error):done()));
    });
    const after=await readManagedInstance(root);
    if(after&&(!target||!sameManagedInstance(target,after)))throw identityChanged();
  };
  return {
    async prepare(ownership){
      let launchPid=ownership?.launchPid;
      if(ownership){
        rememberRecoveryPid(ownership.originalPid);
        rememberRecoveryPid(launchPid);
        if(ownership.launchId!==undefined){
          if(typeof ownership.launchId!=='string')throw Error('Invalid update launch ID in recovery.');
          const pid=await claimUpdateLaunch(root,ownership.launchId,0);
          if(pid!==0){
            if(launchPid!==undefined&&launchPid!==pid)throw Error('Update launch receipts disagree on the Web process PID.');
            launchPid=pid;
            rememberRecoveryPid(pid);
          }
        }
      }
      target=await readManagedInstance(root);
      if(!target){await assertStopped();return false;}
      try{await call('/status',target);}
      catch(error){
        if(!(error instanceof Error&&'code' in error&&error.code==='ECONNREFUSED')||!managedProcessExited(target.pid))throw error;
        await assertStopped();
        return false;
      }
      if(managedProcessExited(target.pid))throw Error('Managed control endpoint reported a Web process that already exited.');
      const ownsLaunch=ownership?.launchId!==undefined&&ownership.launchId===target.updateLaunchId&&launchPid===target.pid;
      if(ownership&&ownership.originalFingerprint!==instanceFingerprint(target)&&!ownsLaunch)throw Error('Managed server identity is not owned by this interrupted update; stop it separately before recovery.');
      if(!supportsMaintenance(target))throw Error('Managed server does not support the current maintenance guard. Stop it through its original installation before updating.');
      assertRecoveryProcessesExited(target.pid);
      await call('/prepare-update',target);
      return target;
    },
    async cancelPreparation(){if(target&&!managedProcessExited(target.pid))await call('/cancel-update',target);},
    async stop(){
      if(unconfirmedLaunch)throw Error('Could not verify ownership or exit of the startup attempt.');
      if(target){
        if(!managedProcessExited(target.pid))await call('/stop',target);
        await waitForManagedExit(root,target);
      }
      await assertStopped();
    },
    assertStopped,
    async start(launch){
      await assertStopped();
      const node=join(root,'runtime',process.platform==='win32'?'node.exe':'node'),configured=await exists(join(root,'.local/web/auth.json'));
      // Old builds cannot attest to a disposable launch, so check imports without starting a persistent worker.
      const launchServer=configured&&(!launch.legacy||launch.leaveRunning);
      const args=launchServer?['scripts/server-control.ts','--portable','--background']:['--input-type=module','-e',"await import('./src/server/app.ts'); const {default:sharp}=await import('sharp'); await sharp({create:{width:1,height:1,channels:3,background:'white'}}).png().toBuffer()"];
      const result=spawnSync(node,args,{cwd:root,env:{...process.env,CODEX_WEB_UPDATE_TOKEN:token,CODEX_WEB_UPDATE_LAUNCH_ID:launch.id},windowsHide:true,encoding:'utf8',timeout:30000});
      if(launchServer&&result.pid>0){
        unconfirmedLaunch=true;
        const claimedPid=launch.legacy?undefined:await claimUpdateLaunch(root,launch.id,0);
        if(claimedPid){
          rememberRecoveryPid(claimedPid);
          unconfirmedLaunch=!managedProcessExited(claimedPid);
        }else if(claimedPid===0)unconfirmedLaunch=false;
        const started=await readManagedInstance(root);
        const owned=started?.updateLaunchId===launch.id&&started.pid===claimedPid;
        const legacyReady=result.status===0&&launch.legacy&&started?.updateLaunchId===undefined&&/^Running in background:/m.test(result.stdout);
        if(started&&!owned&&!legacyReady&&(!target||!sameManagedInstance(target,started)))throw identityChanged();
        if(started&&(owned||legacyReady)){
          const exited=managedProcessExited(started.pid);
          if(!exited){await call('/status',started);await launch.recordPid(started.pid);}
          if(owned){target=started;unconfirmedLaunch=false;}
          if(exited&&result.status===0)throw Error('Updated service exited during startup.');
        }else if(result.status===0)throw Error('Updated service did not report a verified startup identity.');
      }
      if(result.status!==0)throw Error('Updated application failed startup: '+(result.stderr||result.error||result.status));
    },
  };
}
async function main(){
  const args=process.argv.slice(2),rootIndex=args.indexOf('--root'),rootOption=args[rootIndex+1];
  if(rootIndex>=0&&(!rootOption||rootOption.startsWith('--')||rootIndex!==args.lastIndexOf('--root')))throw Error('--root requires one explicit installation path');
  const root=rootIndex>=0?resolve(rootOption):fileURLToPath(new URL('..',import.meta.url));
  if(rootIndex>=0)args.splice(rootIndex,2);
  const worker=args.indexOf('--worker');if(worker>=0)args.splice(worker,1);
  const recover=args.length===1&&args[0]==='--recover';
  if(!recover&&(args.length!==2||!/^[a-f0-9]{64}$/i.test(args[1])))throw Error('Usage: Update <application-update.zip> <SHA256 from release> [--root installation] | Update --recover [--root installation]');
  if(worker<0){
    const directory=await localDirectory(root,'.local/updates'),runner=await mkdtemp(join(directory,'runner-'));
    for(const file of runnerFiles)await copyFile(new URL(file,import.meta.url),join(runner,file));
    const result=spawnSync(process.execPath,[join(runner,'update-portable.ts'),'--worker','--root',root,...args],{stdio:'inherit',windowsHide:true});
    if(result.status!==0)throw Error('Update did not complete; inspect the message above.');return;
  }
  if(recover)return recoverUpdate(root);
  const archive=await readFile(resolve(args[0]));if(digest(archive)!==args[1].toLowerCase())throw Error('Archive SHA256 mismatch');
  const directory=await localDirectory(root,'.local/updates'),stage=await mkdtemp(join(directory,'payload-'));await extractUpdate(archive,stage);await applyUpdate(root,stage);
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(error=>{console.error(error.message);process.exitCode=1;});
