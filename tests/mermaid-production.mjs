// Run after npm run build. Optional argument: a real Markdown file to preview.
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,mkdir,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {chromium} from 'playwright';
import {buildServer} from '../src/server/app.ts';
import {initializeAuth} from '../src/server/auth.ts';

const controls={
 'zh-CN':{zoom:'放大',reset:'重置视图',open:'全屏查看',close:'退出全屏',source:'源码',graph:'图形'},
 en:{zoom:'Zoom in',reset:'Reset view',open:'View fullscreen',close:'Exit fullscreen',source:'Source',graph:'Diagram'},
};

async function checkDiagramLayout(diagram,labels){
 const stage=diagram.getByRole('application');
 const frame=await stage.locator('..').boundingBox(),drawing=await stage.boundingBox();
 const zoom=await diagram.getByRole('button',{name:labels.zoom,exact:true}).boundingBox();
 assert.ok(Math.abs(frame.width-drawing.width)<=2,`Drawing area ${drawing.width}px wide in a ${frame.width}px viewport`);
 assert.ok(zoom.y>=drawing.y+drawing.height-1,'Zoom controls must sit below the drawing area');
 const center=await stage.locator('[role="img"] > svg').evaluate(svg=>{
  const {x,y,width,height}=svg.viewBox.baseVal;
  const point=new DOMPoint(x+width/2,y+height/2).matrixTransform(svg.getScreenCTM());
  return {x:point.x,y:point.y};
 });
 assert.ok(Math.abs(center.x-drawing.x-drawing.width/2)<=2&&Math.abs(center.y-drawing.y-drawing.height/2)<=2,'Diagram must be centered in its drawing area');
}

async function checkInlineHeight(diagram,area){
 const available=(await area.boundingBox()).height,preview=(await diagram.boundingBox()).height;
 assert.ok(Math.abs(preview-Math.max(180,available-24))<=1,`Inline diagram is ${preview}px in a ${available}px reading area`);
 const stage=diagram.getByRole('application'),svg=await stage.locator('[role="img"] > svg').boundingBox();
 assert.ok(Math.abs(svg.height-(await stage.boundingBox()).height)<=2,'Inline SVG must fill the drawing height');
}

async function touchDrag(page,x,y,dx,dy){
 const cdp=await page.context().newCDPSession(page);
 try{
  await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y,id:1}]});await page.waitForTimeout(50);
  for(let step=1;step<=5;step++){
   await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:x+dx*step/5,y:y+dy*step/5,id:1}]});
   await page.waitForTimeout(30);
  }
  await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});await page.waitForTimeout(200);
 }finally{await cdp.detach();}
}

const text=process.argv[2]?await readFile(process.argv[2],'utf8'):'# 流程\n\n```mermaid\nflowchart TD\n A[预检与定位] --> B{可信阶段证据}\n B -->|继续| C[清怪与探索]\n C --> B\n B -->|完成| D[释放并结束]\n```';
const artifacts=resolve(process.env.MERMAID_TEST_ARTIFACTS??'.local/mermaid-qa');
const specPath='docs/superpowers/specs/2026-11-28-agent-harness-platform-design.md';
const spec=await readFile(specPath,'utf8');
const instructions=await readFile('AGENTS.md','utf8');
await mkdir(artifacts,{recursive:true});
const dataDir=await mkdtemp(join(artifacts,'server-'));
const port=Number(process.env.MERMAID_TEST_PORT??3199),origin=`http://127.0.0.1:${port}`;

