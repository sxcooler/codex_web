import {expect,test,type Page} from '@playwright/test';

const nativeOptions={model:'model-a',effort:'low',current:'ask',modes:[{id:'ask',available:true}]};
const models={data:[{model:'model-a',displayName:'model-a',isDefault:true,defaultReasoningEffort:'low',supportedReasoningEfforts:[{reasoningEffort:'low'}]}]};
const versionUnavailable=/未取得配置版本|configuration version was unavailable/;
const noticeFor=(page:Page,predicate:RegExp)=>page.getByRole('status').filter({hasText:predicate});

async function mockTask(page:Page,{version='user-v1',conflict=false,waitForWrite=false}: {version?:string|null;conflict?:boolean;waitForWrite?:boolean}={}){
  const optionsStarted=Promise.withResolvers<void>(),releaseOptions=Promise.withResolvers<void>();
  const writeStarted=Promise.withResolvers<void>(),releaseWrite=Promise.withResolvers<void>();
  if(!waitForWrite)releaseWrite.resolve();
  const created:unknown[]=[],defaults:unknown[]=[];
  await page.addInitScript(()=>{
    window.EventSource=class extends EventTarget {
      constructor(){super();queueMicrotask(()=>this.dispatchEvent(new Event('ready')));}
      close(){}
    } as unknown as typeof EventSource;
  });
  await page.route('**/api/**',async route=>{
    const request=route.request(),path=new URL(request.url()).pathname;
    switch(path){
      case '/api/auth/session':return route.fulfill({json:{authenticated:true,csrfToken:'test'}});
      case '/api/projects':return route.fulfill({json:{projects:[],workRoot:'C:/isolated'}});
      case '/api/project-catalog':return route.fulfill({json:{state:'ready',projects:[],workspaces:[]}});
      case '/api/last-task-settings':return route.fulfill({json:{revision:0,lastUsed:null}});
      case '/api/models':return route.fulfill({json:models});
      case '/api/permission-modes': {
        const versionAtRead=page.url().includes('/sessions/')?'version-after-creation':defaults.length&&!conflict?'user-v2':version;
        optionsStarted.resolve();
        await releaseOptions.promise;
        return route.fulfill({json:{...nativeOptions,userVersion:versionAtRead}});
      }
      case '/api/sessions':
        if(request.method()==='GET')return route.fulfill({json:{data:[],nextCursor:null}});
        created.push(request.postDataJSON());
        return route.fulfill({json:{threadId:'created-'+created.length,status:'idle',lastTaskSettings:{revision:created.length,lastUsed:{model:'model-a',effort:'low'}}}});
      case '/api/model-defaults':
        defaults.push(request.postDataJSON());
        writeStarted.resolve();
        await releaseWrite.promise;
        return conflict?route.fulfill({status:409,json:{code:'SETTINGS_CONFLICT',error:'Configuration changed outside Web'}}):
          route.fulfill({json:{model:'model-a',effort:'low',effectiveModel:'model-a',effectiveEffort:'low'}});
      default:
        if(/^\/api\/sessions\/created-\d+$/.test(path))return route.fulfill({json:{thread:{id:path.split('/').at(-1),name:'Created task',turns:[]},phase:'IDLE',pending:[]}});
        return route.fulfill({json:{data:[],files:[]}});
    }
  });
  return {created,defaults,optionsStarted:optionsStarted.promise,releaseOptions:releaseOptions.resolve,writeStarted:writeStarted.promise,releaseWrite:releaseWrite.resolve};
}

async function createTask(page:Page,sequence=1){
  await page.getByRole('textbox',{name:/^(任务|Task)$/}).fill('Isolated task defaults fixture');
  await page.getByRole('button',{name:/^(开始任务|Start task) →$/}).click();
  await expect(page).toHaveURL(new RegExp('/sessions/created-'+sequence+'$'));
  await expect(page.getByRole('heading',{name:'Created task'})).toBeVisible();
}

