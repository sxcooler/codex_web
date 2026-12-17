import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {resolveAntigravityCli} from '../src/adapters/antigravity/cli.ts';
import {antigravityPlugins} from '../src/adapters/antigravity/plugins.ts';

test('use the configured proxy in the native child and never launch after a missing or invalid file', async t => {
  const directory=await mkdtemp(join(tmpdir(),'codex-web-agy-proxy-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const pathKey=Object.keys(process.env).find(name=>name.toUpperCase()==='PATH')??'PATH';
  const variables={[pathKey]:directory,https_proxy:'http://localhost:1',NO_PROXY:'*',GRPC_PROXY:'http://localhost:1',AGY_CLI_DISABLE_AUTO_UPDATE:'false'};
  const previous=Object.entries(variables).map(([key,value])=>{
    const originalKey=Object.keys(process.env).find(name=>name.toUpperCase()===key.toUpperCase())??key;
    const original=process.env[originalKey];
    delete process.env[originalKey];
    process.env[key]=value;
    return {key,originalKey,original};
  });
  t.after(()=>{
    for(const {key,originalKey,original} of previous){
      delete process.env[key];
      if(original!==undefined)process.env[originalKey]=original;
    }
  });
  await writeFile(join(directory,process.platform==='win32'?'agy.exe':'agy'),'synthetic executable',{mode:0o755});
  assert.equal((await resolveAntigravityCli())?.env.AGY_CLI_DISABLE_AUTO_UPDATE,'true');
  const settings=join(directory,'agy.proxy');
  await assert.rejects(antigravityPlugins(settings),/Antigravity proxy file is missing or unreadable/);
  await writeFile(settings,'socks5://localhost:8181');
  await assert.rejects(antigravityPlugins(settings),/valid HTTP or HTTPS proxy URL/);
  const proxy='http://127.0.0.1:8181';
  await writeFile(settings,proxy+'\n');
  const cli=await resolveAntigravityCli(settings);
  assert.ok(cli);
  assert.equal(cli.env.HTTP_PROXY,proxy);
  assert.equal(cli.env.HTTPS_PROXY,proxy);
  assert.equal(cli.env.NO_PROXY,'localhost,127.0.0.1,::1');
  assert.equal(cli.env.https_proxy,undefined);
  assert.equal(cli.env.GRPC_PROXY,undefined);
  assert.equal(cli.env.AGY_CLI_DISABLE_AUTO_UPDATE,'true');
  assert.equal(process.env.AGY_CLI_DISABLE_AUTO_UPDATE,'false');
  assert.equal(process.env.NO_PROXY,'*');
  if(process.platform==='win32')assert.deepEqual(await resolveAntigravityCli(),cli);
});
