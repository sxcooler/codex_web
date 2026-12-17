import {expect,test} from '@playwright/test';
import type {HarnessCommand,HarnessRun,HarnessTask} from '../src/harness.ts';
import {resolve} from 'node:path';
import type {AddressInfo} from 'node:net';
import type {ServerResponse} from 'node:http';
import {createServer} from 'vite';

const now='2026-11-30T07:10:00.000Z';
const project={id:'fixture',name:'Harness QA',path:'C:/synthetic/qa'};
const baseCommit='a'.repeat(40);
const projection={security:{admission:['Synthetic admission requirement'],requiredDuringExecution:['Synthetic execution constraint'],outputInspection:['Synthetic output inspection requirement']}};
const spec:HarnessRun={id:'spec-run',conversationId:'spec-conversation',step:'spec',adapter:'codex',round:0,status:'succeeded',startedAt:now,endedAt:now,output:'# Fixture Spec\nOriginal contract',digest:'spec-digest',manifest:{baseCommit,worktree:'C:/synthetic/qa-task',branch:'harness/source',model:'fixture-codex-a',effort:'high',projection}};
const blocked:HarnessRun={id:'review-run',conversationId:'review-conversation',step:'review',adapter:'antigravity',round:1,status:'blocked',startedAt:now,endedAt:now,parentId:spec.id,error:'Synthetic reviewer unavailable',manifest:{handoffDigest:'handoff-digest'}};
const finding={findingId:'api-contract',severity:'major' as const,location:'spec.md:2',evidence:'Required field omitted',suggestion:'Document the field'};
const models={data:[
  {model:'fixture-codex-a',displayName:'Fixture Codex A',isDefault:true,supportedReasoningEfforts:[{reasoningEffort:'medium'},{reasoningEffort:'high'}]},
  {model:'fixture-codex-b',displayName:'Fixture Codex B',supportedReasoningEfforts:[{reasoningEffort:'low'}]},
]};
const codexCatalog={models:models.data.map(item=>({id:item.model,label:item.displayName,efforts:item.supportedReasoningEfforts.map(effort=>effort.reasoningEffort)})),
  defaultModel:'fixture-codex-a',defaultEffort:'medium'};
const agyCatalog={models:[{id:'fixture-agy',label:'Fixture Antigravity',efforts:['high']}],defaultModel:'fixture-agy',defaultEffort:'high'};
const templates={defaultId:'spec-review-implement',templates:[
  {id:'spec-review-implement',version:1,revision:'a'.repeat(64),defaults:{}},
  {id:'review-first',version:2,revision:'b'.repeat(64),defaults:{review:{agent:'codex'}}},
]};
const coverage={adapters:[
  {id:'codex',version:'0.0.1',steps:['spec','review','respond','plan','implement'],admission:'native_checks_at_dispatch',checkedAt:now},
  {id:'antigravity',version:'0.0.1',steps:['spec','review','respond','plan'],admission:'managed_identity_required',checkedAt:now},
  {id:'local',version:'0.0.1',admission:'sandbox_checked_at_dispatch',checkedAt:now},
],dispatch:['codex','antigravity','local'].map(adapter=>({adapter,backgroundLimit:1,active:0}))};

