import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { chromium, expect, type Page } from '@playwright/test';
import { Runtime } from '../src/codex/runtime.ts';
import type { AgentExecutor, HarnessSnapshot, HarnessTask } from '../src/harness.ts';
import { Projects } from '../src/projects.ts';
import { buildServer } from '../src/server/app.ts';
import { initializeAuth } from '../src/server/auth.ts';

await mkdir(resolve('.local'),{recursive:true});
const here = await mkdtemp(resolve('.local', 'harness-fullstack-'));
const root = join(here, 'projects');
const dataDir = join(here, 'web');
const nativeHome = join(here, 'fake-native-home');
await mkdir(root);
await mkdir(nativeHome);
const projects = new Projects(root);
const { id: projectId, path: checkout } = await projects.create({
  name: 'Harness smoke project', folderName: 'Smoke project with spaces',
});
const git = (argv: string[]) => execFileSync('git', argv, { cwd: checkout, encoding: 'utf8', windowsHide: true });
git(['init', '-q']);
await writeFile(join(checkout, 'README.md'), '# Harness synthetic fixture\n');
git(['add', 'README.md']);
git(['-c', 'user.name=Harness Fixture', '-c', 'user.email=smoke@example.invalid', 'commit', '-qm', 'Synthetic fixture']);
const baseCommit = git(['rev-parse', 'HEAD']).trim();

const password = 'Synthetic-only-fullstack-passphrase';
await initializeAuth(dataDir, password);
const socket = createServer();
await new Promise<void>(resolveListen => socket.listen(0, '127.0.0.1', resolveListen));
const address = socket.address();
assert.ok(address && typeof address !== 'string');
const origin = 'http://127.0.0.1:' + address.port;
await new Promise<void>((done, fail) => socket.close(error => error ? fail(error) : done()));
const runtime = new Runtime({
  executable: process.execPath, args: [resolve('tests/fixtures/runtime-server.mjs')],
  cwd: nativeHome,
});
runtime.readAccountUsage = async () => ({
  rateLimits:{limitId:'codex',primary:{usedPercent:10,windowDurationMins:300,resetsAt:null}},rateLimitsByLimitId:null,
}) as any;

const calls: string[] = [];
const checkPoints: Array<{ name: string; detail?: unknown }> = [];
const requests: Array<{ path: string; status: number; type?: string; csrfPresent?: boolean }> = [];
const errors: string[] = [];
const consoleIssues: string[] = [];
const blocked = 'Synthetic reviewer unavailable. Record a human review.';
const initialSpec = '# Synthetic specification\nThe fixture writes a local artifact.';
const revisedSpec = initialSpec + '\nVerify result.txt contains the expected string.';
const output = 'Smoke fixture verified result.txt against the approved contract.';
const codex: AgentExecutor = async input => {
  calls.push(input.run.step);
  input.onBinding({nativeSessionId:randomUUID(),turnId:randomUUID(),epoch:'fixture'});
  if (input.run.step === 'implement') {
    assert.equal(input.cwd, input.run.manifest.worktree);
    assert.match(input.prompt, /Generate the synthetic artifact/);
    await writeFile(join(input.cwd, 'result.txt'), 'approved fixture artifact\n');
    return {status:'succeeded',output:'Created result.txt in the task worktree.'};
  }
  assert.notEqual(input.cwd, input.run.manifest.worktree);
  if (input.run.step === 'respond') {
    return {status:'succeeded',output:JSON.stringify({spec:revisedSpec,responses:[
      {findingId:'F1',disposition:'accept',reason:'Added a concrete acceptance check'},
    ]})};
  }
  return {status:'succeeded',output:input.run.step==='spec' ? initialSpec : 'Implement result.txt and verify its exact content.'};
};
const antigravity: AgentExecutor = async () => {
  calls.push('review');
  return {status:'blocked',error:blocked};
};
const local: AgentExecutor = async input => {
  calls.push('verify');
  assert.equal(await readFile(join(input.cwd,'result.txt'),'utf8'),'approved fixture artifact\n');
  return {status:'succeeded', output};
};
const app = await buildServer({
  dataDir, origin, runtime, projects, distDir:resolve(process.env.ACTIVITY_DIST??'dist'),
  harnessExecutors:{codex,antigravity,local},
});
const base = '/api/harness/v1/projects/' + projectId;
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
let page: Page | undefined;
let mobile: Page | undefined;
let status = 'failed';
let failure: string | undefined;
const watch = (tab: Page) => {
  tab.on('pageerror', error => errors.push(error.message));
  tab.on('console', message => {
    if (message.type() === 'error' || message.type() === 'warning') consoleIssues.push(message.type() + ': ' + message.text());
  });
  tab.on('response', response => {
    const path = new URL(response.url()).pathname;
    if (!path.startsWith('/api/')) return;
    const request = response.request();
    if (path.endsWith('/commands')) requests.push({
      path, status:response.status(), type:request.postDataJSON()?.type,
      csrfPresent:!!request.headers()['x-csrf-token'],
    });
    else if (path.endsWith('/events') || path.startsWith('/api/auth/')) {
      requests.push({path,status:response.status()});
    }
  });
};
const login = async (tab:Page, url:string, english=false) => {
  await tab.goto(url, {waitUntil:'domcontentloaded'});
  await tab.getByLabel(english?'Administrator password':'管理员密码').fill(password);
  await tab.getByRole('button',{name:english?'Sign in':'登录',exact:true}).click();
  await expect(tab).toHaveTitle('Codex Web');
};
const shot = async (tab:Page, name:string) => tab.screenshot({path:join(here,name),animations:'disabled'});
const taskUrl = (id:string) => origin + '/harness?project=' + projectId + '&task=' + id;

