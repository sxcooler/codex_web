import {spawn} from 'node:child_process';
import {mkdir, mkdtemp, realpath, writeFile} from 'node:fs/promises';
import {basename, dirname, isAbsolute, join, relative, resolve} from 'node:path';
import type {Runtime} from '../src/codex/runtime.ts';

const qaRoot = async () => join(await realpath(resolve(import.meta.dirname, '..')), '.local');
const samePath = (a: string, b: string) => relative(a, b) === '';

function qaPaths(runDir: string) {
  return {runDir, codexHome: join(runDir, 'codex'), sqliteHome: join(runDir, 'sqlite'),
    workRoot: join(runDir, 'work'), dataDir: join(runDir, 'web')};
}

export async function nativeQaPaths() {
  const root = await qaRoot();
  const runDir = process.env.CODEX_WEB_NATIVE_QA_ROOT;
  if (!runDir || !isAbsolute(runDir) || !samePath(dirname(runDir), root) || !basename(runDir).startsWith('native-qa-')) {
    throw new Error('请通过 scripts/native-qa.ts 启动原生 QA。');
  }
  const paths = qaPaths(runDir);
  const dirs = [[process.env.CODEX_HOME, paths.codexHome], [process.env.CODEX_SQLITE_HOME, paths.sqliteHome],
    [process.env.WORK_ROOT, paths.workRoot], [process.env.WEB_DATA_DIR, paths.dataDir]] as const;
  if (!samePath(await realpath(runDir), runDir)) throw new Error('原生 QA 目录不能指向本次运行目录之外。');
  for (const [configured, expected] of dirs) {
    if (configured !== expected || !samePath(await realpath(expected), expected)) {
      throw new Error('原生 QA 的 Codex、SQLite、工作区和 Web 数据目录必须指向本次运行的独立目录。');
    }
  }
  return paths;
}

export async function openNativeQaRuntime(options: Omit<ConstructorParameters<typeof Runtime>[0], 'cwd'>) {
  const paths = await nativeQaPaths();
  const {Runtime} = await import('../src/codex/runtime.ts');
  const runtime = new Runtime({...options, cwd: paths.workRoot});
  try {
    const actual = await runtime.configurationHome();
    if (!actual || !samePath(actual, paths.codexHome)) {
      throw new Error('原生运行时返回的 CODEX_HOME 与本次 QA 目录不一致。');
    }
    return {runtime, paths};
  } catch (error) {
    await runtime.close();
    throw error;
  }
}

if (import.meta.main) {
  const [, , entry, ...args] = process.argv;
  if (!entry) throw new Error('用法：node scripts/native-qa.ts <QA 入口> [参数]');
  const root = await qaRoot();
  await mkdir(root, {recursive: true});
  if (!samePath(await realpath(root), root)) throw new Error('原生 QA 要求工作树内的 .local 目录。');
  const paths = qaPaths(await mkdtemp(join(root, 'native-qa-')));
  await Promise.all([paths.codexHome, paths.sqliteHome, paths.workRoot, paths.dataDir].map(path => mkdir(path)));
  await writeFile(join(paths.codexHome, 'config.toml'),
    `sqlite_home = ${JSON.stringify(paths.sqliteHome)}\ncli_auth_credentials_store = "file"\n`, {flag: 'wx'});
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^(?:(?:CODEX|OPENAI|CHATGPT)_|NODE_OPTIONS$|WORK_ROOT$|WEB_DATA_DIR$)/i.test(name)));
  Object.assign(env, {CODEX_WEB_NATIVE_QA_ROOT: paths.runDir, CODEX_HOME: paths.codexHome,
    CODEX_SQLITE_HOME: paths.sqliteHome, WORK_ROOT: paths.workRoot, WEB_DATA_DIR: paths.dataDir});
  const child = spawn(process.execPath, [resolve(entry), ...args], {env, stdio: 'inherit'});
  process.exitCode = await new Promise<number>((done, reject) => {
    child.once('error', reject).once('close', code => done(code ?? 1));
  });
}
