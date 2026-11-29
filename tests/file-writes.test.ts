import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmod, link, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { Projects } from '../src/projects.ts';
import { buildServer } from '../src/server/app.ts';
import { initializeAuth } from '../src/server/auth.ts';
import { nativeProjects } from './fixtures/native-projects.ts';

async function fixture(t: TestContext) {
  const scratch = join(await realpath('.'), '.local');
  await mkdir(scratch, { recursive: true });
  assert.equal(await realpath(scratch), scratch);
  const dir = await mkdtemp(join(scratch, 'file-writes-'));
  const root = join(dir, 'work'), first = join(root, 'first'), second = join(root, 'second');
  await mkdir(first, { recursive: true });
  await mkdir(second);
  t.after(async () => {
    const rel = relative(scratch, await realpath(dir));
    assert.ok(rel && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
    await rm(dir, { recursive: true, force: true });
  });
  const projects = new Projects(root, true);
  const [project, other] = await projects.list();
  return { dir, root, first, second, projects, project, other };
}

test('text editing preserves encoding, BOM, uniform newlines, final line and permission bits', async t => {
  const { projects, project, first } = await fixture(t);
  const formats = [
    { bom: Buffer.alloc(0), newline: '\n', encode: (value: string) => Buffer.from(value), ends: '' },
    { bom: Buffer.from('efbbbf', 'hex'), newline: '\r\n', encode: (value: string) => Buffer.from(value), ends: '\n' },
    { bom: Buffer.from('fffe', 'hex'), newline: '\r', encode: (value: string) => Buffer.from(value, 'utf16le'), ends: '\n\n' },
    { bom: Buffer.from('feff', 'hex'), newline: '\r\n', encode: (value: string) => Buffer.from(value, 'utf16le').swap16(), ends: '' },
  ];
  for (const [i, { bom, newline, encode, ends }] of formats.entries()) {
    const path = 'text-' + i + '.txt', file = join(first, path);
    const bytes = (text: string) => Buffer.concat([bom, encode(text.replaceAll('\n', newline))]);
    const original = '旧文\nline' + ends, next = '新文😊\nline' + ends;
    await writeFile(file, bytes(original));
    if (process.platform !== 'win32') await chmod(file, 0o751);
    const edit = await projects.editFile(project.id, path);
    assert.deepEqual(edit, { path, text: original, version: createHash('sha256').update(bytes(original)).digest('hex'), workspaceId: project.id });
    const result = await projects.saveFile(project.id, { path, text: next, version: edit.version });
    assert.deepEqual(await readFile(file), bytes(next));
    assert.deepEqual(result, { path, version: createHash('sha256').update(bytes(next)).digest('hex') });
    if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o751);
  }
  assert.equal((await readdir(first)).length, formats.length, 'save must remove temporary entries');
});

