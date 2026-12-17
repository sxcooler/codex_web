import assert from 'node:assert/strict';
import test from 'node:test';
import {applyChange} from '../src/web/sessionSync.ts';
import {createSessionPublication, sameCommandScope} from '../src/web/sessionPublication.ts';
import type {Json} from '../src/web/api.ts';

const state={phase:'RUNNING',activeTurnId:'turn',syncConflict:false,pending:[],error:null,
  permissions:{mode:'ask',tools:[]},retry:null,release:{requested:false},model:'test',titlePending:false,unmaterialized:false};
function initial():Json{
  return {...structuredClone(state),epoch:'epoch',syncCursor:'epoch:0',revision:0,
    thread:{id:'thread',cwd:'project',turns:[{id:'turn',status:'inProgress',items:[
      {id:'reply',type:'agentMessage',text:'开头'},{id:'other',type:'agentMessage',text:''}]}]}};
}
function change(before:Json,text:string,patch:Json={}){
  const item=before.thread.turns[0].items[0],revision=before.revision+1;
  return {kind:'delta',threadId:'thread',revision,id:'epoch:'+revision,patch:{
    state:structuredClone(state),delta:{turnId:'turn',itemId:'reply',field:'text',offset:item.text.length,text},...patch}};
}
function fixture(snapshot=initial()){
  let baseline=snapshot,id=0;
  const frames=new Map<number,FrameRequestCallback>(),shown:(Json|null)[]=[];
  const view=createSessionPublication(snapshot=>shown.push(snapshot),callback=>{frames.set(++id,callback);return id;},key=>{frames.delete(key);});
  function apply(event:Json){
    const previous=baseline,next=applyChange(previous,event);
    if(next&&next!==previous){baseline=next;view.accept(next,previous,event);}
    return next;
  }
  function tick(){for(const [key,callback] of [...frames]){frames.delete(key);callback(0);}}
  return {view,frames,shown,apply,tick,current:()=>baseline};
}
test('bursts advance every revision and UTF-16 offset before publishing once per frame',()=>{
  const f=fixture();const start=f.current();
  for(let i=0;i<48;i++)assert.ok(f.apply(change(f.current(),'字😀')));
  assert.equal(f.current().syncCursor,'epoch:48');assert.equal(f.frames.size,1);assert.deepEqual(f.shown,[]);
  assert.ok(sameCommandScope(start,f.current()));
  f.tick();f.tick();assert.equal(f.shown.length,1);assert.equal(f.shown[0],f.current());
  assert.equal(f.current().thread.turns[0].items[0].text,'开头'+'字😀'.repeat(48));
  const duplicate=change(f.current(),'x');duplicate.revision=48;duplicate.id='epoch:48';assert.equal(f.apply(duplicate),f.current());
  const overlap=change(f.current(),'😀续');overlap.patch.delta.offset-=2;assert.ok(f.apply(overlap));
  const bad=change(f.current(),'错');bad.patch.delta.offset+=2;assert.equal(f.apply(bad),null);
  const gap=change(f.current(),'缺');gap.revision++;assert.equal(f.apply(gap),null);
  const wrong=change(f.current(),'错');wrong.threadId='unrelated';assert.equal(f.apply(wrong),null);
  f.tick();assert.ok(f.current().thread.turns[0].items[0].text.endsWith('😀续'));assert.equal(f.shown.length,2);
});
test('control changes publish the accumulated text immediately and obsolete frames cannot roll it back',()=>{
  for(const fields of [{pending:[{requestId:'approval'}]},{permissions:{mode:'restricted'}},{release:{requested:true}},
    {retry:{turnId:'turn'}},{error:'failed'},{model:'replacement'},{reasoningEffort:'high'},{futureControl:true}]){
    const f=fixture();f.apply(change(f.current(),'前'));const late=[...f.frames.values()][0];
    f.apply(change(f.current(),'后',{state:{...structuredClone(state),...fields}}));
    assert.equal(f.shown.length,1,JSON.stringify(fields));assert.equal(f.shown[0],f.current());late(0);
    assert.equal(f.shown.length,1);assert.equal(f.current().thread.turns[0].items[0].text,'开头前后');
  }
});
test('an initial snapshot omits empty errors and permissions while the native SSE sends null',()=>{
  const snapshot=initial();delete snapshot.error;delete snapshot.permissions;
  const f=fixture(snapshot);
  for(let i=0;i<48;i++)f.apply(change(f.current(),'字',{state:{...state,error:null,permissions:null}}));
  assert.ok(sameCommandScope(snapshot,f.current()));
  assert.equal(f.shown.length,0);f.tick();assert.equal(f.shown.length,1);
  f.apply(change(f.current(),'限',{state:{...state,error:null,permissions:{mode:'ask'}}}));
  assert.equal(f.shown.length,2);assert.equal(sameCommandScope(snapshot,f.current()),false);
});
test('new or different items, tool changes, complete turns and authoritative snapshots publish immediately',()=>{
  for(const id of ['other','new']){
    const f=fixture();f.apply(change(f.current(),'A'));
    f.apply(change(f.current(),'B',{delta:{turnId:'turn',itemId:id,field:'text',offset:0,text:'B'}}));
    assert.equal(f.frames.size,0);assert.equal(f.shown[0],f.current());
    if(id==='other'){
      f.apply(change(f.current(),'A'));assert.equal(f.shown[1],f.current());assert.equal(f.frames.size,0);
    }
  }
  const f=fixture();f.apply(change(f.current(),'A'));
  f.apply(change(f.current(),'B',{delta:{turnId:'turn',itemId:'tool',field:'aggregatedOutput',offset:0,text:'B'}}));
  assert.equal(f.shown[0],f.current());
  f.apply(change(f.current(),'C'));
  const terminal=change(f.current(),'');terminal.kind='turn';terminal.patch={turn:{id:'turn',status:'completed'},state:{phase:'IDLE',activeTurnId:null}};
  f.apply(terminal);assert.equal(f.frames.size,0);assert.equal(f.shown.at(-1)?.phase,'IDLE');
  const next=initial();next.epoch='new';f.view.accept(next);assert.equal(f.shown.at(-1),next);
});
test('an unrecognized field at any level of a text event forces publication',()=>{
  for(const level of ['event','patch','delta']){
    const f=fixture(),event=change(f.current(),'变化');
    const fields=level==='event'?event:level==='patch'?event.patch:event.patch.delta;
    Object.assign(fields,{newControl:true});
    f.apply(event);
    assert.deepEqual(f.shown,[f.current()],level);
    assert.equal(f.frames.size,0);
  }
});
test('hide cancels the paint, a quiet return flushes it, and disposal drops a pending previous session',()=>{
  const f=fixture();f.apply(change(f.current(),'尾'));
  const stale=[...f.frames.values()][0];f.view.suspend();stale(0);assert.equal(f.shown.length,0);
  f.view.flush();f.view.flush();assert.equal(f.shown.length,1);assert.equal(f.shown[0],f.current());
  f.apply(change(f.current(),'旧'));const last=[...f.frames.values()][0];f.view.discard();
  f.view.accept(null);last(0);f.view.flush();assert.equal(f.shown.length,2);assert.equal(f.shown.at(-1),null);
});
test('old action identities reject changed requests, admissions, threads and epochs while pure text is safe',()=>{
  const before=initial();
  for(const next of [{...before,activeTurnId:'other'},{...before,phase:'WAITING_INPUT'},
    {...before,pending:[{requestId:'new'}]},{...before,release:{requested:true}},{...before,syncConflict:true},
    {...before,archived:true},{...before,epoch:'new'},{...before,thread:{...before.thread,id:'other'}}])
    assert.equal(sameCommandScope(before,next),false);
  assert.equal(sameCommandScope(before,structuredClone(before)),true);
});
