import {test,expect,type Page} from '@playwright/test';

test.use({serviceWorkers:'block'});

const projectId='a'.repeat(24),workRoot='C:/work',projectRoot=workRoot+'/repo';
const otherProjectId='b'.repeat(24),sessionId='editor-tree-refresh';
const directories:Record<string,[string,string][]>={
  '':[['docs','directory'],['src','directory']],
  docs:[['docs/notes','directory'],['docs/first.md','file']],
  'docs/notes':[['docs/notes/checklist.md','file']],
  src:[['src/second.ts','file'],['src/blocked.bin','file'],['src/slow.ts','file']],
};

async function openProjectFiles(page:Page,locale:string,width:number,delayListings=false,sessionEntry=false){
  const reads:string[]=[],opened:string[]=[],errors:string[]=[],writes:unknown[]=[];
  let srcReads=0;
  const saveState={fail:false};
  const releaseSlow:(()=>void)[]=[];
  const listings=structuredClone(directories),listingErrors=new Set<string>();
  const session={phase:'RUNNING',projectId,projectRoot,revision:0};
  const heldListings=new Map<string,{started:PromiseWithResolvers<void>;release:PromiseWithResolvers<void>}>();
  const holdListing=(path:string)=>{
    const held={started:Promise.withResolvers<void>(),release:Promise.withResolvers<void>()};
    heldListings.set(path,held);return {started:held.started.promise,release:held.release.resolve};
  };
  page.on('pageerror',error=>errors.push(error.message));
  await page.setViewportSize({width,height:900});
  await page.addInitScript(({locale,projectId,projectRoot,delayListings,sessionEntry,otherProjectId,sessionId})=>{
    localStorage.setItem('codex-web:locale:v1',locale);
    localStorage.setItem('codex.project-panel.files-project:'+projectId+':'+projectRoot.toLowerCase(),JSON.stringify({tab:'files',files:{directory:'docs'}}));
    if(delayListings){
      const fetchRequest=window.fetch;
      window.fetch=(input,init)=>{
        const url=new URL(String(input),location.origin);
        return fetchRequest(input,url.pathname.endsWith('/files')&&url.searchParams.has('directory')?{...init,signal:undefined}:init);
      };
    }
    if(sessionEntry){
      for(const id of [projectId,otherProjectId])localStorage.setItem('codex.project-panel.'+id,JSON.stringify({tab:'files',files:{directory:'docs'}}));
      let stream:EventSource|undefined;
      window.EventSource=class extends EventTarget{
        constructor(readonly url:string){super();if(url.startsWith('/api/sessions/'+sessionId+'/events'))stream=this as unknown as EventSource;queueMicrotask(()=>this.dispatchEvent(new Event('ready')));}
        close(){if(stream===this as unknown as EventSource)stream=undefined;}
      } as typeof EventSource;
      Object.assign(window,{refreshTreeSession:()=>stream?.dispatchEvent(new MessageEvent('resync',{data:'{}'}))??false});
    }
  },{locale,projectId,projectRoot,delayListings,sessionEntry,otherProjectId,sessionId});
  await page.route('**/api/**',async route=>{
    const url=new URL(route.request().url()),path=url.pathname;
    let data:object={};
    if(path==='/api/auth/session')data={authenticated:true,csrfToken:'test'};
    else if(path==='/api/projects')data={projects:[{id:projectId,name:'repo',path:projectRoot}],workRoot};
    else if(path==='/api/project-catalog')data={state:'ready',projects:[],workspaces:[{workspaceId:projectId,path:projectRoot,directoryName:'repo',status:'syncing',nativeProjectId:null}]};
    else if(path==='/api/sessions')data={data:[],nextCursor:null};
    else if(path==='/api/models')data={data:[]};
    else if(path==='/api/sessions/'+sessionId)data={phase:session.phase,revision:session.revision,epoch:'fixtures',syncCursor:'fixtures:'+session.revision,pending:[],project:{id:session.projectId,path:session.projectRoot,name:'repo'},thread:{id:sessionId,cwd:session.projectRoot,turns:[]}};
    else if(path.endsWith('/files')){
      const dir=url.searchParams.get('directory')??'';
      reads.push(dir);
      if(listingErrors.has(dir)||dir==='src'&&++srcReads===1)return route.fulfill({status:503,json:{error:'Fixture listing failure'}});
      data={files:(listings[dir]??[]).map(([path,type])=>({path,type}))};
      const held=heldListings.get(dir);
      if(held){heldListings.delete(dir);held.started.resolve();await held.release.promise;}
    }else if(path.endsWith('/files/edit')){
      const path=url.searchParams.get('path')!;
      opened.push(path);
      if(path==='src/blocked.bin')return route.fulfill({status:415,json:{code:'FILE_READ_ONLY'}});
      if(path==='src/slow.ts')await new Promise<void>(resolve=>{releaseSlow.push(resolve);});
      data={path,workspaceId:url.searchParams.get('workspaceId'),text:'Base '+path,version:'a'.repeat(64)};
    }else if(path.endsWith('/files/save')){
      writes.push(route.request().postDataJSON());
      if(saveState.fail)return route.fulfill({status:409,json:{code:'FILE_VERSION_CONFLICT'}});
      data={version:'b'.repeat(64)};
    }else if(/\/files\/(create|rename|delete)$/.test(path)){
      const action=path.split('/').at(-1),body=route.request().postDataJSON();
      const directory=action==='create'?body.directory:body.path.slice(0,body.path.lastIndexOf('/'));
      const entries=listings[directory],target=action==='delete'?body.path:directory+'/'+body.name;
      if(action==='create')entries.push([target,body.type]);
      else if(action==='delete')listings[directory]=entries.filter(([path])=>path!==body.path);
      else listings[directory]=entries.map(([path,type])=>[path===body.path?target:path,type]);
      data={path:target};
    }else if(path.endsWith('/files/content')){
      const path=url.searchParams.get('path')!;
      data={path,text:'Base '+path,binary:false};
    }
    return route.fulfill({json:data}).catch(error=>{if(url.searchParams.get('path')!=='src/slow.ts')throw error;});
  });

  await page.goto(sessionEntry?'/sessions/'+sessionId:'/?project='+projectId);
  const toggle=page.locator('[data-panel-toggle="right"]');
  await expect(toggle).toBeEnabled();
  if(await toggle.getAttribute('aria-expanded')!=='true')await toggle.click();
  const panel=page.locator('#right-sidebar');
  return {reads,opened,errors,writes,releaseSlow,toggle,panel,listings,listingErrors,holdListing,session,saveState};
}

