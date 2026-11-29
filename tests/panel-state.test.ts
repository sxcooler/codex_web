import assert from 'node:assert/strict';
import test from 'node:test';
import {cacheEntry,loadPanelState,openPanelFile,savePanelState,type StorageLike} from '../src/web/panelState.ts';

const legacyChanges={collapsed:false,staged:true,path:'a.ts',split:true,listScroll:7,contentScroll:9};
const complete={tab:'files' as const,files:{collapsed:false,directory:'docs',path:'docs/readme.md',fragment:'',back:[],forward:[],recent:['docs/readme.md'],mode:'source' as const,listScroll:18,contentScroll:20},history:{repository:'sdk',listCollapsed:false,filesCollapsed:false,filesScroll:0,ref:'all',commit:'abc',parent:'def',path:'old.ts',scroll:31,listScroll:120,pages:2,uncommitted:false,changes:legacyChanges}};

test('history repository defaults to main for old state and survives project reload',()=>{
 const values=new Map<string,string>(),storage:StorageLike={getItem:key=>values.get(key)??null,setItem:(key,value)=>{values.set(key,value);}};
 storage.setItem('codex.project-panel.old',JSON.stringify({tab:'history',history:{ref:'all'}}));
 assert.equal(loadPanelState(storage,'old').history.repository,'');
 savePanelState(storage,'one',complete);
 assert.equal(loadPanelState(storage,'one').history.repository,'sdk');
 assert.equal(loadPanelState(storage,'two').history.repository,'');
 storage.setItem('codex.project-panel.legacy',JSON.stringify({...complete,history:{...complete.history,previewOpen:true}}));
 assert.deepEqual(loadPanelState(storage,'legacy').history,complete.history,'transient modal flags are not restored with the selected file');
});

test('project panel state is isolated and only lightweight fields are persisted',()=>{
 const values=new Map<string,string>(),storage:StorageLike={getItem:key=>values.get(key)??null,setItem:(key,value)=>{values.set(key,value);}};
 savePanelState(storage,'one',complete);
 assert.equal(loadPanelState(storage,'two').tab,'history');
 assert.deepEqual(loadPanelState(storage,'one'),complete);
 assert.equal(values.get('codex.project-panel.one')?.includes('content":"'),false);
});
test('legacy preview scroll is dropped while list, content and Git history positions survive',()=>{
 const values=new Map<string,string>(),storage:StorageLike={getItem:key=>values.get(key)??null,setItem:(key,value)=>{values.set(key,value);}},key='codex.project-panel.old';
 storage.setItem(key,JSON.stringify({...complete,files:{...complete.files,previewScroll:19},changes:{...legacyChanges,previewScroll:8}}));
 const state=loadPanelState(storage,'old');
 assert.deepEqual(state,complete);
 savePanelState(storage,'old',state);
 assert.equal(values.get(key)?.includes('previewScroll'),false);
});
test('legacy Changes opens main worktree history and preserves commit and file browsing preferences',()=>{
 const storage:StorageLike={getItem:()=>JSON.stringify({...complete,tab:'changes',history:{...complete.history,repository:'',uncommitted:undefined,changes:undefined},changes:legacyChanges}),setItem:()=>{}};
 assert.deepEqual(loadPanelState(storage,'old'),{...complete,tab:'history',history:{...complete.history,repository:'',uncommitted:true}});
});
test('legacy Changes stays on main even when the old History was on a nested repository',()=>{
 const history={...complete.history,uncommitted:undefined,changes:undefined,listCollapsed:true,filesCollapsed:true};
 const storage=(tab:string):StorageLike=>({getItem:()=>JSON.stringify({...complete,tab,history,changes:legacyChanges}),setItem:()=>{}});
 const migrated=loadPanelState(storage('changes'),'old');
 assert.equal(migrated.tab,'history');
 assert.deepEqual(migrated.history,{repository:'',ref:'HEAD',commit:'',parent:'',path:'',scroll:0,listScroll:0,pages:1,filesScroll:0,listCollapsed:true,filesCollapsed:true,uncommitted:true,changes:legacyChanges});
 const savedHistory=loadPanelState(storage('history'),'old').history;
 assert.deepEqual([savedHistory.repository,savedHistory.ref,savedHistory.commit,savedHistory.path],['sdk','all','abc','old.ts']);
 assert.equal(savedHistory.changes.path,'');
});
test('invalid persisted panel state safely falls back',()=>{const storage:StorageLike={getItem:()=>'{bad',setItem:()=>{}};assert.equal(loadPanelState(storage,'one').tab,'history');});
test('malformed nested fields are normalized',()=>{const storage:StorageLike={getItem:()=>JSON.stringify({tab:'files',files:{directory:7,mode:'wrong',back:[null,{},7],forward:'bad',recent:[null,7]}}),setItem:()=>{}};assert.deepEqual(loadPanelState(storage,'one').files,{collapsed:false,directory:'',path:'',fragment:'',back:[],forward:[],recent:[],mode:'preview',listScroll:0,contentScroll:0});});
test('blocked storage does not crash reads or writes',()=>{const storage:StorageLike={getItem:()=>{throw Error('blocked');},setItem:()=>{throw Error('blocked');}};assert.equal(loadPanelState(storage,'one').tab,'history');assert.doesNotThrow(()=>savePanelState(storage,'one',complete));});

