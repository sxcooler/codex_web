import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { run } from 'node:test';
import { fileURLToPath } from 'node:url';

type TestCase = { file: string; name: string };
type Status = 'passed' | 'failed' | 'skipped' | 'notRun';
const repo = fileURLToPath(new URL('../', import.meta.url));
const linuxCases: TestCase[] = [
  ...['legacy', 'default', 'diagnostics'].map(mode => ({
    file: 'linux-service.test.ts',
    name: `Linux ${mode} foreground start is exclusive and stop verifies PID identity without killing unrelated Node`,
  })),
  { file: 'linux-service.test.ts', name: 'Linux stop refuses unexpected Node flags even with this entry, cwd and PID record' },
  { file: 'linux-service.test.ts', name: 'Linux user systemd starts and stops the isolated workspace with its child process' },
  { file: 'linux-service.test.ts', name: 'Linux Serve helper preserves config and refuses existing mappings or failed CLI operations' },
  { file: 'projectless-files-api.test.ts', name: 'Linux file-only scopes preserve native colon filenames' },
  { file: 'projects.test.ts', name: 'Linux projects preserve case and native filenames while rejecting escapes' },
];
const portableCase = { file: 'portable-package.test.ts', name: 'extracted release runs with bundled Node and isolated data' };

export async function runRequiredTests(required: readonly TestCase[]) {
  const cases = required.map(({ file, name }) => ({ file: resolve(file), name, status: 'notRun' as Status }));
  const names = [...new Set(cases.map(({ name }) => name))];
  const results = run({
    files: [...new Set(cases.map(({ file }) => file))],
    testNamePatterns: names.map(name => new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`)),
    concurrency: 1,
  });
  let success = false;
  for await (const event of results) {
    if (event.type === 'test:summary' && !event.data.file) success = event.data.success;
    if (event.type === 'test:fail') console.error(event.data.details.error);
    if (event.type === 'test:stdout' || event.type === 'test:stderr') process.stderr.write(event.data.message);
    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue;
    const { file, name, skip, todo } = event.data;
    const expected = cases.find(test => test.file === file && test.name === name);
    if (!expected) continue;
    if (expected.status !== 'notRun' || event.type === 'test:fail') expected.status = 'failed';
    else expected.status = skip !== undefined || todo !== undefined ? 'skipped' : 'passed';
  }
  const counts = { required: cases.length, passed: 0, failed: 0, skipped: 0, notRun: 0 };
  for (const { status } of cases) counts[status]++;
  console.log(JSON.stringify({ ...counts, cases }));
  return success && counts.passed === counts.required;
}

async function verify(variant: string) {
  const runCases = (cases: readonly TestCase[]) => runRequiredTests(cases.map(({ file, name }) => ({ file: join(repo, 'tests', file), name })));
  if (variant === 'linux') {
    assert.equal(process.platform, 'linux', 'Use a Linux host or WSL');
    const filesystems = execFileSync('stat', ['-f', '-c', '%T', '--', repo, tmpdir()], { encoding: 'utf8' });
    assert.doesNotMatch(filesystems, /^(v9fs|9p|wslfs|fuseblk|ntfs|msdos|exfat|cifs|smb2)$/m, 'Use the native Linux filesystem for the checkout and TMPDIR');
    execFileSync('systemctl', ['--user', 'show', '-p', 'Version', '--value'], { timeout: 5_000 });
    process.env.LINUX_SERVICE_TEST_SYSTEMD = '1';
    return runCases(linuxCases);
  }
  assert.equal(variant, 'portable', 'Use linux or portable');
  const scenario=process.env.PORTABLE_TEST_AGENT??'codex';
  assert.ok(['codex','antigravity','none'].includes(scenario),'Select codex, antigravity or none for PORTABLE_TEST_AGENT');
  const variables = ['PORTABLE_TEST_DIR','PORTABLE_TEST_UPDATE',...(scenario==='none'?[]:[scenario==='codex'?'PORTABLE_TEST_CODEX':'PORTABLE_TEST_AGY'])];
  for (const key of variables) assert.ok(isAbsolute(process.env[key] ?? ''), `Set ${key} to an absolute path`);
  const [directory, update, binary] = variables.map(key => process.env[key]!);
  assert.ok((await stat(directory)).isDirectory(), 'Use a fresh extracted package directory');
  for (const file of binary?[binary,update]:[update]) assert.ok((await stat(file)).isFile(), `Expected a file: ${file}`);
  const manifest = async () => JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'));
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
  const before = await manifest();
  assert.equal(before.platform, `${process.platform}-${process.arch}`, 'Extract the package for this platform');
  assert.equal(before.sourceCommit, commit, 'Build the portable package from the current Git commit');
  if (!await runCases([portableCase])) return false;
  assert.equal((await manifest()).sourceCommit, commit, 'Use the update archive from the current Git commit');
  return true;
}

if (import.meta.main) {
  try {
    if (!await verify(process.argv[2])) process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
