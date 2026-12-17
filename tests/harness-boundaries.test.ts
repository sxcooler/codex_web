import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { runtimeAllowed, runtimeFiles } from '../scripts/package-portable.ts';
import { appFile } from '../scripts/portable-manifest.ts';

const repository = fileURLToPath(new URL('../', import.meta.url));
const backend = ['src/orchestration', 'src/adapters', 'src/shared'];

function files(folder: string): string[] {
  return readdirSync(resolve(repository, folder), { withFileTypes: true }).flatMap(entry => {
    const path = folder + '/' + entry.name;
    return entry.isDirectory() ? files(path) : [path];
  });
}

function dependencies(path: string): string[] {
  if (!/\.[cm]?[jt]sx?$/.test(path)) return [];
  const source = readFileSync(resolve(repository, path), 'utf8');
  const specifiers = [
    ...source.matchAll(/^\s*(?:import|export)\s+[^;'"]*?\bfrom\s*['"]([^'"]+)['"]/gm),
    ...source.matchAll(/(?:^\s*import\s*|\b(?:import|require)\s*\(\s*)['"]([^'"]+)['"]/gm),
  ];
  return specifiers.filter(match => match[1].startsWith('.')).map(match =>
    posix.normalize(posix.join(posix.dirname(path), match[1])));
}

test('harness modules use ports and shared contracts across directory boundaries', () => {
  const forbidden: Record<string, string[]> = {
    'src/web': ['src/orchestration', 'src/adapters', 'src/shared'],
    'src/orchestration': ['src/web', 'src/server', 'src/adapters', 'src/codex'],
    'src/adapters': ['src/web', 'src/server', 'src/orchestration'],
    'src/shared': ['src/web', 'src/server', 'src/orchestration', 'src/adapters', 'src/codex'],
  };
  for (const [folder, denied] of Object.entries(forbidden)) {
    for (const file of files(folder)) {
      for (const target of dependencies(file)) {
        assert.ok(!denied.some(prefix => target.startsWith(prefix + '/')), file + ' imports ' + target);
      }
    }
  }
});

test('portable creation and updates include harness runtime dependencies', () => {
  const filesToPackage = new Set(['src/server/harness.ts', 'src/harness.ts', ...backend.flatMap(files)]);
  for (const file of filesToPackage) {
    for (const target of dependencies(file)) filesToPackage.add(target);
    assert.ok(existsSync(resolve(repository, file)), file + ' is missing');
    assert.ok(runtimeFiles.some(path => file === path || file.startsWith(path + '/')) && runtimeAllowed(file),
      file + ' is missing from portable runtime');
    assert.ok(appFile(file), file + ' cannot be installed by the portable updater');
  }
});
