import {lstat} from 'node:fs/promises';
import {join} from 'node:path';
import type {GitCommand, GitFileState, GitPreview, GitResult} from './contracts.ts';
import {fail, sha256, type GitContext} from './context.ts';
import {cachedNames, diffBytes, emptyTree, indexEntries, nulNames, previewDiff, selectHunk, visibleNames} from './change-patch.ts';
import {planPush, pushChanges, validateBranchRef, validateRemote, type PushPlan} from './change-push.ts';

export {stagedPrompt} from './change-patch.ts';

const parameters: Partial<Record<GitCommand['action'], readonly (keyof GitCommand)[]>> = {
  stage: ['paths'],
  unstage: ['paths'],
  restore: ['paths'],
  stageHunk: ['paths', 'hunk'],
  unstageHunk: ['paths', 'hunk'],
  commit: ['message'],
  amend: ['message'],
  push: ['remote', 'ref', 'track'],
  upstream: ['ref'],
};
const nulPathOptions = ['--pathspec-from-file=-', '--pathspec-file-nul'];
const graphEnv = {
  GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1',
  GIT_GRAFT_FILE: process.platform === 'win32' ? 'NUL' : '/dev/null',
};

type ChangePlan = {
  preview: GitPreview;
  args: string[];
  input?: Buffer | string;
  parents?: string[];
  push?: PushPlan;
  upstreamOid?: string;
  stagedHash?: string;
};
const plans = new WeakMap<GitContext, {command: string; plan: ChangePlan}>();

function validate(c: GitContext, q: GitCommand) {
  const allowed = parameters[q.action];
  if (!allowed || Object.keys(q).some(key => key !== 'action' && !allowed.includes(key as keyof GitCommand))) {
    fail('Unsupported Git change request', 400);
  }
  if (c.state.progress || c.state.conflicts.length || c.state.restrictedConflicts) {
    fail('Finish the current Git operation and resolve conflicts first');
  }
}

function selectedFiles(c: GitContext, q: GitCommand, staged: boolean, single: boolean): GitFileState[] {
  const paths = q.paths;
  if (!paths?.length || paths.length > 2048 || (single && paths.length !== 1) || new Set(paths).size !== paths.length) {
    fail('Select valid changed files', 400);
  }
  const changes = new Map(c.state.files
    .filter(file => staged ? file.index.trim() && file.index !== '?' : file.worktree.trim())
    .map(file => [file.path, file]));
  return paths.map(path => {
    const file = changes.get(path);
    if (!file || c.restricted(path) || (file.originalPath && c.restricted(file.originalPath))) fail('A selected file is unavailable');
    if (path.split('/').some(part => !part || part === '.' || part === '..') || path.includes('\0')
        || (process.platform === 'win32' && path.includes('\\'))) fail('A selected path is not a repository file');
    return file;
  });
}

function parentPaths(path: string) {
  const parts = path.split('/');
  return parts.slice(1).map((_, index) => parts.slice(0, index + 1).join('/'));
}

async function checkPhysicalPaths(c: GitContext, paths: string[]) {
  const inspect = async (path: string) => {
    try {
      return await lstat(join(c.path, path));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      return fail('A selected path changed or is inaccessible');
    }
  };
  for (const path of new Set(paths.flatMap(parentPaths))) {
    const stat = await inspect(path);
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) fail('A selected path has an unsafe parent');
  }
  for (const path of paths) {
    if ((await inspect(path))?.isDirectory()) fail('A selected file is now a directory or submodule');
  }
}

async function checkIndexScope(c: GitContext, paths: string[], head: boolean) {
  const selected = new Set(paths);
  const canonical = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
  const canonicalFiles = new Set(paths.map(canonical));
  const descendants = new Set(paths.flatMap(parentPaths).map(canonical));
  const conflicts = (path: string) => !selected.has(path) && (
    canonicalFiles.has(canonical(path)) || descendants.has(canonical(path))
    || parentPaths(path).some(parent => canonicalFiles.has(canonical(parent)))
  );
  const index = await indexEntries(c);
  if (index.some(entry => conflicts(entry.path) || (selected.has(entry.path) && (entry.stage !== 0 || entry.mode === '160000')))) {
    fail('The selected paths overlap other index entries or include a submodule');
  }
  if (head) {
    const tree = nulNames(await c.bytes(['ls-tree', '-r', '-z', c.state.head, '--']));
    if (tree.some(row => {
      const tab = row.indexOf('\t');
      if (tab < 0) fail('Git returned incomplete tree entries');
      const path = row.slice(tab + 1);
      return conflicts(path) || (selected.has(path) && row.startsWith('160000 '));
    })) fail('The selected paths overlap other paths or a submodule in HEAD');
  }
  return index;
}

