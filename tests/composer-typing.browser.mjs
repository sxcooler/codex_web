// npm run build && node tests/composer-typing.browser.mjs --dist dist
// Use --raw for timing, --measure for render counts or --continuous for desktop key sequences.
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {basename, join, resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {chromium} from 'playwright';
import {makeTurns, replyItemId} from './fixtures/conversation-resume-content.mjs';

const {values: {dist, measure, raw: timing, continuous}} = parseArgs({options: {
  dist: {type: 'string', default: 'dist'}, measure: {type: 'boolean'}, raw: {type: 'boolean'}, continuous: {type: 'boolean'},
}});
const raw = timing || continuous;
const origin = 'https://composer-fixture.test';
const conversationId = '70000000-0000-4421-8421-000000000002';
const canonical = '/conversations/' + conversationId;
const sourceId = 'typing-probe';
const nativePath = '/api/sessions/' + sourceId;
const timelinePath = '/api' + canonical + '/timeline';
const cases = continuous ? ['idle', 'commands', 'long-history'].map(activity => ({
  label: 'native-desktop-' + activity, locale: 'zh-CN', viewport: {width: 1440, height: 960}, activity,
})) : [
  {label: 'native-narrow-zh', locale: 'zh-CN', viewport: {width: 390, height: 844}, mobile: true},
  {label: 'managed-desktop-en', locale: 'en', viewport: {width: 1440, height: 960}, managed: true},
];
if (!raw && !measure) cases.push(
  {label: 'native-desktop-zh', locale: 'zh-CN', viewport: {width: 1440, height: 960}},
  {label: 'managed-narrow-en', locale: 'en', viewport: {width: 390, height: 844}, mobile: true, managed: true},
);
const output = resolve('.local/composer-typing');
await mkdir(output, {recursive: true});
const run = await mkdtemp(join(output, 'browser-'));
const html = await readFile(join(dist, 'index.html'), 'utf8');
const appFile = html.match(/src="(\/assets\/index-[^"]+\.js)"/)?.[1];
assert.ok(appFile, 'Built app entry is present');

function fixture(managed, longHistory) {
  const turns = makeTurns(false);
  if (longHistory) {
    const previous = turns[0];
    turns.unshift(...Array.from({length: 27}, (_, i) => ({
      ...previous, id: 'older-' + i,
      items: previous.items.map(item => ({...item, id: 'older-' + i + '-' + item.id})),
    })));
    const active = turns.at(-1);
    active.items.push(...active.items.filter(item => item.type === 'commandExecution').map(item => ({...item, id: 'recent-' + item.id})));
  }
  const activeTurnId = turns.at(-1).id;
  turns.at(-1).items.push({id: 'live-command', type: 'commandExecution', status: 'inProgress', command: 'echo typing fixture', commandActions: []});
  const rounds = turns.map((turn, index) => ({id: 'round-' + index, bindingId: 'codex-binding', agentId: 'codex',
    requested: {}, source: managed ? 'web' : 'native', text: turn.items[0].content[0].text, reply: '', nativeTurnId: turn.id,
    nativeSessionId: sourceId, deliveryState: 'received', status: turn.id === activeTurnId ? 'running' : 'completed'}));
  const bindings = [{id: 'codex-binding', agentId: 'codex', nativeSessionId: sourceId, identity: 'verified'}];
  const snapshot = {thread: {id: sourceId, cwd: 'C:/synthetic', name: 'Typing fixture', turns},
    epoch: 'probe', revision: 0, syncCursor: 'probe:0', phase: 'RUNNING', activeTurnId, pending: [], history: {nextCursor: null}};
  let version = 1, canSend = true;
  const posts = [], reads = [];
  const timeline = () => ({conversationId, activeAgentId: 'codex', activeBindingId: 'codex-binding', managed,
    canSend, version, turns: rounds, bindings});
  return {activeTurnId, posts, reads, get version() { return version; }, setCanSend(ready) {canSend = ready; version++;}, respond(path, request) {
    if (request.method() === 'POST') {
      const body = request.postDataJSON();
      posts.push({path, body});
      if (path === '/api' + canonical + '/messages') {
        rounds.push({...rounds.at(-1), id: 'receipt', status: 'completed', text: body.text, clientRequestId: body.clientRequestId});
        version++;
        return timeline();
      }
    } else reads.push(path);
    if (path === '/api/auth/session' || path === '/api/auth/renew') return {authenticated: true, conversationIdentity: true,
      csrfToken: 'mock', roundDraftScope: '0'.repeat(64)};
    if (path === '/api/projects') return {workRoot: 'C:/synthetic', projects: []};
    if (path === '/api/project-catalog') return {state: 'ready', projects: [], workspaces: []};
    if (path === '/api/agents') return {agents: [{id: 'codex', label: 'Codex', view: 'native', available: true, conversation: true}]};
    if (path === '/api' + canonical) return {conversationId, source: 'native', sourceId, agentId: 'codex', legacyUrl: '/sessions/' + sourceId,
      conversationUrl: canonical, managed};
    if (path === timelinePath) return timeline();
    if (path === nativePath) return snapshot;
    if (path.endsWith('/status')) return {resync: false};
    if (path.endsWith('/files')) return {files: []};
    if (path === '/api/sessions' || path === '/api/models') return {data: [], nextCursor: null};
    if (path === '/api/permission-modes') return {modes: [], current: 'ask'};
    if (path.includes('/capabilities')) return {models: [], defaultPermissionMode: 'ask', permissions: [{id: 'ask', available: true}]};
    return {};
  }};
}

