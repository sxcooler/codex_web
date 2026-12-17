import assert from 'node:assert/strict';
import {initialReply, replyItemId} from './conversation-resume-content.mjs';

// Total, reasoning, assistant messages, commands, MCP calls per turn.
const shape = [[86, 21, 6, 14, 11], [36, 14, 3, 15, 1], [56, 20, 5, 14, 7],
  [22, 7, 3, 7, 0], [277, 123, 9, 68, 8], [198, 74, 12, 57, 18]];
const output = 'Synthetic terminal output after a file review.\n'.repeat(430).slice(0, 18 * 1024);

export function incidentTurns() {
  return shape.map(([total, reasoning, assistant, commands, mcp], position) => {
    const running = position === shape.length - 1, id = 'incident-turn-' + position;
    const users = running ? 4 : 1, files = running ? 11 : 0, compaction = running ? 1 : 0;
    const agents = total - reasoning - assistant - commands - mcp - users - files - compaction;
    const rows = [];
    const add = (count, type, payload) => {
      for (let index = 0; index < count; index++) rows.push({position: index / count,
        item: {id: `${id}-${type}-${index}`, type, ...payload(index)}});
    };
    add(users, 'userMessage', index => ({content: [{type: 'text', text: `Synthetic history request ${position + 1}.${index + 1}`}]}));
    add(reasoning, 'reasoning', index => ({summary: [`Reviewing synthetic input ${index + 1}.`], content: []}));
    add(assistant - 1, 'agentMessage', index => ({phase: 'commentary', text: `### Finding ${index + 1}\n\nAn example message with **status details** and a [reference](https://example.test/${index}).`}));
    add(commands, 'commandExecution', index => ({command: `echo sample-${index}`, commandActions: [],
      status: running && index < 3 ? 'inProgress' : 'completed', ...(running && index < 3 ? {} : {exitCode: 0}),
      aggregatedOutput: running && index === 3 ? output : `Synthetic result row ${index}.`}));
    add(mcp, 'mcpToolCall', index => ({server: 'fixture', tool: `read-${index}`, status: 'completed', result: {content: [{type: 'text', text: 'Synthetic tool reply.'}]}}));
    add(agents, 'subAgentActivity', index => ({kind: 'completed', agentPath: `synthetic/reader-${index}`}));
    add(files, 'fileChange', index => ({status: 'completed', changes: [{path: `fixture/file-${index}.md`, kind: {type: 'update'}}]}));
    add(compaction, 'contextCompaction', () => ({status: 'completed', completedAtMs: 1_800_000_024_000}));
    rows.sort((left, right) => left.position - right.position);
    const length = running ? 207 : position === shape.length - 2 ? 3723 : 620;
    const items = rows.map(row => row.item).concat({id: running ? replyItemId : id + '-reply', type: 'agentMessage',
      phase: 'final_answer', text: initialReply.slice(0, length)});
    assert.equal(items.length, total);
    return {id, status: running ? 'inProgress' : 'completed', itemsView: 'full', error: null,
      startedAt: 1_800_000_000 + position * 60, completedAt: running ? null : 1_800_000_025 + position * 60, items};
  });
}
