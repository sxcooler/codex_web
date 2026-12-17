import { test, expect, type Page } from '@playwright/test';

const nestedRepository = 'packages/ui';
const worktreeFile = 'src/work tree #draft.txt';
const stagedFile = 'src/staged #draft.txt';
const renamedFile = 'docs/new name #guide.txt';
const missingFile = 'docs/missing.txt';
const recreatedFile = 'docs/recreated.txt';
const binaryFile = 'assets/logo.bin';
const sharedFile = 'src/same-path.txt';
const conversationId = 'c4100000-0000-4000-8000-000000000001';
const conversationUrl = '/conversations/' + conversationId;
const diff = { hunks: [{ oldStart: 1, newStart: 1, oldLines: 0, newLines: 1, lines: [{ kind: 'add', newLine: 1, text: 'Content at diff time' }] }] };
const commit = { id: 'a'.repeat(40), parents: [], subject: 'Change documentation', author: 'Demo Developer', date: '2026-11-26T08:00:00Z', refs: [] };
const other = { ...commit, id: 'b'.repeat(40), subject: 'Commit on another branch' };
const branches = [{ ref: 'refs/heads/main', name: 'main', current: true }, { ref: 'refs/heads/other', name: 'other', current: false }];
const worktreeFiles = [
  { path: worktreeFile, status: 'M', added: 7, deleted: 2 },
  { path: missingFile, status: 'D', added: 0, deleted: 2 },
  { path: binaryFile, status: 'M', binary: true },
];
const currentFiles = [worktreeFile, stagedFile, nestedRepository + '/' + renamedFile, nestedRepository + '/' + recreatedFile];

const labels = {
  'zh-CN': {
    uncommitted: '未提交变更', history: 'Git 日志', files: '文件', repository: 'Git 仓库',
    edit: (path: string) => `编辑工作区文件 ${path}`, done: '结束', editMissing: '文件不可用，请刷新目录。',
    back: '后退', open: (path: string) => `在文件栏打开 ${path}`, unavailable: '文件已不可用。',
  },
  en: {
    uncommitted: 'Uncommitted Changes', history: 'Git history', files: 'Files', repository: 'Git repository',
    edit: (path: string) => `Edit working copy of ${path}`, done: 'Done', editMissing: 'File unavailable. Refresh the directory.',
    back: 'Back', open: (path: string) => `Open in Files: ${path}`, unavailable: 'File is no longer available.',
  },
} as const;

