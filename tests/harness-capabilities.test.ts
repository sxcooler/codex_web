import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { loadRunCapabilities } from '../src/shared/capabilities.ts';
import { HarnessGateway } from '../src/shared/gateway.ts';
import { HarnessKnowledge } from '../src/shared/knowledge.ts';
import {createExecutors,inspectRun} from '../src/adapters/index.ts';
import {probeAdapters} from '../src/adapters/probe.ts';
import {assertStepCapabilities} from '../src/orchestration/workflow.ts';
import type {AdapterInput,HarnessRun} from '../src/harness.ts';

test('only managed executors can dispatch and only the original executor can recover a run',async()=>{
  const executors=createExecutors(undefined);
  let calls=0;
  const blocked=await executors.codex({beforeDispatch:()=>calls++} as AdapterInput);
  assert.equal(blocked.status,'blocked');assert.equal(calls,0);
  assert.throws(()=>assertStepCapabilities('paper-kite' as never,'implement'),/isolated/);
  assert.equal(await inspectRun(executors,{adapter:'antigravity'} as HarnessRun,new AbortController().signal),undefined);
  assert.equal(await inspectRun(executors,{adapter:'codex'} as HarnessRun,new AbortController().signal),undefined);
  executors.local.inspectRun=async()=>{calls++;return {status:'observing'};};
  assert.equal(await inspectRun(executors,{adapter:'codex'} as HarnessRun,new AbortController().signal),undefined);
  assert.deepEqual(await inspectRun(executors,{adapter:'local'} as HarnessRun,new AbortController().signal),{status:'observing'});
  assert.equal(calls,1);
});

const credential = 'synthetic-mcp-token';
const secretRef = 'HARNESS_MCP_TEST_TOKEN';

test('local verification is offered only with a sandbox candidate or a pinned image',async t=>{
  const key='CODEX_WEB_HARNESS_TEST_IMAGE',previous=process.env[key];
  t.after(()=>{if(previous===undefined)delete process.env[key];else process.env[key]=previous;});
  const probe=async()=> (await probeAdapters(undefined)).find(item=>item.id==='local')!;
  delete process.env[key];
  assert.deepEqual((await probe()).steps,[]);
  process.env[key]='example:latest';
  assert.deepEqual((await probe()).steps,[]);
  process.env[key]='sha256:'+'b'.repeat(64);
  const pinned=await probe();
  assert.ok(pinned.version,'Git is required for the fixture');
  assert.deepEqual(pinned.steps,['verify']);
});

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'harness-cap-'));
  const dataDir = join(root, 'data');
  const cwd = join(root, 'project');
  await mkdir(dataDir);
  await mkdir(cwd);
  const cleanups: Array<() => void | Promise<void>> = [];
  t.after(async () => {
    for (const cleanup of cleanups) await cleanup();
    await rm(root, { recursive: true, force: true });
  });
  const put = async (directory: string, file: string, value: string | object) => {
    const path = join(directory, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value));
  };
  return {
    cwd, dataDir, cleanups,
    project: (file: string, value: string | object) => put(cwd, file, value),
    managed: (file: string, value: string | object) => put(dataDir, 'harness-capabilities/' + file, value),
    load: (adapter: 'codex' | 'antigravity' | 'local', step: 'spec' | 'review' | 'verify', projectId = 'alpha') =>
      loadRunCapabilities({ cwd, dataDir, adapter, step, projectId }),
  };
}

test('projects managed portable rules and skill content and reports unexposed native capabilities', async t => {
  const f = await fixture(t);
  await f.project('AGENTS.md', 'Project evidence policy');
  await f.project('.agents/skills/code-only/SKILL.md', '---\ncompat: codex_only\n---\nCodex workflow');
  await f.managed('rules/review.md', 'Review the documented rollback criteria');
  await f.managed('skills/review-review/SKILL.md', '---\ncompat: portable\n---\nInspect the staged rollback plan');
  await f.managed('policy.json', {
    version: 1,
    global: ['codex-plugin'],
    steps: { review: ['review-profile'] },
    packages: {
      'codex-plugin': { kind: 'adapter_native', adapter: 'codex' },
      'review-profile': { kind: 'portable', rules: ['review'], skills: ['review-review'], mcp: ['legacy'] },
    },
    mcp: { legacy: { transport: 'sse' } },
  });
  const reviewer = await f.load('antigravity', 'review');
  assert.match(reviewer.rules, /Project evidence policy/);
  assert.match(reviewer.rules, /staged rollback|documented rollback/);
  assert.deepEqual(reviewer.skills.map(skill => skill.name), ['review-review']);
  assert.match(reviewer.skills[0].text, /staged rollback/);
  assert.deepEqual(reviewer.manifest.packages.map(({ name, status }) => [name, status]),
    [['codex-plugin', 'unsupported'], ['review-profile', 'projected']]);
  assert.deepEqual(reviewer.manifest.mcp.map(({ name, status }) => [name, status]),
    [['harness', 'projected'], ['legacy', 'unsupported']]);
  assert.ok(reviewer.tools.includes('source_read'));
  assert.ok(reviewer.tools.includes('artifact_submit'));
  assert.equal((await f.load('codex', 'spec')).manifest.packages[0].status, 'not_loaded');
  assert.deepEqual((await f.load('local', 'verify')).tools, ['artifact_read']);
});

