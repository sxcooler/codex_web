import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdir, mkdtemp, readFile, readdir, writeFile} from 'node:fs/promises';
import {basename, dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const local = fileURLToPath(new URL('../.local/', import.meta.url));
const launcher = fileURLToPath(new URL('../scripts/native-qa.ts', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/native-qa.mjs', import.meta.url));

test('native QA passes separate fresh roots to the Web entry and the app-server', async () => {
  await mkdir(local, {recursive: true});
  const daily = await mkdtemp(join(local, 'native-qa-daily-fixture-'));
  await writeFile(join(daily, 'auth.json'), 'fake-daily-login');
  const result = spawnSync(process.execPath, [launcher, fixture], {
    encoding: 'utf8', timeout: 15_000,
    env: {...process.env, CODEX_HOME: daily, CODEX_SQLITE_HOME: daily, WEB_DATA_DIR: daily,
      WORK_ROOT: daily, OPENAI_API_KEY: 'fake-inherited-key', CODEX_API_KEY: 'fake-inherited-key'},
  });
  assert.equal(result.status, 0, result.stderr || String(result.error));
  const {scenario, native, catalog} = JSON.parse(result.stdout);
  const {codexHome, sqliteHome, workRoot, dataDir} = scenario;
  assert.equal(new Set([codexHome, sqliteHome, workRoot, dataDir]).size, 4);
  for (const folder of [codexHome, sqliteHome, workRoot, dataDir]) {
    assert.equal(dirname(folder), scenario.runDir);
    assert.notEqual(folder, daily);
  }
  assert.equal(dirname(scenario.runDir), dirname(daily));
  assert.match(basename(scenario.runDir), /^native-qa-/);
  assert.deepEqual(native, {codexHome, sqliteHome, workRoot, dataDir, hasApiKey: false});
  assert.deepEqual(await readdir(workRoot), []);
  assert.deepEqual(catalog.projects, []);
  assert.deepEqual(catalog.workspaces, []);
  assert.ok((await readdir(dataDir)).includes('metadata.sqlite'));
  assert.deepEqual(await readdir(sqliteHome), ['fixture.sqlite']);
  assert.deepEqual(await readdir(codexHome), ['config.toml']);
  const config = await readFile(join(codexHome, 'config.toml'), 'utf8');
  assert.ok(config.includes(`sqlite_home = ${JSON.stringify(sqliteHome)}`));
  assert.match(config, /^cli_auth_credentials_store = "file"$/m);
  assert.deepEqual(await readdir(daily), ['auth.json']);
  assert.equal(await readFile(join(daily, 'auth.json'), 'utf8'), 'fake-daily-login');
});

test('the QA runtime rejects direct execution and an unexpected native home before project RPCs', async () => {
  const direct = spawnSync(process.execPath, [fixture], {
    encoding: 'utf8', timeout: 15_000, env: {...process.env, CODEX_WEB_NATIVE_QA_ROOT: ''},
  });
  assert.notEqual(direct.status, 0);
  assert.match(direct.stderr, /通过 scripts\/native-qa\.ts 启动/);

  await mkdir(local, {recursive: true});
  const log = join(await mkdtemp(join(local, 'native-qa-observer-')), 'rpc');
  const wrongHome = spawnSync(process.execPath, [launcher, fixture, 'wrong-home'], {
    encoding: 'utf8', timeout: 15_000, env: {...process.env, NATIVE_QA_FIXTURE_RPC_LOG: log},
  });
  assert.notEqual(wrongHome.status, 0);
  assert.match(wrongHome.stderr, /原生运行时返回的 CODEX_HOME 与本次 QA 目录不一致/);
  assert.equal(await readFile(log, 'utf8'), 'initialize\n');
});
