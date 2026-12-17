import type { Runtime } from './codex/runtime.ts';
import type { AgentExecutor, HarnessRun } from '../harness.ts';
import { createAntigravityExecutor } from './antigravity/index.ts';
import { managedAntigravity,managedAgyDispatchQuota } from './antigravity/managed.ts';
import { createCodexExecutor, inspectRecoveredCodex,codexDispatchQuota } from './codex/index.ts';
import { createLocalRunner } from './local/index.ts';

export function inspectRun(executors:Record<'codex'|'antigravity'|'local',AgentExecutor>,run:HarnessRun,signal:AbortSignal) {
  if(run.adapter==='human')return;
  return executors[run.adapter]?.inspectRun?.(run,signal);
}

export function createExecutors(runtime: Runtime|undefined): Record<'codex' | 'antigravity' | 'local', AgentExecutor> {
  const local:AgentExecutor=input=>createLocalRunner({image:process.env.CODEX_WEB_HARNESS_TEST_IMAGE,sandboxExecutable:runtime?.modelInfo().executable})(input);
  return {
    codex:runtime?Object.assign(createCodexExecutor(runtime),{quota:()=>codexDispatchQuota(runtime),inspectRun:(run:HarnessRun,signal:AbortSignal)=>
      run.binding&&typeof run.manifest.executionCwd==='string'?inspectRecoveredCodex(runtime,run.binding,run.manifest.executionCwd,signal):undefined})
      :Object.assign(async()=>({status:'blocked' as const,error:'The selected Codex executor is unavailable.'}),{recordsDispatch:true as const}),
    antigravity:Object.assign(createAntigravityExecutor(managedAntigravity()),{quota:managedAgyDispatchQuota}),
    local: Object.assign(local,{recordsDispatch:true as const}),
  };
}
