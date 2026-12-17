import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Runtime } from '../src/codex/runtime.ts';
import type { AgentExecutor } from '../src/harness.ts';
import { Projects } from '../src/projects.ts';
import { buildServer } from '../src/server/app.ts';
import { initializeAuth } from '../src/server/auth.ts';

const cli = fileURLToPath(new URL('../scripts/harness.ts', import.meta.url));
const password = 'synthetic-cli-password';

function runCli(args: string[], input = '') {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], {
      stdio: 'pipe', windowsHide: true, shell: false, signal: AbortSignal.timeout(15_000),
      env: { ...process.env, CODEX_WEB_HARNESS_PASSWORD: password },
    });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    child.once('error', reject);
    child.once('close', code => resolve({ code, stdout, stderr }));
  });
}

test('Harness CLI uses the Web login and CSRF to submit, replay and read the same versioned task', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'harness-cli-'));
  const dataDir = join(dir, 'data');
  const work = join(dir, 'work');
  await mkdir(work);
  const projects = new Projects(work);
  const project = await projects.create({ name: 'Synthetic CLI project', folderName: 'cli-fixture' });
  await initializeAuth(dataDir, password);
  const reserve = createServer();
  await new Promise<void>(resolve => reserve.listen(0, '127.0.0.1', resolve));
  const port = (reserve.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) => reserve.close(error => error ? reject(error) : resolve()));
  const origin = `http://localhost:${port}`;
  const runtime = new Runtime({ cwd: work, executable: process.execPath });
  const blocked: AgentExecutor = async () => ({ status: 'blocked', error: 'synthetic only' });
  const app = await buildServer({ origin, dataDir, runtime, projects, harnessExecutors: { codex: blocked, antigravity: blocked, local: blocked } });
  let logouts = 0;
  app.addHook('onResponse', async (request, reply) => {
    if (request.url === '/api/auth/logout' && reply.statusCode === 200) logouts++;
  });
  t.after(async () => { await app.close(); await runtime.close(); await rm(dir, { recursive: true, force: true, maxRetries: 3 }); });
  await app.listen({ host: '127.0.0.1', port });

  const command = { commandId: randomUUID(), type: 'create', expectedVersion: 0, title: 'CLI synthetic task' };
  const first = await runCli([origin, project.id, 'command'], JSON.stringify(command));
  assert.equal(first.code, 0, first.stderr);
  const id = JSON.parse(first.stdout).id;
  const requestFile = join(dir, 'command with spaces.json');
  await writeFile(requestFile, JSON.stringify(command));
  const replay = await runCli([origin, project.id, 'command', requestFile]);
  assert.equal(replay.code, 0, replay.stderr);
  assert.equal(JSON.parse(replay.stdout).id, id);
  const snapshot = await runCli([origin, project.id, 'snapshot']);
  assert.equal(snapshot.code, 0, snapshot.stderr);
  assert.deepEqual(JSON.parse(snapshot.stdout).tasks.map((task: { id: string }) => task.id), [id]);
  const stale = await runCli([origin, project.id, 'command', '-'], JSON.stringify({ commandId: randomUUID(), type: 'approve', taskId: id, expectedVersion: 0 }));
  assert.equal(stale.code, 1);
  assert.match(stale.stderr, /409/);
  assert.equal(logouts, 4);
  for (const entry of [first, replay, snapshot, stale]) {
    assert.ok(!`${entry.stdout}${entry.stderr}`.includes(password));
    assert.doesNotMatch(`${entry.stdout}${entry.stderr}`, /codex_(?:session|csrf)=/);
  }
});

test('Harness CLI rejects remote HTTP and does not follow a login redirect', async t => {
  const project = '1'.repeat(24);
  const remote = await runCli(['http://example.invalid', project, 'snapshot']);
  assert.equal(remote.code, 1);
  assert.match(remote.stderr, /HTTPS/);
  const visited: string[] = [];
  const csrfToken = 'A'.repeat(43);
  const server = createServer((request, response) => {
    visited.push(request.url ?? '');
    request.resume();
    if (request.url === '/api/auth/session') {
      response.setHeader('set-cookie', `codex_csrf=${csrfToken}; HttpOnly; Path=/`);
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ authenticated: false, csrfToken }));
    } else response.writeHead(307, { Location: '/unexpected-target' }).end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const redirect = await runCli([origin, project, 'snapshot']);
  assert.equal(redirect.code, 1);
  assert.match(redirect.stderr, /307/);
  assert.deepEqual(visited, ['/api/auth/session', '/api/auth/login']);
  assert.ok(!redirect.stderr.includes(password));
});
