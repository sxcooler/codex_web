import { createHash } from 'node:crypto';
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { basename, dirname, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {runtimeFingerprint,environmentFile,safePath,type Entry} from './portable-manifest.ts';

const repo = fileURLToPath(new URL('..', import.meta.url));
const nodeVersion = '24.20.0';
const windows = process.platform === 'win32';
const platform = windows ? 'win-x64' : 'linux-x64';
const executable = windows ? 'node.exe' : 'node';
// Official v24.20.0 SHASUMS256.txt; Linux binary hash is derived from the verified archive.
const linuxArchiveHash = '2f2c0da162318f0de47665410c7c8c2ed3d36c8f3105de4bbc61176c70a7cbf2';
const nodeHash = windows ? '5c976096e04e5c2c1f091938926234cc9fbebfe9787ddd149351b3b0ecc707b5' : '89af8424dd53e560b1933f87ba650d8bf57c83ca5a04600eefb31f416aabbae7';
export const runtimeFiles = ['package.json', 'package-lock.json', 'src/server', 'src/codex', 'src/adapters', 'src/shared', 'src/orchestration', 'src/harness.ts', 'src/projects.ts', 'scripts/harness.ts', 'scripts/setup-auth.ts', 'scripts/portable.ts', 'scripts/tailscale.ts', 'scripts/server-control.ts', 'scripts/managed-instance.ts', 'scripts/update-portable.ts','scripts/portable-manifest.ts', 'scripts/windows', 'scripts/linux', 'dist'];
const portableDocs = new Map([
  ['LICENSE', 'docs/LICENSE'],
  ['README.md', 'README.md'],
  ['README_CN.md', 'README_EN.md'],
  ...['docs/guides/portable.md', 'docs/guides/deployment.md', 'docs/guides/sessions.md',
    'docs/assets/screenshots/desktop.png', 'docs/assets/screenshots/desktop-en.png',
    'docs/assets/screenshots/mobile.png', 'docs/assets/screenshots/mobile-en.png'].map(path => [path, path] as const),
]);
export function sourceAllowed(path: string): boolean {
  return !path.toLowerCase().split('/').some(part => ['.git', '.local', '.worktrees', '.superpowers', '.playwright-mcp', '.codebase-memory', 'node_modules', 'dist', 'releases', 'output', 'test-results', 'playwright-report'].includes(part))
    && !/(^|\/)\.env(?!\.example$)|\.(?:sqlite(?:-wal|-shm)?|db|log|pem|key|pfx)$/i.test(path)
    && !/^(auth|vapid|credentials)\.json$/i.test(basename(path));
}
export const runtimeAllowed = (path: string) => sourceAllowed(path === 'dist' ? '' : path.replace(/^dist\//, ''));
const hash = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
async function download(url: string) {
  const options = { windowsHide: true, timeout: 60_000, maxBuffer: 200 * 1024 * 1024 };
  if (!windows) return execFileSync('curl', ['--fail', '--silent', '--show-error', '--location', '--max-time', '55', url], options);
  return execFileSync('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; $response=Invoke-WebRequest -Uri '${url.replaceAll("'", "''")}' -TimeoutSec 45; $response.RawContentStream.CopyTo([Console]::OpenStandardOutput())`], options);
}
function npm(command: string, cwd: string) {
  execFileSync(windows ? process.env.ComSpec ?? 'C:\\Windows\\System32\\cmd.exe' : 'npm', windows ? ['/d', '/s', '/c', `npm.cmd ${command}`] : command.split(' '), { cwd, stdio: 'inherit', windowsHide: true });
}
async function copy(source: string, target: string, allowed = (_path: string) => true) {
  if ((await lstat(source)).isSymbolicLink()) throw new Error('Package input must not be a symbolic link');
  await mkdir(dirname(target), { recursive: true });
  await cp(source, target, { recursive: true, filter: async path => { if (!allowed(path)) return false; if ((await lstat(path)).isSymbolicLink()) throw new Error('Symbolic link in package input'); return true; } });
}
export async function copyPortableDocs(source: string, target: string, tracked: string[], sourceCommit: string) {
  if (!/^[a-f0-9]{40}$/.test(sourceCommit)) throw new Error('Invalid frozen source commit for documentation');
  const files = new Set(tracked);
  for (const path of ['LICENSE', 'README.md', 'README_CN.md']) if (!files.has(path)) throw new Error('Missing public source document: ' + path);
  // Installed updaters accept docs/ and README_EN.md, but not new top-level names.
  for (const [path, destination] of portableDocs) {
    if (!files.has(path)) continue;
    await copy(join(source, path), join(target, destination));
    if (path.endsWith('.md')) {
      const document = join(target, destination);
      // shortcut: package docs use inline Markdown links, extend parsing if reference links are added.
      const content = (await readFile(document, 'utf8')).replace(/(\x60+)[\s\S]*?\1|(\]\()([^\s)]+)(?=[\s)])/g, (match, _code, opening, link) => {
        if (!opening || /^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i.test(link)) return match;
        const [pathname, suffix = ''] = /^(.*?)([?#].*)?$/.exec(link)!.slice(1);
        const decoded = decodeURIComponent(pathname);
        const sourcePath = posix.normalize(decoded.startsWith('/') ? decoded.slice(1) : posix.join(posix.dirname(path), decoded));
        const local = portableDocs.get(sourcePath);
        if (files.has(sourcePath) && local) return opening + posix.relative(posix.dirname(destination), local) + suffix;
        const kind = files.has(sourcePath) ? 'blob' : tracked.some(file => file.startsWith(sourcePath + '/')) ? 'tree' : '';
        if (!kind) throw new Error('Broken package documentation link: ' + path + ' -> ' + link);
        return opening + 'https://github.com/sxcooler/codex_web/' + kind + '/' + sourceCommit + '/' + sourcePath.split('/').map(encodeURIComponent).join('/') + suffix;
      });
      await writeFile(document, content);
    }
  }
}
export function zip(source: string, target: string) {
  if (!windows) { execFileSync('python3', ['-m', 'zipfile', '-c', target, basename(source)], { cwd: dirname(source), stdio: 'inherit' }); return; }
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
  execFileSync('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', `Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::CreateFromDirectory(${quote(source)},${quote(target)},[IO.Compression.CompressionLevel]::Optimal,$true)`], { stdio: 'inherit', windowsHide: true });
}
async function manifest(directory: string, prefix = ''): Promise<Entry[]> {
  const files = [];
  for (const entry of await readdir(join(directory, prefix), { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) throw new Error('Unexpected package symlink');
    if (entry.isDirectory()) files.push(...await manifest(directory, path));
    else { const bytes = await readFile(join(directory, path)); files.push({ path, size: bytes.length, sha256: hash(bytes) }); }
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}
const git = (repository: string, args: string[]) => execFileSync('git', args, { cwd: repository, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
function archivePaths(archive: string) {
  const options = {encoding:'utf8' as const,windowsHide:true,maxBuffer:16*1024*1024};
  if (!windows && archive.endsWith('.zip')) {
    return execFileSync('python3', ['-c', 'import sys,zipfile; sys.stdout.buffer.write("\\0".join(zipfile.ZipFile(sys.argv[1]).namelist()).encode("utf-8"))', archive], options).split('\0').filter(Boolean);
  }
  return execFileSync('tar', [...(windows?[]:['--quoting-style=literal']), '-tf', archive], options).split(/\r?\n/).filter(Boolean);
}
async function unpackArchive(archive: string, destination: string) {
  await mkdir(destination);
  if (!windows && archive.endsWith('.zip')) execFileSync('python3', ['-m', 'zipfile', '-e', archive, destination], { stdio: 'inherit' });
  else execFileSync('tar', ['-xf', archive, '-C', destination], { stdio: 'inherit', windowsHide: true });
}
export async function exportFrozenSource(repository: string, sourceCommit: string, destination: string) {
  if (!/^[a-f0-9]{40}$/.test(sourceCommit)) throw new Error('Invalid frozen source commit');
  for (const record of git(repository, ['ls-tree', '-rz', '--full-tree', sourceCommit]).split('\0').filter(Boolean)) {
    const tab = record.indexOf('\t');
    if (!/^100(?:644|755) blob /.test(record)) throw new Error('Unsupported frozen source tree entry');
    safePath(record.slice(tab + 1));
  }
  const archive = destination + '.tar';
  git(repository, ['archive', '--format=tar', '--output=' + archive, sourceCommit]);
  const paths = new Map<string,string>();
  const exported = archivePaths(archive);
  for (const path of exported) {
    const name = safePath(path.replace(/\/$/, '')), key = name.toLowerCase();
    if (paths.has(key)) throw new Error('Frozen source has conflicting paths');
    paths.set(key,name);
    if (!sourceAllowed(name)) throw new Error('Excluded file in frozen public source: ' + name);
  }
  await unpackArchive(archive, destination);
  const entries = await manifest(destination);
  if (entries.length!==exported.filter(path=>!path.endsWith('/')).length || entries.some(entry=>paths.get(entry.path.toLowerCase())!==entry.path)) throw new Error('Frozen source export paths differ after extraction');
  return entries;
}
export async function verifyArchive(archive: string, destination: string, packageRoot: string, expected: Entry[]) {
  const paths = archivePaths(archive);
  for (const path of paths) {
    if (!path.startsWith(packageRoot+'/')) throw new Error('Archive paths differ: ' + basename(archive));
    safePath(path.replace(/\/$/, ''));
  }
  const names = paths.filter(path=>!path.endsWith('/'));
  const remaining = new Set(expected.map(entry=>packageRoot+'/'+entry.path));
  if (names.length !== remaining.size || names.some(path=>!remaining.delete(path))) throw new Error('Archive paths differ: ' + basename(archive));
  await unpackArchive(archive, destination);
  const roots = await readdir(destination, { withFileTypes: true });
  if (roots.length !== 1 || !roots[0].isDirectory() || roots[0].name !== packageRoot) throw new Error('Archive paths differ: ' + basename(archive));
  const actual = new Map((await manifest(join(destination, packageRoot))).map(entry => [entry.path, entry]));
  if (actual.size !== expected.length || expected.some(entry => !actual.has(entry.path))) throw new Error('Archive paths differ: ' + basename(archive));
  for (const entry of expected) {
    const found = actual.get(entry.path)!;
    if (found.size !== entry.size || found.sha256 !== entry.sha256) throw new Error('Archive contents differ: ' + basename(archive) + ' -> ' + entry.path);
  }
}
function assertFrozenCheckout(repository: string, sourceCommit: string) {
  if (git(repository, ['rev-parse', 'HEAD']).trim() !== sourceCommit || git(repository, ['status', '--porcelain', '-z'])) {
    throw new Error('Build from a clean, committed public checkout.');
  }
}
export function resolvePublicCommit(repository: string, reviewedCommit?: string) {
  const head = git(repository, ['rev-parse','HEAD']).trim();
  assertFrozenCheckout(repository, head);
  if (reviewedCommit !== undefined) {
    if (!/^[a-f0-9]{40}$/.test(reviewedCommit)) throw new Error('Supply the full Git SHA of the reviewed public commit.');
    if (reviewedCommit !== head) throw new Error('The reviewed public commit must match current HEAD.');
    return head;
  }
  let origin = '';
  try { origin = git(repository, ['config','--get','remote.origin.url']).trim(); } catch { /* No public origin configured. */ }
  const publicOrigin = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)sxcooler\/codex_web(?:\.git)?\/?$/i.test(origin);
  if (publicOrigin && git(repository, ['for-each-ref','--contains',head,'--format=%(refname)','refs/remotes/origin']).trim()) return head;
  throw new Error('Build from a commit recorded in the public origin refs, or supply the reviewed public commit with --public-commit SHA.');
}
async function main() {
  if (!['win32', 'linux'].includes(process.platform) || process.arch !== 'x64') throw new Error('Build on Windows x64 or Linux x64; cross-compilation is not supported.');
  if (!windows && !(process.report.getReport() as any).header.glibcVersionRuntime) throw new Error('Linux portable packages require glibc (not musl/Alpine).');
  const {values} = parseArgs({options:{'node-binary':{type:'string'},'public-commit':{type:'string'}}});
  const sourceCommit = resolvePublicCommit(repo, values['public-commit']);
  if ((await readFile(join(repo, '.node-version'), 'utf8')).trim() !== nodeVersion) throw new Error('Update the pinned Node version and checksum together.');
  const cache = join(repo, '.local', 'portable-runtime'); await mkdir(cache, { recursive: true });
  const requestedBinary = values['node-binary'];
  const binaryPath = requestedBinary !== undefined ? resolve(requestedBinary) : join(cache, executable);
  let binary: Buffer;
  try { binary = await readFile(binaryPath); } catch (error: any) {
    if (requestedBinary !== undefined || error.code !== 'ENOENT') throw error;
    if (windows) binary = await download(`https://nodejs.org/dist/v${nodeVersion}/win-x64/node.exe`);
    else {
      const archive = await download(`https://nodejs.org/dist/v${nodeVersion}/node-v${nodeVersion}-linux-x64.tar.xz`);
      if (hash(archive) !== linuxArchiveHash) throw new Error('Downloaded Node archive checksum mismatch');
      const archivePath = join(cache, 'node-linux-x64.tar.xz'); await writeFile(archivePath, archive);
      binary = execFileSync('tar', ['-xJOf', archivePath, `node-v${nodeVersion}-linux-x64/bin/node`], { maxBuffer: 200 * 1024 * 1024 });
    }
    if (hash(binary) !== nodeHash) throw new Error('Downloaded Node checksum mismatch');
    await writeFile(binaryPath, binary);
  }
  if (hash(binary) !== nodeHash) throw new Error('Node runtime checksum mismatch');
  const licensePath = join(cache, 'NODE-LICENSE.txt');
  let license: Buffer;
  try { license = await readFile(licensePath); } catch { license = await download(`https://raw.githubusercontent.com/nodejs/node/v${nodeVersion}/LICENSE`); await writeFile(licensePath, license); }
  npm('run build', repo);
  const pkg = JSON.parse(await readFile(join(repo, 'package.json'), 'utf8'));
  if (!/^[0-9A-Za-z._-]+$/.test(pkg.version)) throw new Error('Unsafe package version');
  const output = join(repo, 'releases'); await mkdir(output, { recursive: true });
  const name = `codex-web-${pkg.version}`;
  const stage = await mkdtemp(join(repo, '.local', 'package-'));
  try {
    const portable = join(stage, `${name}-${platform}`), source = join(stage, `${name}-source`);
    assertFrozenCheckout(repo, sourceCommit);
    await mkdir(portable);
    const sourceEntries = await exportFrozenSource(repo, sourceCommit, source);
    const tracked = sourceEntries.map(entry => entry.path);
    for (const path of tracked) if (runtimeFiles.some(base => base !== 'dist' && (path === base || path.startsWith(base + '/'))) && runtimeAllowed(path)) await copy(join(source, path), join(portable, path));
    await copy(join(repo, 'dist'), join(portable, 'dist'), input => runtimeAllowed(relative(repo, input).split(sep).join('/')));
    npm('ci --omit=dev --no-bin-links --no-audit --no-fund', portable);
    // Runtime imports packages directly; npm's executable links are not needed.
    await rm(join(portable, 'node_modules', '.bin'), { recursive: true, force: true });
    await rm(join(portable,'node_modules','.package-lock.json'),{force:true});
    await mkdir(join(portable, 'runtime'));
    await writeFile(join(portable, 'runtime', executable), binary); await writeFile(join(portable, 'runtime', 'NODE-LICENSE.txt'), license);
    if (windows) {
      for (const [name, arg] of [['Start',''],['Stop','--stop'],['Status','--status']]) await writeFile(join(portable, name + '.cmd'), `@echo off\r\nsetlocal\r\ncd /d "%~dp0"\r\n"%~dp0runtime\\node.exe" --report-exclude-env --report-exclude-network "%~dp0scripts\\portable.ts" ${arg} %*\r\nset "codexExit=%errorlevel%"\r\n${name==='Start'?'if not "%codexExit%"=="0" pause':'pause'}\r\nexit /b %codexExit%\r\n`);
    }
    else {
      await chmod(join(portable, 'runtime', executable), 0o755);
      for (const [name,arg] of [['Start',''],['Stop','--stop'],['Status','--status']]) await writeFile(join(portable, name + '.sh'), `#!/usr/bin/env bash\nset -euo pipefail\ncd -- "$(dirname -- "\${BASH_SOURCE[0]}\")"\nexec ./runtime/node --report-exclude-env --report-exclude-network ./scripts/portable.ts ${arg} "$@"\n`, { mode: 0o755 });
    }
    if(windows)await writeFile(join(portable,'Update.cmd'),'@echo off\r\nsetlocal\r\n"%~dp0runtime\\node.exe" "%~dp0scripts\\update-portable.ts" %*\r\nexit /b %errorlevel%\r\n');
    else await writeFile(join(portable,'Update.sh'),'#!/usr/bin/env bash\nset -euo pipefail\ncd -- "$(dirname -- "${BASH_SOURCE[0]}")"\nexec ./runtime/node ./scripts/update-portable.ts "$@"\n',{mode:0o755});
    await copyPortableDocs(source,portable,tracked,sourceCommit);
    await writeFile(join(portable, 'THIRD-PARTY-NOTICES.txt'), 'Codex Web: MIT (docs/LICENSE)\nNode.js: runtime/NODE-LICENSE.txt\nDependency licenses and notices are retained in node_modules.\nCodex CLI is not included; use your own installation and account.\n');
    execFileSync(join(portable, 'runtime', executable), ['--input-type=module', '-e', "await import('./src/server/app.ts'); const {default: sharp} = await import('sharp'); await sharp({create:{width:1,height:1,channels:3,background:'white'}}).png().toBuffer(); console.log('Packaged backend and native image processing OK')"], { cwd: portable, stdio: 'inherit', windowsHide: true });

    const entries = await manifest(portable);
    const releaseManifest={schemaVersion:2,platform:`${process.platform}-x64`,sourceCommit,nodeVersion,nodeSha256:nodeHash,files:entries};
    await writeFile(join(portable,'manifest.json'),JSON.stringify({...releaseManifest,runtimeFingerprint:runtimeFingerprint(releaseManifest)},null,2));
    const update=join(stage,`${name}-${platform}-update`);await mkdir(update);
    for(const entry of entries)if(!environmentFile(entry.path))await copy(join(portable,entry.path),join(update,entry.path));
    await copy(join(portable,'manifest.json'),join(update,'manifest.json'));
    const archives = [`${name}-${platform}.${windows ? 'zip' : 'tar.gz'}`, `${name}-source.zip`,`${name}-${platform}-update.zip`];
    if (windows) zip(portable, join(stage, archives[0]));
    else execFileSync('tar', ['--owner=0', '--group=0', '-czf', join(stage, archives[0]), '-C', stage, basename(portable)], { stdio: 'inherit' });
    zip(source, join(stage, archives[1]));
    zip(update,join(stage,archives[2]));
    const receipt = await readFile(join(portable,'manifest.json'));
    const receiptEntry = {path:'manifest.json',size:receipt.length,sha256:hash(receipt)};
    for (const [index, directory, expected] of [
      [0, portable, [...entries,receiptEntry]],
      [1, source, sourceEntries],
      [2, update, [...entries.filter(entry=>!environmentFile(entry.path)),receiptEntry]],
    ] as const) {
      const audit = join(stage,'verified-'+index);
      await verifyArchive(join(stage,archives[index]),audit,basename(directory),expected);
      await rm(audit,{recursive:true,force:true});
    }
    assertFrozenCheckout(repo, sourceCommit);
    for (const archive of archives) await rename(join(stage, archive), join(output, archive));
    const sums = await Promise.all(archives.map(async path => `${hash(await readFile(join(output, path)))}  ${path}`));
    await writeFile(join(output, `${name}-${platform}-SHA256SUMS.txt`), sums.join('\n') + '\n');
    process.stdout.write(`Release artifacts:\n${archives.map(path => join(output, path)).join('\n')}\n`);
  } finally {
    if (dirname(stage) !== join(repo, '.local') || !basename(stage).startsWith('package-')) throw new Error('Unsafe build cleanup target');
    await rm(stage, { recursive: true, force: true });
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { console.error(error.message); process.exitCode = 1; });
