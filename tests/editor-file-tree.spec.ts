import {test,expect,type Page} from '@playwright/test';

const projectId='a'.repeat(24),workRoot='C:/work',projectRoot=workRoot+'/repo';
const directories:Record<string,[string,string][]>={
  '':[['docs','directory'],['src','directory']],
  docs:[['docs/notes','directory'],['docs/first.md','file']],
  'docs/notes':[['docs/notes/checklist.md','file']],
  src:[['src/second.ts','file'],['src/blocked.bin','file'],['src/slow.ts','file']],
};

async function openProjectFiles(page:Page,locale:string,width:number){
  const reads:string[]=[],opened:string[]=[],errors:string[]=[],writes:unknown[]=[];
  let srcReads=0;
  const releaseSlow:(()=>void)[]=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.setViewportSize({width,height:900});
  await page.addInitScript(({locale,projectId,projectRoot})=>{
    localStorage.setItem('codex-web:locale:v1',locale);
    localStorage.setItem('codex.project-panel.files-project:'+projectId+':'+projectRoot.toLowerCase(),JSON.stringify({tab:'files',files:{directory:'docs'}}));
  },{locale,projectId,projectRoot});
  await page.route('**/api/**',async route=>{
    const url=new URL(route.request().url()),path=url.pathname;
    let data:object={};
    if(path==='/api/auth/session')data={authenticated:true,csrfToken:'test'};
    else if(path==='/api/projects')data={projects:[{id:projectId,name:'repo',path:projectRoot}],workRoot};
    else if(path==='/api/project-catalog')data={state:'ready',projects:[],workspaces:[{workspaceId:projectId,path:projectRoot,directoryName:'repo',status:'syncing',nativeProjectId:null}]};
    else if(path==='/api/sessions')data={data:[],nextCursor:null};
    else if(path==='/api/models')data={data:[]};
    else if(path.endsWith('/files')){
      const dir=url.searchParams.get('directory')??'';
      reads.push(dir);
      if(dir==='src'&&++srcReads===1)return route.fulfill({status:503,json:{error:'Fixture listing failure'}});
      data={files:(directories[dir]??[]).map(([path,type])=>({path,type}))};
    }else if(path.endsWith('/files/edit')){
      const path=url.searchParams.get('path')!;
      opened.push(path);
      if(path==='src/blocked.bin')return route.fulfill({status:415,json:{code:'FILE_READ_ONLY'}});
      if(path==='src/slow.ts')await new Promise<void>(resolve=>{releaseSlow.push(resolve);});
      data={path,workspaceId:projectId,text:'Base '+path,version:'a'.repeat(64)};
    }else if(path.endsWith('/files/save')){
      writes.push(route.request().postDataJSON());
      data={version:'b'.repeat(64)};
    }else if(path.endsWith('/files/content')){
      const path=url.searchParams.get('path')!;
      data={path,text:'Base '+path,binary:false};
    }
    return route.fulfill({json:data}).catch(error=>{if(url.searchParams.get('path')!=='src/slow.ts')throw error;});
  });

  await page.goto('/?project='+projectId);
  const toggle=page.locator('[data-panel-toggle="right"]');
  await expect(toggle).toBeEnabled();
  if(await toggle.getAttribute('aria-expanded')!=='true')await toggle.click();
  const panel=page.locator('#right-sidebar');
  return {reads,opened,errors,writes,releaseSlow,toggle,panel};
}

