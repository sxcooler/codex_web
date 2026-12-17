import { setTimeout as delay } from 'node:timers/promises';
import {createHash} from 'node:crypto';
import {realpath} from 'node:fs/promises';
import {checkedContent} from '../../shared/knowledge.ts';
import type { Runtime } from './runtime.ts';
import type { AgentExecutor, Binding, HarnessDispatchQuota, RunResult } from '../../harness.ts';
import { writeNativeProjection } from '../native-projection.ts';

const terminal = new Set(['completed', 'failed', 'interrupted']);

function supportsEffort(model: {supportedReasoningEfforts?:unknown}, effort:string): boolean {
  const options=model.supportedReasoningEfforts;
  return Array.isArray(options) && options.some(value => typeof value === 'string' ? value===effort : value?.reasoningEffort===effort);
}

async function codexScope(runtime:Runtime) {
  try {
    const [home,account]=await Promise.all([runtime.configurationHome(),runtime.accountIdentity()]);
    if (home && account.quotaAccountId) return createHash('sha256').update(await realpath(home)).update('\0').update(account.identity).digest('hex');
  } catch { /* An unverified identity can be observed within its original connection only. */ }
  return undefined;
}

export async function codexDispatchQuota(runtime:Runtime):Promise<HarnessDispatchQuota> {
  const identity=await runtime.accountIdentity();
  const usage=await runtime.readAccountUsage().catch(()=>undefined);
  const current=await runtime.accountIdentity();
  if (identity.identity!==current.identity) return {quota:'exhausted',retryAt:Date.now()+1000};
  const account=current.quotaAccountId && createHash('sha256').update('codex\0'+current.quotaAccountId).digest('hex');
  const admission={...(account&&{account}),identity:current.identity};
  if (!usage || (typeof usage.accountId==='string' && current.quotaAccountId
    && createHash('sha256').update(usage.accountId).digest('hex')!==current.quotaAccountId)) {
    return {...admission,quota:'unknown'};
  }
  const bucket=usage.rateLimits??usage.rateLimitsByLimitId?.codex;
  const windows=[bucket?.primary,bucket?.secondary].filter(window=>Number.isFinite(window?.usedPercent));
  const depleted=windows.filter(window=>window.usedPercent>=100);
  if (!depleted.length) return {...admission,quota:windows.length?'available':'unknown'};
  const reset=depleted.map(window=>Number.isSafeInteger(window?.resetsAt)?window.resetsAt*1000:0)
    .filter(time=>time>Date.now());
  return {...admission,quota:'exhausted',...(reset.length&&{retryAt:Math.max(...reset)})};
}

export async function inspectRecoveredCodex(runtime:Runtime,binding:Binding,cwd:string,signal:AbortSignal) {
  if (!binding.scope || !binding.turnId || await codexScope(runtime)!==binding.scope || signal.aborted) return;
  const header=await runtime.threadHeaderRead(binding.nativeSessionId,5000);
  if (header.cwd!==cwd||header.id!==binding.nativeSessionId) return;
  let confirmedActive=false;
  const result=await inspectCodexRun(runtime,{...binding,epoch:undefined},signal,()=>{confirmedActive=true;});
  if(signal.aborted||await codexScope(runtime)!==binding.scope)return;
  return result??(confirmedActive?{status:'observing' as const}:undefined);
}

export async function readBoundConversation(runtime:Runtime,binding:Binding,cwd:string,childId?:string){
  const unavailable={reason:'The current native account or workspace could not verify this conversation.'};
  if(!binding.scope||!binding.turnId||await codexScope(runtime)!==binding.scope)return unavailable;
  try{
    const id=binding.nativeSessionId;
    const snapshot=await runtime.snapshot(id,{window:false,signal:AbortSignal.timeout(8000)});
    if(snapshot.syncConflict||snapshot.thread.id!==id||snapshot.thread.cwd!==cwd)return unavailable;
    const turn=snapshot.thread.turns?.find((entry:any)=>entry.id===binding.turnId);
    if(!Array.isArray(turn?.items))return unavailable;
    if(childId){
      if(!turn.items.some((item:any)=>(item.type==='subAgentActivity'&&item.agentThreadId===childId)||
        (item.type==='collabAgentToolCall'&&item.tool==='spawnAgent'&&item.senderThreadId===id&&item.receiverThreadIds?.includes(childId))))return unavailable;
      const child=await runtime.threadHeaderRead(childId,5000);
      if(child.id!==childId||child.cwd!==cwd||await codexScope(runtime)!==binding.scope)return unavailable;
      return {conversationUrl:'/sessions/'+encodeURIComponent(childId),reason:'The native child thread is verified. No individual child turn receipt was captured.'};
    }
    if(await codexScope(runtime)!==binding.scope)return unavailable;
    const messages:{id:string;role:'user'|'agent';text:string}[]=[];
    for(const item of turn.items){
      const role=item.type==='agentMessage'?'agent':item.type==='userMessage'?'user':undefined;
      if(!role)continue;
      const text=role==='agent'?item.text:Array.isArray(item.content)?item.content.filter((part:any)=>part.type==='text'&&typeof part.text==='string').map((part:any)=>part.text).join('\n'):'';
      if(typeof text!=='string'||!text.trim())continue;
      try{checkedContent(text,1024*1024);messages.push({id:item.id,role,text:text.slice(0,4096)});}
      catch{messages.push({id:item.id,role,text:'[Content withheld by the artifact policy]'});}
    }
    return {conversationUrl:'/sessions/'+encodeURIComponent(id),messages:messages.slice(-20)};
  }catch{return unavailable;}
}

