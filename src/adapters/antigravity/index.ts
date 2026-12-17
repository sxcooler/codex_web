import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { harnessAgentCapabilities, type AgentExecutor, type RunResult } from '../../harness.ts';
import { Acp, AcpError } from './acp.ts';
import { AcpSessionConfig } from './config.ts';
import { AgyUnavailable, type AgyDeployment } from './managed.ts';

export type AgyWorker = {
  child: ChildProcessWithoutNullStreams;
  cwd: string;
  authorize: () => Promise<{ identity: string; readOnly: boolean; isolated: boolean; noFallback: boolean; bounded: boolean }>;
  stop: () => Promise<boolean>;
};

const limit = 1024 * 1024;

export function createAntigravityExecutor(deployment?: AgyDeployment): AgentExecutor {
  const execute:AgentExecutor=async input => {
    const blocked=(error:string):RunResult=>({status:'blocked',error:input.run.step==='review'
      ? `${error} You can use your existing Antigravity login interactively and submit a manual review.` : error});
    if ((input.run.step==='implement'&&!harnessAgentCapabilities.antigravity.isolatedWrite) || input.run.step==='verify') {
      return blocked('This step requires execution capabilities unavailable in the managed Antigravity worker.');
    }
    if (input.run.binding) {
      if (input.run.manifest.dispatchPhase==='bound_not_sent'&&!input.run.binding.turnId) {
        return blocked('The unsent managed ACP binding cannot be safely resumed with a fresh worker and a new scoped gateway.');
      }
      return {status:'unknown',error:'A prompt may have reached the bound Antigravity session. Verify it before retrying.'};
    }
    if (!deployment) return blocked('Automatic Antigravity execution requires a verified enterprise login and enforced isolation. Personal plans are ineligible for automatic dispatch.');
    if (input.signal.aborted) return blocked('The run was cancelled before opening a native process.');
    let worker: AgyWorker | undefined;
    let sessionId: string | undefined;
    let sent = false;
    let output = '';
    let bytes = 0;
    let cancelled = false;
    let receipt: RunResult | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let acp: Acp | undefined;
    let configuration: AcpSessionConfig|undefined;
    const preparation = AbortSignal.any([input.signal, AbortSignal.timeout(20_000)]);
    const didCancel = () => {
      if (cancelled) return;
      cancelled = true;
      if (!sent) acp?.end(new Error('ACP dispatch cancelled.'));
      else if (sessionId) {
        acp?.send({ method: 'session/cancel', params: { sessionId } });
        timer ??= setTimeout(() => acp?.end(new Error('ACP cancellation was unconfirmed.')), 5_000).unref();
      }
    };
    const failPreparation = () => { if (!sent) acp?.end(new Error('ACP preparation expired.')); };
    preparation.addEventListener('abort', failPreparation, { once: true });
    input.signal.addEventListener('abort', didCancel, { once: true });
    const runDeadline = setTimeout(didCancel, 5 * 60_000).unref();
    try {
      worker = await deployment.open(input, preparation);
      acp = new Acp(worker.child);
      preparation.throwIfAborted();
      const init = await acp.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'codex-web-harness', version: '1' } });
      if (init?.protocolVersion !== 1) throw new AgyUnavailable('Antigravity ACP v1 negotiation failed.');
      if (input.gateway && init.agentCapabilities?.mcpCapabilities?.http !== true) throw new AgyUnavailable('Antigravity does not advertise HTTP MCP for this run.');
      const policy = await worker.authorize();
      preparation.throwIfAborted();
      if (!['oauth-business', 'agent-platform'].includes(policy.identity) || !policy.readOnly || !policy.isolated || !policy.noFallback || !policy.bounded) {
        throw new AgyUnavailable('The managed Antigravity worker did not verify an eligible identity and enforced read-only isolation.');
      }
      acp.onMessage = message => {
        if (message.method === 'session/request_permission' && message.id !== undefined) {
          const params = message.params;
          const reject = !cancelled && params?.sessionId === sessionId && Array.isArray(params.options)
            ? params.options.find((option: any) => option.kind === 'reject_once' && typeof option.optionId === 'string')
            : undefined;
          acp!.send({ id: message.id, result: { outcome: reject ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancelled' } } });
        } else if (message.id !== undefined) {
          acp!.send({ id: message.id, error: { code: -32601, message: 'The managed client exposes no filesystem, terminal, or interactive tools.' } });
        } else if (!cancelled && message.method === 'session/update' && message.params?.sessionId === sessionId) {
          const update = message.params.update;
          if (update?.sessionUpdate==='config_option_update') configuration?.update(update.configOptions);
          if (!sent || update?.sessionUpdate !== 'agent_message_chunk' || update.content?.type !== 'text' || typeof update.content.text !== 'string' || !update.content.text) return;
          bytes += Buffer.byteLength(update.content.text);
          if (bytes > limit) return didCancel();
          output += update.content.text;
          input.onProgress?.();
        }
      };
      const mcpServers = input.gateway ? [{ type: 'http', name: 'codex_web_harness', url: input.gateway.url,
        headers: [{ name: 'Authorization', value: `Bearer ${input.gateway.token}` }] }] : [];
      const session = await acp.request('session/new', { cwd: worker.cwd, mcpServers });
      preparation.throwIfAborted();
      const nativeSessionId: unknown = session?.sessionId;
      if (typeof nativeSessionId !== 'string' || !nativeSessionId || nativeSessionId.length > 512) throw new AgyUnavailable('Antigravity did not confirm a fresh session.');
      sessionId = nativeSessionId;
      input.onBinding({ nativeSessionId: sessionId });
      const {model,effort}=input.run.manifest;
      if (typeof model==='string'||typeof effort==='string') {
        configuration=new AcpSessionConfig(acp,sessionId,session);
        try { await configuration.select(typeof model==='string'?model:undefined,typeof effort==='string'?effort:undefined); }
        catch { throw new AgyUnavailable('Antigravity could not acknowledge the selected model or thinking level.'); }
      }
      preparation.throwIfAborted();
      const result = await acp.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: input.prompt }] },
        ()=>{input.beforeDispatch?.();sent=true;});
      if (result?.stopReason === 'end_turn' && !cancelled && output.trim()) receipt = { status: 'succeeded', output: output.trim() };
      else if (['cancelled', 'max_tokens', 'max_turn_requests', 'refusal', 'end_turn'].includes(result?.stopReason)) {
        receipt = { status: 'failed', error: bytes > limit ? 'Antigravity exceeded the bounded output size.' : `Antigravity ended the turn with ${result.stopReason}.` };
      } else receipt = { status: 'unknown', error: 'Antigravity did not confirm a recognized stop reason.' };
    } catch (error) {
      if (!sent) receipt = blocked(error instanceof AgyUnavailable ? error.message : error instanceof AcpError && error.code === -32000 ? 'Antigravity requires its existing enterprise login.' : 'The native Antigravity environment could not be verified.');
      else if (error instanceof AcpError) receipt = { status: 'failed', error: `Antigravity rejected the turn (ACP ${error.code}).` };
      else receipt = { status: 'unknown', error: 'Antigravity disconnected before confirming the turn; verify the bound session before retrying.' };
    } finally {
      clearTimeout(runDeadline);
      clearTimeout(timer);
      input.signal.removeEventListener('abort', didCancel);
      preparation.removeEventListener('abort', failPreparation);
      const stopped = worker ? await worker.stop().catch(() => false) : true;
      if (!stopped) receipt = { status: sent?'unknown':'blocked', error: 'The managed process did not confirm cleanup.' };
    }
    return { ...receipt!, ...(output.trim() ? { output: output.trim() } : {}) };
  };
  return Object.assign(execute,{recordsDispatch:true as const});
}
