import assert from 'node:assert/strict';
import {copyFile, mkdir, mkdtempDisposable} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import test from 'node:test';
import tailwindcss from '@tailwindcss/vite';
import {build} from 'vite';

test('the production stylesheet includes Streamdown layout when dependencies resolve from a parent', async t => {
  const repo = resolve(import.meta.dirname, '..');
  const scratch = join(repo, '.local');
  await mkdir(scratch, {recursive: true});
  const fixture = await mkdtempDisposable(join(scratch, 'streamdown-styles-'));
  t.after(() => fixture.remove());
  const root = fixture.path;
  await mkdir(join(root, 'src/web'), {recursive: true});
  for (const file of ['src/web/style.css', 'tailwind.config.mjs']) {
    await copyFile(join(repo, file), join(root, file));
  }

  const result = await build({root, configFile: false, publicDir: false, plugins: [tailwindcss()], logLevel: 'silent',
    build: {write: false, rolldownOptions: {input: join(root, 'src/web/style.css')}}});
  const css = result.output.find(asset => asset.fileName.endsWith('.css'))?.source;
  assert.ok(typeof css === 'string' && /\.flex-col\s*\{\s*flex-direction:\s*column/.test(css), 'Missing Streamdown column layout');
  assert.ok(/\.justify-center\s*\{\s*justify-content:\s*center/.test(css), 'Missing Streamdown centering');
});
