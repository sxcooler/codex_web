import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,link,copyFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {applyUpdate,recoverUpdate,extractUpdate} from '../scripts/update-portable.ts';
import {runtimeFingerprint,safePath} from '../scripts/portable-manifest.ts';
const hash=(text:string)=>createHash('sha256').update(text).digest('hex');

async function installedFixture(t:import('node:test').TestContext){
  const base=await mkdtemp(join(tmpdir(),'portable control '));
  t.after(()=>rm(base,{recursive:true,force:true}));
  const root=join(base,'installed'),payload=join(base,'payload'),controlFile=join(root,'.local/web/server-control.json');
  const manifest=(version:number)=>({platform:`${process.platform}-${process.arch}`,nodeVersion:'24.20.0',sourceCommit:String(version).repeat(40),files:[
    ['runtime/node','node'],['node_modules/example/index.js','dependency'],['package.json',`{"version":"${version}.0.0"}`],
  ].map(([path,content])=>({path,size:Buffer.byteLength(content),sha256:hash(content)}))});
  await mkdir(join(root,'.local/web'),{recursive:true});
  await mkdir(join(root,'runtime'));
  await mkdir(join(root,'node_modules/example'),{recursive:true});
  await mkdir(payload);
  await writeFile(join(root,'runtime/node'),'node');
  await writeFile(join(root,'node_modules/example/index.js'),'dependency');
  await writeFile(join(root,'package.json'),'{"version":"1.0.0"}');
  await writeFile(join(payload,'package.json'),'{"version":"2.0.0"}');
  await writeFile(join(root,'manifest.json'),JSON.stringify(manifest(1)));
  await writeFile(join(payload,'manifest.json'),JSON.stringify(manifest(2)));
  return {root,payload,controlFile,manifest};
}

