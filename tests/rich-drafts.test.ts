import assert from 'node:assert/strict';
import test from 'node:test';
import {drafts,suggestedDraft} from '../src/web/drafts.ts';
test('rich-content suggestions append to the current draft without sending or losing it',()=>{
 assert.equal(suggestedDraft('Existing','Suggested'),'Existing\n\nSuggested');
 assert.equal(suggestedDraft('','Suggested'),'Suggested');
 for(const value of ['',null,{},'a'.repeat(12001)])assert.equal(suggestedDraft('Existing',value),null);
 assert.equal(suggestedDraft('a'.repeat(11999),'b'),null);
 assert.equal(suggestedDraft('','b'.repeat(12000))?.length,12000);
});

test('scroll position is retained without rewriting a frozen conversation draft',t=>{
 const original=Object.getOwnPropertyDescriptor(globalThis,'sessionStorage');
 const writes:string[]=[];
 Object.defineProperty(globalThis,'sessionStorage',{configurable:true,value:{
  length:0,setItem:(_key:string,value:string)=>writes.push(value),removeItem:()=>{},
 }});
 t.after(()=>{drafts.clear();if(original)Object.defineProperty(globalThis,'sessionStorage',original);else Reflect.deleteProperty(globalThis,'sessionStorage');});
 drafts.setRoundScope('a'.repeat(64));
 const key='web:70000000-0000-4421-8421-000000000002';
 const saved={text:'编辑中的草稿',settings:{},attachments:[],round:{settings:{}}};
 assert.equal(drafts.freezeRound(key,saved),true);
 drafts.setReadingPosition(key,42,false);
 drafts.setReadingPosition(key,320,true);
 assert.deepEqual(drafts.get(key),{...saved,top:320,follow:true});
 assert.equal(writes.length,1);
});
