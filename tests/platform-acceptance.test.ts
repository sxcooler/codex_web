import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const launcher = new URL('../scripts/verify-platform-tests.ts', import.meta.url);
const { NODE_TEST_CONTEXT, ...env } = process.env;

test('platform acceptance requires each named case to pass from its own file', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'platform-acceptance-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cases = join(dir, 'cases.mjs');
  const otherCases = join(dir, 'other-cases.mjs');
  const run = join(dir, 'run.mjs');
  await writeFile(cases, `import test from 'node:test';
test('passes [case]', { skip: false }, () => {});
test('skips', { skip: true }, () => {});
test('todo', { todo: true }, () => {});
test('fails', () => { throw new Error('fixture failure'); });
test('nonselected failure', () => { throw new Error('wrong case'); });`);
  await writeFile(otherCases, `import test from 'node:test'; test('passes [case]', () => {});`);
  await writeFile(run, `import { runRequiredTests } from ${JSON.stringify(launcher.href)};
const [cases, otherCases] = process.argv.slice(2);
const names = ['passes [case]', 'skips', 'todo', 'fails', 'missing'];
const required = names.map(name => ({ file: cases, name }));
required.push({ file: otherCases, name: 'passes [case]' });
if (!(await runRequiredTests(required))) process.exitCode = 1;`);

  const result = spawnSync(process.execPath, [run, cases, otherCases], { env, encoding: 'utf8', timeout: 15_000 });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /fixture failure/);
  assert.doesNotMatch(result.stderr, /wrong case/);
  const { cases: results, ...summary } = JSON.parse(result.stdout.trim());
  assert.deepEqual(summary, { required: 6, passed: 2, failed: 1, skipped: 2, notRun: 1 });
  assert.deepEqual(results.map(({ status }: { status: string }) => status), ['passed', 'skipped', 'skipped', 'failed', 'notRun', 'passed']);
});

test('portable acceptance fails before running if the update archive is missing', () => {
  const result = spawnSync(process.execPath, [fileURLToPath(launcher), 'portable'], {
    env: { ...env, PORTABLE_TEST_DIR: tmpdir(), PORTABLE_TEST_CODEX: process.execPath, PORTABLE_TEST_UPDATE: '' },
    encoding: 'utf8', timeout: 15_000,
  });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /PORTABLE_TEST_UPDATE/);
});