for(const [locale,width] of [['en',1440],['zh-CN',390]] as const){
  test(`reopening the fullscreen tree refreshes visible folders at ${width} in ${locale}`,async({page},info)=>{
    const zh=locale==='zh-CN',label=(en:string,cn:string)=>zh?cn:en;
    const {panel,reads,listings}=await openProjectFiles(page,locale,width);
    await panel.getByRole('button',{name:label('Edit docs/first.md','编辑 docs/first.md'),exact:true}).click();
    const shell=panel.locator('.preview-shell:modal'),tree=shell.getByRole('tree'),toggle=shell.getByRole('button',{name:label('Project files','项目文件'),exact:true});
    await expect(shell.locator('.cm-content')).toBeFocused();
    if(width===390)await toggle.click();
    await tree.getByRole('treeitem',{name:'notes'}).press('ArrowRight');
    await expect(tree.getByRole('treeitem',{name:'checklist.md'})).toBeVisible();
    await toggle.press('Enter');await expect(tree).toBeHidden();
    const before=reads.length;
    listings['docs/notes']=[['docs/notes/updated.md','file']];
    await expect(toggle).toBeFocused();
    expect(reads.length).toBe(before);
    await toggle.press('Space');
    await expect(tree.getByRole('treeitem',{name:'updated.md'})).toBeVisible();
    await expect(tree.getByRole('treeitem',{name:'checklist.md'})).toHaveCount(0);
    await expect(tree.getByRole('treeitem',{name:'notes'})).toHaveAttribute('aria-expanded','true');
    expect(reads.slice(before).sort()).toEqual(['','docs','docs/notes']);
    await page.screenshot({path:info.outputPath('editor-tree-reopened.png')});
  });
}

