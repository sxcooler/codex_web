// Build the client before running this isolated browser check.
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdir,mkdtemp,realpath,writeFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium,expect} from '@playwright/test';
import {Runtime} from '../src/codex/runtime.ts';
import {Projects} from '../src/projects.ts';
import {buildServer} from '../src/server/app.ts';
import {initializeAuth} from '../src/server/auth.ts';

const output=resolve('.local/qa-temp/native-overlapping-turns');
await mkdir(output,{recursive:true});
const evidence=await realpath(await mkdtemp(join(output,'web-')));
console.log('Evidence: '+evidence);
const peer=fileURLToPath(new URL('./fixtures/runtime-server.mjs',import.meta.url));
const password='isolated-overlapping-turns-password';
const cases=[
  {width:1440,locale:'en'}, {width:390,locale:'en',canonical:true},
  {width:1440,locale:'zh-CN',canonical:true}, {width:390,locale:'zh-CN',canonical:true},
];
const browser=process.env.OVERLAP_BROWSER_CDP
  ?await chromium.connectOverCDP(process.env.OVERLAP_BROWSER_CDP)
  :await chromium.launch({channel:'msedge',headless:true});
try{
  for(const {width,locale,canonical} of cases){
    const name=locale+'-'+width;
    const dir=join(evidence,name),native=join(dir,'native'),work=join(dir,'work'),dataDir=join(dir,'web');
    await Promise.all([mkdir(native,{recursive:true}),mkdir(work,{recursive:true}),initializeAuth(dataDir,password)]);
    const socket=createServer();
    socket.listen(0,'127.0.0.1');await once(socket,'listening');
    const port=socket.address().port;
    await new Promise(resolve=>socket.close(resolve));
    const origin='http://127.0.0.1:'+port;
    const runtime=new Runtime({executable:process.execPath,args:[peer,'recovery-browser'],cwd:native,
      idleMs:120_000,writerLease:async()=>({released:async()=>true,close:async()=>{}})});
    const app=await buildServer({runtime,projects:new Projects(work),dataDir,origin,
      distDir:resolve(process.env.OVERLAP_BROWSER_DIST??'dist')});
    const context=await browser.newContext({locale,viewport:{width,height:900}});
    const page=await context.newPage();
    page.setDefaultTimeout(8_000);
    const errors=[],writes=[];
    let reads=0,latestSnapshot;
    page.on('pageerror',error=>errors.push(error.message));
    page.on('console',message=>{if(message.type()==='error')errors.push(message.text());});
    page.on('request',request=>{
      const path=new URL(request.url()).pathname;
      if(request.method()==='POST'&&/^\/api\/(sessions|conversations)\//.test(path))writes.push(request.url());
      if(request.method()==='GET'&&/^\/api\/sessions\/[^/]+$/.test(path))reads++;
    });
    const shot=caption=>page.screenshot({path:join(dir,caption+'.png'),animations:'disabled'});
    const en=locale==='en';
    try{
      assert.equal(await realpath(await runtime.configurationHome()),native);
      await app.listen({host:'127.0.0.1',port});
      const rpc=async(method,params={})=>(await runtime.getServer()).request('fixture/'+method,params);
      const {threadId,turnId}=await runtime.create({cwd:work,clientRequestId:'synthetic-seed',prompt:'hold'});
      const base=(await runtime.snapshot(threadId)).thread;
      const item=(id,text)=>({id,type:'agentMessage',phase:'final_answer',text});
      const older={id:'older-unfinished',status:'inProgress',itemsView:'full',items:[item('older-note','Visible saved history from the earlier turn.')]};
      const current={...base.turns[0],items:[...base.turns[0].items,item('recent-note','Visible progress from the latest turn.')]};
      const seed=async(turns,status=base.status)=>rpc('native-thread',{threadId,thread:{...base,turns},status});
      await seed([older,current]);
      const snapshotPath='/api/sessions/'+threadId;
      const observeRead=()=>page.waitForResponse(response=>new URL(response.url()).pathname===snapshotPath&&response.ok());
      const recordRead=async read=>{
        const snapshot=await (await read).json();
        const {phase,activeTurnId,syncConflict,unfinishedEarlierTurnId,revision,syncCursor}=snapshot;
        latestSnapshot={phase,activeTurnId,syncConflict,unfinishedEarlierTurnId,revision,syncCursor,
          turns:snapshot.thread.turns.map(({id,status})=>({id,status}))};
        return snapshot;
      };
      const button=caption=>page.getByRole('button',{name:caption,exact:true});
      const timeline=page.locator('.timeline');
      const draft=page.locator('.composer textarea');
      const warning=page.getByText(en?/earlier (?:turn|round).*running/i:/较早的轮次.*运行中/);
      const send=page.getByRole('button',{name:en?/^(Send|Steer)$/:/^(发送|插话)$/});
      const stop=button(en?'Abort':'中止');
      const refresh=async(focusShot)=>{
        const verify=button(en?'Resync':'重新同步');
        await verify.focus();
        await page.keyboard.press('Shift+Tab');
        await page.keyboard.press('Tab');
        await expect(verify).toBeFocused();
        assert.deepEqual(await verify.evaluate(element=>{
          const css=getComputedStyle(element);
          return [element.matches(':focus-visible'),css.outlineWidth,css.outlineOffset];
        }),[true,'2px','3px']);
        if(focusShot)await shot(focusShot);
        const nextRead=observeRead();
        await page.keyboard.press('Enter');
        return recordRead(nextRead);
      };
      await page.addInitScript(lang=>localStorage.setItem('codex-web:locale:v1',lang),locale);
      await page.goto(origin);
      await page.locator('input[type=password]').fill(password);
      await button(en?'Sign in':'登录').click();
      await expect(page.getByRole('heading',{name:en?'New task':'新任务',exact:true})).toBeVisible();
      let path='/sessions/'+threadId;
      if(canonical){
        const alias=await context.request.get(origin+'/api/conversation-aliases/native/'+threadId);
        assert.equal(alias.status(),200,await alias.text());
        path=(await alias.json()).conversationUrl;
        assert.match(path,/^\/conversations\/[a-f0-9-]{36}$/);
      }
      const url=origin+path;
      const firstRead=observeRead();
      await page.goto(url);
      const first=await recordRead(firstRead);
      assert.equal(first.activeTurnId,turnId);
      assert.deepEqual(first.thread.turns.map(turn=>turn.status),['inProgress','inProgress']);
      await expect(page).toHaveURL(url);
      await expect(page).toHaveTitle(/Codex Web/i);
      await expect(timeline.getByText(older.items[0].text,{exact:true})).toBeVisible();
      await expect(timeline.getByText(current.items.at(-1).text,{exact:true})).toBeVisible();
      await expect(warning).toBeVisible();
      await draft.fill('A draft kept while reading the native conversation.');
      await expect(send).toBeDisabled();
      if(await stop.count())await expect(stop).toBeDisabled();
      await draft.evaluate(element=>element.form.requestSubmit());
      assert.deepEqual(writes,[]);
      const spacing=await warning.evaluate(element=>{
        const box=element.getBoundingClientRect();
        const composer=document.querySelector('.composer').getBoundingClientRect();
        return {clipped:box.left<0||box.right>innerWidth,composerGap:composer.top-box.bottom,
          horizontalOverflow:document.documentElement.scrollWidth>innerWidth};
      });
      assert.ok(!spacing.clipped&&!spacing.horizontalOverflow&&spacing.composerGap>=6,JSON.stringify(spacing));
      await shot('read-only');
      await expect(page.locator('.connection')).toHaveAttribute('title',en?/^Connected/:/^已连接/);
      const beforeDelta=reads,delta='New progress from the native event stream.';
      await rpc('agent-delta',{threadId,turnId,itemId:'recent-streamed',delta});
      const streamed=timeline.getByText(delta,{exact:true});
      await expect(streamed).toBeVisible();
      assert.equal(reads,beforeDelta,'A stream delta should appear without fetching a snapshot');
      await expect(warning).toBeVisible();
      await expect(send).toBeDisabled();
      const progress='Additional progress arrived from the latest turn.';
      await seed([older,{...current,items:[...current.items,item('recent-streamed',delta),item('recent-progress',progress)]}]);
      const progressed=await refresh('keyboard-refresh');
      assert.deepEqual(progressed.thread.turns.map(turn=>turn.status),['inProgress','inProgress']);
      await expect(timeline.getByText(progress,{exact:true})).toBeVisible();
      await expect(warning).toBeVisible();
      await expect(send).toBeDisabled();
      if(await stop.count())await expect(stop).toBeDisabled();
      await expect(draft).toHaveValue('A draft kept while reading the native conversation.');
      await seed([{...older,status:'completed'},...progressed.thread.turns.slice(1)]);
      const recovered=await refresh();
      assert.deepEqual(recovered.thread.turns.map(turn=>turn.status),['completed','inProgress']);
      await expect(warning).toHaveCount(0);
      await expect(timeline.getByText(older.items[0].text,{exact:true})).toBeVisible();
      await expect(timeline.getByText(progress,{exact:true})).toBeVisible();
      await expect(send).toBeEnabled();
      await expect(stop).toBeEnabled();
      await expect(draft).toHaveValue('A draft kept while reading the native conversation.');
      await shot('recovered');
      assert.deepEqual(writes,[]);
      const stats=await rpc('stats');
      assert.deepEqual([stats.turnStarts,stats.interrupts,stats.resumes],[1,0,0]);
      assert.deepEqual(errors,[]);
      console.log('PASS '+name+' '+JSON.stringify({path,spacing,initial:first.thread.turns.map(turn=>turn.status),recovered:recovered.thread.turns.map(turn=>turn.status)}));
    }catch(error){
      await shot('failure').catch(()=>{});
      await writeFile(join(dir,'failure.txt'),[error.stack,JSON.stringify(latestSnapshot),await page.locator('body').innerText().catch(()=>''),...errors].join('\n'));
      throw error;
    }finally{
      await context.close();
      const closed=app.close();
      app.server.closeAllConnections();
      await closed;
      await runtime.close();
    }
  }
}finally{await browser.close();}
