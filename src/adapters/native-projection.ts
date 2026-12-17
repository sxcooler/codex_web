import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import type { NativeProjection } from '../harness.ts';
import { checkedContent, sha256, skillSupported } from '../shared/knowledge.ts';

const limit = 24 * 1024;
const namePattern = /^[a-z0-9][a-z0-9_-]{0,79}$/i;
const reserved = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

async function exactDirectory(path: string) {
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || relative(resolve(path), await realpath(path))) {
    throw new Error('Native projection requires an owned, real directory.');
  }
}

async function ensureDirectory(path:string) {
  try { await mkdir(path,{mode:0o700}); }
  catch (error) { if ((error as NodeJS.ErrnoException).code!=='EEXIST') throw error; }
  await exactDirectory(path);
}

async function projectFile(path:string,text:string) {
  try { await writeFile(path,text,{flag:'wx',mode:0o400}); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code!=='EEXIST') throw error;
    const stat=await lstat(path);
    if (!stat.isFile()||stat.isSymbolicLink()||stat.size!==Buffer.byteLength(text)||relative(resolve(path),await realpath(path))
      || !(await readFile(path)).equals(Buffer.from(text))) throw new Error('Native projection bytes changed since preparation.');
  }
}

export async function writeNativeProjection(cwd: string, projection: NativeProjection, adapter: 'codex' | 'antigravity') {
  await exactDirectory(cwd);
  const rootRule = projection.projectRules && checkedContent(projection.projectRules, limit);
  const rules = adapter === 'antigravity' ? projection.managedRules.map(rule => {
    if (!namePattern.test(rule.name)) throw new Error('Invalid native rule name.');
    return {name: `harness-${rule.name}.md`, text: checkedContent(`---\ntrigger: always_on\n---\n${rule.text}`, limit)};
  }) : [];
  const skills = projection.skills.map(skill => {
    if (!namePattern.test(skill.name) || reserved.test(skill.name) || !skillSupported(skill.compat, adapter)
      || sha256(checkedContent(skill.text, limit)) !== skill.digest) throw new Error('Invalid native skill projection.');
    return skill;
  });
  if (rootRule) await projectFile(join(cwd,'AGENTS.md'),rootRule);
  if (!skills.length && !rules.length) return;
  const agents = join(cwd, '.agents');
  await ensureDirectory(agents);
  if (rules.length) {
    const directory = join(agents, 'rules');
    await ensureDirectory(directory);
    for (const rule of rules) await projectFile(join(directory,rule.name),rule.text);
  }
  if (skills.length) {
    const directory = join(agents,'skills');
    await ensureDirectory(directory);
    for (const skill of skills) {
      const folder = join(directory,skill.name);
      await ensureDirectory(folder);
      await projectFile(join(folder,'SKILL.md'),skill.text);
    }
  }
}
