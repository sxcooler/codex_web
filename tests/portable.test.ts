import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { parsePort, portAvailable } from '../scripts/portable.ts';
import * as packaging from '../scripts/package-portable.ts';
const {runtimeAllowed,runtimeFiles,sourceAllowed}=packaging;
import { appFile } from '../scripts/portable-manifest.ts';
import { readFileSync } from 'node:fs';
import { execFileSync,spawnSync } from 'node:child_process';
import { resolve, relative } from 'node:path';
import { configuredOrigins, optionalDomain } from '../src/server/origins.ts';
import {cp,mkdtemp,mkdir,readFile,rm,writeFile,readdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {join} from 'node:path';

test('origin allowlist rejects malformed or ambiguous inputs and normalizes optional domains',()=>{
  assert.equal(optionalDomain('  '),undefined);
  assert.equal(optionalDomain(' Device.Example.test '),'https://device.example.test');
  assert.equal(optionalDomain('https://example.test:443/'),'https://example.test');
  for(const value of ['https://*.example.test','https://user:pass@example.test','https://example.test/path','https://example.test?x=1','https://example.test#x','ftp://example.test','https://exa mple.test','https:\\example.test'])assert.throws(()=>configuredOrigins(value));
  for(const extra of ['https://example.test',null,{},[null],[1]])assert.throws(()=>configuredOrigins('http://localhost:3000',extra));
  assert.throws(()=>configuredOrigins('http://example.test:3000',['https://example.test:3000']));
  assert.equal(configuredOrigins('http://localhost:3000',['http://localhost:3000/']).length,1);
});

test('portable ports are validated and an occupied listener is left untouched', async () => {
  assert.equal(parsePort('3000'), 3000);
  for (const value of ['0', '65536', '-1', '3.5', '3000x', '']) assert.throws(() => parsePort(value));
  const listener = createServer();
  await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
  const address = listener.address();
  assert.ok(address && typeof address !== 'string');
  try { assert.equal(await portAvailable(address.port), false); assert.equal(listener.listening, true); }
  finally { await new Promise<void>(resolve => listener.close(() => resolve())); }
  assert.equal(await portAvailable(address.port), true);
});

test('release exports exclude local state, credentials and history', () => {
  for (const path of ['.git/config', '.local/web/config.json', '.worktrees/a/README.md', '.superpowers/plan.md', '.playwright-mcp/snapshot.yml', '.env', '.env.production', 'secret.pem', 'a.sqlite-wal', 'releases/a.zip', 'nested/auth.json', 'vapid.json', 'credentials.json']) assert.equal(sourceAllowed(path), false, path);
  for (const path of ['.gitignore', '.env.example', 'README.md', 'src/server/auth.ts', 'tests/auth.test.ts']) assert.equal(sourceAllowed(path), true, path);
  assert.ok(runtimeFiles.every(path => sourceAllowed(path) || path === 'dist'));
  for(const [module,dependency] of [['push.ts','notificationTarget.ts'],['api.ts','event-stream.ts']]){
    const code=readFileSync(new URL('../src/server/'+module,import.meta.url),'utf8');
    const specifier=[...code.matchAll(/from '([^']+)'/g)].map(match=>match[1]).find(path=>path.endsWith('/'+dependency));
    assert.ok(specifier,'Expected server import for '+dependency);
    const path=relative(resolve('.'),resolve('src/server',specifier)).replaceAll('\\','/');
    assert.ok(appFile(path),'Installed updaters must accept '+path);
    assert.ok(runtimeFiles.some(base=>path===base||path.startsWith(base+'/'))&&runtimeAllowed(path),'Portable runtime must include '+path);
  }
  for (const path of ['src/server/debug.log', 'src/codex/.env', 'dist/.local/auth.json']) assert.equal(runtimeAllowed(path), false, path);
  assert.equal(runtimeAllowed('dist/assets/index.js'), true);
  for (const path of ['scripts/windows/install-startup.ps1', 'scripts/windows/startup-launcher.cs', 'scripts/windows/codex-web.ico']) {
    assert.ok(runtimeFiles.some(base => path.startsWith(base + '/')) && runtimeAllowed(path), 'Portable package must include startup branding: ' + path);
  }
  assert.ok(!runtimeFiles.some(path => path.startsWith('.')));
  assert.ok(runtimeFiles.includes('scripts/tailscale.ts') && appFile('scripts/tailscale.ts'), 'Portable install and update must include the shared Tailscale setup');
  for (const path of ['src/harness.ts','src/server/git/service.ts','src/server/git/state.ts','src/server/git/context.ts','src/server/git/contracts.ts','src/adapters/codex/runtime.ts','src/orchestration/store.ts','src/shared/gateway.ts','scripts/harness.ts']) {
    assert.ok(runtimeFiles.some(base=>path===base||path.startsWith(base+'/'))&&runtimeAllowed(path)&&appFile(path),'Portable install and update must include '+path);
  }
});

test('portable documentation preserves bilingual README links and the existing updater docs boundary',async t=>{
  const root=await mkdtemp(join(process.cwd(),'.local','tailscale-docs-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const source=join(root,'source'),target=join(root,'portable');
  for(const directory of ['docs/guides','docs/design','docs/assets/screenshots','docs/superpowers/reports'])await mkdir(join(source,directory),{recursive:true});
  const architecture='docs/design/session-design.md',asset='docs/assets/screenshots/desktop.png',privateReport='docs/superpowers/reports/fixture-internal.md';
  const license=await readFile(new URL('../LICENSE',import.meta.url));
  await writeFile(join(source,'LICENSE'),license);
  await writeFile(join(source,architecture),'Reviewed architecture');await writeFile(join(source,asset),Buffer.from('image fixture'));
  await writeFile(join(source,'docs/guides/portable.md'),`[中文](../../README_CN.md) · [English](../../README.md)\n[源码](../design/session-design.md#notes)\n源码文件 \`../../README_CN.md\`。\n安装示例 \`D:\\Apps\\CodexWeb\`。`);
  await writeFile(join(source,'README.md'),'[中文](README_CN.md)\n\n[Portable](docs/guides/portable.md)\n![Desktop](docs/assets/screenshots/desktop.png)\n[MIT](LICENSE)');
  await writeFile(join(source,'README_CN.md'),'[English](README.md)\n\n中文');
  await writeFile(join(source,privateReport),'Unreviewed internal report at C:\\Users\\example\\private');
  const commit='a'.repeat(40),tracked=[architecture,asset,privateReport,'docs/guides/portable.md','README.md','README_CN.md','LICENSE'];
  await packaging.copyPortableDocs(source,target,tracked,commit);
  assert.equal(await readFile(join(target,'README_EN.md'),'utf8'),'[English](README.md)\n\n中文');
  assert.equal(await readFile(join(target,'README.md'),'utf8'),'[中文](README_EN.md)\n\n[Portable](docs/guides/portable.md)\n![Desktop](docs/assets/screenshots/desktop.png)\n[MIT](docs/LICENSE)');
  assert.ok(appFile('README.md')&&appFile('README_EN.md'),'Both languages must remain accepted by existing updaters');
  assert.deepEqual(await readFile(join(target,'docs/LICENSE')),license);
  assert.ok(appFile('docs/LICENSE'),'Installed updaters must accept the project license');
  assert.ok(!(await readdir(target)).includes('README_CN.md'));
  const guide=await readFile(join(target,'docs/guides/portable.md'),'utf8');
  assert.ok(guide.includes('[中文](../../README_EN.md)'));
  assert.ok(guide.includes(`https://github.com/sxcooler/codex_web/blob/${commit}/${architecture}#notes`));
  assert.ok(guide.includes('源码文件 `../../README_CN.md`。'));
  assert.ok(guide.includes('安装示例 `D:\\Apps\\CodexWeb`。'));
  assert.deepEqual(await readFile(join(target,asset)),Buffer.from('image fixture'));
  assert.ok(appFile(asset),'Documentation images must remain accepted by existing update paths');
  for(const path of [architecture,privateReport])await assert.rejects(readFile(join(target,path)),{code:'ENOENT'});

  const appPaths=['README.md','README_EN.md','docs/LICENSE','docs/guides/portable.md',asset,'THIRD-PARTY-NOTICES.txt'];
  const runtimeLicense='runtime/NODE-LICENSE.txt';
  await mkdir(join(target,'runtime'));
  await writeFile(join(target,runtimeLicense),'Bundled runtime license');
  await writeFile(join(target,'THIRD-PARTY-NOTICES.txt'),'Codex Web: MIT (docs/LICENSE)');
  const update=join(root,'update');await mkdir(update);
  for(const path of appPaths)await cp(join(target,path),join(update,path));
  const indexFiles=(paths:string[])=>Promise.all(paths.map(async path=>{
    const bytes=await readFile(join(target,path));
    return {path,size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
  }));
  const fullIndex=await indexFiles([...appPaths,runtimeLicense]),updateIndex=await indexFiles(appPaths);
  for(const platform of ['win-x64','linux-x64']){
    const full=join(root,platform+(platform==='win-x64'?'.zip':'.tar.gz')),patch=join(root,platform+'-update.zip');
    if(platform==='win-x64')packaging.zip(target,full);
    else execFileSync('tar',['-czf',full,'-C',root,'portable'],{windowsHide:true});
    packaging.zip(update,patch);
    await packaging.verifyArchive(full,join(root,platform+'-full-audit'),'portable',fullIndex);
    await packaging.verifyArchive(patch,join(root,platform+'-update-audit'),'update',updateIndex);
  }
});

test('source ZIP matches the frozen public Git export and detects changed bytes or paths',async t=>{
  const root=await mkdtemp(join(process.cwd(),'.local','frozen-package-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const repository=join(root,'public'),source=join(root,'codex-web-source'),archive=join(root,'source.zip');
  await mkdir(repository);
  const git=(...args:string[])=>execFileSync('git',args,{cwd:repository,encoding:'utf8',windowsHide:true});
  git('init','-q');git('config','user.email','packaging@example.test');git('config','user.name','Packaging Fixture');
  for(const [name,content] of [['LICENSE','MIT license'],['README.md','Public [中文](README_CN.md)'],['README_CN.md','公开'],['private-report.md','A fixture report outside this public export'],['.gitattributes','private-report.md export-ignore\n']]){
    await writeFile(join(repository,name),content);
  }
  git('add','.');git('commit','-qm','冻结公开夹具');
  const commit=git('rev-parse','HEAD').trim();
  await writeFile(join(repository,'README.md'),'uncommitted replacement');
  await writeFile(join(repository,'extra.md'),'new worktree file');
  const entries=await packaging.exportFrozenSource(repository,commit,source);
  assert.deepEqual(entries.map(entry=>entry.path),['.gitattributes','LICENSE','README_CN.md','README.md'].sort((a,b)=>a.localeCompare(b)));
  assert.equal(await readFile(join(source,'README.md'),'utf8'),'Public [中文](README_CN.md)');
  packaging.zip(source,archive);
  await packaging.verifyArchive(archive,join(root,'verified'),'codex-web-source',entries);
  for(const [name,value] of [['README.md','tampered'],['extra.md','injected']]){
    await writeFile(join(source,name),value);
    const changed=join(root,name+'.zip');
    packaging.zip(source,changed);
    await assert.rejects(packaging.verifyArchive(changed,join(root,'verify-'+name),'codex-web-source',entries),/Archive (?:contents|paths) differ/);
  }
});

test('clean private HEAD needs an explicitly reviewed SHA and public origin trusts only reachable commits',async t=>{
  const root=await mkdtemp(join(process.cwd(),'.local','package-origin-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const git=(...args:string[])=>execFileSync('git',args,{cwd:root,encoding:'utf8',windowsHide:true});
  git('init','-q');git('config','user.email','packaging@example.test');git('config','user.name','Packaging Fixture');
  await mkdir(join(root,'scripts'));
  for(const script of ['package-portable.ts','portable-manifest.ts'])await cp(new URL('../scripts/'+script,import.meta.url),join(root,'scripts',script));
  await writeFile(join(root,'.gitignore'),'.local/\n');
  await writeFile(join(root,'.node-version'),'24.20.0\n');
  await writeFile(join(root,'README.md'),'Reviewed public baseline');
  git('add','.');git('commit','-qm','公开基线');
  const published=git('rev-parse','HEAD').trim();
  git('tag','v0.0.1');
  git('remote','add','origin','https://github.com/example/internal-fixture.git');
  git('update-ref','refs/remotes/origin/master',published);
  assert.throws(()=>packaging.resolvePublicCommit(root),/reviewed public commit/i);
  git('remote','set-url','origin','git@github.com:sxcooler/codex_web.git');
  assert.equal(packaging.resolvePublicCommit(root),published);
  await writeFile(join(root,'README.md'),'Clean but local candidate');
  git('add','.');git('commit','-qm','候选工作树');
  const candidate=git('rev-parse','HEAD').trim();
  git('tag','v0.0.2-local-fixture');
  assert.throws(()=>packaging.resolvePublicCommit(root),/reviewed public commit/i);
  assert.throws(()=>packaging.resolvePublicCommit(root,published),/must match current HEAD/i);
  assert.throws(()=>packaging.resolvePublicCommit(root,candidate.slice(0,10)),/full Git SHA/i);
  assert.equal(packaging.resolvePublicCommit(root,candidate),candidate);
  const cli=(...args:string[])=>spawnSync(process.execPath,['scripts/package-portable.ts',...args],{cwd:root,encoding:'utf8',windowsHide:true});
  const invalid=cli('--public-commit',published);
  assert.equal(invalid.status,1);assert.match(invalid.stderr,/must match current HEAD/i);
  const unreviewed=cli();
  assert.equal(unreviewed.status,1);assert.match(unreviewed.stderr,/reviewed public commit/i);
  await mkdir(join(root,'.local'));
  await writeFile(join(root,'.local','bad-runtime'),'fixture only');
  const reviewed=cli('--public-commit',candidate,'--node-binary','.local/bad-runtime');
  assert.equal(reviewed.status,1);assert.match(reviewed.stderr,/Node runtime checksum mismatch/i);
});

test('the shipped guides and bilingual READMEs have valid package or frozen source links',async t=>{
  const repository=process.cwd(),target=await mkdtemp(join(repository,'.local','docs-links-'));
  t.after(()=>rm(target,{recursive:true,force:true}));
  const git=(...args:string[])=>execFileSync('git',args,{cwd:repository,encoding:'utf8',windowsHide:true});
  const commit=git('rev-parse','HEAD').trim();
  const tracked=git('ls-files','-z').split('\0').filter(Boolean);
  await packaging.copyPortableDocs(repository,target,tracked,commit);
  for(const name of ['README.md','README_EN.md']){
    const readme=await readFile(join(target,name),'utf8');
    assert.ok(readme.includes('(docs/guides/portable.md'));
    assert.ok(readme.includes('/blob/'+commit+'/docs/README.md'));
  }
});