function installProbe({locale, sourceId, raw}) {
  localStorage.setItem('codex-web:locale:v1', locale);
  const streams = [];
  window.EventSource = class extends EventTarget {
    static CONNECTING = 0;
    readyState = 1;
    constructor(url) {
      super();
      this.url = url;
      streams.push(this);
      queueMicrotask(() => this.dispatchEvent(new Event('ready')));
    }
    close() { this.readyState = 2; }
  };
  const stream = () => streams.findLast(stream => stream.readyState === 1 && stream.url.includes(sourceId + '/events'));
  const probe = window.composerProbe = {renders: [], seen: [], stream, events: [], samples: []};
  let revision = 0;
  const change = (kind, patch) => {
    const id = 'probe:' + ++revision;
    const payload = {id, revision, threadId: sourceId, kind, patch};
    stream().dispatchEvent(new MessageEvent('change', {lastEventId: id, data: JSON.stringify(payload)}));
  };
  probe.patch = (turnId, item) => change('item', {item: {turnId, item}});
  probe.phase = phase => change('status', {state: {phase}});

  // Inspect React 19's committed Work flag on the component directly owning each
  // turn's DOM element. Comparing fiber identity excludes a retained bailout subtree.
  // Initial mount and the active-update positive control verify these observations.
  let previous = new Map();
  if (!raw) window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {supportsFiber: true, inject: () => 1,
    onCommitFiberRoot(_renderer, root) {
      const next = new Map();
      const stack = [root.current];
      while (stack.length) {
        const fiber = stack.pop();
        const turn = fiber.memoizedProps?.turn?.id;
        const host = fiber.child?.memoizedProps;
        if (turn && host?.['data-turn-id'] === turn && host.className === 'turn-messages') {
          next.set(turn, fiber);
          if (previous.get(turn) !== fiber && (fiber.flags & 1)) probe.renders.push(turn);
        }
        if (fiber.sibling) stack.push(fiber.sibling);
        if (fiber.child) stack.push(fiber.child);
      }
      previous = next;
      probe.seen = [...next.keys()];
    },
  };
  for (const name of ['keydown', 'input', 'compositionstart', 'compositionupdate', 'compositionend']) {
    window.addEventListener(name, event => {
      if (!event.target.matches?.('.composer textarea')) return;
      probe.events.push({name, trusted: event.isTrusted, composing: event.isComposing, value: event.target.value});
      if (name !== 'input' || !probe.measure) return;
      const sample = {input: performance.timeOrigin + performance.now(), value: event.target.value};
      probe.samples.push(sample);
      // The next animation callback followed by a task is a proxy for a frame opportunity.
      requestAnimationFrame(() => setTimeout(() => {sample.frame = performance.timeOrigin + performance.now();}, 0));
    }, true);
  }
}

