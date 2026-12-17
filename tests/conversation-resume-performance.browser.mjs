// npm run build && node tests/conversation-resume-performance.browser.mjs --dist dist
// Compare builds on one machine with --dist <baseline> --compare <candidate>.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {mkdir, mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import {join, resolve, basename} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {chromium} from 'playwright';
import {completeReply, finalMarker, makeTurns, previewText, previewTitle, replyItemId, splitTail} from './fixtures/conversation-resume-content.mjs';

const {values: options} = parseArgs({options: {
  dist: {type: 'string', default: 'dist'}, compare: {type: 'string'}, 'server-root': {type: 'string', default: '.'},
  samples: {type: 'string', default: '5'}, scenario: {type: 'string'}, instrumented: {type: 'boolean'},
  lifecycle: {type: 'boolean'}, profile: {type: 'boolean'},
}});
const repeats = Number(options.samples);
assert.ok(Number.isInteger(repeats) && repeats > 0);
const output = resolve('.local/resume-qa');
await mkdir(output, {recursive: true});
const run = await mkdtemp(join(output, 'performance-'));
const password = randomUUID();
const clock = () => performance.timeOrigin + performance.now();
const hash = (value) => createHash('sha256').update(value).digest('hex');
const desktop = {width: 2560, height: 1228};
const answers = `[data-item-id="${replyItemId}"]`;
const cases = [
  {name: 'burst-48', count: 48, preview: true, repeats},
  {name: 'steady-page', count: 0, preview: true, repeats},
  {name: 'burst-1', count: 1, preview: true},
  {name: 'burst-24', count: 24, preview: true},
  {name: 'burst-80', count: 80, preview: true},
  {name: 'evicted-80', count: 80, preview: true, evict: true},
  {name: 'uniform-60', count: 60, preview: true, group: 1, spacing: 45},
  {name: 'grouped-60', count: 60, preview: true, group: 10, spacing: 530},
  {name: 'closed-48', count: 48, preview: false},
  {name: 'gap-48', count: 48, preview: true, drop: 2},
  {name: 'native-tab-48', count: 48, preview: true, realTab: true},
];
const selected = options.scenario ? cases.filter((item) => item.name === options.scenario).map((item) => ({...item, repeats})) : cases;
assert.ok(selected.length, `Unknown scenario ${options.scenario}`);
const headless = process.env.CODEX_WEB_TEST_HEADLESS === '1';
const executable = process.env.CODEX_WEB_TEST_BROWSER ?? (process.platform === 'win32'
  ? join(process.env['ProgramFiles(x86)'] ?? 'C:/Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe')
  : chromium.executablePath());
const profile = join(run, 'browser');
const child = spawn(executable, [
  ...(headless ? ['--headless=new'] : []), `--user-data-dir=${profile}`,
  '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check',
  '--disable-sync', '--disable-extensions', '--disable-background-networking', '--disable-backgrounding-occluded-windows',
  '--disable-features=CalculateNativeWinOcclusion', '--no-proxy-server', '--window-size=2560,1228', 'about:blank',
], {windowsHide: true, stdio: 'ignore'});
let browser, launchError;
child.on('error', (error) => {launchError = error;});

async function until(check, note, timeout = 15_000) {
  const deadline = performance.now() + timeout;
  while (!await check()) {
    assert.ok(performance.now() < deadline, note);
    await delay(25);
  }
}

