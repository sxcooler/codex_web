import {test,expect,type Page} from '@playwright/test';
import {activityProjects,exampleActivity,workbenchResponse} from './fixtures/workbench.ts';

test('an older server keeps its existing inbox until the activity endpoint is ready',async({page})=>{
  await page.addInitScript(()=>{localStorage.setItem('codex-web:locale:v1','en');});
  await page.route('**/api/**',async route=>{
    const path=new URL(route.request().url()).pathname;
    await route.fulfill({json:path==='/api/auth/session'?{authenticated:true,csrfToken:'legacy'}:workbenchResponse(path)});
  });
  await page.goto('/',{waitUntil:'domcontentloaded'});
  const link=page.locator('.harness-sidebar-link');
  await expect(link).toHaveAttribute('href',/^\/harness/);
  await expect(link).toContainText('Needs you');
  await link.click();
  await expect(page).toHaveURL(/\/harness/);
  await expect(page.locator('a[href="/workbench"]')).toHaveCount(0);
});

async function open(page:Page,width:number,locale:string,count=6,history?:ReturnType<typeof exampleActivity>['rows']){
  const errors:string[]=[],reads:string[]=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.setViewportSize({width,height:width<640?844:900});
  await page.addInitScript(({locale,frame})=>{
    localStorage.setItem('codex-web:locale:v1',locale);
    const w=window as any;
    w.streams=[];
    w.snapshot=frame;
    w.snapshot.rows[0].runningSubagents=['Type checker','Review'].map((title,i)=>({id:'child'+i,title,state:'running',updatedAt:frame.at}));
    w.emitActivity=(data:unknown)=>w.streams.at(-1).dispatchEvent(new MessageEvent('activity',{data:JSON.stringify(data)}));
    window.EventSource=class extends EventTarget{
      closed=false;
      constructor(public url:string){
        super();w.streams.push(this);queueMicrotask(()=>this.dispatchEvent(new Event('ready')));
        if(url.includes('activity=1'))queueMicrotask(()=>w.emitActivity(w.snapshot));
      }
      close(){this.closed=true;}
    } as any;
  },{locale,frame:exampleActivity(count+1,locale==='en',await page.evaluate(()=>Date.now()))});
  const catalog={models:[{id:'neon',label:'Neon',efforts:['low']}],defaultModel:'neon',defaultEffort:'low'};
  let approved=false;
  await page.route('**/api/**',async route=>{
    const path=new URL(route.request().url()).pathname;reads.push(path);
    if(path.endsWith('/models'))return route.fulfill({json:catalog});
    if(path==='/api/agents')return route.fulfill({json:{agents:[{id:'antigravity',label:'Antigravity',view:'standard',available:true,conversation:false}]}});
    if(path==='/api/workbench/history'){
      if(history)return route.fulfill({json:{rows:history,limited:false,summaries:{}}});
      const at=Date.now()-86400000,row=exampleActivity(1,false,at).rows[0];
      return route.fulfill({json:{rows:[{...row,title:'Yesterday',conversationId:'yesterday',id:'history',state:'completed'}],limited:false,
        summaries:{[activityProjects[0].id]:{text:'web-console · API 分页已通过回归，可以安排联调。',sources:[],updatedAt:at}}}});
    }
    if(/^\/api\/conversations\/[^/]+$/.test(path)){
      const id=path.split('/').at(-1);
      return route.fulfill({json:{source:'editor',sourceId:'agent-1',conversationId:id,agentId:'antigravity',conversationUrl:'/conversations/'+id,legacyUrl:'/agent-conversations/agent-1'}});
    }
    if(path.endsWith('/permissions'))approved=true;
    if(path.startsWith('/api/agent-conversations/agent-1'))return route.fulfill({json:{id:'agent-1',agentId:'antigravity',title:'Test review',version:approved?2:1,
      catalog,model:'neon',effort:'low',projectId:activityProjects[0].id,turns:[{id:'round-0',text:'Review',reply:'Ready to review',status:approved?'completed':'running',
        permission:approved?undefined:{id:'request-0',title:'Confirm review',options:[{id:'yes',label:'Approve once'}]}}],window:{positions:[0]}}});
    await route.fulfill({json:workbenchResponse(path)});
  });
  await page.goto('/');
  if(history)await expect(page.locator('.activity-board')).toHaveAttribute('aria-busy','false');
  else await expect(page.locator('.activity-card')).toHaveCount(count);
  return {errors,reads};
}