export async function inspectCodexRun(runtime: Runtime, binding: Binding, signal?: AbortSignal,confirmedActive?:()=>void): Promise<RunResult | undefined> {
  const snapshot = await runtime.snapshot(binding.nativeSessionId, { window: false, signal });
  if (snapshot.thread.id !== binding.nativeSessionId || snapshot.syncConflict || (binding.epoch && snapshot.epoch !== binding.epoch)) {
    return { status: 'unknown', error: 'Codex thread or runtime identity changed; verify the bound turn in its native session.' };
  }
  const turn = snapshot.thread.turns.find((entry: any) => entry.id === binding.turnId);
  if (!terminal.has(turn?.status)) {
    if (snapshot.phase === 'UNKNOWN' || snapshot.phase === 'ERROR' || (snapshot.activeTurnId && snapshot.activeTurnId !== binding.turnId)) {
      return { status: 'unknown', error: 'Codex could not confirm the bound turn; verify its native session before retrying.' };
    }
    if(turn?.status==='inProgress'&&turn.id===binding.turnId)confirmedActive?.();
    return undefined;
  }
  if (!Array.isArray(turn.items)) return { status: 'unknown', error: 'Codex did not return the bound turn items.' };
  const messages = turn.items.filter((item: any) => item.type === 'agentMessage' && typeof item.text === 'string');
  const children=new Map<string,string|undefined>();
  const remember=(id:unknown,status:unknown)=>{
    if (typeof id==='string' && /^[a-zA-Z0-9-]{1,128}$/.test(id) && id!==binding.nativeSessionId && children.size<128) {
      children.set(id,typeof status==='string' && /^[a-zA-Z]{1,24}$/.test(status)?status:children.get(id));
    }
  };
  for (const item of turn.items) {
    if (item.type==='subAgentActivity') remember(item.agentThreadId,item.kind);
    if (item.type==='collabAgentToolCall' && item.senderThreadId===binding.nativeSessionId && Array.isArray(item.receiverThreadIds)) {
      for (const id of item.receiverThreadIds) if (item.tool==='spawnAgent' || children.has(id)) remember(id,item.agentsStates?.[id]?.status);
    }
  }
  const topology=children.size?{subagents:[...children].map(([nativeSessionId,status])=>({nativeSessionId,status}))}:{};
  const final = messages.filter((item: any) => item.phase === 'final_answer');
  const output = (final.length ? final : messages.filter((item: any) => item.phase !== 'commentary')).map((item: any) => item.text).join('\n').trim();
  if (turn.status === 'completed' && output) return { status: 'succeeded', output,...topology };
  const error = turn.status === 'completed' ? 'Codex completed the bound turn without a final answer.' : `Codex turn ${turn.status}.`;
  return { status: 'failed', error, ...(output ? { output } : {}),...topology };
}