async function planFiles(c: GitContext, q: GitCommand): Promise<ChangePlan> {
  const staged = q.action === 'unstage' || q.action === 'unstageHunk';
  const hunk = q.action === 'stageHunk' || q.action === 'unstageHunk';
  const restore = q.action === 'restore';
  const files = selectedFiles(c, q, staged, hunk || restore);
  if (hunk) {
    const {path, index, worktree, originalPath} = files[0];
    if (!q.hunk || !Number.isSafeInteger(q.hunk) || q.hunk < 1 || originalPath || (staged ? index : worktree) !== 'M') {
      fail('This selection requires whole-file staging');
    }
    if (!staged) await checkPhysicalPaths(c, [path]);
    const plan = await selectHunk(c, path, q.hunk, staged);
    return {args: [...plan.args, '-'], input: plan.patch, preview: {
      title: staged ? 'Unstage block' : 'Stage block', files: [path], diff: plan.diff, fingerprint: plan.fingerprint,
    }};
  }
  const paths = [...new Set(files.flatMap(file => (
    file.originalPath && /^[RC]$/.test(staged ? file.index : file.worktree)
      ? [file.path, file.originalPath] : [file.path]
  )))];
  visibleNames(c, paths);
  const input = Buffer.from(paths.join('\0') + '\0');
  const entries = await checkIndexScope(c, paths, staged && !!c.state.head);
  if (!staged) await checkPhysicalPaths(c, paths);
  if (restore) {
    if (!/^[MDT]$/.test(files[0].worktree) || !entries.some(entry => entry.path === files[0].path)) {
      fail('Only one tracked file with worktree changes can be restored');
    }
    const diff = await diffBytes(c, [], paths);
    return {args: ['restore', '--worktree', '--no-recurse-submodules', ...nulPathOptions], input, preview: {
      title: 'Discard worktree changes', detail: 'Restore from index', files: paths, diff: previewDiff(diff),
      fingerprint: sha256(diff),
    }};
  }
  const args = staged
    ? c.state.head
      ? ['restore', '--staged', '--source=HEAD', '--no-recurse-submodules', ...nulPathOptions]
      : ['rm', '--cached', '--force', '--ignore-unmatch', ...nulPathOptions]
    : ['add', '-A', ...nulPathOptions];
  return {args, input, preview: {title: staged ? 'Unstage files' : 'Stage files', files: paths}};
}

async function currentParents(c: GitContext): Promise<string[]> {
  if (!c.state.head) return [];
  const [head, ...parents] = (await c.git(['rev-list', '--parents', '-1', 'HEAD'], {env: graphEnv})).trim().split(/\s+/);
  if (head !== c.state.head || !parents.every(oid => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid))) {
    fail('The current commit changed. Refresh and try again');
  }
  return parents;
}

async function validateIdentity(c: GitContext) {
  try {
    await c.git(['var', 'GIT_AUTHOR_IDENT']);
    await c.git(['var', 'GIT_COMMITTER_IDENT']);
  } catch {
    fail('Configure your Git name and email in a terminal before committing');
  }
}

async function planCommit(c: GitContext, q: GitCommand): Promise<ChangePlan> {
  const amend = q.action === 'amend';
  if (!c.state.branch) fail('Check out a branch before committing');
  if (q.message === undefined || !q.message.trim() || q.message.length > 12_000 || q.message.includes('\0')) {
    fail('Enter a non-empty Git commit message up to 12,000 characters', 400);
  }
  if (c.state.restrictedStaged) fail('Handle restricted staged changes in a terminal before committing');
  if (amend) {
    if (!c.state.head) fail('There is no commit to amend');
    await c.checkRewrite();
  }
  const files = await cachedNames(c);
  if (!amend && !files.length) fail('Stage changes before committing');
  await validateIdentity(c);
  const staged = await diffBytes(c, ['--cached', '--ita-invisible-in-index']);
  const stagedHash = sha256(staged);
  const args = ['commit', '--file=-', '--cleanup=verbatim', ...(amend ? ['--amend'] : [])];
  if (!amend) return {args, input: q.message, preview: {
    title: 'Commit', files, diff: previewDiff(staged), fingerprint: stagedHash,
  }, stagedHash, parents: c.state.head ? [c.state.head] : []};
  const parents = await currentParents(c);
  const base = parents[0] || await emptyTree(c);
  const originalFiles = await c.bytes(['diff-tree', '--root', '-m', '-r', '--no-commit-id', '--no-renames',
    '--ignore-submodules=none', '--name-only', '-z', c.state.head], {env: graphEnv});
  visibleNames(c, nulNames(originalFiles));
  const original = await diffBytes(c, [base, c.state.head]);
  const combined = await diffBytes(c, ['--cached', '--ita-invisible-in-index', base]);
  return {args, input: q.message, parents, stagedHash, preview: {
    title: 'Amend', detail: c.state.head, files, diff: previewDiff(staged),
    originalDiff: previewDiff(original), combinedDiff: previewDiff(combined),
    fingerprint: sha256(JSON.stringify([parents, sha256(staged), sha256(original), sha256(combined)])),
  }};
}

