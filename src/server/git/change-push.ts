import {randomUUID} from 'node:crypto';
import type {GitCommand, GitPreview, GitResult} from './contracts.ts';
import {fail, sha256, type GitContext} from './context.ts';
import {diffBytes, emptyTree, nulNames, previewDiff, visibleNames} from './change-patch.ts';

const oidPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const pushEnv = {
  GIT_ALLOW_PROTOCOL: 'file:https:ssh', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1',
  GIT_GRAFT_FILE: process.platform === 'win32' ? 'NUL' : '/dev/null',
};
const maxCommits = 4096;
const displayCommits = 100;

export async function validateBranchRef(c: GitContext, ref: string, namespace = 'refs/heads/') {
  if (!ref.startsWith(namespace) || ref.length > 1024
      || (await c.git(['check-ref-format', '--normalize', ref], {allowed: [0, 1]})).trim() !== ref) {
    fail('Select a valid Git branch');
  }
  return ref;
}

export async function validateRemote(c: GitContext, remote: string) {
  if (!remote || remote.startsWith('-') || !c.state.remotes.includes(remote)) fail('Select a configured Git remote');
  await validateBranchRef(c, `refs/remotes/${remote}/branch`, 'refs/remotes/');
  return remote;
}

async function pushIdentity(c: GitContext, remote: string) {
  const fetchUrl = (await c.git(['remote', 'get-url', '--all', remote])).replace(/\r?\n$/, '');
  const pushUrl = (await c.git(['remote', 'get-url', '--push', '--all', remote])).replace(/\r?\n$/, '');
  if (!fetchUrl || /[\x00-\x1f\x7f]/.test(fetchUrl) || fetchUrl !== pushUrl) {
    fail('Check the remote in a terminal. Web push requires one identical fetch and push destination');
  }
  const specs = nulNames(await c.bytes(['config', '-z', '--get-all', `remote.${remote}.fetch`], {allowed: [0, 1]}));
  const trackingPrefix = `refs/remotes/${remote}/`;
  if (specs.some(spec => {
    const index = spec.indexOf(':');
    return index >= 0 && !spec.slice(index + 1).startsWith(trackingPrefix);
  })) {
    fail('The remote tracking configuration affects refs outside this remote. Push from a terminal');
  }
  return {identity:sha256(JSON.stringify([fetchUrl,specs])),url:fetchUrl};
}

async function remoteHead(c: GitContext, remote: string, ref: string) {
  const output = await c.git(['ls-remote', '--refs', '--', remote, ref], {env: pushEnv, timeout: 30_000});
  if (!output.trim()) return '';
  const [id, actualRef, ...extra] = output.replace(/\r?\n$/, '').split('\t');
  if (extra.length || !oidPattern.test(id) || actualRef !== ref) fail('Git returned an unverifiable remote ref');
  return id;
}

async function requireFastForward(c: GitContext, base: string, head: string) {
  if (!base) return;
  const ancestor = (await c.git(['merge-base', base, head], {allowed: [0, 1, 128], env: pushEnv})).trim();
  if (ancestor !== base) fail('Fetch and compare the destination. Only fast-forward pushes are available');
}

export type PushPlan = {
  preview: GitPreview;
  remote: string;
  ref: string;
  identity: string;
  base: string;
  head: string;
  branch: string;
  track: boolean;
};

