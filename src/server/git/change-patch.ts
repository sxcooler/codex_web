import {fail, sha256, type GitContext} from './context.ts';

const previewSize = 56_000;
const promptBytes = 24_000;
const decoder = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});
const diffOptions = ['--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--ignore-submodules=none', '--submodule=short', '--full-index',
  '--src-prefix=a/', '--dst-prefix=b/', '--output-indicator-old=-', '--output-indicator-new=+', '--output-indicator-context= '];

export function decodeGit(bytes: Buffer): string {
  try {
    return decoder.decode(bytes);
  } catch {
    return fail('Git data uses an unsupported encoding');
  }
}

export function nulNames(bytes: Buffer): string[] {
  if (!bytes.length) return [];
  const text = decodeGit(bytes);
  if (!text.endsWith('\0')) fail('Git returned incomplete paths');
  return text.slice(0, -1).split('\0');
}

export function visibleNames(c: GitContext, paths: string[]) {
  if (paths.some(path => !path || c.restricted(path))) fail('The operation includes restricted paths');
  return paths;
}

export function previewDiff(bytes: Buffer): string {
  const diff = bytes.toString('utf8');
  if (diff.length <= previewSize) return diff;
  const bound = diff.lastIndexOf('\n', previewSize);
  return diff.slice(0, bound > 0 ? bound : previewSize) + '\n…';
}

export function diffBytes(c: GitContext, refs: string[], paths: string[] = []): Promise<Buffer> {
  return c.bytes(['diff', ...diffOptions, ...refs, '--', ...paths]);
}

export async function cachedNames(c: GitContext) {
  return visibleNames(c, nulNames(await c.bytes(['diff', '--cached', '--ita-invisible-in-index', '--no-renames',
    '--ignore-submodules=none', '--name-only', '-z', '--'])));
}

export async function emptyTree(c: GitContext) {
  return (await c.git(['hash-object', '-t', 'tree', '--stdin'], {input: ''})).trim();
}

export async function indexEntries(c: GitContext, paths: string[] = []) {
  const rows = nulNames(await c.bytes(['ls-files', '--stage', '-z', '--', ...paths]));
  return rows.map(row => {
    const tab = row.indexOf('\t');
    const match = /^(\d{6}) ([0-9a-f]{40,64}) ([0-3])$/.exec(row.slice(0, tab));
    if (!match || tab < 0) fail('Git returned incomplete index entries');
    return {path: row.slice(tab + 1), mode: match[1], oid: match[2], stage: Number(match[3])};
  });
}

export async function stagedPrompt(c: GitContext): Promise<string> {
  if (c.state.restrictedStaged || c.state.restrictedConflicts || c.state.conflicts.length) {
    fail('Resolve conflicts and restricted staged changes before generating a commit message');
  }
  const paths = await cachedNames(c);
  if (!paths.length) fail('Stage text changes before generating a commit message');
  const stats = nulNames(await c.bytes(['diff', '--cached', '--ita-invisible-in-index', '--no-renames', '--no-textconv', '--no-ext-diff',
    '--ignore-submodules=none', '--numstat', '-z', '--']));
  const textPaths = new Set(stats.flatMap(row => {
    const match = /^(\d+)\t(\d+)\t([\s\S]+)$/.exec(row);
    return match ? [match[3]] : [];
  }));
  const selected = paths.filter(path => textPaths.has(path));
  if (!selected.length) fail('The staged changes contain no supported text diff');
  if (selected.length > 256) fail('Select a smaller staged text diff to generate a commit message');
  const bytes = await diffBytes(c, ['--cached', '--ita-invisible-in-index'], selected);
  if (bytes.length > promptBytes) fail('Select a smaller staged text diff to generate a commit message', 413);
  if (bytes.includes(0)) fail('The staged text diff contains unsupported binary data');
  const patch = decodeGit(bytes);
  const blocks = patch.split(/(?=^diff --git )/m).filter(block => {
    const header = block.split(/^@@ /m, 1)[0];
    return !/^(?:Binary files |GIT binary patch$)/m.test(header) && !/ (?:120000|160000)$/m.test(header);
  }).filter(Boolean);
  if (!blocks.length) fail('The staged changes contain no supported text diff');
  return blocks.join('');
}

export async function selectHunk(c: GitContext, path: string, hunk: number, staged: boolean) {
  const entries = await indexEntries(c, [path]);
  if (entries.length !== 1 || entries[0].stage !== 0 || entries[0].path !== path || !/^100(?:644|755)$/.test(entries[0].mode)) {
    fail('This file requires whole-file staging');
  }
  const checked = nulNames(await c.bytes(['check-attr', '-z', 'filter', 'working-tree-encoding', 'ident', '--', path]));
  if (checked.length !== 9 || checked.some((value, index) => index % 3 === 2 && value !== 'unspecified' && value !== 'unset')) {
    fail('This file has Git conversion attributes and requires whole-file staging');
  }
  const raw = await diffBytes(c, staged ? ['--cached', '--ita-invisible-in-index'] : [], [path]);
  if (raw.length > 512_000 || raw.includes(0)) fail('This diff requires whole-file staging');
  const text = decodeGit(raw);
  const starts = [...text.matchAll(/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@(?:[^\n]*)\n/gm)];
  const header = text.slice(0, starts[0]?.index ?? 0);
  if (!starts[hunk - 1] || !header.startsWith('diff --git ') || !/^index [0-9a-f]+\.\.[0-9a-f]+ 100(?:644|755)$/m.test(header)
      || /^(?:old mode|new mode|new file mode|deleted file mode|Binary files |GIT binary patch)/m.test(header)) {
    fail('The selected block is unavailable for partial staging');
  }
  const body = text.slice(starts[hunk - 1].index, starts[hunk]?.index);
  const patch = Buffer.from(header.replace(/^index .*\n/m, '') + body);
  const args = ['-c', 'apply.ignoreWhitespace=false', 'apply', '--cached', '--whitespace=nowarn', ...(staged ? ['--reverse'] : [])];
  await c.git([...args, '--check', '-'], {input: patch});
  return {patch, args, diff: previewDiff(patch), fingerprint: sha256(raw)};
}
