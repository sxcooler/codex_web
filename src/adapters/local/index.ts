import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import {validHarnessScriptChecks,type AdapterInput,type AgentExecutor,type HarnessScriptCheck} from '../../harness.ts';
import { dockerExecutable, runCommand } from '../process.ts';
import { verifyInCodexSandbox } from './sandbox.ts';
import {containerScript,npmArguments,type ScriptResult} from './scripts.ts';

const git = process.platform === 'win32' ? join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'cmd', 'git.exe') : '/usr/bin/git';

async function verifyInputs(input: AdapterInput, signal: AbortSignal) {
  if (!input.gateway || typeof input.run.manifest.inputs !== 'object' || input.run.manifest.inputs === null) return 0;
  const url = new URL(input.gateway.url);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/mcp' || url.username || url.password || url.search || url.hash) throw new Error('Invalid local verification gateway.');
  const entries = Object.entries(input.run.manifest.inputs);
  for (const [index, [id, digest]] of entries.entries()) {
    const response = await fetch(url, { method: 'POST', signal, redirect: 'error', headers: {
      'Content-Type': 'application/json', Authorization: `Bearer ${input.gateway.token}`,
    }, body: JSON.stringify({ jsonrpc: '2.0', id: index, method: 'tools/call', params: { name: 'artifact_read', arguments: { id } } }) });
    if (!response.ok) throw new Error('Frozen verification input could not be read.');
    const body = await response.json() as any;
    const text = body.result?.content?.[0]?.text;
    if (body.id !== index || body.result?.isError || typeof text !== 'string' || createHash('sha256').update(text).digest('hex') !== digest) {
      throw new Error('Frozen verification input did not match its recorded digest.');
    }
  }
  return entries.length;
}

type Config = {executable?:string;args?:string[];image?:string;sandboxExecutable?:string;timeoutMs?:number};
const priorities = {succeeded:0,blocked:1,failed:2,unknown:3};