test('a replaced tree read keeps the draft and restores focus when its file is removed',async({page},info)=>{
  const {panel,listings,holdListing,listingErrors}=await openProjectFiles(page,'en',1440,true);
  await panel.getByRole('button',{name:'Edit docs/first.md',exact:true}).click();
  const shell=panel.locator('.preview-shell:modal'),tree=shell.getByRole('tree'),toggle=shell.getByRole('button',{name:'Project files',exact:true}),input=shell.locator('.cm-content');
  const first=tree.getByRole('treeitem',{name:'first.md'}),docs=tree.getByRole('treeitem',{name:'docs',exact:true});
  await expect(first).toBeVisible();
  await input.press('End');await page.keyboard.insertText(' keepHERE');
  for(let i=0;i<4;i++)await input.press('ArrowLeft');
  await toggle.press('Enter');
  const old=holdListing('docs');
  await toggle.press('Enter');await old.started;
  await toggle.press('Enter');
  listings.docs=[['docs/notes','directory'],['docs/new.md','file']];
  const next=holdListing('docs');
  await toggle.press('Enter');await next.started;
  await first.focus();await expect(first).toBeFocused();
  next.release();
  await expect(tree.getByRole('treeitem',{name:'new.md'})).toBeVisible();
  await expect(first).toHaveCount(0);await expect(docs).toBeFocused();await expect(docs).toHaveCSS('outline-width','2px');
  const delivered=page.waitForResponse(response=>new URL(response.url()).searchParams.get('directory')==='docs');
  old.release();await (await delivered).finished();
  await page.evaluate(()=>new Promise<void>(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));
  await expect(first).toHaveCount(0);
  await expect(input).toContainText('keepHERE');
  await page.screenshot({path:info.outputPath('editor-tree-focus-fallback.png')});
  await input.focus();await page.keyboard.insertText('!');
  await expect(input).toContainText('keep!HERE');

  listingErrors.add('docs');
  await toggle.click();await toggle.click();
  await expect(tree.getByRole('alert')).toContainText('Fixture listing failure');
  await expect(tree.getByRole('treeitem',{name:'new.md'})).toBeVisible();
  listingErrors.delete('docs');listings.docs.push(['docs/retried.md','file']);
  await tree.getByRole('button',{name:'Retry'}).press('Enter');
  await expect(tree.getByRole('treeitem',{name:'retried.md'})).toBeVisible();
  await expect(docs).toBeFocused();await expect(input).toContainText('keep!HERE');
});

test('a session completion refreshes the tree and a late old-project listing cannot enter the next workspace',async({page})=>{
  const {panel,listings,holdListing,session}=await openProjectFiles(page,'en',1440,true,true);
  const shell=panel.locator('.preview-shell:modal'),tree=shell.getByRole('tree'),toggle=shell.getByRole('button',{name:'Project files'});
  const edit=(name:string)=>panel.getByRole('button',{name:'Edit docs/'+name,exact:true});
  const update=()=>page.evaluate(()=>(window as any).refreshTreeSession());
  await edit('first.md').click();await expect(tree.getByRole('treeitem',{name:'first.md'})).toBeVisible();
  listings.docs.push(['docs/task-output.md','file']);session.phase='IDLE';++session.revision;
  expect(await update()).toBe(true);
  await expect(tree.getByRole('treeitem',{name:'task-output.md'})).toBeVisible();

  await toggle.click();const slow=holdListing('docs');await toggle.click();await slow.started;
  listings.docs=[['docs/other.md','file']];session.projectId=otherProjectId;session.projectRoot=workRoot+'/other';++session.revision;
  expect(await update()).toBe(true);
  await edit('other.md').click();await expect(tree.getByRole('treeitem',{name:'other.md'})).toBeVisible();
  const delivered=page.waitForResponse(response=>new URL(response.url()).searchParams.get('directory')==='docs');
  slow.release();await (await delivered).finished();
  await page.evaluate(()=>new Promise<void>(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));
  await expect(tree.getByRole('treeitem',{name:'task-output.md'})).toHaveCount(0);
  await expect(shell.locator('.cm-content')).toHaveText('Base docs/other.md');
});

