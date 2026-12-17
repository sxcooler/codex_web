import assert from 'node:assert/strict';
import {chmod, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {join, relative, resolve} from 'node:path';
import {test, type TestContext} from 'node:test';
import {executeChanges, previewChanges, stagedPrompt} from '../src/server/git/changes.ts';
import {gitRunner, type GitContext} from '../src/server/git/context.ts';
import type {GitCommand, GitFileState, GitState} from '../src/server/git/contracts.ts';

async function fixture(t: TestContext) {
  const root = resolve('.local', 'git12');
  await mkdir(root, {recursive: true});
  const path = await mkdtemp(join(root, 'changes-test-'));
  t.after(async () => {
    assert.match(relative(root, path), /^changes-test-[^\\/]+$/);
    await rm(path, {recursive: true, force: true});
  });
  const work = join(path, 'work');
  await mkdir(work);
  const runner = gitRunner(work);
  const git: GitContext['git'] = async (args, options) => {
    try {return await runner.git(args, options);}
    catch (error) {throw new Error(`${args.slice(0, 2).join(' ')}: ${(error as Error).message}`, {cause: error});}
  };
  const run = {...runner, git};
  await git(['init', '--initial-branch=work']);
  const hooks = join(work, '.git', 'test-hooks');
  await mkdir(hooks);
  for (const [key, value] of [
    ['user.name', 'Test Git'], ['user.email', 'test@example.invalid'],
    ['core.hooksPath', '.git/test-hooks'], ['core.autocrlf', 'false'],
    ['commit.gpgsign', 'false'], ['push.gpgsign', 'false'], ['tag.gpgsign', 'false'],
  ]) await git(['config', key, value]);
  const file = (name: string, content: string | Buffer) => writeFile(join(work, name), content);
  const head = async () => (await git(['rev-parse', '--verify', 'HEAD'], {allowed: [0, 128]})).trim();
  const restricted = (name: string) => name === 'restricted.txt' || name.startsWith('restricted/');
  let recovered = 0;
  async function context(): Promise<GitContext> {
    const records = (await git(['status', '--porcelain=v1', '-z', '--untracked-files=all'])).split('\0').filter(Boolean);
    const files: GitFileState[] = [];
    for (let i = 0; i < records.length; i++) {
      const [index, worktree] = records[i];
      const path = records[i].slice(3);
      const originalPath = /[RC]/.test(index + worktree) ? records[++i] : undefined;
      files.push({index, worktree, path, originalPath});
    }
    const upstreamText = (await git(['for-each-ref', '--format=%(upstream)%00%(upstream:remotename)%00%(upstream:remoteref)', 'refs/heads/work'])).trimEnd();
    const [upstreamRef, upstreamRemote, upstreamRemoteRef] = upstreamText.split('\0');
    const state: GitState = {
      identity: 'fixture', version: 'fixture', gitVersion: '2.55.0', writable: true,
      head: await head(), branch: 'work', protected: false, subject: '', message: '',
      upstreamRef: upstreamRef || undefined, upstreamRemote: upstreamRemote || undefined, upstreamRemoteRef: upstreamRemoteRef || undefined,
      remotes: (await git(['remote'])).trim().split('\n').filter(Boolean),
      refs: (await git(['for-each-ref', '--format=%(refname)%00%(objectname)', 'refs/heads', 'refs/remotes'])).trim().split('\n')
        .filter(Boolean).map(line => {
          const [ref, oid] = line.split('\0');
          return {ref, oid, name: ref};
        }),
      files: files.filter(file => !restricted(file.path) && (!file.originalPath || !restricted(file.originalPath))),
      restricted: files.filter(file => restricted(file.path)).length,
      restrictedStaged: files.filter(file => restricted(file.path) && file.index !== ' ' && file.index !== '?').length,
      restrictedConflicts: 0, conflicts: [], stashes: [], recovery: [],
    };
    return {path: work, gitDir: join(work, '.git'), commonDir: join(work, '.git'), operationId: 'fixture',
      ...run, state, restricted, async checkRewrite() {}, async recovery() {recovered++;}};
  }
  async function apply(command: GitCommand) {
    const c = await context();
    const preview = await previewChanges(c, command);
    const result = await executeChanges(c, command);
    return {preview, result};
  }
  async function setupRemote() {
    const remote = join(path, 'remote');
    await mkdir(remote);
    const bare = gitRunner(remote);
    await bare.git(['init', '--bare', '--initial-branch=work']);
    await git(['remote', 'add', 'origin', remote]);
    return {remote, bare};
  }
  return {work, hooks, git, head, file, context, apply, setupRemote, recovered: () => recovered};
}

test('file actions stay within the selected literal paths and support an unborn index', async t => {
  const repo = await fixture(t);
  const name = '-初稿[一].txt';
  await repo.file(name, 'first\n');
  await repo.file('other.txt', 'not staged\n');
  await repo.apply({action: 'stage', paths: [name]});
  assert.equal(await repo.git(['diff', '--cached', '--name-only', '-z']), name + '\0');
  await repo.apply({action: 'unstage', paths: [name]});
  assert.equal(await repo.git(['diff', '--cached', '--name-only', '-z']), '');
  assert.equal(await readFile(join(repo.work, name), 'utf8'), 'first\n');
  await repo.apply({action: 'stage', paths: [name]});
  await repo.apply({action: 'commit', message: '首次提交'});
  assert.equal(await repo.git(['ls-tree', '--name-only', '-z', 'HEAD']), name + '\0');
  await repo.file(name, 'staged\n');
  await repo.apply({action: 'stage', paths: [name]});
  await repo.file(name, 'discard this\n');
  const restore = await repo.apply({action: 'restore', paths: [name]});
  assert.match(restore.preview.diff!, /discard this/);
  assert.equal(await readFile(join(repo.work, name), 'utf8'), 'staged\n');
  await repo.apply({action: 'unstage', paths: [name]});
  assert.equal(await readFile(join(repo.work, name), 'utf8'), 'staged\n');
  await assert.rejects(previewChanges(await repo.context(), {action: 'restore', paths: ['other.txt']}), /tracked file/);
});

test('stage and unstage selected blocks preserve CRLF and a missing final newline', async t => {
  const repo = await fixture(t);
  await repo.git(['config', 'core.autocrlf', 'true']);
  const middle = Array.from({length: 13}, (_, i) => `line-${i}`);
  const original = ['old first', ...middle, 'old last'].join('\r\n');
  const modified = ['new first', ...middle, 'new last'].join('\r\n');
  await repo.file('tracked.txt', original);
  await repo.apply({action: 'stage', paths: ['tracked.txt']});
  await repo.apply({action: 'commit', message: 'base'});
  await repo.file('tracked.txt', modified);
  const first = await repo.apply({action: 'stageHunk', paths: ['tracked.txt'], hunk: 1});
  assert.match(first.preview.diff!, /\+new first/);
  assert.doesNotMatch(first.preview.diff!, /new last/);
  assert.equal(await repo.git(['show', ':tracked.txt']), ['new first', ...middle, 'old last'].join('\n'));
  const last = await repo.apply({action: 'stageHunk', paths: ['tracked.txt'], hunk: 1});
  assert.match(last.preview.diff!, /No newline at end of file/);
  assert.equal(await repo.git(['show', ':tracked.txt']), modified.replaceAll('\r\n', '\n'));
  await repo.apply({action: 'unstageHunk', paths: ['tracked.txt'], hunk: 2});
  assert.equal(await repo.git(['show', ':tracked.txt']), ['new first', ...middle, 'old last'].join('\n'));
  assert.deepEqual(await readFile(join(repo.work, 'tracked.txt')), Buffer.from(modified));
  await repo.file('intent.txt', 'not staged\n');
  await repo.git(['add', '-N', '--', 'intent.txt']);
  await assert.rejects(previewChanges(await repo.context(), {action: 'stageHunk', paths: ['intent.txt'], hunk: 1}), /whole-file staging/);
  assert.doesNotMatch(await stagedPrompt(await repo.context()), /intent/);
});

test('commit rejects hidden staged paths and stops when a hook changes the confirmed tree', async t => {
  const repo = await fixture(t);
  await repo.file('visible.txt', 'intended\n');
  await repo.file('restricted.txt', 'restricted staged content\n');
  await repo.git(['add', '--', 'visible.txt', 'restricted.txt']);
  await assert.rejects(previewChanges(await repo.context(), {action: 'commit', message: 'first'}), /restricted staged/);
  await assert.rejects(stagedPrompt(await repo.context()), /restricted staged/);
  await repo.git(['rm', '--cached', '--', 'restricted.txt']);
  const snapshot = await repo.context();
  const command: GitCommand = {action: 'commit', message: 'first'};
  await previewChanges(snapshot, command);
  await repo.file('visible.txt', 'unexpected index change\n');
  await repo.git(['add', '--', 'visible.txt']);
  await assert.rejects(executeChanges(snapshot, command), /staged changes changed/);
  assert.equal(await repo.head(), '');
  const hook = join(repo.hooks, 'pre-commit');
  await writeFile(hook, '#!/bin/sh\nprintf "hook changed the tree\\n" > hooked.txt\ngit add -- hooked.txt\n');
  await chmod(hook, 0o755);
  const {result} = await repo.apply({action: 'commit', message: 'first'});
  assert.equal(result.status, 'changed');
  assert.match(await repo.git(['ls-tree', '--name-only', 'HEAD']), /hooked.txt/);
  assert.equal(await repo.head(), result.head);
});

test('message-only amend saves recovery and a staged prompt excludes binary and unstaged text', async t => {
  const repo = await fixture(t);
  await repo.file('text.txt', 'first\n');
  await repo.apply({action: 'stage', paths: ['text.txt']});
  const first = await repo.apply({action: 'commit', message: 'original'});
  const next = await repo.apply({action: 'amend', message: 'revised'});
  assert.equal(repo.recovered(), 1);
  assert.notEqual(first.result.head, next.result.head);
  assert.equal(next.result.status, 'success');
  assert.match(next.preview.originalDiff!, /\+first/);
  assert.equal(next.preview.combinedDiff, next.preview.originalDiff);
  await repo.file('text.txt', 'visible staged text\n');
  await repo.file('binary.bin', Buffer.from([0, 65, 66]));
  await repo.apply({action: 'stage', paths: ['text.txt', 'binary.bin']});
  await repo.file('text.txt', 'unstaged secret text\n');
  const prompt = await stagedPrompt(await repo.context());
  assert.match(prompt, /visible staged text/);
  assert.doesNotMatch(prompt, /binary.bin|unstaged secret text/);
  await repo.file('too-long.txt', 'a'.repeat(25_000));
  await repo.apply({action: 'stage', paths: ['too-long.txt']});
  await assert.rejects(stagedPrompt(await repo.context()), /smaller staged text diff/);
});

test('push verifies the actual destination, supports first publication and configures tracking', async t => {
  const repo = await fixture(t);
  const {bare} = await repo.setupRemote();
  await repo.file('file.txt', 'first\n');
  await repo.apply({action: 'stage', paths: ['file.txt']});
  const first = await repo.apply({action: 'commit', message: 'first'});
  const q: GitCommand = {action: 'push', remote: 'origin', ref: 'refs/heads/review', track: true};
  await repo.git(['config', 'remote.origin.pushurl', 'file:///unused-local-test-remote']);
  await assert.rejects(previewChanges(await repo.context(), q), /identical fetch and push destination/);
  await repo.git(['config', '--unset', 'remote.origin.pushurl']);
  await repo.git(['config', '--add', 'remote.origin.fetch', '+refs/heads/*:refs/heads/*']);
  await assert.rejects(previewChanges(await repo.context(), q), /outside this remote/);
  await repo.git(['config', '--fixed-value', '--unset', 'remote.origin.fetch', '+refs/heads/*:refs/heads/*']);
  await repo.git(['config', 'remote.origin.mirror', 'true']);
  await repo.git(['config', 'push.followTags', 'true']);
  await repo.git(['tag', '-a', '-m', 'not scheduled for push', 'local-only']);
  const push = await repo.apply(q);
  assert.equal(push.result.status, 'success');
  assert.equal(push.preview.base, '');
  assert.equal(push.preview.outgoing?.length, 1);
  assert.match(push.preview.diff!, /\+first/);
  assert.equal((await bare.git(['rev-parse', 'refs/heads/review'])).trim(), first.result.head);
  assert.equal(await bare.git(['show-ref', '--tags'], {allowed: [0, 1]}), '');
  assert.equal(await bare.git(['rev-parse', '--verify', 'refs/heads/work'], {allowed: [0, 128]}), '');
  assert.equal((await repo.git(['rev-parse', '--symbolic-full-name', '@{upstream}'])).trim(), 'refs/remotes/origin/review');
  await repo.git(['branch', '--unset-upstream']);
  await repo.apply({action: 'upstream', ref: 'refs/remotes/origin/review'});
  assert.equal((await repo.git(['rev-parse', '--symbolic-full-name', '@{upstream}'])).trim(), 'refs/remotes/origin/review');
  await repo.file('file.txt', 'second\n');
  await repo.apply({action: 'stage', paths: ['file.txt']});
  const second = await repo.apply({action: 'commit', message: 'second'});
  const c = await repo.context();
  const secondPush: GitCommand = {action: 'push'};
  assert.equal((await previewChanges(c, secondPush)).base, first.result.head);
  await bare.git(['update-ref', '-d', 'refs/heads/review']);
  await assert.rejects(executeChanges(c, secondPush), /destination has changed/);
  assert.equal(await bare.git(['rev-parse', '--verify', 'refs/heads/review'], {allowed: [0, 128]}), '');
  assert.equal(await repo.head(), second.result.head);
  await bare.git(['update-ref', 'refs/heads/review', first.result.head!]);
  const raced = await repo.context();
  const originalGit = raced.git;
  raced.git = async (args, options) => {
    if (args.includes('push')) await bare.git(['update-ref', '-d', 'refs/heads/review']);
    return originalGit(args, options);
  };
  assert.equal((await previewChanges(raced, secondPush)).base, first.result.head);
  assert.equal((await executeChanges(raced, secondPush)).status, 'unknown');
  assert.equal(await bare.git(['rev-parse', '--verify', 'refs/heads/review'], {allowed: [0, 128]}), '');
  const published = await repo.apply({...q, track: false});
  assert.equal(published.result.head, second.result.head);
});

test('a remote URL changed during push cannot redirect a first publication',async t=>{
  const repo=await fixture(t),{bare}=await repo.setupRemote();
  const other=join(repo.work,'..','another');
  await mkdir(other);
  const replacement=gitRunner(other);
  await replacement.git(['init','--bare']);
  await repo.file('data.txt','test\n');
  await repo.apply({action:'stage',paths:['data.txt']});
  await repo.apply({action:'commit',message:'first'});
  const c=await repo.context(),original=c.git;
  const q:GitCommand={action:'push',remote:'origin',ref:'refs/heads/demo'};
  await previewChanges(c,q);
  c.git=async(args,options)=>{
    if(args.includes('push'))await original(['remote','set-url','origin',other]);
    return original(args,options);
  };
  assert.equal((await executeChanges(c,q)).status,'unknown');
  assert.equal((await bare.git(['rev-parse','refs/heads/demo'])).trim(),await repo.head());
  assert.equal(await replacement.git(['show-ref'],{allowed:[1]}),'');
});

test('a late insteadOf rewrite cannot redirect an approved first push',async t=>{
  const repo=await fixture(t),{bare}=await repo.setupRemote();
  const other=join(repo.work,'..','rewrite-target');
  await mkdir(other);
  const replacement=gitRunner(other);
  await replacement.git(['init','--bare']);
  await repo.file('data.txt','test\n');
  await repo.apply({action:'stage',paths:['data.txt']});
  await repo.apply({action:'commit',message:'first'});
  const c=await repo.context(),original=c.git;
  const q:GitCommand={action:'push',remote:'origin',ref:'refs/heads/demo'};
  const url=(await original(['remote','get-url','origin'])).trim();
  await previewChanges(c,q);
  c.git=async(args,options)=>{
    if(args.includes('push'))await original(['config','url.'+other+'.insteadOf',url]);
    return original(args,options);
  };
  assert.equal((await executeChanges(c,q)).status,'unknown');
  assert.equal((await bare.git(['rev-parse','refs/heads/demo'])).trim(),await repo.head());
  assert.equal(await replacement.git(['show-ref'],{allowed:[1]}),'');
});

test('push checks restricted intermediate changes after their deletion', async t => {
  const repo = await fixture(t);
  const {bare} = await repo.setupRemote();
  await repo.file('normal.txt', 'visible\n');
  await repo.apply({action: 'stage', paths: ['normal.txt']});
  await repo.apply({action: 'commit', message: 'base'});
  await repo.apply({action: 'push', remote: 'origin', ref: 'refs/heads/work', track: true});
  const base = await repo.head();
  await repo.file('restricted.txt', 'restricted content\n');
  await repo.git(['add', '--', 'restricted.txt']);
  await repo.git(['commit', '-m', 'introduced']);
  await repo.git(['rm', '--', 'restricted.txt']);
  await repo.git(['commit', '-m', 'removed']);
  await assert.rejects(previewChanges(await repo.context(), {action: 'push'}), /restricted paths/);
  assert.equal((await bare.git(['rev-parse', 'refs/heads/work'])).trim(), base);
});
