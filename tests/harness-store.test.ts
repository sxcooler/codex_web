import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { HarnessCommand, HarnessTask, RunResult } from '../src/harness.ts';
import { HarnessStore } from '../src/orchestration/store.ts';

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'codex-harness-'));
  const file = join(directory, 'harness.sqlite');
  const stores: HarnessStore[] = [];
  t.after(() => {
    for (const store of stores) store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const open = () => {
    const store = new HarnessStore(file);
    stores.push(store);
    return store;
  };
  return { file, store: open(), open };
}

const openCommand: HarnessCommand = { commandId: 'create', expectedVersion: 0, type: 'create', title: 'Add a dashboard' };
const finding = { findingId: 'f1', severity: 'major', location: 'Spec §2', evidence: 'No rollback described', suggestion: 'Add rollback' };
const review = (...findings: unknown[]) => JSON.stringify({ findings });
const response = (disposition: 'accept' | 'dispute') => JSON.stringify({
  spec: 'Revised specification', responses: [{ findingId: 'f1', disposition, reason: 'Rollback evidence' }],
});
const result = (output: string): RunResult => ({ status: 'succeeded', output });

function commit(store: HarnessStore, task: HarnessTask, type: HarnessCommand['type'], text?: string) {
  return store.command(task.projectId, { commandId: randomUUID(), expectedVersion: task.version, type, taskId: task.id, text });
}

function run(store: HarnessStore, task: HarnessTask, output: RunResult) {
  const claimed = store.claim(task.projectId, task.id, { owner: 'fixture' });
  assert.ok(claimed);
  return store.finish(task.projectId, task.id, claimed.id, output);
}

test('an unknown verification requires a successful new LocalRunner attempt before acceptance', t => {
  const {store}=fixture(t);
  let task=run(store,store.command('one',openCommand),result('Frozen spec'));
  task=run(store,task,result(review()));
  task=commit(store,task,'approve');
  task=run(store,task,result('Plan'));
  task=run(store,task,result('Implementation'));
  task=run(store,task,{status:'unknown',error:'The verifier did not confirm exit'});
  assert.throws(()=>commit(store,task,'reconcile',JSON.stringify({outcome:'succeeded',evidence:'Operator report',output:'passed'})),{statusCode:409});
  assert.equal(store.get('one',task.id).status,'unknown');
  task=commit(store,task,'reconcile',JSON.stringify({outcome:'stopped',evidence:'The verifier process exited'}));
  task=run(store,commit(store,task,'retry'),result('Fresh verifier returned success'));
  assert.equal(commit(store,task,'accept').status,'completed');
});

test('replays a persisted command across state changes and fences other project and stale requests', t => {
  const { store } = fixture(t);
  const changes: string[] = [];
  const unsubscribe = store.onChange((projectId, taskId) => changes.push(projectId + '/' + taskId));
  const task = store.command('one', openCommand);
  assert.equal(task.version, 1);
  const reviewTask = run(store, task, result('Initial spec'));
  assert.deepEqual(store.command('one', { ...openCommand }), task);
  assert.equal(store.get('one', task.id).runs.length, 1);
  assert.throws(() => store.command('one', { ...openCommand, title: 'other' }), { statusCode: 409 });
  assert.throws(() => commit(store, task, 'retry'), { statusCode: 409 });
  assert.throws(() => store.get('two', task.id), { statusCode: 410 });
  assert.equal(store.command('two', openCommand).projectId, 'two');
  assert.deepEqual(store.events('one', 0).events.map(event => event.cursor), [1, 2, 3]);
  assert.deepEqual(store.events('two', 0).events.map(event => event.cursor), [1]);
  assert.equal(store.events('one', 4).reset, true);
  assert.deepEqual(changes.slice(0, 3), Array(3).fill('one/' + task.id));
  unsubscribe();
  assert.equal(reviewTask.step, 'review');
});

test('enforces a single live writer across processes and recovers interrupted runs before dispatch', t => {
  const { file, store, open } = fixture(t);
  const task = store.command('one', openCommand);
  const manifest = { worktree: { path: 'C:/example/worktree' } };
  const claimed = store.claim('one', task.id, manifest);
  assert.ok(claimed);
  manifest.worktree.path = 'mutated';
  store.bind('one', task.id, claimed.id, { nativeSessionId: 'native', epoch: 'e1' });
  store.bind('one', task.id, claimed.id, { nativeSessionId: 'native', turnId: 'turn' });
  assert.throws(() => store.bind('one', task.id, claimed.id, { nativeSessionId: 'other' }), { statusCode: 410 });
  const code = `import {HarnessStore} from ${JSON.stringify(new URL('../src/orchestration/store.ts', import.meta.url).href)}; new HarnessStore(process.argv[1]).close();`;
  const conflict = spawnSync(process.execPath, ['--input-type=module', '-e', code, file], { encoding: 'utf8', timeout: 5000 });
  assert.equal(conflict.status, 1, conflict.stderr);
  assert.match(conflict.stderr, /writer lease/i);
  store.close();
  const resumed = open();
  const unknown = resumed.get('one', task.id);
  assert.equal(unknown.status, 'unknown');
  assert.equal(unknown.runs[0].status, 'unknown');
  assert.deepEqual(unknown.runs[0].binding, { nativeSessionId: 'native', epoch: 'e1', turnId: 'turn' });
  assert.deepEqual(unknown.runs[0].manifest.worktree, { path: 'C:/example/worktree' });
  assert.deepEqual(resumed.command('one', openCommand), task);
  assert.equal(resumed.next(), undefined);
  assert.throws(() => commit(resumed, unknown, 'retry'), { statusCode: 409 });
  assert.throws(() => commit(resumed, unknown, 'reconcile', 'retry risks checked'), { statusCode: 400 });
  assert.throws(() => resumed.finish('one', task.id, claimed.id, result('late output')), { statusCode: 410 });
  const reconciled = commit(resumed, unknown, 'reconcile', JSON.stringify({ outcome: 'stopped', evidence: 'Native turn terminated and worktree verified' }));
  assert.equal(reconciled.status, 'blocked');
  assert.equal(reconciled.runs[0].status, 'unknown');
  assert.deepEqual(reconciled.runs[0].reconciliation, {
    outcome: 'stopped', evidence: 'Native turn terminated and worktree verified',
    previousError: 'Service restarted before a terminal run result was recorded',
  });
  assert.equal(resumed.next(), undefined);
  const retried = commit(resumed, reconciled, 'retry');
  const retry = resumed.claim('one', retried.id, {});
  assert.ok(retry);
  assert.equal(retry.parentId, claimed.id);
  assert.equal(retry.conversationId === claimed.conversationId, false);
});

test('an abrupt process exit releases the writer lease without redriving a claimed step', t => {
  const { file, store, open } = fixture(t);
  const task = store.command('one', openCommand);
  store.close();
  const module = JSON.stringify(new URL('../src/orchestration/store.ts', import.meta.url).href);
  const script = `import { HarnessStore } from ${module};
    const store = new HarnessStore(process.argv[1]);
    const run = store.claim('one', process.argv[2], { dispatch: 'before process exit' });
    process.stdout.write(run.id);
    process.exit(0);`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, file, task.id], {
    encoding: 'utf8', timeout: 5000,
  });
  assert.equal(child.status, 0, child.stderr);
  const resumed = open();
  const recovered = resumed.get('one', task.id);
  assert.equal(recovered.status, 'unknown');
  assert.equal(recovered.runs[0].id, child.stdout);
  assert.equal(recovered.runs[0].manifest.dispatch, 'before process exit');
  assert.equal(resumed.next(), undefined);
  const next = commit(resumed, recovered, 'reconcile', JSON.stringify({
    outcome: 'succeeded', evidence: 'Former native run completed. Checked existing spec in the isolated worktree.',
    output: 'Recovered specification',
  }));
  assert.equal(next.step, 'review');
  assert.equal(next.runs.length, 1);
  assert.equal(next.runs[0].status, 'succeeded');
  assert.equal(next.runs[0].output, 'Recovered specification');
  assert.equal(next.runs[0].reconciliation?.outcome, 'succeeded');
  assert.equal(resumed.decisions('one').at(-1)?.type, 'reconcile');
});