async function startFixture(label, dist, serverRoot = '.', browserHost = '127.0.0.1') {
  const load = (path) => import(pathToFileURL(resolve(serverRoot, path)).href);
  const [{Runtime}, {Projects}, {buildServer}, {initializeAuth}] = await Promise.all([
    load('src/codex/runtime.ts'), load('src/projects.ts'), load('src/server/app.ts'), load('src/server/auth.ts'),
  ]);
  const folder = join(run, label);
  const native = join(folder, 'native'), data = join(folder, 'web'), work = join(folder, 'work');
  const project = join(work, 'Synthetic project');
  await Promise.all([mkdir(project, {recursive: true}), mkdir(native, {recursive: true})]);
  await writeFile(join(project, 'resume-reference.md'), previewText);
  await initializeAuth(data, password);
  const projects = new Projects(work), projectId = (await projects.list())[0].id;
  const listener = createServer();
  await new Promise((done) => listener.listen(0, '127.0.0.1', done));
  const port = listener.address().port;
  await new Promise((done) => listener.close(done));
  const origin = `http://${browserHost}:${port}`;
  const peer = fileURLToPath(new URL('./fixtures/conversation-turn-peer.mjs', import.meta.url));
  const runtime = new Runtime({executable: process.execPath, cwd: native,
    args: [peer, 'codex', join(folder, 'peer.jsonl'), 'resume-performance']});
  const app = await buildServer({dataDir: data, projects, runtime, origin, distDir: resolve(dist), editorAgents: [
    {id: 'codex', label: 'Codex', view: 'native', available: async () => true, models: async () => ({models: []})},
  ]});
  const requests = [], streams = new Set(), changes = [];
  let capture;
  runtime.on('change', (event) => changes.push(event));
  app.addHook('onRequest', async (request, reply) => {
    const url = new URL(request.url, origin);
    if (!url.pathname.startsWith('/api/')) return;
    const row = {method: request.method, path: url.pathname, query: url.search, start: clock()};
    requests.push(row);
    reply.raw.once('finish', () => {row.end = clock(); row.status = reply.raw.statusCode;});
    reply.raw.once('close', () => {row.end ??= clock(); row.status ??= reply.raw.statusCode;});
    if (!/^\/api\/sessions\/[^/]+\/events$/.test(url.pathname)) return;
    const stream = {path: url.pathname, cursor: request.headers['last-event-id'] ?? url.searchParams.get('cursor')};
    streams.add(stream);
    reply.raw.once('close', () => streams.delete(stream));
    const write = reply.raw.write;
    reply.raw.write = function (chunk, ...args) {
      if (capture?.path !== stream.path) return write.call(this, chunk, ...args);
      const kind = /^event: (\w+)$/m.exec(chunk)?.[1];
      const id = /^id: (.+)$/m.exec(chunk)?.[1];
      if (!(kind === 'change' || kind === 'resync' || kind === 'ready')) return write.call(this, chunk, ...args);
      const event = {kind, id, time: clock(), bytes: Buffer.byteLength(chunk), cursor: stream.cursor};
      capture.wire.push(event);
      if (kind === 'change' && ++capture.changeCount === capture.drop) {
        event.droppedByFixture = true;
        return true;
      }
      const written = write.call(this, chunk, ...args);
      if (capture.first === undefined && (kind !== 'ready' || !capture.expectChange)) {
        capture.first = event.time;
        capture.submitInput();
      }
      return written;
    };
  });
  await app.listen({host: '127.0.0.1', port});
  return {label, dist, separateServerSource: resolve(serverRoot) !== resolve('.'), app, runtime, origin, projectId, requests, streams,
    changes, capture: (next) => {capture = next;}};
}

const fixtures = [], samples = [], errorEvents = [], lifecycle = [], failures = [];
let stage, page;
const report = async () => writeFile(join(run, 'result.json'), JSON.stringify({
  browser: browser?.version(), headless, viewport: desktop, node: process.version,
  instrumented: !!options.instrumented, cpuProfiled: !!options.profile,
  builds: fixtures.map(({label, dist, bundle, separateServerSource}) => ({label, dist: basename(dist), bundle, separateServerSource})),
  content: {utf16: completeReply.length, sha256: hash(completeReply), previewBytes: Buffer.byteLength(previewText)},
  samples, lifecycle, errorEvents, failures, stage,
}, null, 2));

function installProbe({marker, selector}) {
  if (location.protocol !== 'http:' && location.protocol !== 'https:') return;
  if (!localStorage.getItem('codex-web:locale:v1')) localStorage.setItem('codex-web:locale:v1', 'en');
  const clock = () => performance.timeOrigin + performance.now();
  const actualVisibility = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState').get;
  let simulatedVisibility, probe;
  Object.defineProperty(document, 'visibilityState', {get: () => simulatedVisibility ?? actualVisibility.call(document)});
  const documentRoot = () => document.querySelector(`${selector} .markdown-message`);
  let tasks, previewObserver;
  function onFrame() {
    if (!probe.running) return;
    const now = clock();
    probe.frames.push(now);
    if (probe.move === undefined && probe.wheels.length && probe.timeline.scrollTop !== probe.initialScroll) {
      probe.move = now;
      probe.movedPixels = probe.timeline.scrollTop - probe.initialScroll;
    }
    if (probe.lastText === undefined && documentRoot()?.textContent.includes(marker)) probe.lastText = now;
    if (probe.lastText !== undefined && probe.frames.at(-3) >= probe.lastText && probe.move !== undefined) {
      probe.running = false;
      probe.done = true;
    } else requestAnimationFrame(onFrame);
  }
  document.addEventListener('visibilitychange', (event) => {
    if (!probe) return;
    probe.transitions.push({state: document.visibilityState, trusted: event.isTrusted, time: clock()});
    if (probe.running || document.visibilityState !== 'visible') return;
    probe.running = true;
    probe.visible = clock();
    requestAnimationFrame(onFrame);
  });
  document.addEventListener('wheel', (event) => {
    if (probe?.running) probe.wheels.push({time: clock(), delta: event.deltaY, trusted: event.isTrusted,
      timeline: probe.timeline.contains(event.target)});
  }, {capture: true, passive: true});
  window.resumeQa = {
    simulated(visible) {
      simulatedVisibility = visible;
      document.dispatchEvent(new Event('visibilitychange'));
    },
    start(instrumented) {
      const timeline = document.querySelector('.timeline');
      probe = {timeline, initialScroll: timeline.scrollTop, transitions: [], frames: [], wheels: [], longTasks: [], previewMutations: 0};
      const take = (entries) => probe.longTasks.push(...entries.map(({startTime, duration}) => ({time: performance.timeOrigin + startTime, duration})));
      tasks = new PerformanceObserver((list) => take(list.getEntries()));
      tasks.observe({type: 'longtask'});
      if (instrumented && document.querySelector('#right-sidebar .preview-content')) {
        previewObserver = new MutationObserver((records) => {probe.previewMutations += records.length;});
        previewObserver.observe(document.querySelector('#right-sidebar .preview-content'), {childList: true, subtree: true, characterData: true});
      }
      if (instrumented) window.__resumeCounters = {applied: [], published: [], markdown: [], caught: []};
      this.finish = () => {
        take(tasks.takeRecords());
        tasks.disconnect();
        if (previewObserver) {probe.previewMutations += previewObserver.takeRecords().length; previewObserver.disconnect();}
        const {timeline, ...result} = probe;
        probe = undefined;
        const counters = window.__resumeCounters;
        delete window.__resumeCounters;
        return {...result, counters};
      };
    },
    done: () => probe?.done,
  };
}

