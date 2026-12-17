import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import type { HarnessScriptCheck } from '../../harness.ts';
import { runCommand } from '../process.ts';
import {npmArguments,npmWorkspace,type ScriptResult} from './scripts.ts';

async function npmCli(node: string) {
  const install = dirname(node);
  for (const candidate of [join(install, 'node_modules', 'npm', 'bin', 'npm-cli.js'), join(install, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'), '/usr/share/nodejs/npm/bin/npm-cli.js']) {
    try { return await realpath(candidate); } catch { /* Check the next installed tool location. */ }
  }
}

const verificationScript = npmWorkspace + String.raw`
const fs = require('node:fs');
const net = require('node:net');
const cp = require('node:child_process');
const [marker, port, plan, npm, cwd, scratch, ...args] = process.argv.slice(1);
function denied(operation) {
  try { operation(); return false; } catch (error) { return ['EPERM', 'EACCES', 'ENOENT', 'EROFS'].includes(error.code); }
}
async function main() {
  if (!denied(() => fs.readFileSync(marker)) || !denied(() => fs.appendFileSync(marker, 'changed'))) throw Error('Native sandbox allowed an outside filesystem canary.');
  if (!await new Promise(resolve => {
    const socket = net.connect({host:'127.0.0.1',port:Number(port)});
    socket.once('error', () => resolve(true));
    socket.once('connect', () => { socket.destroy(); resolve(false); });
    socket.setTimeout(800, () => { socket.destroy(); resolve(false); });
  })) throw Error('Native sandbox did not confirm the network restriction.');
  fs.accessSync(require('node:path').join(cwd, 'package.json'), fs.constants.R_OK);
  const workdir = args[0] === 'test' ? cwd : buildWorkspace(cwd, scratch);
  const result = cp.spawnSync(process.execPath, [npm, ...args], { cwd:workdir, stdio: 'inherit', shell: false,
    env: {HOME:scratch,TEMP:scratch,TMP:scratch,TMPDIR:scratch,PATH:require('node:path').dirname(process.execPath),
      ...(process.env.SystemRoot ? { SystemRoot:process.env.SystemRoot,ComSpec:require('node:path').join(process.env.SystemRoot,'System32','cmd.exe'), USERPROFILE:scratch } : {}),
      NODE_OPTIONS:'--preserve-symlinks --preserve-symlinks-main', npm_config_cache:require('node:path').join(scratch,'npm-cache'),
      npm_config_userconfig:require('node:path').join(scratch,'npmrc'), npm_config_audit:'false', npm_config_fund:'false', npm_config_offline:'true' },
  });
  console.log(plan + ':' + (result.status ?? 'error'));
  if (result.error) console.error('The installed npm could not start inside the sandbox.');
  process.exitCode = result.status ?? 1;
}
main().catch(error => { console.error(error.message); process.exitCode = 90; });
`;

export async function verifyInCodexSandbox(executable: string, cwd: string, signal: AbortSignal, check:HarnessScriptCheck='test',beforeSpawn?:()=>void): Promise<ScriptResult> {
  const details={environment:'native sandbox' as const};
  if (executable === 'codex' && process.platform !== 'win32') {
    for (const directory of (process.env.PATH ?? '').split(delimiter).filter(isAbsolute)) {
      try { executable = await realpath(join(directory, 'codex')); break; } catch { /* Check the next host path. */ }
    }
  }
  if (!isAbsolute(executable) || !['win32', 'linux', 'darwin'].includes(process.platform)) return {...details,status:'blocked',error:'An absolute native Codex sandbox executable is unavailable.'};
  const node = await realpath(process.execPath);
  const npm = await npmCli(node);
  if (!npm) return {...details,status:'blocked',error:'A trusted npm installation for the local Node runtime was not found.'};
  const root = await mkdtemp(join(tmpdir(), 'codex-web-verify-'));
  const scratch = join(root, 'scratch');
  const outside = join(root, 'outside-canary');
  const server = createServer(socket => socket.destroy());
  try {
    await mkdir(scratch, { mode: 0o700 });
    await writeFile(outside, 'synthetic sandbox boundary canary');
    const fsPolicy = new Map([[':root', 'none'], [':minimal', 'read'], [cwd, 'read'], [dirname(node), 'read'], [dirname(dirname(npm)), 'read'], [scratch, 'write']]);
    const config = ['[permissions.codex-web-check.filesystem]', ...Array.from(fsPolicy, ([path, mode]) => `${JSON.stringify(path)} = ${JSON.stringify(mode)}`),
      '[permissions.codex-web-check.network]', 'enabled = false', ...(process.platform === 'win32' ? ['[windows]', 'sandbox = "mxc"'] : []),
    ].join('\n');
    await writeFile(join(root, 'config.toml'), config);
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    if (!address || typeof address === 'string') return {...details,status:'blocked',error:'A local sandbox canary could not be opened.'};
    const nonce = randomUUID();
    const result = await runCommand(executable, ['sandbox', '-C', scratch, '-P', 'codex-web-check', '--include-managed-config', '--', node, '-e', verificationScript,
      outside, String(address.port), nonce, npm, cwd, scratch, ...npmArguments(check),
    ], { signal, cwd: scratch, env: { CODEX_HOME: root, ...(process.platform === 'win32' ? { LOCALAPPDATA: scratch, TEMP: scratch, TMP: scratch } : {}) }, tree: true,beforeSpawn });
    const lines = result.output.split(/\r?\n/);
    const receipt = lines.findLast(line => line.startsWith(`${nonce}:`));
    const output = [...(receipt ? ['Native sandbox filesystem and network canaries passed.'] : []), ...lines.filter(line => !line.startsWith(`${nonce}:`))].join('\n').trim();
    if (result.interrupted) return {...details,status:'unknown',error:'The native sandbox timed out or was cancelled before a cleanup receipt.',output};
    if (!receipt) return {...details,status:'blocked',error:'Codex could not establish or verify the local sandbox or prepare the isolated verification workspace.',output};
    if (receipt === `${nonce}:error`) return {...details,status:'blocked',error:'The verified sandbox could not launch the local npm entry point.',output};
    const exitCode=Number(receipt.split(':').at(-1));
    if (result.code!==0 || exitCode!==0) return {...details,status:'failed',error:`Project verification failed with code ${exitCode}.`,exitCode,output};
    return {...details,status:'succeeded',exitCode,output};
  } finally {
    server.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}
