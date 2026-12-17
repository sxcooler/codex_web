import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initializeAuth } from '../src/server/auth.ts';
import { buildServer } from '../src/server/app.ts';
import { webRestart } from '../src/server/restart.ts';
import {fileURLToPath} from 'node:url';
import {Projects} from '../src/projects.ts';
import {Runtime} from '../src/codex/runtime.ts';
import {createServer} from 'node:http';
import {instanceFingerprint} from '../scripts/managed-instance.ts';

test('native model reload accepts its own first confirmation while an independent agent is running',async t=>{
  const root=await mkdtemp(join(tmpdir(),'scoped-reload-'));
  const dataDir=join(root,'web'),work=join(root,'work');
  await Promise.all([mkdir(dataDir),mkdir(work)]);
  const password='isolated-native-reload-password',origin='http://localhost:3000';
  await initializeAuth(dataDir,password);
  const peer=fileURLToPath(new URL('./fixtures/runtime-server.mjs',import.meta.url));
  const runtime=new Runtime({executable:process.execPath,args:[peer,'normal'],cwd:work,idleMs:60_000});
  const app=await buildServer({dataDir,origin,runtime,projects:new Projects(work)});
  t.after(async()=>{await app.close();await rm(root,{recursive:true,force:true});});
  const csrf=await app.inject({url:'/api/auth/session',headers:{host:'localhost:3000'}});
  const headers={host:'localhost:3000',origin,'x-csrf-token':csrf.json().csrfToken,cookie:csrf.cookies.map(c=>c.name+'='+c.value).join('; ')};
  const login=await app.inject({url:'/api/auth/login',method:'POST',headers,payload:{password}});
  assert.equal(login.statusCode,200);
  headers.cookie+='; '+login.cookies.map(c=>c.name+'='+c.value).join('; ');
  const release=app.maintenance.admit({source:'paper-kite',operationId:'independent-turn',kind:'running'});
  try{
    const web=await app.inject({url:'/api/runtime/restart-check',headers});
    assert.equal(web.json().canRestart,false);
    const native=await app.inject({url:'/api/runtime/restart-check?scope=native',headers});
    assert.equal(native.json().canRestart,true);
    const reload=await app.inject({url:'/api/models/reload',method:'POST',headers,payload:{mode:'normal',version:native.json().version}});
    assert.equal(reload.statusCode,200,reload.body);
  }finally{release();}
});

