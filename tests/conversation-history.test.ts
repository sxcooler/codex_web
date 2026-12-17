import assert from 'node:assert/strict';
import test from 'node:test';
import {projectConversationRows,readConversationCursor} from '../src/orchestration/conversation-history.ts';
import {insertEarlierTurns,mergeLatestTurns} from '../src/web/conversationHistory.ts';

test('an oversized original round stays intact and the next window starts before it',()=>{
  const text='原'.repeat(100_000);
  const row={position:2,data:JSON.stringify({id:'large',text})};
  const old={position:1,data:'{"id":"old"}'};
  const scope=['conversation','workspace'],key='synthetic-window-key';
  const newest=projectConversationRows<{id:string;text:string}>([row,old],key,scope);
  assert.deepEqual(newest.turns,[{id:'large',text}]);
  assert.equal(readConversationCursor(key,scope,newest.nextCursor!),2);
  assert.deepEqual(projectConversationRows([old],key,scope),{turns:[{id:'old'}],positions:[1],nextCursor:undefined});
});

test('a burst between windows can bridge the gap without duplicating rows or overwriting a newer update',()=>{
  const records=(...ids:string[])=>ids.map(id=>({id,text:id}));
  const old=records('1','2','3'),fresh=records('7','8','9');
  const update=mergeLatestTurns(old,fresh);
  assert.equal(update.overlaps,false);
  const bridge=insertEarlierTurns(update.turns,records('3','4','5','6'),'7');
  assert.deepEqual(bridge.map(item=>item.id),['1','2','3','4','5','6','7','8','9']);
  const stale=[{id:'2',text:'older text'},...records('3')];
  assert.deepEqual(insertEarlierTurns(bridge,stale,'4',true),bridge);
});