async function planUpstream(c: GitContext, q: GitCommand): Promise<ChangePlan> {
  if (!c.state.branch || !c.state.head) fail('Upstream settings require a checked-out branch with a commit');
  const ref = await validateBranchRef(c, q.ref ?? '', 'refs/remotes/');
  const target = c.state.refs.find(item => item.ref === ref);
  if (!target || ref.endsWith('/HEAD')) fail('Select an existing remote-tracking branch');
  await validateRemote(c, [...c.state.remotes].sort((a, b) => b.length - a.length)
    .find(remote => ref.startsWith(`refs/remotes/${remote}/`)) ?? '');
  const upstreamOid = (await c.git(['rev-parse', '--verify', ref])).trim();
  if (upstreamOid !== target.oid) fail('The selected upstream changed. Refresh and try again');
  return {args: ['branch', `--set-upstream-to=${ref}`, '--', c.state.branch], upstreamOid, preview: {
    title: 'Set upstream', detail: `${c.state.branch} → ${ref.slice('refs/remotes/'.length)}`, fingerprint: upstreamOid,
  }};
}

async function prepare(c: GitContext, q: GitCommand): Promise<ChangePlan> {
  validate(c, q);
  switch (q.action) {
    case 'commit':
    case 'amend':
      return planCommit(c, q);
    case 'push': {
      const push = await planPush(c, q);
      return {args: [], push, preview: push.preview};
    }
    case 'upstream':
      return planUpstream(c, q);
    default:
      return planFiles(c, q);
  }
}

export async function previewChanges(c: GitContext, q: GitCommand): Promise<GitPreview> {
  const plan = await prepare(c, q);
  plans.set(c, {command: JSON.stringify(q), plan});
  return plan.preview;
}

async function executeCommit(c: GitContext, q: GitCommand, plan: ChangePlan): Promise<GitResult> {
  if (q.action === 'amend') {
    await c.checkRewrite();
    await c.recovery();
  }
  const expectedRef = `refs/heads/${c.state.branch}`;
  const readHead = async () => (await c.git(['rev-parse', '--verify', 'HEAD'], {allowed: [0, 128]})).trim();
  const branch = async () => (await c.git(['symbolic-ref', '--quiet', 'HEAD'], {allowed: [0, 1]})).trim();
  if (await readHead() !== c.state.head || await branch() !== expectedRef) fail('The commit target changed. Refresh and try again');
  await cachedNames(c);
  const tree = (await c.git(['write-tree'], {env: graphEnv})).trim();
  const expectedDiff = await diffBytes(c, [c.state.head || await emptyTree(c), tree]);
  if (sha256(expectedDiff) !== plan.stagedHash) fail('The staged changes changed. Review the commit again');
  let commitError: unknown;
  try {
    await c.git(plan.args, {input: plan.input, env: graphEnv});
  } catch (error) {
    commitError = error;
  }
  const head = await readHead();
  if (commitError && head === c.state.head && await branch() === expectedRef) throw commitError;
  const [actualTree, ...actualParents] = head
    ? (await c.git(['show', '-s', '--no-show-signature', '--no-notes', '--format=%T %P', head], {env: graphEnv})).trim().split(/\s+/)
    : [];
  if (commitError || actualTree !== tree || JSON.stringify(actualParents) !== JSON.stringify(plan.parents)
      || await branch() !== expectedRef) {
    return {status: 'changed', head, message: 'The commit result differs from the confirmed index or branch. Inspect it before pushing'};
  }
  return {status: 'success', head};
}

export async function executeChanges(c: GitContext, q: GitCommand): Promise<GitResult> {
  const cached = plans.get(c);
  plans.delete(c);
  const plan = cached?.command === JSON.stringify(q) ? cached.plan : await prepare(c, q);
  if (plan.push) return pushChanges(c, plan.push);
  if (plan.parents) return executeCommit(c, q, plan);
  if (plan.upstreamOid && (await c.git(['rev-parse', '--verify', q.ref!])).trim() !== plan.upstreamOid) {
    fail('The selected upstream changed. Refresh and try again');
  }
  if (q.action === 'stageHunk' || q.action === 'unstageHunk') {
    const current = await selectHunk(c, q.paths![0], q.hunk!, q.action === 'unstageHunk');
    if (current.fingerprint !== plan.preview.fingerprint) fail('The diff block changed. Review it again');
  }
  await c.git(plan.args, {input: plan.input});
  return {status: 'success'};
}
