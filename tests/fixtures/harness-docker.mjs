import assert from 'node:assert/strict';

const args = process.argv.slice(2);
assert.equal(args[0], 'run');
assert.ok(args.includes('--network=none'));
assert.ok(args.includes('--read-only'));
assert.ok(args.includes('--pull=never'));
assert.ok(args.includes('--cap-drop=ALL'));
assert.ok(args.some(arg => arg.startsWith('type=bind,src=') && arg.endsWith(',dst=/workspace,readonly')));
assert.equal(process.env.CODEX_WEB_HARNESS_TEST_SECRET, undefined);
assert.deepEqual(args.slice(-2), ['test', '--ignore-scripts']);
console.log('stdout fixture');
console.error('stderr fixture');
process.exitCode = 7;