// Repeat the desktop report with keyboard events and execution updates in independent tasks.
async function typeDuringExecution(page, input, activeTurnId, activity) {
  const text = 'typingwhilecommandskeepupdatingx';
  await page.evaluate(({activeTurnId, activity}) => {
    const probe = window.composerProbe;
    probe.events = [];
    probe.measure = true;
    probe.updates = 0;
    if (activity === 'idle') return;
    probe.timer = setInterval(() => {
      const marker = 'continuous-' + ++probe.updates;
      probe.patch(activeTurnId, {id: 'live-command', type: 'commandExecution', status: 'inProgress',
        command: 'echo ' + marker, commandActions: [], aggregatedOutput: 'Output ' + marker});
      if (probe.updates % 4 === 0)
        probe.patch(activeTurnId, {id: 'live-worker', type: 'subAgentActivity', kind: 'interacted', agentPath: marker});
    }, 45);
  }, {activeTurnId, activity});
  const sent = [];
  const start = performance.now();
  for (const [i, key] of [...text].entries()) {
    await new Promise(resolve => setTimeout(resolve, Math.max(0, start + i * 80 - performance.now())));
    sent.push(performance.timeOrigin + performance.now());
    await page.keyboard.press(key);
  }
  const updates = await page.evaluate(() => {
    const probe = window.composerProbe;
    clearInterval(probe.timer);
    probe.measure = false;
    return probe.updates;
  });
  if (activity !== 'idle') {
    assert.ok(updates >= 8, 'Several independent execution updates overlap the keystrokes');
    await page.waitForFunction(last => document.querySelector('[data-item-id="live-command"]').textContent.includes('echo continuous-' + last), updates);
  }
  await page.waitForFunction(n => window.composerProbe.samples.length === n && window.composerProbe.samples.every(s => s.frame), text.length);
  const {events, samples} = await page.evaluate(() => ({events: window.composerProbe.events, samples: window.composerProbe.samples}));
  assert.deepEqual(events.filter(e => e.name === 'keydown').map(e => e.trusted), Array(text.length).fill(true));
  assert.deepEqual(events.filter(e => e.name === 'input').map(e => e.trusted), Array(text.length).fill(true));
  assert.deepEqual(samples.map(s => s.value), [...text].map((_, i) => text.slice(0, i + 1)));
  assert.equal(await input.inputValue(), text);
  assert.equal(await input.evaluate(node => node === document.activeElement), true);
  return {updates, samples: samples.map((s, i) => ({inputMs: s.input - sent[i], frameProxyMs: s.frame - sent[i]}))};
}