async function login(fixture, context, navigate = true) {
  if (navigate) await page.goto(fixture.origin);
  const input = page.locator('.login input');
  await input.fill(password);
  await page.locator('.login button.primary').click();
  if (navigate) await page.locator('.home textarea').waitFor();
  else await input.waitFor({state: 'detached'});
  fixture.csrf = (await (await context.request.get(fixture.origin + '/api/auth/session')).json()).csrfToken;
}

async function createConversation(fixture, context, withTail) {
  const create = await context.request.post(fixture.origin + '/api/sessions', {
    headers: {origin: fixture.origin, 'x-csrf-token': fixture.csrf},
    data: {projectId: fixture.projectId, agentId: 'codex', permissionMode: 'ask', clientRequestId: randomUUID()},
  });
  assert.ok(create.ok(), await create.text());
  const {conversationId, threadId} = await create.json();
  assert.ok(conversationId && threadId);
  await fixture.runtime.call('fixture/resume-seed', {threadId, turns: makeTurns(withTail)});
  return {conversationId, threadId};
}

async function openPreview() {
  const toggle = page.locator('[data-panel-toggle="right"]'), sidebar = page.locator('#right-sidebar');
  await until(() => toggle.isEnabled(), 'Right panel has a verified project');
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
  const files = sidebar.getByRole('button', {name: /^(Files|文件)$/});
  if (await files.isVisible() && !await sidebar.getByRole('treeitem', {name: 'resume-reference.md', exact: true}).count()) await files.click();
  const tree = sidebar.getByRole('treeitem', {name: 'resume-reference.md', exact: true});
  await tree.click();
  const heading = sidebar.getByRole('heading', {name: previewTitle, exact: true});
  await heading.waitFor();
  return heading;
}

