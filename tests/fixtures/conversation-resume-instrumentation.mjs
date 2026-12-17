// Count publications and Markdown calls in a separate production-mode build.
// node tests/fixtures/conversation-resume-instrumentation.mjs <source root> <output dir>
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {build} from 'vite';

const [, , root, outDir] = process.argv;
assert.ok(root && outDir);
const mark = (name, value) => `globalThis.__resumeCounters?.${name}.push(${value});`;
const replace = (source, from, to) => {
  assert.ok(source.includes(from), `Instrumentation hook missing: ${from}`);
  return source.replace(from, to);
};
await build({root: resolve(root), configFile: resolve(root, 'vite.config.ts'),
  build: {outDir: resolve(outDir), emptyOutDir: false}, plugins: [{
    name: 'conversation-resume-test-counters', enforce: 'pre',
    transform(source, file) {
      if (file.endsWith('/src/web/SessionView.tsx')) {
        const applied = `if(next!==baseline){`;
        const scheduled = source.includes('createSessionPublication(setSnapshot)');
        source = replace(source, applied, `${applied}${mark('applied', 'change.id')}`);
        source = replace(source, 'catch{requestConflict();}});',
          `catch(error){${mark('caught', 'String(error)')}requestConflict();}});`);
        if (scheduled) return replace(source, 'createSessionPublication(setSnapshot)',
          `createSessionPublication(next=>{${mark('published', 'next?.syncCursor')}setSnapshot(next)})`);
        return replace(source, 'setSnapshot(next);', `${mark('published', 'next.syncCursor')}setSnapshot(next);`);
      }
      if (file.endsWith('/src/web/Markdown.tsx')) {
        const point = 'function Markdown({text,streaming=false,';
        assert.ok(source.includes(point));
        const start = source.indexOf('\n', source.indexOf(point));
        return source.slice(0, start + 1) + `if(streaming)${mark('markdown', 'text.length')}` + source.slice(start + 1);
      }
    },
  }]});