test('directory mutations appear in the next fullscreen editor tree',async({page})=>{
  const {panel}=await openProjectFiles(page,'en',1440);
  const edit=panel.getByRole('button',{name:'Edit docs/first.md',exact:true});
  const shell=panel.locator('.preview-shell:modal'),tree=shell.getByRole('tree');
  const done=shell.getByRole('button',{name:'Done',exact:true});
  const choose=async(name:string,operation:string)=>{
    await panel.getByRole('button',{name:'File actions for docs/'+name,exact:true}).click();
    await panel.getByRole('button',{name:operation,exact:true}).click();
  };
  await panel.getByRole('button',{name:'New',exact:true}).click();
  let dialog=page.getByRole('dialog',{name:'New file or folder'});
  await dialog.getByLabel('Type').selectOption('directory');
  await dialog.getByLabel('Name').fill('created');
  await dialog.getByRole('button',{name:'Create',exact:true}).click();
  await edit.click();
  await expect(tree.getByRole('treeitem',{name:'created'})).toBeVisible();
  await done.click();
  await choose('created','Rename');
  dialog=page.getByRole('dialog',{name:'Rename',exact:true});
  await dialog.getByLabel('Name').fill('renamed');
  await dialog.getByRole('button',{name:'Rename',exact:true}).click();
  await edit.click();
  await expect(tree.getByRole('treeitem',{name:'renamed'})).toBeVisible();
  await expect(tree.getByRole('treeitem',{name:'created'})).toHaveCount(0);
  await done.click();
  await choose('renamed','Delete');
  await page.getByRole('dialog',{name:'Delete item'}).getByRole('button',{name:'Delete',exact:true}).click();
  const files=panel.getByRole('tree',{name:'File list',exact:true});
  await expect(files.getByRole('treeitem',{name:'renamed'})).toHaveCount(0);
  await edit.click();
  await expect(tree.getByRole('treeitem',{name:'first.md'})).toBeVisible();
  await expect(tree.getByRole('treeitem',{name:'renamed'})).toHaveCount(0);
});

