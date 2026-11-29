import {test} from 'node:test';
import assert from 'node:assert/strict';
import {loadPanelState} from '../src/web/panelState.ts';
import {afterFileMutation} from '../src/web/editorPaths.ts';
test('renaming a directory updates files, scroll visits and recent paths by whole segments',()=>{
 const files=loadPanelState({getItem:()=>null,setItem:()=>{}},'p').files;
 const visit=(path:string)=>({path,fragment:'L3',mode:'source' as const,contentScroll:51});
 const before={...files,...visit('src/a.ts'),directory:'src',back:[visit('src/lib/b.ts')],forward:[visit('src2/c.ts')],recent:['src/a.ts','src2/c.ts']};
 const renamed=afterFileMutation(before,'src','code');
 assert.equal(renamed.path,'code/a.ts');assert.equal(renamed.directory,'code');assert.deepEqual(renamed.back,[visit('code/lib/b.ts')]);
 assert.deepEqual(renamed.forward,before.forward);assert.deepEqual(renamed.recent,['code/a.ts','src2/c.ts']);
 const deleted=afterFileMutation(renamed,'code');
 assert.equal(deleted.path,'');assert.equal(deleted.directory,'');assert.deepEqual(deleted.back,[]);assert.deepEqual(deleted.recent,['src2/c.ts']);assert.equal(before.path,'src/a.ts');
});
