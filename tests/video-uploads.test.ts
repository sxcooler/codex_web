import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { setImmediate as nextTick } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { Runtime } from '../src/codex/runtime.ts';
import { Projects } from '../src/projects.ts';
import { buildServer } from '../src/server/app.ts';
import { initializeAuth } from '../src/server/auth.ts';
import { readUploadParts } from '../src/server/upload-multipart.ts';
import { createUploadService } from '../src/server/uploads.ts';

const origin = 'http://localhost:3000';
const password = 'video-upload-test-password';
const boundary = 'video-fixture-boundary';
const maxFileBytes = 15 * 1024 * 1024;
type Part = { name: string; mime?: string; data: Buffer };

const fixture = (name: string) => readFile(new URL(`./fixtures/video/${name}`, import.meta.url));
const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

async function setup(t: TestContext, createRuntime?: (dir: string) => Runtime) {
  const dir = await mkdtemp(join(tmpdir(), 'video-uploads-'));
  let app: Awaited<ReturnType<typeof buildServer>> | undefined;
  let database: DatabaseSync | undefined;
  t.after(async () => {
    database?.close();
    await app?.close();
    await rm(dir, { recursive: true, force: true });
  });
  async function start() {
    const runtime = createRuntime?.(dir) ?? Object.assign(new EventEmitter(), { close: async () => {}, setViewerCount() {}, touch() {}, models: async () => ({ data: [] }), modelSnapshot: () => ({ data: [], revision: 1 }) });
    const server = app = await buildServer({ dataDir: dir, origin, projects: new Projects(dir), runtime: runtime as never });
    runtime.setViewerCount(1);
    return { app: server, runtime };
  }
  await initializeAuth(dir, password);
  const { app: server, runtime } = await start();
  const db = database = new DatabaseSync(join(dir, 'uploads.sqlite'));
  const session = await app.inject({ url: '/api/auth/session', headers: { host: 'localhost:3000' } });
  const headers = { host: 'localhost:3000', origin, 'x-csrf-token': session.json().csrfToken, cookie: String(session.headers['set-cookie']).split(';')[0] };
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', headers, payload: { password } });
  assert.equal(login.statusCode, 200, login.payload);
  headers.cookie += '; ' + String(login.headers['set-cookie']).split(';')[0];

  function upload(...parts: Part[]) {
    const payload = Buffer.concat([
      ...parts.flatMap(({ name, mime, data }) => [
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\n${mime === undefined ? '' : `Content-Type: ${mime}\r\n`}\r\n`),
        data, Buffer.from('\r\n'),
      ]),
      Buffer.from(`--${boundary}--\r\n`),
    ]);
    return server.inject({ method: 'POST', url: '/api/uploads', headers: { ...headers, 'content-type': `multipart/form-data; boundary=${boundary}` }, payload });
  }

  async function assertNoUploads() {
    assert.deepEqual(await readdir(join(dir, 'uploads')), []);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM uploads').get()!.count, 0);
  }

  async function restart() {
    await app?.close();
    return start();
  }

  return { app: server, database: db, headers, upload, assertNoUploads, dir, runtime, restart };
}

test('video uploads retain original bytes and canonical MIME through authenticated upload, persistence, and download', async t => {
  const { app, database, headers, upload } = await setup(t);
  const mp4 = await fixture('sample.mp4');
  assert.ok(mp4.indexOf('moov') > mp4.indexOf('mdat'));
  for (const [name, declaredMime, mime, data] of [
    ['Clip.MP4', undefined, 'video/mp4', mp4],
    ['recording.mov', 'application/octet-stream', 'video/quicktime', await fixture('sample.mov')],
    ['screen.webm', '', 'video/webm', await fixture('sample.webm')],
    ['copied.mov', 'video/quicktime', 'video/quicktime', mp4],
    ['fragmented.mp4', 'video/mp4', 'video/mp4', await fixture('fragmented.mp4')],
    ['browser.mp4', 'video/mp4', 'video/mp4', await fixture('edge-recording.mp4')],
    ['pcm.mov', 'video/quicktime', 'video/quicktime', gunzipSync(await fixture('pcm24s.mov.gz'))],
  ] as const) {
    const response = await upload({ name, mime: declaredMime, data });
    assert.equal(response.statusCode, 200, `${name}: ${response.payload}`);
    const { uploadId, ...metadata } = response.json();
    assert.deepEqual(metadata, { name, mime, size: data.length, kind: 'file' });
    const stored = database.prepare('SELECT original_name, mime, size, sha256 FROM uploads WHERE id=?').get(uploadId);
    assert.deepEqual({ ...stored }, { original_name: name, mime, size: data.length, sha256: sha256(data) });
    const url = `/api/uploads/${uploadId}`;
    const denied = await app.inject({ url, headers: { host: headers.host } });
    assert.equal(denied.statusCode, 401);
    const download = await app.inject({ url, headers });
    assert.equal(download.statusCode, 200);
    assert.equal(download.headers['content-type'], mime);
    assert.equal(download.headers['cache-control'], 'no-store');
    assert.equal(download.headers['x-content-type-options'], 'nosniff');
    assert.equal(download.headers['content-disposition'], `attachment; filename*=UTF-8''${name}`);
    assert.equal(sha256(download.rawPayload), sha256(data));
  }
});

test('unsafe or unrecognizable video fails with a stable reason and rolls back the whole request', async t => {
  const { upload, assertNoUploads } = await setup(t);
  const mp4 = await fixture('sample.mp4');
  const webm = await fixture('sample.webm');
  const outside = Buffer.from(mp4);
  outside.writeUInt32BE(outside.length + 1, outside.indexOf('stco') + 12);
  const external = Buffer.from(mp4);
  external.writeUInt32BE(0, external.indexOf('url ') + 4);
  const externalMovie = Buffer.concat([mp4, Buffer.from([0, 0, 0, 8, 0x72, 0x6d, 0x72, 0x61])]);
  externalMovie.writeUInt32BE(mp4.readUInt32BE(mp4.indexOf('moov') - 4) + 8, mp4.indexOf('moov') - 4);
  const noMedia = Buffer.from(mp4);
  noMedia.write('free', noMedia.indexOf('mdat'));
  const matroska = Buffer.from(webm);
  matroska.write('mkv!', matroska.indexOf('webm'));
  for (const [name, mime, data, code] of [
    ['movie.avi', 'video/x-msvideo', mp4, 'UPLOAD_TYPE_UNSUPPORTED'],
    ['renamed.txt', 'application/octet-stream', mp4, 'UPLOAD_TYPE_UNSUPPORTED'],
    ['movie.mp4', 'text/plain', mp4, 'UPLOAD_TYPE_MISMATCH'],
    ['movie.mp4', 'video/quicktime', mp4, 'UPLOAD_TYPE_MISMATCH'],
    ['movie.mp4', 'video/mp4', webm, 'UPLOAD_TYPE_MISMATCH'],
    ['movie.webm', 'video/webm', mp4, 'UPLOAD_TYPE_MISMATCH'],
    ['movie.webm', 'video/webm', matroska, 'UPLOAD_TYPE_MISMATCH'],
    ['movie.mp4', 'video/mp4', Buffer.from('renamed text'), 'UPLOAD_VIDEO_INVALID'],
    ['movie.mp4', 'video/mp4', mp4.subarray(0, 32), 'UPLOAD_VIDEO_INVALID'],
    ['movie.mp4', 'video/mp4', mp4.subarray(0, -3), 'UPLOAD_VIDEO_INVALID'],
    ['movie.mp4', 'video/mp4', await fixture('audio.mp4'), 'UPLOAD_VIDEO_INVALID'],
    ['movie.mp4', 'video/mp4', noMedia, 'UPLOAD_VIDEO_INVALID'],
    ['movie.mp4', 'video/mp4', outside, 'UPLOAD_VIDEO_INVALID'],
    ['movie.mp4', 'video/mp4', external, 'UPLOAD_VIDEO_INVALID'],
    ['movie.mov', 'video/quicktime', externalMovie, 'UPLOAD_VIDEO_INVALID'],
    ['movie.webm', 'video/webm', webm.subarray(0, -10), 'UPLOAD_VIDEO_INVALID'],
  ] as const) {
    const response = await upload({ name: 'valid.mp4', mime: 'video/mp4', data: mp4 }, { name, mime, data });
    assert.equal(response.statusCode, 400, `${name}: ${response.payload}`);
    assert.equal(response.json().code, code, `${name} ${mime} (${data.length} bytes): ${response.payload}`);
    await assertNoUploads();
  }
  const otherValidation = await upload({ name: 'document.pdf', mime: 'application/pdf', data: Buffer.from('not a PDF') });
  assert.equal(otherValidation.statusCode, 400);
  assert.equal(otherValidation.json().code, 'UPLOAD_TYPE_MISMATCH');
});

test('video uploads retain per-file, multipart count, and private quota boundaries', async t => {
  const { database, upload, assertNoUploads } = await setup(t);
  const mp4 = await fixture('sample.mp4');
  const video = (data: Buffer) => ({ name: 'limit.mp4', mime: 'video/mp4', data });
  const free = Buffer.alloc(maxFileBytes - mp4.length);
  free.writeUInt32BE(free.length, 0);
  free.write('free', 4);
  const maximum = Buffer.concat([mp4, free]);
  const tooLarge = await upload(video(Buffer.concat([maximum, Buffer.alloc(1)])));
  assert.equal(tooLarge.statusCode, 413, tooLarge.payload);
  assert.match(tooLarge.json().error, /15728640/);
  const tooMany = await upload(...Array.from({ length: 6 }, () => video(mp4)));
  assert.equal(tooMany.statusCode, 400, tooMany.payload);
  assert.equal(tooMany.json().code, 'UPLOAD_TOO_MANY_FILES');
  await assertNoUploads();

  database.exec("INSERT INTO uploads(id,owner_id,original_name,mime,size,sha256,relative_path,created_at) VALUES ('existing','administrator','existing.txt','text/plain',1073741824,'unknown','existing.txt',0)");
  const quota = await upload(video(mp4));
  assert.equal(quota.statusCode, 507, quota.payload);
  assert.match(quota.json().error, /quota/i);
  database.exec("DELETE FROM uploads WHERE id='existing'");
  await assertNoUploads();

  const fits = await upload(video(maximum), ...Array.from({ length: 4 }, () => video(mp4)));
  assert.equal(fits.statusCode, 200, fits.payload);
  assert.deepEqual(fits.json().uploads.map((item: { size: number }) => item.size), [maxFileBytes, mp4.length, mp4.length, mp4.length, mp4.length]);
});

test('chunked browser FormData retains the Unicode filename and a truncated multipart request rolls back', async t => {
  const { app, headers, assertNoUploads } = await setup(t);
  const mp4 = await fixture('sample.mp4');
  const name = '屏幕录制'.repeat(44) + '.MP4';
  const form = new FormData();
  form.append('file', new Blob([mp4], { type: 'video/mp4' }), name);
  form.append('file', new Blob([png], { type: 'image/png' }), 'second.png');
  const serialized = new Request(origin, { method: 'POST', body: form });
  const multipart = Buffer.from(await serialized.arrayBuffer());
  function post(chunks: Buffer[]) {
    return app.inject({ method: 'POST', url: '/api/uploads', headers: {
      ...headers, 'content-type': serialized.headers.get('content-type')!, 'transfer-encoding': 'chunked',
    }, payload: Readable.from(chunks) });
  }

  const incomplete = await post([multipart.subarray(0, -100)]);
  assert.equal(incomplete.statusCode, 400);
  assert.equal(incomplete.json().code, 'REQUEST_VALIDATION_FAILED');
  await assertNoUploads();
  const videoMime = multipart.indexOf('video/mp4');
  const wrong = Buffer.concat([multipart.subarray(0, videoMime), Buffer.from('text/plain'), multipart.subarray(videoMime + 'video/mp4'.length)]);
  for (const offset of [1, 2, 3]) {
    const cut = wrong.indexOf('\r\n\r\n') + offset;
    const bad = await post([wrong.subarray(0, cut), wrong.subarray(cut)]);
    assert.equal(bad.statusCode, 400, bad.payload);
    assert.equal(bad.json().code, 'UPLOAD_TYPE_MISMATCH');
    await assertNoUploads();
  }
  const headerEnd = multipart.indexOf('\r\n\r\n', multipart.indexOf('image/png'));
  for (const offset of [1, 2, 3]) {
    const cut = headerEnd + offset;
    const accepted = await post([multipart.subarray(0, cut), multipart.subarray(cut)]);
    assert.equal(accepted.statusCode, 200, accepted.payload);
    assert.deepEqual(accepted.json().uploads.map((item: { name: string }) => item.name), [name, 'second.png']);
    const download = await app.inject({ url: `/api/uploads/${accepted.json().uploads[0].uploadId}`, headers });
    assert.equal(download.headers['content-disposition'], `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
    assert.deepEqual(download.rawPayload, mp4);
  }
});

test('multipart receipt waits for raw EOF even after an otherwise complete final boundary', async () => {
  const head = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="notes.txt"\r\nContent-Type: text/plain\r\n\r\n`;
  const end = Promise.withResolvers<void>();
  const consumed = Promise.withResolvers<void>();
  const source = Readable.from((async function* () {
    yield Buffer.from(`${head}Normal notes\r\n--${boundary}--\r\n`);
    await end.promise;
    source.emit('aborted');
  })());
  const message = Object.assign(source, { headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } }) as unknown as IncomingMessage;
  let finished = false;
  const reading = (async () => {
    for await (const part of readUploadParts(message, { maxBatchBytes: 256, maxFiles: 1 })) {
      for await (const _ of part.data) { /* Drain the file independently of the rest of the request. */ }
      consumed.resolve();
    }
    finished = true;
  })();
  const outcome = reading.then(() => undefined, error => error);
  await consumed.promise;
  await nextTick();
  const finishedBeforeEnd = finished;
  end.resolve();
  assert.equal(finishedBeforeEnd, false);
  assert.match(String(await outcome), /Invalid multipart upload/);
});

const nativeFixture = fileURLToPath(new URL('./fixtures/runtime-server.mjs', import.meta.url));

function createNativeRuntime(dir: string) {
  return new Runtime({ executable: process.execPath, args: [nativeFixture, 'steering'], cwd: dir });
}

test('video-only creation, mixed messages, and steering send private file references to the native runtime', async t => {
  const { app, headers, upload, dir, runtime } = await setup(t, createNativeRuntime);
  const mp4 = await fixture('sample.mp4');
  const webm = await fixture('sample.webm');
  const native = runtime as any;
  const create = (payload: object) => app.inject({ url: '/api/sessions', method: 'POST', headers, payload });
  const send = (threadId: string, payload: object) => app.inject({ url: `/api/sessions/${threadId}/messages`, method: 'POST', headers, payload });
  async function uploadId(input: Part) {
    const response = await upload(input);
    assert.equal(response.statusCode, 200, response.payload);
    return response.json().uploadId as string;
  }
  async function fileRef(item: { type: string; text: string }, id: string, name: string, suffix: string, original: Buffer) {
    const path = join(dir, 'uploads', id + suffix);
    assert.equal(item.type, 'text');
    assert.ok(item.text.includes(JSON.stringify(name)));
    assert.ok(item.text.includes(JSON.stringify(path)));
    assert.equal(sha256(await readFile(path)), sha256(original));
  }

  const first = await uploadId({ name: 'original.MP4', data: mp4 });
  const newSession = await create({ clientRequestId: 'create-video-only', prompt: '', attachmentIds: [first] });
  assert.equal(newSession.statusCode, 200, newSession.payload);
  const videoOnlyInput = (await native.call('fixture/stats', {})).lastTurn.input;
  assert.equal(videoOnlyInput.length, 1);
  await fileRef(videoOnlyInput[0], first, 'original.MP4', '.MP4', mp4);

  const idleSession = await create({ clientRequestId: 'create-idle-for-video' });
  assert.equal(idleSession.statusCode, 200, idleSession.payload);
  const { threadId } = idleSession.json();
  const second = await uploadId({ name: 'mixed.webm', mime: 'video/webm', data: webm });
  const image = await uploadId({ name: 'still.png', mime: 'image/png', data: png });
  const mixed = await send(threadId, { clientRequestId: 'send-mixed-video', text: 'hold', attachmentIds: [second, image] });
  assert.equal(mixed.statusCode, 200, mixed.payload);
  const mixedInput = (await native.call('fixture/stats', {})).lastTurn.input;
  assert.deepEqual(mixedInput.map((item: { type: string }) => item.type), ['text', 'text', 'localImage']);
  assert.equal(mixedInput[0].text, 'hold');
  await fileRef(mixedInput[1], second, 'mixed.webm', '.webm', webm);
  assert.deepEqual(mixedInput[2], { type: 'localImage', path: join(dir, 'uploads', image + '.png') });

  const third = await uploadId({ name: 'during-turn.mp4', mime: 'video/mp4', data: mp4 });
  const followup = { clientRequestId: 'steer-with-video', text: '', expectedTurnId: mixed.json().turnId, attachmentIds: [third] };
  const steered = await send(threadId, followup);
  assert.equal(steered.statusCode, 200, steered.payload);
  assert.equal(steered.json().status, 'steered');
  assert.deepEqual((await send(threadId, followup)).json(), steered.json());
  const snapshot = await app.inject({ url: `/api/sessions/${threadId}`, headers });
  assert.equal(snapshot.statusCode, 200, snapshot.payload);
  const steeredItems = snapshot.json().thread.turns.flatMap((turn: any) => turn.items).filter((item: any) => item.clientId === followup.clientRequestId);
  assert.equal(steeredItems.length, 1);
  assert.equal(steeredItems[0].content.length, 1);
  await fileRef(steeredItems[0].content[0], third, 'during-turn.mp4', '.mp4', mp4);
  assert.deepEqual(new Set(snapshot.json().attachmentPreviews.map((item: any) => item.uploadId)), new Set([second, image, third]));
});

test('a rejected video send releases its claim and a lost reply is reconciled from the confirmed native user item', async t => {
  const { app, database, headers, upload, runtime } = await setup(t, createNativeRuntime);
  const mp4 = await fixture('sample.mp4');
  const response = await upload({ name: 'recover.mp4', data: mp4 });
  assert.equal(response.statusCode, 200, response.payload);
  const id = response.json().uploadId;
  const row = () => database.prepare('SELECT claimed_request_id AS request, accepted_at AS accepted FROM uploads WHERE id=?').get(id)!;
  const session = await app.inject({ url: '/api/sessions', method: 'POST', headers, payload: { clientRequestId: 'create-for-recovery' } });
  assert.equal(session.statusCode, 200, session.payload);
  const { threadId } = session.json();
  const send = (clientRequestId: string, text: string) => app.inject({ url: `/api/sessions/${threadId}/messages`, method: 'POST', headers, payload: { clientRequestId, text, attachmentIds: [id] } });
  const rejected = await send('explicit-rejection', 'fixture:reject-input');
  assert.equal(rejected.statusCode, 400, rejected.payload);
  assert.equal(rejected.json().code, 'RUNTIME_TURN_REJECTED');
  assert.deepEqual({ ...row() }, { request: null, accepted: null });

  const native = runtime as any;
  const transport = native.server;
  const request = transport.request.bind(transport);
  t.mock.method(transport, 'request', async (method: string, params: any, ...args: unknown[]) => {
    const receipt = await request(method, params, ...args);
    if (method === 'turn/start' && params.clientUserMessageId === 'lost-video-reply') throw Error('Native reply was lost; outcome is uncertain');
    return receipt;
  });
  const before = (await native.call('fixture/stats', {})).turnStarts;
  const lost = await send('lost-video-reply', 'early-complete');
  assert.equal(lost.statusCode, 504, lost.payload);
  assert.equal(lost.json().code, 'RUNTIME_RESULT_UNKNOWN');
  assert.deepEqual({ ...row() }, { request: 'lost-video-reply', accepted: null });
  const conflicting = await send('new-request-after-loss', 'early-complete');
  assert.equal(conflicting.statusCode, 409, conflicting.payload);
  const retry = await send('lost-video-reply', 'early-complete');
  assert.equal(retry.statusCode, 504, retry.payload);
  assert.equal((await native.call('fixture/stats', {})).turnStarts - before, 1);

  const snapshot = await app.inject({ url: `/api/sessions/${threadId}`, headers });
  assert.equal(snapshot.statusCode, 200, snapshot.payload);
  const items = snapshot.json().thread.turns.flatMap((turn: any) => turn.items);
  assert.equal(items.filter((item: any) => item.clientId === 'lost-video-reply').length, 1);
  assert.deepEqual(snapshot.json().attachmentPreviews.map(({ uploadId }: any) => uploadId), [id]);
  assert.ok(row().accepted);
  const download = await app.inject({ url: `/api/uploads/${id}`, headers });
  assert.equal(download.statusCode, 200, download.payload);
  assert.equal(sha256(download.rawPayload), sha256(mp4));
});

test('replaying accepted or uncertain video attachment requests across web lifecycles dispatches each native turn once', async t => {
  const { app, database, dir, headers, upload, runtime, restart } = await setup(t, cwd => new Runtime({
    executable: process.execPath, args: [nativeFixture, 'recovery-browser'], cwd, idleMs: 60_000,
  }));
  const mp4 = await fixture('sample.mp4');
  const create = (server: typeof app, payload: object) => server.inject({ url: '/api/sessions', method: 'POST', headers, payload });
  const makeTask = async (clientRequestId: string) => {
    const draft = await upload({ name: `${clientRequestId}.mp4`, data: mp4 });
    assert.equal(draft.statusCode, 200, draft.payload);
    return { clientRequestId, prompt: 'early-complete', attachmentIds: [draft.json().uploadId] };
  };
  const accepted = await makeTask('persist-accepted');
  const uncertain = await makeTask('persist-uncertain');
  const unbound = await makeTask('persist-unbound');
  const original = await create(app, accepted);
  assert.equal(original.statusCode, 200, original.payload);
  const first = original.json();
  const readAcceptedClaim = () => database.prepare('SELECT claimed_thread_id AS thread,accepted_at AS accepted FROM uploads WHERE id=?').get(accepted.attachmentIds[0])!;
  assert.equal(readAcceptedClaim().thread, `web:${first.conversationId}`);
  assert.ok(readAcceptedClaim().accepted);
  const native = runtime as any;
  const transport = native.server;
  const request = transport.request.bind(transport);
  t.mock.method(transport, 'request', async (method: string, params: any, ...args: unknown[]) => {
    const receipt = await request(method, params, ...args);
    if (method === 'turn/start' && params.clientUserMessageId === uncertain.clientRequestId) throw Error('Native reply was lost; outcome is uncertain');
    return receipt;
  });
  const lost = await create(app, uncertain);
  assert.equal(lost.statusCode, 504, lost.payload);
  const threadId = lost.json().partial.threadId;
  const origin = await app.inject({ url: `/api/conversation-aliases/native/${threadId}`, headers });
  assert.equal(origin.statusCode, 200, origin.payload);
  const claimThread = 'web:' + origin.json().conversationId;
  const readUncertainClaim = () => database.prepare('SELECT claimed_thread_id AS thread,accepted_at AS accepted FROM uploads WHERE id=?').get(uncertain.attachmentIds[0])!;
  assert.deepEqual({ ...readUncertainClaim() }, { thread: claimThread, accepted: null });

  const runtimeCreate = native.create.bind(native);
  let unboundThreadId: string;
  t.mock.method(native, 'create', async (input: any, ...args: unknown[]) => {
    const result = await runtimeCreate(input, ...args);
    if (input.clientRequestId === unbound.clientRequestId) {
      unboundThreadId = result.threadId;
      throw Object.assign(Error('Web interrupted before it could bind the attachment'), { statusCode: 504, code: 'RUNTIME_RESULT_UNKNOWN' });
    }
    return result;
  });
  const interrupted = await create(app, unbound);
  assert.equal(interrupted.statusCode, 504, interrupted.payload);
  assert.equal(interrupted.json().partial, undefined);
  const readUnboundClaim = () => database.prepare('SELECT claimed_thread_id AS thread,accepted_at AS accepted FROM uploads WHERE id=?').get(unbound.attachmentIds[0])!;
  const interruptedOrigin = await app.inject({ url: `/api/conversation-aliases/native/${unboundThreadId!}`, headers });
  assert.equal(interruptedOrigin.statusCode, 200, interruptedOrigin.payload);
  assert.deepEqual({ ...readUnboundClaim() }, { thread: 'web:' + interruptedOrigin.json().conversationId, accepted: null });
  // A Web exit before catch can still leave a pending group with only the native creation receipt.
  database.prepare('UPDATE uploads SET claimed_thread_id=NULL WHERE id=?').run(unbound.attachmentIds[0]);
  assert.deepEqual({ ...readUnboundClaim() }, { thread: null, accepted: null });

  const secondLifetime = await restart();
  const assertUnverified = (response: typeof original, nativeId: string, conversationId?: string) => {
    assert.equal(response.statusCode, 504, response.payload);
    assert.equal(response.json().code, 'RUNTIME_RESULT_UNKNOWN');
    assert.equal(response.json().partial, undefined);
    for (const id of [nativeId, conversationId, 'web:']) if (id) assert.equal(response.payload.includes(id), false, response.payload);
  };
  // The recovery fixture's account response has no stable user/workspace identity.
  // Reopening an existing URL can verify attachment history independently of the create receipt.
  const replayAccepted = await create(secondLifetime.app, accepted);
  assertUnverified(replayAccepted, first.threadId, first.conversationId);
  async function nativeSends() {
    const rpc = (await readFile(join(dir, 'rpc.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    return rpc.filter(({ method }) => method === 'turn/start').map(({ clientId }) => clientId);
  }
  const expectedSends = [accepted.clientRequestId, uncertain.clientRequestId, unbound.clientRequestId];
  assert.deepEqual(await nativeSends(), expectedSends);
  assert.equal(readAcceptedClaim().thread, `web:${first.conversationId}`);
  assert.ok(readAcceptedClaim().accepted);
  const acceptedHistory = await secondLifetime.app.inject({ url: `/api/sessions/${first.threadId}`,
    headers: { ...headers, 'X-Web-Conversation': first.conversationId } });
  assert.equal(acceptedHistory.statusCode, 200, acceptedHistory.payload);
  assert.deepEqual(acceptedHistory.json().attachmentPreviews.map(({ uploadId }: any) => uploadId), accepted.attachmentIds);
  const replayUncertain = await create(secondLifetime.app, uncertain);
  assertUnverified(replayUncertain, threadId);
  assert.deepEqual({ ...readUncertainClaim() }, { thread: claimThread, accepted: null });

  const history = await secondLifetime.app.inject({ url: `/api/sessions/${threadId}`, headers });
  assert.equal(history.statusCode, 200, history.payload);
  assert.deepEqual(history.json().attachmentPreviews.map(({ uploadId }: any) => uploadId), uncertain.attachmentIds);
  assert.ok(readUncertainClaim().accepted);

  const replayUnbound = await create(secondLifetime.app, unbound);
  assertUnverified(replayUnbound, unboundThreadId!);
  assert.deepEqual({ ...readUnboundClaim() }, { thread: null, accepted: null });
  const recovered = await secondLifetime.app.inject({ url: `/api/sessions/${unboundThreadId!}`, headers });
  assert.equal(recovered.statusCode, 200, recovered.payload);
  assert.deepEqual(recovered.json().attachmentPreviews.map(({ uploadId }: any) => uploadId), unbound.attachmentIds);
  const recoveredAlias=await secondLifetime.app.inject({url:'/api/conversation-aliases/native/'+unboundThreadId,headers});
  assert.equal(recoveredAlias.statusCode,200,recoveredAlias.payload);
  assert.equal(readUnboundClaim().thread,'web:'+recoveredAlias.json().conversationId);
  assert.ok(readUnboundClaim().accepted);
  for (const { attachmentIds: [id] } of [accepted, uncertain, unbound]) {
    const download = await secondLifetime.app.inject({ url: `/api/uploads/${id}`, headers });
    assert.equal(download.statusCode, 200, download.payload);
    assert.equal(sha256(download.rawPayload), sha256(mp4));
  }
  assert.deepEqual(await nativeSends(), expectedSends);
});

test('history confirms a pending request only for the original owner, thread, client ID, and every attachment', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'video-claim-evidence-'));
  const uploads = await createUploadService({ dataDir: dir });
  t.after(async () => { uploads.close(); await rm(dir, { recursive: true, force: true }); });
  const records = await uploads.storeMany('owner', [
    { name: 'one.mp4', mime: 'video/mp4', data: await fixture('sample.mp4') },
    { name: 'two.webm', mime: 'video/webm', data: await fixture('sample.webm') },
  ]);
  const ids = records.map(({ uploadId }) => uploadId);
  const claim = await uploads.claim('owner', null, 'original-client-id', ids);
  await uploads.bindClaim('owner', 'original-client-id', 'original-thread', { confirmed: false });
  const complete = { clientId: 'original-client-id', content: claim.inputs };
  uploads.confirmClaims('another-owner', 'original-thread', [complete]);
  uploads.confirmClaims('owner', 'another-thread', [complete]);
  uploads.confirmClaims('owner', 'original-thread', [{ ...complete, clientId: 'different-client-id' }]);
  uploads.confirmClaims('owner', 'original-thread', [{ ...complete, content: claim.inputs.slice(0, 1) }]);
  uploads.confirmClaims('owner', 'original-thread', []);
  assert.deepEqual(uploads.listForThread('owner', 'original-thread'), []);
  await assert.rejects(uploads.claim('owner', 'original-thread', 'different-client-id', ids), { statusCode: 409 });
  await assert.rejects(uploads.claim('owner', 'original-thread', 'original-client-id', ids.slice(0, 1)), { code: 'RUNTIME_IDEMPOTENCY_CONFLICT' });
  uploads.confirmClaims('owner', 'original-thread', [complete]);
  assert.deepEqual(new Set(uploads.listForThread('owner', 'original-thread').map(({ uploadId }) => uploadId)), new Set(ids));
});