try {
  await app.listen({host:'127.0.0.1',port:address.port});
  const unauthenticated = await fetch(origin+base+'/snapshot');
  assert.equal(unauthenticated.status,401);
  checkPoints.push({name:'unauthenticated_snapshot',detail:401});
  browser = await chromium.launch({channel:process.platform==='win32'?'msedge':undefined,headless:true});
  const desktop = await browser.newContext({locale:'zh-CN',viewport:{width:1440,height:900},serviceWorkers:'block'});
  page = await desktop.newPage();
  watch(page);
  await login(page,origin+'/');
  await page.getByRole('link',{name:'工作台'}).click({timeout:15_000});
  await page.getByRole('link',{name:'编排任务',exact:true}).click();
  await expect(page.getByRole('heading',{name:'编排任务',exact:true})).toBeVisible();
  await page.getByLabel('工作台项目').selectOption(projectId);
  const rejectedCsrf = await page.request.post(origin+base+'/commands',{
    headers:{origin,'x-csrf-token':'invalid-fixture-csrf'},
    data:{commandId:randomUUID(),expectedVersion:0,type:'create',title:'Rejected CSRF probe'},
  });
  assert.equal(rejectedCsrf.status(),403);
  checkPoints.push({name:'csrf_rejected',detail:403});
  const snapshot = async (id:string) => {
    const response = await page!.request.get(origin+base+'/snapshot');
    assert.equal(response.status(),200);
    const data = await response.json() as HarnessSnapshot;
    const task = data.tasks.find(item=>item.id===id);
    assert.ok(task);
    return {task,cursor:data.cursor};
  };
  await page.getByLabel('任务标题').fill('Generate the synthetic artifact');
  await page.getByLabel('任务需求').fill('Read-only independent review and explicit acceptance');
  const board=await desktop.newPage();
  watch(board);
  await board.goto(origin+'/workbench');
  await expect(board.locator('.activity-sync')).toHaveAttribute('data-online','true');
  const card=board.locator('.activity-card').filter({hasText:'Generate the synthetic artifact'});
  await expect(card).toHaveCount(0);
  let created:HarnessTask;
  {
    const [response] = await Promise.all([
      page.waitForResponse(response=>response.url().endsWith('/commands')&&response.request().postDataJSON()?.type==='create'),
      page.getByRole('button',{name:'创建任务',exact:true}).click(),
    ]);
    assert.equal(response.status(),202);
    created = await response.json() as HarnessTask;
  }
  await expect(page).toHaveURL(taskUrl(created.id));
  const actions = page.getByRole('region',{name:'任务操作'});
  await expect(actions.getByText(blocked,{exact:true})).toBeVisible({timeout:15_000});
  await expect(card).toHaveCount(1);
  await expect(card.getByRole('link')).toHaveAttribute('href',taskUrl(created.id).slice(origin.length));
  await shot(board,'01-workflow-on-board.png');
  await expect(page.getByText('事件流已连接',{exact:true})).toBeVisible();
  await actions.getByText('冻结审阅包',{exact:true}).click();
  await actions.getByRole('button',{name:'读取审阅包'}).click();
  await expect(actions.getByLabel('冻结审阅包')).toHaveValue(/synthetic specification/i);
  await actions.getByLabel('冻结审阅包').scrollIntoViewIfNeeded();
  await shot(page,'01-blocked-handoff-desktop-zh.png');
  await actions.getByText('冻结审阅包',{exact:true}).first().click();

  const importReview = async (findings:unknown[]) => {
    await actions.getByText('导入审阅 JSON',{exact:true}).click();
    await actions.getByLabel('选择 JSON 文件').setInputFiles({
      name:'review.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify({findings})),
    });
    await expect(actions.getByLabel('JSON 内容')).toHaveValue(/findings/);
    await actions.getByRole('button',{name:'提交 JSON'}).click();
  };
  await importReview([{findingId:'F1',severity:'major',location:'Acceptance',evidence:'The output test is missing',suggestion:'Check exact artifact content'}]);
  await expect(page.getByText('Added a concrete acceptance check',{exact:true})).toBeVisible({timeout:15_000});
  await expect(actions.getByText(blocked,{exact:true})).toBeVisible({timeout:15_000});
  await importReview([]);
  const approve = actions.getByRole('button',{name:'确认定稿并生成 Plan'});
  await expect(approve).toBeVisible({timeout:15_000});
  assert.deepEqual(calls,['spec','review','respond','review']);
  const checkpoint = await snapshot(created.id);
  assert.equal(checkpoint.task.gate,'before_plan');
  assert.equal(checkpoint.task.runs.at(-1)?.adapter,'human');
  assert.equal(checkpoint.task.runs.filter(run=>run.adapter==='human').length,2);
  checkPoints.push({name:'pre_plan_gate',detail:{cursor:checkpoint.cursor,status:checkpoint.task.status,calls:[...calls]}});
  await actions.getByRole('button',{name:'附理由打回'}).click();
  await expect(actions.getByLabel('决定理由',{exact:true})).toBeFocused();
  const reason=actions.locator('textarea');
  await reason.fill('Checked frozen Spec and staged evidence');
  await reason.press('Tab');
  await expect(approve).toBeFocused();
  await expect(approve).toHaveCSS('outline-width','2px');
  await expect(approve).toHaveCSS('outline-style','solid');
  await expect(approve).toHaveCSS('outline-color','rgb(130, 217, 180)');
  const desktopGap = await approve.evaluate(button=>button.nextElementSibling!.getBoundingClientRect().left-button.getBoundingClientRect().right);
  assert.equal(desktopGap,8);
  checkPoints.push({name:'desktop_keyboard_focus_and_spacing',detail:{outlinePx:2,gapPx:desktopGap}});
  await approve.scrollIntoViewIfNeeded();
  await shot(page,'02-before-plan-desktop-zh.png');
  await page.keyboard.press('Enter');
  const evidence = page.getByRole('region',{name:'验证证据'});
  await expect(evidence.getByText(output,{exact:true})).toBeVisible({timeout:20_000});
  assert.deepEqual(calls,['spec','review','respond','review','plan','implement','verify']);
  await page.getByText('任务 Git 差异',{exact:true}).click();
  await page.getByRole('button',{name:'读取 Git 差异'}).click();
  await expect(page.getByLabel('任务 Git 差异')).toContainText('+approved fixture artifact');
  await page.getByLabel('任务 Git 差异').scrollIntoViewIfNeeded();
  await shot(page,'03-diff-desktop-zh.png');
  const delivery = await snapshot(created.id);
  assert.equal(delivery.task.status,'ready');
  await expect(card).toHaveAttribute('data-state','review');
  await board.getByRole('button',{name:'时间轴',exact:true}).click();
  await expect(board.locator('.activity-lane')).toHaveCount(1);
  assert.equal(delivery.task.runs.at(-1)?.manifest.baseCommit,baseCommit);
  assert.equal(git(['status','--porcelain']),'');
  checkPoints.push({name:'isolated_implementation',detail:{cursor:delivery.cursor,status:'ready',sourceCheckoutClean:true}});

  const narrow=await browser.newContext({locale:'en-US',viewport:{width:390,height:844},serviceWorkers:'block'});
  mobile=await narrow.newPage();
  watch(mobile);
  await login(mobile,taskUrl(created.id),true);
  await expect(mobile.getByRole('heading',{name:'Workflows',exact:true})).toBeVisible({timeout:15_000});
  await expect(mobile.getByText('Event stream connected',{exact:true})).toBeVisible();
  const accept=mobile.getByRole('button',{name:'Accept delivery',exact:true});
  await accept.scrollIntoViewIfNeeded();
  await expect(accept).toBeVisible();
  assert.ok(await mobile.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  const narrowGap = await accept.evaluate(button=>button.nextElementSibling!.getBoundingClientRect().top-button.getBoundingClientRect().bottom);
  assert.equal(narrowGap,6);
  checkPoints.push({name:'narrow_spacing_and_overflow',detail:{gapPx:narrowGap,widthPx:390}});
  await shot(mobile,'04-accept-mobile-en.png');
  await accept.click();
  await expect(mobile.getByRole('heading',{name:'Completed',exact:true})).toBeVisible();
  await expect(page.getByRole('heading',{name:'已完成',exact:true})).toBeVisible();
  const final = await snapshot(created.id);
  assert.equal(final.task.status,'completed');
  await expect(board.locator('.activity-lane')).toHaveCount(0);
  await board.getByRole('button',{name:/最近结束/}).click();
  await expect(board.locator('.activity-lane')).toHaveAttribute('data-state','completed');
  await shot(board,'06-workflow-completed.png');
  checkPoints.push({name:'activity_workflow_cycle',detail:'created -> reviewed -> completed via event stream'});
  assert.ok(final.cursor>delivery.cursor);
  checkPoints.push({name:'acceptance_seen_over_sse_on_other_browser_context',detail:{cursor:final.cursor,status:final.task.status}});
  assert.deepEqual(requests.filter(item=>item.path.endsWith('/commands')).map(item=>[item.type,item.status,item.csrfPresent]),[
    ['create',202,true],['manual_review',202,true],['manual_review',202,true],['approve',202,true],['accept',202,true],
  ]);
  assert.ok(requests.some(item=>item.path===base+'/events'&&item.status===200));
  assert.equal(await page.locator('vite-error-overlay').count(),0);
  assert.deepEqual(errors,[]);
  await shot(mobile,'05-completed-mobile-en.png');
  status='passed';
} catch (error) {
  failure=error instanceof Error ? error.stack : String(error);
  console.error(failure);
  if (page) {
    await shot(page,'failure-desktop.png').catch(()=>{});
    await writeFile(join(here,'failure-dom.txt'),await page.locator('body').innerText().catch(()=>''),'utf8');
  }
  if (mobile) await shot(mobile,'failure-mobile.png').catch(()=>{});
} finally {
  const result={status,origin,projectId,checkPoints,calls,requests,errors,consoleIssues,failure};
  await writeFile(join(here,'result.json'),JSON.stringify(result,null,2),'utf8');
  console.log(JSON.stringify({status,evidence:here,failure}));
  await browser?.close();
  app.server.closeAllConnections();
  await app.close();
  await runtime.close();
  if (status!=='passed') process.exitCode=1;
}
