import assert from 'node:assert/strict';
import {realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Runtime} from '../../src/codex/runtime.ts';
import {Projects} from '../../src/projects.ts';
import {buildServer} from '../../src/server/app.ts';

const [dir,dist,port]=process.argv.slice(2),home=join(dir,'native'),work=join(dir,'work');
const runtime=new Runtime({executable:process.execPath,cwd:home,args:[fileURLToPath(new URL('./runtime-server.mjs',import.meta.url)),'recovery-browser'],idleMs:120_000});
const projects=new Projects(work);
assert.equal(await realpath(await runtime.configurationHome()),await realpath(home));
assert.equal(await realpath(projects.root),await realpath(work));
const origin='http://127.0.0.1:'+port;
const app=await buildServer({dataDir:join(dir,'web'),distDir:dist,origin,runtime,projects});
await app.listen({host:'127.0.0.1',port:Number(port)});
process.send({ready:true,webPid:process.pid,home,work});
let deliver;
process.on('message',async action=>{
 try{
  if(action==='hold-exit'){
   const server=runtime.server,child=server.child,emit=child.emit;
   assert.equal(deliver,undefined);
   child.emit=function(name,...args){
    if(name!=='close')return emit.call(this,name,...args);
    child.emit=emit;deliver=()=>emit.call(child,'close',...args);return true;
   };
   let result;
   for(let i=0;i<50;i++){
    result=await runtime.reclaim('manual');
    if(result.outcome!=='blocked')break;
    await new Promise(resolve=>setTimeout(resolve,100));
   }
   assert.equal(result.outcome,'unverified',JSON.stringify(result));assert.ok(deliver);
   process.send({outcome:result.outcome});
  }else if(action==='deliver-exit'){
   assert.ok(deliver);deliver();deliver=undefined;process.send({delivered:true});
  }else if(action==='stop'){
   deliver?.();const closed=app.close();app.server.closeAllConnections();await closed;
   process.send({stopped:true},()=>process.disconnect());
  }else throw Error('Unknown fixture command');
 }catch(error){process.send({error:error.stack});}
});