export async function planPush(c: GitContext, q: GitCommand): Promise<PushPlan> {
  const {branch, head, upstreamRemote, upstreamRemoteRef} = c.state;
  if (!branch || !oidPattern.test(head)) fail('Push requires a checked-out branch and a commit');
  const remote = await validateRemote(c, q.remote ?? upstreamRemote ?? '');
  const defaultRef = upstreamRemote === remote && upstreamRemoteRef ? upstreamRemoteRef : `refs/heads/${branch}`;
  const ref = await validateBranchRef(c, q.ref ?? defaultRef);
  if ((await c.git(['rev-parse', '--is-shallow-repository'])).trim() !== 'false') {
    fail('Push from a shallow repository must be reviewed in a terminal');
  }
  const {identity} = await pushIdentity(c, remote);
  const base = await remoteHead(c, remote, ref);
  if (base === head) fail('The destination already points to this commit');
  await requireFastForward(c, base, head);
  const range = [head, ...(base ? ['^' + base] : [])];
  const ids = (await c.git(['rev-list', `--max-count=${maxCommits + 1}`, ...range, '--'], {env: pushEnv})).trim().split('\n').map(id => id.trim());
  if (!ids.length || !ids.every(id => oidPattern.test(id)) || ids.length > maxCommits) {
    fail('The complete set of commits to publish exceeds the review limit');
  }
  // Compare every commit to all its parents, including commits brought in by a merge.
  const changed = await c.bytes(['diff-tree', '--stdin', '--root', '-m', '-r', '--no-commit-id', '--no-renames',
    '--ignore-submodules=none', '--name-only', '-z'], {input: ids.join('\n') + '\n', env: pushEnv});
  const files = [...new Set(visibleNames(c, nulNames(changed)))];
  const metadata = await c.git(['log', '-z', '--format=%H%x00%s', '--no-show-signature', '--no-notes',
    `--max-count=${displayCommits}`, ...range, '--'], {env: pushEnv});
  const fields = metadata.endsWith('\0') ? metadata.slice(0, -1).split('\0') : [];
  if (fields.length !== Math.min(displayCommits, ids.length) * 2) fail('Git returned incomplete commit metadata');
  const outgoing = [];
  for (let at = 0; at < fields.length; at += 2) {
    if (!oidPattern.test(fields[at])) fail('Git returned incomplete commit metadata');
    outgoing.push({id: fields[at], subject: fields[at + 1].slice(0, 500)});
  }
  const diff = await diffBytes(c, [base || await emptyTree(c), head]);
  const track = q.track === true;
  return {remote, ref, base, head, branch, identity, track, preview: {
    title: 'Push',
    files,
    outgoing,
    diff: previewDiff(diff),
    base,
    detail: `${branch} → ${remote}/${ref.slice('refs/heads/'.length)}`,
    fingerprint: sha256(JSON.stringify([identity, branch, head, ref, base, ids, sha256(changed), sha256(diff), track])),
  }};
}

export async function pushChanges(c: GitContext, plan: PushPlan): Promise<GitResult> {
  const {remote, ref, identity, base, head, branch, track} = plan;
  const verified=await pushIdentity(c,remote);
  if (verified.identity !== identity
      || (await remoteHead(c, remote, ref)) !== base
      || (await c.git(['rev-parse', 'HEAD'])).trim() !== head
      || (await c.git(['symbolic-ref', '--quiet', 'HEAD'])).trim() !== `refs/heads/${branch}`) {
    fail('The push source or destination has changed. Check the remote again');
  }
  await requireFastForward(c, base, head);
  // Resolve a one-command remote from the reviewed endpoint. Do not put a URL with
  // potential credentials in argv, or let a renamed remote redirect the pending push.
  const pinned='codex-web-'+randomUUID();
  // Git does a single longest-prefix rewrite. An exact, random input prevents
  // a newly configured insteadOf rule from rewriting the reviewed URL again.
  const alias=pinned+':';
  const env={...pushEnv,GIT_CONFIG_COUNT:'1',GIT_CONFIG_KEY_0:'url.'+verified.url+'.insteadOf',
    GIT_CONFIG_VALUE_0:alias};
  const config=['-c','remote.'+pinned+'.url='+alias,'-c','remote.'+pinned+'.pushurl='+alias];
  if((await c.git([...config,'ls-remote','--get-url','--',pinned],{env})).trimEnd()!==verified.url){
    fail('The remote endpoint cannot be pinned. Verify local Git settings.');
  }
  const upstream=`refs/remotes/${remote}/${ref.slice('refs/heads/'.length)}`;
  const previous=(await c.git(['rev-parse','--verify','-q',upstream],{allowed:[1]})).trim();
  let pushError: unknown;
  try {
    // The ancestry check above limits this update to a fast-forward, or creation for an absent ref.
    // The explicit lease requires the receiver to still advertise the exact ref that was reviewed.
    await c.git([...config, '-c', 'push.useForceIfIncludes=false', 'push', '--porcelain',
      '--no-follow-tags', '--recurse-submodules=no', `--force-with-lease=${ref}:${base}`,
      '--', pinned, `${head}:${ref}`], {env, timeout: 120_000});
  } catch (error) {
    pushError = error;
  }
  let actual: string;
  try {
    if ((await pushIdentity(c, remote)).identity !== identity) fail('The remote has changed');
    actual = await remoteHead(c, remote, ref);
  } catch {
    return {status: 'unknown', head, message: 'The push result could not be verified. Check the remote before retrying'};
  }
  if (actual !== head) {
    if (pushError && actual === base) throw pushError;
    return {status: 'unknown', head, message: 'The destination changed during the push. Check the remote before retrying'};
  }
  try {
    if((await c.git(['symbolic-ref','-q',upstream],{allowed:[1]})).trim())fail('The remote tracking reference is symbolic.');
    await c.git(['update-ref','--no-deref',upstream,head,previous||'0'.repeat(head.length)]);
    if(track)await c.git(['branch', `--set-upstream-to=${upstream}`, '--', branch]);
  }catch{
    return {status: 'changed', head, message: 'Push verified. Fetch and set the upstream separately'};
  }
  return {status: 'success', head};
}