async function mockGitFiles(page: Page, locale: keyof typeof labels, latePath?: string, unconfirmedRepository?: string, snapshot?: {worktree:string[];staged:string[];count:number;fail?:boolean;revision?:string|null;historyPaths?:string[]}) {
  let pendingEntry = latePath ? Promise.withResolvers<void>() : undefined;
  const pendingRepositories = unconfirmedRepository ? Promise.withResolvers<void>() : undefined;
  const opened: string[] = [], edited: string[] = [];
  const errors: string[] = [], statusReads: string[] = [];
  await page.addInitScript(({ language, latePath, unconfirmedRepository }) => {
    localStorage.setItem('codex-web:locale:v1', language);
    localStorage.setItem('codex-web:panels:v1', JSON.stringify({ version: 1, left: false, right: true }));
    localStorage.setItem('codex.project-panel.git-files-project', JSON.stringify({
      tab: 'history', history: { repository: unconfirmedRepository, uncommitted: !unconfirmedRepository },
    }));
    window.EventSource = class extends EventTarget {
      constructor() { super(); queueMicrotask(() => this.dispatchEvent(new MessageEvent('ready', { data: JSON.stringify({ instance: 'git-files', projectCatalog: 0, sessions: 0, usage: 0 }) }))); }
      close() {}
    } as typeof EventSource;
    if (latePath) {
      const fetch = window.fetch;
      window.fetch = (input, init) => {
        const url = new URL(String(input), location.origin);
        return fetch(input, /\/files\/(entry|edit)$/.test(url.pathname) && url.searchParams.get('path') === latePath ? { ...init, signal: undefined } : init);
      };
    }
  }, { language: locale, latePath, unconfirmedRepository });
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const file = url.searchParams.get('path') ?? '';
    let json: object = {};
    let status = 200;
    if (path === '/api/auth/session') json = { authenticated: true, csrfToken: 'test' };
    else if (path === '/api/projects') json = { projects: [] };
    else if (path === '/api/sessions') json = { data: [], nextCursor: null };
    else if (path === '/api/models') json = { data: [] };
    else if (path === '/api/permission-modes') json = { modes: [] };
    else if (path === '/api' + conversationUrl) json = { conversationId, conversationUrl, source: 'native', sourceId: 'git-files', agentId: 'codex', legacyUrl: '/sessions/git-files' };
    else if (path === '/api/sessions/git-files') json = {
      project: { id: 'git-files-project', path: 'C:/work/demo' },
      thread: { id: 'git-files', cwd: 'C:/work/demo', turns: unconfirmedRepository ? [
        { id: 'completed', status: 'completed', items: [{ id: 'file-link', type: 'agentMessage', text: '[Workspace file](C:/work/demo/src/staged%20%23draft.txt)' }] },
      ] : [] },
      phase: 'IDLE',
      pending: [],
    };
    else if (path.endsWith('/git/files')) {
      const staged = url.searchParams.get('staged'); statusReads.push(staged ?? '');
      if (snapshot) {
        if (snapshot.fail && !url.searchParams.get('repository')) { status = 503; json = { error: 'Status temporarily unavailable' }; }
        else {
          const files = (paths:string[]) => paths.map(path => ({ path, status: 'M' }));
          const result = url.searchParams.get('repository') ? { worktree: [], staged: [], count: 0, revision: other.id }
            : { worktree: files(snapshot.worktree), staged: files(snapshot.staged), count: snapshot.count, revision: snapshot.revision === undefined ? commit.id : snapshot.revision };
          json = staged === 'both' ? result : { files: staged === 'true' ? result.staged : result.worktree, revision: result.revision };
        }
      } else json = { files: url.searchParams.get('repository') ? [] : staged === 'true' ? [{ path: stagedFile, status: 'A', added: 2, deleted: 0 }] : worktreeFiles };
    }
    else if (path.endsWith('/git/diff') || path.endsWith('/git/commit/diff')) json = diff;
    else if (path.endsWith('/git/repositories')) {
      await pendingRepositories?.promise;
      json = { repositories: [
        { path: '', name: 'demo', kind: 'main', available: true },
        { path: nestedRepository, kind: 'nested', available: true },
      ], complete: true };
    }
    else if (path.endsWith('/git/log')) {
      const ref = url.searchParams.get('ref');
      json = { repository: true, commits: snapshot && ref !== 'HEAD' ? ref === 'all' ? [other, commit] : [other] : [commit], branches: snapshot ? branches : [], nextCursor: null, revision: commit.id };
    }
    else if (path.endsWith('/git/commit')) json = { commit: { ...commit, message: commit.subject }, parent: null, files: snapshot?.historyPaths?.map(path => ({ path, added: 1, deleted: 0 })) ?? [
      { path: renamedFile, oldPath: 'docs/old name.txt', status: 'renamed', added: 6, deleted: 3 },
      { path: missingFile, status: 'deleted', added: 0, deleted: 3 },
      { path: recreatedFile, status: 'deleted', added: 0, deleted: 8 },
    ] };
    else if (path.endsWith('/files/entry')) {
      opened.push(file);
      if (file === latePath) await pendingEntry?.promise;
      if (currentFiles.includes(file)) json = { path: file, type: 'file' };
      else { status = 404; json = { error: 'File unavailable in workspace' }; }
    } else if (path.endsWith('/files/edit')) {
      edited.push(file);
      if (file === latePath) await pendingEntry?.promise;
      if (currentFiles.includes(file)) json = { path: file, workspaceId: url.searchParams.get('workspaceId'), version: '1'.repeat(64), text: 'Working copy of ' + file };
      else if (file === binaryFile) { status = 415; json = { code: 'FILE_READ_ONLY', error: 'Binary content' }; }
      else { status = 404; json = { error: 'Missing working copy' }; }
    } else if (path.endsWith('/files/content')) {
      if (currentFiles.includes(file)) json = { text: 'Working copy of ' + file };
      else { status = 404; json = { error: 'File unavailable in workspace' }; }
    } else if (path.endsWith('/files')) {
      json = { files: currentFiles.filter(file => file.slice(0, file.lastIndexOf('/')) === url.searchParams.get('directory')).map(path => ({ path, type: 'file' })) };
    }
    await route.fulfill({ status, json });
  });

  return { opened, edited, errors, statusReads, releaseEntry: pendingEntry?.resolve, releaseRepositories: pendingRepositories?.resolve,
    holdNextEntry: () => (pendingEntry = Promise.withResolvers<void>()).resolve };
}