for(const [locale,width] of [['en',1440],['zh-CN',2560],['en',390],['zh-CN',390]] as const){
  test(`editor tree keeps its own location at ${width} in ${locale}`,async({page})=>{
    const zh=locale==='zh-CN',label=(en:string,cn:string)=>zh?cn:en;
    const {reads,opened,errors,writes,releaseSlow,toggle,panel}=await openProjectFiles(page,locale,width);
    const inlineDirectory=panel.locator('.directory-path');
    await expect(inlineDirectory).toHaveText('docs');
    const directoryList=panel.locator('.directory-list');
    const previousScroll=width===1440?await directoryList.evaluate(element=>{
      // Resize the list to force a scroll while keeping the clicked file visible.
      element.style.maxHeight='36px';
      element.scrollTop=element.scrollHeight;
      return element.scrollTop;
    }):null;
    if(previousScroll!==null)expect(previousScroll).toBeGreaterThan(0);
    await panel.getByRole('button',{name:label('Edit docs/first.md','编辑 docs/first.md'),exact:true}).click();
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
      expect(reads).toEqual(['docs']);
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
    expect(reads.filter(dir=>dir==='')).toHaveLength(1);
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
    expect(reads.filter(dir=>dir==='src')).toHaveLength(2);
    expect(reads.filter(dir=>dir==='docs/notes')).toHaveLength(1);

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
    await expect(input).toBeVisible();
    await expect(inlineDirectory).toHaveText('docs');
    if(previousScroll!==null)await expect.poll(()=>directoryList.evaluate(element=>element.scrollTop)).toBe(previousScroll);
    const expand=panel.locator('.preview-expand');
    await expect(expand).toBeFocused();
    await toggle.click();
    await expect(panel).toBeHidden();
    await toggle.click();
    await expect(input).toBeVisible();
    await expect(fullscreen).toHaveCount(0);
    await expand.press('Enter');
    await expect(fullscreen).toBeVisible();
    if(width===390)await treeToggle.click();
    await first.press('Enter');
    await expect(input).toHaveText('Base docs/first.md');
    await page.keyboard.press('Escape');
    await expect(fullscreen).toHaveCount(0);
    await panel.getByRole('button',{name:label('Edit docs/first.md','编辑 docs/first.md'),exact:true}).click();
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

for(const width of [2560,390]){
  test('leaving fullscreen with the tree open restores the same editor at '+width,async({page},testInfo)=>{
    const {panel}=await openProjectFiles(page,'en',width);
    await panel.getByRole('button',{name:'Edit docs/first.md',exact:true}).click();
    const shell=panel.locator('.preview-shell'),input=shell.locator('.cm-content');
    await expect(input).toBeFocused();
    const original=await input.elementHandle();
    await input.press('End');
    await page.keyboard.insertText('\n'+Array.from({length:150},(_,i)=>'line '+i).join('\n')+'\nkeepHERE');
    await input.press('End');
    for(let i=0;i<4;i++)await input.press('ArrowLeft');
    const scroller=shell.locator('.cm-scroller');
    await shell.locator('.preview-expand').focus();
    await scroller.evaluate(async node=>{
      await new Promise<void>(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done())));
      node.scrollTop=650;
    });
    await expect.poll(()=>scroller.evaluate(node=>node.scrollTop)).toBe(650);
    const treeToggle=shell.getByRole('button',{name:'Project files',exact:true}),tree=shell.getByRole('tree');
    if(await treeToggle.getAttribute('aria-expanded')==='true')await treeToggle.click();
    await treeToggle.click();await expect(tree).toBeVisible();
    await shell.locator('.preview-expand').click();
    await expect(shell).not.toHaveAttribute('aria-modal','true');
    await expect(input,'inline editing must be visible after using the fullscreen tree toggle').toBeVisible();
    await expect(shell.getByRole('status').filter({hasText:'Unsaved'})).toBeVisible();
    expect(await input.evaluate((el,original)=>el===original,original)).toBe(true);
    await expect.poll(()=>scroller.evaluate(node=>node.scrollTop)).toBeCloseTo(650,0);
    await page.screenshot({path:testInfo.outputPath('inline-editor-after-tree.png')});
    await input.focus();await page.keyboard.insertText('!');
    await expect(input).toContainText('keep!HERE');
    await original!.dispose();
  });
}

test('reopening the drawer keeps focus when the user already chose the editor fullscreen button',async({page})=>{
  const {panel,toggle}=await openProjectFiles(page,'en',390);
  await panel.getByRole('button',{name:'Edit docs/first.md',exact:true}).click();
  await expect(panel.locator('.cm-content')).toBeFocused();
  const expand=panel.locator('.preview-expand');
  await expand.click();await expect(expand).toHaveAttribute('aria-expanded','false');
  await toggle.click();await expect(panel).toBeHidden();
  await page.evaluate(()=>{
    const root=document.querySelector('[data-drawer]')!;
    const observer=new MutationObserver(()=>{
      if(root.getAttribute('data-drawer')!=='right')return;
      observer.disconnect();root.querySelector<HTMLElement>('#right-sidebar .preview-expand')!.focus();
    });
    observer.observe(root,{attributes:true,attributeFilter:['data-drawer']});
  });
  await toggle.click();
  await page.evaluate(()=>new Promise<void>(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));
  await expect(expand).toBeFocused();
  await page.keyboard.press('Enter');await expect(expand).toHaveAttribute('aria-expanded','true');
});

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
  const expand=panel.locator('.preview-expand');
  await expect(expand).toBeVisible();
  if(await expand.getAttribute('aria-expanded')!=='true')await expand.click();
  await expect.poll(treeWidth).toBe(360);
  await page.reload();await edit.click();await expect.poll(treeWidth).toBe(360);
  await separator.press('Home');await expect.poll(treeWidth).toBe(180);
  await separator.press('End');
  const rightEdge=await treePanel.evaluate(node=>node.getBoundingClientRect().right);
  const narrowed=await shell.locator('.workspace-editor').boundingBox();
  expect(narrowed!.width).toBe(320);expect(narrowed!.x+160).toBe(1280);
  expect(rightEdge+16).toBe(narrowed!.x);
  await page.setViewportSize({width:1440,height:900});await expect.poll(treeWidth).toBe(520);
  await page.setViewportSize({width:2560,height:900});await expect.poll(treeWidth).toBe(1080);
});