export function createCodexExecutor(runtime: Runtime): AgentExecutor {
  const execute:AgentExecutor=async input => {
    const saved=input.run.binding;
    const recovering=!!saved&&input.run.manifest.dispatchPhase==='bound_not_sent'&&!saved.turnId;
    if (saved&&!recovering) return { status: 'unknown', error: 'A Codex turn may have been sent; inspect the binding before retrying.' };
    const unsent=():RunResult=>({status:'blocked',error:'The saved Codex thread was not sent a prompt and could not be safely reused.'});
    if (input.signal.aborted) return { status: 'blocked', error: 'Codex dispatch was cancelled before opening a session.' };
    const {model:runModel,effort:runEffort}=input.run.manifest;
    const model=typeof runModel==='string'?runModel:undefined;
    const effort=typeof runEffort==='string'?runEffort:undefined;
    const settings={...(model&&{model}),...(effort&&{effort})};
    const readOnly=input.run.step!=='implement';
    let catalog: {model:string;supportedReasoningEfforts?:unknown}[] = [];
    if (model || effort) {
      try { catalog=(await runtime.models()).data; }
      catch { return { status:'blocked', error:'Codex could not verify the native model catalog for this override.' }; }
      const candidates=model ? catalog.filter(entry=>entry.model===model) : catalog;
      if (model && !candidates.length) return { status:'blocked', error:'The selected Codex model is unavailable in the native catalog.' };
      if (effort && !candidates.some(entry=>supportsEffort(entry,effort))) {
        return { status:'blocked', error:'The selected Codex reasoning effort is unavailable for this model.' };
      }
      if (input.signal.aborted) return { status:'blocked', error:'Codex dispatch was cancelled before opening a session.' };
    }
    let binding: Binding | undefined;
    let sent = false;
    const progress = (event: { threadId: string; kind: string; patch: { turn?: { id: string }; item?: { turnId: string; completed: boolean } } }) => {
      if (binding?.turnId && event.threadId === binding.nativeSessionId && (event.patch.item?.completed && event.patch.item.turnId === binding.turnId || event.patch.turn?.id === binding.turnId && event.kind === 'turn')) input.onProgress?.();
    };
    runtime.on('change', progress);
    try {
      await input.beforePrompt?.();
      const projection = input.projection;
      if (projection && readOnly) await writeNativeProjection(input.cwd,projection,'codex');
      const developerInstructions = projection?.managedRules.map(rule=>rule.text).join('\n\n');
      const context={gateway:input.gateway,readOnly,developerInstructions,
        skills:readOnly?projection?.skills:projection?.skills.filter(skill=>skill.scope==='project')};
      if (recovering && (!saved.scope || await codexScope(runtime)!==saved.scope)) return unsent();
      const created = recovering ? await runtime.resumeEmptyHarness(saved.nativeSessionId,input.cwd,settings,context,input.signal)
        : await runtime.create({cwd:input.cwd,clientRequestId:`${input.run.id}:thread`,
          ...(readOnly?{}:{permissionMode:'ask' as const}),...settings},undefined,context);
      const scope=await codexScope(runtime);
      if (recovering && (scope!==saved.scope || created.threadId!==saved.nativeSessionId)) return unsent();
      binding = { nativeSessionId: created.threadId, epoch: created.epoch, ...(scope?{scope}:{}) };
      input.onBinding(binding);
      if ((model && model!==created.model)
          || (effort && (effort!==created.reasoningEffort
            || !catalog.some(entry=>entry.model===created.model && supportsEffort(entry,effort))))) {
        return {status:'blocked',error:'Codex did not confirm the selected model or reasoning effort before sending the prompt.'};
      }
      if (input.signal.aborted) return { status: 'blocked', error: 'Codex dispatch was cancelled before sending the prompt.' };
      await input.beforePrompt?.();
      const dispatch=input.run.manifest.dispatch as HarnessDispatchQuota|undefined;
      if (input.signal.aborted) return { status: 'blocked', error: 'Codex dispatch was cancelled before sending the prompt.' };
      const accepted = await runtime.send(binding.nativeSessionId, {
        text: input.prompt, clientRequestId: `${input.run.id}:turn`,...settings,
      }, input.signal,{identity:dispatch?.identity,beforeDispatch:()=>{input.beforeDispatch?.();sent=true;}});
      if (accepted.threadId !== binding.nativeSessionId || typeof accepted.turnId !== 'string' || !accepted.turnId) {
        return { status: 'unknown', error: 'Codex did not confirm the exact turn receipt.' };
      }
      binding = { ...binding, turnId: accepted.turnId };
      input.onBinding(binding);
      while (!input.signal.aborted) {
        const result = await inspectCodexRun(runtime, binding, input.signal);
        if (result) return result;
        await delay(500, undefined, { signal: input.signal });
      }
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (recovering && !sent) return unsent();
      if (code==='RUNTIME_HARNESS_CAPABILITY_UNVERIFIED') {
        return {status:'blocked',error:input.signal.aborted
          ? 'Codex dispatch was cancelled before sending the prompt.'
          : 'Codex could not verify the required Harness capability inventory before dispatch.'};
      }
      if (!sent) return { status: 'blocked', error: `Codex could not prepare the session${code ? ` (${code})` : ''}.` };
      if (!input.signal.aborted) return { status: 'unknown', error: `Codex could not reconcile the dispatched turn${code ? ` (${code})` : ''}.` };
    } finally {
      runtime.off('change', progress);
    }
    if (binding?.turnId) {
      const { nativeSessionId, turnId } = binding;
      const cleanup = AbortSignal.timeout(10_000);
      // A late approval or a new native turn can race cancellation. Only interrupt our receipt.
      try {
        await Promise.race([runtime.abort(nativeSessionId, turnId), delay(10_000, undefined, { signal: cleanup, ref: false })]);
      } catch { /* Read native history even when the interrupt races completion. */ }
      try {
        const result = await inspectCodexRun(runtime, binding, cleanup);
        if (result) return result;
      } catch { /* Preserve the durable binding for reconciliation. */ }
    }
    return { status: 'unknown', error: 'Codex cancellation was requested but the bound turn did not confirm a terminal status.' };
  };
  return Object.assign(execute,{recordsDispatch:true as const});
}