for(const [locale,width] of [['en',1440],['zh-CN',2560],['en',390],['zh-CN',390]] as const){
  test(`editor tree keeps its own location at ${width} in ${locale}`,async({page})=>{
    const zh=locale==='zh-CN',label=(en:string,cn:string)=>zh?cn:en;
    const {reads,opened,errors,writes,releaseSlow,panel}=await openProjectFiles(page,locale,width);
    const inlineDirectory=panel.locator('.directory-path');
    await expect(inlineDirectory).toHaveText('docs');
    const directoryList=panel.locator('.directory-list');
    const opener=panel.getByRole('button',{name:label('Edit docs/first.md','编辑 docs/first.md'),exact:true});
    await expect(opener).toBeVisible();
    const previousScroll=width===1440?await opener.evaluate(element=>{
      const list=element.closest<HTMLElement>('.directory-list')!;
      list.style.maxHeight='36px';
      element.scrollIntoView({block:'nearest'});
      return list.scrollTop;
    }):null;
    if(previousScroll!==null)expect(previousScroll).toBeGreaterThan(0);
    await opener.click();
    const fullscreen=panel.locator('.preview-shell:modal');
    const input=panel.locator('.cm-content');
    await expect(fullscreen,'editing immediately opens the fullscreen dialog').toBeVisible();
    await expect(input).toBeFocused();

    const tree=fullscreen.getByRole('tree',{name:label('Project files','项目文件')});
    const treeToggle=fullscreen.getByRole('button',{name:label('Project files','项目文件')});
    const treeId=await treeToggle.getAttribute('aria-controls');
    await expect(page.locator('[id="'+treeId+'"]')).toHaveCount(1);
    const [toggleRect,copyRect]=await Promise.all([treeToggle.boundingBox(),fullscreen.locator('.preview-copy').boundingBox()]);
    expect(toggleRect!.y).toEqual(copyRect!.y);
    if(width===390)expect(toggleRect!.height).toBeGreaterThanOrEqual(44);
    if(width===390){
      await expect(tree).toBeHidden();
      expect(reads).toEqual(['','docs']);
      await page.screenshot({path:`.local/editor-tree/layout-${width}-${locale}.png`});
      await treeToggle.click();
    }
    const first=tree.getByRole('treeitem',{name:'first.md'});
    await expect(first).toHaveAttribute('aria-selected','true');
    if(width===390){
      await treeToggle.press('Shift+Tab');await expect(first).toBeFocused();
      await page.keyboard.press('Tab');await expect(treeToggle).toBeFocused();
    }
    await expect(tree.getByRole('treeitem',{name:'docs',exact:true})).toHaveAttribute('aria-expanded','true');
    expect(reads.filter(dir=>dir==='')).toHaveLength(2);
    expect(reads).not.toContain('src');
    const column=fullscreen.locator('.workspace-editor');
    if(width!==390){
      const [treeBounds,columnBounds]=await Promise.all([tree.boundingBox(),column.boundingBox()]);
      expect(columnBounds!.width).toBe(width===1440?880:1280);
      expect(columnBounds!.x+columnBounds!.width/2).toBe(width/2);
      expect(treeBounds!.x+treeBounds!.width).toBeLessThan(columnBounds!.x);
    }
    await page.screenshot({path:`.local/editor-tree/tree-${width}-${locale}.png`});

    await tree.getByRole('treeitem',{name:'notes'}).press('ArrowRight');
    const checklist=tree.getByRole('treeitem',{name:'checklist.md'});
    await expect(checklist).toBeVisible();
    await tree.getByRole('treeitem',{name:'notes'}).press('ArrowRight');
    await expect(checklist).toBeFocused();
    await checklist.press('ArrowLeft');
    await expect(tree.getByRole('treeitem',{name:'notes'})).toBeFocused();
    const src=tree.getByRole('treeitem',{name:'src',exact:true});
    await src.press('ArrowRight');
    await expect(tree.getByText('Fixture listing failure')).toBeVisible();
    await fullscreen.getByRole('button',{name:label('Retry','重试')}).click();
    const second=tree.getByRole('treeitem',{name:'second.ts'});
    await expect(second).toBeVisible();
    await expect(checklist).toBeVisible();
    expect(reads.filter(dir=>dir==='src')).toHaveLength(2);
    expect(reads.filter(dir=>dir==='docs/notes')).toHaveLength(1);
    await tree.getByRole('treeitem',{name:'blocked.bin'}).press('Enter');
    await expect(fullscreen.getByRole('alert').filter({visible:true})).toContainText(label('preview only','可继续预览'));
    await expect(input).toHaveText('Base docs/first.md');
    expect(opened).toEqual(['docs/first.md','src/blocked.bin']);

    if(width===390)await treeToggle.click();
    await input.focus();
    await page.keyboard.press('Control+End');
    await page.keyboard.type(' draft');
    if(width===390)await treeToggle.click();
    await second.press('Enter');
    const prompt=page.getByRole('dialog',{name:label('Unsaved changes','有未保存的更改')});
    await expect(prompt.getByRole('button',{name:label('Keep editing','继续编辑')})).toBeFocused();
    expect(opened).toEqual(['docs/first.md','src/blocked.bin']);
    await page.keyboard.press('Escape');
    await expect(prompt).toBeHidden();
    await expect(fullscreen).toBeVisible();
    await expect(input).toHaveText('Base docs/first.md draft');
    await second.press('Enter');
    const readsBeforeSave=reads.filter(dir=>dir==='src').length;
    await prompt.getByRole('button',{name:label('Save and switch','保存并切换')}).click();
    await expect(input).toHaveText('Base src/second.ts');
    expect(writes).toEqual([{path:'docs/first.md',text:'Base docs/first.md draft',version:'a'.repeat(64),workspaceId:projectId}]);
    await expect(input).toBeFocused();
    await expect(fullscreen).toBeVisible();
    if(width===390){
      await expect(tree).toBeHidden();
      await treeToggle.click();
    }
    await expect(second).toHaveAttribute('aria-selected','true');
    await expect.poll(()=>reads.filter(dir=>dir==='src').length).toBeGreaterThan(readsBeforeSave);

    if(width!==390){
      const slow=tree.getByRole('treeitem',{name:'slow.ts'});
      const loading=fullscreen.getByRole('status').filter({hasText:label('Opening editor…','正在打开编辑器…')});
      await slow.press('Enter');
      await expect(loading).toBeVisible();
      await expect.poll(()=>releaseSlow.length).toBe(1);
      await second.press('Enter');
      await expect(loading).toBeHidden();
      releaseSlow[0]();
      await expect(input).toBeFocused();
      await expect(input).toHaveText('Base src/second.ts');
      await slow.press('Enter');
      await expect(loading).toBeVisible();
      await expect.poll(()=>releaseSlow.length).toBe(2);
      await expect(input).toHaveText('Base src/second.ts');
      await input.focus();
      await page.keyboard.press('Control+End');
      await page.keyboard.type(' discard this');
      releaseSlow[1]();
      await expect(input).toHaveText('Base src/second.ts discard this');
      await expect(second).toHaveAttribute('aria-selected','true');
      await first.press('Enter');
      await prompt.getByRole('button',{name:label('Discard changes','放弃更改')}).click();
      await expect(input).toHaveText('Base docs/first.md');
      expect(writes).toHaveLength(1);
      await second.press('Enter');
      await expect(input).toHaveText('Base src/second.ts');
      await expect(fullscreen).toBeVisible();
    }

    if(width===390){
      await page.keyboard.press('Escape');
      await expect(tree).toBeHidden();
      await expect(fullscreen).toBeVisible();
    }
    await input.focus();
    await page.keyboard.press('Escape');
    await expect(fullscreen).toHaveCount(0);
    await expect(input).toHaveCount(0);
    await expect(inlineDirectory).toHaveText('docs');
    if(previousScroll!==null)await expect.poll(()=>directoryList.evaluate(element=>element.scrollTop)).toBe(previousScroll);
    await expect(opener).toBeFocused();
    await opener.press('Enter');
    await expect(fullscreen).toBeVisible();
    await expect(input).toBeFocused();
    await page.keyboard.press('Control+Shift+KeyE');
    await expect(fullscreen).toHaveCount(0);
    await expect(input).toHaveCount(0);
    await expect(inlineDirectory).toHaveText('docs');
    await expect.poll(()=>errors).toEqual([]);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  });
}

