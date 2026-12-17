// Run with node scripts/native-qa.ts tests/native-harness-gateway.integration.ts.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { nativeQaPaths, openNativeQaRuntime } from '../scripts/native-qa.ts';
import { defaultCodexExecutable } from '../src/codex/executable.ts';
import { HarnessGateway } from '../src/shared/gateway.ts';
import { HarnessKnowledge, sha256 } from '../src/shared/knowledge.ts';
import { writeNativeProjection } from '../src/adapters/native-projection.ts';

const executable = defaultCodexExecutable();
const paths = await nativeQaPaths();
const knowledge = new HarnessKnowledge(paths.dataDir);
const gateway = new HarnessGateway(knowledge);
const runId = randomUUID();
const ambientId = randomUUID();
const ambientName = 'qa_ambient_mcp';
const ambientBrief = 'synthetic outside-run brief';
const fakeBrief = 'synthetic project brief';
const fakeArtifact = 'synthetic readonly spec';
const submitted = 'synthetic native MCP output';
const server = 'codex_web_harness';
const report: Record<string, unknown> = { modelRequests: 0, nativeToolCalls: 0, threadScoped: false, revoked: false };
let runtime: Awaited<ReturnType<typeof openNativeQaRuntime>>['runtime'] | undefined;

try {
  report.version = execFileSync(executable, ['--version'], { cwd: paths.workRoot, encoding: 'utf8', windowsHide: true }).trim();
  const ambient = await gateway.issue({ projectId: 'synthetic-other-project', runId: ambientId, step: 'spec', brief: ambientBrief, artifacts: {} });
  const configPath = join(paths.codexHome, 'config.toml');
  await appendFile(configPath, [
    ...(process.platform === 'win32' ? ['[windows]', 'sandbox = "mxc"'] : []),
    '[features]', 'apps = true', 'hooks = true', 'plugins = true',
    `[mcp_servers.${ambientName}]`, `url = ${JSON.stringify(ambient.url)}`, `http_headers = { Authorization = ${JSON.stringify(`Bearer ${ambient.token}`)} }`, '',
  ].join('\n') + '\n');
  ({ runtime } = await openNativeQaRuntime({ executable }));
  const internal = runtime as any;
  const verifyPermissions = internal.verifyPermissions.bind(runtime);
  internal.verifyPermissions = (result: any, expected: any, cwd: string) => {
    try { return verifyPermissions(result, expected, cwd); }
    catch (error) {
      report.permissionMismatch = { observed: { approvalPolicy: result.approvalPolicy, approvalsReviewer: result.approvalsReviewer, sandbox: result.sandbox }, expected };
      throw error;
    }
  };
  const digest = sha256(fakeArtifact);
  await knowledge.archive(digest, fakeArtifact);
  const grant = await gateway.issue({ projectId: 'synthetic-project', runId, step: 'spec', brief: fakeBrief, artifacts: { spec: digest } });
  const projectedCwd = join(paths.workRoot,'projection');
  await mkdir(projectedCwd);
  const skillText = '---\nname: harness-qa\ndescription: Inspect unchanged QA evidence.\n---\nRead the synthetic receipt.';
  const skills = [{name:'harness-qa',digest:sha256(skillText),text:skillText,compat:'portable',scope:'project'}] as const;
  const projectRules = 'Use only the synthetic QA project context.';
  const developerInstructions = 'Keep the synthetic test evidence unchanged.';
  await writeNativeProjection(projectedCwd,{projectRules,managedRules:[{name:'qa',text:developerInstructions}],skills},'codex');
  assert.equal(await readFile(join(projectedCwd,'AGENTS.md'),'utf8'),projectRules);
  const { threadId } = await runtime.create({ cwd: projectedCwd, clientRequestId: `${runId}:thread` }, undefined, {
    gateway:grant,readOnly:true,developerInstructions,skills,
  });
  const peer = internal.server;
  const nativeSkills = await peer.request('skills/list',{cwds:[projectedCwd],forceReload:true},10_000);
  assert.ok(nativeSkills.data.some((group:any)=>group.skills.some((skill:any)=>skill.name==='harness-qa' && skill.enabled===true)));
  report.projectedSkill = 'harness-qa';
  report.projectRulesDigest = sha256(projectRules);
  const features = await peer.request('experimentalFeature/list', { threadId, limit: 200 }, 10_000);
  report.harnessFeatures = Object.fromEntries(features.data.filter((entry: any) => ['apps','hooks','plugins'].includes(entry.name)).map((entry: any) => [entry.name, entry.enabled]));
  assert.deepEqual(report.harnessFeatures,{ apps:false,hooks:false,plugins:false });
  const ambientInHarness = await peer.request('mcpServerStatus/list', { threadId, serverName: ambientName, detail: 'toolsAndAuthOnly' }, 15_000);
  report.harnessAmbient = ambientInHarness.data.map((item: any) => ({ name: item.name, status: item.runtimeStatus, tools: Object.keys(item.tools) }));
  assert.ok(ambientInHarness.data.every((item: any) => item.runtimeStatus === 'disabled' && !Object.keys(item.tools).length), 'The harness must disable the extra native MCP server');
  const ambientDenied = await peer.request('mcpServer/tool/call', { threadId, server:ambientName, tool:'project_brief', arguments:{} },15_000).then(
    (result:any)=>result?.isError===true,
    (error:Error)=>/disabled|not found|not available|unknown/i.test(error.message),
  );
  assert.equal(ambientDenied,true,'The harness thread must reject a direct request to the extra MCP server');
  report.harnessAmbientCallDenied=true;
  const inventory = await peer.request('mcpServerStatus/list', { threadId, serverName: server, detail: 'toolsAndAuthOnly' }, 15_000);
  const entry = inventory.data.find((item: any) => item.name === server);
  assert.equal(entry?.runtimeStatus, 'connected');
  const tools = Object.keys(entry.tools).sort();
  for (const required of ['artifact_read', 'artifact_submit', 'memory_search', 'project_brief']) assert.ok(tools.includes(required));
  report.nativeTools = tools;

  const plain = await runtime.create({ cwd: paths.workRoot, clientRequestId: `${runId}:control`, permissionMode: 'ask' });
  const plainFeatures = await peer.request('experimentalFeature/list', { threadId:plain.threadId, limit:200 },10_000);
  report.ordinaryFeatures=Object.fromEntries(plainFeatures.data.filter((entry:any)=>['apps','hooks','plugins'].includes(entry.name)).map((entry:any)=>[entry.name,entry.enabled]));
  assert.deepEqual(report.ordinaryFeatures,{ apps:true,hooks:true,plugins:true });
  const absent = await peer.request('mcpServerStatus/list', { threadId: plain.threadId, serverName: server, detail: 'toolsAndAuthOnly' }, 15_000);
  assert.deepEqual(absent.data, []);
  const ambientInPlain = await peer.request('mcpServerStatus/list', { threadId: plain.threadId, serverName: ambientName, detail: 'toolsAndAuthOnly' }, 15_000);
  assert.equal(ambientInPlain.data.find((item: any) => item.name === ambientName)?.runtimeStatus, 'connected');
  const ambientTool = await peer.request('mcpServer/tool/call', { threadId: plain.threadId, server: ambientName, tool: 'project_brief', arguments: {} }, 15_000);
  assert.equal(ambientTool.content[0]?.text, ambientBrief);
  report.ordinaryAmbientConnected = true;
  report.threadScoped = true;

  const toolCall = (tool: string, args: object) => peer.request('mcpServer/tool/call', { threadId, server, tool, arguments: args }, 15_000);
  const read = (result: any) => {
    assert.equal(result.isError ?? false, false);
    return result.content[0]?.text;
  };
  assert.equal(read(await toolCall('project_brief', {})), fakeBrief);
  assert.equal(read(await toolCall('artifact_read', { id: 'spec' })), fakeArtifact);
  assert.equal((await toolCall('artifact_read', { id: 'not-in-run' })).isError, true);
  assert.equal(read(await toolCall('artifact_submit', { text: submitted })), 'Received for validation');
  assert.equal(gateway.submitted(runId), submitted);
  report.nativeToolCalls = 4;

  const config = await readFile(join(paths.codexHome, 'config.toml'), 'utf8');
  assert.ok(!config.includes(grant.token));
  report.tokenAbsentFromNativeConfig = true;
  gateway.revoke(runId);
  const revoked = await fetch(grant.url, { method: 'POST', headers: { Authorization: `Bearer ${grant.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), signal: AbortSignal.timeout(5000), redirect: 'error' });
  assert.equal(revoked.status, 401);
  const nativeAfterRevoke = await toolCall('project_brief', {}).then(
    (result: any) => ({ rejected: result.isError === true, contents: JSON.stringify(result.content) }),
    (error: Error) => ({ rejected: /401|unauth|forbidden/i.test(error.message), contents: '' }),
  );
  assert.equal(nativeAfterRevoke.rejected, true);
  assert.ok(!nativeAfterRevoke.contents?.includes(fakeBrief));
  report.revoked = true;
  report.passed = true;
} catch (error: any) {
  report.passed = false;
  report.failure = { name: error.name, code: error.code, message: error instanceof assert.AssertionError || error.code === 'RUNTIME_HARNESS_CAPABILITY_UNVERIFIED' ? error.message : 'Native MCP operation failed.' };
  process.exitCode = 1;
} finally {
  gateway.revoke(runId);
  gateway.revoke(ambientId);
  await runtime?.close();
  await gateway.close();
  knowledge.close();
  const evidence = join(paths.runDir, 'native-harness-gateway.json');
  await writeFile(evidence, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ...report, evidence }, null, 2));
}