test('failed event commits roll back terminal output and are safe to finish again', t => {
  const { file, store } = fixture(t);
  const task = store.command('one', openCommand);
  const claimed = store.claim('one', task.id, { source: 'fixture' });
  assert.ok(claimed);
  const inspector = new DatabaseSync(file);
  try {
    assert.equal(inspector.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal');
    inspector.exec("CREATE TRIGGER abort_event BEFORE INSERT ON harness_events BEGIN SELECT RAISE(ABORT, 'test write fault'); END");
    assert.throws(() => store.finish('one', task.id, claimed.id, result('spec output')), /test write fault/);
    assert.equal(store.get('one', task.id).runs[0].output, undefined);
    assert.equal(store.get('one', task.id).status, 'running');
    inspector.exec('DROP TRIGGER abort_event');
  } finally {
    inspector.close();
  }
  const finished = store.finish('one', task.id, claimed.id, result('spec output'));
  assert.equal(finished.step, 'review');
  assert.equal(finished.runs[0].output, 'spec output');
  assert.equal(finished.runs[0].digest, createHash('sha256').update('spec output').digest('hex'));
  assert.equal(store.snapshot('one').cursor, 3);
});

test('preparation freezes run inputs before binding and carries predecessor artifact digests', t => {
  const { store, open } = fixture(t);
  const task = store.command('one', openCommand);
  const spec = run(store, task, result('Spec artifact'));
  const claimed = store.claim('one', task.id, { role: 'independent reviewer' });
  assert.ok(claimed);
  assert.throws(() => store.prepare('one', task.id, claimed.id, { role: 'author' }), { statusCode: 409 });
  const manifest = { worktree: { path: '/isolated' }, branch: 'fixture' };
  const prepared = store.prepare('one', task.id, claimed.id, manifest);
  const cursor = store.snapshot('one').cursor;
  assert.deepEqual(store.prepare('one', task.id, claimed.id, manifest), prepared);
  assert.equal(store.snapshot('one').cursor, cursor);
  assert.throws(() => store.prepare('one', task.id, claimed.id, { branch: 'other' }), { statusCode: 409 });
  store.bind('one', task.id, claimed.id, { nativeSessionId: 'review-session' });
  assert.throws(() => store.prepare('one', task.id, claimed.id, { projection: 'late' }), { statusCode: 409 });
  store.close();
  const resumed = open();
  const runRecord = resumed.get('one', task.id).runs.at(-1);
  assert.equal(runRecord?.status, 'unknown');
  assert.equal(runRecord?.manifest.branch, 'fixture');
  assert.deepEqual(runRecord?.manifest.inputDigests, [{
    runId: spec.runs[0].id, digest: createHash('sha256').update('Spec artifact').digest('hex'),
  }]);
});

test('returns snapshot-required for a cursor beyond replay retention and keeps the decision receipt', t => {
  const { store } = fixture(t);
  let task = run(store, store.command('one', openCommand), result('Spec'));
  task = run(store, task, result(review()));
  const approval: HarnessCommand = {
    commandId: 'approve', type: 'approve', taskId: task.id, expectedVersion: task.version, text: 'Reviewed spec evidence',
  };
  const approved = store.command('one', approval);
  const approvalCursor = store.snapshot('one').cursor;
  for (let index = 0; index < 1025; index++) {
    store.command('one', { ...openCommand, commandId: `new-${index}` });
  }
  assert.deepEqual(store.events('one', approvalCursor), { reset: true, events: [] });
  const cursor = store.snapshot('one').cursor;
  assert.equal(store.events('one', cursor - 1024).events.length, 1024);
  assert.deepEqual(store.command('one', approval), approved);
  assert.deepEqual(store.decisions('one'), [{
    commandId: 'approve', type: 'approve', reason: 'Reviewed spec evidence', task: approved,
  }]);
});

test('requires human sign-off before plan and a successful evidence-bearing verify before acceptance', t => {
  const { store } = fixture(t);
  let task = run(store, store.command('one', openCommand), result('Initial spec'));
  task = run(store, task, { status: 'blocked', error: 'Reviewer identity unavailable' });
  assert.throws(() => commit(store, task, 'manual_review', review(finding, finding)), { statusCode: 400 });
  task = commit(store, task, 'manual_review', review());
  assert.equal(task.runs.at(-1)?.adapter, 'human');
  assert.equal(task.status, 'needs_you');
  assert.equal(task.gate, 'before_plan');
  assert.equal(store.next(), undefined);
  assert.equal(store.claim('one', task.id, {}), undefined);
  task = commit(store, task, 'approve', 'Approved original spec');
  assert.equal(task.step, 'plan');
  task = run(store, task, result('Implementation plan'));
  task = run(store, task, result('Implemented dashboard'));
  task = run(store, task, result(' '));
  assert.equal(task.status, 'blocked');
  assert.throws(() => commit(store, task, 'accept'), { statusCode: 409 });
  task = commit(store, task, 'retry');
  task = run(store, task, result('npm test: 8 passed'));
  assert.equal(task.status, 'ready');
  task = commit(store, task, 'accept', 'Observed all assertions');
  assert.equal(task.status, 'completed');
  assert.deepEqual(store.decisions('one').map(entry => entry.reason), ['Approved original spec', 'Observed all assertions']);
});

test('preserves matching per-round evidence and sends stalled high-priority findings to human resolution', t => {
  const { store } = fixture(t);
  let task = run(store, store.command('one', openCommand), result('Initial spec'));
  task = run(store, task, result(review(finding)));
  assert.equal(task.step, 'respond');
  task = run(store, task, result(JSON.stringify({ spec: 'Revised specification', responses: [] })));
  assert.equal(task.status, 'blocked');
  task = commit(store, task, 'manual_review', response('accept'));
  assert.equal(task.step, 'review');
  assert.equal(task.round, 2);
  task = run(store, task, result(review(finding)));
  task = run(store, task, result(response('accept')));
  assert.equal(task.status, 'needs_you');
  assert.equal(task.gate, 'disagreement');
  assert.equal(task.findings[0].findingId, 'f1');
  assert.equal(task.responses[0].findingId, 'f1');
  assert.equal(task.runs.filter(entry => entry.step === 'review').length, 2);
  assert.equal(store.next(), undefined);
  assert.throws(() => commit(store, task, 'approve'), { statusCode: 400 });
  task = commit(store, task, 'revise', 'Need a staged rollback procedure');
  task = run(store, task, result('Rollback updated by request'));
  assert.equal(task.gate, 'disagreement');
  assert.equal(task.round, 2);
  task = commit(store, task, 'approve', 'Verified manual rollback update');
  assert.equal(task.step, 'plan');
});

test('a high-priority dispute immediately requires a reasoned decision', t => {
  const { store } = fixture(t);
  let task = run(store, store.command('one', openCommand), result('Initial spec'));
  task = run(store, task, result(review(finding)));
  task = run(store, task, result(response('dispute')));
  assert.equal(task.gate, 'disagreement');
  assert.equal(task.round, 1);
  assert.equal(store.next(), undefined);
});

test('forks a reviewed checkpoint by reference and requires an independent human approval for each branch', t => {
  const { store, open } = fixture(t);
  const original = store.command('one', openCommand);
  const spec = store.claim('one', original.id, {});
  assert.ok(spec);
  const baseCommit = 'a'.repeat(40);
  store.prepare('one', original.id, spec.id, { baseCommit });
  const reviewTask = store.finish('one', original.id, spec.id, result('Initial specification'));
  const fork = (task: HarnessTask): HarnessCommand => ({
    commandId: 'fork-a', type: 'fork', taskId: task.id, expectedVersion: task.version, title: 'Variant A',
  });
  assert.throws(() => store.command('one', fork(reviewTask)), { statusCode: 409 });
  let gate = run(store, reviewTask, result(review(finding)));
  gate = run(store, gate, result(response('accept')));
  gate = run(store, gate, result(review()));
  const input = fork(gate);
  assert.throws(() => store.command('two', input), { statusCode: 410 });
  const variantA = store.command('one', input);
  const variantB = store.command('one', { ...input, commandId: 'fork-b', title: 'Variant B' });
  const sourceSpecRun = gate.runs.find(run => run.step === 'respond');
  assert.ok(sourceSpecRun);
  assert.ok(variantA.id !== variantB.id && variantA.id !== gate.id);
  assert.deepEqual(variantA.forkedFrom, {
    taskId: gate.id, runId: sourceSpecRun.id, reviewRunId: gate.runs.at(-1)?.id, baseCommit,
    specDigest: createHash('sha256').update('Revised specification').digest('hex'),
  });
  assert.deepEqual(variantB.forkedFrom, variantA.forkedFrom);
  assert.equal(variantA.status, 'needs_you');
  assert.equal(variantA.gate, 'before_plan');
  assert.deepEqual(variantA.runs, []);
  assert.deepEqual(store.get('one', gate.id), gate);
  assert.throws(() => store.command('one', { ...input, title: 'Changed variant' }), { statusCode: 409 });
  assert.throws(() => store.command('one', { ...fork(variantA), commandId: 'fork-clone' }), { statusCode: 409 });
  assert.equal(store.claim('one', variantA.id, {}), undefined);
  assert.equal(store.next(), undefined);
  const approved = commit(store, variantA, 'approve');
  const plan = store.claim('one', approved.id, {});
  assert.equal(plan?.step, 'plan');
  assert.deepEqual(plan?.manifest.forkedFrom, variantA.forkedFrom);
  assert.equal(store.get('one', variantB.id).gate, 'before_plan');
  assert.equal(store.get('one', gate.id).gate, 'before_plan');
  const revised = run(store, commit(store, gate, 'revise', 'Change after last review'), result('Unreviewed revision'));
  assert.equal(revised.gate, 'before_plan');
  assert.throws(() => store.command('one', { ...fork(revised), commandId: 'fork-unreviewed' }), { statusCode: 409 });
  store.close();
  const resumed = open();
  assert.deepEqual(resumed.command('one', input), variantA);
  assert.deepEqual(resumed.specification('one', variantA.id), {
    runId: sourceSpecRun.id, text: 'Revised specification', digest: variantA.forkedFrom!.specDigest,
  });
  assert.deepEqual(resumed.checkpointEvidence('one', variantA.id).map(run => run.id), gate.runs.map(run => run.id));
});

test('freezes task-level Codex overrides and lets a fork inherit, replace, or clear them', t => {
  const { store, open } = fixture(t);
  const command = { ...openCommand, model: 'fixture', effort: 'high' };
  const task = store.command('one', command);
  assert.equal(task.model, 'fixture');
  assert.equal(task.effort, 'high');
  assert.throws(() => store.command('one', { ...command, effort: 'low' }), { statusCode: 409 });
  assert.throws(() => store.command('one',{...command,commandId:'invalid-model',model:'  '}),{statusCode:400});
  const spec = store.claim('one', task.id, { baseCommit: 'b'.repeat(40), model: 'caller-mismatch' })!;
  assert.equal(spec.manifest.model, 'fixture');
  assert.equal(spec.manifest.effort, 'high');
  const written = store.finish('one', task.id, spec.id, result('Fixture specification'));
  const reviewing = store.claim('one', written.id, {})!;
  assert.equal(reviewing.adapter,'antigravity');
  assert.equal(reviewing.manifest.model,undefined);
  assert.equal(reviewing.manifest.effort,undefined);
  const reviewed = store.finish('one',written.id,reviewing.id,result(review()));
  assert.throws(() => store.command('one', {
    commandId:'disallowed',expectedVersion:reviewed.version,type:'approve',taskId:reviewed.id,model:'fixture',
  }),{statusCode:400});
  const fork: HarnessCommand = { commandId:'fork',expectedVersion:reviewed.version,type:'fork',taskId:reviewed.id,title:'Variant' };
  const inherited = store.command('one',fork);
  const changed = store.command('one',{...fork,commandId:'variant',model:'actual-text',effort:'low'});
  const defaults = store.command('one',{...fork,commandId:'defaults',model:null,effort:null});
  assert.deepEqual([inherited.model,inherited.effort],['fixture','high']);
  assert.deepEqual([changed.model,changed.effort],['actual-text','low']);
  assert.deepEqual([defaults.model,defaults.effort],[undefined,undefined]);
  store.close();
  const resumed = open();
  assert.deepEqual(resumed.command('one',command),task);
  assert.deepEqual(resumed.command('one',fork),inherited);
  const approved = commit(resumed,changed,'approve');
  const plan = resumed.claim('one',approved.id,{})!;
  assert.deepEqual([plan.manifest.model,plan.manifest.effort],['actual-text','low']);
});
