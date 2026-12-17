import {test,expect} from '@playwright/test';

test('an editor reply opens a workspace file, stages a draft, and answers its own question once',async({page},info)=>{
  const answers:any[]=[],base='/api/agent-conversations/transcript';
  const body='[README.md:2](README.md:2)\n\n:::task-stub{title="Review the result"}\nRead the file before sending.\n:::';
  const catalog={models:[{id:'neon',label:'Gemini Neon'}],defaultModel:'neon'};
  const snapshot=()=>({id:'transcript',title:'Review project changes',agentId:'antigravity',model:'neon',version:answers.length+1,catalog,
    window:{positions:[1]},turns:[{id:'one',text:'Review the project',reply:body,status:answers.length?'completed':'running',
      permissionHistory:[{request:{id:'approved',native:{toolCallId:'check'},title:'Command review',options:[{id:'yes',kind:'allow_once',label:'Allow'}]},
        decision:'allow_once',automatic:true,response:'written',toolState:'failed'}],
      toolSteps:[{id:'edit',title:'Edit README.md',status:'completed',detail:'Before\none\nAfter\ntwo'},{id:'check',title:'Run checks',status:'failed'}],
      pending:answers.length?[]:[{kind:'input',id:'style',method:'elicitation/create',data:{mode:'form',message:'Choose a style',
        requestedSchema:{type:'object',properties:{style:{type:'string',title:'Style',enum:['brief','full']}},required:['style']}}}]}],
    sessionEvents:[{kind:'reply',text:'Background check finished',time:1700000000000}]});
  await page.addInitScript(()=>{localStorage.setItem('codex-web:locale:v1','en');window.EventSource=class extends EventTarget{constructor(){super();queueMicrotask(()=>this.dispatchEvent(new Event('ready')));}close(){}} as any;});
  await page.route('**/api/**',async route=>{
    const path=new URL(route.request().url()).pathname;
    let json:any={data:[],nextCursor:null};
    if(path==='/api/auth/session')json={authenticated:true,csrfToken:'fixture'};
    if(path==='/api/projects')json={projects:[],workRoot:'C:/synthetic'};
    if(path==='/api/project-catalog')json={state:'ready',projects:[],workspaces:[]};
    if(path==='/api/agents')json={agents:[{id:'antigravity',label:'Antigravity',view:'standard',available:true,permissionModes:['ask','auto','accept-edits','full-access'],conversation:true}]};
    if(path===base)json=snapshot();
    if(path.endsWith('/models'))json=catalog;
    if(path===base+'/permissions'){answers.push(route.request().postDataJSON());json=snapshot();}
    if(path==='/api/files')json={files:[{type:'file',path:'README.md',name:'README.md'}]};
    if(path==='/api/files/entry')json={path:'README.md',type:'file'};
    if(path==='/api/files/content')json={path:'README.md',text:'one\ntwo',binary:false};
    return route.fulfill({json});
  });
  await page.goto('/agent-conversations/transcript');
  const turn=page.locator('[data-turn-id="one"]');
  await turn.locator('summary').filter({hasText:'2'}).click();
  await expect(turn.getByText('Run checks')).toBeVisible();
  await expect(turn.getByText('· Failed',{exact:false})).toBeVisible();
  const question=turn.locator('[data-request-id="style"]');
  await question.getByRole('combobox').selectOption('brief');
  await question.locator('button.primary').click();
  await expect(turn.locator('details.agent-activity')).not.toHaveAttribute('open','');
  await expect(question).toHaveCount(0);expect(answers).toHaveLength(1);
  expect(answers[0]).toMatchObject({requestId:'style',turnId:'one',answer:{action:'accept',content:{style:'brief'}}});
  const trigger=page.locator('[data-next-turn-trigger="permission"]:visible');
  await expect(trigger).toContainText('Auto');
  await trigger.press('Enter');
  await expect(page.locator('[data-permission]')).toHaveCount(4);
  await page.locator('[data-permission=accept-edits]').press('Enter');
  await expect(trigger).toContainText('Auto-accept edits');
  await trigger.press('Enter');
  await page.locator('[data-permission=full-access]').press('Enter');
  await page.locator('[data-cancel-access]').press('Enter');
  await page.keyboard.press('Escape');
  await expect(trigger).toContainText('Auto-accept edits');
  await page.reload();
  const link=turn.getByRole('link',{name:'README.md:2'});
  await expect(link).toHaveAttribute('href',/\/api\/files\/content\?path=README.md#L2/);
  await link.click();
  await expect(page.locator('.git-panel')).toContainText('README.md');
  await turn.getByRole('button',{name:'Use as draft'}).click();
  await expect(page.locator('.composer textarea')).toHaveValue(/Read the file before sending/);
  await turn.locator('.agent-activity summary').press('Enter');
  await expect(turn.locator('.agent-activity ol>li').filter({hasText:'Run checks'})).toContainText('Allowed automatically by Web');
  await expect(page.getByText('Background check finished')).toBeVisible();
  await page.screenshot({path:info.outputPath('project-reply.png')});
  expect(answers).toHaveLength(1);
});

for(const [language,width] of [['zh-CN',390],['en',1440],['zh-CN',1440],['en',390]] as const){
  test('Antigravity activity precedes the reply and stays aligned '+language+' '+width,async({page},info)=>{
    const errors:string[]=[];
    page.on('pageerror',error=>errors.push(error.message));
    page.on('console',message=>{if(['warning','error'].includes(message.type()))errors.push(message.text());});
    await page.setViewportSize({width,height:850});
    await page.addInitScript(locale=>{
      localStorage.setItem('codex-web:locale:v1',locale);
      window.EventSource=class extends EventTarget{close(){}} as any;
    },language);
    const zh=language==='zh-CN';
    const snapshot={id:'review',title:zh?'检查项目文件':'Review project files',agentId:'antigravity',version:1,
      window:{positions:[1]},turns:[{id:'review-turn',text:zh?'检查项目文件':'Review project files',
        reply:zh?'已检查项目文件。':'Project review complete.',status:'completed',
        toolSteps:Array.from({length:36},(_,id)=>({id:String(id),title:'Read file '+id,status:'completed'})),
        permissionHistory:Array.from({length:6},(_,id)=>({request:{id:String(id),native:{toolCallId:String(id)},title:'Read file '+id,options:[]},response:'written'}))}],
      sessionEvents:Array.from({length:12},(_,i)=>({kind:'context',time:1700000000000+i,text:String(i*100)+' / 1048576'}))};
    await page.route('**/api/**',async route=>{
      const path=new URL(route.request().url()).pathname;
      const responses:Record<string,unknown>={
        '/api/auth/session':{authenticated:true,csrfToken:'qa'},'/api/projects':{projects:[],workRoot:'C:/synthetic'},
        '/api/project-catalog':{state:'ready',projects:[],workspaces:[]},'/api/files':{files:[]},
        '/api/agents':{agents:[{id:'antigravity',label:'Antigravity',view:'standard',available:true,permissionModes:['ask','auto','accept-edits','full-access'],conversation:true}]},
        '/api/agent-conversations/review':snapshot,
      };
      return route.fulfill({json:responses[path]??{data:[],nextCursor:null}});
    });
    await page.goto('/agent-conversations/review');
    const activity=page.locator('.agent-activity'),summary=activity.locator('summary');
    await expect(summary).toHaveText(/36.*6.*12/);
    await expect(page.locator('vite-error-overlay')).toHaveCount(0);
    expect(await page.title()).toBeTruthy();
    await expect(activity).not.toHaveAttribute('open','');
    const reply=page.locator('.message:not(.user) .message-body').getByText(snapshot.turns[0].reply,{exact:true});
    const a=(await activity.boundingBox())!,b=(await reply.boundingBox())!;
    expect(Math.abs(a.x-b.x)).toBeLessThan(2);
    expect(b.y-a.y-a.height).toBeGreaterThanOrEqual(8);
    await summary.focus();await summary.press('Enter');
    await expect(activity).toHaveAttribute('open','');
    await expect(activity.locator('.round-action-receipts li')).toHaveCount(6);
    await summary.press('Enter');
    await expect(summary).toBeFocused();
    await page.screenshot({path:info.outputPath('activity-'+language+'-'+width+'.png')});
    const picker=page.locator('[data-next-turn-trigger=permission]:visible');
    await picker.press('Enter');
    await expect(page.locator('[data-permission=auto]')).toHaveAttribute('aria-checked','true');
    await page.keyboard.press('End');
    await expect(page.locator('[data-permission=full-access]')).toBeFocused();
    await page.screenshot({path:info.outputPath('menu-'+language+'-'+width+'.png')});
    await page.keyboard.press('Enter');
    await page.locator('.next-turn-confirm button.danger').press('Enter');
    await expect(picker).toContainText(zh?'完全访问':'Full access');
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    expect(errors).toEqual([]);
  });
}
