import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {Runtime} from '../src/codex/runtime.ts';
import {Projects} from '../src/projects.ts';
import {buildServer} from '../src/server/app.ts';
import {initializeAuth} from '../src/server/auth.ts';

test('authenticated passive HTTP reads preserve sleep across the complete native call chain',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'runtime-passive-api-'));
 const runtime=new Runtime({executable:process.execPath,args:[fileURLToPath(new URL('./fixtures/runtime-server.mjs',import.meta.url))],cwd:dir});
 await initializeAuth(dir,'runtime-passive-password');
 const app=await buildServer({dataDir:dir,origin:'http://localhost:3000',runtime,projects:new Projects(dir)});
 t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true});});
 const csrf=await app.inject({url:'/api/auth/session',headers:{host:'localhost:3000'}});
 const headers={host:'localhost:3000',origin:'http://localhost:3000','x-csrf-token':csrf.json().csrfToken,cookie:String(csrf.headers['set-cookie']).split(';')[0]};
 const login=await app.inject({method:'POST',url:'/api/auth/login',headers,payload:{password:'runtime-passive-password'}});
 assert.equal(login.statusCode,200);headers.cookie+='; '+String(login.headers['set-cookie']).split(';')[0];
 const passive={...headers,'x-codex-read-mode':'passive'};
 for(const url of ['/api/models','/api/sessions','/api/account/usage']){
  const response=await app.inject({url,headers:passive});assert.equal(response.statusCode,200,url);assert.equal(response.json().deferred,true,url);
 }
 const catalog=await app.inject({url:'/api/project-catalog',headers:passive});assert.equal(catalog.statusCode,200);assert.equal(catalog.json().stale,true);
 const historyUrl='/api/workbench/history?days=3&summaries=0';
 assert.equal((await app.inject({url:historyUrl,headers:{host:'localhost:3000'}})).statusCode,401);
 const history=await app.inject({url:historyUrl,headers:passive});
 assert.equal(history.statusCode,200,history.body);
 assert.equal(history.headers['cache-control'],'no-store');
 assert.deepEqual(history.json().rows,[]);
 assert.deepEqual(history.json().summaries,{});
 assert.equal((await app.inject({url:'/api/workbench/history?days=2',headers:passive})).statusCode,400);
 const summary=await app.inject({url:'/api/workbench/summary',method:'POST',headers,payload:{projectId:null,days:7}});
 assert.equal(summary.statusCode,202,summary.body);
 assert.equal(runtime.diagnosticState().native,undefined,'passive routes must not create any native process');
 runtime.setViewerCount(1);
 const models=await app.inject({url:'/api/models',headers});assert.equal(models.statusCode,200);assert.ok(models.json().data.length);assert.equal(runtime.isRunning(),true);
 const initialSessions=await app.inject({url:'/api/sessions',headers});assert.equal(initialSessions.statusCode,200);
 const deadline=runtime.diagnosticState().idle.deadline,bytes=runtime.diagnosticState().native!.receivedBytes;
 await new Promise(resolve=>setTimeout(resolve,10));
 assert.deepEqual((await app.inject({url:'/api/sessions',headers:passive})).json(),initialSessions.json());
 assert.equal(runtime.diagnosticState().idle.deadline,deadline,'passive cache hits cannot renew the deadline');
 await new Promise(resolve=>setTimeout(resolve,10));
 assert.deepEqual((await app.inject({url:'/api/sessions',headers})).json(),initialSessions.json());
 assert.ok(runtime.diagnosticState().idle.deadline!>deadline!,'a foreground cache hit renews existing native activity');
 assert.equal(runtime.diagnosticState().native!.receivedBytes,bytes,'the cache hit must not need another native RPC');
 const epoch=runtime.diagnosticState().epoch;
 runtime.setViewerCount(0);for(let attempt=0;attempt<400&&runtime.diagnosticState().native;attempt++)await new Promise(resolve=>setTimeout(resolve,10));
 assert.equal(runtime.isRunning(),false,'service demand automatically reclaims without a POST or user button');
 for(let cycle=0;cycle<3;cycle++){
  const response=await app.inject({url:'/api/models?refresh=true',headers:passive});assert.equal(response.statusCode,200);assert.equal(response.json().deferred,true);
  assert.equal(runtime.diagnosticState().epoch,epoch);assert.equal(runtime.diagnosticState().native,undefined);
 }
 runtime.setViewerCount(1);assert.equal((await app.inject({url:'/api/models',headers})).statusCode,200);assert.equal(runtime.isRunning(),true,'a foreground HTTP request can restore native access');
});