async function controlFixture(root:string,token:string,pid=process.pid,updateLaunchId?:string,legacy=false){
  const requests:string[]=[];
  let reply=async (_path:string):Promise<{status?:number;body?:unknown}>=>({});
  const server=createServer(async(req,res)=>{
    if(req.headers.authorization!==`Bearer ${token}`){res.writeHead(403).end();return;}
    const path=req.url!;
    requests.push(path);
    try{const response=await reply(path);res.writeHead(response.status??200).end(JSON.stringify(response.body??state));}
    catch{res.writeHead(500).end();}
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const address=server.address();
  assert.ok(address&&typeof address!=='string');
  const state={root,port:address.port,token,pid,origin:'http://localhost:3000',diagnosticsEnabled:false,updateLaunchId,
    maintenanceProtocol:legacy?undefined:1 as const};
  return {state,requests,respond(handler:typeof reply){reply=handler;},close:()=>new Promise<void>(resolve=>server.close(()=>resolve()))};
}

async function configFor(root:string){
  const listener=await controlFixture(root,'unused');
  await listener.close();
  return JSON.stringify({port:listener.state.port,workRoot:root});
}

async function fixtureNode(root:string){
  const path=process.platform==='win32'?'runtime/node.exe':'runtime/node';
  const executable=join(root,path);
  if(process.platform!=='win32')await rm(executable);
  await link(process.execPath,executable).catch(()=>copyFile(process.execPath,executable));
  return {path,executable};
}

async function configuredPackage(root:string,payload:string,manifest:(version:number)=>{files:{path:string;size:number;sha256:string}[]},serverControl:string){
  const {path,executable}=await fixtureNode(root);
  const bytes=await readFile(executable),runtime={path,size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
  const scripts={'scripts/server-control.ts':serverControl,'scripts/managed-instance.ts':'export {};'};
  for(const [directory,version] of [[root,1],[payload,2]] as const){
    const data=manifest(version);
    data.files[0]=runtime;
    await mkdir(join(directory,'scripts'));
    for(const [path,source] of Object.entries(scripts)){
      await writeFile(join(directory,path),source);
      data.files.push({path,size:Buffer.byteLength(source),sha256:hash(source)});
    }
    await writeFile(join(directory,'manifest.json'),JSON.stringify(data));
  }
  await writeFile(join(root,'.local/web/auth.json'),'{}');
  await writeFile(join(root,'.local/web/config.json'),await configFor(root));
}

test('current update requires a supported Web-wide maintenance guard before preparation',async t=>{
  const {root,payload,controlFile}=await installedFixture(t);
  const legacy=await controlFixture(root,'a'.repeat(64),process.pid,undefined,true);
  try{
    legacy.respond(async path=>path==='/prepare-update'?{status:409}:{});
    for(const version of [undefined,0,1,10,'10',1.5,null]){
      Object.assign(legacy.state,{maintenanceProtocol:version});
      await writeFile(controlFile,JSON.stringify(legacy.state));
      const supported=version===1||version===10;
      await assert.rejects(applyUpdate(root,payload),supported?/Service rejected \/prepare-update/:/does not support the current maintenance guard/);
      assert.deepEqual(legacy.requests.splice(0),supported?['/status','/prepare-update']:['/status']);
    }
    assert.equal(await readFile(join(root,'package.json'),'utf8'),'{"version":"1.0.0"}');
  }finally{await legacy.close();}
});

test('update refuses a replacement published by prepare and leaves both services alone',async t=>{
  const {root,payload,controlFile}=await installedFixture(t);
  const original=await controlFixture(root,'a'.repeat(64)),replacement=await controlFixture(root,'b'.repeat(64));
  try{
    original.respond(async path=>{
      if(path==='/prepare-update')await writeFile(controlFile,JSON.stringify(replacement.state));
      return {};
    });
    replacement.respond(async path=>{
      if(path==='/stop')await rm(controlFile);
      return {};
    });
    await writeFile(controlFile,JSON.stringify(original.state));
    const result=await applyUpdate(root,payload).then(()=>null,error=>error);
    assert.deepEqual(original.requests,['/status','/prepare-update']);
    assert.equal(replacement.requests.includes('/stop'),false);
    assert.match(result?.message??'',/identity changed/i);
    assert.equal(await readFile(join(root,'package.json'),'utf8'),'{"version":"1.0.0"}');
    assert.equal(JSON.parse(await readFile(controlFile,'utf8')).token,replacement.state.token);
  }finally{await Promise.all([original.close(),replacement.close()]);}
});

for(const path of ['/status','/prepare-update'])test(`update refuses ${path} with a mismatched process identity`,async t=>{
  const {root,payload,controlFile}=await installedFixture(t);
  const original=await controlFixture(root,'a'.repeat(64));
  try{
    original.respond(async request=>{
      if(request==='/stop')await rm(controlFile);
      return {body:request===path?{...original.state,pid:original.state.pid+1}:undefined};
    });
    await writeFile(controlFile,JSON.stringify(original.state));
    const result=await applyUpdate(root,payload).then(()=>null,error=>error);
    assert.deepEqual(original.requests,path==='/status'?['/status']:['/status','/prepare-update']);
    assert.match(result?.message??'',/identity/i);
    assert.equal(await readFile(join(root,'package.json'),'utf8'),'{"version":"1.0.0"}');
  }finally{await original.close();}
});

test('update distinguishes a stale endpoint from a live responder claiming an exited process',async t=>{
  const {root,payload,controlFile}=await installedFixture(t);
  const exited=spawnSync(process.execPath,['-e',''],{windowsHide:true});
  assert.equal(exited.status,0);
  const responder=await controlFixture(root,'a'.repeat(64),exited.pid);
  try{
    await writeFile(controlFile,JSON.stringify(responder.state));
    await assert.rejects(applyUpdate(root,payload),/already exited/i);
    assert.deepEqual(responder.requests,['/status']);
    assert.equal(await readFile(join(root,'package.json'),'utf8'),'{"version":"1.0.0"}');
  }finally{await responder.close();}
  await assert.rejects(applyUpdate(root,payload),/failed startup/i,'a refused connection to a proven exited PID can proceed to the startup check');
});

test('update preserves application files and does not retry a rejected initial stop',async t=>{
  const {root,payload,controlFile}=await installedFixture(t);
  const original=await controlFixture(root,'a'.repeat(64));
  try{
    original.respond(async path=>path==='/stop'?{status:503}:{});
    await writeFile(controlFile,JSON.stringify(original.state));
    await assert.rejects(applyUpdate(root,payload),/rejected|refused/i);
    assert.equal(original.requests.filter(path=>path==='/stop').length,1);
    assert.equal(await readFile(join(root,'package.json'),'utf8'),'{"version":"1.0.0"}');
    assert.equal(JSON.parse(await readFile(join(root,'.local/updates/pending.json'),'utf8')).phase,'backup');
  }finally{await original.close();}
});

test('update does not proceed while the accepted stop target remains alive without a record',async t=>{
  const {root,payload,controlFile}=await installedFixture(t);
  const worker=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{windowsHide:true});
  const exited=once(worker,'exit');
  try{
    await once(worker,'spawn');
    const original=await controlFixture(root,'a'.repeat(64),worker.pid);
    try{
      let accepted!:()=>void;
      const stopped=new Promise<void>(resolve=>{accepted=resolve;});
      original.respond(async path=>{
        if(path==='/stop'){await rm(controlFile);accepted();}
        return {};
      });
      await writeFile(controlFile,JSON.stringify(original.state));
      let settled=false;
      const result=applyUpdate(root,payload).then(()=>null,error=>error).finally(()=>{settled=true;});
      try{
        await Promise.race([stopped,result.then(error=>{throw error??Error('No stop was requested');})]);
        await delay(350);
        assert.equal(settled,false);
        assert.equal(await readFile(join(root,'package.json'),'utf8'),'{"version":"1.0.0"}');
      }finally{worker.kill();await exited;await result;}
    }finally{await original.close();}
  }finally{if(worker.exitCode===null&&worker.signalCode===null){worker.kill();await exited;}}
});

test('an interrupted update without recorded ownership cannot stop a live recovery replacement',async t=>{
  const {root,controlFile,manifest}=await installedFixture(t);
  const replacement=await controlFixture(root,'b'.repeat(64));
  try{
    replacement.respond(async path=>{
      if(path==='/stop')await rm(controlFile);
      return {};
    });
    await writeFile(controlFile,JSON.stringify(replacement.state));
    await mkdir(join(root,'.local/updates'));
    const pending=join(root,'.local/updates/pending.json');
    await writeFile(pending,JSON.stringify({phase:'backup',old:manifest(1),next:manifest(2),wasRunning:false}));
    const result=await recoverUpdate(root).then(()=>null,error=>error);
    assert.equal(replacement.requests.some(path=>['/prepare-update','/stop'].includes(path)),false);
    assert.match(result?.message??'',/identity|ownership/i);
    assert.ok(await readFile(pending,'utf8'));
    assert.equal(await readFile(join(root,'package.json'),'utf8'),'{"version":"1.0.0"}');
  }finally{await replacement.close();}
});

test('recovery rejects a launch marker when its Web process was never recorded',async t=>{
  const {root,controlFile,manifest}=await installedFixture(t);
  const launchId='65d8f058-acba-5403-8516-a655177b995b';
  const replacement=await controlFixture(root,'b'.repeat(64),process.pid,launchId);
  try{
    replacement.respond(async path=>path==='/stop'?{status:503}:{});
    await writeFile(controlFile,JSON.stringify(replacement.state));
    await mkdir(join(root,'.local/updates'));
    const pending=join(root,'.local/updates/pending.json');
    await writeFile(pending,JSON.stringify({phase:'backup',old:manifest(1),next:manifest(2),wasRunning:false,launchId}));
    const result=await recoverUpdate(root).then(()=>null,error=>error);
    assert.equal(replacement.requests.some(path=>['/prepare-update','/stop'].includes(path)),false);
    assert.match(result?.message??'',/identity|ownership/i);
    assert.ok(await readFile(pending,'utf8'));
  }finally{await replacement.close();}
});

for(const source of ['originalPid','launchPid','launch receipt'] as const)test(`recovery waits for ${source} after the control record and port are gone`,async t=>{
  const {root,manifest}=await installedFixture(t);
  const backup='backup-acde',updates=join(root,'.local/updates'),pending=join(updates,'pending.json');
  const launchId='65d8f058-acba-5403-8516-a655177b995b',startup=join(root,'startup-checked');
  await mkdir(join(updates,backup),{recursive:true});
  await writeFile(join(updates,backup,'package.json'),'{"version":"1.0.0"}');
  await writeFile(join(root,'package.json'),'{"version":"2.0.0"}');
  await writeFile(join(root,'.local/web/config.json'),await configFor(root));
  await fixtureNode(root);
  await mkdir(join(root,'src/server'),{recursive:true});
  await mkdir(join(root,'node_modules/sharp'));
  await writeFile(join(root,'src/server/app.ts'),`import {writeFileSync} from 'node:fs';writeFileSync(${JSON.stringify(startup)},'started');`);
  await writeFile(join(root,'node_modules/sharp/index.js'),'module.exports=()=>({png:()=>({toBuffer:async()=>Buffer.alloc(0)})});');
  const worker=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{windowsHide:true});
  const exited=once(worker,'exit');
  try{
    await once(worker,'spawn');
    const journal={phase:'applying',backup,old:manifest(1),next:manifest(2),wasRunning:true,launchId,
      ...(source==='launch receipt'?{}:{[source]:worker.pid})};
    if(source==='launch receipt')await writeFile(join(updates,`launch-${launchId}.pid`),String(worker.pid));
    const recorded=JSON.stringify(journal);
    await writeFile(pending,recorded);
    await assert.rejects(recoverUpdate(root),/previously recorded Web process/i);
    await assert.rejects(readFile(startup),{code:'ENOENT'});
    assert.equal(await readFile(join(root,'package.json'),'utf8'),'{"version":"2.0.0"}');
    assert.equal(await readFile(pending,'utf8'),recorded);
    worker.kill();await exited;
    await recoverUpdate(root);
    assert.equal(await readFile(startup,'utf8'),'started');
    assert.equal(await readFile(join(root,'package.json'),'utf8'),'{"version":"1.0.0"}');
    await assert.rejects(readFile(pending),{code:'ENOENT'});
  }finally{if(worker.exitCode===null&&worker.signalCode===null){worker.kill();await exited;}}
});

test('the startup check never adopts or stops an unrelated instance published during launch',async t=>{
  const {root,payload,controlFile,manifest}=await installedFixture(t);
  const unrelated=await controlFixture(root,'b'.repeat(64));
  try{
    unrelated.respond(async path=>{
      if(path==='/stop')await rm(controlFile);
      return {};
    });
    await configuredPackage(root,payload,manifest,`import {writeFileSync} from 'node:fs';writeFileSync(${JSON.stringify(controlFile)},${JSON.stringify(JSON.stringify(unrelated.state))});`);
    const result=await applyUpdate(root,payload).then(()=>null,error=>error);
    assert.equal(unrelated.requests.includes('/stop'),false);
    assert.match(result?.message??'',/identity|ownership/i);
    assert.equal(JSON.parse(await readFile(join(root,'.local/updates/pending.json'),'utf8')).phase,'applying');
    assert.equal(JSON.parse(await readFile(controlFile,'utf8')).token,unrelated.state.token);
  }finally{await unrelated.close();}
});

test('a configured cold update rolls back if the launcher exits without starting a Web worker',async t=>{
  const {root,payload,manifest}=await installedFixture(t);
  await configuredPackage(root,payload,manifest,"console.error('fixture launcher startup failure');process.exitCode=2;");
  const installed=await readFile(join(root,'manifest.json'),'utf8');
  await assert.rejects(applyUpdate(root,payload),/fixture launcher startup failure/);
  assert.equal(await readFile(join(root,'package.json'),'utf8'),'{"version":"1.0.0"}');
  assert.equal(await readFile(join(root,'manifest.json'),'utf8'),installed);
  await assert.rejects(readFile(join(root,'.local/updates/pending.json')),{code:'ENOENT'});
});
test('update replaces only managed files, removes obsolete files, preserves data and rolls back on startup failure',async()=>{
  const base=await mkdtemp(join(tmpdir(),'portable update ')),root=join(base,'installed'),payload=join(base,'payload');
  const config=await configFor(root);
  const entry=(path:string,text:string)=>({path,size:Buffer.byteLength(text),sha256:hash(text)});
  const environment=[entry('runtime/node','runtime'),entry('node_modules/example/index.js','dependency')];
  const old={platform:process.platform+'-x64',sourceCommit:'a'.repeat(40),nodeVersion:'24.20.0',files:[...environment,entry('src/server/old.ts','old'),entry('package.json','{"version":"1.0.0"}')]};
  const next={...old,sourceCommit:'b'.repeat(40),files:[...environment,entry('src/server/new.ts','new'),entry('src/codex/itemTimes.ts','export const time=1;'),entry('package.json','{"version":"1.0.1"}')]};
  try{
    for(const [path,text] of [['runtime/node','runtime'],['node_modules/example/index.js','dependency'],['src/server/old.ts','old'],['package.json','{"version":"1.0.0"}'],['.local/web/config.json',config]] as const){await mkdir(join(root,path,'..'),{recursive:true});await writeFile(join(root,path),text);}
    await mkdir(join(payload,'src/server'),{recursive:true});await mkdir(join(payload,'src/codex'),{recursive:true});await writeFile(join(payload,'src/server/new.ts'),'new');await writeFile(join(payload,'src/codex/itemTimes.ts'),'export const time=1;');await writeFile(join(payload,'package.json'),'{"version":"1.0.1"}');
    await writeFile(join(root,'manifest.json'),JSON.stringify(old));await writeFile(join(payload,'manifest.json'),JSON.stringify(next));
    assert.equal(runtimeFingerprint(old),runtimeFingerprint(next));
    let stops=0,starts=0;
    const lifecycle={prepare:async()=>{const lock=JSON.parse(await readFile(join(root,'.local/update-lock.json'),'utf8'));assert.equal(lock.pid,process.pid);assert.match(lock.token,/^[a-f0-9-]{36}$/);await assert.rejects(applyUpdate(root,payload),/already in progress/);return true;},stop:async()=>{stops++;},start:async()=>{starts++;if(starts===1)throw Error('startup failed');}};
    await assert.rejects(applyUpdate(root,payload,lifecycle),/startup failed/);
    assert.equal(await readFile(join(root,'src/server/old.ts'),'utf8'),'old');await assert.rejects(readFile(join(root,'src/server/new.ts')));
    assert.equal(await readFile(join(root,'.local/web/config.json'),'utf8'),config);assert.equal(stops,2);
    await applyUpdate(root,payload,{prepare:async()=>false,stop:async()=>{},start:async()=>{}});
    assert.equal(await readFile(join(root,'src/server/new.ts'),'utf8'),'new');await assert.rejects(readFile(join(root,'src/server/old.ts')));
    assert.equal(await readFile(join(root,'src/codex/itemTimes.ts'),'utf8'),'export const time=1;');
    assert.equal(await readFile(join(root,'node_modules/example/index.js'),'utf8'),'dependency');
    await recoverUpdate(root,{prepare:async()=>false,stop:async()=>{},start:async()=>{}});
    const backup='backup-'+crypto.randomUUID();await mkdir(join(root,'.local/updates',backup,'src/server'),{recursive:true});await mkdir(join(root,'.local/updates',backup,'src/codex'),{recursive:true});
    await writeFile(join(root,'.local/updates',backup,'src/server/new.ts'),'new');await writeFile(join(root,'.local/updates',backup,'src/codex/itemTimes.ts'),'export const time=1;');await writeFile(join(root,'.local/updates',backup,'package.json'),'{"version":"1.0.1"}');
    await writeFile(join(root,'.local/updates/pending.json'),JSON.stringify({phase:'applying',backup,old:next,next,wasRunning:false}));
    await writeFile(join(root,'src/server/new.ts'),'interrupted replacement');
    await writeFile(join(root,'.local/update-lock.json'),JSON.stringify({pid:2147483647,token:'dead-owner'}));
    await mkdir(join(root,'scripts'),{recursive:true});await writeFile(join(root,'scripts/update-portable.ts'),'truncated updater !');
    await writeFile(join(root,'scripts/managed-instance.ts'),'truncated instance helper !');
    const recovered=spawnSync(process.execPath,[join(root,'.local/updates/recover.mjs')],{encoding:'utf8',windowsHide:true});
    assert.equal(recovered.status,0,recovered.stdout+recovered.stderr);
    assert.equal(await readFile(join(root,'src/server/new.ts'),'utf8'),'new');
    await assert.rejects(readFile(join(root,'.local/update-lock.json')),{code:'ENOENT'});
    await rm(join(root,'.local/updates/last-update.json'));await mkdir(join(root,'.local/updates/last-update.json'));
    await assert.rejects(applyUpdate(root,payload,{prepare:async()=>false,stop:async()=>{},start:async()=>{}}));
    assert.equal(JSON.parse(await readFile(join(root,'.local/updates/pending.json'),'utf8')).phase,'complete');
    await recoverUpdate(root,{prepare:async()=>false,stop:async()=>{},start:async()=>{}});
    next.files[0].sha256='c'.repeat(64);await writeFile(join(payload,'manifest.json'),JSON.stringify(next));
    await assert.rejects(applyUpdate(root,payload,{prepare:async()=>{throw Error('must not stop');},stop:async()=>{},start:async()=>{}}),/runtime|运行环境/);
  }finally{await rm(base,{recursive:true,force:true});}
});
function zip(entries:Array<[string,string,number?]>){
  const local:Buffer[]=[],central:Buffer[]=[];let offset=0;
  for(const [path,value,mode=0] of entries){const name=Buffer.from(path),bytes=Buffer.from(value),header=Buffer.alloc(30),index=Buffer.alloc(46);header.writeUInt32LE(0x04034b50);header.writeUInt32LE(bytes.length,18);header.writeUInt32LE(bytes.length,22);header.writeUInt16LE(name.length,26);index.writeUInt32LE(0x02014b50);index.writeUInt32LE(bytes.length,20);index.writeUInt32LE(bytes.length,24);index.writeUInt16LE(name.length,28);index.writeUInt32LE(mode,38);index.writeUInt32LE(offset,42);local.push(header,name,bytes);central.push(index,name);offset+=header.length+name.length+bytes.length;}
  const directory=Buffer.concat(central),end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50);end.writeUInt16LE(entries.length,8);end.writeUInt16LE(entries.length,10);end.writeUInt32LE(directory.length,12);end.writeUInt32LE(offset,16);return Buffer.concat([...local,directory,end]);
}

