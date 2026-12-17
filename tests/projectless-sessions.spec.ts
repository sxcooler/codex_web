import {join} from 'node:path';
import {expect, test} from '@playwright/test';

const workspace = {id:'web-workspace', name:'codex_web', path:'C:/QA/work/codex_web'};
const sampleNames = ['ocr-nq2hZs', 'no-tools-B7GHpa', 'native-56vzUB'];
const samples = sampleNames.map((folder,index) => ({
  id: 'qa-'+index,
  name: 'QA fixture '+folder.slice(0,folder.lastIndexOf('-')),
  cwd: workspace.path+'/.local/'+folder,
  originator: 'codex_remote_web',
  projectId: null,
  gitInfo: {branch:'fixture'},
  metadata: index === 0 ? null : {project_path:null},
}));
const rows = [
  ...samples,
  {id:'registered',name:'Registered workspace task',cwd:workspace.path,originator:'codex_remote_web',projectId:null},
  {id:'web-assigned',name:'Saved project task',cwd:samples[0].cwd,originator:'codex_remote_web',projectId:null,metadata:{project_path:workspace.path}},
  {id:'native-assigned',name:'Native project task',cwd:samples[0].cwd,originator:'codex_remote_web',projectId:'native-web'},
  {id:'external',name:'External CLI task',cwd:'C:/external/real-project',originator:'codex_cli',projectId:null},
  {id:'legacy',name:'Legacy Web task',cwd:'C:/external/legacy-web',originator:'codex_remote_web'},
].map((row,index)=>({...row,createdAt:100-index,recencyAt:100-index}));

const labels = {
  'zh-CN': {sidebar:'左侧栏',show:'展开左侧栏',newTask:'＋ 新任务',none:'无项目',project:'项目：',assigned:'归属项目：',cwd:'当前工作目录：'},
  en: {sidebar:'Left sidebar',show:'Expand left sidebar',newTask:'＋ New task',none:'No project',project:'Project: ',assigned:'Assigned project: ',cwd:'Current working directory: '},
} as const;