test('Web restart requires authentication, CSRF, confirmation and an idle runtime', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'restart-api-'));
  let app: Awaited<ReturnType<typeof buildServer>> | undefined;
  let busy = true, scheduled = 0;const selections:any[]=[],scopes:any[]=[];
  const inspection=()=>({checkedAt:new Date().toISOString(),complete:true,sessions:busy?[{threadId:'fixture-active',turnId:'fixture-turn',name:'Fixture active',kind:'running',category:'session'}]:[],blockers:[],issues:[],canRestart:!busy,canForce:busy,version:'a'.repeat(64)});
  const state = { available: true, status: 'scheduled' as const, scheduledAt: new Date(Date.now() + 90_000).toISOString() };
  try {
    await initializeAuth(dir, 'restart-test-password');
    app = await buildServer({ dataDir: dir, origin: 'http://localhost:3000', runtime: {
      touch(){},
      async assertNativeIdle() { if (busy) throw Object.assign(Error('仍有活动会话'), { statusCode: 409, code: 'RUNTIME_THREAD_BUSY' }); },
      async inspectRestart(){return inspection();},
      async authorizeRestart(selection:any){selections.push(selection);if(busy&&selection.mode!=='force')throw Object.assign(Error('仍有活动会话'),{statusCode:409,code:'RUNTIME_THREAD_BUSY'});if(selection.mode==='force'&&!selection.version)throw Object.assign(Error('Missing version'),{statusCode:400,code:'RUNTIME_INVALID_INPUT'});return selection.mode==='force'?{epoch:'fixture-epoch',sessions:[{threadId:'fixture-active',turnId:'fixture-turn'}]}:undefined;},
    } as any, webRestart: { status: async () => state, schedule: async scope => { scheduled++;scopes.push(scope);return state; } } });
    const csrf = await app.inject({ url: '/api/auth/session', headers: { host: 'localhost:3000' } });
    const headers: any = { host: 'localhost:3000', origin: 'http://localhost:3000', 'x-csrf-token': csrf.json().csrfToken, cookie: String(csrf.headers['set-cookie']).split(';')[0] };
    const post = (payload: any, h = headers) => app!.inject({ method: 'POST', url: '/api/server/restart', headers: h, payload });
    assert.equal((await post({ confirmed: true })).statusCode, 401);
    assert.equal((await app.inject({url:'/api/server/restart',headers:{host:'localhost:3000'}})).statusCode,401);
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', headers, payload: { password: 'restart-test-password' } });
    headers.cookie += '; ' + String(login.headers['set-cookie']).split(';')[0];
    assert.equal((await post({ confirmed: true }, { ...headers, origin: 'https://other.example' })).statusCode, 403);
    for (const body of [{}, { confirmed: false }, { confirmed: true, command: 'arbitrary' }]) assert.equal((await post(body)).statusCode, 400);
    assert.equal((await post({ confirmed: true })).statusCode, 409);
    assert.equal(scheduled, 0);
    const active=await app.inject({url:'/api/runtime/restart-check',headers});assert.equal(active.statusCode,200);assert.equal(active.json().sessions[0].threadId,'fixture-active');
    assert.equal((await post({confirmed:true,mode:'force'})).statusCode,400);
    const {instance,version}=active.json();
    const native=await app.inject({url:'/api/runtime/restart-check?scope=native',headers});
    assert.equal(native.statusCode,200);
    assert.equal(native.json().version,inspection().version);
    assert.notEqual(version,native.json().version);
    const release=app.maintenance.admit({source:'paper-kite',operationId:'editor-turn',kind:'running'});
    try{
      assert.ok((await app.inject({url:'/api/runtime/restart-check',headers})).json().blockers.includes('web-work'));
      assert.deepEqual((await app.inject({url:'/api/runtime/restart-check?scope=native',headers})).json().blockers,[]);
    }finally{release();}
    const rechecked=(await app.inject({url:'/api/runtime/restart-check',headers})).json().version;
    const forced=await post({confirmed:true,mode:'force',version:rechecked});assert.equal(forced.statusCode,200,forced.body);
    assert.deepEqual(scopes[0],{epoch:'fixture-epoch',sessions:[{threadId:'fixture-active',turnId:'fixture-turn'}],instance,version:rechecked});
    assert.equal(selections.at(-1).mode,'force');
    busy = false;
    assert.equal((await app.inject({url:'/api/runtime/restart-check',headers})).json().canRestart,true);
    const accepted = await post({ confirmed: true });
    assert.equal(accepted.statusCode, 200, accepted.body);
    assert.deepEqual(accepted.json(), state);
    assert.equal(scheduled, 2);
  } finally { await app?.close(); await rm(dir, { recursive: true, force: true }); }
});