test('panel response cache evicts the oldest entry and refreshes recency',()=>{
 let cache:Record<string,number>={};
 for(let index=0;index<20;index++)cache=cacheEntry(cache,'key-'+index,index);
 cache=cacheEntry(cache,'key-0',100);
 cache=cacheEntry(cache,'key-20',20);
 assert.equal(Object.keys(cache).length,20);
 assert.equal(cache['key-0'],100);
 assert.equal(cache['key-1'],undefined);
});

test('file navigation restores reading positions, branches after back and bounds unique recent files',()=>{
 const storage:StorageLike={getItem:()=>null,setItem:()=>{}};
 let state=openPanelFile(loadPanelState(storage,'one'),'docs/a.md','L12');
 state.files.mode='source';state.files.contentScroll=240;state.files.fragment='';
 state=openPanelFile(state,'other/b.md');assert.equal(state.files.contentScroll,0);
 state.files.listScroll=45;state.files.contentScroll=135;
 state=openPanelFile(state,'', '', 'back');
 assert.equal(state.files.path,'docs/a.md');assert.equal(state.files.directory,'docs');assert.equal(state.files.mode,'source');assert.equal(state.files.contentScroll,240);assert.equal(state.files.listScroll,0);
 state=openPanelFile(state,'', '', 'forward');assert.equal(state.files.path,'other/b.md');assert.equal(state.files.contentScroll,135);
 state=openPanelFile(state,'', '', 'back');state=openPanelFile(state,'docs/c.md');
 assert.deepEqual(state.files.forward,[]);assert.deepEqual(state.files.recent,['docs/c.md','docs/a.md','other/b.md']);
 state=openPanelFile(state,'docs/c.md','L3');assert.equal(state.files.back.length,1);assert.equal(state.files.fragment,'L3');
 state.files.path='';state=openPanelFile(state,'new.txt');state=openPanelFile(state,'', '', 'back');assert.equal(state.files.path,'docs/c.md');
 for(let i=0;i<30;i++)state=openPanelFile(state,'file-'+i+'.txt');
 assert.equal(state.files.back.length,20);assert.equal(state.files.recent.length,20);assert.equal(state.files.recent[0],'file-29.txt');
 for(let i=0;i<25;i++)state=openPanelFile(state,'', '', 'back');assert.equal(state.files.path,'file-9.txt');
 const values=new Map<string,string>(),saved:StorageLike={getItem:key=>values.get(key)??null,setItem:(key,value)=>{values.set(key,value);}};
 savePanelState(saved,'one',state);assert.deepEqual(loadPanelState(saved,'one'),state);assert.deepEqual(loadPanelState(saved,'two').files.recent,[]);
 saved.setItem('codex.project-panel.old',JSON.stringify({tab:'files',files:{path:'legacy.md'}}));assert.deepEqual(loadPanelState(saved,'old').files.recent,['legacy.md']);
});

test('section collapse preferences survive storage and old settings default to expanded',()=>{
 const values=new Map<string,string>(),storage:StorageLike={getItem:key=>values.get(key)??null,setItem:(key,value)=>{values.set(key,value);}};
 const state=loadPanelState(storage,'one');
 assert.equal(state.files.collapsed,false);
 assert.equal(state.history.filesCollapsed,false);
 state.files.collapsed=true;state.history.listCollapsed=true;state.history.filesCollapsed=true;state.history.filesScroll=42;
 savePanelState(storage,'one',state);
 assert.deepEqual(loadPanelState(storage,'one'),state);
 assert.equal(loadPanelState(storage,'two').files.collapsed,false);
 storage.setItem('codex.project-panel.old',JSON.stringify(complete,(key,value)=>['collapsed','listCollapsed','filesCollapsed','filesScroll'].includes(key)?undefined:value));
 assert.equal(loadPanelState(storage,'old').history.changes.collapsed,false);
 assert.equal(loadPanelState(storage,'old').history.listCollapsed,false);
});
