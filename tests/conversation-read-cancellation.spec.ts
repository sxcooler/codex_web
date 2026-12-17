import {expect,test,type Page} from '@playwright/test';
import {openWorkspaceModels} from './fixtures/workspace-picker.mjs';

const id='604ec6c0-9ad1-4a45-b4fc-c48154f38531',canonical='/conversations/'+id;
type Operation='timeline'|'native'|'models';
type Failure='hold'|'timeout'|'offline'|'401'|'503';
const classify=(url:URL):Operation|undefined=>{
  if(url.pathname==='/api'+canonical+'/timeline')return 'timeline';
  if(url.pathname==='/api/sessions/read-probe')return 'native';
  if(url.pathname.endsWith('/capabilities')&&url.searchParams.get('mode')==='discovery')return 'models';
};
const visibility=(page:Page,state:'visible'|'hidden')=>page.evaluate(value=>{
  Object.defineProperty(document,'visibilityState',{configurable:true,value});
  document.dispatchEvent(new Event('visibilitychange'));
},state);

async function fixture(page:Page,operation:Operation,failure:Failure='hold'){
  const errors:string[]=[],terminations:string[]=[],starts:string[]=[];
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  page.on('pageerror',error=>errors.push(error.name+' '+error.message));
  page.on('requestfailed',request=>{if(classify(new URL(request.url()))===operation)terminations.push(request.failure()?.errorText??'');});
  await page.addInitScript(()=>{
    localStorage.setItem('codex-web:locale:v1','en');
    (window as any).readProbe={rejections:[],aborted:[]};
    window.addEventListener('unhandledrejection',event=>(window as any).readProbe.rejections.push(String(event.reason)));
    window.EventSource=class extends EventTarget{close(){}} as unknown as typeof EventSource;
    const fetchPage=window.fetch.bind(window);
    window.fetch=(input,init)=>{
      const url=new URL(input instanceof Request?input.url:String(input),location.origin);
      init?.signal?.addEventListener('abort',()=>{
        (window as any).readProbe.aborted.push({path:url.pathname,mode:url.searchParams.get('mode'),reason:init.signal?.reason?.name});
      },{once:true});
      return fetchPage(input,init);
    };
  });
  let held=true;
  await page.route('**/api/**',async route=>{
    const url=new URL(route.request().url()),path=url.pathname;
    if(classify(url)===operation&&held){
      starts.push(path+url.search);
      if(failure==='offline')return route.abort('internetdisconnected');
      if(failure==='401'||failure==='503')return route.fulfill({status:Number(failure),json:{error:'Synthetic read failure '+failure}});
      await gate;
    }
    let json:unknown={};
    if(path==='/api/auth/session'||path==='/api/auth/renew')json={authenticated:true,conversationIdentity:true,csrfToken:'fixture'};
    else if(path==='/api/projects')json={workRoot:'C:/synthetic',projects:[]};
    else if(path==='/api/project-catalog')json={state:'ready',projects:[],workspaces:[]};
    else if(path==='/api/agents')json={agents:[{id:'codex',label:'Codex',view:'native',available:true,conversation:true},
      {id:'antigravity',label:'Antigravity',view:'standard',available:true,conversation:true}]};
    else if(path==='/api'+canonical)json={conversationId:id,source:'native',sourceId:'read-probe',agentId:'codex',legacyUrl:'/sessions/read-probe',conversationUrl:canonical,managed:true};
    else if(path.endsWith('/timeline'))json={conversationId:id,activeAgentId:'codex',managed:true,canSend:true,version:0,turns:[],bindings:[]};
    else if(path==='/api/sessions/read-probe')json={thread:{id:'read-probe',cwd:'C:/synthetic',name:'Read probe',turns:[]},epoch:'probe',revision:0,syncCursor:'probe:0',phase:'IDLE',activeTurnId:null,pending:[],history:{nextCursor:null}};
    else if(path==='/api/sessions'||path==='/api/models')json={data:[],nextCursor:null};
    else if(path==='/api/permission-modes')json={modes:[],current:'ask'};
    else if(path.endsWith('/capabilities'))json={models:[],permissions:[]};
    await route.fulfill({json});
  });
  return {errors,starts,terminations,release:()=>{held=false;release();}};
}

for(const operation of ['timeline','native','models'] as const)test(operation+' owner cancels reads on tab hide and route exit',async({page},info)=>{
  const probe=await fixture(page,operation);
  const aborted=()=>page.evaluate(({operation,id})=>(window as any).readProbe.aborted.filter((entry:any)=>{
    if(entry.reason!=='AbortError')return false;
    if(operation==='timeline')return entry.path==='/api/conversations/'+id+'/timeline';
    if(operation==='native')return entry.path==='/api/sessions/read-probe';
    return entry.mode==='discovery';
  }).length,{operation,id});
  try{
    // The native composer can render before the timeline enables cross-agent discovery.
    const ready=operation==='models'?page.waitForResponse(response=>{
      const url=new URL(response.url());
      return url.pathname==='/api'+canonical+'/capabilities'&&url.searchParams.get('mode')==='controls';
    }):undefined;
    await page.goto(canonical);
    if(ready){
      expect((await ready).ok()).toBe(true);
      expect(probe.starts).toHaveLength(0);
    }
    for(let i=0;i<10;i++){
      if(operation==='models')await openWorkspaceModels(page);
      await expect.poll(()=>probe.starts.length).toBeGreaterThan(i);
      await visibility(page,'hidden');
      await expect.poll(aborted).toBeGreaterThan(i);
      if(operation==='models')await page.keyboard.press('Escape');
      await visibility(page,'visible');
    }
    if(operation==='models')await openWorkspaceModels(page);
    await expect.poll(()=>probe.starts.length).toBeGreaterThan(10);
    await page.evaluate(()=>{history.pushState({},'','/conversations/70000000-0000-4421-8421-000000000001');window.dispatchEvent(new PopStateEvent('popstate'));});
    await expect.poll(aborted).toBeGreaterThan(10);
    probe.release();
    await page.evaluate(()=>new Promise(resolve=>setTimeout(resolve,50)));
    const rejections=await page.evaluate(()=>(window as any).readProbe.rejections),ownerAborts=await aborted();
    await info.attach('read-cancellations',{body:JSON.stringify({operation,starts:probe.starts.length,ownerAborts,terminations:probe.terminations,rejections,pageErrors:probe.errors}),contentType:'application/json'});
    expect(ownerAborts).toBe(11);
    expect(probe.starts).toHaveLength(11);
    expect(rejections).toEqual([]);
    expect(probe.errors).toEqual([]);
  }finally{probe.release();}
});

for(const failure of ['503','offline','401','timeout'] as const)test('an uncancelled native read surfaces '+failure,async({page})=>{
  test.setTimeout(60_000);
  const probe=await fixture(page,'native',failure);
  try{
    await page.goto(canonical);
    await expect.poll(()=>probe.starts.length).toBeGreaterThan(0);
    if(failure==='401')await expect(page.locator('input[type=password]')).toBeVisible();
    else {
      const message=failure==='503'?'Synthetic read failure 503':failure==='offline'?'Cannot connect to the server':'The read timed out';
      await expect(page.getByText(message,{exact:false}).first()).toBeVisible({timeout:40_000});
    }
    expect(await page.evaluate(()=>(window as any).readProbe.rejections)).toEqual([]);
    expect(probe.errors).toEqual([]);
  }finally{probe.release();}
});