test('a task opens while its initial configuration is loading and saves defaults with that same version',async({page},testInfo)=>{
  const fixture=await mockTask(page);
  const errors:string[]=[];
  page.on('pageerror',error=>errors.push(error.message));
  try{
    await page.goto('/',{waitUntil:'domcontentloaded'});
    await fixture.optionsStarted;
    await createTask(page);
    expect(fixture.defaults).toHaveLength(0);
    await page.screenshot({path:testInfo.outputPath('desktop-zh-config-pending.png')});
    await expect(noticeFor(page,versionUnavailable)).toHaveCount(0);
    fixture.releaseOptions();
    await expect.poll(()=>fixture.defaults).toEqual([{model:'model-a',effort:'low',expectedVersion:'user-v1',lastTaskRevision:1}]);
    await expect(noticeFor(page,versionUnavailable)).toHaveCount(0);
    await page.screenshot({path:testInfo.outputPath('desktop-zh-defaults-saved.png')});
    await page.getByRole('link',{name:/^＋ (新任务|New task)$/}).click();
    await createTask(page,2);
    await expect.poll(()=>fixture.defaults.at(-1)).toEqual({model:'model-a',effort:'low',expectedVersion:'user-v2',lastTaskRevision:2});
    await expect(noticeFor(page,versionUnavailable)).toHaveCount(0);
    expect(fixture.created).toHaveLength(2);
    expect(errors).toEqual([]);
  }finally{fixture.releaseOptions();}
});

test('a delayed defaults conflict does not follow its task back to a fresh form',async({page})=>{
  const fixture=await mockTask(page,{conflict:true,waitForWrite:true});
  try{
    await page.goto('/',{waitUntil:'domcontentloaded'});
    await fixture.optionsStarted;
    fixture.releaseOptions();
    await expect(page.getByRole('button',{name:/^(审批方式：|Approval method:)/})).toContainText(/请求批准|Ask for approval/);
    await createTask(page);
    await fixture.writeStarted;
    await page.getByRole('link',{name:/^＋ (新任务|New task)$/}).click();
    await expect(page.getByRole('textbox',{name:/^(任务|Task)$/})).toBeVisible();
    const write=page.waitForResponse('**/api/model-defaults');
    fixture.releaseWrite();
    await (await write).finished();
    await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
    await expect(noticeFor(page,/Configuration changed outside Web/)).toHaveCount(0);
  }finally{fixture.releaseOptions();fixture.releaseWrite();}
});

for(const missingVersion of [true,false])test(`a genuine ${missingVersion?'missing version':'write conflict'} is dismissible and leaves the accepted task intact`,async({page},testInfo)=>{
  const fixture=await mockTask(page,missingVersion?{version:null}:{conflict:true});
  await page.setViewportSize({width:390,height:844});
  await page.addInitScript(()=>localStorage.setItem('codex-web:locale:v1','en'));
  try{
    await page.goto('/',{waitUntil:'domcontentloaded'});
    await fixture.optionsStarted;
    const read=page.waitForResponse('**/api/permission-modes');
    fixture.releaseOptions();
    await (await read).finished();
    await createTask(page);
    const notice=noticeFor(page,missingVersion?versionUnavailable:/Configuration changed outside Web/);
    await expect(notice).toBeVisible();
    expect(fixture.defaults).toHaveLength(missingVersion?0:1);
    expect(fixture.created).toHaveLength(1);
    await notice.locator('.app-notification-text').focus();
    await page.keyboard.press('Tab');
    await expect(notice.getByRole('button')).toBeFocused();
    await page.screenshot({path:testInfo.outputPath(`mobile-en-${missingVersion?'missing-version':'write-conflict'}-focus.png`)});
    await page.keyboard.press('Enter');
    await expect(notice).toHaveCount(0);
    await expect(page.locator('.workspace-content')).toBeFocused();
    await expect(page).toHaveURL(/\/sessions\/created-1$/);
  }finally{fixture.releaseOptions();}
});