for(const [locale,width] of [['en',1440],['zh-CN',390]] as const){
  test(`Escape and Done guard fullscreen edits at ${width} in ${locale}`,async({page},info)=>{
    const label=(en:string,cn:string)=>locale==='zh-CN'?cn:en;
    const {panel,saveState,writes}=await openProjectFiles(page,locale,width);
    const rowEdit=panel.getByRole('button',{name:label('Edit docs/first.md','编辑 docs/first.md'),exact:true});
    await rowEdit.click();
    const shell=panel.locator('.preview-shell'),input=shell.locator('.cm-content');
    const done=shell.getByRole('button',{name:label('Done','结束'),exact:true});
    const prompt=page.getByRole('dialog',{name:label('Unsaved changes','有未保存的更改')});
    const keep=prompt.getByRole('button',{name:label('Keep editing','继续编辑')});
    const save=prompt.getByRole('button',{name:label('Save and leave','保存并离开')});
    const discard=prompt.getByRole('button',{name:label('Discard changes','放弃更改')});
    const full=panel.locator('.preview-shell:modal');
    await expect(input).toBeFocused();
    await expect(shell.locator('.preview-expand')).toHaveCount(0);
    if(width===390){
      const treeToggle=shell.getByRole('button',{name:'项目文件',exact:true});
      await treeToggle.click();
      await expect(shell.getByRole('tree')).toBeVisible();
      await shell.locator('.preview-copy').press('Escape');
      await expect(treeToggle).toBeFocused();
      await expect(shell.getByRole('tree')).toBeHidden();
    }
    await shell.getByRole('button',{name:label('Find and replace','查找和替换'),exact:true}).click();
    await expect(shell.locator('.cm-search')).toBeVisible();
    await shell.locator('.preview-copy').press('Escape');
    await expect(shell.locator('.cm-search')).toHaveCount(0);
    await expect(full).toBeVisible();
    await input.press('Control+Alt+KeyG');
    await expect(shell.locator('.cm-goto-line')).toBeVisible();
    await shell.locator('.preview-copy').press('Escape');
    await expect(shell.locator('.cm-goto-line')).toHaveCount(0);
    await input.press('End');await page.keyboard.insertText(' draft');
    await input.dispatchEvent('keydown',{key:'Escape',isComposing:true});
    await expect(prompt).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(keep).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(prompt).toHaveCount(0);
    await expect(input).toBeFocused();
    await expect(input).toHaveText('Base docs/first.md draft');

    await done.click();
    saveState.fail=true;
    await save.click();
    await expect(prompt.getByRole('alert')).toBeVisible();
    await page.screenshot({path:info.outputPath('editor-save-failure.png')});
    await keep.click();
    await expect(full).toBeVisible();
    await expect(input).toHaveText('Base docs/first.md draft');
    await input.press('Escape');
    await discard.click();
    await expect(input).toHaveCount(0);
    await expect(rowEdit).toBeFocused();

    const previewEdit=shell.getByRole('button',{name:label('Edit','编辑'),exact:true});
    await previewEdit.click();
    await input.press('End');await page.keyboard.insertText(' saved');
    await input.press('Escape');
    saveState.fail=false;
    await save.click();
    await expect(input).toHaveCount(0);
    await expect(previewEdit).toBeFocused();
    expect(writes).toHaveLength(2);

    const expand=shell.locator('.preview-expand');
    await expand.press('Enter');
    await expect(full).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(full).toHaveCount(0);
    await expect(expand).toBeFocused();
  });
}