async function sample(fixture, config, ordinal, context, other, cdp) {
  const {name, count, preview, group = count, spacing, evict, drop, realTab} = config;
  const result = {build: fixture.label, name, ordinal, mode: realTab ? 'native-tab' : 'simulated-visibility', count, preview};
  samples.push(result);
  await page.bringToFront();
  const {conversationId, threadId} = await createConversation(fixture, context, !count);
  const threadPath = `/api/sessions/${threadId}`, streamPath = `${threadPath}/events`;
  const conversation = `/conversations/${conversationId}`;
  const viewport = page.viewportSize();
  assert.deepEqual(viewport, desktop);
  const navMark = fixture.requests.length;
  await page.goto(fixture.origin + conversation);
  const expectedReply = page.locator(answers);
  await expectedReply.getByRole('heading', {name: 'Synthetic resume report'}).waitFor({state: 'attached'});
  await page.locator('.connection.online').waitFor();
  const queryStreams = () => [...fixture.streams].filter((stream) => stream.path === streamPath);
  await until(() => queryStreams().length === 1 && queryStreams()[0].cursor, 'Initial native SSE uses the snapshot cursor');
  assert.ok(fixture.requests.slice(navMark).some((request) => request.path === `/api${conversation}/timeline` && request.query.includes('window=latest')));
  const toggle = page.locator('[data-panel-toggle="right"]'), sidebar = page.locator('#right-sidebar');
  await until(() => toggle.isEnabled(), 'Right panel has a verified project');
  if (preview) await openPreview();
  else if (await toggle.getAttribute('aria-expanded') === 'true') await toggle.click();
  const draft = page.locator('.composer textarea');
  await draft.fill('切回后保留的合成草稿');
  await draft.focus();
  const warm = await page.evaluate(async () => {await document.fonts.ready; return {width: innerWidth, height: innerHeight, scale: devicePixelRatio};});
  assert.deepEqual([warm.width, warm.height], [desktop.width, desktop.height]);
  result.viewport = warm;
  const timeline = page.locator('.timeline');
  await timeline.evaluate((node) => {node.scrollTop = (node.scrollHeight - node.clientHeight) * 0.42;});
  const bounds = await timeline.boundingBox();
  const inputPoint = {x: Math.round(bounds.x + bounds.width * .64), y: Math.round(bounds.y + bounds.height * .52)};
  const reading = () => timeline.evaluate((node) => {
    const {top, bottom} = node.getBoundingClientRect();
    const first = [...node.querySelectorAll('[data-item-id]')].find((item) => {
      const box = item.getBoundingClientRect();
      return box.height && box.bottom > top && box.top < bottom;
    });
    return {scroll: node.scrollTop, maximum: node.scrollHeight - node.clientHeight,
      first: first?.dataset.itemId, offset: first && first.getBoundingClientRect().top - top,
      rightScroll: document.querySelector('#right-sidebar .preview-content')?.scrollTop};
  });
  await delay(225);
  result.before = await reading();
  assert.ok(result.before.scroll > 400 && result.before.maximum - result.before.scroll > 400, 'Fixed input starts away from both paging boundaries');
  const screenshot = (suffix) => page.screenshot({path: join(run, `${fixture.label}-${name}-${suffix}.png`)});
  if (ordinal === 1 && preview && (name === 'burst-48' || realTab)) await screenshot('before');
  const beforeCursor = queryStreams()[0].cursor;
  result.cursorBefore = beforeCursor;
  const visible = (value) => realTab ? (value ? page : other).bringToFront()
    : page.evaluate((show) => window.resumeQa.simulated(show ? 'visible' : 'hidden'), value);
  await page.evaluate((instrumented) => window.resumeQa.start(instrumented), !!options.instrumented);
  await visible(false);
  await until(async () => queryStreams().length === 0 && await page.evaluate(() => document.visibilityState) === 'hidden', 'Hiding closes the native SSE');
  const parts = splitTail(count), mark = fixture.changes.length;
  const append = (parts) => fixture.runtime.call('fixture/resume-append', {threadId, parts});
  if (count) await append(parts.slice(0, group));
  if (evict) await fixture.runtime.call('fixture/resume-fill-journal', {threadId, count: 100});
  const replay = fixture.runtime.replay(threadId, beforeCursor);
  result.replayReset = replay.reset;
  result.replayCount = replay.events.length;
  if (evict) result.unrelatedJournalBytes = fixture.changes.slice(mark)
    .filter((event) => event.threadId !== threadId)
    .reduce((total, event) => total + Buffer.byteLength(JSON.stringify(event)), 0);
  assert.equal(replay.reset, Boolean(evict));
  if (!evict) assert.equal(replay.events.length, group);
  const requestMark = fixture.requests.length;
  let input;
  const capture = {path: streamPath, expectChange: !!count, drop, changeCount: 0, wire: [], submitInput() {
    result.inputSubmitted = clock();
    input = cdp.send('Input.dispatchMouseEvent', {type: 'mouseWheel', ...inputPoint, deltaX: 0, deltaY: 170});
    void input.catch(() => {});
  }};
  fixture.capture(capture);
  if (options.profile) await cdp.send('Profiler.start');
  try {
    await visible(true);
    await until(() => !!input, 'First SSE package triggers external wheel');
    if (spacing) for (let offset = group; offset < parts.length; offset += group) {
      await delay(Math.max(0, capture.first + (offset / group) * spacing - clock()));
      await append(parts.slice(offset, offset + group));
    }
    await input;
    await page.waitForFunction(() => window.resumeQa.done());
    result.probe = await page.evaluate(() => window.resumeQa.finish());
  } finally {
    result.firstWire = capture.first;
    result.wire = capture.wire;
    fixture.capture(undefined);
    if (options.profile) {
      const {profile} = await cdp.send('Profiler.stop');
      result.cpuProfile = `${fixture.label}-${name}-${ordinal}-${samples.length}.cpuprofile`;
      await writeFile(join(run, result.cpuProfile), JSON.stringify(profile));
    }
  }
  const beforeVerify = fixture.requests.slice(requestMark);
  result.requests = beforeVerify;
  const own = fixture.changes.slice(mark).filter((event) => event.threadId === threadId);
  assert.equal(own.length, count);
  assert.ok(own.every((event) => event.kind === 'delta' && event.patch.delta.itemId === replyItemId));
  assert.equal(own.map((event) => event.patch.delta.text).join(''), parts.join(''));
  result.journalBytes = own.reduce((total, event) => total + Buffer.byteLength(JSON.stringify(event)), 0);
  result.lastThreadEvent = own.at(-1)?.id ?? beforeCursor;
  // A repaired runtime snapshot carries the last global journal sequence, including other threads.
  result.cursorAfter = evict ? fixture.changes.at(-1).id : result.lastThreadEvent;
  result.sent = result.wire.filter((event) => event.kind === 'change' && !event.droppedByFixture).length;
  result.snapshotReads = beforeVerify.filter((request) => request.path === threadPath).length;
  result.accepted = evict ? 0 : drop ? drop - 1 : result.snapshotReads ? null : count;
  result.acceptedBasis = 'contiguous native revisions, final cursor and repair request count';
  if (options.instrumented) {
    if (result.accepted !== null) assert.equal(result.probe.counters.applied.length, result.accepted);
    result.accepted = result.probe.counters.applied.length;
    assert.ok(result.probe.counters.published.length > 0 || !count, 'Instrumented build must count actual publications');
    result.acceptedBasis = 'instrumented applyChange acceptance';
  }
  assert.equal(result.sent, evict ? 0 : count - (drop ? 1 : 0));
  assert.equal(result.wire[0].cursor, beforeCursor);
  assert.ok(result.journalBytes <= 64 * 1024);
  const probe = result.probe;
  assert.deepEqual(probe.transitions.map(({state, trusted}) => [state, trusted]), [['hidden', !!realTab], ['visible', !!realTab]]);
  assert.ok(probe.wheels.some((wheel) => wheel.trusted && wheel.timeline && wheel.delta === 170), 'The wheel was trusted and targeted at the timeline');
  assert.ok(probe.movedPixels > 0, 'The timeline moved in the fixed wheel direction');
  const frames = [probe.visible, ...probe.frames];
  result.firstFrameMs = frames[1] - frames[0];
  const draw = frames.indexOf(probe.lastText);
  assert.ok(draw > 0 && frames.length >= draw + 3);
  const intervals = frames.slice(1, draw + 3).map((frame, index) => frame - frames[index]);
  result.longestThroughTwoFollowingFramesMs = Math.max(...intervals);
  result.longestFrameMs = count ? Math.max(...intervals.slice(0, draw)) : result.longestThroughTwoFollowingFramesMs;
  result.inputToMoveMs = probe.move - result.inputSubmitted;
  result.lateInput = !!count && result.inputSubmitted > probe.lastText;
  result.after = await reading();
  result.previewFileReads = beforeVerify.filter((request) => request.path.includes('/files')).length;
  assert.ok(Math.abs(result.after.scroll - result.before.scroll - 170) <= 2, 'The fixed wheel moves the original reading position by 170 px');
  assert.equal(result.after.rightScroll, result.before.rightScroll);
  assert.equal(await draft.inputValue(), '切回后保留的合成草稿');
  assert.equal(await draft.evaluate((node) => node === document.activeElement), true);
  if (preview) await sidebar.getByRole('heading', {name: previewTitle, exact: true}).waitFor();
  assert.deepEqual(await page.locator('.timeline [data-turn-id]').evaluateAll((turns) => turns.map((turn) => turn.dataset.turnId)), makeTurns(false).map((turn) => turn.id));
  assert.equal(await expectedReply.locator('a[href^="https://example.test/reference/"]').count(), 35);
  assert.equal(await expectedReply.locator('table tr').count(), 12);
  const copied = await expectedReply.locator('.markdown-message .message-actions button').first().evaluate(async (button) => {
    let copy;
    const original = navigator.clipboard.writeText;
    navigator.clipboard.writeText = async (text) => {copy = text;};
    try {button.click(); await Promise.resolve(); return copy;} finally {navigator.clipboard.writeText = original;}
  });
  assert.equal(hash(copied), hash(completeReply), 'The rendered answer copies the exact synthetic Markdown.');
  result.replySha256 = hash(copied);
  if (ordinal === 1 && preview && (name === 'burst-48' || realTab)) await screenshot('after');
  await visible(false);
  await until(() => queryStreams().length === 0, 'No native stream while checking the final cursor');
  await visible(true);
  await until(() => queryStreams()[0]?.cursor === result.cursorAfter, 'A second resume uses the final applied native cursor');
  result.cursorVerified = true;
  await page.goto('about:blank');
  await fixture.runtime.call('fixture/resume-control', {threadId, kind: 'completed'});
  await report();
  console.log(`${fixture.label} ${name} #${ordinal}: max frame ${result.longestFrameMs.toFixed(1)} ms, wheel ${result.inputToMoveMs.toFixed(1)} ms, ${result.sent} sent / ${result.accepted} applied${result.lateInput ? ' (late input)' : ''}`);
  assert.equal(result.snapshotReads, evict || drop ? 1 : 0, 'Only reset or a gap may cause one authoritative native read');
  return result;
}

