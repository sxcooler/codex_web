// npm run build && node tests/cross-conversation-typing.browser.mjs --dist dist
// Use --measure to record baseline renders, and --raw for timings without React instrumentation.
// --browser-notification also checks Chrome's notification registration and cleanup.
// --incident-shape uses six turns with the incident's observed item counts and text bounds.
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {join, resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {chromium} from 'playwright';
import {makeTurns, replyItemId} from './fixtures/conversation-resume-content.mjs';
import {incidentTurns} from './fixtures/cross-conversation-incident.mjs';
import {exampleActivity} from './fixtures/workbench.ts';

const {values: {dist, measure, raw, 'browser-notification': browserNotification, 'incident-shape': incidentShape,
  'activity-tabs': tabs, 'activity-count': count}} = parseArgs({options: {
  'activity-tabs': {type:'string',default:'0'}, 'activity-count': {type:'string',default:'50'},
  dist: {type: 'string', default: 'dist'}, measure: {type: 'boolean'}, raw: {type: 'boolean'},
  'browser-notification': {type: 'boolean'}, 'incident-shape': {type: 'boolean'},
}});
const activityTabs=Number(tabs),activityCount=Number(count);
assert.ok([0,1,4].includes(activityTabs)&&[1,20,50].includes(activityCount));
const ids = {a: '70000000-0000-4421-8421-000000000001', b: '70000000-0000-4421-8421-000000000002'};
const paths = {a: '/conversations/' + ids.a, b: '/conversations/' + ids.b};
const threads = {a: 'cross-task-a', b: 'cross-task-b'};
const viewport = {width: 1440, height: 900};
const workRoot = 'C:/synthetic';
const directoryPageSize = 30;
const artifactRoot = resolve('.local/cross-conversation-typing');
await mkdir(artifactRoot, {recursive: true});
const evidence = await mkdtemp(join(artifactRoot, 'browser-'));
const html = await readFile(join(dist, 'index.html'), 'utf8');
const entry = html.match(/src="(\/assets\/index-[^"]+\.js)"/)?.[1];
assert.ok(entry, 'Production frontend entry exists');