test.use({serviceWorkers:'block'});
for (const width of [1440,390]) for (const locale of ['zh-CN','en'] as const) {
  test(`projectless QA history stays usable at ${width}px (${locale})`, async ({page}, info) => {
    const l = labels[locale];
    const unexpected: string[] = [];
    const errors: string[] = [];
    page.on('pageerror',error=>errors.push(error.message));
    page.on('console',message=>{if(message.type()==='error')errors.push(message.text());});
    await page.setViewportSize({width,height:900});
    await page.addInitScript(language=>{
      localStorage.setItem('codex-web:locale:v1',language);
      window.EventSource = class extends EventTarget {
        constructor(url: string) {
          super();
          if (!/^\/api\/(?:state|sessions\/qa-\d+)\/events(?:\?|$)/.test(url)) throw Error('Unexpected SSE '+url);
          queueMicrotask(()=>this.dispatchEvent(new MessageEvent('ready',{data:'{}'})));
        }
        close(){}
      } as unknown as typeof EventSource;
    },locale);

    const origin = new URL(info.project.use.baseURL!).origin;
    await page.route('**/*',async route=>{
      const request = route.request(),url = new URL(request.url()), path = url.pathname;
      if (url.origin !== origin) {
        unexpected.push(request.method()+' '+url.href);
        return route.abort();
      }
      if (!path.startsWith('/api/')) return route.continue();

      let json: unknown;
      switch (path) {
        case '/api/auth/session': json={authenticated:true,csrfToken:'fixture'};break;
        case '/api/auth/renew': json={};break;
        case '/api/agents': json={agents:[]};break;
        case '/api/conversation-attention': json={coverage:{native:'observed',editor:'observed',canonical:'observed'},items:[]};break;
        case '/api/projects': json={projects:[workspace],workRoot:'C:/QA/work',desktopProjectlessRoot:'C:/QA/Documents/Codex'};break;
        case '/api/project-catalog': json={state:'ready',projects:[{id:'native-web',name:workspace.name,roots:[{path:workspace.path,workspaceId:workspace.id,available:true}]}],workspaces:[{workspaceId:workspace.id,nativeProjectId:'native-web',status:'synced'}]};break;
        case '/api/sessions': json={data:rows,nextCursor:null};break;
        case '/api/models': json={data:[]};break;
        case '/api/permission-modes': json={modes:[]};break;
        case '/api/account/usage': json={accountId:null,updatedAt:0,rateLimits:null,resetSupported:false};break;
        case '/api/last-task-settings': json={revision:0,lastUsed:null};break;
        case '/api/files': json={files:[]};break;
        default: {
          const binding=/^\/api\/harness\/v1\/conversations\/(qa-\d+)$/.exec(path);
          if(binding&&rows.some(row=>row.id===binding[1])){
            json={kind:'legacy_native',conversationId:binding[1]};
            break;
          }
          const match = /^\/api\/sessions\/(qa-\d+)(?:\/(open|cancel-release|release-on-leave|status))?$/.exec(path);
          const thread = rows.find(row=>row.id===match?.[1]);
          if (!thread) {
            unexpected.push(request.method()+' '+path);
            return route.fulfill({status:404,json:{error:'Unexpected request'}});
          }
          const snapshot = {thread:{...thread,turns:[]},project:null,metadata:thread.metadata,phase:'IDLE',pending:[],epoch:'fixture',revision:0,syncCursor:'fixture:0'};
          json = match?.[2]==='status'?{resync:false}:snapshot;
        }
      }
      return route.fulfill({json});
    });

    await page.goto('/');
    await expect(page.locator('html')).toHaveAttribute('lang',locale);
    const sidebar = page.getByRole('complementary',{name:l.sidebar});
    const expandLeft = page.getByRole('button',{name:l.show,exact:true});
    const newTask = sidebar.getByRole('link',{name:l.newTask,exact:true});
    const openSidebar = async ()=>{
      if (width===390) {
        await expandLeft.focus();
        await page.keyboard.press('Enter');
        await expect(newTask).toBeFocused();
      }
    };
    await openSidebar();

    const group = (name: string)=>sidebar.locator('.session-group').filter({has:page.getByRole('heading',{name,exact:true})});
    const projectless = group(l.none);
    const links = projectless.locator('.session-link');
    const screenshot = (state:string)=>page.screenshot({path:process.env.PROJECTLESS_QA_SCREENSHOTS
      ? join(process.env.PROJECTLESS_QA_SCREENSHOTS,`${locale}-${width}-${state}.png`)
      : info.outputPath(state+'.png'),animations:'disabled'});

    await expect(sidebar.locator('.session-group h3')).toHaveText([l.none,workspace.name,'real-project','legacy-web'],{timeout:5000});
    await expect(links).toHaveText(samples.map(sample=>sample.name));
    await expect(group(workspace.name).locator('.session-link')).toHaveText(['Registered workspace task','Saved project task','Native project task']);
    await expect(group('real-project').getByRole('link',{name:'External CLI task'})).toBeVisible();
    await expect(group('legacy-web').getByRole('link',{name:'Legacy Web task'})).toBeVisible();

    const summary = projectless.getByRole('button',{name:l.none,exact:true});
    await summary.focus();
    await page.keyboard.press('Enter');
    await expect(summary).toHaveAttribute('aria-expanded','false');
    await expect(summary).toBeFocused();
    await expect(links.first()).toBeHidden();
    await page.keyboard.press('Space');
    await expect(summary).toHaveAttribute('aria-expanded','true');
    await expect(summary).toBeFocused();
    await expect(links.first()).toBeVisible();
    await screenshot('groups');

    for (const sample of samples) {
      const link = projectless.getByRole('link',{name:sample.name,exact:true});
      await link.focus();
      await expect(link).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(page).toHaveURL('/sessions/'+sample.id);
      await expect(page.getByRole('heading',{level:1,name:sample.name,exact:true})).toBeVisible();
      await expect(page.locator('.session-project')).toHaveText(l.project+l.none);
      await expect(page.getByText(l.assigned+l.none,{exact:true})).toBeVisible();
      await expect(page.getByText(l.cwd+sample.cwd,{exact:true})).toBeVisible();
      if (width===390) {
        await expect(page.locator('.shell')).toHaveAttribute('data-drawer','');
        await expect(expandLeft).toBeFocused();
      } else {
        await expect(link).toHaveAttribute('aria-current','page');
      }
      if (sample===samples.at(-1)) await screenshot('detail');
      else await openSidebar();
    }
    if (width===390) {
      await openSidebar();
      await page.keyboard.press('Escape');
      await expect(expandLeft).toBeFocused();
      await expect(page.locator('.shell')).toHaveAttribute('data-drawer','');
    }
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    expect(unexpected).toEqual([]);
    expect(errors).toEqual([]);
  });
}