async function runScript(config:Config,cwd:string,check:HarnessScriptCheck,signal:AbortSignal,beforeSpawn?:()=>void):Promise<ScriptResult> {
  const native = ():Promise<ScriptResult> => config.sandboxExecutable ? verifyInCodexSandbox(config.sandboxExecutable,cwd,signal,check,beforeSpawn)
    : Promise.resolve({status:'blocked',environment:'not started',error:'A verified native sandbox or pinned verification container image is required.'} as const);
  const image=config.image;
  if (!image || !/^sha256:[a-f0-9]{64}$/.test(image) || /[",\r\n]/.test(cwd)) return native();

  const executable=config.executable??dockerExecutable,prefix=config.args??[],name=`codex-web-test-${randomUUID()}`;
  const argumentsForCheck = check==='test'?['--entrypoint=npm',image,...npmArguments(check)]
    : ['--tmpfs=/build:rw,exec,nosuid,nodev,size=512m,uid=65534,gid=65534,mode=0700',
      '--entrypoint=node',image,'-e',containerScript,'--',...npmArguments(check)];
  const result=await runCommand(executable,[...prefix,'run','--rm','--name',name,'--pull=never','--init','--no-healthcheck',
    '--network=none','--read-only','--cap-drop=ALL','--security-opt=no-new-privileges','--ipc=none',
    '--user=65534:65534','--pids-limit=128','--memory=2g','--cpus=2','--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=256m,mode=1777',
    '--env=HOME=/tmp','--mount',`type=bind,src=${cwd},dst=/workspace,readonly`,'--workdir=/workspace',...argumentsForCheck,
  ],{signal,beforeSpawn});
  const details={environment:'container' as const,exitCode:result.code,output:result.output};
  if (result.interrupted) {
    const cleanup=await runCommand(executable,[...prefix,'rm','--force',name],{signal:AbortSignal.timeout(10_000)});
    const stopped=cleanup.code===0||/No such container/i.test(cleanup.output);
    return {...details,status:stopped?'failed':'unknown',error:stopped?'The project check was cancelled or timed out.':'The isolated verification process could not be confirmed stopped.'};
  }
  if (result.missing || result.code===125) {
    if (config.sandboxExecutable) {
      const fallback=await native();
      return {...fallback,output:[`Container unavailable (exit ${result.code??'unavailable'}).`,result.output,fallback.output].filter(Boolean).join('\n')};
    }
    return {...details,status:'blocked',error:'The isolated verification image or container engine is unavailable.'};
  }
  if (result.code!==0) return {...details,status:'failed',error:`Project verification failed with code ${result.code??'unknown'}.`};
  return {...details,status:'succeeded'};
}

export function createLocalRunner(config: Config = {}): AgentExecutor {
  const execute:AgentExecutor=async input => {
    if (input.run.step !== 'verify') return { status: 'blocked', error: 'LocalRunner is reserved for verification.' };
    const cwd = await realpath(input.cwd).catch(() => undefined);
    if (!cwd) return { status: 'blocked', error: 'The verification worktree is unavailable.' };
    const timeout = AbortSignal.any([input.signal, AbortSignal.timeout(config.timeoutMs ?? 5 * 60_000)]);
    const base = input.run.manifest.baseCommit;
    const revision = typeof base === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base) ? base : 'HEAD';
    const filters = await runCommand(git, ['config', '--name-only', '--get-regexp', '^filter\..*\.(clean|process)$'], { cwd, signal: timeout });
    if (filters.interrupted || timeout.aborted) return { status: 'failed', error: 'Local verification was cancelled or timed out.' };
    const filterKeys = filters.code === 0 ? filters.output.split(/\r?\n/) : [];
    if (![0, 1].includes(filters.code ?? -1) || filters.output.length >= 24_000 || filterKeys.some(key => !/^filter\.[a-zA-Z0-9_.-]+\.(clean|process)$/.test(key))) {
      return { status: 'blocked', error: 'The host Git diff is unavailable or could run a configured external clean filter.' };
    }
    const disableFilters = [...new Set(filterKeys.map(key => key.slice(0, key.lastIndexOf('.'))))]
      .flatMap(key => ['-c', `${key}.clean=`, '-c', `${key}.process=`, '-c', `${key}.required=false`]);
    const diff = await runCommand(git, [...disableFilters, '-c', 'core.fsmonitor=false', '--no-pager', 'diff', '--no-ext-diff', '--no-textconv', '--check', revision, '--'], { cwd, signal: timeout });
    let evidence = diff.code === 0 ? `git diff --check ${revision} passed for tracked changes.` : `git diff --check ${revision} failed.\n${diff.output}`.trim();
    if (diff.interrupted || timeout.aborted) return { status: 'failed', error: 'Local verification was cancelled or timed out.', output: evidence };
    if (diff.code !== 0) return { status: diff.missing ? 'blocked' : 'failed', error: 'Git could not validate the tracked diff.', output: evidence };
    try {
      const count = await verifyInputs(input, timeout);
      if (count) evidence += `\nVerified ${count} frozen handoff artifact digests.`;
    } catch {
      return { status: 'failed', error: 'Local verification could not confirm its frozen handoff artifacts.', output: evidence };
    }
    input.onProgress?.();

    const scriptChecks=input.run.manifest.scriptChecks??input.task.template?.scriptChecks??['test'];
    if (!validHarnessScriptChecks(scriptChecks)) return {status:'blocked',error:'The frozen verification script checks are invalid.',output:evidence};
    const manifest = join(cwd, 'package.json');
    let scripts: Record<string,unknown> | undefined;
    try {
      const info = await lstat(manifest);
      if (info.isFile()&&info.size<=1024*1024) scripts=JSON.parse(await readFile(manifest,'utf8')).scripts;
    } catch { /* Each declared check gets an explicit unavailable entry. */ }
    let status:ScriptResult['status']='succeeded',error:string|undefined;
    const blocked=(reason:string):ScriptResult=>({status:'blocked',environment:'not started',error:reason});
    for (const check of scriptChecks) {
      const script=scripts&&Object.hasOwn(scripts,check)?scripts[check]:undefined;
      const result:ScriptResult=typeof script!=='string'||!script.trim()?blocked(`The project does not declare a fixed npm ${check} entry point.`)
        : timeout.aborted||status==='unknown'?blocked('A previous check timed out, was cancelled, or has an unconfirmed stop.')
        : await runScript(config,cwd,check,timeout,input.beforeDispatch);
      if (priorities[result.status]>priorities[status]) {status=result.status;error=result.error;}
      const diagnostics = result.output && result.output.length>7000 ? '…\n'+result.output.slice(-7000) : result.output;
      evidence += '\n'+[`npm ${npmArguments(check).join(' ')} [${result.environment}] ${result.status} (exit ${result.exitCode??'unavailable'})`,
        result.error,diagnostics].filter(Boolean).join('\n');
      if (result.environment!=='not started') input.onProgress?.();
    }
    return {status,error,output:evidence};
  };
  return Object.assign(execute,{recordsDispatch:true as const});
}
