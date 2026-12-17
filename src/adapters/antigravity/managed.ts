import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import type { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import type { AdapterInput, HarnessDispatchQuota, NativeProjection } from '../../harness.ts';
import { writeNativeProjection } from '../native-projection.ts';
import { webAntigravityEnv } from './cli.ts';
import type { AgyWorker } from './index.ts';

export type AgyDeployment = { open: (input: AdapterInput, signal: AbortSignal) => Promise<AgyWorker> };

export class AgyUnavailable extends Error {}

const policyPath = '/etc/codex-web/harness-antigravity.json';

export async function installReviewHook(cwd:string,projection?:NativeProjection) {
  const dir=join(cwd,'.agents'), script=join(dir,'harness-review.mjs');
  await mkdir(dir,{mode:0o700});
  const body=await readFile(new URL('../../shared/agy-review-hook.mjs',import.meta.url));
  await writeFile(script,body,{flag:'wx',mode:0o400});
  const quote=(path:string)=>"'"+path.replaceAll("'","'\\''")+"'";
  const config=JSON.stringify({harness_review:{enabled:true,PreToolUse:[{matcher:'*',hooks:[
    {type:'command',command:quote(process.execPath)+' '+quote(script),timeout:3},
  ]}]}});
  await writeFile(join(dir,'hooks.json'),config,{flag:'wx',mode:0o400});
  if (projection) await writeNativeProjection(cwd,projection,'antigravity');
  return createHash('sha256').update(config).update('\0').update(body).digest('hex');
}

async function protectedPath(path: string) {
  if (!isAbsolute(path) || await realpath(path) !== path) throw new Error('The managed path is not canonical.');
  for (let current = path; ; current = dirname(current)) {
    const stat = await lstat(current);
    if (stat.uid !== 0 || (stat.mode & 0o022) !== 0 || (current === path ? !stat.isFile() : !stat.isDirectory())) throw new Error('The managed path is writable outside root.');
    if (current === dirname(current)) return;
  }
}

async function digest(path: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function receipt(stream: Readable, signal: AbortSignal) {
  signal.throwIfAborted();
  const abort = () => stream.destroy();
  signal.addEventListener('abort', abort, { once: true });
  try {
    let text = '';
    for await (const chunk of stream) {
      text += chunk.toString('utf8');
      if (text.length > 8192) throw new Error('Invalid managed ACP attestation.');
    }
    return JSON.parse(text);
  } finally { signal.removeEventListener('abort', abort); }
}

const unavailable=()=>new AgyUnavailable('Automatic Antigravity execution requires a verified enterprise login and enforced isolation. Personal plans are ineligible for automatic dispatch.');

async function managedPolicy() {
  if (process.platform !== 'linux' || !process.getuid || process.getuid() === 0) throw unavailable();
  try {
    await protectedPath(policyPath);
    if ((await lstat(policyPath)).size>8192) throw unavailable();
    const policy=JSON.parse(await readFile(policyPath,'utf8'));
    if (typeof policy.launcher!=='string' || typeof policy.sha256!=='string' || !/^[a-f0-9]{64}$/.test(policy.sha256)
      || typeof policy.principal!=='string' || !policy.principal || !['oauth-business','agent-platform'].includes(policy.identity)) throw unavailable();
    await protectedPath(policy.launcher);
    if (await digest(policy.launcher)!==policy.sha256) throw unavailable();
    return policy as {launcher:string;sha256:string;principal:string;identity:string};
  } catch {throw unavailable();}
}

function managedAccount(policy:{identity:string;principal:string}) {
  return createHash('sha256').update(JSON.stringify(['antigravity',policy.identity,policy.principal])).digest('hex');
}

export async function managedAgyDispatchQuota():Promise<HarnessDispatchQuota> {
  const policy=await managedPolicy().catch(()=>undefined);
  return {quota:'unknown',...(policy&&{account:managedAccount(policy)})};
}

export function managedAntigravity(): AgyDeployment {
  return {
    async open(input, signal) {
      const policy=await managedPolicy();
      const dispatch=input.run.manifest.dispatch as HarnessDispatchQuota|undefined;
      if (dispatch?.account && dispatch.account!==managedAccount(policy)) {
        throw new AgyUnavailable('The managed Antigravity account changed after the run was admitted.');
      }
      signal.throwIfAborted();
      const root = await mkdtemp(join(tmpdir(), 'codex-web-agy-'));
      const cwd = join(root, 'review');
      try {
        await mkdir(cwd, { mode: 0o700 });
        const preToolUseSha256=await installReviewHook(cwd,input.projection);
        signal.throwIfAborted();
        const nonce = randomUUID();
        // The root-provisioned launcher supervises the official ACP worker. Its private fd 3
        // supplies live native identity/policy evidence and is never passed to the worker.
        const child = spawn(policy.launcher, ['--nonce', nonce, '--cwd', cwd, '--pre-tool-use-sha256',preToolUseSha256,'--deadline-ms', '300000', '--', 'agy', 'acp', '--sandbox',
          '--disable-telemetry', '--include-default-customizations=false', ...(input.gateway ? ['--process-per-session'] : []),
        ], { cwd, env: { PATH: '/usr/bin:/bin', ...webAntigravityEnv }, stdio: ['pipe', 'pipe', 'pipe', 'pipe'], detached: true, shell: false });
        const proof = receipt(child.stdio[3] as Readable, signal).catch(() => undefined);
        let exited = false;
        const closed = once(child, 'close').then(() => { exited = true; }, () => { exited = true; });
        return {
          child,
          cwd,
          async authorize() {
            const evidence = await proof;
            if (!evidence || evidence.version !== 1 || evidence.nonce !== nonce || evidence.cwd !== cwd
              || evidence.identity !== policy.identity || evidence.principal !== policy.principal || evidence.nativeProtocol !== 'agy acp'
              || evidence.preToolUseSha256!==preToolUseSha256 || evidence.gatewayOnly!==true
              || evidence.readOnly !== true || evidence.isolated !== true || evidence.noFallback !== true || evidence.bounded !== true) throw unavailable();
            return evidence;
          },
          async stop() {
            child.stdin.end();
            await Promise.race([closed, delay(2000, undefined, { ref: false })]);
            if (child.pid) {
              try { process.kill(-child.pid, 'SIGKILL'); }
              catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return false; }
              await Promise.race([closed, delay(1000, undefined, { ref: false })]);
              try { process.kill(-child.pid, 0); return false; }
              catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return false; }
            }
            if (!exited) return false;
            await rm(root, { recursive: true, force: true, maxRetries: 3 });
            return true;
          },
        };
      } catch (error) {
        await rm(root, { recursive: true, force: true, maxRetries: 3 });
        throw error;
      }
    },
  };
}