test('checks the file type before opening each capability input', async t => {
  const f = await fixture(t);
  await mkdir(join(f.cwd, 'AGENTS.md'));
  await assert.rejects(f.load('codex', 'spec'), /not a regular file/);
});

test('project opt-in and external MCP origin are limited by trusted server policy', async t => {
  const f = await fixture(t);
  await f.project('.agents/harness-capabilities.json', { version: 1, packages: ['optional'] });
  await assert.rejects(f.load('codex', 'spec'), /not permitted/);

  const config = {
    version: 1, projectPackages: { alpha: ['optional'] }, allowOrigins: ['https://allowed.example'],
    packages: { optional: { kind: 'portable', mcp: ['status'] } },
    mcp: { status: { transport: 'http-json', url: 'https://other.example/mcp', tools: ['health'], projects: ['alpha'] } },
  };
  await f.managed('policy.json', config);
  await assert.rejects(f.load('codex', 'spec'), /approved origin/);
  config.mcp.status.url = 'https://allowed.example/mcp';
  await f.managed('policy.json', { ...config, mcp: { status: { ...config.mcp.status, token: credential } } });
  await assert.rejects(f.load('codex', 'spec'), /Invalid MCP registration/);
  await f.managed('policy.json', config);
  const author=await f.load('codex', 'spec');
  assert.equal(author.externalTools.length,1);
  assert.ok(author.tools.includes('memory_propose'));
  await assert.rejects(f.load('codex', 'spec', 'beta'), /not permitted/);
  await f.managed('policy.json', { ...config, disableTools: ['artifact_read','memory_propose'] });
  const reduced=await f.load('codex','spec');
  assert.ok(!reduced.tools.includes('artifact_read'));
  assert.ok(!reduced.tools.includes('memory_propose'));
  await f.project('.agents/skills/reference/SKILL.md', '---\ncompat: portable\n---\nFollow the frozen reference');
  await assert.rejects(f.load('codex', 'spec'), /required for projected skills/);
});

test('managed runs record why direct MCP is unavailable and reject unsafe registrations', async t => {
  const f=await fixture(t);
  const direct={transport:'http-direct',url:'https://approved.example/mcp',tools:['health'],projects:['alpha']};
  const policy={version:1,global:['mcp'],allowOrigins:['https://approved.example'],packages:{mcp:{kind:'portable',mcp:['direct','pipe','legacy']}},
    mcp:{direct,pipe:{transport:'stdio'},legacy:{transport:'sse'}}};
  await f.managed('policy.json',policy);
  for (const adapter of ['codex','antigravity'] as const) {
    const projection=await f.load(adapter,'spec');
    assert.deepEqual(projection.externalTools,[]);
    assert.match(projection.manifest.mcp.find(item=>item.name==='direct')!.reason!,adapter==='codex'?/redirect/ : /ACP/);
    assert.match(projection.manifest.mcp.find(item=>item.name==='pipe')!.reason!,/host process/);
    assert.match(projection.manifest.mcp.find(item=>item.name==='legacy')!.reason!,/Legacy SSE/);
    assert.ok(!JSON.stringify(projection.manifest).includes('approved.example'));
  }
  await f.managed('policy.json',{...policy,mcp:{...policy.mcp,direct:{...direct,secretRef}}});
  await assert.rejects(f.load('codex','spec'),/credentialless direct MCP/);
  await f.managed('policy.json',{...policy,mcp:{...policy.mcp,direct:{...direct,url:'https://other.example/mcp'}}});
  await assert.rejects(f.load('codex','spec'),/approved origin/);
  await f.managed('policy.json',{...policy,mcp:{...policy.mcp,pipe:{transport:'stdio',command:'unsafe'}}});
  await assert.rejects(f.load('antigravity','spec'),/Invalid MCP registration/);
});

