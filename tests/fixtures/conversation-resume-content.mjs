import assert from 'node:assert/strict';

export const finalMarker = 'Synthetic resume tail complete.';
export const previewTitle = 'Synthetic resume reference';
export const replyItemId = 'resume-final';

const anchor = (index) => `[reference ${index}](https://example.test/reference/${index})`;
const sentence = '用于核对会话切回后的阅读位置。 A synthetic report keeps the original reading position. ';
const table = [
  '| Stage | Reference | Observation |',
  '| --- | --- | --- |',
  ...Array.from({length: 11}, (_, index) => `| Stage ${index + 1} | ${anchor(index + 1)} | Measured locally |`),
];
const paragraphs = Array.from({length: 24}, (_, index) =>
  `${sentence}${anchor(index + 12)} ${sentence.slice(0, -10)}`);
const lead = ['## Synthetic resume report', '', ...table, '', ...paragraphs].join('\n');
const pad = (length) => sentence.repeat(Math.ceil(length / sentence.length)).slice(0, length);
export const initialReply = `${lead}\n\n${pad(5550 - lead.length - 2)}`;
export const replyTail = `\n\n${pad(1950 - finalMarker.length - 4)}\n\n${finalMarker}`;
export const completeReply = initialReply + replyTail;

const title = `# ${previewTitle}\n\n`;
const previewLine = 'Reference section for the synthetic conversation, rendered in the right panel.\n\n';
const previewLength = 24 * 1024 - Buffer.byteLength(title);
export const previewText = title + previewLine.repeat(Math.ceil(previewLength / previewLine.length)).slice(0, previewLength);

assert.equal(initialReply.length, 5550);
assert.equal(replyTail.length, 1950);
assert.equal(completeReply.match(/https:\/\/example\.test\//g).length, 35);
assert.equal(table.length, 13);
assert.equal(Buffer.byteLength(previewText), 24 * 1024);

export function splitTail(count) {
  if (!count) return [];
  return Array.from({length: count}, (_, index) => replyTail.slice(
    Math.floor(index * replyTail.length / count), Math.floor((index + 1) * replyTail.length / count)));
}

export function makeTurns(withTail) {
  return [32, 27, 35].map((count, index) => {
    const running = index === 2;
    const id = `resume-turn-${index + 1}`;
    return {
      id, status: running ? 'inProgress' : 'completed', itemsView: 'full', error: null,
      startedAt: 1_800_000_000 + index * 60, completedAt: running ? null : 1_800_000_025 + index * 60,
      items: [
        {id: `${id}-user`, type: 'userMessage', content: [{type: 'text', text: `Synthetic investigation, part ${index + 1}`}]},
        ...Array.from({length: count}, (_, command) => ({
          id: `${id}-command-${command}`, type: 'commandExecution', status: 'completed',
          command: `echo example-${command}`, aggregatedOutput: 'Synthetic execution output.', exitCode: 0, durationMs: 25,
          commandActions: [],
        })),
        {id: running ? replyItemId : `${id}-reply`, type: 'agentMessage', phase: 'final_answer',
          text: running ? (withTail ? completeReply : initialReply)
            : `## Historical findings ${index + 1}\n\n${Array.from({length: 20}, () => sentence).join('\n\n')}`},
      ],
    };
  });
}