for (const width of [1440, 390]) for (const locale of ['zh-CN', 'en'] as const) {
  test(`uncommitted graph row and HEAD align in ${locale} at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    const snapshot = { worktree: [sharedFile, ...Array.from({ length: 8 }, (_, i) => `draft-${i}.txt`)], staged: [sharedFile], count: 9 };
    const { statusReads, errors } = await mockGitFiles(page, locale, undefined, undefined, snapshot);
    await page.goto('/sessions/git-files');
    if (width <= 1280) await page.locator('[data-panel-toggle="right"]').click();
    const graph = page.locator('.git-commit-graph'), first = graph.locator('.git-uncommitted'), ordinary = graph.locator('.git-commit');
    await expect(first.locator('.commit-summary')).toHaveText(locale === 'en' ? 'Uncommitted Changes (9)' : '未提交变更（9）');
    await expect(page.locator('.git-change-group .git-file-diff')).toHaveCount(10);
    expect(statusReads).toEqual(['both']);
    const measure = await graph.evaluate(node => {
      const rect = (selector:string) => node.querySelector(selector)!.getBoundingClientRect();
      const row = rect('.git-uncommitted'), circle = rect('circle.git-worktree-node');
      return { height: row.height, centerError: Math.abs((circle.top + circle.bottom - row.top - row.bottom) / 2), summaryError: Math.abs(rect('.git-commit .commit-summary').left - rect('.git-uncommitted .commit-summary').left), selected: getComputedStyle(node.querySelector('.git-uncommitted')!).backgroundColor, ordinary: getComputedStyle(node.querySelector('.git-commit')!).backgroundColor };
    });
    expect(measure.height).toBe(48); expect(measure.centerError).toBeLessThanOrEqual(1); expect(measure.summaryError).toBeLessThanOrEqual(1);
    expect(measure.selected).not.toBe(measure.ordinary);
    await ordinary.focus(); await page.keyboard.press('Shift+Tab'); await expect(first).toBeFocused();
    await expect(first).toHaveCSS('outline-width', '2px');
    await page.screenshot({ path: info.outputPath('git-uncommitted-focus.png') });
    await ordinary.press('Enter'); await expect(ordinary).toHaveAttribute('aria-pressed', 'true');
    await first.press('Space'); await expect(first).toHaveAttribute('aria-pressed', 'true');
    const branch = page.locator('.git-history-controls select').last();
    await branch.selectOption('all'); await expect(ordinary).toHaveCount(2);
    const end = await graph.locator('path.git-worktree-link').evaluate((path:SVGPathElement) => {
      const { x, y } = path.getPointAtLength(path.getTotalLength()); return { x, y };
    });
    const head = graph.locator('circle').nth(2);
    expect(end.x).toBeCloseTo(Number(await head.getAttribute('cx'))); expect(end.y).toBeCloseTo(Number(await head.getAttribute('cy')));
    await branch.selectOption('refs/heads/other');
    await expect(graph.locator('path.git-worktree-link')).toHaveCount(0); await expect(first).toContainText('main');
    await page.screenshot({ path: info.outputPath('git-filtered-uncommitted.png') });
    expect(statusReads).toEqual(['both']); expect(errors).toEqual([]);
  });
}

for (const operation of ['open', 'edit'] as const) test(`shared Git file only reports a failed ${operation} on the triggering group`, async ({ page }, info) => {
  const snapshot = { worktree: [sharedFile], staged: [sharedFile], count: 1 };
  await mockGitFiles(page, 'en', undefined, undefined, snapshot);
  await page.goto('/sessions/git-files');
  const rows = page.locator('.git-change-group .git-file-row');
  await expect(rows).toHaveCount(2);
  const description = labels.en[operation](sharedFile);
  for (const index of [0, 1]) {
    const trigger = rows.nth(index).getByRole('button', { name: description, exact: true });
    await trigger.press('Enter');
    await expect(rows.nth(index).getByRole('alert')).toHaveText(operation === 'edit' ? labels.en.editMissing : labels.en.unavailable);
    await expect(trigger).toBeFocused(); await expect(trigger).toHaveAttribute('aria-describedby');
    await expect(rows.nth(1 - index).getByRole('alert')).toHaveCount(0);
    await expect(rows.nth(index).locator('.git-file-diff')).toHaveAttribute('aria-selected', 'false');
    await page.screenshot({ path: info.outputPath(`git-${operation}-group-${index}.png`) });
  }
});

test('worktree and staged trees keep independent expansion and complete action paths',async({page},info)=>{
  const path=worktreeFile;
  const worktree=[path,...Array.from({length:20},(_,i)=>`src/draft-${i}.txt`)];
  const stagedPaths=[stagedFile,...worktree.slice(1)];
  await mockGitFiles(page,'en',undefined,undefined,{worktree,staged:stagedPaths,count:worktree.length+1});
  await page.goto('/sessions/git-files');
  const changed=page.getByRole('tree',{name:'Working tree',exact:true}),staged=page.getByRole('tree',{name:'Staged',exact:true});
  const folder=changed.getByRole('treeitem',{name:'src',exact:true}),stagedFolder=staged.getByRole('treeitem',{name:'src',exact:true});
  await expect(folder).toHaveAttribute('aria-expanded','true');
  await expect(stagedFolder).toHaveAttribute('aria-expanded','true');
  await folder.press('ArrowLeft');
  await expect(folder).toHaveAttribute('aria-expanded','false');
  await expect(stagedFolder).toHaveAttribute('aria-expanded','true');
  await folder.press('ArrowRight');
  const changedFile=changed.locator(`[data-path="${path}"]`);
  await expect(changedFile).toBeVisible();
  await expect(changed.getByRole('button',{name:labels.en.open(path),exact:true})).toBeVisible();
  for(const [tree,file] of [[changed,path],[staged,stagedFile]] as const){
    const edit=tree.getByRole('button',{name:labels.en.edit(file),exact:true});
    await edit.press('Enter');
    await expect(page.locator('.preview-shell:modal .cm-content')).toHaveText('Working copy of '+file);
    await page.getByRole('button',{name:labels.en.done,exact:true}).click();
    await expect(edit).toBeFocused();
  }
  await page.screenshot({path:info.outputPath('git-worktree-and-staged.png')});
  await folder.press('ArrowLeft');
  await expect(changedFile).toHaveCount(0);
  await expect(staged.locator(`[data-path="${stagedFile}"]`)).toBeVisible();
});

for (const width of [1440, 390]) for (const locale of ['zh-CN', 'en'] as const) {
  test(`Git file lists offer bulk expansion in ${locale} at ${width}px`, async ({ page }, info) => {
    const language = locale === 'en'
      ? { collapse: 'Collapse all', expand: 'Expand all', refresh: '↻ Refresh' }
      : { collapse: '全部收起', expand: '全部展开', refresh: '↻ 刷新' };
    const worktree = ['README.md', worktreeFile, ...Array.from({ length: 20 }, (_, i) => `src/features/nested-${i}.txt`)];
    const staged = [stagedFile, 'docs/guide.md'];
    const historyPaths = ['README.md', ...Array.from({ length: 21 }, (_, i) => `docs/history/file-${i}.md`)];
    const snapshot = { worktree, staged, count: worktree.length + staged.length, historyPaths };
    await page.setViewportSize({ width, height: 900 });
    const { errors, statusReads } = await mockGitFiles(page, locale, undefined, undefined, snapshot);
    await page.goto('/sessions/git-files');
    if (width <= 1280) await page.locator('[data-panel-toggle="right"]').click();

    const uncommitted = page.locator('.uncommitted-files-section');
    const groups = uncommitted.locator('.git-change-group');
    const worktreeRows = groups.first().locator('.git-file-diff'), stagedRows = groups.last().locator('.git-file-diff');
    const collapse = uncommitted.getByRole('button', { name: language.collapse, exact: true });
    const expand = uncommitted.getByRole('button', { name: language.expand, exact: true });
    await expect(collapse).toBeVisible();
    await expect(worktreeRows).toHaveCount(worktree.length);
    await expect(stagedRows).toHaveCount(staged.length);
    const heading = uncommitted.locator('.panel-section-toggle');
    await heading.focus();
    await page.keyboard.press('Tab');
    await expect(collapse).toBeFocused();
    await expect(collapse).toHaveCSS('outline-width', '2px');
    const headingBox = await heading.boundingBox(), controlBox = await collapse.boundingBox();
    expect(controlBox!.x - headingBox!.x - headingBox!.width).toBeGreaterThanOrEqual(width <= 680 ? 6 : 8);
    await page.screenshot({ path: info.outputPath('git-expanded-focus.png') });

    await page.keyboard.press('Space');
    await expect(expand).toBeFocused();
    await expect(worktreeRows).toHaveCount(1);
    await expect(stagedRows).toHaveCount(0);
    snapshot.worktree = [...worktree, 'fresh-draft.md'];
    snapshot.count++;
    await page.getByRole('button', { name: language.refresh, exact: true }).click();
    await expect.poll(() => statusReads.length).toBe(2);
    await expect(worktreeRows).toHaveCount(2);
    await expect(stagedRows).toHaveCount(0);
    await expect(expand).toBeVisible();
    await expand.click();
    await expect(worktreeRows).toHaveCount(snapshot.worktree.length);
    await expect(stagedRows).toHaveCount(staged.length);
    const folder = groups.first().locator('[data-path="src/"]');
    await folder.press('ArrowLeft');
    await expect(stagedRows).toHaveCount(staged.length);
    await expect(expand).toBeVisible();
    await expand.click();
    await expect(worktreeRows).toHaveCount(snapshot.worktree.length);

    await page.locator('.git-commit').first().click();
    const history = page.locator('.commit-files-section');
    const historyRows = history.locator('.git-file-diff');
    await expect(historyRows).toHaveCount(historyPaths.length);
    const collapseHistory = history.getByRole('button', { name: language.collapse, exact: true });
    await collapseHistory.click();
    await expect(historyRows).toHaveCount(1);
    await page.screenshot({ path: info.outputPath('git-history-collapsed.png') });
    await history.getByRole('button', { name: language.expand, exact: true }).click();
    await expect(historyRows).toHaveCount(historyPaths.length);
    await expect(page.locator('vite-error-overlay')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(errors).toEqual([]);
  });
}

test('a failed status refresh keeps the count and details for that repository until retry', async ({ page }) => {
  const snapshot = { worktree: [sharedFile], staged: [] as string[], count: 1, fail: true, revision: commit.id };
  const { statusReads } = await mockGitFiles(page, 'en', undefined, undefined, snapshot);
  await page.goto('/sessions/git-files');
  const panel = page.locator('#right-sidebar'), row = panel.locator('.git-uncommitted'), error = panel.locator('.git-status-error');
  await expect(error).toContainText('Status temporarily unavailable');
  await expect(row).toHaveCount(0);
  const retry = error.getByRole('button', { name: 'Retry' });
  snapshot.fail = false; await retry.click();
  await expect(row).toContainText('Uncommitted Changes (1)');
  await expect(panel.locator('.git-change-group .git-file-diff')).toHaveCount(1);
  snapshot.fail = true; await panel.getByRole('button', { name: '↻ Refresh' }).click();
  await expect(error).toBeVisible(); await expect(row).toContainText('Uncommitted Changes (1)');
  await expect(panel.locator('.git-change-group .git-file-diff')).toHaveCount(1);
  snapshot.fail = false; snapshot.revision = other.id; await retry.click();
  await expect(error).toHaveCount(0); await expect(panel.locator('.git-worktree-link')).toHaveCount(0);
  snapshot.worktree = []; snapshot.count = 0;
  await panel.getByRole('button', { name: '↻ Refresh' }).click(); await expect(row).toHaveCount(0);
  await panel.getByRole('combobox', { name: 'Git repository' }).selectOption(nestedRepository);
  await expect.poll(() => statusReads).toEqual(Array(6).fill('both'));
  await expect(row).toHaveCount(0);
});

test('history can still display the two single groups from an older server', async ({ page }) => {
  const { statusReads } = await mockGitFiles(page, 'en');
  await page.route(url => url.pathname.endsWith('/git/files') && url.searchParams.get('staged') === 'both', route => route.fulfill({ status: 400, json: { error: 'Invalid request', code: 'REQUEST_VALIDATION_FAILED' } }));
  await page.goto('/sessions/git-files');
  const panel = page.locator('#right-sidebar');
  await expect(panel.locator('.git-uncommitted')).toContainText('Uncommitted Changes (4)');
  await expect(panel.locator('.git-change-group .git-file-diff')).toHaveCount(4);
  expect(statusReads.sort()).toEqual(['false', 'true']);
  await expect(panel.locator('.git-status-error')).toHaveCount(0);
});

test('a removed action row leaves one list error and late errors are dropped after changing repositories', async ({ page }, info) => {
  const snapshot = { worktree: [sharedFile], staged: [sharedFile], count: 1 };
  const { opened, releaseEntry, holdNextEntry } = await mockGitFiles(page, 'en', sharedFile, undefined, snapshot);
  await page.goto(conversationUrl);
  const panel = page.locator('#right-sidebar'), rows = panel.locator('.git-change-group .git-file-row');
  const action = labels.en.open(sharedFile);
  await rows.first().getByRole('button', { name: action }).press('Enter');
  await expect.poll(() => opened).toEqual([sharedFile]);
  snapshot.worktree = [];
  await panel.getByRole('button', { name: 'Fetch remote updates' }).click();
  await expect(rows).toHaveCount(1);
  await deliverLateEntry(page, sharedFile, releaseEntry!);
  await expect(panel.locator('.change-details').getByRole('alert')).toHaveText(sharedFile + ' · ' + labels.en.unavailable);
  await expect(rows.first().getByRole('alert')).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('git-removed-action-error.png') });
  const releaseNext = holdNextEntry();
  await rows.first().getByRole('button', { name: action }).press('Enter');
  await expect.poll(() => opened).toEqual([sharedFile, sharedFile]);
  await panel.getByRole('combobox', { name: 'Git repository' }).selectOption(nestedRepository);
  await expect(rows).toHaveCount(0);
  await deliverLateEntry(page, sharedFile, releaseNext);
  await expect(panel.getByText(labels.en.unavailable)).toHaveCount(0);
});

async function deliverLateEntry(page: Page, path: string, releaseEntry: () => void, operation: 'entry' | 'edit' = 'entry') {
  const delivered = page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname.endsWith('/files/' + operation) && url.searchParams.get('path') === path;
  });
  releaseEntry();
  expect(await (await delivered).finished()).toBe(null);
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

for (const width of [1440, 390]) for (const locale of ['zh-CN', 'en'] as const) {
  test(`Git file rows open current project files in ${locale} at ${width}px`, async ({ page }, info) => {
    const copy = labels[locale];
    await page.setViewportSize({ width, height: 900 });
    const { opened, errors } = await mockGitFiles(page, locale);
    await page.goto('/sessions/git-files');
    if (width <= 1280) await page.locator('[data-panel-toggle="right"]').click();
    const panel = page.locator('#right-sidebar');
    const button = (name: string) => panel.getByRole('button', { name, exact: true });
    const uncommitted = panel.getByRole('button', { name: new RegExp('^'+copy.uncommitted) });
    const openInFiles = (path: string) => button(copy.open(path));
    const preview = panel.locator('.preview-content:visible');
    const assertWorkingCopy = async (path: string) => {
      await expect(button(copy.files)).toHaveAttribute('aria-pressed', 'true');
      await expect(preview).toContainText('Working copy of ' + path);
      await expect(panel.locator('.directory-path')).toHaveText(path.slice(0, path.lastIndexOf('/')));
      await expect(button(copy.files)).toBeFocused();
    };

    const diffButton = panel.locator(`.git-file-diff[data-path="${worktreeFile}"]`);
    await diffButton.click();
    await expect(preview).toContainText('Content at diff time');
    expect(opened).toEqual([]);
    const icon = openInFiles(worktreeFile);
    await expect(icon).toBeVisible({ timeout: 3000 });
    await diffButton.focus();
    await page.keyboard.press('Tab');
    await expect(icon).toBeFocused();
    await expect(icon).toHaveAttribute('title', copy.open(worktreeFile));
    const rect = (await icon.boundingBox())!, diffRect = (await diffButton.boundingBox())!;
    expect(rect.x - (diffRect.x + diffRect.width)).toBeGreaterThanOrEqual(width === 390 ? 6 : 8);
    if (width === 390) {
      expect(rect.height).toBeGreaterThanOrEqual(44);
      expect(rect.width).toBeGreaterThanOrEqual(44);
    }
    await page.screenshot({ path: info.outputPath('changes-keyboard-focus.png') });
    await page.keyboard.press('Enter');
    await assertWorkingCopy(worktreeFile);
    expect(opened).toEqual([worktreeFile]);

    await button(copy.history).click();
    await expect(uncommitted).toHaveAttribute('aria-pressed', 'true');
    await expect(openInFiles(missingFile)).toHaveCount(0);
    await panel.locator(`.git-file-diff[data-path="${missingFile}"]`).click();
    await expect(preview).toContainText('Content at diff time');

    await openInFiles(stagedFile).click();
    await assertWorkingCopy(stagedFile);
    await button(copy.back).click();
    await expect(preview).toContainText('Working copy of ' + worktreeFile);

    await button(copy.history).click();
    await panel.getByRole('combobox', { name: copy.repository }).selectOption(nestedRepository);
    await panel.getByRole('button', { name: new RegExp(commit.subject) }).click();
    await panel.getByRole('treeitem', { name: /^docs\/old name.txt → new name/ }).click();
    const historyDialog = panel.locator('dialog:modal');
    await expect(historyDialog).toContainText('Content at diff time');
    await page.keyboard.press('Escape');
    await expect(historyDialog).toHaveCount(0);

    const missingHistoryAction = openInFiles(nestedRepository + '/' + missingFile);
    await missingHistoryAction.click();
    await expect(missingHistoryAction.locator('..').getByRole('alert')).toHaveText(copy.unavailable);
    await expect(missingHistoryAction).toHaveAccessibleDescription(copy.unavailable);
    await expect(button(copy.history)).toHaveAttribute('aria-pressed', 'true');
    await page.screenshot({ path: info.outputPath('history-missing-file.png') });

    await openInFiles(nestedRepository + '/' + renamedFile).click();
    await assertWorkingCopy(nestedRepository + '/' + renamedFile);
    await page.screenshot({ path: info.outputPath('files-after-history.png') });
    await button(copy.history).click();
    await openInFiles(nestedRepository + '/' + recreatedFile).click();
    await assertWorkingCopy(nestedRepository + '/' + recreatedFile);

    expect(opened).toEqual([worktreeFile, stagedFile, nestedRepository + '/' + missingFile, nestedRepository + '/' + renamedFile, nestedRepository + '/' + recreatedFile]);
    expect(errors).toEqual([]);
  });
}

for (const width of [1440, 390]) for (const locale of ['zh-CN', 'en'] as const) {
  test(`Git edit opens the working copy from changes and commits in ${locale} at ${width}px`, async ({ page }, info) => {
    const copy = labels[locale];
    const { opened, edited, errors } = await mockGitFiles(page, locale);
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/sessions/git-files');
    if (width <= 1280) await page.locator('[data-panel-toggle="right"]').click();
    const panel = page.locator('#right-sidebar'), history = panel.getByRole('button', { name: copy.history, exact: true });
    const pencil = (path: string) => panel.locator('.history-panel').getByRole('button', { name: copy.edit(path), exact: true });
    const editor = panel.locator('.preview-shell:modal .cm-content');
    const selectAndFinish = async (path: string) => {
      await pencil(path).press('Enter');
      await expect(editor).toBeFocused();
      await expect(editor).toHaveText('Working copy of ' + path);
      await panel.getByRole('button', { name: copy.done, exact: true }).click();
      await expect(history).toHaveAttribute('aria-pressed', 'true');
      await expect(pencil(path)).toBeFocused();
    };
    const diffButton = panel.locator(`.git-file-diff[data-path="${worktreeFile}"]`);
    await diffButton.click();
    const open = panel.getByRole('button', { name: copy.open(worktreeFile), exact: true }), edit = pencil(worktreeFile);
    await expect(edit).toBeVisible({ timeout: 2500 });
    await open.focus(); await page.keyboard.press('Tab');
    await expect(edit).toBeFocused(); await expect(edit).toHaveAttribute('title', copy.edit(worktreeFile));
    const a = (await open.boundingBox())!, b = (await edit.boundingBox())!;
    expect(b.x - (a.x + a.width)).toBeGreaterThanOrEqual(width === 390 ? 6 : 8);
    expect(b.y).toBe(a.y); expect(b.height).toBe(a.height); expect(b.x + b.width).toBeLessThanOrEqual(width);
    if (width === 390) expect(Math.min(b.width, b.height)).toBeGreaterThanOrEqual(44);
    await page.screenshot({ path: info.outputPath('git-edit-focused.png') });
    await selectAndFinish(worktreeFile);
    await expect(diffButton).toHaveAttribute('aria-selected', 'true');
    await selectAndFinish(worktreeFile);
    await expect(pencil(missingFile)).toHaveCount(0);
    await selectAndFinish(stagedFile);
    await pencil(binaryFile).click();
    await expect(pencil(binaryFile).locator('..').getByRole('alert')).toBeVisible();
    await expect(editor).toHaveCount(0);
    await panel.getByRole('combobox', { name: copy.repository }).selectOption(nestedRepository);
    const chosen = panel.getByRole('button', { name: new RegExp(commit.subject) });
    await chosen.click();
    const missing = pencil(nestedRepository + '/' + missingFile);
    await missing.click();
    await expect(missing).toHaveAccessibleDescription(copy.editMissing);
    await expect(panel.getByRole('button', { name: copy.open(nestedRepository + '/' + missingFile), exact: true })).not.toHaveAttribute('aria-describedby');
    await expect(history).toHaveAttribute('aria-pressed', 'true');
    const renamed = nestedRepository + '/' + renamedFile;
    await selectAndFinish(renamed);
    await expect(chosen).toHaveAttribute('aria-pressed', 'true');
    await page.screenshot({ path: info.outputPath('git-commit-edit-return.png') });
    await selectAndFinish(nestedRepository + '/' + recreatedFile);
    expect(edited).toEqual([worktreeFile, worktreeFile, stagedFile, binaryFile, nestedRepository + '/' + missingFile, renamed, nestedRepository + '/' + recreatedFile]);
    expect(opened).toEqual([]); expect(errors).toEqual([]);
  });
}

test('reloading a conflicting Git edit keeps its return to the original list', async ({ page }) => {
  await mockGitFiles(page, 'en');
  await page.route('**/files/save', route => route.fulfill({ status: 409, json: { code: 'FILE_VERSION_CONFLICT', error: 'Changed on disk' } }));
  await page.goto('/sessions/git-files');
  const panel = page.locator('#right-sidebar'), pencil = panel.getByRole('button', { name: labels.en.edit(worktreeFile), exact: true });
  await pencil.click();
  const editor = panel.locator('.preview-shell:modal .cm-content');
  await expect(editor).toBeFocused(); await editor.press('End'); await page.keyboard.insertText(' draft');
  await panel.getByRole('button', { name: 'Save', exact: true }).click();
  await panel.getByRole('button', { name: 'Reload from disk' }).click();
  await page.getByRole('dialog', { name: 'Unsaved changes' }).getByRole('button', { name: 'Discard changes' }).click();
  await expect(editor).toHaveText('Working copy of ' + worktreeFile);
  await panel.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(panel.getByRole('button', { name: 'Git history', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(pencil).toBeFocused();
});

for (const operation of ['entry', 'edit'] as const) test('a late history ' + operation + ' lookup leaves the newer diff selected', async ({ page }) => {
  const latePath = nestedRepository + '/' + renamedFile;
  const { opened, edited, releaseEntry } = await mockGitFiles(page, 'en', latePath);
  await page.goto('/sessions/git-files');
  const panel = page.locator('#right-sidebar');
  const history = panel.getByRole('button', { name: 'Git history', exact: true });
  await history.click();
  await panel.getByRole('combobox', { name: 'Git repository' }).selectOption(nestedRepository);
  await panel.getByRole('button', { name: new RegExp(commit.subject) }).click();
  const action = operation === 'edit' ? labels.en.edit : labels.en.open;
  await panel.getByRole('button', { name: action(latePath), exact: true }).click();
  await expect.poll(() => operation === 'edit' ? edited : opened).toEqual([latePath]);
  await panel.locator(`.git-file-diff[data-path="${recreatedFile}"]`).click();
  const dialog = panel.locator('dialog:modal');
  await expect(dialog).toContainText('Content at diff time');
  await deliverLateEntry(page, latePath, releaseEntry!, operation);
  await expect(history).toHaveAttribute('aria-pressed', 'true');
  await expect(dialog).toContainText('recreated.txt');
});

test('a late worktree file lookup leaves the current project selection intact', async ({ page }) => {
  const { opened, releaseEntry } = await mockGitFiles(page, 'en', worktreeFile);
  await page.goto('/tests/git-fetch-notice.html');
  const panel = page.locator('#right-sidebar');
  await panel.locator('.git-uncommitted').click();
  await expect(panel.getByRole('button', { name: labels.en.edit(worktreeFile), exact: true })).toHaveCount(0);
  await panel.getByRole('button', { name: labels.en.open(worktreeFile), exact: true }).click();
  await expect.poll(() => opened).toEqual([worktreeFile]);
  await page.evaluate(() => (window as any).renderNoticeSession('other-session', 'other-project'));
  await panel.locator('.git-uncommitted').click();
  await panel.getByRole('button', { name: labels.en.open(stagedFile), exact: true }).click();
  const preview = panel.locator('.preview-content:visible');
  await expect(preview).toContainText('Working copy of ' + stagedFile);
  await deliverLateEntry(page, worktreeFile, releaseEntry!);
  await expect(preview).toContainText('Working copy of ' + stagedFile);
  await expect(preview).not.toContainText(worktreeFile);
});

test('automatic repository fallback preserves a file already opening from the conversation', async ({ page }) => {
  const { opened, releaseEntry, releaseRepositories } = await mockGitFiles(page, 'en', stagedFile, 'removed-repository');
  await page.goto('/sessions/git-files');
  const panel = page.locator('#right-sidebar');
  const repository = panel.getByRole('combobox', { name: 'Git repository' });
  await expect(repository).toHaveValue('removed-repository');
  await page.getByRole('link', { name: 'Workspace file', exact: true }).click();
  await expect.poll(() => opened).toEqual([stagedFile]);
  releaseRepositories!();
  await expect(repository).toHaveValue('');
  await deliverLateEntry(page, stagedFile, releaseEntry!);
  await expect(panel.locator('.preview-content:visible')).toContainText('Working copy of ' + stagedFile);
});