async function openSessionPage(browser,viewport,files,{locale='zh-CN',wide=false,message=''}={}){
  const page=await browser.newPage({viewport,locale:locale==='en'?'en-US':locale,isMobile:viewport.width<600,hasTouch:viewport.width<600}),errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  page.on('console',message=>{if(message.type()==='error')errors.push(message.text());});
  await page.addInitScript(({locale,wide})=>{
   window.cspViolations=[];addEventListener('securitypolicyviolation',event=>window.cspViolations.push(event.violatedDirective));
   window.EventSource=class extends EventTarget{constructor(){super();queueMicrotask(()=>this.dispatchEvent(new Event('ready')))}close(){}};
   localStorage.setItem('codex-web:locale:v1',locale);
   localStorage.setItem('codex-web:panels:v1',JSON.stringify({version:1,left:wide,right:wide}));
   if(wide)localStorage.setItem('codex-web:layout:v1',JSON.stringify({version:1,left:0.18,center:0.515,right:0.305}));
  },{locale,wide});
  const id='mermaid-csp',links=Object.entries(files).map(([path,{label}])=>`[${label}](${path})`).join('\n\n');
  const snapshot={project:{id:'project',name:'Fixture project',path:'/example/project'},thread:{id,name:'Mermaid 样式验证',cwd:'/example/project',turns:[{id:'turn',status:'completed',items:[{id:'answer',type:'agentMessage',text:links+'\n\n'+message}]}]},phase:'IDLE',pending:[]};
  await page.route('**/api/**',route=>{
   const url=new URL(route.request().url()),p=url.pathname;let value={};
   if(p==='/api/auth/session')value={authenticated:true,csrfToken:'test'};
   else if(p==='/api/projects')value={projects:[snapshot.project]};
   else if(p==='/api/project-catalog')value={state:'ready',projects:[],workspaces:[]};
   else if(p==='/api/sessions')value={data:[snapshot.thread]};
   else if(p==='/api/sessions/'+id)value=snapshot;
   else if(p.endsWith('/files/entry'))value={path:url.searchParams.get('path'),type:'file'};
   else if(p.endsWith('/files/content'))value={text:files[url.searchParams.get('path')]?.text};
   else if(p.endsWith('/files'))value={files:Object.keys(files).map(path=>({path,type:'file'}))};
   else if(p==='/api/models')value={data:[{id:'fixture',model:'fixture',displayName:'Fixture',isDefault:true,defaultReasoningEffort:'medium',supportedReasoningEfforts:[{reasoningEffort:'medium'}]}]};
   else if(p==='/api/last-task-settings')value={revision:0,lastUsed:null};
   else if(p.startsWith('/api/permission-modes'))value={modes:[],current:'ask'};
   return route.fulfill({json:value});
  });
  const response=await page.goto(origin+'/sessions/'+id);
  assert.match(response.headers()['content-security-policy'],/script-src 'self';/);
  return {page,errors};
}

async function checkPageWhileRendering(browser,name,comparisonDuration=0){
 const plain=comparisonDuration>0;
 const {page,errors}=await openSessionPage(browser,{width:2560,height:1350},{
  'AGENTS.md':{label:'AGENTS.md',text:instructions},
  [specPath]:{label:'平台规格',text:plain?spec.replace(/^~~~mermaid\s*$/m,'~~~text'):spec},
 },{wide:true});
 try{
  await page.getByRole('link',{name:'AGENTS.md'}).click();
  const right=page.locator('#right-sidebar'),pane=right.locator('.preview-content');
  await pane.getByRole('heading',{name:'协作规则'}).waitFor();
  const fold=right.getByRole('button',{name:/文件列表/});
  if(await fold.getAttribute('aria-expanded')==='true')await fold.click();
  assert.equal(await fold.getAttribute('aria-expanded'),'false');
  const scrollbar=await page.evaluate(()=>{
   const probe=document.createElement('div');
   Object.assign(probe.style,{width:'100px',height:'100px',overflow:'scroll',position:'absolute'});
   document.body.append(probe);
   const width=probe.offsetWidth-probe.clientWidth;
   probe.remove();
   return width;
  });
  assert.ok(scrollbar>0,'Width-consuming scrollbars are required for this regression');
  await page.screenshot({path:join(artifacts,`${name}-agents.png`)});
  await page.getByRole('link',{name:'平台规格'}).click();
  const anchor=pane.getByRole('heading',{name:'2. 分层、进程与所有权'});
  await anchor.evaluate(heading=>{
   const preview=heading.closest('.preview-content');
   const center=document.querySelector('.session-main');
   const right=document.querySelector('#right-sidebar');
   const frames=[];
   const hostSelector='.mermaid-measure, div[id^="dmermaid-"]';
   let started=0;
   const observer=new MutationObserver(records=>{
    for(const record of records)for(const node of record.addedNodes)if(node instanceof Element&&node.matches(hostSelector))started++;
   });
   observer.observe(document.body,{childList:true});
   window.diagramFrames=frames;
   window.stopDiagramCapture=()=>{observer.disconnect();cancelAnimationFrame(window.diagramFrame);return {frames,started};};
   preview.scrollTop+=heading.getBoundingClientRect().top-preview.getBoundingClientRect().top-26;
   const frame=time=>{
    frames.push({time,root:document.documentElement.clientWidth,height:document.documentElement.scrollHeight,
     center:center.getBoundingClientRect().width,right:right.getBoundingClientRect().left,
     anchor:heading.getBoundingClientRect().top,scroll:preview.scrollTop,
     measuring:document.querySelectorAll('div[id^="dmermaid-"] > svg').length});
    window.diagramFrame=requestAnimationFrame(frame);
   };
   frame(performance.now());
  });
  const svg=pane.locator('.mermaid-preview [aria-label="Mermaid chart"] svg');
  if(plain){
   await pane.getByText('flowchart TB',{exact:false}).first().waitFor();
   await page.waitForFunction(duration=>window.diagramFrames.at(-1).time-window.diagramFrames[0].time>=duration,comparisonDuration);
  }
  else await svg.waitFor({state:'visible',timeout:30000});
  const {frames,started}=await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(window.stopDiagramCapture())))));
  await writeFile(join(artifacts,`${name}-frames.json`),JSON.stringify({scrollbar,started,frames},null,2));
  await page.screenshot({path:join(artifacts,`${name}-finished.png`)});
  assert.equal(await svg.count(),plain?0:1);
  assert.equal(started,plain?0:1,'The captured interval must include the measurement host lifecycle');
  assert.equal(await page.locator('body > .mermaid-measure, body > div[id^="dmermaid-"]').count(),0);
  assert.equal(frames[0].root,2560);
  assert.ok(Math.abs((await right.boundingBox()).width/2560-0.305)<0.01);
  assert.deepEqual(errors,[]);
  return frames;
 }finally{await page.close();}
}