for(const width of [1440,390])for(const locale of ['zh-CN','en']){
  test('one board with projects, tasks, timeline and in-place dialogs '+width+' '+locale,async({page},info)=>{
    const {errors,reads}=await open(page,width,locale);
    const en=locale==='en',board=page.locator('.activity-board');
    const cards=board.locator('.activity-card'),lanes=board.locator('.activity-lane');
    const select=board.locator('.wb-scope select'),range=board.locator('.activity-heading>select');
    const projects=board.locator('.wb-level button').first();
    const toggle=board.getByRole('button',{name:en?'Timeline':'时间轴',exact:true});
    const fits=async()=>expect(await board.evaluate(node=>node.scrollWidth<=node.clientWidth+1&&document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    await expect(page.locator('.shell')).toHaveAttribute('data-left-open','false');
    const spacing=await page.locator('.wb-new').evaluate(button=>{
      const rect=button.getBoundingClientRect();
      return [rect.left-document.querySelector('.activity-sync button')!.getBoundingClientRect().right,
        document.querySelector('[data-panel-toggle="right"]')!.getBoundingClientRect().left-rect.right];
    });
    expect(Math.min(...spacing)).toBeGreaterThanOrEqual(width>1280?8:6);
    await expect(range).toHaveValue('60m');
    await expect(range.locator('option')).toHaveText(en?
      ['Last 15 minutes','Last hour','Last 4 hours','Today','Last 24 hours','Last 3 days','Last 7 days','Last 30 days']:
      ['最近 15 分钟','最近 1 小时','最近 4 小时','今天','最近 1 天','最近 3 天','最近 7 天','最近 30 天']);
    await expect(page.locator('.sidebar')).toBeHidden();
    await expect(page.locator('a[href^="/harness"]')).toHaveCount(0);
    await expect(cards.first()).toContainText(en?'2 subagents':'2个子代理');
    await expect(cards.filter({hasText:en?'Redesign Git':'Git 面板交互'})).toHaveCount(0);
    await expect(board.locator('.activity-filters button').first()).toContainText('6');
    await cards.first().getByRole('button').focus();await fits();
    await page.screenshot({path:info.outputPath('cards.png'),animations:'disabled'});
    await projects.click();await expect(range).toHaveValue('7d');
    await expect(range.locator('option')).toHaveCount(4);
    await expect(cards).toHaveCount(4);
    await expect(cards.first()).toContainText('API 分页');
    await expect(cards.first()).toContainText(en?'3 tasks':'3 个任务');
    await fits();await page.screenshot({path:info.outputPath('projects.png'),animations:'disabled'});
    await cards.first().click();
    await expect(select).toHaveValue(activityProjects[0].id);
    await expect(cards).toHaveCount(3);
    await expect(range).toHaveValue('7d');
    await projects.click();await expect(cards.first().getByRole('button')).toBeFocused();
    await toggle.click();await expect(cards).toHaveCount(0);await expect(lanes).toHaveCount(4);
    await expect(lanes.first()).toContainText('API 分页');
    await expect(board.locator('.activity-selection')).toHaveCount(0);
    await expect.poll(()=>lanes.first().locator('canvas').evaluate(c=>{
      const a=c as HTMLCanvasElement;return a.getContext('2d')!.getImageData(0,0,a.width,a.height).data.some(x=>x>0);
    })).toBe(true);
    await fits();await page.screenshot({path:info.outputPath('timeline.png'),animations:'disabled'});
    await page.reload();await expect(lanes).toHaveCount(4);await expect(projects).toHaveAttribute('aria-pressed','true');
    await lanes.first().click();await expect(lanes).toHaveCount(3);await expect(select).toHaveValue(activityProjects[0].id);
    await expect(lanes.first()).toContainText(en?'2 subagents':'2个子代理');
    await expect(board.locator('.activity-selection')).toHaveCount(0);
    await board.locator('.wb-summary-refresh').click();
    await expect.poll(()=>reads.includes('/api/workbench/summary')).toBe(true);
    await page.locator('.wb-new').click();
    const dialog=page.locator('.wb-dialog');
    const checkDialogSize=async(desktopWidth:number)=>{
      const full={x:0,y:0,...page.viewportSize()!};
      const normal=width>1280?{...full,x:(width-desktopWidth)/2,width:desktopWidth}:full;
      const maximize=dialog.locator('.wb-max');
      expect(await dialog.boundingBox()).toEqual(normal);
      if(width<=1280){await expect(maximize).toBeHidden();return;}
      await maximize.click();
      await expect(dialog).toHaveAttribute('data-max','true');
      expect(await dialog.boundingBox()).toEqual(full);
      await maximize.click();
      await expect(dialog).toHaveAttribute('data-max','false');
      expect(await dialog.boundingBox()).toEqual(normal);
    };
    await expect(dialog.locator('.home textarea')).toBeVisible();
    await checkDialogSize(840);
    await expect(dialog.locator('.project-picker select').first()).toHaveValue(activityProjects[0].id);
    await dialog.locator('.home textarea').fill('draft in place');
    await page.screenshot({path:info.outputPath('new.png'),animations:'disabled'});
    await page.keyboard.press('Escape');await expect(dialog).toHaveCount(0);
    await expect(page.locator('.wb-new')).toBeFocused();
    await page.locator('.wb-new').click();await expect(dialog.locator('.home textarea')).toHaveValue('draft in place');
    await page.goBack();await expect(dialog).toHaveCount(0);
    await lanes.first().click();
    await expect(dialog.locator('.agent-conversation')).toBeVisible();
    await expect(dialog.locator('.timeline')).toContainText('Ready to review');
    await expect(page).toHaveURL(/\/$/);
    await dialog.locator('.wb-child').click();await expect(dialog.locator('dialog.wb-sheet')).toContainText('Type checker');
    await page.keyboard.press('Escape');await expect(dialog.locator('dialog.wb-sheet')).toBeHidden();
    await dialog.locator('.wb-child').click();
    await page.goBack();await expect(dialog.locator('dialog.wb-sheet')).toBeHidden();
    await expect(dialog).toBeVisible();
    await checkDialogSize(width*0.75);
    await page.screenshot({path:info.outputPath('conversation.png'),animations:'disabled'});
    await expect(dialog).not.toContainText('[object Object]');
    await dialog.getByRole('button',{name:'Approve once'}).click();
    await expect(dialog.getByRole('button',{name:'Approve once'})).toHaveCount(0);
    expect(reads.filter(p=>p.endsWith('/permissions'))).toHaveLength(1);
    await dialog.locator('.wb-close').click();
    await expect(lanes.first()).toBeFocused();
    await board.locator('.wb-clear').click();await expect(select).toHaveValue('');
    await expect(lanes).toHaveCount(7);
    await range.selectOption('60m');await expect(lanes).toHaveCount(6);
    await board.getByRole('button',{name:en?/Needs you/:/待处理/}).click();
    await expect(lanes).toHaveCount(2);
    await expect.poll(()=>page.evaluate(()=>(window as any).streams.filter((s:any)=>s.url.includes('activity=1')&&!s.closed).length)).toBe(1);
    expect(errors).toEqual([]);
  });
}

test('rolling hours and the last day cross midnight, share history and stay distinct from today',async({page})=>{
  const now=await page.evaluate(()=>new Date().setHours(2,0,0,0));
  await page.clock.setFixedTime(now);
  const reads:string[]=[];
  page.on('request',request=>{
    const url=new URL(request.url());
    if(url.pathname==='/api/workbench/history')reads.push(url.search);
  });
  const rows=[45,90,180,240,241,1440,1441].map(minutes=>{
    const time=now-minutes*60_000,id='ended-'+minutes;
    const row=exampleActivity(1,false,time).rows[0];
    return {...row,id,conversationId:id,title:id,state:'completed' as const,requestId:undefined,updatedAt:time};
  });
  await open(page,1440,'zh-CN',6,rows);
  const range=page.getByRole('combobox',{name:'时间范围'}),cards=page.locator('.activity-card');
  const ended=page.locator('.activity-card h2,.activity-lane strong').filter({hasText:'ended-'});
  await expect(ended).toHaveText(['ended-45']);
  await range.selectOption('240m');
  await expect(ended).toHaveText(['ended-45','ended-90','ended-180','ended-240']);
  await expect(cards).toHaveCount(10);
  await page.getByRole('button',{name:'时间轴',exact:true}).click();
  await expect(range).toHaveValue('240m');
  await expect(ended).toHaveText(['ended-45','ended-90','ended-180','ended-240']);
  const ticks=page.locator('.activity-axis div span');
  await expect(ticks.first()).toHaveText('22:00');
  await expect(ticks.last()).toHaveText('02:00');
  await range.selectOption('1440m');
  const lastDay=['ended-45','ended-90','ended-180','ended-240','ended-241','ended-1440'];
  await expect(ended).toHaveText(lastDay);
  await expect(ticks).toHaveText(['02:00','06:00','10:00','14:00','18:00','22:00','02:00']);
  await page.getByRole('button',{name:'卡片',exact:true}).click();
  await expect(range).toHaveValue('1440m');
  await expect(ended).toHaveText(lastDay);
  await page.getByRole('button',{name:'时间轴',exact:true}).click();
  await range.selectOption('60m');await expect(ended).toHaveText(['ended-45']);
  expect(reads).toEqual(['?days=3&summaries=0']);
  await range.selectOption('1d');await expect(ended).toHaveText(['ended-45','ended-90']);
  await range.selectOption('15m');await expect(ended).toHaveCount(0);
  await expect(page.locator('.activity-lane')).toHaveCount(6);
});

test('history coverage is relative to the displayed time window and preserves independent warnings',async({page})=>{
  await open(page,1440,'en');
  const coverageSince=Date.now()-2*3600_000;
  let limitedByStartOnly=true;
  await page.route('**/api/workbench/history?*',route=>route.fulfill({json:{
    rows:[],summaries:{},limited:true,limitedByStartOnly,coverageSince,
  }}));
  await page.reload();
  const range=page.getByRole('combobox',{name:'Time range'}),board=page.locator('.activity-board');
  const warning=board.locator('.activity-warning');
  await expect(board).toHaveAttribute('aria-busy','false');
  await expect(range).toHaveValue('60m');
  await expect(warning).toHaveCount(0);
  await range.selectOption('240m');
  await expect(warning).toContainText('History available since');
  await range.selectOption('60m');
  await expect(warning).toHaveCount(0);
  limitedByStartOnly=false;
  await page.reload();
  await expect(warning).toContainText('History is incomplete');
  await expect(warning).not.toContainText('History available since');
});

for(const [width,locale] of [[1440,'zh-CN'],[390,'en']] as const){
  test('restored terminal tasks keep their outcome in cards, filters, projects and timeline '+locale,async({page})=>{
    const en=locale==='en',now=Date.now();
    const rows=(['completed','completed','cancelled','failed'] as const).map((state,i)=>{
      const at=now-60_000*(i+1),id='history-'+i;
      const row=exampleActivity(1,en,at).rows[0];
      const reply={at:at+589,state:'running' as const,kind:'reply' as const},end={at,state,kind:state};
      return {...row,id,conversationId:id,title:'Task '+i,requestId:undefined,state,updatedAt:at,
        events:i===0?[reply,end]:[end,reply]};
    });
    await open(page,width,locale,6,rows);
    await page.evaluate(()=>{
      const w=window as any;
      w.emitActivity({...w.snapshot,version:11,limited:true,rows:[]});
    });
    const board=page.locator('.activity-board'),cards=board.locator('.activity-card');
    await expect(cards).toHaveCount(4);
    const outcomes=en?['Finished this turn','Finished this turn','Stopped this turn','This turn failed']:
      ['本轮执行完成','本轮执行完成','本轮已停止','本轮执行失败'];
    await expect(cards.locator('.activity-progress li:last-child')).toHaveText(outcomes);
    const reply=en?'Writing a response':'正在生成回复';
    await expect(cards.filter({hasText:reply})).toHaveCount(0);
    const filters=board.locator('.activity-filters button');
    await expect(filters.locator('span')).toHaveText(['4','0','0','4']);
    await filters.nth(2).click();
    await expect(cards).toHaveCount(0);
    await expect(board.locator('.activity-empty h2')).toHaveText(en?'No sessions match these filters':'没有符合筛选条件的会话');
    await filters.first().click();
    await board.locator('.activity-views button').last().click();
    await expect(board.locator('.activity-latest strong')).toHaveText(outcomes);
    await board.locator('.wb-level button').first().click();
    await expect(board.locator('.activity-latest strong')).toContainText(outcomes[0]);
    await board.locator('.activity-lane').click();
    await expect(board.locator('.activity-lane')).toHaveCount(4);
    await page.evaluate(row=>{
      const w=window as any,at=Date.now();
      w.emitActivity({...w.snapshot,reset:false,version:12,rows:[{...row,roundId:'next',startedAt:at,updatedAt:at,state:'running',
        events:[{at,state:'running',kind:'reply'}]}]});
    },rows[0]);
    await expect(board.locator('.activity-lane[data-state=running] .activity-latest strong')).toContainText(reply);
    await expect(filters.locator('span')).toHaveText(['4','0','1','3']);
  });
}

test('task progress opens the dialog and only deliberate backdrop clicks dismiss it',async({page})=>{
  await open(page,1366,'zh-CN');
  await page.setViewportSize({width:1366,height:768});
  const card=page.locator('.activity-card').first(),dialog=page.locator('.wb-dialog');
  const lines=card.locator('.activity-progress li');
  await expect(lines).toHaveCount(2);
  for(const line of await lines.all()){
    const rect=(await line.boundingBox())!;
    await page.mouse.click(rect.x+rect.width/2,rect.y+rect.height/2);
    await expect(dialog.locator('.timeline')).toBeVisible();
    await dialog.locator('.session-title').hover();
    await page.mouse.down();await page.mouse.move(8,10);await page.mouse.up();
    await expect(dialog).toBeVisible();
    await dialog.locator('.wb-child').click();
    const children=dialog.locator('.wb-sheet');
    await expect(children).toBeVisible();
    await children.click({position:{x:8,y:8}});
    await expect(children).toBeVisible();
    await page.mouse.click(8,10);
    await expect(children).toBeHidden();
    await expect(dialog.locator('.wb-child')).toBeFocused();
    await dialog.locator('.session-actions-trigger').click();
    await expect(dialog.locator('.session-actions-menu')).toBeVisible();
    await page.mouse.click(8,10);
    await expect(dialog.locator('.session-actions-menu')).toBeHidden();
    await expect(dialog).toBeVisible();
    await page.mouse.click(8,10);
    await expect(dialog).toHaveCount(0);
    await expect(card.locator('h2 button')).toBeFocused();
  }
  const start=page.locator('.wb-new');
  await start.click();
  await dialog.locator('.home textarea').fill('preserved on outside click');
  await page.mouse.click(8,10);
  await expect(dialog).toHaveCount(0);
  await expect(start).toBeFocused();
  await start.click();
  await expect(dialog.locator('.home textarea')).toHaveValue('preserved on outside click');
  await dialog.locator('.wb-close').click();
  await page.locator('.wb-scope select').selectOption('create');
  const workspace=page.locator('.wb-sheet:modal');
  await workspace.getByRole('textbox').fill('Not saved');
  await page.mouse.click(8,10);
  await expect(workspace).toHaveCount(0);
  await expect(page.locator('.wb-scope select')).not.toContainText('Not saved');
});

for(const width of [1366,390])test('workbench create action stays visible and clear of the last field '+width,async({page})=>{
  await open(page,width,width===390?'en':'zh-CN');
  await page.setViewportSize({width,height:width===390?640:768});
  await page.locator('.wb-new').click();
  const home=page.locator('.wb-dialog .home'),action=home.locator('button.primary');
  await expect(home.locator('.home-turn-options')).toBeVisible();
  await expect(action).toBeInViewport({ratio:1});
  await home.locator('.tabs button').last().click();
  await expect(action).toBeInViewport({ratio:1});
  const gap=await action.evaluate(el=>{
    const options=el.closest('form')!.querySelector('.home-turn-options')!;
    options.scrollIntoView({block:'end'});
    return el.getBoundingClientRect().top-options.getBoundingClientRect().bottom;
  });
  expect(Math.abs(gap-22)).toBeLessThanOrEqual(1);
});

test.describe('touch workbench',()=>{
  test.use({hasTouch:true});
  test('a narrow approval keeps its title, focus ring and actions across rotation',async({page})=>{
    await open(page,320,'en');
    await page.setViewportSize({width:320,height:568});
    const line=page.locator('.activity-card').first().locator('.activity-progress li').last();
    const box=(await line.boundingBox())!;
    await page.touchscreen.tap(box.x+32,box.y+box.height/2);
    const dialog=page.locator('.wb-dialog'),approve=dialog.getByRole('button',{name:'Approve once'});
    await expect(approve).toBeVisible();
    await expect(dialog.locator('[data-request-id]')).toBeFocused();
    expect((await dialog.locator('.session-title').boundingBox())!.width).toBeGreaterThan(80);
    await expect(dialog.locator('.composer-actions .primary')).toBeInViewport({ratio:1});
    expect(await dialog.locator('.composer textarea').evaluate(el=>el.scrollHeight<=el.clientHeight)).toBe(true);
    await page.setViewportSize({width:844,height:390});
    await expect(approve).toBeInViewport({ratio:1});
    expect((await dialog.locator('.timeline').boundingBox())!.height).toBeGreaterThan(145);
    const timeline=dialog.locator('.timeline');
    await timeline.evaluate(el=>{el.scrollTop=0;});
    await expect(approve).not.toBeInViewport();
    await page.setViewportSize({width:860,height:400});
    await expect.poll(()=>timeline.evaluate(el=>el.clientHeight)).toBeGreaterThan(150);
    await expect(approve).not.toBeInViewport();
    const child=dialog.locator('.wb-child');
    await child.focus();await page.keyboard.press('Tab');await page.keyboard.press('Shift+Tab');
    await expect(child).toBeFocused();
    const rect=(await child.boundingBox())!;
    expect(rect.height).toBeGreaterThanOrEqual(44);
    expect(rect.y).toBeGreaterThanOrEqual(5);
    await dialog.locator('.wb-close').tap();
    await expect(dialog).toHaveCount(0);
  });
});

for(const [width,locale] of [[1440,'zh-CN'],[390,'en']] as const){
  test('tab resume retains history through a failed read and updates after Codex wakes '+locale,async({page},info)=>{
    const en=locale==='en',now=Date.now();
    const rows=exampleActivity(2,en,now).rows.map((row,i)=>({...row,agent:i?'antigravity':'codex',
      title:i?'Antigravity review':'Codex result',threadId:i?undefined:'native',state:'completed' as const,
      id:'prior-'+i,conversationId:'prior-'+i,updatedAt:now-5*3600_000,startedAt:now-6*3600_000,
      requestId:undefined,events:[]}));
    await open(page,width,locale,6,rows);
    await page.evaluate(()=>{
      const w=window as any;
      w.snapshot={...w.snapshot,version:11,rows:[],visibilityRevision:0,summaryRevision:0};
      w.emitActivity(w.snapshot);
    });
    const range=page.locator('.activity-heading>select'),cards=page.locator('.activity-card');
    await range.selectOption('1440m');
    await expect(cards).toHaveCount(2);
    const toggle=async(state:string)=>page.evaluate(state=>{
      Object.defineProperty(document,'visibilityState',{configurable:true,value:state});
      document.dispatchEvent(new Event('visibilitychange'));
    },state);
    await toggle('hidden');
    let status=200,asleep=true;
    await page.route('**/api/workbench/history?*',route=>status!==200?route.fulfill({status,json:{}}):
      route.fulfill({json:{nativeStale:asleep,rows:asleep?rows:[{...rows[0],title:'Codex refreshed'},rows[1]],limited:false,summaries:{}}}));
    await page.evaluate(()=>{const w=window as any;w.snapshot={...w.snapshot,nativeOffline:true};});
    await toggle('visible');
    await expect(page.locator('.activity-caption')).toContainText(en?'last known Codex':'Codex 暂时显示上次记录');
    await expect(page.locator('.activity-warning')).toHaveCount(0);
    await expect(cards).toHaveCount(2);
    const refresh=page.locator('.activity-sync button');
    await refresh.focus();
    await page.keyboard.press('Tab');
    await expect(page.locator('.wb-new')).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(refresh).toBeFocused();
    await page.screenshot({path:info.outputPath('resting.png')});
    status=503;
    await page.keyboard.press('Enter');
    await expect(page.getByText(en?/Could not refresh history/:/历史更新失败/)).toBeVisible();
    await expect(cards).toHaveCount(2);
    await expect(cards.filter({hasText:'Codex result'})).toHaveCount(1);
    await expect(page.locator('.activity-filters button span')).toHaveText(['2','0','0','2']);
    await page.screenshot({path:info.outputPath('cached.png')});
    status=200;asleep=false;
    await page.evaluate(()=>{const w=window as any;w.emitActivity({...w.snapshot,reset:false,version:12,nativeOffline:false,summaryRevision:1});});
    await expect(cards.filter({hasText:'Codex refreshed'})).toHaveCount(1);
    await expect(cards).toHaveCount(2);
    await expect(range).toHaveValue('1440m');
    await page.locator('.activity-views button').last().click();
    await expect(page.locator('.activity-lane')).toHaveCount(2);
    await page.screenshot({path:info.outputPath('recovered.png')});
    status=403;
    await refresh.click();
    await expect(page.locator('.activity-lane')).toHaveCount(0);
  });
}

test('a change in visibility immediately removes old evidence even when the history endpoint fails',async({page})=>{
  await open(page,1440,'en');
  await page.locator('.wb-level button').first().click();
  const summary=page.locator('.wb-summary').filter({hasText:'API 分页'});
  await expect(summary).toBeVisible();
  await page.route('**/api/workbench/history?*',route=>route.fulfill({status:503,json:{}}));
  await page.evaluate(()=>{
    const w=window as any;
    w.emitActivity({...w.snapshot,reset:false,version:11,rows:[],summaryRevision:1,visibilityRevision:1});
  });
  await expect(summary).toHaveCount(0);
});

test('50 active sessions use one stream, apply deltas, resync gaps and pause when hidden',async({page},info)=>{
  const {reads,errors}=await open(page,1440,'en',50);
  const cards=page.locator('.activity-card');
  await page.evaluate(()=>{
    const w=window as any;
    const row=w.snapshot.rows[2];
    w.emitActivity({...w.snapshot,reset:false,version:11,rows:[{...row,state:'completed',updatedAt:Date.now(),events:[...row.events,{state:'completed',kind:'completed',at:Date.now()}]}]});
  });
  await expect(cards).toHaveCount(50);
  await page.getByRole('button',{name:/Recently ended/}).click();await expect(cards).toHaveCount(1);
  await page.getByRole('button',{name:/All 50/}).click();
  await page.evaluate(()=>{const w=window as any;w.emitActivity({...w.snapshot,reset:false,version:13,rows:[]});});
  await expect(cards).toHaveCount(50);
  await page.evaluate(()=>{
    Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const connections=()=>page.evaluate(()=>(window as any).streams.filter((stream:any)=>!stream.closed).length);
  await expect.poll(connections).toBe(0);
  await page.evaluate(()=>{
    Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'});
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect.poll(connections).toBe(1);
  await expect(cards).toHaveCount(50);
  await page.getByRole('button',{name:'Refresh activity'}).click();
  await expect.poll(connections).toBe(1);
  await page.evaluate(()=>{const w=window as any;w.streams.at(-1).dispatchEvent(new Event('error'));});
  await expect(page.getByRole('alert')).toContainText('Disconnected');await expect(cards).toHaveCount(50);
  await page.screenshot({path:info.outputPath('lost.png')});
  await page.evaluate(()=>{const w=window as any;w.emitActivity({...w.snapshot,limited:true,rows:[]});});
  await expect(page.getByRole('heading',{name:'No active sessions confirmed yet'})).toBeVisible();
  await expect(page.locator('.activity-filters button').first()).toHaveText('All –');
  await page.evaluate(()=>{const w=window as any;w.emitActivity({...w.snapshot,rows:[]});});
  await expect(page.locator('.activity-filters button').first()).toHaveText('All 0');
  expect(reads.filter(path=>/conversation-attention|\/harness\/|\/sessions\//.test(path))).toEqual([]);
  expect(errors).toEqual([]);
});

test('workspace roots, project files, creation and follow-up remain on the board',async({page},info)=>{
  const {errors}=await open(page,1440,'en');
  const dialog=page.locator('.wb-dialog'),board=page.locator('.activity-board');
  const sent:Record<string,unknown>[]=[],saved:Record<string,unknown>[]=[];
  const first=activityProjects[0],second=activityProjects[1];
  await page.route('**/api/**',async route=>{
    const req=route.request(),url=new URL(req.url()),path=url.pathname;
    if(path==='/api/sessions'&&req.method()==='POST'){
      sent.push(req.postDataJSON());
      return route.fulfill({json:{threadId:'created',status:'completed',conversationUrl:'/agent-conversations/created'}});
    }
    if(path.startsWith('/api/agent-conversations/created')&&!path.endsWith('/models')){
      if(req.method()==='POST')sent.push(req.postDataJSON());
      return route.fulfill({json:{id:'created',title:'New workspace task',agentId:'antigravity',projectId:first.id,version:sent.length,
        model:'neon',effort:'low',catalog:{models:[{id:'neon',label:'Neon',efforts:['low']}],defaultModel:'neon',defaultEffort:'low'},
        turns:sent.map((s,i)=>({id:'round-'+i,clientRequestId:s.clientRequestId,text:s.text??s.prompt,reply:'Confirmed '+i,status:'completed'})),
        window:{positions:sent.map((_,i)=>i)}}});
    }
    if(path.endsWith('/git/log'))return route.fulfill({json:{commits:[],nextCursor:null}});
    if(path.endsWith('/git/files'))return route.fulfill({json:{files:[],count:0,staged:[],worktree:[]}});
    if(path.endsWith('/git/repositories'))return route.fulfill({json:{repositories:[{path:'',name:'demo',kind:'main',available:true}]}});
    if(path.endsWith('/files'))return route.fulfill({json:{files:[{path:'demo.md',type:'file'}]}});
    if(path.endsWith('/files/content'))return route.fulfill({json:{text:'Sample text'}});
    if(path.endsWith('/files/edit'))return route.fulfill({json:{path:'demo.md',workspaceId:url.searchParams.get('workspaceId'),text:'Sample text',version:'a'.repeat(64)}});
    if(path.endsWith('/files/save')){
      expect(path).toBe('/api/projects/'+first.id+'/files/save');
      saved.push(req.postDataJSON());return route.fulfill({json:{version:'b'.repeat(64)}});
    }
    return route.fallback();
  });
  const scope=board.locator('.wb-scope select');
  await scope.selectOption('create');
  const sheet=page.locator('dialog.wb-sheet:modal');
  await sheet.getByRole('textbox').fill('Review together');
  await sheet.getByRole('checkbox').nth(0).check();
  await sheet.getByRole('checkbox').nth(1).check();
  await page.screenshot({path:info.outputPath('scope.png')});
  await sheet.getByRole('button',{name:'Save workspace'}).click();
  await expect(board.locator('.activity-card')).toHaveCount(4);
  const right=page.locator('.pane-toolbar [data-panel-toggle="right"]');
  await right.click();
  const panel=page.locator('.git-panel');
  await panel.locator('.wb-root').selectOption(first.id);
  await panel.getByText('Files',{exact:true}).first().click();
  await panel.getByRole('button',{name:'Edit demo.md',exact:true}).click();
  const editor=panel.locator('.cm-content');
  await expect(editor).toContainText('Sample text');
  await editor.press('Control+End');await editor.pressSequentially(' updated');
  await editor.press('Control+s');
  await expect.poll(()=>saved.length).toBe(1);
  expect(saved[0]).toMatchObject({path:'demo.md',text:'Sample text updated'});
  await expect(panel.getByText('Saved',{exact:true})).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel.locator('.preview-shell:modal')).toHaveCount(0);
  await panel.locator('.wb-root').selectOption(second.id);
  await expect(panel.locator('.wb-root')).toHaveValue(second.id);
  await page.screenshot({path:info.outputPath('files.png')});
  await right.click();
  await page.locator('[data-panel-toggle="left"]').click();
  expect(await page.evaluate(()=>localStorage.getItem('codex-web:panels:v1'))).toBeNull();
  await page.locator('.new-task').click();
  const start=dialog.getByRole('button',{name:'Start task →',exact:true});
  await dialog.locator('.home textarea').fill('Check status');
  await expect(start).toBeDisabled();
  await dialog.locator('.project-picker select').first().selectOption(first.id);
  await dialog.locator('.wb-references summary').click();
  await dialog.getByRole('checkbox',{name:/map-viewer/}).check();
  await start.click();
  await expect(dialog.locator('.timeline')).toContainText('Confirmed 0');
  expect(sent[0]).toMatchObject({agentId:'antigravity',projectId:first.id});
  expect(sent[0].prompt).toContain(second.path);
  expect(sent[0]).not.toHaveProperty('writableRoots');
  await dialog.locator('.composer textarea').fill('Follow up');
  await dialog.locator('.composer textarea').press('Enter');
  await expect(dialog.locator('.timeline')).toContainText('Confirmed 1');
  await dialog.locator('.wb-close').click();
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveURL(/\/$/);
  await expect(scope.locator('option:checked')).toHaveText('Review together');
  await page.reload();
  await expect(scope).toHaveValue('');
  await expect(scope.locator('option',{hasText:'Review together'})).toHaveCount(1);
  expect(errors).toEqual([]);
});

test('a native task supports steering and closes without leaking a detail subscription',async({page})=>{
  const {errors}=await open(page,1440,'en'),sent:object[]=[];
  await page.route('**/api/sessions/native-qa**',async route=>{
    const req=route.request(),url=new URL(req.url());
    if(url.pathname.endsWith('/messages'))sent.push(req.postDataJSON());
    if(url.pathname==='/api/sessions/native-qa')return route.fulfill({json:{
      thread:{id:'native-qa',name:'In flight',cwd:'C:/isolated',turns:[{id:'turn',status:'inProgress',items:[{id:'msg',type:'agentMessage',text:'Working'}]}]},
      epoch:'qa',revision:0,syncCursor:'qa:0',activeTurnId:'turn',phase:'RUNNING',pending:[],history:{nextCursor:null}}});
    return route.fulfill({json:{}});
  });
  await page.evaluate(()=>{
    const w=window as any;
    const row={...w.snapshot.rows[2],conversationId:undefined,roundId:undefined,threadId:'native-qa',title:'In flight'};
    w.emitActivity({...w.snapshot,reset:false,version:11,rows:[row]});
  });
  await page.getByRole('button',{name:'In flight'}).click();
  const dialog=page.locator('.wb-dialog');
  await expect(dialog.locator('.timeline')).toContainText('Working');
  const composer=dialog.locator('.composer textarea');
  await composer.fill('One more constraint');
  await composer.press('Enter');
  await expect.poll(()=>sent.length).toBe(1);
  expect(sent[0]).toMatchObject({expectedTurnId:'turn',text:'One more constraint'});
  await dialog.locator('.wb-close').click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(()=>page.evaluate(()=>(window as any).streams.filter((s:any)=>!s.closed&&s.url.includes('native-qa')).length)).toBe(0);
  expect(errors).toEqual([]);
});