async function checkScrollWrites(page, activeTurnId) {
  const timeline = page.locator('.timeline');
  // Compare command updates after the three initial replies have replaced their Suspense fallbacks.
  await page.waitForFunction(() => document.querySelectorAll('.timeline .markdown-message h2').length === 3);
  await page.evaluate(() => document.fonts.ready.then(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))));
  await timeline.evaluate(node => {
    const prop = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
    window.composerProbe.scrollWrites = 0;
    Object.defineProperty(node, 'scrollTop', {...prop, set(value) {
      window.composerProbe.scrollWrites++;
      prop.set.call(this, value);
    }});
    node.scrollTop = node.scrollHeight;
  });
  const settle = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  await settle();
  const measure = () => timeline.evaluate(node => ({
    height: node.scrollHeight, gap: node.scrollHeight - node.clientHeight - node.scrollTop, writes: window.composerProbe.scrollWrites,
  }));
  const start = await measure();
  assert.equal(start.writes, 1, 'The scroll setter probe sees the explicit write');
  await page.evaluate(turn => window.composerProbe.patch(turn, {id: 'live-command', type: 'commandExecution', status: 'inProgress',
    command: 'echo same-height', commandActions: []}), activeTurnId);
  await page.waitForFunction(() => document.querySelector('[data-item-id="live-command"]').textContent.includes('echo same-height'));
  await settle();
  const same = await measure();
  assert.equal(same.height, start.height);
  assert.equal(same.writes, start.writes, 'An equal-height update must not rewrite the bottom position');
  await page.evaluate(turn => window.composerProbe.patch(turn, {id: 'scroll-growth', type: 'agentMessage', phase: 'commentary',
    text: Array.from({length: 32}, (_, i) => 'Growth control row ' + i).join('\n\n')}), activeTurnId);
  await page.waitForFunction(() => !!document.querySelector('[data-item-id="scroll-growth"]'));
  await settle();
  const grown = await measure();
  assert.ok(grown.height > same.height);
  assert.equal(grown.writes - same.writes, 1, 'One correction follows the newly added content');
  assert.ok(Math.abs(grown.gap) <= 2);
  return {equalHeightWrites: same.writes - start.writes, growthWrites: grown.writes - same.writes};
}

const executablePath = process.env.CODEX_WEB_TEST_BROWSER;
const browser = await chromium.launch({headless: true, ...(executablePath ? {executablePath} : process.platform === 'win32' ? {channel: 'msedge'} : {}),
  args: ['--disable-extensions', '--disable-background-networking']});
const results = [];
const failures = [];