let app,browser;
try{
 await initializeAuth(dataDir,'mermaid-test-password');
 app=await buildServer({dataDir,origin,distDir:resolve(process.env.MERMAID_TEST_DIST??'dist')});await app.listen({host:'127.0.0.1',port});
 browser=await chromium.launch({channel:'chrome',headless:true,ignoreDefaultArgs:['--hide-scrollbars'],args:['--disable-features=OverlayScrollbar,FluentOverlayScrollbar']});
 for(const [width,height,locale] of [[1440,900,'zh-CN'],[1440,900,'en'],[390,844,'zh-CN'],[390,844,'en']]){
  const labels=controls[locale],prefix=`${width}-${locale}`;
  const {page,errors}=await openSessionPage(browser,{width,height},{'docs/diagram.md':{text,label:'打开测试文档'}},{locale,
   message:'```mermaid\nflowchart TD\n A[Chat] --> C[Input]\n B[Script] --> D[Local API]\n C --> E[Merge]\n D --> E\n E --> F[Controller]\n F --> G[Game]\n```',
  });
  const chat=page.locator('.session-main .mermaid-preview'),chatStage=chat.getByRole('application');
  const chatExpand=chat.getByRole('button',{name:labels.open,exact:true});
  await chatStage.locator('svg .node text').first().waitFor();
  const timeline=page.locator('.timeline-viewport');
  await checkInlineHeight(chat,timeline);
  await page.setViewportSize({width,height:height-120});
  await checkInlineHeight(chat,timeline);
  await page.setViewportSize({width,height});
  assert.match(await page.title(),/Codex/);
  assert.equal(await page.locator('vite-error-overlay').count(),0);
  await chat.getByRole('button',{name:labels.source,exact:true}).click();
  assert.match(await chat.locator('.mermaid-source').textContent(),/Chat/);
  await chat.getByRole('button',{name:labels.graph,exact:true}).click();
  const transform=await chatStage.evaluate(el=>el.style.transform);
  await chat.getByRole('button',{name:labels.zoom,exact:true}).click();
  assert.notEqual(await chatStage.evaluate(el=>el.style.transform),transform);
  await chat.getByRole('button',{name:labels.reset,exact:true}).click();
  assert.equal(await chatStage.evaluate(el=>el.style.transform),transform);
  await chat.locator('.mermaid-toolbar button').nth(2).focus();
  await page.keyboard.press('Tab');
  assert.ok(await chatExpand.evaluate(el=>el===document.activeElement&&el.matches(':focus-visible')),'The diagram fullscreen button must show keyboard focus');
  await chat.screenshot({path:join(artifacts,`${prefix}-chat-focus.png`)});
  await page.keyboard.press('Enter');
  await page.getByRole('dialog',{name:labels.open}).locator('svg .node text').first().waitFor({state:'visible'});
  await page.screenshot({path:join(artifacts,`${prefix}-chat-fullscreen.png`)});
  await page.keyboard.press('Escape');
  await chatExpand.waitFor();
  assert.ok(await chatExpand.evaluate(el=>el===document.activeElement),'Escape must restore focus to the chat diagram');
  await page.getByRole('link',{name:'打开测试文档'}).click();
  const diagrams=page.locator('#right-sidebar .mermaid-preview');await diagrams.first().waitFor();
  for(let i=0;i<await diagrams.count();i++){
   const diagram=diagrams.nth(i);
   await diagram.evaluate(element=>{
    window.diagramHeights=[element.getBoundingClientRect().height];
    window.diagramResizeObserver=new ResizeObserver(()=>window.diagramHeights.push(element.getBoundingClientRect().height));
    window.diagramResizeObserver.observe(element);
   });
   await diagram.scrollIntoViewIfNeeded();
   const svg=diagram.locator('[aria-label="Mermaid chart"] svg');await svg.waitFor({state:'visible',timeout:30000});
   await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
   await checkDiagramLayout(diagram,labels);
   const heights=await page.evaluate(()=>{window.diagramResizeObserver.disconnect();return window.diagramHeights;});
   assert.ok(Math.max(...heights)-Math.min(...heights)<=1,`Diagram loading shifted layout: ${heights.join(' -> ')}`);
   const documentPreview=page.locator('#right-sidebar .preview-shell'),readingArea=documentPreview.locator('.preview-content');
   const documentExpand=documentPreview.locator('.preview-expand');
   await checkInlineHeight(diagram,readingArea);
   const openFileList=page.locator('#right-sidebar .panel-sections > .panel-list-section > .panel-section-toggle[aria-expanded="true"]:visible');
   if(width>=600&&await openFileList.count()){
    await openFileList.click();
    await checkInlineHeight(diagram,readingArea);
    await diagram.scrollIntoViewIfNeeded();
   }
   await page.screenshot({path:join(artifacts,`${prefix}-${i}-sidebar.png`)});
   await documentExpand.focus();
   await page.keyboard.press('Enter');
   await page.locator('.preview-shell:modal').waitFor();
   assert.equal(await diagram.locator('dialog:modal').count(),0);
   await diagram.scrollIntoViewIfNeeded();
   await checkInlineHeight(diagram,readingArea);
   await checkDiagramLayout(diagram,labels);
   await page.screenshot({path:join(artifacts,`${prefix}-${i}-document-fullscreen.png`)});
   await page.keyboard.press('Escape');
   assert.equal(await documentExpand.getAttribute('aria-expanded'),'false');
   await checkInlineHeight(diagram,readingArea);
   const styles=await svg.evaluate(element=>({
    nodes:[...element.querySelectorAll('.node rect,.node polygon')].map(n=>getComputedStyle(n).fill),
    labels:[...element.querySelectorAll('.node text')].map(n=>getComputedStyle(n).fill),
    edges:[...element.querySelectorAll('.flowchart-link')].map(n=>({fill:getComputedStyle(n).fill,stroke:getComputedStyle(n).stroke})),
   }));
   assert.ok(styles.nodes.length&&styles.labels.length&&styles.edges.length,'Missing flowchart elements');
   assert.ok(styles.nodes.every(c=>c!=='rgb(0, 0, 0)'),JSON.stringify(styles));
   assert.ok(styles.labels.every(c=>c!=='rgb(0, 0, 0)'),JSON.stringify(styles));
   assert.ok(styles.edges.every(c=>c.fill==='none'&&c.stroke!=='rgb(0, 0, 0)'&&c.stroke!=='none'),JSON.stringify(styles));
   const bounds=await diagram.boundingBox(),zoomBounds=await diagram.getByRole('button',{name:labels.zoom,exact:true}).boundingBox();
   assert.ok(zoomBounds.y+zoomBounds.height<=bounds.y+bounds.height,'Zoom controls were clipped by the preview');
   await diagram.getByRole('button',{name:labels.zoom,exact:true}).click();
   await diagram.getByRole('button',{name:labels.reset,exact:true}).click();
   if(width<600){
    const stage=diagram.getByRole('application'),pane=page.locator('#right-sidebar .preview-content');
    await stage.scrollIntoViewIfNeeded();
    const box=await stage.boundingBox(),paneBox=await pane.boundingBox(),before=await pane.evaluate(el=>el.scrollTop);
    const original=await stage.evaluate(el=>el.style.transform);
    const y=(Math.max(box.y,paneBox.y)+Math.min(box.y+box.height,paneBox.y+paneBox.height))/2;
    await touchDrag(page,box.x+box.width/2,y,0,-80);
    assert.ok(await pane.evaluate(el=>el.scrollTop)>before,'Inline touch gesture did not scroll the document');
    assert.equal(await stage.evaluate(el=>el.style.transform),original,'Inline touch gesture incorrectly panned the diagram');
    if(await openFileList.count())await openFileList.click();
   }
   await diagram.getByRole('button',{name:labels.open,exact:true}).click();
   const fullscreen=page.getByRole('dialog',{name:labels.open});
   await fullscreen.locator('svg .node text').first().waitFor({state:'visible'});
   await checkDiagramLayout(diagram,labels);
   if(width<600){
    const stage=fullscreen.getByRole('application');
    const original=await stage.evaluate(el=>el.style.transform),box=await stage.boundingBox();
    await touchDrag(page,box.x+box.width/2,box.y+box.height/2,50,60);
    assert.notEqual(await stage.evaluate(el=>el.style.transform),original,'Fullscreen touch drag did not pan the diagram');
    await fullscreen.getByRole('button',{name:labels.reset,exact:true}).click();
    assert.equal(await stage.evaluate(el=>el.style.transform),original,'Reset did not restore fullscreen pan');
    await page.waitForTimeout(200); // Let the renderer's 150ms transform transition finish before the screenshot.
   }
   await page.screenshot({path:join(artifacts,`${prefix}-${i}-fullscreen.png`)});
   await page.getByRole('button',{name:labels.close,exact:true}).click();
   await diagram.screenshot({path:join(artifacts,`${prefix}-${i}.png`)});
  }
  assert.deepEqual(await page.evaluate(()=>window.cspViolations),[],'Production CSP blocked diagram styling');
  assert.deepEqual(errors,[]);
  // Allowing generated CSS must never authorize inline script execution.
  await page.evaluate(()=>{const s=document.createElement('script');s.textContent='window.inlineScriptExecuted=true';document.body.append(s)});
  assert.equal(await page.evaluate(()=>window.inlineScriptExecuted),undefined);
  console.log(`${prefix}: PASS (${await diagrams.count()} file diagrams and one chat diagram, stable loading height, real server CSP, dark colors, fullscreen keyboard focus${width<600?', touch pan/reset and inline scroll':''}, inline scripts blocked)`);
  await page.close();
 }
 const first=await checkPageWhileRendering(browser,'2560-mermaid-1');
 const second=await checkPageWhileRendering(browser,'2560-mermaid-2');
 const duration=Math.max(first.at(-1).time-first[0].time,second.at(-1).time-second[0].time);
 const runs=[first,second,await checkPageWhileRendering(browser,'2560-text',duration)];
 for(const [index,frames] of runs.entries()){
  const baseline=frames[0];
  assert.ok(frames.length>2,`Run ${index+1} did not sample enough frames`);
  for(const {root,height,center,right,anchor,scroll} of frames){
   assert.equal(root,baseline.root,`Run ${index+1} narrowed the root during diagram rendering`);
   assert.equal(height,baseline.height,`Run ${index+1} changed the document scroll height`);
   assert.ok(Math.abs(center-baseline.center)<=1&&Math.abs(right-baseline.right)<=1,`Run ${index+1} shifted the pane layout`);
   assert.ok(Math.abs(anchor-baseline.anchor)<=1&&Math.abs(scroll-baseline.scroll)<=1,`Run ${index+1} moved the reading anchor`);
  }
 }
 console.log('2560: PASS (two Mermaid renders and a plain-text control with width-consuming scrollbars)');
}finally{await browser?.close();await app?.close();assert.ok(resolve(dataDir).startsWith(join(artifacts,'server-')));await rm(dataDir,{recursive:true,force:true});}