test('new portable updater bootstraps a stopped old-layout installation from an external verified archive',async t=>{
  const {root,payload,manifest}=await installedFixture(t);
  const entry=(path:string,content:string|Buffer)=>({path,size:Buffer.byteLength(content),sha256:createHash('sha256').update(content).digest('hex')});
  const {path:runtimePath,executable}=await fixtureNode(root);
  const runtime=entry(runtimePath,await readFile(executable));
  const sharpSource='module.exports=()=>({png:()=>({toBuffer:async()=>Buffer.alloc(0)})});';
  const oldApp='export const oldRuntime = true;';
  const oldPackage='{"type":"module","version":"1.0.0"}';
  const oldFiles={
    'src/codex/runtime.ts':oldApp,
    'src/server/app.ts':'export {};',
    'package.json':oldPackage,
    'node_modules/sharp/index.js':sharpSource,
  };
  for(const [path,content] of Object.entries(oldFiles)){
    await mkdir(dirname(join(root,path)),{recursive:true});await writeFile(join(root,path),content);
  }
  const installed={...manifest(1),files:[runtime,entry('node_modules/example/index.js','dependency'),...Object.entries(oldFiles).map(([path,text])=>entry(path,text))]};
  await writeFile(join(root,'manifest.json'),JSON.stringify(installed));
  const data='synthetic user database';
  const userData=join(root,'.local/web/data.sqlite');
  await writeFile(userData,data);

  const app:Record<string,string>={
    'package.json':'{"type":"module","version":"2.0.0"}',
    'src/server/app.ts':`import {runtime} from '../codex/runtime.ts';import {version} from '../harness.ts';import {store} from '../orchestration/store.ts';import {brief} from '../shared/knowledge.ts';if(runtime+version+store+brief!==10)throw Error('layered imports incomplete');`,
    'src/harness.ts':'export const version=1;',
    'src/codex/runtime.ts':`export * from '../adapters/codex/runtime.ts';`,
    'src/adapters/codex/runtime.ts':'export const runtime=2;',
    'src/orchestration/store.ts':'export const store=3;',
    'src/shared/knowledge.ts':'export const brief=4;',
    'scripts/harness.ts':'export {};',
  };
  for(const name of ['update-portable.ts','portable-manifest.ts','managed-instance.ts'])app['scripts/'+name]=await readFile(new URL('../scripts/'+name,import.meta.url),'utf8');
  const next={...manifest(2),files:[...installed.files.filter(file=>file.path.startsWith('runtime/')||file.path.startsWith('node_modules/')),...Object.entries(app).map(([path,text])=>entry(path,text))]};
  assert.equal(runtimeFingerprint(next),runtimeFingerprint(installed));
  const archive=zip([['release/manifest.json',JSON.stringify(next)],...Object.entries(app).map(([path,text]):[string,string]=>['release/'+path,text])]);
  const archivePath=join(dirname(root),'verified update.zip');
  await writeFile(archivePath,archive);
  const external=join(payload,'external updater');await mkdir(external);
  await extractUpdate(archive,external);
  const updater=join(external,'scripts/update-portable.ts');

  const invalidRoot=spawnSync(executable,[updater,archivePath,hash('bad'),'--root'],{cwd:payload,encoding:'utf8',windowsHide:true,timeout:10000});
  assert.equal(invalidRoot.status,1,invalidRoot.stdout+invalidRoot.stderr);
  assert.match(invalidRoot.stderr,/--root.*path/i);
  await assert.rejects(readFile(join(payload,'.local')),{code:'ENOENT'});

  const incompatible=spawnSync(executable,[updater,archivePath,hash('bad'),'--root',root],{cwd:payload,encoding:'utf8',windowsHide:true,timeout:10000});
  assert.equal(incompatible.status,1,incompatible.stdout+incompatible.stderr);
  assert.match(incompatible.stderr,/Archive SHA256 mismatch/);
  assert.equal(await readFile(join(root,'src/codex/runtime.ts'),'utf8'),oldApp);
  const result=spawnSync(executable,[updater,archivePath,entry('archive',archive).sha256,'--root',root],{cwd:payload,encoding:'utf8',windowsHide:true,timeout:15000});
  assert.equal(result.status,0,result.stdout+result.stderr);
  assert.match(result.stdout,/Application update verified/);
  assert.equal(await readFile(userData,'utf8'),data);
  assert.equal(await readFile(join(root,'src/adapters/codex/runtime.ts'),'utf8'),app['src/adapters/codex/runtime.ts']);
  assert.equal(await readFile(join(root,'src/codex/runtime.ts'),'utf8'),app['src/codex/runtime.ts']);
  assert.deepEqual(JSON.parse(await readFile(join(root,'manifest.json'),'utf8')),next);
  const journal=JSON.parse(await readFile(join(root,'.local/updates/last-update.json'),'utf8'));
  assert.equal(journal.phase,'complete');assert.equal(journal.wasRunning,false);
  assert.equal(await readFile(join(root,'.local/updates',journal.backup,'src/codex/runtime.ts'),'utf8'),oldApp);
});