for(const forced of [false,true])test(`restart scheduling coalesces requests, survives reload and reports worker failure (force=${forced})`, {skip:process.platform!=='win32'}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'web restart '));
  const data = join(root, '.local/web');
  const token='a'.repeat(64),id='a'.repeat(32),other='b'.repeat(32),legacy='c'.repeat(32);
  let port:number,maintenanceProtocol=1;
  const instance=()=>({root,token,port,pid:process.pid,origin:'http://localhost:'+port,maintenanceProtocol});
  const control=createServer((request,response)=>{
    assert.equal(request.method,'GET');assert.equal(request.url,'/status');
    assert.equal(request.headers.authorization,'Bearer '+token);
    response.end(JSON.stringify(instance()));
  });
  try {
    await new Promise<void>(resolve=>control.listen(0,'127.0.0.1',resolve));
    port=(control.address() as {port:number}).port;
    await mkdir(data, {recursive:true}); await mkdir(join(root, 'scripts/windows'), {recursive:true});
    const stateFile=join(data,'server-control.json');
    for(const protocol of [0,1,10]){
      maintenanceProtocol=protocol;await writeFile(stateFile,JSON.stringify(instance()));
      const access=await webRestart(root).status();
      assert.equal(access.available,protocol>=1);
      if(protocol===0)assert.equal(access.unavailableReason,'protocol');
    }
    const legacyName='CodexWeb-Restart-'+legacy+'.json',legacyReceipt={file:legacyName,scheduledAt:'2026-10-15T03:00:00.000Z'};
    await writeFile(join(data,'restart-latest.json'),JSON.stringify(legacyReceipt));
    await writeFile(join(data,legacyName+'.result.json'),JSON.stringify({status:'success'}));
    // Only replace the OS task launcher. No test may schedule or stop a real service.
    await writeFile(join(root, 'scripts/windows/restart-server.ps1'), `param([switch]$RequireIdle,[switch]$JsonOutput,[string]$ForceScopeFile,[int]$DelaySeconds,[string]$AttemptId,[string]$ExpectedInstance)
if(-not $RequireIdle -or -not $JsonOutput){throw 'Unsafe launch flags'}
if($DelaySeconds -ne 5){throw 'Web restart must wait five seconds after preflight'}
if($AttemptId -cne '${id}' -or $ExpectedInstance -cne '${instanceFingerprint(instance())}'){throw 'Restart identity mismatch'}
$data=Join-Path $PSScriptRoot '../../.local/web'
if($ForceScopeFile){$scope=Get-Content -LiteralPath $ForceScopeFile -Raw | ConvertFrom-Json;if($scope.epoch -ne 'approved-native' -or $scope.sessions[0].turnId -ne 'approved-turn'){throw 'Wrong scope'};$scope | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $data 'scope-observed.json') -Encoding UTF8}
Add-Content -LiteralPath (Join-Path $data 'calls') -Value 'launch'
Start-Sleep -Milliseconds 100
$file='CodexWeb-Restart-'+$AttemptId+'.json'
$latest=Join-Path $data 'restart-latest.json'
$prior=Get-Content -LiteralPath $latest -Raw | ConvertFrom-Json
@{formatVersion=1;attemptId=$AttemptId;state='scheduled';oldPid=${process.pid};diagnosticsRequired=$true;scheduledAt=(Get-Date).AddSeconds($DelaySeconds).ToUniversalTime().ToString('o');file=$file;previous=$prior} | ConvertTo-Json | Set-Content -LiteralPath $latest -Encoding UTF8
exit 1
`);
    const controller = webRestart(root);
    const scope=forced?{epoch:'approved-native',sessions:[{threadId:'approved-task',turnId:'approved-turn'}]}:undefined;
    assert.deepEqual((await controller.status(other)).history,{status:'success',scheduledAt:legacyReceipt.scheduledAt,finishedAt:undefined,legacy:true});
    assert.equal((await controller.status(other)).status,'unknown');
    await assert.rejects(controller.schedule(scope,id,'d'.repeat(64)),{code:'RUNTIME_RESTART_UNAVAILABLE',restartReason:'identity'});
    const results = await Promise.all([controller.schedule(scope,id), controller.schedule(scope,id)]);
    assert.equal(results[0].status, 'scheduled'); assert.deepEqual(results[0], results[1]);
    await webRestart(root).schedule(undefined,id);
    await assert.rejects(webRestart(root).schedule(undefined,other),{code:'RUNTIME_RESTART_UNAVAILABLE',restartReason:'pending'});
    assert.equal((await readFile(join(data, 'calls'), 'utf8')).trim(), 'launch');
    if(forced)assert.deepEqual(JSON.parse((await readFile(join(data,'scope-observed.json'),'utf8')).replace(/^\uFEFF/,'')),scope);
    const result = join(data, 'CodexWeb-Restart-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.json.result.json');
    const finishedAt = '2026-10-15T03:00:00.000Z';
    await writeFile(result, JSON.stringify({formatVersion:1,attemptId:other,status:'success',time:finishedAt}));
    assert.equal((await controller.status(id)).status,'unknown');
    await writeFile(result, JSON.stringify({formatVersion:1,attemptId:id,status:'failed',time:finishedAt,stage:'not-stopped',reasonCode:'activity'}));
    const failed = await controller.status(id);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.finishedAt, finishedAt);
    assert.equal(failed.reasonCode, 'activity');
    await writeFile(result, JSON.stringify({formatVersion:1,attemptId:id,instanceAttemptId:id,status:'success',time:finishedAt,stage:'verified',oldPid:process.pid,oldStopped:true,newPid:process.pid+1,listenerVerified:true,httpStatus:200,maintenanceProtocol:10}));
    assert.equal((await controller.status(id)).stage, 'verification');
    const proof=JSON.parse(await readFile(result,'utf8'));
    await writeFile(result,JSON.stringify({...proof,diagnosticsEnabled:true}));
    assert.equal((await controller.status(id)).status,'success');
    await writeFile(result, JSON.stringify({status:'ready'}));
    await writeFile(join(data, 'restart-latest.json'), JSON.stringify({formatVersion:1,attemptId:id,state:'scheduled',scheduledAt:new Date(Date.now()-180_000).toISOString(),file:'CodexWeb-Restart-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.json'}));
    assert.equal((await controller.status()).status, 'unknown');
    await assert.rejects(controller.schedule(), {code:'RUNTIME_RESTART_UNAVAILABLE'});
  } finally {control.closeAllConnections();await new Promise<void>(resolve=>control.close(()=>resolve()));await rm(root, {recursive:true,force:true}); }
});