test('save serializes competing versions and detects external changes, deletion and size limits', async t => {
  const { projects, project, first } = await fixture(t);
  const path = 'text.txt', file = join(first, path);
  await writeFile(file, 'initial');
  const { version } = await projects.editFile(project.id, path);
  const saves = await Promise.allSettled([
    projects.saveFile(project.id, { path, text: 'first', version }),
    projects.saveFile(project.id, { path, text: 'second', version }),
  ]);
  assert.equal(saves.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(saves.find(result => result.status === 'rejected')?.reason.code, 'FILE_VERSION_CONFLICT');
  assert.ok(['first', 'second'].includes(await readFile(file, 'utf8')));
  const current = await projects.editFile(project.id, path);
  await assert.rejects(projects.saveFile(project.id, { ...current, text: 'lines\n'.repeat(20_000) }), { code: 'FILE_TOO_LARGE' });
  await assert.rejects(projects.saveFile(project.id, { ...current, text: '文'.repeat(400_000) }), { code: 'FILE_TOO_LARGE' });
  for (const external of [Buffer.from([0, 1, 2]), Buffer.alloc(1024 * 1024 + 1, 'x')]) {
    await writeFile(file, external);
    await assert.rejects(projects.saveFile(project.id, { ...current, text: 'stale' }), { code: 'FILE_VERSION_CONFLICT' });
    assert.deepEqual(await readFile(file), external);
  }
  await rm(file);
  await assert.rejects(projects.saveFile(project.id, { ...current, text: 'stale' }), { code: 'FILE_VERSION_CONFLICT' });
  for (const [content, code] of [
    [Buffer.from([0, 1, 2]), 'FILE_READ_ONLY'],
    [Buffer.from([0xc0, 0xaf]), 'FILE_READ_ONLY'],
    ['mixed\nline\r\n', 'FILE_READ_ONLY'],
    ['a\r'.repeat(20_000), 'FILE_TOO_LARGE'],
    ['x'.repeat(1024 * 1024 + 1), 'FILE_TOO_LARGE'],
  ] as const) {
    await writeFile(file, content);
    await assert.rejects(projects.editFile(project.id, path), { code });
    assert.equal((await projects.readFile(project.id, path)).path, path);
  }
});

test('workspace mutations reject links, escapes, sensitive paths and destination collisions', async t => {
  const { projects, project, first, second } = await fixture(t);
  const id = project.id;
  assert.deepEqual(await projects.createFileEntry(id, { directory: '.', name: 'nested', type: 'directory' }), { path: 'nested', type: 'directory' });
  assert.deepEqual(await projects.createFileEntry(id, { directory: 'nested', name: 'note.txt', type: 'file' }), { path: 'nested/note.txt', type: 'file' });
  const note = join(first, 'nested', 'note.txt');
  await writeFile(note, 'protected');
  await assert.rejects(projects.createFileEntry(id, { directory: 'nested', name: 'note.txt', type: 'file' }), { code: 'FILE_EXISTS' });
  await mkdir(join(first, 'other'));
  await assert.rejects(projects.renameFileEntry(id, { path: 'nested', name: 'other' }), { code: 'FILE_EXISTS' });
  await assert.rejects(projects.deleteFileEntry(id, 'nested'), { code: 'DIRECTORY_NOT_EMPTY' });
  assert.equal(await readFile(note, 'utf8'), 'protected');
  assert.deepEqual(await projects.renameFileEntry(id, { path: 'nested', name: 'renamed' }), { path: 'renamed', type: 'directory' });
  assert.deepEqual(await projects.renameFileEntry(id, { path: 'renamed/note.txt', name: 'renamed.txt' }), { path: 'renamed/renamed.txt', type: 'file' });
  await projects.deleteFileEntry(id, 'renamed/renamed.txt');
  await projects.deleteFileEntry(id, 'renamed');
  await writeFile(join(second, 'outside.txt'), 'outside');
  await symlink(second, join(first, 'escape'), 'junction');
  await symlink(join(first, 'other'), join(first, 'inside-link'), 'junction');
  await link(join(second, 'outside.txt'), join(first, 'hardlink.txt'));
  for (const path of ['escape/outside.txt', 'inside-link', 'hardlink.txt', '.git/config', '.env.local', 'other/credentials.json']) {
    await assert.rejects(projects.editFile(id, path), { statusCode: 403 });
    await assert.rejects(projects.deleteFileEntry(id, path), { statusCode: 403 });
  }
  await assert.rejects(projects.createFileEntry(id, { directory: 'escape', name: 'new.txt', type: 'file' }), { statusCode: 403 });
  await assert.rejects(projects.createFileEntry(id, { directory: 'inside-link', name: 'new.txt', type: 'file' }), { statusCode: 403 });
  for (const path of [join(second, 'outside.txt'), '../second/outside.txt', '.', ...(process.platform === 'win32' ? ['.git.\\config', 'other:stream'] : [])]) {
    await assert.rejects(projects.deleteFileEntry(id, path), { statusCode: 400 });
  }
  for (const name of ['.', '..', 'other/a', 'other\\a']) {
    await assert.rejects(projects.createFileEntry(id, { directory: '', name, type: 'file' }), { statusCode: 400 });
  }
  await assert.rejects(projects.createFileEntry(id, { directory: '', name: 'secret.txt', type: 'file' }), { statusCode: 403 });
  await assert.rejects(projects.renameFileEntry(id, { path: 'other', name: '.env' }), { statusCode: 403 });
  const raced = await Promise.allSettled([
    projects.createFileEntry(id, { directory: '', name: 'claimed', type: 'file' }),
    projects.renameFileEntry(id, { path: 'other', name: 'claimed' }),
  ]);
  assert.equal(raced.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(raced.find(result => result.status === 'rejected')?.reason.code, 'FILE_EXISTS');
  assert.ok((await stat(join(first, 'other'))).isDirectory());
  assert.deepEqual(await readdir(second), ['outside.txt']);
  assert.equal(await readFile(join(second, 'outside.txt'), 'utf8'), 'outside');
});

test('authenticated file HTTP routes protect writes and reject a stale session workspace even when versions match', async t => {
  let server: Awaited<ReturnType<typeof buildServer>> | undefined;
  t.after(async () => server?.close());
  const { dir, root, first, second, projects, project, other } = await fixture(t);
  const appData = join(dir, 'data'), origin = 'http://localhost:3000';
  let cwd = first;
  const runtime = Object.assign(new EventEmitter(), nativeProjects(dir), {
    setViewerCount() {}, touch() {}, threadCwd: async () => cwd, close: async () => {},
  });
  const password = 'isolated-file-write-test';
  await initializeAuth(appData, password);
  const app = server = await buildServer({ dataDir: appData, origin, projects, runtime: runtime as any });
  const host = { host: 'localhost:3000' };
  const csrf = await app.inject({ url: '/api/auth/session', headers: host });
  const anonymous = { ...host, origin, 'x-csrf-token': csrf.json().csrfToken, cookie: (csrf.headers['set-cookie'] as string).split(';')[0] };
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', headers: anonymous, payload: { password } });
  assert.equal(login.statusCode, 200, login.body);
  const headers = { ...anonymous, cookie: anonymous.cookie + '; ' + (login.headers['set-cookie'] as string).split(';')[0] };
  const session = '/api/sessions/fixture-session/files', explicit = '/api/projects/' + project.id + '/files';
  const get = (base: string, path: string, workspaceId?: string) => app.inject({
    url: base + '/edit?' + new URLSearchParams({ path, ...(workspaceId ? { workspaceId } : {}) }), headers,
  });
  const post = (base: string, action: string, payload: object, access = headers) =>
    app.inject({ method: 'POST', url: base + '/' + action, headers: access, payload });
  const create = { directory: '', name: 'note.txt', type: 'file' };
  assert.equal((await app.inject({ url: explicit + '/edit?path=note.txt', headers: host })).statusCode, 401);
  assert.equal((await post(explicit, 'create', create, anonymous)).statusCode, 401);
  assert.equal((await post(explicit, 'create', create, { ...headers, origin: 'https://other.invalid' })).statusCode, 403);
  assert.equal((await post(explicit, 'create', create, { ...headers, 'x-csrf-token': '' })).statusCode, 403);
  assert.equal((await post(session, 'create', create)).statusCode, 400);
  const created = await post(explicit, 'create', create);
  assert.equal(created.statusCode, 200, created.body);
  assert.deepEqual(created.json(), { path: 'note.txt', type: 'file' });
  assert.equal((await post(explicit, 'create', create)).json().code, 'FILE_EXISTS');
  const opened = await get(session, 'note.txt', project.id);
  assert.equal(opened.statusCode, 200, opened.body);
  assert.equal(opened.headers['cache-control'], 'no-store');
  const { version, workspaceId } = opened.json();
  assert.equal(workspaceId, project.id);
  assert.equal((await post(explicit, 'save', { path: 'note.txt', text: '文'.repeat(400_000), version })).json().code, 'FILE_TOO_LARGE');
  assert.equal((await post(explicit, 'save', { path: 'note.txt', text: '文'.repeat(2_200_000), version })).statusCode, 413);
  await writeFile(join(second, 'note.txt'), '');
  cwd = second;
  const save = { path: 'note.txt', version, workspaceId, text: 'safe draft' };
  for (const [action, payload] of [['save', save], ['rename', { path: 'note.txt', name: 'moved', workspaceId }], ['delete', { path: 'note.txt', workspaceId }], ['create', { ...create, name: 'stale.txt', workspaceId }]] as const) {
    const response = await post(session, action, payload);
    assert.equal(response.statusCode, 409, response.body);
    assert.equal(response.json().code, 'WORKSPACE_CHANGED');
  }
  assert.equal((await get(session, 'note.txt', project.id)).json().code, 'WORKSPACE_CHANGED');
  assert.equal((await get(session, 'note.txt', other.id)).json().workspaceId, other.id);
  const text = '文'.repeat(70_000) + '\n';
  const saved = await post(explicit, 'save', { ...save, text });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(await readFile(join(first, 'note.txt'), 'utf8'), text);
  const maxBytes = 1024 * 1024;
  const maxEscaped = await app.inject({
    method: 'POST', url: explicit + '/save', headers: { ...headers, 'content-type': 'application/json' },
    payload: '{"path":"note.txt","version":' + JSON.stringify(saved.json().version)
      + ',"text":"' + '\\u0061'.repeat(maxBytes) + '"}',
  });
  assert.equal(maxEscaped.statusCode, 200, maxEscaped.body);
  assert.deepEqual(await readFile(join(first, 'note.txt')), Buffer.alloc(maxBytes, 'a'));
  assert.equal(await readFile(join(second, 'note.txt'), 'utf8'), '');
  assert.deepEqual(await readdir(second), ['note.txt']);
  assert.equal((await post(explicit, 'save', save)).json().code, 'FILE_VERSION_CONFLICT');
  cwd = root;
  assert.equal((await get('/api/files', 'first/note.txt')).statusCode, 403);
  assert.equal((await get(session, 'first/note.txt')).statusCode, 403);
  assert.equal((await post('/api/files', 'create', create)).statusCode, 403);
  assert.equal((await post(session, 'create', { ...create, workspaceId })).statusCode, 403);
  cwd = first;
  for (const path of ['.env', '../second/note.txt']) {
    const forbidden = await post(explicit, 'delete', { path });
    assert.ok([400, 403].includes(forbidden.statusCode), forbidden.body);
  }
  const renamed = await post(session, 'rename', { path: 'note.txt', name: 'renamed.txt', workspaceId });
  assert.equal(renamed.statusCode, 200, renamed.body);
  assert.deepEqual(renamed.json(), { path: 'renamed.txt', type: 'file' });
  assert.equal((await post(session, 'delete', { path: 'renamed.txt', workspaceId })).statusCode, 200);
  assert.deepEqual(await readdir(first), []);
});
