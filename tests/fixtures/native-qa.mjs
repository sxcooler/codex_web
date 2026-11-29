import {appendFile, readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';

if (process.argv[2] === 'peer') {
  const {CODEX_HOME: codexHome, CODEX_SQLITE_HOME: sqliteHome, WEB_DATA_DIR: dataDir} = process.env;
  for await (const line of createInterface({input: process.stdin})) {
    const {id, method} = JSON.parse(line);
    if (id === undefined) continue;
    if (process.env.NATIVE_QA_FIXTURE_RPC_LOG) await appendFile(process.env.NATIVE_QA_FIXTURE_RPC_LOG, `${method}\n`);
    if (method === 'initialize') {
      const home = process.argv[3] === 'wrong-home' ? process.cwd() : codexHome;
      console.log(JSON.stringify({id, result: {codexHome: home, userAgent: 'codex-cli/fixture'}}));
    } else if (method === 'project/list') {
      const db = new DatabaseSync(join(sqliteHome, 'fixture.sqlite'));
      db.exec('CREATE TABLE fixture (value INTEGER)');
      db.close();
      const native = {codexHome, sqliteHome, dataDir, workRoot: process.cwd(),
        hasApiKey: Object.keys(process.env).some(key => /^(OPENAI|CODEX)_API_KEY$/i.test(key))};
      await writeFile(join(dataDir, 'fixture-web-data'), JSON.stringify(native));
      console.log(JSON.stringify({id, result: {data: []}}));
    } else {
      console.log(JSON.stringify({id, error: {code: -32601, message: `Unexpected ${method}`}}));
    }
  }
} else {
  const {openNativeQaRuntime} = await import('../../scripts/native-qa.ts');
  const {runtime, paths: scenario} = await openNativeQaRuntime({executable: process.execPath,
    args: [fileURLToPath(import.meta.url), 'peer', ...process.argv.slice(2)]});
  let app;
  try {
    const {default: Fastify} = await import('fastify');
    const {Projects} = await import('../../src/projects.ts');
    const {registerApi} = await import('../../src/server/api.ts');
    app = Fastify();
    registerApi(app, {dataDir: scenario.dataDir, runtime, projects: new Projects(scenario.workRoot), authenticated: () => () => true});
    const response = await app.inject('/api/project-catalog');
    const catalog = response.json();
    if (response.statusCode !== 200 || catalog.state !== 'ready') throw new Error(response.body);
    const native = JSON.parse(await readFile(join(scenario.dataDir, 'fixture-web-data'), 'utf8'));
    console.log(JSON.stringify({scenario, native, catalog}));
  } finally {
    await app?.close();
    await runtime.close();
  }
}
