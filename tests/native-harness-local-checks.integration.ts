// Run with node scripts/native-qa.ts tests/native-harness-local-checks.integration.ts.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {access, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {nativeQaPaths} from '../scripts/native-qa.ts';
import {createLocalRunner} from '../src/adapters/local/index.ts';
import {defaultCodexExecutable} from '../src/codex/executable.ts';
import type {AdapterInput} from '../src/harness.ts';

const paths=await nativeQaPaths(),cwd=paths.workRoot;
const scripts={
  pretest:'node -e "process.exit(18)"',
  test:'node -e "console.log(0)"',
  typecheck:'node -e "require(\'node:fs\').writeFileSync(\'typecheck.cache\',\'synthetic\')"',
  build:'node -e "require(\'node:fs\').writeFileSync(\'build.out\',\'synthetic\')"',
};
await writeFile(join(cwd,'package.json'),JSON.stringify({name:'codex-web-qa-local-scripts',version:'1.0.0',scripts}));
const git=(...args:string[])=>execFileSync('git',args,{cwd});
git('init','-q');
git('add','package.json');
git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','fixture');
const input={
  cwd,run:{step:'verify',manifest:{scriptChecks:['test','typecheck','build']}},task:{},
  signal:new AbortController().signal,onBinding(){},
} as unknown as AdapterInput;
const result=await createLocalRunner({sandboxExecutable:defaultCodexExecutable(),timeoutMs:60_000})(input);
assert.equal(result.status,'succeeded');
assert.match(result.output!,/npm test --ignore-scripts \[native sandbox\] succeeded \(exit 0\)/);
assert.match(result.output!,/npm run typecheck --ignore-scripts \[native sandbox\] succeeded \(exit 0\)/);
assert.match(result.output!,/npm run build --ignore-scripts \[native sandbox\] succeeded \(exit 0\)/);
await assert.rejects(access(join(cwd,'typecheck.cache')),{code:'ENOENT'});
await assert.rejects(access(join(cwd,'build.out')),{code:'ENOENT'});
const report=join(paths.runDir,'native-harness-local-checks.json');
await writeFile(report,JSON.stringify({...result,modelRequests:0,worktreeOutputsAbsent:true},null,2));
console.log(report);
