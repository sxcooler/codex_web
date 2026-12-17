import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdir, writeFile, access } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { request } from 'node:http';
import { join,delimiter,dirname } from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

// Run against a fresh extracted release, never a user's configured installation.
const root = process.env.PORTABLE_TEST_DIR;
const windows = process.platform === 'win32';
test('extracted release runs with bundled Node and isolated data', { skip: !root, timeout: 180_000 }, async t => {
  const directory = root!;
  assert.equal(await access(join(directory, '.local')).then(() => true, () => false), false, 'Use a fresh extracted package');
  const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'));
  for(let index=0;index<manifest.files.length;index+=16){
    await Promise.all(manifest.files.slice(index,index+16).map(async(entry:{path:string;size:number;sha256:string})=>{
      assert.ok(!/(^|\/)(\.local|\.git)(\/|$)/.test(entry.path));
      const bytes=await readFile(join(directory,entry.path));
      assert.equal(bytes.length,entry.size,entry.path);
      assert.equal(createHash('sha256').update(bytes).digest('hex'),entry.sha256,entry.path);
    }));
  }
  t.diagnostic('Verified '+manifest.files.length+' extracted files');
  const executable = join(directory, 'runtime', windows ? 'node.exe' : 'node');
  const scenario=process.env.PORTABLE_TEST_AGENT??'codex';
  const codexBin=scenario==='codex'?process.env.PORTABLE_TEST_CODEX:undefined;
  if(scenario==='codex')assert.ok(codexBin,'Set PORTABLE_TEST_CODEX');
  const home=join(directory,'.isolated-home');
  await mkdir(home);
  const agentPath=scenario==='antigravity'?dirname(process.env.PORTABLE_TEST_AGY!):undefined;
  const env = { ...process.env, HOME:home,USERPROFILE:home,LOCALAPPDATA:home,CODEX_HOME:join(home,'codex'),CODEX_SQLITE_HOME:join(home,'sqlite'),CODEX_INSTALL_DIR:'',PATH:[agentPath,windows ? join(process.env.SystemRoot!, 'System32') : '/usr/bin:/bin'].filter(Boolean).join(delimiter), WEB_DATA_DIR: 'invalid-inherited-data', WEB_ORIGIN: 'invalid-inherited-origin', PORT: 'invalid', WORK_ROOT: 'invalid', CODEX_BIN: 'invalid' };
  const start = windows ? executable : 'bash';
  const args = [windows ? 'scripts/portable.ts' : 'Start.sh', '--no-browser'];
  const first = spawnSync(start, args, { cwd: directory, env, encoding: 'utf8', windowsHide: true, timeout:20_000 });
  assert.ifError(first.error);
  assert.equal(first.status, 1);
  assert.match(first.stderr, windows ? /Start\.cmd/ : /Start\.sh/);
  const listener = createServer();
  await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
  const address = listener.address(); assert.ok(address && typeof address !== 'string');
  const port = address.port;
  const origin = `http://localhost:${port}`;
  const data = join(directory, '.local', 'web'), workRoot = join(directory, '.local', 'test work');
  await mkdir(workRoot, { recursive: true });
  // Startup verifies --version; the app-server remains lazy and makes no model request.
  const remoteOrigin = 'https://portable.example.test';
  await writeFile(join(data, 'config.json'), JSON.stringify({ port, origin, workRoot, codexBin, allowedOrigins:[remoteOrigin] }));
  const remoteRequest = (path:string, method='GET', headers:Record<string,string>={}, payload?:unknown) => new Promise<{status:number;headers:any;body:any}>((resolve,reject)=>{
    const req=request({hostname:'127.0.0.1',port,path,method,headers:{Host:'portable.example.test',...headers}},res=>{let text='';res.on('data',chunk=>text+=chunk);res.on('end',()=>{try{resolve({status:res.statusCode!,headers:res.headers,body:JSON.parse(text)});}catch(error){reject(error);}});});
    req.on('error',reject);req.end(payload===undefined?undefined:JSON.stringify(payload));
  });
  try {
    const busy = spawnSync(start, args, { cwd: directory, env, encoding: 'utf8', windowsHide: true });
    assert.equal(busy.status, 1); assert.match(busy.stderr, new RegExp(String(port))); assert.equal(listener.listening, true);
  } finally { await new Promise<void>(resolve => listener.close(() => resolve())); }
  const password = 'Portable-fixture-only-2468';
  const auth = spawnSync(executable, ['scripts/setup-auth.ts'], { cwd: directory, env, input: password + '\n', encoding: 'utf8', windowsHide: true });
  assert.equal(auth.status, 0, auth.stderr);
  const child = spawn(start, args, { cwd: directory, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let output = ''; child.stdout.on('data', bytes => output += bytes); child.stderr.on('data', bytes => output += bytes);
  const closed = once(child, 'close');
  const url = origin;
  let ready = false;
  try {
    for (let i = 0; i < 60; i++) {
      if (child.exitCode !== null) assert.fail(output);
      try { const response = await fetch(`${url}/api/auth/session`, { headers: { Host: `localhost:${port}` } }); if (response.status === 200) { ready = true; break; } } catch {}
      await delay(100);
    }
    assert.ok(ready, output);
    const page = await fetch(url, { headers: { Host: `localhost:${port}` } }); assert.equal(page.status, 200);
    const html = await page.text(); assert.match(html, /\/assets\/.+\.js/);
    const session = await fetch(url + '/api/auth/session');
    const cookie = session.headers.get('set-cookie')!.split(';')[0];
    const { csrfToken } = await session.json();
    const login = await fetch(`${url}/api/auth/login`, { method: 'POST', headers: { Host: `localhost:${port}`, Origin: origin, Cookie: cookie, 'x-csrf-token': csrfToken, 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
    assert.equal(login.status, 200, await login.text());
    assert.ok(login.headers.get('set-cookie'));
    const authCookie = `${cookie}; ${login.headers.get('set-cookie')!.split(';')[0]}`;
    const sources=await fetch(url+'/api/agents',{headers:{Cookie:authCookie}});
    assert.equal(sources.status,200);
    const installed=(await sources.json()).agents.filter((agent:{available:boolean})=>agent.available).map((agent:{id:string})=>agent.id);
    assert.deepEqual(installed,scenario==='none'?[]:[scenario]);
    assert.equal((await fetch(url+'/harness')).status,200);
    const adapters=await fetch(url+'/api/harness/v1/adapters',{headers:{Cookie:authCookie}});
    assert.equal(adapters.status,200);
    assert.deepEqual((await adapters.json()).adapters.map((item:{id:string})=>item.id),['codex','antigravity','local']);
    for (const [name, mime] of [['sample.mp4', 'video/mp4'], ['sample.mov', 'video/quicktime'], ['sample.webm', 'video/webm']]) {
      const video = await readFile(new URL(`./fixtures/video/${name}`, import.meta.url));
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(video)], { type: mime }), name);
      const upload = await fetch(`${url}/api/uploads`, { method: 'POST', headers: { Origin: origin, Cookie: authCookie, 'x-csrf-token': csrfToken }, body: form });
      const item = await upload.json();
      assert.equal(upload.status, 200, `${name}: ${JSON.stringify(item)}`);
      assert.equal(item.kind, 'file');
      assert.equal(item.mime, mime);
      const download = await fetch(`${url}/api/uploads/${item.uploadId}`, { headers: { Cookie: authCookie } });
      assert.equal(download.status, 200);
      assert.equal(download.headers.get('content-type'), mime);
      assert.deepEqual(Buffer.from(await download.arrayBuffer()), video);
    }
    const remoteSession=await remoteRequest('/api/auth/session');
    assert.equal(remoteSession.status,200);assert.match(remoteSession.headers['set-cookie'][0],/; Secure/);
    const remoteHeaders={Origin:remoteOrigin,Cookie:remoteSession.headers['set-cookie'][0].split(';')[0],'x-csrf-token':remoteSession.body.csrfToken,'Content-Type':'application/json'};
    assert.equal((await remoteRequest('/api/auth/login','POST',{...remoteHeaders,Origin:origin},{password})).status,403);
    const remoteLogin=await remoteRequest('/api/auth/login','POST',remoteHeaders,{password});assert.equal(remoteLogin.status,200);assert.match(remoteLogin.headers['set-cookie'][0],/; Secure/);
    assert.equal(output.includes(password), false);
  } finally {
    if(ready){
      try{
        // The test process must keep reaping the foreground child while Stop waits for its exit.
        await promisify(execFile)(start,[...args,'--stop'],{cwd:directory,env,encoding:'utf8',windowsHide:true,timeout:20000});
      }catch(error){child.kill();throw error;}
      finally{await closed;}
      assert.equal(await access(join(data,'server-control.json')).then(()=>true,()=>false),false,'a normal stop removes its control record');
      t.diagnostic('Foreground launch and graceful control stop completed');
    }else{
      child.kill();
      await closed;
    }
  }
  const backgroundArgs = [...args, '--background'];
  try {
    const started = windows
      ? spawnSync(process.env.ComSpec!, ['/d','/s','/c', 'Start.cmd --no-browser --background'], {cwd:directory,env,encoding:'utf8',windowsHide:true,input:'\n',timeout:20000})
      : spawnSync(start, backgroundArgs, {cwd:directory,env,encoding:'utf8',windowsHide:true,timeout:20000});
    assert.equal(started.status,0,started.stdout+started.stderr);
    assert.equal((await fetch(url+'/api/auth/session')).status,200,'server survives launcher exit');
    assert.equal((await remoteRequest('/api/auth/session')).status,200,'background server retains additional origin');
    t.diagnostic('Background launch survived the launcher exit');
    const state = JSON.parse(await readFile(join(data,'server-control.json'),'utf8'));
    const repeat = spawnSync(start,backgroundArgs,{cwd:directory,env,encoding:'utf8',windowsHide:true,timeout:10000});
    assert.equal(repeat.status,0,repeat.stdout+repeat.stderr);
    assert.equal(JSON.parse(await readFile(join(data,'server-control.json'),'utf8')).token,state.token);
    const status=spawnSync(start,[...args,'--status'],{cwd:directory,env,encoding:'utf8',windowsHide:true,timeout:10000});
    assert.equal(status.status,0,status.stderr);assert.match(status.stdout,new RegExp(String(port)));
    const archive=process.env.PORTABLE_TEST_UPDATE;
    if(archive){
      const config=await readFile(join(data,'config.json')),auth=await readFile(join(data,'auth.json'));
      const checksum=createHash('sha256').update(await readFile(archive)).digest('hex');
      const updated=spawnSync(executable,['scripts/update-portable.ts',archive,checksum],{cwd:directory,env,encoding:'utf8',windowsHide:true,timeout:120000});
      assert.ifError(updated.error);
      assert.equal(updated.status,0,updated.stdout+updated.stderr);
      assert.notEqual(JSON.parse(await readFile(join(data,'server-control.json'),'utf8')).token,state.token);
      assert.equal((await fetch(url+'/api/auth/session')).status,200);
      assert.deepEqual(await readFile(join(data,'config.json')),config);assert.deepEqual(await readFile(join(data,'auth.json')),auth);
      t.diagnostic('Same-package update restarted the service and preserved config and auth');
    }
  } finally {
    const stop=spawnSync(start,[...args,'--stop'],{cwd:directory,env,encoding:'utf8',windowsHide:true,timeout:20000});
    assert.equal(stop.status,0,stop.stderr);
  }
  await assert.rejects(fetch(url+'/api/auth/session'));
});