test('ZIP preflight rejects traversal, symlinks, duplicate names and private files before extraction',async()=>{
  const root=await mkdtemp(join(tmpdir(),'update zip '));
  try{
    for(const bad of ['payload/../escape','payload/.local/web/auth.json','payload/src/shared/.local/auth.json','payload/src/server/CON','payload/src/server/a:stream','payload/src/adapterz/index.ts','payload/runtime/node.exe','payload/node_modules/sharp/a.js'])await assert.rejects(extractUpdate(zip([['payload/manifest.json','{}'],[bad,'bad']]),root));
    await assert.rejects(extractUpdate(zip([['payload/manifest.json','{}'],['payload/src/a','target',0xa0000000]]),root));
    await assert.rejects(extractUpdate(zip([['payload/manifest.json','{}'],['payload/manifest.json','{}']]),root));
    await extractUpdate(zip([['payload/manifest.json','{}'],['payload/src/server/a.ts','valid']]),root);
    assert.equal(await readFile(join(root,'src/server/a.ts'),'utf8'),'valid');
  }finally{await rm(root,{recursive:true,force:true});}
});
test('update paths exclude traversal, Windows devices, user data and aliases',()=>{
  for(const path of ['../escape','/absolute','C:/escape','src/../.local/web/auth.json','.local/web/auth.json','src/server/file:stream','src/server/CON','src/server/a.','src\\server\\a'])assert.throws(()=>safePath(path));
  assert.equal(safePath('src/server/main.ts'),'src/server/main.ts');
});
