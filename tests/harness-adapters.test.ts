import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createExecutors } from '../src/adapters/index.ts';
import { inspectCodexRun } from '../src/adapters/codex/index.ts';
import { createAntigravityExecutor } from '../src/adapters/antigravity/index.ts';
import { createLocalRunner } from '../src/adapters/local/index.ts';
import { Runtime } from '../src/codex/runtime.ts';
import type { AdapterInput, AdapterId, Binding, HarnessStep } from '../src/harness.ts';

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}.mjs`, import.meta.url));
const gateway = { url: 'http://127.0.0.1:43219/mcp', token: 'synthetic-gateway-token' };

async function setup(t: TestContext, adapter: AdapterId, step: HarnessStep, prompt = 'handoff') {
  const cwd = await mkdtemp(join(tmpdir(), 'harness adapter '));
  const abort = new AbortController();
  const cleanups: (() => Promise<void>)[] = [];
  t.after(async () => {
    abort.abort();
    for (const cleanup of cleanups) await cleanup();
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
  });
  const bindings: Binding[] = [];
  const startedAt = new Date().toISOString();
  const run = { id: 'run-1', conversationId: 'conversation-1', adapter, step, round: 1, status: 'running' as const, startedAt, manifest: {} };
  const task = { id: 'task-1', projectId: 'project-1', title: 'synthetic', version: 1, status: 'running' as const, step, round: 1, updatedAt: startedAt, runs: [run], findings: [], responses: [] };
  const input: AdapterInput = { run, task, cwd, gateway, prompt, signal: abort.signal, onBinding: b => bindings.push(b) };
  return { input, bindings, abort, cleanups };
}

function syntheticCodexCapabilities(t:TestContext,runtime:Runtime,unisolated=()=>false) {
  const peer=runtime as any;
  const call=peer.call.bind(runtime);
  t.mock.method(peer,'call',async(method:string,params:any,...args:any[])=>{
    if(method==='experimentalFeature/list')return {data:['apps','hooks','plugins'].map(name=>({name,enabled:false})),nextCursor:null};
    if(method==='mcpServerStatus/list'){
      const enabled=unisolated();
      return {data:[
        {name:'codex_web_harness',runtimeStatus:'connected',tools:{artifact_read:{}}},
        {name:'ambient',runtimeStatus:enabled?'connected':'disabled',tools:enabled?{access:{}}:{}},
      ],nextCursor:null};
    }
    const result=await call(method,params,...args);
    if(method==='config/read')result.config.mcp_servers={ambient:{url:'http://127.0.0.1:1/mcp'}};
    return result;
  });
}

test('Codex persists binding before sending, projects the run gateway, and reads the exact terminal output', async t => {
  const { input, bindings, cleanups } = await setup(t, 'codex', 'spec', 'hold');
  const runtime = new Runtime({ executable: process.execPath, args: [fixture('runtime-server'), 'recovery-browser'], cwd: input.cwd });
  cleanups.push(() => runtime.close());
  syntheticCodexCapabilities(t,runtime);
  const call = (method: string, params: object = {}) => (runtime as any).call(method, params);
  const starting = Promise.withResolvers<void>();
  input.onBinding = b => {
    bindings.push(b);
    if (b.turnId) starting.resolve();
  };
  const send = runtime.send.bind(runtime);
  t.mock.method(runtime, 'send', (thread: string, ...args: Parameters<Runtime['send']> extends [string, ...infer R] ? R : never) => {
    assert.equal(bindings.at(-1)?.nativeSessionId, thread);
    assert.equal(bindings.at(-1)?.turnId, undefined);
    return send(thread, ...args);
  });
  const work = createExecutors(runtime).codex(input);
  await Promise.race([starting.promise,work.then(result=>{throw Error('Expected a bound turn: '+JSON.stringify(result));})]);
  const { nativeSessionId: threadId, turnId } = bindings.at(-1)!;
  const stats = await call('fixture/stats');
  assert.equal(stats.turnStarts, 1);
  assert.equal(stats.lastThread.config.mcp_servers.codex_web_harness.http_headers.Authorization, `Bearer ${gateway.token}`);
  assert.deepEqual(stats.lastThread.config.mcp_servers.ambient,{enabled:false});
  assert.deepEqual(stats.lastThread.config.features,{apps:false,hooks:false,plugins:false});
  assert.equal(stats.lastThread.sandbox,'read-only');
  assert.equal(stats.lastThread.approvalPolicy,'never');
  assert.deepEqual(stats.lastTurn.sandboxPolicy,{type:'readOnly',networkAccess:false});
  await call('fixture/complete', { threadId, answer: 'exact answer' });
  assert.deepEqual(await work, { status: 'succeeded', output: 'exact answer' });
  assert.equal(turnId, 'turn-1');
});

test('Codex child topology records only bound-turn child identities and statuses', async () => {
  const items=[
    {type:'collabAgentToolCall',tool:'spawnAgent',senderThreadId:'other-parent',receiverThreadIds:['unrelated']},
    {type:'collabAgentToolCall',tool:'spawnAgent',senderThreadId:'parent',receiverThreadIds:['child','parent','bad/path']},
    {type:'collabAgentToolCall',tool:'wait',senderThreadId:'parent',receiverThreadIds:['child','stranger'],agentsStates:{child:{status:'completed'}}},
    {type:'subAgentActivity',agentThreadId:'second',kind:'running'},
    {type:'agentMessage',phase:'final_answer',text:'done'},
  ];
  const runtime={snapshot:async()=>({thread:{id:'parent',turns:[{id:'turn',status:'completed',items}]}})} as unknown as Runtime;
  const result=await inspectCodexRun(runtime,{nativeSessionId:'parent',turnId:'turn'});
  assert.deepEqual(result?.subagents,[{nativeSessionId:'child',status:'completed'},{nativeSessionId:'second',status:'running'}]);
});

test('Codex keeps in-workspace approval on the legacy path and confirms cancellation of the bound turn', async t => {
  const { input, abort, bindings, cleanups } = await setup(t, 'codex', 'implement', 'workspace-approval');
  const runtime = new Runtime({ executable: process.execPath, args: [fixture('runtime-server'), 'normal'], cwd: input.cwd });
  cleanups.push(() => runtime.close());
  syntheticCodexCapabilities(t,runtime);
  const request = once(runtime, 'notification');
  const work = createExecutors(runtime).codex(input);
  const [notice] = await request;
  assert.equal(notice.kind, 'approval');
  const pending = await runtime.snapshot(notice.threadId);
  assert.equal(pending.pending[0].requestId, notice.requestId);
  assert.equal(pending.pending[0].method, 'item/fileChange/requestApproval');
  abort.abort();
  assert.equal((await work).status, 'failed');
  const snapshot = await runtime.snapshot(notice.threadId);
  assert.equal(snapshot.thread.turns.find((turn: any) => turn.id === bindings.at(-1)?.turnId).status, 'interrupted');
});

test('Codex denies a harness shell escalation before emitting a user approval', async t => {
  const { input, cleanups } = await setup(t, 'codex', 'implement', 'approval');
  const runtime = new Runtime({ executable: process.execPath, args: [fixture('runtime-server'), 'normal'], cwd: input.cwd });
  cleanups.push(() => runtime.close());
  syntheticCodexCapabilities(t,runtime);
  const notices: string[] = [];
  const changes: string[] = [];
  runtime.on('notification', notice => notices.push(notice.kind));
  runtime.on('change', change => changes.push(change.kind));
  const result = await createExecutors(runtime).codex(input);
  assert.equal(result.status, 'failed');
  assert.ok(changes.includes('harnessDenied'));
  assert.ok(!notices.includes('approval'));
});

test('Codex refuses to send if its native thread exposes another enabled MCP server',async t=>{
  const {input,bindings,cleanups}=await setup(t,'codex','spec');
  const runtime=new Runtime({executable:process.execPath,args:[fixture('runtime-server'),'normal'],cwd:input.cwd});
  cleanups.push(()=>runtime.close());
  syntheticCodexCapabilities(t,runtime,()=>true);
  const result=await createExecutors(runtime).codex(input);
  assert.equal(result.status,'blocked');
  assert.match(result.error!,/inventory|RUNTIME_HARNESS_CAPABILITY_UNVERIFIED/);
  assert.deepEqual(bindings,[]);
  assert.equal((await (runtime as any).call('fixture/stats',{})).turnStarts,0);
});

test('Codex checks the effective scope again before the bound turn is sent',async t=>{
  const {input,bindings,cleanups}=await setup(t,'codex','spec');
  const runtime=new Runtime({executable:process.execPath,args:[fixture('runtime-server'),'normal'],cwd:input.cwd});
  cleanups.push(()=>runtime.close());
  syntheticCodexCapabilities(t,runtime,()=>bindings.length>0);
  const result=await createExecutors(runtime).codex(input);
  assert.equal(result.status,'blocked');
  assert.equal(bindings.length,1);
  assert.equal(bindings[0].turnId,undefined);
  assert.equal((await (runtime as any).call('fixture/stats',{})).turnStarts,0);
});

test('Codex does not send a prompt when cancelled during its final native capability check',async t=>{
  const {input,bindings,abort,cleanups}=await setup(t,'codex','spec');
  const runtime=new Runtime({executable:process.execPath,args:[fixture('runtime-server'),'normal'],cwd:input.cwd});
  cleanups.push(()=>runtime.close());
  syntheticCodexCapabilities(t,runtime,()=>{
    if(bindings.length)abort.abort();
    return false;
  });
  const result=await createExecutors(runtime).codex(input);
  assert.equal(result.status,'blocked');
  assert.match(result.error!,/cancelled before sending/);
  assert.equal(bindings.length,1);
  assert.equal(bindings[0].turnId,undefined);
  assert.equal((await (runtime as any).call('fixture/stats',{})).turnStarts,0);
});

test('Codex reuses only the same proven empty native thread and requires fresh gateway discovery',async t=>{
  for (const discovered of [true,false]) {
    const {input,bindings,cleanups}=await setup(t,'codex','spec','stream-complete');
    const runtime=new Runtime({executable:process.execPath,args:[fixture('runtime-server'),'normal'],cwd:input.cwd});
    cleanups.push(()=>runtime.close());
    syntheticCodexCapabilities(t,runtime);
    const identity='fixture-account',home=await import('node:fs/promises').then(fs=>fs.realpath(input.cwd));
    t.mock.method(runtime,'configurationHome',async()=>home);
    t.mock.method(runtime,'accountIdentity',async()=>({identity,quotaAccountId:'fixture-quota',resetProtocol:true}));
    const original=await runtime.create({cwd:input.cwd,clientRequestId:'saved-unsent-fixture'},undefined,{gateway:input.gateway,readOnly:true});
    const scope=createHash('sha256').update(home).update('\0').update(identity).digest('hex');
    input.run.binding={nativeSessionId:original.threadId,scope,epoch:'older-runtime'};
    input.run.manifest={dispatchPhase:'bound_not_sent',dispatch:{identity}};
    input.gateway={...input.gateway!,wasDiscovered:()=>discovered};
    let marks=0;
    input.beforeDispatch=()=>{assert.equal(bindings.at(-1)?.nativeSessionId,original.threadId);assert.equal(bindings.at(-1)?.turnId,undefined);marks++;};
    t.mock.method(runtime,'create',()=>{assert.fail('Recovery must not create another native thread');});
    const result=await createExecutors(runtime).codex(input);
    const stats=await (runtime as any).call('fixture/stats',{});
    assert.equal(stats.lastResume.threadId,original.threadId);
    assert.equal(stats.lastResume.excludeTurns,false);
    assert.equal(stats.lastResume.sandbox,'read-only');
    assert.equal(result.status,discovered?'succeeded':'blocked',result.error);
    assert.equal(marks,discovered?1:0);
    assert.equal(stats.turnStarts,discovered?1:0);
  }
});

test('Codex rejects an account switch at the native dispatch edge without marking or sending',async t=>{
  const {input,bindings,cleanups}=await setup(t,'codex','spec','stream-complete');
  const runtime=new Runtime({executable:process.execPath,args:[fixture('runtime-server'),'normal'],cwd:input.cwd});
  cleanups.push(()=>runtime.close());
  syntheticCodexCapabilities(t,runtime);
  t.mock.method(runtime,'accountIdentity',async()=>({identity:'fixture-account',resetProtocol:true}));
  input.run.manifest.dispatch={identity:'fixture-account'};
  const peer=runtime as any, call=peer.call.bind(peer);
  let reachedEdge=false,marks=0;
  input.beforeDispatch=()=>{marks++;};
  t.mock.method(peer,'call',(method:string,params:object,...args:unknown[])=>{
    if (method==='turn/start') {reachedEdge=true;peer.onNotification({method:'account/updated',params:{authMode:'chatgpt'}});}
    return call(method,params,...args);
  });
  assert.equal((await createExecutors(runtime).codex(input)).status,'blocked');
  assert.equal(reachedEdge,true);
  assert.equal(marks,0);
  assert.equal(bindings.at(-1)?.turnId,undefined);
  assert.equal((await peer.call('fixture/stats',{})).turnStarts,0);
});

test('Antigravity falls back to manual review before launching on unverified native identity', async t => {
  const { input, bindings } = await setup(t, 'antigravity', 'review');
  const result = await createAntigravityExecutor()(input);
  assert.equal(result.status, 'blocked');
  assert.match(result.error!, /manual review/i);
  assert.deepEqual(bindings, []);
});

test('the Windows production Antigravity route asks for manual review before any native binding', { skip: process.platform !== 'win32' }, async t => {
  const { input, bindings, cleanups } = await setup(t, 'antigravity', 'review');
  const runtime = new Runtime({ executable: process.execPath, cwd: input.cwd });
  cleanups.push(() => runtime.close());
  const result = await createExecutors(runtime).antigravity(input);
  assert.equal(result.status, 'blocked');
  assert.match(result.error!, /Personal plans.*manual review/i);
  assert.deepEqual(bindings, []);
});

for (const mode of ['complete', 'cancelled', 'disconnect', 'personal', 'load', 'auth-required']) {
  test(`Antigravity reconciles ${mode} without selecting another login or silently replaying history`, async t => {
    const { input, abort, bindings } = await setup(t, 'antigravity', 'review', 'independent review handoff');
    if (mode === 'load') {
      input.run.binding={nativeSessionId:'old-author-thread'};
      input.run.manifest.dispatchPhase='bound_not_sent';
    }
    const opened = Promise.withResolvers<void>();
    const execute = createAntigravityExecutor({
      async open() {
        const child = spawn(process.execPath, [fixture('harness-acp'), mode], { cwd: input.cwd, stdio: 'pipe', shell: false });
        return {
          child, cwd: input.cwd, stop: async () => { child.stdin.end(); if (child.exitCode === null && child.signalCode === null) await once(child, 'exit'); return true; },
          authorize: async () => ({ identity: mode === 'personal' ? 'oauth-personal' : 'oauth-business', readOnly: true, isolated: true, noFallback: true, bounded: true }),
        };
      },
    });
    input.onProgress = () => opened.resolve();
    const work = execute(input);
    if (mode === 'cancelled') {
      await opened.promise;
      abort.abort();
    }
    const result = await work;
    if (mode === 'complete') {
      assert.deepEqual(result, { status: 'succeeded', output: 'review' });
      assert.equal(bindings[0].nativeSessionId, 'review-session');
    } else if (mode === 'disconnect') {
      assert.equal(result.status, 'unknown');
      assert.equal(result.output, 'review');
    } else {
      assert.equal(result.status, mode === 'cancelled' ? 'failed' : 'blocked');
      if (mode !== 'cancelled') assert.deepEqual(bindings, []);
    }
  });
}

test('an Antigravity session without proof of an unsent prompt remains unknown',async t=>{
  const {input,bindings}=await setup(t,'antigravity','review');
  input.run.binding={nativeSessionId:'prior-managed-session'};
  input.run.manifest.dispatchPhase='possibly_sent';
  const execute=createAntigravityExecutor({open:async()=>{throw new Error('A replacement must not launch');}});
  assert.equal((await execute(input)).status,'unknown');
  assert.deepEqual(bindings,[]);
});

test('managed ACP confirms the frozen model and model-dependent effort before sending an author prompt',async t=>{
  for (const mode of ['config-ack','config-mismatch']) {
    const {input,bindings}=await setup(t,'antigravity','spec','independent review handoff');
    input.run.manifest={model:'chosen-native',effort:'high'};
    let marks=0;
    input.beforeDispatch=()=>{assert.equal(bindings.at(-1)?.nativeSessionId,'review-session');marks++;};
    const execute=createAntigravityExecutor({async open() {
      const child=spawn(process.execPath,[fixture('harness-acp'),mode],{cwd:input.cwd,stdio:'pipe',shell:false});
      return {child,cwd:input.cwd,
        authorize:async()=>({identity:'oauth-business',readOnly:true,isolated:true,noFallback:true,bounded:true}),
        stop:async()=>{child.stdin.end();if(child.exitCode===null && child.signalCode===null)await once(child,'exit');return true;},
      };
    }});
    const outcome=await execute(input);
    assert.equal(bindings[0]?.nativeSessionId,'review-session');
    assert.equal(outcome.status,mode==='config-ack'?'succeeded':'blocked',outcome.error);
    assert.equal(marks,mode==='config-ack'?1:0);
    if(mode==='config-mismatch') {
      assert.equal(outcome.output,undefined);
      assert.match(outcome.error!,/acknowledge/);
    }
  }
});

test('LocalRunner blocks a missing script and keeps the diagnostics of the isolated fixed command', async t => {
  const { input } = await setup(t, 'local', 'verify');
  execFileSync('git', ['init', '--quiet'], { cwd: input.cwd });
  execFileSync('git', ['-c', 'user.email=fixture@example.test', '-c', 'user.name=fixture', 'commit', '--quiet', '--allow-empty', '-m', 'synthetic'], { cwd: input.cwd });
  const runner = createLocalRunner({ executable: process.execPath, args: [fixture('harness-docker')], image: `sha256:${'a'.repeat(64)}` });
  let marks=0;input.beforeDispatch=()=>{marks++;};
  assert.equal((await runner(input)).status, 'blocked');
  assert.equal(marks,0);
  await writeFile(join(input.cwd, 'package.json'), JSON.stringify({ scripts: { test: 'example' } }));
  const result = await runner(input);
  assert.equal(marks,1);
  assert.equal(result.status, 'failed');
  assert.match(result.output!, /stdout fixture/);
  assert.match(result.output!, /stderr fixture/);
  assert.match(result.error!, /code 7/);
});

test('LocalRunner verifies frozen handoff bytes and prevents a Git clean filter from running on the host', async t => {
  const { input, cleanups } = await setup(t, 'local', 'verify');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: input.cwd });
  git('init', '--quiet');
  git('config', 'core.autocrlf', 'false');
  await writeFile(join(input.cwd, 'tracked.txt'), 'initial\n');
  git('add', 'tracked.txt');
  git('-c', 'user.email=fixture@example.test', '-c', 'user.name=fixture', 'commit', '--quiet', '-m', 'synthetic');
  await writeFile(join(input.cwd, '.gitattributes'), 'tracked.txt filter=fixture\n');
  await writeFile(join(input.cwd, 'tracked.txt'), 'updated\n');
  git('config', 'filter.fixture.clean', `${JSON.stringify(process.execPath)} -e "require('node:fs').writeFileSync('filter-ran','unexpected')"`);
  git('config', 'filter.fixture.required', 'true');
  const text = 'approved synthetic plan';
  const server = createServer(async (req, res) => {
    const request = JSON.parse(await new Promise<string>(resolve => {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => resolve(body));
    }));
    if (req.headers.authorization !== `Bearer ${gateway.token}` || req.url !== '/mcp' || request.params?.name !== 'artifact_read' || request.params?.arguments?.id !== 'plan-1') {
      res.writeHead(403).end();
    } else res.setHeader('content-type', 'application/json').end(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { content: [{ type: 'text', text }] } }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise(resolve => server.close(() => resolve())));
  input.gateway = { token: gateway.token, url: `http://127.0.0.1:${(server.address() as {port:number}).port}/mcp` };
  input.run.manifest.inputs = { 'plan-1': createHash('sha256').update(text).digest('hex') };
  const result = await createLocalRunner()(input);
  assert.equal(result.status, 'blocked', JSON.stringify(result));
  assert.match(result.output!, /Verified 1 frozen handoff artifact digests/);
  await assert.rejects(access(join(input.cwd, 'filter-ran')), { code: 'ENOENT' });
});