for(const [width,shownWidth] of [[1440,880],[2560,1280]] as const){
  test('editor and tree stay side by side and symmetric at '+width,async({page},testInfo)=>{
    const {panel}=await openProjectFiles(page,'zh-CN',width);
    await panel.getByRole('button',{name:'编辑 docs/first.md',exact:true}).click();
    const shell=panel.locator('.preview-shell:modal'),body=shell.locator('.workspace-editor');
    const tree=shell.getByRole('tree'),toggle=shell.getByRole('button',{name:'项目文件',exact:true});
    await expect(tree).toBeVisible();
    for(const shown of [true,false,true]){
      if((await toggle.getAttribute('aria-expanded')==='true')!==shown)await toggle.click();
      const rect=await body.boundingBox();
      expect(rect!.width).toBe(shown?shownWidth:1280);
      expect(rect!.x+rect!.width/2).toBe(width/2);
      if(shown){const sidebar=await tree.boundingBox();expect(sidebar!.x+sidebar!.width).toBeLessThan(rect!.x);}
    }
    if(width===1440){
      const divider=await shell.getByRole('separator',{name:'调整项目文件树宽度'}).boundingBox();
      const x=divider!.x+divider!.width/2,y=divider!.y+divider!.height/2;
      await page.mouse.move(x,y);await page.mouse.down();await page.mouse.move(x+120,y,{steps:4});
      await expect.poll(()=>body.evaluate(node=>node.getBoundingClientRect().width)).toBe(640);
      const rect=await body.boundingBox(),side=await shell.locator('.editor-tree-panel').boundingBox();
      expect(rect!.x).toBe(400);expect(width-rect!.x-rect!.width).toBe(400);
      expect(rect!.x-side!.x-side!.width).toBe(16);
      await page.mouse.up();
    }
    await page.screenshot({path:testInfo.outputPath('centered-editor-'+width+'.png')});
  });
}

test('only use the single-column file picker below the minimum side-by-side width',async({page})=>{
  const {panel}=await openProjectFiles(page,'en',760);
  await panel.getByRole('button',{name:'Edit docs/first.md',exact:true}).click();
  const shell=panel.locator('.preview-shell:modal'),tree=shell.getByRole('tree'),body=shell.locator('.workspace-editor');
  await expect(body).toBeVisible();
  await expect(tree).toBeVisible();
  await expect.poll(()=>body.evaluate(node=>node.clientWidth)).toBe(320);
  await page.setViewportSize({width:759,height:900});
  await expect(tree).toBeHidden();await expect.poll(()=>body.evaluate(node=>node.clientWidth)).toBe(711);
  await shell.getByRole('button',{name:'Project files',exact:true}).click();
  await expect(tree).toBeVisible();await expect(body).toBeHidden();
  await page.setViewportSize({width:760,height:900});
  await expect(tree).toBeVisible();await expect(body).toBeVisible();
  const rect=await body.boundingBox();expect(rect!.x+rect!.width/2).toBe(380);
});