// The current workbench hides workflows. Exercise the retained route for older servers.
test('the legacy workflow route submits review and approval through project commands',async({page})=>{
  const errors:string[]=[];
  page.on('pageerror',error=>errors.push(error.message));
  const commands:HarnessCommand[]=[];
  const evidence=process.env.CODEX_WEB_TEST_EVIDENCE_DIR??test.info().outputPath();
  let cursor=0;
  let task:HarnessTask|undefined;
  await page.route('**/api/**',async route=>{
    const request=route.request();
    const path=new URL(request.url()).pathname;
    const respond=(json:unknown,status=200)=>route.fulfill({status,json});
    if(path==='/api/auth/session')return respond({authenticated:true,activityWorkbench:false,csrfToken:'synthetic'});
    if(path==='/api/projects')return respond({projects:[project],workRoot:'C:/synthetic'});
    if(path==='/api/project-catalog')return respond({state:'ready',projects:[],workspaces:[]});
    if(path==='/api/sessions')return respond({data:[],nextCursor:null});
    if(path==='/api/models')return respond(models);
    if(path==='/api/harness/v1/adapters')return respond(coverage);
    if(path==='/api/agents/codex/models')return respond(codexCatalog);
    if(path==='/api/agents/antigravity/models')return respond(agyCatalog);
    if(path.endsWith('/templates'))return respond(templates);
    if(path.endsWith('/events'))return route.fulfill({status:200,contentType:'text/event-stream',body:'event: ready\ndata: {}\n\n'});
    if(path.endsWith('/snapshot'))return respond({cursor,tasks:task?[task]:[]});
    if(path.endsWith('/handoff'))return respond({text:'Frozen synthetic review handoff',digest:'handoff-digest',runId:blocked.id});
    if(path.endsWith('/diff'))return respond({baseCommit,files:['spec.md'],patch:'diff --git a/spec.md b/spec.md\n+Documented field'});
    if(path.endsWith('/commands')){
      expect(request.headers()['x-csrf-token']).toEqual('synthetic');
      const command=request.postDataJSON() as HarnessCommand;
      commands.push(command);
      expect(command.expectedVersion).toEqual(task?.version??0);
      cursor++;
      if(command.type==='create'){
        expect(command).toMatchObject({templateId:'review-first',templateRevision:'b'.repeat(64),selections:{
          spec:{agent:'codex',model:'fixture-codex-a',effort:'high'},review:{agent:'antigravity',model:'fixture-agy',effort:'high'},
        }});
        task={id:'fixture-task',projectId:project.id,title:command.title!,requirements:command.text,
          template:templates.templates[1] as HarnessTask['template'],selections:command.selections as HarnessTask['selections'],
          version:cursor,status:'blocked',step:'review',round:1,updatedAt:now,runs:[spec,blocked],findings:[],responses:[]};
      }else if(command.type==='manual_review'&&task?.step==='review'){
        expect(JSON.parse(command.text!).findings).toEqual([expect.objectContaining(finding)]);
        task={...task,version:cursor,status:'blocked',step:'respond',findings:[finding],runs:[...task.runs,{...blocked,id:'manual-review',status:'succeeded',adapter:'human',error:undefined,output:command.text}]};
      }else if(command.type==='manual_review'){
        const {responses}=JSON.parse(command.text!);
        expect(responses).toEqual([{findingId:finding.findingId,disposition:'accept',reason:'Updated in the revised Spec'}]);
        task={...task!,version:cursor,status:'needs_you',gate:'before_plan',responses,runs:[...task!.runs,{...blocked,id:'manual-response',parentId:'manual-review',step:'respond',status:'succeeded',adapter:'human',error:undefined,output:command.text}]};
      }else if(command.type==='approve'){
        task={...task!,version:cursor,status:'ready',step:'verify',gate:undefined,runs:[...task!.runs,{...spec,id:'verify-run',step:'verify',adapter:'local',parentId:'manual-review',output:'Synthetic verification: 12 passed'}]};
      }else if(command.type==='accept'){
        task={...task!,version:cursor,status:'completed'};
      }
      return respond(task,202);
    }
    return respond({});
  });
  await page.goto('/harness');
  await expect(page.getByRole('heading',{name:'编排任务',exact:true})).toBeVisible();
  await expect(page).toHaveTitle('Codex Web');
  await page.getByLabel('任务标题').fill('验证审阅交接');
  await page.getByLabel('任务需求').fill('保留只读审阅和人工门禁');
  await page.getByText('步骤执行配置',{exact:true}).click();
  await page.getByRole('combobox',{name:'工作流模板'}).selectOption('review-first');
  const createModel=page.getByRole('combobox',{name:'模型',exact:true}),createEffort=page.getByRole('combobox',{name:'推理强度',exact:true});
  await expect(createModel).toHaveValue('');
  await createModel.selectOption('fixture-codex-a');
  await createEffort.selectOption('high');
  await createModel.focus();await page.keyboard.press('Tab');
  await expect(createEffort).toBeFocused();
  await page.screenshot({path:resolve(evidence,'desktop-workflow-settings-zh.png')});
  const step=page.getByRole('combobox',{name:'步骤',exact:true});
  await step.selectOption('implement');
  await expect.poll(()=>page.getByRole('combobox',{name:'Agent',exact:true}).locator('option[value="antigravity"]').evaluate(option=>(option as HTMLOptionElement).disabled)).toBe(true);
  await step.selectOption('review');
  await page.getByRole('combobox',{name:'Agent',exact:true}).selectOption('antigravity');
  await createModel.selectOption('fixture-agy');
  await createEffort.selectOption('high');
  await step.selectOption('spec');
  await expect(createModel).toHaveValue('fixture-codex-a');
  await page.getByRole('button',{name:'创建任务',exact:true}).click();
  await expect(page).toHaveURL(/\/harness\?project=fixture&task=fixture-task$/);
  await page.getByText('步骤执行配置',{exact:true}).click();
  await expect(page.getByText(/编写 Spec.*fixture-codex-a.*high/)).toBeVisible();
  await page.getByText('原始任务需求',{exact:true}).click();
  await expect(page.getByLabel('原始任务需求')).toHaveText('保留只读审阅和人工门禁');
  const actions=page.getByRole('region',{name:'任务操作'});
  await expect(actions.getByText('Synthetic reviewer unavailable',{exact:true})).toBeVisible();
  await actions.getByText('冻结审阅包',{exact:true}).click();
  await actions.getByRole('button',{name:'读取审阅包'}).click();
  await expect(actions.getByLabel('冻结审阅包')).toHaveValue('Frozen synthetic review handoff');
  await page.context().grantPermissions(['clipboard-read','clipboard-write'],{origin:new URL(page.url()).origin});
  await actions.getByRole('button',{name:'复制审阅包'}).click();
  await expect(actions.getByRole('status').filter({hasText:'已复制'})).toBeVisible();
  await actions.getByText('冻结审阅包',{exact:true}).first().click();
  await page.getByRole('button',{name:'人工审阅',exact:true}).click();
  await page.getByRole('button',{name:'添加意见'}).click();
  await page.getByLabel('意见 ID').fill(finding.findingId);
  await page.getByLabel('严重程度').selectOption(finding.severity);
  await page.getByLabel('位置',{exact:true}).fill(finding.location);
  await page.getByLabel('证据',{exact:true}).fill(finding.evidence);
  await page.getByLabel('建议',{exact:true}).fill(finding.suggestion);
  await page.getByRole('button',{name:'提交人工审阅'}).click();
  await expect(page.getByText(finding.evidence,{exact:true})).toBeVisible();
  await page.getByText('导入回应 JSON',{exact:true}).click();
  const revisedSpec='# Revised fixture Spec\nRequired field added';
  await page.getByLabel('JSON 内容').fill('{invalid json}');
  await page.getByRole('button',{name:'提交 JSON'}).click();
  await expect(page.getByText(/请提供包含 spec 字符串/)).toBeVisible();
  await page.getByLabel('选择 JSON 文件').setInputFiles({name:'response.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify({spec:revisedSpec,responses:[{findingId:finding.findingId,disposition:'accept',reason:'Updated in the revised Spec'}]}))});
  await expect(page.getByLabel('JSON 内容')).toHaveValue(/Required field added/);
  await page.getByRole('button',{name:'提交 JSON'}).click();
  await expect(page.getByText('Updated in the revised Spec',{exact:true})).toBeVisible();
  await actions.getByRole('button',{name:'附理由打回'}).click();
  await expect(actions.getByLabel('决定理由',{exact:true})).toBeFocused();
  expect(commands).toHaveLength(3);
  await page.keyboard.press('Tab');
  const desktopApprove=actions.getByRole('button',{name:'确认定稿并生成 Plan'});
  await expect(desktopApprove).toBeFocused();
  await expect(desktopApprove).toHaveCSS('outline-color','rgb(130, 217, 180)');
  await expect(desktopApprove).toHaveCSS('outline-style','solid');
  await expect(desktopApprove).toHaveCSS('outline-width','2px');
  expect(await desktopApprove.evaluate(button=>button.nextElementSibling!.getBoundingClientRect().left-button.getBoundingClientRect().right)).toBe(8);
  await page.screenshot({path:resolve(evidence,'desktop-focus-zh.png')});
  await actions.getByRole('link',{name:'查看审阅对照'}).click();
  await page.getByText('Spec 差异',{exact:true}).click();
  await expect(page.getByLabel('Spec 差异')).toContainText('Required field added');
  await page.screenshot({path:resolve(evidence,'desktop-review-zh.png')});
  await page.locator('[data-run-id="spec-run"]').click();
  const inspector=page.getByRole('region',{name:'运行详情 · 编写 Spec'});
  await expect(inspector.getByLabel('原始产物')).toHaveText(spec.output!);
  await inspector.getByText('运行清单',{exact:true}).click();
  for(const name of ['准入要求','运行中约束','事后检查要求'])await expect(inspector.getByRole('heading',{name,exact:true})).toBeVisible();
  for(const requirement of Object.values(projection.security).flat())await expect(inspector.getByText(requirement,{exact:true})).toBeVisible();
  await inspector.getByRole('heading',{name:'准入要求'}).evaluate(element=>element.scrollIntoView({block:'center'}));
  await page.screenshot({path:resolve(evidence,'desktop-security-projection-zh.png')});
  await expect(page.locator('[data-run-id="manual-review"]')).toHaveAttribute('data-parent-id','spec-run');
  await page.getByRole('button',{name:'确认定稿并生成 Plan'}).click();
  await expect(page.getByRole('region',{name:'验证证据'}).getByText('Synthetic verification: 12 passed',{exact:true})).toBeVisible();
  await page.getByText('任务 Git 差异',{exact:true}).click();
  await page.getByRole('button',{name:'读取 Git 差异'}).click();
  await expect(page.getByLabel('任务 Git 差异')).toContainText('+Documented field');
  await page.getByLabel('任务 Git 差异').evaluate(element=>element.scrollIntoView({block:'center'}));
  await page.screenshot({path:resolve(evidence,'desktop-verification-zh.png')});
  await page.setViewportSize({width:390,height:844});
  await page.getByRole('button',{name:'验收通过'}).evaluate(element=>element.scrollIntoView({block:'center'}));
  await page.screenshot({path:resolve(evidence,'mobile-acceptance-zh.png')});
  await page.getByRole('button',{name:'验收通过'}).click();
  await expect(page.getByRole('heading',{name:'已完成',exact:true})).toBeVisible();
  expect(commands.map(command=>command.type)).toEqual(['create','manual_review','manual_review','approve','accept']);
  expect(new Set(commands.map(command=>command.commandId)).size).toBe(5);
  expect(errors).toEqual([]);
  await expect(page.locator('vite-error-overlay')).toHaveCount(0);
});

test.describe('workbench live events and narrow keyboard controls',()=>{
  test.use({locale:'en-US',viewport:{width:390,height:844}});

  test('reconnects from a fresh cursor, forks an approved checkpoint candidate and reconciles a run',async({page})=>{
    const evidence=process.env.CODEX_WEB_TEST_EVIDENCE_DIR??test.info().outputPath();
    const errors:string[]=[],streams=new Set<ServerResponse>(),after:string[]=[],commands:HarnessCommand[]=[],nativeWrites:string[]=[];
    page.on('pageerror',error=>errors.push(error.message));
    const readyReview:HarnessRun={...blocked,id:'review-ok',status:'succeeded',error:undefined,output:'{"findings":[]}'};
    const parentRun:HarnessRun={...spec,binding:{nativeSessionId:'source-native-fixture'},subagents:[{nativeSessionId:'fixture-subagent',status:'completed'}]};
    const root:HarnessTask={id:'source',projectId:project.id,title:'Reviewed implementation',model:'fixture-codex-a',effort:'high',version:1,status:'needs_you',gate:'before_plan',step:'review',round:1,updatedAt:now,runs:[parentRun,readyReview],findings:[],responses:[]};
    const unknown:HarnessTask={...root,id:'unknown',title:'Lost verification',status:'unknown',step:'verify',gate:undefined,runs:[{...spec,id:'lost-run',step:'verify',adapter:'local',status:'unknown',output:undefined,digest:undefined,error:'Writer termination is unconfirmed'}]};
    const lostPlan:HarnessTask={...unknown,id:'lost-plan',title:'Lost Plan generation',step:'plan',runs:[{...unknown.runs[0],id:'lost-plan-run',adapter:'codex',step:'plan'}]};
    const disagreement:HarnessTask={...root,id:'disputed',title:'Unresolved review feedback',gate:'disagreement',findings:[finding],responses:[{findingId:finding.findingId,disposition:'dispute',reason:'Author requires a decision'}]};
    const native:HarnessTask={...root,id:'native',title:'Native approval task',status:'running',gate:undefined,step:'plan',attention:{nativeSessionId:'native-fixture',requestId:'approval:1',turnId:'plan-turn',kind:'approval'}};
    let cursor=1,tasks=[root],modelReads=0;
    const publishComparison=(failed:boolean)=>{
      tasks=tasks.map(task=>{
        if(task.id!=='source'&&task.id!=='forked')return task;
        const blocked=failed&&task.id==='forked';
        const verify:HarnessRun={...spec,id:task.id+'-verify',adapter:'local',step:'verify',round:0,parentId:task.runs.filter(run=>run.step!=='verify').at(-1)?.id,status:blocked?'failed':'succeeded',output:blocked?'Synthetic alternative test failed':'Synthetic verification passed',error:blocked?'Fixture verification exited 1':undefined,manifest:blocked?{}:{verifiedDiff:'a'.repeat(64)}};
        return {...task,version:task.version+1,status:blocked?'blocked':'ready',step:'verify',gate:undefined,runs:[...task.runs.filter(run=>run.step!=='verify'),verify]};
      });
      cursor++;
      for(const stream of streams)stream.write(`id: ${cursor}\nevent: change\ndata: ${JSON.stringify({cursor,taskId:root.id})}\n\n`);
    };
    const other={id:'other',name:'Other project',path:'C:/synthetic/other'};
    let hold=false,held:ServerResponse|undefined;
    const server=await createServer({cacheDir:resolve(evidence,'vite'),server:{host:'127.0.0.1',port:0,hmr:false},plugins:[{name:'harness-live-fixture',configureServer(vite){
      vite.middlewares.use((req,res,next)=>{
        const url=new URL(req.url!,'http://fixture'),path=url.pathname;
        if(!path.startsWith('/api/'))return next();
        const reply=(json:unknown,status=200)=>{if(!res.destroyed)res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(json));};
        if(path.endsWith('/events')){
          res.writeHead(200,{'content-type':'text/event-stream'});res.write(': connected\n\n');
          if(path.startsWith('/api/sessions/'))res.write('event: ready\ndata: {}\n\n');
          if(path.includes('/projects/fixture/')){after.push(url.searchParams.get('after')??'');streams.add(res);res.once('close',()=>streams.delete(res));}
          return;
        }
        if(path==='/api/auth/session')return reply({authenticated:true,activityWorkbench:false,csrfToken:'fixture'});
        if(path==='/api/projects')return reply({projects:[project,other],workRoot:'C:/synthetic'});
        if(path==='/api/project-catalog')return reply({state:'ready',projects:[],workspaces:[]});
        if(path==='/api/sessions')return reply({data:[],nextCursor:null});
        if(path==='/api/models'){modelReads++;return reply(models);}
        if(path==='/api/harness/v1/adapters')return reply(coverage);
        if(path==='/api/agents/codex/models'){modelReads++;return reply(codexCatalog);}
        if(path==='/api/agents/antigravity/models')return reply(agyCatalog);
        if(path.endsWith('/templates'))return reply(templates);
        if(path==='/api/harness/v1/conversations/native-fixture')return reply({kind:'run',projectId:project.id,taskId:native.id,conversationId:'conversation-fixture',runId:'plan-run',step:'plan',adapter:'codex'});
        if(path==='/api/harness/v1/conversations/legacy-fixture')return reply({kind:'legacy_native',conversationId:'legacy-fixture'});
        if (path.endsWith('/runs/spec-run/conversation')&&url.searchParams.get('subagentId')==='fixture-subagent') {
          return reply({conversationUrl:'/sessions/fixture-subagent',messages:[{id:'fixture-child-answer',role:'agent',text:'Synthetic child evidence'}]});
        }
        if(path==='/api/sessions/native-fixture')return reply({thread:{id:'native-fixture',name:'Native fixture',turns:[{id:'plan-turn',status:'inProgress',items:[]}]},phase:'RUNNING',pending:[{requestId:'approval:1',method:'item/commandExecution/requestApproval',params:{turnId:'plan-turn',itemId:'command-1',command:'fixture approval command'}}],inputAnswers:{},activeTurnId:'plan-turn',epoch:'fixture',revision:0,syncCursor:'fixture:0',history:{nextCursor:null}});
        if(path==='/api/sessions/legacy-fixture')return reply({thread:{id:'legacy-fixture',name:'Legacy fixture',turns:[]},phase:'IDLE',pending:[],inputAnswers:{},epoch:'legacy',revision:0,syncCursor:'legacy:0',history:{nextCursor:null}});
        if(path.includes('/sessions/native-fixture/')&&req.method==='POST'){
          if(path.endsWith('/requests/approval%3A1/respond')||path.endsWith('/cancel-release')||path.endsWith('/release-on-leave'))nativeWrites.push(path);
          return reply({phase:'RUNNING',epoch:'fixture'});
        }
        if(path.endsWith('/snapshot')){
          if(path.includes('/projects/other/'))return reply({cursor:0,tasks:[]});
          if(hold){held=res;return;}
          return reply({cursor,tasks});
        }
        if(path.endsWith('/comparison')){
          const strategy=url.searchParams.get('strategy');
          const fork=tasks.find(task=>task.forkedFrom);
          const branches=tasks.filter(task=>task.id===root.id||task===fork).map(task=>{
            const run=task.runs.filter(item=>item.step==='verify').at(-1);
            return {taskId:task.id,title:task.title,taskStatus:task.status,step:task.step,comparable:true,accepted:task.status==='completed',
              outcome:!run?'pending':run.status==='succeeded'?'verified':'blocked',
              verification:run&&{runId:run.id,status:run.status,current:true,output:run.output,error:run.error}};
          });
          const status=branches.some(branch=>branch.outcome==='pending')?'pending':strategy==='collect_all'?'collected':branches.some(branch=>branch.outcome==='blocked')?'blocked':'succeeded';
          return reply({strategy,cursor,groups:fork?[{checkpoint:fork.forkedFrom,status,branches}]:[]});
        }
        if(path.endsWith('/commands')){
          let body='';req.setEncoding('utf8');req.on('data',chunk=>{body+=chunk;});req.on('end',()=>{
            const command=JSON.parse(body) as HarnessCommand,current=tasks.find(task=>task.id===command.taskId)!;
            if(current.version!==command.expectedVersion)return reply({error:'Task version has changed'},409);
            commands.push(command);cursor++;
            const stopped=command.type==='reconcile'?JSON.parse(command.text!).evidence as string:undefined;
            let update:HarnessTask;
            if (command.type==='freeze_join') {
              const join=command.join!;
              update={...current,version:current.version+1,joins:[{id:'join-fixture',...join,strategy:join.strategy!,
                checkpoint:tasks.find(task=>task.id==='forked')!.forkedFrom!,status:'pending',openedAt:now}]};
            } else if(command.type==='resolve_join') {
              const join=current.joins!.at(-1)!;
              update={...current,version:current.version+1,joins:[{...join,status:'succeeded',closedAt:now}]};
            } else {
              update=command.type==='fork'?{...root,id:'forked',title:command.title!,variant:command.text,selections:command.selections as HarnessTask['selections'],version:0,runs:[],forkedFrom:{taskId:root.id,runId:spec.id,reviewRunId:readyReview.id,baseCommit,specDigest:spec.digest!}}:{...current,version:current.version+1,status:stopped?'blocked':'queued',gate:undefined,note:stopped??command.text,runs:stopped?current.runs.map(run=>({...run,reconciliation:{outcome:'stopped',evidence:stopped}})):current.runs};
            }
            tasks=command.type==='fork'?[...tasks,update]:tasks.map(task=>task.id===update.id?update:task);
            for(const stream of streams)stream.write(`id: ${cursor}\nevent: change\ndata: ${JSON.stringify({cursor,taskId:update.id})}\n\n`);
            reply(update,202);
          });
          return;
        }
        reply({});
      });
    }}]});
    const closeStreams=()=>{for(const stream of streams)stream.end();};
    try{
      await server.listen();
      const origin=`http://127.0.0.1:${(server.httpServer!.address() as AddressInfo).port}`;
      await page.goto(origin);
      await page.locator('[data-panel-toggle="left"]').click();
      await page.keyboard.press('Escape');
      await expect(page.locator('[data-panel-toggle="left"]')).toBeFocused();
      await page.keyboard.press('Enter');
      await page.getByRole('link',{name:/^Needs you/}).click();
      await expect(page.getByRole('heading',{name:'Workflows',exact:true})).toBeVisible();
      await expect(page.getByText('Event stream connected')).toBeVisible();
      expect(after).toEqual(['1']);
      await page.screenshot({path:resolve(evidence,'mobile-board-en.png')});
      await page.setViewportSize({width:1440,height:900});
      await page.screenshot({path:resolve(evidence,'desktop-board-en.png')});
      await page.setViewportSize({width:390,height:844});
      closeStreams();
      await expect(page.getByText('Event stream disconnected. Showing the last synced state.')).toBeVisible();
      await expect(page.getByRole('region',{name:'Workflow requests'}).getByRole('link',{name:/Reviewed implementation/})).toBeVisible();
      await page.screenshot({path:resolve(evidence,'mobile-disconnected-en.png')});
      cursor=4;tasks=[root,unknown];
      await expect(page.getByRole('region',{name:'Workflow requests'}).getByRole('link',{name:/Lost verification/})).toBeVisible();
      await expect.poll(()=>after).toEqual(['1','4']);
      cursor=9;tasks=[root,unknown,lostPlan,disagreement,native];
      for(const stream of streams)stream.write('event: snapshot_required\ndata: {}\n\n');
      await expect(page.getByRole('region',{name:'Workflow requests'}).getByRole('link',{name:/Unresolved review feedback/})).toBeVisible();
      await expect.poll(()=>after).toEqual(['1','4','9']);

      await page.getByRole('region',{name:'Workflow requests'}).getByRole('link',{name:/Native approval task/}).click();
      const approval=page.getByRole('article').getByRole('link',{name:'Open native tool approval'});
      await expect(approval).toHaveAttribute('href','/sessions/native-fixture?notification=1&requestId=approval%3A1&turnId=plan-turn&kind=approval');
      await approval.click();
      await expect(page).toHaveURL(/\/sessions\/native-fixture(?:\?|$)/);
      await expect(page.getByText('fixture approval command',{exact:true})).toBeVisible();
      const sessionContext=page.getByRole('navigation',{name:'Linked orchestration task'});
      await expect(sessionContext.getByText('Codex · Generate Plan')).toBeVisible();
      await page.screenshot({path:resolve(evidence,'mobile-native-en.png')});
      await page.getByRole('button',{name:'Allow once'}).click();
      await sessionContext.getByRole('link',{name:'Back to workbench task'}).click();
      await expect(page).toHaveURL(/project=fixture&task=native$/);
      await expect(page.getByRole('heading',{level:2,name:'Native approval task'})).toBeFocused();
      expect(nativeWrites).toEqual(['/api/sessions/native-fixture/requests/approval%3A1/respond']);

      await page.getByRole('region',{name:'Workflow requests'}).getByRole('link',{name:/Reviewed implementation/}).click();
      await expect(page.getByRole('heading',{name:'Reviewed implementation',exact:true})).toBeFocused();
      await expect(page.getByLabel('Comparison policy')).toHaveCount(0);
      await page.keyboard.press('Tab');
      await expect(page.locator('.harness-task-detail > details.harness-agent-options > summary')).toBeFocused();
      await page.keyboard.press('Tab');
      const reviewLink=page.getByRole('link',{name:'View review comparison'});
      await expect(reviewLink).toBeFocused();
      await expect(reviewLink).toHaveCSS('outline-color','rgb(130, 217, 180)');
      await expect(reviewLink).toHaveCSS('outline-style','solid');
      await expect(reviewLink).toHaveCSS('outline-width','2px');
      const approve=page.getByRole('button',{name:'Approve final Spec and generate Plan'}),revise=page.getByRole('button',{name:'Request changes with reason'});
      const spacing=await approve.evaluate((button)=>{
        const first=button.getBoundingClientRect(),next=button.nextElementSibling!.getBoundingClientRect();
        return next.y>first.y?next.top-first.bottom:next.left-first.right;
      });
      expect(spacing).toBe(6);
      await page.screenshot({path:resolve(evidence,'mobile-focus-en.png')});
      const checkpointRegion=page.getByRole('region',{name:'Review checkpoint'}),readsBefore=modelReads;
      await checkpointRegion.getByText('Fork the reviewed Spec',{exact:true}).click();
      await checkpointRegion.getByLabel('Fork task title').fill('Alternate implementation');
      await checkpointRegion.getByLabel('Fork direction').fill('Exercise the alternate data path.');
      await checkpointRegion.getByText('Step execution settings',{exact:true}).click();
      await expect.poll(()=>modelReads).toBeGreaterThan(readsBefore);
      await checkpointRegion.getByRole('combobox',{name:'Step',exact:true}).selectOption('implement');
      const forkAgent=checkpointRegion.getByRole('combobox',{name:'Agent',exact:true});
      const forkModel=checkpointRegion.getByRole('combobox',{name:'Model',exact:true}),forkEffort=checkpointRegion.getByRole('combobox',{name:'Reasoning effort',exact:true});
      await expect(forkAgent.locator('option:checked')).toHaveText('Inherit from source task · Codex');
      expect(await forkAgent.locator('option[value=antigravity]').evaluate(option=>(option as HTMLOptionElement).disabled)).toBe(true);
      await expect(forkModel).toHaveValue('fixture-codex-a');
      await expect(forkEffort).toHaveValue('high');
      await forkModel.selectOption('fixture-codex-b');
      await expect(forkEffort).toHaveValue('');
      await expect(forkEffort.getByRole('option',{name:'high',exact:true})).toHaveCount(0);
      await forkEffort.selectOption('low');
      await forkModel.focus();await page.keyboard.press('Tab');
      await expect(forkEffort).toBeFocused();
      await forkEffort.evaluate(element=>element.scrollIntoView({block:'center'}));
      await page.screenshot({path:resolve(evidence,'mobile-workflow-fork-settings-en.png')});
      await checkpointRegion.getByRole('button',{name:'Create forked task'}).click();
      await expect(page).toHaveURL(/project=fixture&task=forked$/);
      await expect(page.getByRole('heading',{level:2,name:'Alternate implementation',exact:true})).toBeFocused();
      await expect(approve).toBeEnabled();
      await expect(page.getByText('Verification for tasks from this checkpoint')).toBeVisible();
      await expect(page.getByLabel('Comparison policy')).toHaveValue('all_success');
      await expect(page.getByText('Waiting for branch results',{exact:true})).toBeVisible();
      await page.getByText('Fork direction',{exact:true}).click();
      await expect(page.getByLabel('Fork direction')).toHaveText('Exercise the alternate data path.');
      await expect(page.getByLabel('Spec under review')).toHaveText(spec.output!);
      expect(commands.map(command=>command.type)).toEqual(['fork']);
      expect(commands[0]).toMatchObject({selections:{implement:{agent:'codex',model:'fixture-codex-b',effort:'low'}}});
      const configComparison=page.getByRole('region',{name:'Verification for tasks from this checkpoint'});
      for (const summary of await configComparison.getByText('Step execution settings',{exact:true}).all()) await summary.click();
      await expect(configComparison.getByText(/Implement.*fixture-codex-a.*high/)).toBeVisible();
      await expect(configComparison.getByText(/Implement.*fixture-codex-b.*low/)).toBeVisible();
      const topology=page.getByRole('region',{name:'Conversation and run topology'});
      const zoomIn=topology.getByRole('button',{name:'Zoom in'});
      await zoomIn.focus();await page.keyboard.press('Enter');
      await expect(topology.getByRole('status')).toHaveText('125%');
      const graph=topology.getByRole('region',{name:'Scrollable topology'});
      expect(await graph.evaluate(element=>element.scrollWidth>element.clientWidth)).toBe(true);
      const source=graph.getByRole('link',{name:/Fork source.*Reviewed implementation/});
      await expect(source).toHaveAttribute('href','/harness?project=fixture&task=source');
      await source.click();
      await expect(page).toHaveURL(/task=source$/);
      const branch=graph.getByRole('link',{name:/Checkpoint fork.*Alternate implementation/});
      await expect(branch.locator('..')).toHaveCSS('border-left-style','dashed');
      const subagent=graph.getByRole('button',{name:/Native subagent session.*fixture-subagent.*completed/});
      await expect(subagent.locator('..')).toHaveCSS('border-left-style','dotted');
      await subagent.click();
      const inspector=topology.getByRole('region',{name:'Run details · Write Spec'});
      await expect(inspector).toBeFocused();
      await expect(inspector.getByRole('link',{name:'Open native Codex session'})).toHaveAttribute('href','/sessions/fixture-subagent');
      await expect(inspector.getByText('fixture-subagent',{exact:true})).toBeVisible();
      await inspector.getByText('Run manifest',{exact:true}).click();
      for(const name of ['Admission requirements','Execution constraints','Output inspection requirements'])await expect(inspector.getByRole('heading',{name,exact:true})).toBeVisible();
      await inspector.getByRole('heading',{name:'Execution constraints'}).evaluate(element=>element.scrollIntoView({block:'center'}));
      await page.screenshot({path:resolve(evidence,'mobile-security-projection-en.png')});
      await topology.getByRole('heading',{name:'Conversation and run topology'}).evaluate(element=>element.scrollIntoView({block:'start'}));
      await page.screenshot({path:resolve(evidence,'mobile-source-topology-en.png')});
      await branch.click();
      await expect(page).toHaveURL(/task=forked$/);
      await zoomIn.click();
      await topology.getByRole('button',{name:'Zoom out'}).click();
      await expect(topology.getByRole('status')).toHaveText('100%');
      await zoomIn.click();
      await topology.getByRole('button',{name:'Fit view'}).click();
      await expect(topology.getByRole('status')).toHaveText('100%');
      await topology.getByRole('heading',{name:'Conversation and run topology'}).evaluate(element=>element.scrollIntoView({block:'start'}));
      await page.screenshot({path:resolve(evidence,'mobile-fork-topology-en.png')});

      const policy=page.getByLabel('Comparison policy');
      const comparison=page.getByRole('region',{name:'Verification for tasks from this checkpoint'});
      publishComparison(true);
      await expect(comparison.getByText('Branch verification blocked',{exact:true})).toBeVisible();
      await policy.selectOption('collect_all');
      await expect(comparison.getByText('Branch outcomes collected',{exact:true})).toBeVisible();
      await expect(comparison.getByText('Synthetic alternative test failed',{exact:true})).toBeVisible();
      await policy.evaluate(element=>element.scrollIntoView({block:'start'}));
      await page.screenshot({path:resolve(evidence,'mobile-comparison-collected-en.png')});
      await policy.selectOption('all_success');
      publishComparison(false);
      await expect(comparison.getByText('All branches verified',{exact:true})).toBeVisible();
      await page.setViewportSize({width:1440,height:900});
      await policy.evaluate(element=>element.scrollIntoView({block:'start'}));
      await page.screenshot({path:resolve(evidence,'desktop-comparison-verified-en.png')});
      await page.setViewportSize({width:390,height:844});
      await page.getByRole('link',{name:/Open source task/}).click();
      const freezeSection=page.getByRole('region',{name:'Review checkpoint'});
      await freezeSection.locator('summary').filter({hasText:'Freeze branch set'}).click();
      await freezeSection.getByLabel('Join name').fill('Stable comparison');
      const branches=freezeSection.getByLabel('Branches to include');
      await branches.selectOption('forked');
      await branches.evaluate(element=>element.scrollIntoView({block:'center'}));
      await page.screenshot({path:resolve(evidence,'mobile-frozen-join-en.png')});
      await freezeSection.getByRole('button',{name:'Freeze branch set'}).click();
      await expect(freezeSection.getByText(/Stable comparison.*Waiting for branch results/)).toBeVisible();
      expect(commands.at(-1)).toMatchObject({type:'freeze_join',join:{name:'Stable comparison',branchIds:['source','forked'],strategy:'all_success'}});
      await freezeSection.getByRole('button',{name:'Check and collect branch results'}).click();
      await expect(freezeSection.getByText(/Stable comparison.*All branches verified/)).toBeVisible();
      expect(commands.at(-1)).toMatchObject({type:'resolve_join',joinId:'join-fixture'});

      await page.getByRole('region',{name:'Workflow requests'}).getByRole('link',{name:/Unresolved review feedback/}).click();
      await expect(page.getByRole('article').getByText('Author requires a decision')).toBeVisible();
      await page.getByLabel('Decision reason (required)').fill('Clarify the required field before implementation.');
      await revise.click();
      await expect(page.getByRole('region',{name:'Task board'}).getByRole('heading',{name:'Queued'})).toBeVisible();
      expect(commands.at(-1)).toMatchObject({type:'revise',text:'Clarify the required field before implementation.'});
      await page.getByRole('region',{name:'Workflow requests'}).getByRole('link',{name:/Lost verification/}).click();
      await expect(page.getByLabel('Outcome of the original run')).toHaveCount(0);
      await expect(page.getByLabel('Verified raw artifact')).toHaveCount(0);
      await expect(page.getByText('Confirm the previous verification process stopped and record evidence before retrying verification.')).toBeVisible();
      await page.getByLabel('Terminal evidence').fill('Local verifier log confirms original writer stopped.');
      await page.getByRole('region',{name:'Task actions'}).evaluate(element=>element.scrollIntoView({block:'center'}));
      await page.screenshot({path:resolve(evidence,'mobile-verification-reconciliation-en.png')});
      await page.getByRole('button',{name:'Submit reconciliation'}).click();
      await expect(page.getByRole('button',{name:'Retry current step'})).toBeVisible();
      await expect(page.getByRole('button',{name:'Accept delivery'})).toHaveCount(0);
      await expect(page.locator('#harness-run-detail').getByText('Local verifier log confirms original writer stopped.')).toBeVisible();
      expect(commands.at(-1)?.type).toBe('reconcile');
      expect(JSON.parse(commands.at(-1)!.text!)).toMatchObject({outcome:'stopped',evidence:'Local verifier log confirms original writer stopped.'});
      await page.getByRole('button',{name:'Retry current step'}).click();
      await expect.poll(()=>commands.at(-1)?.type).toEqual('retry');
      await page.getByRole('region',{name:'Workflow requests'}).getByRole('link',{name:/Lost Plan generation/}).click();
      await page.getByLabel('Outcome of the original run').selectOption('succeeded');
      await expect(page.getByLabel('Verified raw artifact')).toBeVisible();

      hold=true;
      await page.getByRole('button',{name:'Sync again'}).click();
      await expect.poll(()=>!!held).toBe(true);
      await page.getByLabel('Workbench project').selectOption(other.id);
      await expect(page.getByText('This project has no orchestration tasks yet.')).toBeVisible();
      if(held&&!held.destroyed)held.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({cursor,tasks}));
      await expect(page.getByRole('link',{name:/Lost verification/})).toHaveCount(0);
      expect(await page.locator('.workspace-content').evaluate(node=>node.scrollWidth<=node.clientWidth)).toBe(true);
      const lookup=page.waitForResponse(response=>response.url().endsWith('/conversations/legacy-fixture'));
      await page.goto(origin+'/sessions/legacy-fixture');
      await expect(page.getByRole('heading',{name:'Legacy fixture'})).toBeVisible();
      expect((await lookup).ok()).toBe(true);
      await expect(page.getByRole('navigation',{name:'Linked orchestration task'})).toHaveCount(0);
      expect(errors).toEqual([]);
      await expect(page.locator('vite-error-overlay')).toHaveCount(0);
    }finally{
      await page.close();
      closeStreams();
      await server.close();
    }
  });
});
