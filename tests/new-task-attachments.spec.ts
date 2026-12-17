import {expect,test} from '@playwright/test';
import {pickerDialog,pickerTrigger} from './fixtures/workspace-picker.mjs';

const model='fixture-model';
const uploadId='00000000-0000-0000-0000-000000000001';
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAARUlEQVRIiWNourmFJKTqkUMSYhi1wGM0iLaMpqKm0YyWM1pUNA320lSVRA1NJDpo1IKm0SDyGE1FDKMZ7eZoUZEz2EtTACrC0EzcOM+EAAAAAElFTkSuQmCC','base64');

for(const {id,width,locale,types,catalog} of [
  {id:'codex',width:1440,locale:'en',types:[]},
  {id:'codex',width:390,locale:'zh-CN',types:['image','text','file']},
  {id:'antigravity',width:390,locale:'zh-CN',types:['image','text'],catalog:'discovery'},
  {id:'antigravity',width:1440,locale:'en',types:['text'],catalog:'manual'},
])test(`${id} new task keyboard paste (${types.join(',')||'no conversation attachments'})${catalog?' with '+catalog+' catalog':''}`,async({page,context,baseURL},info)=>{
  const native=id==='codex',acceptsImage=native||types.includes('image');
  const models={state:'supported',...(catalog==='discovery'&&{discovery:true})};
  const operations={models,attachments:types.length?{state:'supported',types}:{state:'unsupported',reason:'not-declared'}};
  const catalogModes:Array<string|null>=[];
  const uploads:string[]=[];
  const errors:string[]=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.setViewportSize({width,height:900});
  await context.grantPermissions(['clipboard-read','clipboard-write'],{origin:baseURL});
  await page.addInitScript(({id,locale})=>{
    localStorage.setItem('codex-web.agent',id);
    localStorage.setItem('codex-web:locale:v1',locale);
    localStorage.setItem('codex-web:panels:v1',JSON.stringify({version:1,left:false,right:false}));
    window.EventSource=class extends EventTarget{close(){}} as unknown as typeof EventSource;
  },{id,locale});
  await page.route('**/api/**',async route=>{
    const request=route.request(),url=new URL(request.url()),path=url.pathname;
    if(path==='/api/auth/session')return route.fulfill({json:{authenticated:true,csrfToken:'fixture'}});
    if(path==='/api/agents')return route.fulfill({json:{agents:[{id,label:native?'Codex':'Antigravity',view:native?'native':'standard',available:true,conversation:true,
      operations:native?operations:{...operations,attachments:{state:'unknown',reason:'requires-session',types:['image','text']}}}]}});
    if(path==='/api/projects')return route.fulfill({json:{projects:[],workRoot:'C:/isolated'}});
    if(path==='/api/project-catalog')return route.fulfill({json:{state:'ready',projects:[],workspaces:[]}});
    if(path==='/api/models')return route.fulfill({json:{data:[{model,displayName:'Fixture',isDefault:true}]}});
    if(path===`/api/agents/${id}/models`){
      catalogModes.push(url.searchParams.get('mode'));
      return route.fulfill({json:{models:[{id:model,label:'Fixture',efforts:['low']}],defaultModel:model,defaultEffort:'low',operations}});
    }
    if(path==='/api/uploads'&&request.method()==='POST'){
      const body=request.postData()??'';
      uploads.push(body);
      return route.fulfill({json:{uploadId,kind:'image',name:'image.png',mime:'image/png',size:png.length}});
    }
    if(path==='/api/uploads/'+uploadId)return route.fulfill({contentType:'image/png',body:png});
    if(path==='/api/sessions'&&request.method()==='POST')return route.fulfill({status:400,json:{error:'Fixture captured first task'}});
    return route.fulfill({json:{data:[],nextCursor:null}});
  });

  await page.goto('/',{waitUntil:'domcontentloaded'});
  const prompt=page.locator('.home textarea'),start=page.locator('.home .primary');
  await expect(prompt).toBeVisible();
  if(catalog==='discovery')await expect.poll(()=>catalogModes).toEqual(['discovery']);
  await page.evaluate(()=>navigator.clipboard.writeText('Plain text from the clipboard'));
  await prompt.press('ControlOrMeta+V');
  await expect(prompt).toHaveValue('Plain text from the clipboard');
  if(catalog==='manual'){
    const trigger=pickerTrigger(page,'model');
    await expect(trigger).toBeEnabled();
    expect(catalogModes).toEqual([]);
    await trigger.click();
    const dialog=pickerDialog(page);
    await expect(dialog.locator(`[data-agent="${id}"][data-model="${model}"]`)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  }
  await expect(start).toBeEnabled();
  expect(uploads).toHaveLength(0);

  await page.evaluate(async base64=>{
    const blob=new Blob([Uint8Array.from(atob(base64),character=>character.charCodeAt(0))],{type:'image/png'});
    await navigator.clipboard.write([new ClipboardItem({'image/png':blob})]);
    document.addEventListener('paste',event=>{
      if(event.isTrusted)(event.target as HTMLElement).dataset.pasteTypes=Array.from(event.clipboardData?.files??[],file=>file.type).join(',');
    },{capture:true,once:true});
  },png.toString('base64'));
  await prompt.press('ControlOrMeta+V');
  await expect(prompt).toHaveAttribute('data-paste-types','image/png');
  await expect(prompt).toHaveValue('Plain text from the clipboard');
  await expect(prompt).toBeFocused();
  expect(await prompt.evaluate(element=>element.matches(':focus-visible'))).toBe(true);
  await page.screenshot({path:info.outputPath('after-keyboard-paste.png')});

  if(acceptsImage){
    const preview=page.locator('.home .attachments img');
    await expect(preview).toHaveAttribute('src','/api/uploads/'+uploadId);
    await expect.poll(()=>preview.evaluate(image=>(image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    expect(uploads).toHaveLength(1);
    expect(uploads[0]).toContain('Content-Type: image/png');
    expect(await start.evaluate(button=>{
      const options=(button as HTMLButtonElement).form!.querySelector('.home-turn-options')!;
      return button.getBoundingClientRect().top-options.getBoundingClientRect().bottom;
    })).toBeCloseTo(22,0);
    await page.screenshot({path:info.outputPath('ready-with-image.png')});
    const sending=page.waitForRequest(request=>new URL(request.url()).pathname==='/api/sessions'&&request.method()==='POST');
    await start.click();
    expect((await sending).postDataJSON()).toMatchObject({agentId:id,prompt:'Plain text from the clipboard',attachmentIds:[uploadId]});
  }else{
    await expect(page.getByRole('alert')).toContainText('This Agent cannot send');
    await expect(start).toBeDisabled();
    expect(uploads).toHaveLength(0);
    await page.getByRole('button',{name:/^Remove attachment /}).click();
    await expect(start).toBeEnabled();
  }
  if(catalog)expect(catalogModes).toEqual([catalog==='discovery'?'discovery':null]);
  expect(errors).toEqual([]);
});