test('the gateway calls only approved fixed external tools without forwarding task data', async t => {
  const f = await fixture(t);
  const before = process.env[secretRef];
  process.env[secretRef] = credential;
  const requests: Array<{ method: string; url: string; authorization?: string; body: any }> = [];
  const upstream = createServer(async (request, reply) => {
    let raw = '';
    for await (const bytes of request) raw += bytes;
    const body = JSON.parse(raw);
    requests.push({ method: request.method!, url: request.url!, authorization: request.headers.authorization, body });
    if (request.url === '/redirect') { reply.writeHead(307, { location: '/unapproved' }).end(); return; }
    if (body.method === 'notifications/initialized') { reply.writeHead(202).end(); return; }
    const result = body.method === 'initialize'
      ? { protocolVersion: '2025-06-18', capabilities: { tools: {} } }
      : { content: [{ type: 'text', text: body.params.name === 'leak' ? credential : 'Read-only result' }] };
    reply.writeHead(200, { 'Content-Type': 'application/json', 'MCP-Session-Id': 'test-session' });
    reply.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
  });
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const address = upstream.address();
  assert.ok(address && typeof address !== 'string');
  const origin = 'http://127.0.0.1:' + address.port;
  const knowledge = new HarnessKnowledge(f.dataDir);
  const gateway = new HarnessGateway(knowledge);
  f.cleanups.push(async () => {
    await gateway.close();
    knowledge.close();
    await new Promise<void>((resolve, reject) => upstream.close(error => error ? reject(error) : resolve()));
    if (before === undefined) delete process.env[secretRef];
    else process.env[secretRef] = before;
  });

  await f.managed('policy.json', {
    version: 1, global: ['mcp'], disableTools: ['source_read'], allowOrigins: [origin],
    packages: { mcp: { kind: 'portable', mcp: ['status', 'redirect'] } },
    mcp: {
      status: { transport: 'http-json', url: origin + '/mcp', secretRef, tools: ['health', 'leak'], projects: ['alpha'] },
      redirect: { transport: 'http-json', url: origin + '/redirect', secretRef, tools: ['health'], projects: ['alpha'] },
    },
  });
  const projection = await f.load('codex', 'spec');
  assert.ok(!JSON.stringify(projection.manifest).includes('127.0.0.1'));
  assert.ok(!JSON.stringify(projection.manifest).includes(secretRef));
  assert.ok(!JSON.stringify(projection).includes(credential));
  assert.equal((await f.load('codex', 'spec', 'beta')).externalTools.length, 0);
  const grant = await gateway.issue({
    projectId: 'alpha', runId: 'run-one', step: 'spec', brief: 'private task data',
    artifacts: { prior: 'private-artifact' }, tools: projection.tools, externalTools: projection.externalTools,
  });
  const rpc = async (method: string, params?: object) => fetch(grant.url, {
    method: 'POST', headers: { Authorization: 'Bearer ' + grant.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }).then(response => response.json() as Promise<any>);
  const call = (name: string, args: object = {}) => rpc('tools/call', { name, arguments: args });
  const names = (await rpc('tools/list')).result.tools.map((tool: { name: string }) => tool.name);
  assert.ok(names.includes('ext_status__health') && !names.includes('source_read'));
  const outside = await gateway.issue({
    projectId: 'beta', runId: 'run-two', step: 'spec', brief: '', artifacts: {},
    tools: projection.tools, externalTools: projection.externalTools,
  });
  const foreign = await fetch(outside.url, {
    method: 'POST', headers: { Authorization: 'Bearer ' + outside.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  }).then(response => response.json() as Promise<any>);
  assert.ok(!foreign.result.tools.some((tool: { name: string }) => tool.name.startsWith('ext_')));
  const verifier = await gateway.issue({
    projectId: 'alpha', runId: 'verify', step: 'verify', brief: 'hidden', artifacts: {},
    tools: projection.tools, externalTools: projection.externalTools,
  });
  const verifyCatalog = await fetch(verifier.url, {
    method: 'POST', headers: { Authorization: 'Bearer ' + verifier.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  }).then(response => response.json() as Promise<any>);
  assert.deepEqual(verifyCatalog.result.tools.map((tool: { name: string }) => tool.name), ['artifact_read']);
  assert.ok((await call('source_read', { path: 'private.md' })).error);
  assert.ok((await call('ext_status__health', { prompt: 'private task data' })).result.isError);
  assert.equal(requests.length, 0);
  assert.match((await call('ext_status__health')).result.content[0].text, /Read-only result/);
  assert.equal(requests.length, 3);
  assert.deepEqual(requests.at(-1)?.body.params, { name: 'health', arguments: {} });
  assert.ok(requests.every(request => request.authorization === 'Bearer ' + credential));
  assert.ok(!JSON.stringify(requests).includes('private task data') && !JSON.stringify(requests).includes(grant.token));
  assert.ok((await call('ext_status__leak')).result.isError);
  assert.ok((await call('ext_redirect__health')).result.isError);
  assert.ok(!requests.some(request => request.url === '/unapproved'));
  gateway.revoke('run-one');
  const revoked = await fetch(grant.url, { method: 'POST', headers: { Authorization: 'Bearer ' + grant.token } });
  assert.equal(revoked.status, 401);
});
