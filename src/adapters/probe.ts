import {harnessAgentCapabilities} from '../harness.ts';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {childEnvironment} from '../shared/process-environment.ts';
import type {Runtime} from './codex/runtime.ts';
import {resolveAntigravityCli} from './antigravity/cli.ts';

const execute=promisify(execFile);
const methods=['newSession','readOnlyReview','steer','cancel','interactiveApproval','inspect','gateway'] as const;
type Method=typeof methods[number];
type Capability='supported'|'unsupported'|'unknown';
type Capabilities=Record<Method,Capability>;
async function version(executable:string,env=childEnvironment()) {
  try {
    const {stdout}=await execute(executable,['--version'],{cwd:import.meta.dirname,env,windowsHide:true,timeout:3000,maxBuffer:4096});
    // Git for Windows includes its distribution revision (e.g. 2.55.0.windows.3).
    if(executable==='git')return /^git version (\d+(?:\.\d+)+\S*)/.exec(stdout.trim())?.[1]??null;
    return /(?:^|\s)v?(\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?)(?:\s|$)/.exec(stdout)?.[1]??null;
  } catch { return null; }
}

// Version discovery alone cannot establish the identity or policy of a future worker.
export async function probeAdapters(runtime:Runtime|undefined,antigravityProxyFile?:string) {
  const checkedAt=new Date().toISOString();
  const agyVersion=resolveAntigravityCli(antigravityProxyFile).then(cli=>cli?version(cli.file,cli.env):null,()=>null);
  const [codex,agy,git]=await Promise.all([runtime?version(runtime.modelInfo().executable):null,agyVersion,version('git')]);
  const pinnedImage=/^sha256:[a-f0-9]{64}$/.test(process.env.CODEX_WEB_HARNESS_TEST_IMAGE??'');
  const info=(id:string,installedVersion:string|null,admission:string,claims:Partial<Capabilities>)=>({
    id,checkedAt,version:installedVersion,admission:installedVersion?admission:'binary_unavailable',
    capabilities:Object.fromEntries(methods.map(key=>[key,installedVersion?(claims[key]??'unsupported'):'unknown'])),
  });
  return [
    {...info('codex',codex,'native_checks_at_dispatch',{newSession:'supported',readOnlyReview:'supported',cancel:'supported',interactiveApproval:'supported',inspect:'supported',gateway:'supported'}),steps:codex?harnessAgentCapabilities.codex.steps:[]},
    {...info('antigravity',agy,process.platform==='linux'?'managed_identity_required':'policy_unavailable',
      {newSession:'unknown',readOnlyReview:'unknown',cancel:'unknown',gateway:'unknown'}),steps:agy&&process.platform==='linux'?harnessAgentCapabilities.antigravity.steps:[]},
    {...info('local',git,'sandbox_checked_at_dispatch',{cancel:'supported'}),steps:git&&(codex||pinnedImage)?['verify']:[],
      verification:{nativeSandboxCandidate:!!codex,pinnedImage}},
  ];
}