test('the project-tree separator supports dragging, keyboard and reload',async({page},testInfo)=>{
  const {panel}=await openProjectFiles(page,'en',2560);
  const edit=panel.getByRole('button',{name:'Edit docs/first.md',exact:true});
  await edit.click();
  const shell=panel.locator('.preview-shell:modal'),treePanel=shell.locator('.editor-tree-panel');
  const separator=shell.getByRole('separator',{name:'Resize project files'});
  const input=shell.locator('.cm-content');
  await expect(input).toBeFocused();
  await expect(separator).toBeVisible();
  const treeWidth=()=>treePanel.evaluate(node=>node.getBoundingClientRect().width);
  const initial=await treeWidth(),handle=await separator.boundingBox();
  expect(initial).toBe(240);
  const x=handle!.x+handle!.width/2,y=handle!.y+handle!.height/2;
  await page.mouse.move(x,y);await page.mouse.down();await page.mouse.move(x+120,y,{steps:5});
  await expect.poll(treeWidth).toBe(360);
  const body=await shell.locator('.workspace-editor').boundingBox();
  expect(body!.width).toBe(1280);expect(body!.x).toBe(640);
  await page.mouse.up();
  await separator.press('ArrowRight');await expect.poll(treeWidth).toBeGreaterThan(360);
  await separator.press('ArrowLeft');await expect.poll(treeWidth).toBe(360);
  await expect(separator).toHaveAttribute('aria-valuenow','360');
  await page.screenshot({path:testInfo.outputPath('resized-tree-keyboard-focus.png')});
  await page.setViewportSize({width:390,height:900});await expect(separator).toBeHidden();
  await page.setViewportSize({width:2560,height:900});
  await expect.poll(treeWidth).toBe(360);
  await page.reload();await edit.click();await expect(input).toBeFocused();await expect.poll(treeWidth).toBe(360);
  await separator.press('Home');await expect.poll(treeWidth).toBe(180);
  await separator.press('End');
  const rightEdge=await treePanel.evaluate(node=>node.getBoundingClientRect().right);
  const narrowed=await shell.locator('.workspace-editor').boundingBox();
  expect(narrowed!.width).toBe(320);expect(narrowed!.x+160).toBe(1280);
  expect(rightEdge+16).toBe(narrowed!.x);
  await page.setViewportSize({width:1440,height:900});await expect.poll(treeWidth).toBe(520);
  await page.setViewportSize({width:2560,height:900});await expect.poll(treeWidth).toBe(1080);
});

test('loading the editor keeps focus on a separator already used from the keyboard',async({page},info)=>{
  const moduleReady=Promise.withResolvers<void>(),moduleRequested=Promise.withResolvers<void>();
  await page.route(/\/src\/web\/CodeEditor\.tsx(?:\?|$)|\/assets\/CodeEditor-[\w-]+\.js(?:\?|$)/,async route=>{
    moduleRequested.resolve();
    await moduleReady.promise;
    await route.continue();
  });
  try{
    const {panel}=await openProjectFiles(page,'en',2560);
    await panel.getByRole('button',{name:'Edit docs/first.md',exact:true}).click();
    await moduleRequested.promise;
    const shell=panel.locator('.preview-shell:modal'),input=shell.locator('.cm-content');
    const separator=shell.getByRole('separator',{name:'Resize project files'});
    await expect(shell.locator('.editor-reading-column').getByRole('status')).toHaveText('Opening editor…');
    await separator.press('ArrowRight');
    await expect(separator).toHaveAttribute('aria-valuenow','256');
    await expect(separator).toBeFocused();
    moduleReady.resolve();
    await expect(input).toBeVisible();
    await expect(separator).toBeFocused();
    await page.keyboard.press('Home');
    await expect(separator).toHaveAttribute('aria-valuenow','180');
    await page.screenshot({path:info.outputPath('separator-focus-after-editor-load.png')});
  }finally{moduleReady.resolve();}
});