try {
  for (const {label, locale, viewport, mobile = false, managed = false, activity} of cases) {
    const context = await browser.newContext({locale, viewport, isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block'});
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const errors = [], metrics = [], violations = [];
    const record = {label, locale, viewport, errors, metrics, violations};
    results.push(record);
    try {
      page.on('pageerror', error => errors.push(error.message));
      const mock = fixture(managed, activity === 'long-history');
      const {activeTurnId, posts, reads, respond} = mock;
      await page.route('**/*', async route => {
        const request = route.request();
        const {origin: target, pathname} = new URL(request.url());
        if (target !== origin) return route.abort();
        if (pathname === timelinePath) {
          const etag = `"typing-${mock.version}"`;
          if (request.headers()['if-none-match'] === etag) return route.fulfill({status: 304, headers: {etag}});
          return route.fulfill({json: respond(pathname, request), headers: {etag}});
        }
        if (pathname.startsWith('/api/')) return route.fulfill({json: respond(pathname, request)});
        if (pathname === canonical) return route.fulfill({contentType: 'text/html', body: html});
        if (pathname.startsWith('/assets/')) return route.fulfill({path: resolve(dist, 'assets', basename(pathname))});
        if (pathname === '/icon.svg') return route.fulfill({path: resolve(dist, 'icon.svg')});
        return route.fulfill({status: 404, body: ''});
      });
      await page.addInitScript(installProbe, {locale, sourceId, raw});
      const cdp = await context.newCDPSession(page);
      await cdp.send('Performance.enable');
      // Snapshot counters before and after each sample to avoid a hardware-specific timing assertion.
      const counters = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics
        .filter(({name}) => ['LayoutCount', 'RecalcStyleCount', 'LayoutDuration', 'RecalcStyleDuration'].includes(name))
        .map(({name, value}) => [name, value]));
      await page.goto(origin + canonical);
      await page.locator(`[data-item-id="${replyItemId}"]`).waitFor();
      await page.waitForFunction(raw => window.composerProbe.stream() && (raw || window.composerProbe.seen.length >= 3), raw);
      const initial = await page.evaluate(() => ({lang: document.documentElement.lang, turns: window.composerProbe.renders}));
      const oldTurns = [...new Set(initial.turns.filter(turn => turn !== activeTurnId))];
      assert.equal(initial.lang, locale);
      if (!raw) assert.equal(oldTurns.length, 2, 'Mount establishes both historical render counters');
      await page.waitForFunction(() => document.title === 'Typing fixture - Codex Web');
      const composer = page.locator('.composer');
      const input = composer.locator('textarea');
      const submit = composer.getByRole('button', {name: managed ? 'Send' : '插话', exact: true});
      await submit.waitFor();
      assert.equal(await submit.isEnabled(), false, 'Empty input disables submit');
      await page.locator(`[data-turn-id="${activeTurnId}"] .execution-records > summary`).last().click();
      await page.locator('[data-item-id="live-command"]').waitFor();
      await input.focus();
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Tab');
      assert.equal(await input.evaluate(node => node === document.activeElement), true);
      assert.equal(await input.evaluate(node => node.matches(':focus-visible')), true);

      await cdp.send('Input.insertText', {text: ' '});
      assert.equal(await input.inputValue(), ' ');
      assert.equal(await submit.isEnabled(), false, 'Whitespace alone keeps submit disabled');
      await input.fill('');

      if (continuous) {
        // Exclude initial lazy Markdown loading from the steady-state typing window.
        const turnCount = activity === 'long-history' ? 30 : 3;
        await page.waitForFunction(count => document.querySelectorAll('.timeline .markdown-message h2').length === count, turnCount);
        record.continuous = await typeDuringExecution(page, input, activeTurnId, activity);
        assert.equal(posts.filter(({path}) => path.endsWith('/messages')).length, 0);
        assert.deepEqual(errors, []);
        continue;
      }

      let expected = '';
      const bursts = measure || raw ? [0, 1, 8, 0, 1, 8, 0, 1, 8, 0, 1, 8, 0, 1, 8] : [0, 8, 0];
      for (const [index, count] of bursts.entries()) {
        const before = await counters();
        const marker = `worker-${index}`;
        const ready = page.waitForEvent('console', message => message.text() === 'composer-sample-start');
        await page.evaluate(({count, activeTurnId, marker}) => {
          const probe = window.composerProbe;
          probe.renders = [];
          probe.samples = [];
          probe.measure = true;
          setTimeout(() => {
            console.debug('composer-sample-start');
            for (let update = 0; update < count; update++) {
              probe.patch(activeTurnId, {id: 'live-command', type: 'commandExecution', status: 'inProgress',
                command: `echo ${marker}-${update}`, commandActions: [], aggregatedOutput: `Synthetic output ${update}`});
              probe.patch(activeTurnId, {id: 'live-worker', type: 'subAgentActivity', kind: 'interacted', agentPath: marker});
            }
          }, 10);
        }, {count, activeTurnId, marker});
        await ready;
        const sentAt = performance.timeOrigin + performance.now();
        await cdp.send('Input.insertText', {text: '好'});
        await page.waitForFunction(() => !!window.composerProbe.samples[0]?.frame);
        if (count) await page.waitForFunction(({marker, count}) => {
          const command = document.querySelector('[data-item-id="live-command"]');
          const worker = document.querySelector('[data-item-id="live-worker"]');
          return command?.textContent.includes(`echo ${marker}-${count - 1}`) && worker?.textContent.includes(marker);
        }, {marker, count});
        const sample = await page.evaluate(() => {
          const probe = window.composerProbe;
          probe.measure = false;
          return {renders: probe.renders, sample: probe.samples[0], event: probe.events.at(-1)};
        });
        const after = await counters();
        expected += '好';
        assert.equal(sample.sample.value, expected);
        assert.equal(sample.event.trusted, true);
        assert.equal(await input.inputValue(), expected);
        assert.equal(await submit.isEnabled(), true, 'Current text enables submit');
        const historical = sample.renders.filter(turn => oldTurns.includes(turn)).length;
        const active = sample.renders.filter(turn => turn === activeTurnId).length;
        if (count && !raw) assert.ok(active, 'Live command and sub-agent receipt renders the active turn');
        metrics.push({count, ...(raw ? {} : {historical, active}), inputMs: sample.sample.input - sentAt, frameProxyMs: sample.sample.frame - sentAt,
          ...Object.fromEntries(Object.keys(before).map(name => [name, after[name] - before[name]]))});
        if (historical) violations.push({count, historical});
      }

      if (!raw && !measure) record.scroll = await checkScrollWrites(page, activeTurnId);
      await cdp.send('Input.imeSetComposition', {text: '中文', selectionStart: 2, selectionEnd: 2});
      await page.waitForFunction(() => window.composerProbe.events.some(event => event.name === 'compositionupdate' && event.trusted));
      await input.dispatchEvent('keydown', {key: 'Enter', isComposing: true});
      assert.equal(posts.filter(({path}) => path.endsWith('/messages')).length, 0, 'Enter during composition is not submitted');
      await cdp.send('Input.insertText', {text: '中文确认'});
      expected += '中文确认';
      assert.equal(await input.inputValue(), expected);
      assert.equal(await input.evaluate(node => node === document.activeElement), true);
      record.ime = await page.evaluate(() => window.composerProbe.events.filter(event => event.name.startsWith('composition')));
      assert.ok(record.ime.some(event => event.name === 'compositionend'));
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), viewport.width);
      record.geometry = await composer.evaluate(node => {
        const input = node.querySelector('textarea').getBoundingClientRect();
        const submit = node.querySelector('.primary').getBoundingClientRect();
        return {input: {top: input.top, bottom: input.bottom, left: input.left, right: input.right},
          submit: {top: submit.top, bottom: submit.bottom, left: submit.left, right: submit.right}};
      });
      assert.ok(record.geometry.submit.top > record.geometry.input.bottom, 'Expanded controls clear the focused input');
      await page.screenshot({path: join(run, label + '.png')});

      if (managed) {
        mock.setCanSend(false);
        await submit.locator('xpath=self::button[@disabled]').waitFor();
        mock.setCanSend(true);
        await submit.locator('xpath=self::button[not(@disabled)]').waitFor();
      } else {
        await page.evaluate(() => window.composerProbe.phase('WAITING_APPROVAL'));
        await composer.getByRole('button', {name: '发送', exact: true}).locator('xpath=self::button[@disabled]').waitFor();
        await page.evaluate(() => window.composerProbe.phase('RUNNING'));
        await submit.locator('xpath=self::button[not(@disabled)]').waitFor();
      }
      assert.equal(await input.inputValue(), expected, 'Availability changes preserve the current draft');

      // Use the real composer submission paths. The mock records payload and returns
      // a matching managed reply so clearing the controlled draft can also be tested.
      const target = managed ? '/api' + canonical + '/messages' : nativePath + '/messages';
      const receipt = page.waitForResponse(response => new URL(response.url()).pathname === target && response.request().method() === 'POST');
      if (mobile) await submit.tap();
      else await input.press('Enter');
      assert.equal((await receipt).ok(), true);
      const messages = posts.filter(({path}) => path.endsWith('/messages'));
      assert.equal(messages.length, 1);
      assert.equal(messages[0].body.text, expected, 'Submission uses the latest committed composition');
      if (managed) assert.equal(messages[0].body.expectedVersion, 3);
      else assert.equal(messages[0].body.expectedTurnId, activeTurnId);
      record.receipt = messages[0];
      await page.waitForFunction(() => !document.querySelector('.composer textarea').value);
      await page.waitForFunction(() => document.querySelector('.composer .primary')?.disabled);
      record.nativeReads = reads.filter(path => path === nativePath).length;
      assert.deepEqual(errors, []);
      if (!measure && !raw) assert.deepEqual(violations, [], 'Unchanged history rendered during composer input or active tool updates');
    } catch (error) {
      failures.push(error);
      record.failure = error.message;
      await page.screenshot({path: join(run, label + '-failure.png'), timeout: 3000}).catch(() => {});
    } finally {
      await context.close();
    }
  }
} finally {
  await writeFile(join(run, 'results.json'), JSON.stringify({browser: browser.version(), appFile, raw: !!raw, results}, null, 2));
  await browser.close();
  console.log(`Evidence: ${run}`);
}

assert.equal(failures.length, 0, failures.map(error => error.stack).join('\n'));
