import type { HarnessScriptCheck, RunResult } from '../../harness.ts';

export type ScriptResult = RunResult & {exitCode?:number|null;environment:'container'|'native sandbox'|'not started'};

export function npmArguments(check:HarnessScriptCheck) {
  return check==='test'?['test','--ignore-scripts']:['run',check,'--ignore-scripts'];
}

// Only the isolated copy is writable when a tool emits generated files.
export const npmWorkspace = String.raw`
const path = require('node:path');
function buildWorkspace(cwd, scratch) {
  const workspace = path.join(scratch, 'project');
  require('node:fs').cpSync(cwd, workspace, {recursive:true, verbatimSymlinks:true,
    filter: file => !path.relative(cwd,file).split(path.sep).includes('.git')});
  return workspace;
}
`;

export const containerScript = npmWorkspace + String.raw`
const argv = process.argv.slice(1);
try {
  const cwd = buildWorkspace('/workspace', '/build');
  const npm = require('node:child_process').spawnSync('npm', argv, {cwd,stdio:'inherit',shell:false});
  if (npm.error) console.error('The verification npm entry point could not start.');
  process.exitCode = npm.status ?? 1;
} catch {
  console.error('Could not prepare the isolated verification workspace.');
  process.exitCode = 90;
}
`;