// Use the controlled frame clock only in the lifecycle check, with a separate instrumented build.
function installFrameGate() {
  const request = window.requestAnimationFrame.bind(window), cancel = window.cancelAnimationFrame.bind(window);
  let held = false, token = 0;
  const callbacks = new Map(), cancelled = [];
  window.requestAnimationFrame = (callback) => {
    if (!held) return request(callback);
    callbacks.set(--token, callback);
    return token;
  };
  window.cancelAnimationFrame = (frame) => {
    if (frame >= 0) return cancel(frame);
    if (callbacks.has(frame)) cancelled.push(callbacks.get(frame));
    callbacks.delete(frame);
  };
  window.frameGate = {
    hold: () => {held = true;},
    stale: () => {for (const callback of cancelled.splice(0)) callback(performance.now());},
    fire() {
      const ready = [...callbacks.values()];
      callbacks.clear();
      for (const callback of ready) callback(performance.now());
      return ready.length;
    },
    release: () => {
      held = false;
      for (const callback of callbacks.values()) request(callback);
      callbacks.clear();
    },
  };
}

async function checkLifecycle(fixture, context, cdp) {
  assert.ok(options.instrumented, 'Use the separate instrumented production build for controlled-frame lifecycle checks');
  const result = {build: fixture.label, checks: []};
  lifecycle.push(result);
  const {conversationId, threadId} = await createConversation(fixture, context, false);
  const route = `${fixture.origin}/conversations/${conversationId}`;
  const streamPath = `/api/sessions/${threadId}/events`;
  const stream = () => [...fixture.streams].find((connection) => connection.path === streamPath);
  const current = page.locator(answers), draft = page.locator('.composer textarea');
  async function append(...parts) {
    const mark = fixture.changes.length;
    await fixture.runtime.call('fixture/resume-append', {threadId, parts});
    const ids = fixture.changes.slice(mark).filter((event) => event.threadId === threadId && event.kind === 'delta').map((event) => event.id);
    assert.equal(ids.length, parts.length);
    await until(() => page.evaluate((ids) => ids.every((id) => window.__resumeCounters.applied.includes(id)), ids), 'Native text events are applied while the frame is held');
    return ids;
  }
  const textPublications = (ids) => page.evaluate((ids) => window.__resumeCounters.published.filter((cursor) => ids.includes(cursor)), ids);
  const control = (kind) => fixture.runtime.call('fixture/resume-control', {threadId, kind});
  const visible = (show) => page.evaluate((show) => window.resumeQa.simulated(show ? 'visible' : 'hidden'), show);
  const screenshot = (name) => page.screenshot({path: join(run, `lifecycle-${name}.png`)});
  const verify = async (note) => {result.checks.push(note); await report();};
  await page.goto(route);
  await current.waitFor({state: 'attached'});
  await until(() => stream()?.cursor, 'Initial snapshot establishes an SSE cursor');
  const heading = await openPreview();
  const previewArea = page.locator('#right-sidebar .preview-content');
  await previewArea.evaluate((node) => {node.scrollTop = 132;});
  await draft.fill('保留草稿');
  await draft.focus();
  await delay(300);
  await page.evaluate(() => {window.__resumeCounters = {applied: [], published: [], markdown: [], caught: []};});
  await page.evaluate(() => window.frameGate.hold());
  const appended = await append(...splitTail(48));
  assert.equal(await current.getByText(finalMarker, {exact: true}).count(), 0);
  assert.deepEqual(await textPublications(appended), []);
  await visible(false);
  await until(() => !stream(), 'Hiding the page cancels a scheduled publication');
  const latest = appended.at(-1);
  await visible(true);
  await until(() => stream()?.cursor === latest, 'Visible session reconnects at the already applied cursor');
  await current.getByText(finalMarker, {exact: true}).waitFor({state: 'attached'});
  assert.deepEqual(await textPublications(appended), [latest]);
  await page.evaluate(() => window.frameGate.stale());
  assert.deepEqual(await textPublications(appended), [latest]);
  assert.equal(await previewArea.evaluate((node) => node.scrollTop), 132);
  result.heldText = {applied: appended.length, beforeFrame: 0, afterResume: 1, afterStaleFrame: 1};
  await verify('48 applied before the frame, zero publications while held, one publication on visibility resume without any further event, canceled callback cannot republish');

  const controlText = ['\n\nSynthetic text immediately before approval.', '\n\nSynthetic text during approval.'];
  await append(controlText[0]);
  assert.equal(await current.getByText(controlText[0].trim(), {exact: true}).count(), 0);
  await control('approval');
  await current.getByText(controlText[0].trim(), {exact: true}).waitFor({state: 'attached'});
  await page.locator('.approval').getByText('Private approval reason', {exact: true}).waitFor();
  await append(controlText[1]);
  await control('completed');
  await current.getByText(controlText[1].trim(), {exact: true}).waitFor({state: 'attached'});
  await page.locator('.approval').waitFor({state: 'detached'});
  await page.evaluate(() => window.frameGate.release());
  await verify('Approval and completion publish their control state with preceding text while the animation frame is withheld');
  const visibleDraft = await draft.inputValue();
  assert.equal(visibleDraft, '保留草稿');
  await heading.waitFor();
  await screenshot('desktop-en');

  // Exercise real transport offline, native reconnect, and then a full page reload.
  const next = await createConversation(fixture, context, false);
  const nextRoute = `${fixture.origin}/conversations/${next.conversationId}`;
  const nextPath = `/api/sessions/${next.threadId}`;
  const openNext = () => page.goto(nextRoute);
  await openNext();
  await current.waitFor({state: 'attached'});
  const nextStream = () => [...fixture.streams].find((connection) => connection.path === nextPath + '/events');
  await until(nextStream, 'New conversation subscribes to its own stream');
  await page.evaluate(() => {
    window.__resumeCounters = {applied: [], published: [], markdown: [], caught: []};
    window.frameGate.hold();
  });
  await fixture.runtime.call('fixture/resume-append', {threadId: next.threadId, parts: ['\n\nSynthetic text applied before losing authorization.']});
  const lastBeforeLogout = fixture.changes.filter((event) => event.threadId === next.threadId).at(-1).id;
  await until(() => page.evaluate((id) => window.__resumeCounters.applied.includes(id), lastBeforeLogout), 'Text reached authoritative state before losing authorization');
  assert.deepEqual(await textPublications([lastBeforeLogout]), []);
  const afterLogout = await page.evaluate((id) => {
    window.dispatchEvent(new Event('auth-lost'));
    const callbacks = window.frameGate.fire();
    window.frameGate.release();
    return {callbacks, published: window.__resumeCounters.published.filter((cursor) => id === cursor)};
  }, lastBeforeLogout);
  assert.ok(afterLogout.callbacks > 0, 'An old callback ran in the same task as the authorization change');
  assert.deepEqual(afterLogout.published, []);
  result.authRace = {callbacks: afterLogout.callbacks, published: afterLogout.published.length};
  await page.locator('.login input').waitFor();
  await until(() => !nextStream(), 'Authorization loss closes the old stream');
  await login(fixture, context, false);
  await openNext();
  await current.getByText('Synthetic text applied before losing authorization.', {exact: true}).waitFor({state: 'attached'});
  await until(nextStream, 'The authorized reopened conversation starts a new stream');
  await verify('Forced auth-lost and a pending frame in the same JavaScript task yield zero old publications');

  await context.setOffline(true);
  try {
    await until(() => !nextStream(), 'Offline viewer closes the native stream');
    await fixture.runtime.call('fixture/resume-append', {threadId: next.threadId, parts: splitTail(24)});
  } finally {
    await context.setOffline(false);
  }
  await current.getByText(finalMarker, {exact: true}).waitFor({state: 'attached'});
  const readsBeforeReload = fixture.requests.filter((request) => request.path === nextPath).length;
  await page.reload();
  await current.getByText(finalMarker, {exact: true}).waitFor({state: 'attached'});
  assert.equal(fixture.requests.filter((request) => request.path === nextPath).length, readsBeforeReload + 1);
  await verify('Changing conversation isolates the next stream, offline catch-up works, and a full reload takes one initial native snapshot');

  const timeline = page.locator('.timeline');
  await timeline.hover();
  await page.mouse.wheel(0, -630);
  await page.getByRole('button', {name: 'Jump to latest', exact: true}).click();
  const atBottom = () => timeline.evaluate((node) => node.scrollHeight - node.clientHeight - node.scrollTop <= 2);
  await until(atBottom, 'Jump to latest scrolls the timeline to the bottom');
  const follow = '\n\nSynthetic streaming text added while following the bottom.';
  await fixture.runtime.call('fixture/resume-append', {threadId: next.threadId, parts: [follow]});
  await current.getByText(follow.trim(), {exact: true}).waitFor();
  await until(atBottom, 'Following persists through the next committed text update');
  await page.getByRole('button', {name: 'Settings menu', exact: true}).click();
  await page.getByRole('button', {name: 'Sign out', exact: true}).click();
  await page.locator('.login input').waitFor();
  await until(() => !nextStream(), 'Signing out closes the stream');
  await login(fixture, context);
  await openNext();
  await current.getByText(follow.trim(), {exact: true}).waitFor({state: 'attached'});
  await verify('Trusted wheel and Jump to latest, bottom following while streaming, signing out closes the stream, and signing back in reloads the authorized conversation');

  await page.setViewportSize({width: 390, height: 844});
  await page.evaluate(() => {
    localStorage.setItem('codex-web:locale:v1', 'zh-CN');
    window.dispatchEvent(new Event('locale-changed'));
  });
  const toggle = page.locator('[data-panel-toggle="right"]');
  await toggle.focus();
  if (await toggle.getAttribute('aria-expanded') !== 'true') await page.keyboard.press('Enter');
  await openPreview();
  assert.ok(await toggle.evaluate((button) => {
    const bounds = button.getBoundingClientRect();
    return bounds.width >= 44 && bounds.height >= 44;
  }), 'The 390 px layout keeps the file opener at least 44 px on each axis');
  await screenshot('narrow-zh-preview');
  await page.keyboard.press('Escape');
  await until(() => toggle.evaluate((button) => document.activeElement === button && button.matches(':focus-visible')), 'Escape restores visible keyboard focus to the drawer button');
  await draft.focus();
  await page.evaluate(() => {
    window.resumeComposition = [];
    for (const name of ['compositionstart', 'compositionupdate', 'compositionend']) {
      document.addEventListener(name, (event) => window.resumeComposition.push([event.type, event.isTrusted]));
    }
  });
  await cdp.send('Input.imeSetComposition', {text: '中文输入', selectionStart: 4, selectionEnd: 4});
  await until(() => page.evaluate(() => window.resumeComposition.some(([name, trusted]) => name === 'compositionupdate' && trusted)), 'Trusted composition begins');
  await visible(false);
  await visible(true);
  assert.equal(await draft.evaluate((node) => document.activeElement === node), true);
  await cdp.send('Input.imeSetComposition', {text: '中文输入续', selectionStart: 5, selectionEnd: 5});
  await cdp.send('Input.imeSetComposition', {text: '', selectionStart: 0, selectionEnd: 0});
  await cdp.send('Input.insertText', {text: '中文输入'});
  assert.equal(await draft.inputValue(), '中文输入');
  result.compositionEvents = await page.evaluate(() => window.resumeComposition);
  for (const name of ['compositionstart', 'compositionupdate']) {
    assert.ok(result.compositionEvents.some(([type, trusted]) => type === name && trusted), `Expected trusted ${name}`);
  }
  assert.ok(result.compositionEvents.some(([type]) => type === 'compositionend'), 'Expected completion of the CDP composition');
  const attachment = page.locator('.composer input[type="file"]');
  await attachment.setInputFiles({name: 'synthetic.txt', mimeType: 'text/plain', buffer: Buffer.from('Synthetic attachment.')});
  await page.locator('.composer').getByText('synthetic.txt', {exact: false}).first().waitFor();
  await visible(false);
  await visible(true);
  assert.equal(await draft.inputValue(), '中文输入');
  assert.equal(await page.locator('.composer').getByText('synthetic.txt', {exact: false}).first().isVisible(), true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await screenshot('narrow-zh-composer');
  assert.equal(fixture.requests.filter((request) => request.method === 'POST' && request.path.endsWith('/messages')).length, 0);
  await verify('390 × 844 Chinese drawer, keyboard focus, trusted IME composition, retained draft and attachment, zero sends');
}

try {
  let port;
  await until(async () => {
    if (launchError) throw launchError;
    assert.equal(child.exitCode, null, 'Dedicated browser remains open');
    port = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).split(/\r?\n/, 1)[0];
    return /^\d+$/.test(port);
  }, 'Dedicated browser exposes a local debugging port', 30_000);
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, {noDefaults: true});
  const context = browser.contexts()[0];
  page = context.pages()[0];
  await page.setViewportSize(desktop);
  await page.addInitScript(installProbe, {marker: finalMarker, selector: answers});
  if (options.lifecycle) await page.addInitScript(installFrameGate);
  page.on('pageerror', (error) => errorEvents.push({stage, message: error.message, script: error.stack?.split('\n')[1]?.trim()}));
  page.on('response', (response) => {
    const url = new URL(response.url());
    const fixture = fixtures.find((fixture) => fixture.origin === url.origin);
    if (fixture && /^\/assets\/index-[^/]+\.js$/.test(url.pathname)) fixture.bundle = basename(url.pathname);
  });
  const other = await context.newPage();
  await page.bringToFront();
  const cdp = await context.newCDPSession(page);
  if (options.profile) await cdp.send('Profiler.enable');
  fixtures.push(await startFixture(options.compare ? 'baseline' : 'single', options.dist, options['server-root']));
  // Cookies are host-scoped and both origins connect to the same IPv4 loopback.
  if (options.compare) fixtures.push(await startFixture('candidate', options.compare, '.', 'localhost'));
  for (const fixture of fixtures) await login(fixture, context);
  if (options.lifecycle) {
    stage = 'lifecycle';
    await checkLifecycle(fixtures.at(-1), context, cdp);
  }
  for (const config of options.lifecycle ? [] : selected) {
    const total = config.repeats ?? 1;
    for (let index = 0; index < total; index++) {
      let late;
      for (let attempt = 0; attempt < 3; attempt++) {
        late = false;
        const order = index % 2 ? [...fixtures].reverse() : fixtures;
        for (const fixture of order) {
          stage = `${fixture.label}/${config.name}/${index + 1}/${attempt + 1}`;
          try {
            const result = await sample(fixture, config, index + 1, context, other, cdp);
            result.attempt = attempt + 1;
            late ||= result.lateInput;
          } catch (error) {
            const failure = {stage, message: error.message};
            samples.at(-1).failure = failure;
            failures.push(failure);
            console.log(`${stage} failed: ${error.message}`);
            await page.screenshot({path: join(run, `${stage.replaceAll('/', '-')}-failure.png`), timeout: 4000}).catch(() => {});
            await report();
          }
        }
        if (!late) break;
      }
      assert.ok(!late, 'Each measurement in the pair needs input before the final frame');
    }
  }
  stage = 'validate recorded cases';
  assert.deepEqual(errorEvents, []);
  assert.deepEqual(failures, []);
  stage = 'passed';
} catch (error) {
  stage = {failed: stage, message: error.message};
  await page?.screenshot({path: join(run, 'failure.png'), timeout: 4000}).catch(() => {});
  throw error;
} finally {
  console.log(`Evidence: ${run}`);
  await report();
  if (browser) {
    const connection = await browser.newBrowserCDPSession();
    await connection.send('Browser.close').catch(() => {});
    await browser.close();
  } else if (child.exitCode === null) child.kill();
  for (const {app, runtime} of fixtures) {
    const closing = app.close();
    app.server.closeAllConnections();
    await closing;
    await runtime.close();
  }
}
