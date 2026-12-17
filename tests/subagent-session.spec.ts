import {nativeAgent} from './fixtures/native-agent.ts';
import {test,expect} from '@playwright/test';
import {eventHeartbeatMs} from '../src/server/event-stream.ts';

test('old subagent notification links show an explanation without opening a conversation',async({page})=>{
  const requests:string[]=[],errors:string[]=[];let authenticated=true;
  await page.addInitScript(heartbeatMs=>{
    (window as any).viewerVisible=true;(window as any).sharedSources=[];Object.defineProperty(document,'visibilityState',{get:()=>(window as any).viewerVisible?'visible':'hidden'});
    window.EventSource=class extends EventTarget{
      static CLOSED=2;readyState=1;closed=false;
      private heartbeat:number;
      constructor(readonly url:string){
        super();(window as any).sharedSources.push(this);
        queueMicrotask(()=>this.dispatchEvent(new Event('ready')));
        this.heartbeat=window.setInterval(()=>this.dispatchEvent(new MessageEvent('ping',{data:'{}'})),heartbeatMs);
      }
      close(){this.closed=true;this.readyState=2;window.clearInterval(this.heartbeat);}
    } as any;
  },eventHeartbeatMs);
  page.on('pageerror',error=>errors.push(error.message));
  await page.route('**/api/**',async route=>{
    const path=new URL(route.request().url()).pathname;requests.push(path);let data:any={};
    if(path==='/api/auth/session')data={authenticated,csrfToken:'test'};
    else if(path==='/api/agents')data={agents:[nativeAgent]};
    else if(path==='/api/projects')data={projects:[]};
    else if(path==='/api/sessions')data={data:[{id:'parent',name:'主会话'}],nextCursor:null};
    else if(path==='/api/sessions/child')return route.fulfill({status:404,json:{code:'RUNTIME_SUBAGENT_THREAD',error:'子 Agent 会话不单独展示，请返回主会话。'}});
    await route.fulfill({json:data});
  });
  await page.clock.install();await page.goto('/sessions/child');
  await expect(page.getByRole('heading',{name:'子 Agent 会话不单独展示'})).toBeVisible();
  await expect(page).toHaveTitle('子 Agent 会话不单独展示 - Codex Web');
  await expect(page.locator('#message')).toHaveCount(0);
  await expect(page.getByRole('link',{name:'返回首页'})).toHaveAttribute('href','/');
  expect(requests.filter(path=>path.startsWith('/api/sessions/')&&(path.endsWith('/open')||path.endsWith('/cancel-release')||path.endsWith('/events')))).toEqual([]);
  expect(requests.filter(path=>path==='/api/sessions/child')).toHaveLength(1);
  await page.setViewportSize({width:390,height:844});
  await expect(page.getByRole('heading',{name:'子 Agent 会话不单独展示'})).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await page.evaluate(()=>{(window as any).viewerVisible=false;document.dispatchEvent(new Event('visibilitychange'));});
  expect(await page.evaluate(()=>(window as any).sharedSources.every((source:any)=>source.closed))).toBe(true);
  await page.evaluate(()=>{(window as any).viewerVisible=true;document.dispatchEvent(new Event('visibilitychange'));});
  await expect.poll(()=>page.evaluate(()=>(window as any).sharedSources.filter((source:any)=>!source.closed).map((source:any)=>source.url))).toEqual(['/api/state/events']);
  await page.evaluate(()=>(window as any).sharedSources.findLast((source:any)=>!source.closed).dispatchEvent(new MessageEvent('usage',{data:JSON.stringify({accountId:'account',updatedAt:Date.now(),rateLimits:{limitId:'codex',primary:{usedPercent:27}}})})));
  await expect(page.locator('.usage-headline')).toHaveText(' · 73%');
  const sources=await page.evaluate(()=>(window as any).sharedSources.length);
  await page.clock.runFor(3*eventHeartbeatMs+5_000);
  expect(await page.evaluate(()=>(window as any).sharedSources.length),'a healthy shared stream stays connected').toBe(sources);
  expect(await page.evaluate(()=>(window as any).sharedSources.filter((source:any)=>!source.closed).map((source:any)=>source.url))).toEqual(['/api/state/events']);
  expect(requests.filter(path=>path==='/api/sessions/child')).toHaveLength(1);
  expect(await page.evaluate(()=>(window as any).sharedSources.every((source:any)=>source.url==='/api/state/events'))).toBe(true);
  authenticated=false;await page.evaluate(()=>{const source=(window as any).sharedSources.findLast((item:any)=>!item.closed);source.readyState=EventSource.CLOSED;source.dispatchEvent(new Event('error'));});
  await expect(page.getByLabel('管理员密码')).toBeVisible();
  expect(errors).toEqual([]);
});