function fixture(managed) {
  const content = makeTurns(false);
  const bTurns = incidentShape ? incidentTurns() : [0, 1, 2].flatMap(batch => content.slice(0, -1).map(turn => ({...turn,
    id: `${turn.id}-${batch}`, items: turn.items.map(item => ({...item, id: `${item.id}-${batch}`})),
  }))).concat(content.at(-1));
  const activeTurnId = bTurns.at(-1).id;
  const aTurns = makeTurns(true).map(turn => ({...turn, id: 'a-' + turn.id,
    items: turn.items.map(item => ({...item, id: 'a-' + item.id}))}));
  let completed = 0, sessions = 0, usage = 0, bRevision = 0;
  const streams = new Map(), requests = [];
  const write = (response, event, data, id) => response.write(`${id ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const emit = (kind, value) => {for (const response of streams.keys()) write(response, kind, value);};
  const title = task => task === 'b' ? 'Conversation B' : completed ? `Conversation A finished ${completed}` : 'Conversation A running';
  const directoryRows = Array.from({length: directoryPageSize - 2}, (_, index) => {
    const id = `background-${index}`, conversationId = '80000000-0000-4421-8421-' + String(index).padStart(12, '0');
    return {id, cwd: workRoot, name: 'Other conversation ' + (index + 1), agentId: 'codex', source: 'native', conversationId,
      conversationUrl: '/conversations/' + conversationId, recencyAt: 0};
  });
  const turns = task => task === 'b' ? bTurns : aTurns;
  const snapshot = task => ({thread: {id: threads[task], cwd: workRoot, name: title(task), turns: turns(task)},
    epoch: 'cross', revision: task === 'b' ? bRevision : 0, syncCursor: 'cross:' + (task === 'b' ? bRevision : 0), phase: task === 'a' && completed ? 'IDLE' : 'RUNNING',
    activeTurnId: task === 'a' && completed ? null : turns(task).at(-1).id, pending: [], history: {nextCursor: null}});
  const timeline = task => ({conversationId: ids[task], activeAgentId: 'codex', activeBindingId: 'codex-binding', managed: task === 'b' && managed,
    canSend: true, version: 1, turns: turns(task).map(turn => ({id: 'round-' + turn.id, bindingId: 'codex-binding', agentId: 'codex', requested: {},
      source: task === 'b' && managed ? 'web' : 'native', text: turn.items[0].content[0].text, reply: '', nativeTurnId: turn.id,
      nativeSessionId: threads[task], deliveryState: 'received', status: turn.status === 'completed' ? 'completed' : 'running'})),
    bindings: [{id: 'codex-binding', agentId: 'codex', nativeSessionId: threads[task], identity: 'verified'}]});
  const json = (response, body) => response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify(body));
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost'), p = url.pathname;
    if (!p.startsWith('/api/')) {
      if (p === '/' || p === paths.a || p === paths.b || p === '/workbench') return response.writeHead(200, {'content-type': 'text/html'}).end(html);
      if (/^\/(?:assets\/)?[\w.-]+$/.test(p)) {
        const types = {js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml', webmanifest: 'application/manifest+json', png: 'image/png'};
        const file = await readFile(join(dist, p.slice(1))).catch(() => null);
        if (file) return response.writeHead(200, {'content-type': types[p.split('.').at(-1)] ?? 'application/octet-stream'}).end(file);
      }
      return response.writeHead(404).end();
    }
    requests.push({method: request.method, path: p, query: url.search});
    if (p.endsWith('/events')) {
      response.writeHead(200, {'content-type': 'text/event-stream', 'cache-control': 'no-cache'});
      streams.set(response, p);
      response.on('close', () => streams.delete(response));
      write(response, 'ready', {instance: 'cross-fixture', sessions, projectCatalog: 0, usage, git: 0});
      if(p==='/api/state/events'&&url.searchParams.get('activity')==='1'){
        const sample=exampleActivity(activityCount,true);
        write(response,'activity',sample);
        const timer=setInterval(()=>{
          const version=++sample.version,at=Date.now();
          const row=sample.rows[version%sample.rows.length];
          write(response,'activity',{...sample,at,reset:false,rows:[{...row,updatedAt:at,title:'Update '+version}]});
        },300);
        response.on('close',()=>clearInterval(timer));
      }
      return;
    }
    if (p === '/api/auth/session' || p === '/api/auth/renew') return json(response, {authenticated: true,
      conversationIdentity: true, activityWorkbench: true, csrfToken: 'fixture', roundDraftScope: '0'.repeat(64)});
    if (p === '/api/projects') return json(response, {workRoot, projects: []});
    if (p === '/api/project-catalog') return json(response, {state: 'ready', projects: [], workspaces: []});
    if (p === '/api/agents') return json(response, {agents: [{id: 'codex', label: 'Codex', view: 'native', available: true, conversation: true}]});
    if (p === '/api/conversation-attention') return json(response, {coverage: {native: 'observed', editor: 'observed', canonical: 'observed'},
      items: completed ? [] : [{kind: 'approval', conversationId: ids.a, threadId: threads.a, turnId: aTurns.at(-1).id,
        requestId: 'approval-a', agentId: 'codex'}]});
    if (p === '/api/sessions') {
      const activeRows = ['a', 'b'].map(task => ({id: threads[task], cwd: workRoot, name: title(task), agentId: 'codex', source: 'native',
        conversationId: ids[task], conversationUrl: paths[task], recencyAt: task === 'b' ? 2 : completed ? 3 : 1}));
      return json(response, {nextCursor: null, data: [...activeRows, ...directoryRows]});
    }
    for (const task of ['a', 'b']) {
      if (p === '/api' + paths[task]) return json(response, {conversationId: ids[task], source: 'native', sourceId: threads[task],
        agentId: 'codex', legacyUrl: '/sessions/' + threads[task], conversationUrl: paths[task], managed: task === 'b' && managed});
      if (p === '/api' + paths[task] + '/timeline') {
        if (request.headers['if-none-match'] === '"stable"') return response.writeHead(304, {etag: '"stable"'}).end();
        response.setHeader('etag', '"stable"');
        return json(response, timeline(task));
      }
      if (p === '/api/sessions/' + threads[task]) return json(response, snapshot(task));
    }
    if (p.endsWith('/status')) return json(response, {resync: false});
    if (p.endsWith('/files')) return json(response, {files: []});
    if (p === '/api/models') return json(response, {data: [], nextCursor: null});
    if (p === '/api/permission-modes') return json(response, {modes: [], current: 'ask'});
    if (p.endsWith('/capabilities')) return json(response, {models: [], defaultPermissionMode: 'ask', permissions: [{id: 'ask', available: true}]});
    return json(response, {});
  });
  return {server, requests, streams, activeTurnId, turnSizes: bTurns.map(turn => turn.items.length), completeBCommand(index) {
    const current = bTurns.at(-1), revision = ++bRevision, id = 'cross:' + revision;
    const previous = current.items.filter(item => item.type === 'commandExecution')[index];
    const item = {...previous, status: 'completed', exitCode: 0, command: 'echo completed-' + index};
    current.items[current.items.indexOf(previous)] = item;
    for (const [response, path] of streams) if (path === `/api/sessions/${threads.b}/events`)
      write(response, 'change', {id, kind: 'item', revision, threadId: threads.b, patch: {item: {turnId: current.id, item, completed: true}}}, id);
    return item;
  }, completeA() {
    completed++;
    Object.assign(aTurns.at(-1), {status: 'completed', completedAt: 1_800_000_145});
    emit('sessions', {generation: ++sessions, revision: sessions});
    emit('usage-invalidated', {generation: ++usage});
    return title('a');
  }};
}

function installProbe({thread, raw}) {
  localStorage.setItem('codex-web:locale:v1', 'en');
  localStorage.setItem('codex-web:session-grouping:v2', 'flat');
  const probe = window.crossTyping = {work: {}, keys: [], inputs: [], worker: [], shared: [], browserEvents: [], longTasks: []};
  for (const type of ['event', 'longtask']) {
    if (!PerformanceObserver.supportedEntryTypes.includes(type)) continue;
    new PerformanceObserver(list => {
      if (!probe.timing) return;
      for (const entry of list.getEntries()) {
        if (entry.startTime < probe.timing) continue;
        if (type === 'longtask') probe.longTasks.push(entry.duration);
        else if (entry.target?.matches?.('.composer textarea')) probe.browserEvents.push({name: entry.name,
          duration: entry.duration, interactionId: entry.interactionId});
      }
    }).observe({type, ...(type === 'event' ? {durationThreshold: 16} : {})});
  }
  let previous = new Map();
  if (!raw) window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {supportsFiber: true, inject: () => 1, onCommitFiberRoot(_renderer, root) {
    const next = new Map(), stack = [root.current];
    while (stack.length) {
      const fiber = stack.pop(), props = fiber.memoizedProps, host = fiber.child?.memoizedProps;
      const turn = props?.turn?.id;
      const key = props?.id === thread && props?.onReleased ? 'session' : host?.id === 'message' && fiber.child?.type === 'textarea' ? 'composer'
        : turn && host?.['data-turn-id'] === turn && host.className === 'turn-messages' ? `turn:${turn}` : null;
      if (key) {
        next.set(key, fiber);
        if (previous.get(key) !== fiber && (fiber.flags & 1)) probe.work[key] = 1 + (probe.work[key] ?? 0);
      }
      if (fiber.sibling) stack.push(fiber.sibling);
      if (fiber.child) stack.push(fiber.child);
    }
    previous = next;
  }};
  for (const event of ['keydown', 'input']) window.addEventListener(event, ({target, isTrusted, key}) => {
    if (!target.matches?.('.composer textarea')) return;
    if (event === 'keydown') probe.keys.push({key, isTrusted});
    else {
      const stamp = {at: performance.now(), value: target.value, isTrusted};
      probe.inputs.push(stamp);
      requestAnimationFrame(() => setTimeout(() => {stamp.frame = performance.now();}, 0));
    }
  }, true);
  window.addEventListener('shared-state', event => probe.shared.push(event.detail.kind));
  navigator.serviceWorker.addEventListener('message', event => probe.worker.push({kind: event.data?.type,
    trusted: event.isTrusted, source: new URL(event.source.scriptURL).pathname}));
}

async function push(worker, data, intercept = true) {
  // Inject an event into the actual worker. Chrome still delivers its view probe
  // and Channel reply across the worker boundary.
  return worker.evaluate(async ({data, intercept}) => {
    const original = self.registration.showNotification, shown = [];
    if (intercept) self.registration.showNotification = async (title, options) => {shown.push({title, options});};
    try {
      let finished;
      const event = new ExtendableEvent('push');
      Object.defineProperty(event, 'data', {value: {json: () => data}});
      event.waitUntil = promise => {finished = promise;};
      self.dispatchEvent(event);
      await finished;
      return shown;
    } finally {if (intercept) self.registration.showNotification = original;}
  }, {data, intercept});
}

const browser = await chromium.launch({headless: true, ...(process.env.CODEX_WEB_TEST_BROWSER
  ? {executablePath: process.env.CODEX_WEB_TEST_BROWSER} : {channel: 'chrome'}), args: ['--disable-background-networking', '--no-proxy-server']});
const results = [], failures = [];
try {
  for (const managed of [false, true]) {
    const mock = fixture(managed), label = managed ? 'managed' : 'native', errors = [];
    const result = {label, errors, turnSizes: mock.turnSizes};
    results.push(result);
    await new Promise(done => mock.server.listen(0, '127.0.0.1', done));
    const origin = `http://127.0.0.1:${mock.server.address().port}`;
    const context = await browser.newContext({locale: 'en', viewport});
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    try {
      await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      page.on('pageerror', error => errors.push(error.message));
      for(let i=0;i<activityTabs;i++){
        const board=await context.newPage();
        board.on('pageerror',error=>errors.push(error.message));
        await board.goto(origin+'/workbench');
        await board.waitForFunction(n=>document.querySelectorAll('.activity-card,.activity-lane').length===n,activityCount,{timeout:8000});
        await board.locator('.activity-views button').nth(i%2).click();
        await board.getByText(/^Update \d+$/).first().waitFor({state:'attached',timeout:8000});
      }
      if(activityTabs)await page.bringToFront();
      await page.addInitScript(installProbe, {thread: threads.b, raw});
      await page.goto(origin + paths.b);
      await page.locator(`[data-item-id="${replyItemId}"]`).waitFor();
      await page.getByRole('link', {name: 'Conversation A running', exact: true}).waitFor();
      await page.locator('.recent').getByRole('link', {name: 'Conversation B', exact: true}).waitFor();
      assert.equal(await page.locator('.recent .session-link').count(), directoryPageSize);
      assert.equal(await page.locator('.recent .recent-row button:visible').count(), directoryPageSize);
      const attention = page.locator('.harness-sidebar-count');
      await attention.filter({hasText: /^1$/}).waitFor();
      const input = page.locator('.composer textarea'), url = page.url();
      await page.evaluate(() => navigator.serviceWorker.ready);
      const worker = context.serviceWorkers()[0];
      assert.ok(worker?.url().endsWith('/sw.js'));
      assert.ok([...mock.streams.values()].includes(`/api/sessions/${threads.b}/events`));
      const cdp = await context.newCDPSession(page);
      await cdp.send('Emulation.setFocusEmulationEnabled', {enabled: true});
      const activeTurn = page.locator(`[data-turn-id="${mock.activeTurnId}"]`);
      if (incidentShape) {
        await activeTurn.locator('.execution-records:not([open]) > summary').evaluateAll(summaries => {
          for (const summary of summaries) summary.click();
        });
        const output = activeTurn.locator(`[data-item-id="${mock.activeTurnId}-commandExecution-3"]`);
        await output.locator('.step-toggle').click();
        assert.ok((await output.locator('pre').last().textContent()).length >= 18 * 1024);
        await activeTurn.locator('.mcp-summary').first().click();
        result.expandedRecords = await activeTurn.locator('.execution-records[open]').count();
        assert.equal(await activeTurn.locator('.turn-item').count(), mock.turnSizes.at(-1));
      } else await activeTurn.locator('.execution-records > summary').click();
      await input.focus();
      await page.keyboard.type('draft');
      const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const work = async () => page.evaluate(() => window.crossTyping.work);
      const reset = () => page.evaluate(() => {window.crossTyping.work = {};});
      const stillEditing = async text => {
        assert.equal(page.url(), url);
        assert.equal(await input.inputValue(), text);
        assert.equal(await input.evaluate(node => node === document.activeElement), true);
        assert.equal(await page.locator('.notification-target').count(), 0);
      };
      await settle();
      result.mount = await work();
      if (!raw) {
        assert.ok(result.mount.session && result.mount.composer);
        assert.equal(Object.keys(result.mount).filter(key => key.startsWith('turn:')).length, mock.turnSizes.length);
      }

      await reset();
      const updated = mock.completeA();
      await page.getByRole('link', {name: updated, exact: true}).waitFor();
      assert.equal(await page.locator('.recent .session-link').first().getAttribute('href'), paths.a);
      await attention.waitFor({state: 'hidden'});
      await page.waitForFunction(() => document.querySelector('.recent')?.getAttribute('aria-busy') === 'false');
      await settle();
      result.directory = await work();
      await stillEditing('draft');

      await reset();
      const target = {conversationId: ids.a, kind: 'complete', turnId: 'a-resume-turn-3'};
      const shown = await push(worker, {...target, title: '任务完成'});
      assert.deepEqual(shown.map(notice => notice.options.data), [target]);
      assert.deepEqual(await push(worker, {conversationId: ids.b, kind: 'complete', title: '任务完成'}), [], 'Current foreground conversation is suppressed');
      await settle();
      result.push = await work();
      await stillEditing('draft');

      await page.evaluate(() => {window.crossTyping.keys = []; window.crossTyping.inputs = []; window.crossTyping.timing = performance.now();});
      const text = ' typing as another task finishes';
      const commandUpdates = 3;
      const typing = page.keyboard.type(text, {delay: 23});
      await page.waitForFunction(() => window.crossTyping.inputs.length >= 3);
      const concurrentlyUpdated = mock.completeA();
      const concurrentPush = push(worker, {...target, title: '任务完成'});
      for (let index = 0; index < commandUpdates; index++) {
        const item = mock.completeBCommand(index);
        await page.waitForFunction(({id, command}) => document.querySelector(`[data-item-id="${id}"]`)?.textContent.includes(command), item);
      }
      await typing;
      if(activityTabs){
        assert.equal(mock.requests.filter(({query})=>query==='?activity=1').length,activityTabs);
        assert.equal([...mock.streams.values()].filter(path=>path==='/api/state/events').length,activityTabs);
      }
      assert.equal((await concurrentPush).length, 1);
      await page.getByRole('link', {name: concurrentlyUpdated, exact: true}).waitFor();
      await settle();
      await stillEditing('draft' + text);
      result.events = await page.evaluate(() => window.crossTyping);
      assert.equal(result.events.keys.length, text.length);
      assert.equal(result.events.inputs.length, text.length);
      assert.ok([...result.events.keys, ...result.events.inputs].every(event => event.isTrusted));
      if (!raw) assert.ok(result.events.work['turn:' + mock.activeTurnId] >= commandUpdates, 'B continues rendering each of its own command updates');
      assert.ok(result.events.shared.includes('sessions') && result.events.shared.includes('usage-invalidated'));
      assert.ok(result.events.worker.filter(event => event.kind === 'codex-notification-view' && event.trusted && event.source === '/sw.js').length >= 3);
      assert.equal(result.events.worker.some(event => event.kind === 'codex-notification-target'), false);
      const reads = mock.requests.filter(request => request.path === '/api/sessions' && request.query.includes('shared-update'));
      assert.ok(reads.length >= 2, 'Both shared-state updates read the directory');
      assert.ok(mock.requests.some(request => request.path === '/api/conversation-attention'));
      assert.ok(!mock.requests.some(request => request.method === 'POST' && request.path.endsWith('/messages')));
      assert.ok(!mock.requests.some(request => request.path === `/api/sessions/${threads.a}`), 'Passive notice never opens A');
      assert.equal(mock.requests.filter(request => request.path === `/api/sessions/${threads.b}`).length, 1);
      assert.deepEqual(errors, []);
      if (browserNotification) {
        await context.grantPermissions(['notifications'], {origin});
        assert.equal(await page.evaluate(() => Notification.permission), 'granted');
        const more = ' and continues while the notice is active';
        const tag = 'codex-' + ids.a;
        try {
          const continued = page.keyboard.type(more, {delay: 23});
          await page.waitForFunction(length => window.crossTyping.inputs.length > length, text.length);
          await push(worker, {...target, title: '任务完成'}, false);
          result.browserNotification = await worker.evaluate(async tag => (await self.registration.getNotifications({tag})).map(notice => ({
            title: notice.title, tag: notice.tag, data: notice.data,
          })), tag);
          await continued;
          assert.deepEqual(result.browserNotification, [{title: '任务完成', tag, data: target}]);
          await stillEditing('draft' + text + more);
          assert.equal(await page.evaluate(length => window.crossTyping.inputs.slice(length).filter(event => event.isTrusted).length, text.length), more.length);
        } finally {
          await worker.evaluate(async tag => {
            for (const notice of await self.registration.getNotifications({tag})) notice.close();
          }, tag);
          await page.waitForFunction(async tag => !(await (await navigator.serviceWorker.ready).getNotifications({tag})).length, tag);
        }
      }
      await page.screenshot({path: join(evidence, label + '.png')});
      await page.getByRole('link', {name: concurrentlyUpdated, exact: true}).click();
      await page.locator('[data-item-id="a-resume-final"]').waitFor();
      assert.equal(new URL(page.url()).pathname, paths.a);
      assert.equal(await page.locator('.composer').getByRole('button', {name: 'Send', exact: true}).count(), 1);
      if (!measure && !raw) {
        assert.deepEqual(result.directory, {}, 'A directory/attention refresh should not execute B conversation rendering');
        assert.deepEqual(result.push, {}, 'A push view probe should not execute B conversation rendering');
        assert.equal(result.events.work.session, commandUpdates, 'B conversation work comes only from its own command updates while typing');
      }
    } catch (error) {
      result.failure = error.message;
      failures.push(error);
      await page.screenshot({path: join(evidence, label + '-failure.png'), timeout: 3000}).catch(() => {});
    } finally {
      result.requests = mock.requests;
      await context.close();
      mock.server.closeAllConnections();
      await new Promise(done => mock.server.close(done));
    }
  }
} finally {
  await writeFile(join(evidence, 'results.json'), JSON.stringify({entry, browser: browser.version(), viewport, raw: !!raw,
    incidentShape: !!incidentShape,activityTabs,activityCount,results}, null, 2));
  await browser.close();
  console.log(`Evidence: ${evidence}`);
}
assert.equal(failures.length, 0, failures.map(error => error.stack).join('\n'));
