import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import {mkdir,mkdtemp,readFile,writeFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import {join,resolve} from 'node:path';
import {build} from 'vite';
import {chromium,expect} from '@playwright/test';
import {initializeAuth} from '../src/server/auth.ts';

const local=resolve('.local');await mkdir(local,{recursive:true});
const evidence=await mkdtemp(join(local,'web-recovery-')),dist=join(evidence,'dist');
console.log('Evidence: '+evidence);
await build({logLevel:'error',build:{outDir:dist}});
const browser=await chromium.launch({channel:'chrome',headless:true});
const journeyResults=[];
try{
 for(const width of [1280,390])for(const locale of ['zh-CN','en']){
  const dir=join(evidence,locale+'-'+width),home=join(dir,'native');
  for(const path of [home,join(dir,'work'),join(dir,'web')])await mkdir(path,{recursive:true});
  await initializeAuth(join(dir,'web'),'fixture-password-long-enough');
  const socket=createServer();socket.listen(0,'127.0.0.1');await once(socket,'listening');
  const port=socket.address().port;await new Promise(resolve=>socket.close(resolve));
  const origin='http://127.0.0.1:'+port,context=await browser.newContext({locale,viewport:{width,height:900}});
  const en=locale==='en',page=await context.newPage(),errors=[];page.on('pageerror',error=>errors.push(error.message));
  const trace=async()=> (await readFile(join(home,'rpc.jsonl'),'utf8')).trim().split('\n').map(row=>JSON.parse(row));
  const writes=rows=>rows.filter(row=>['thread/start','turn/start','turn/steer','turn/interrupt','approval-response'].includes(row.method));
  const starts=rows=>rows.filter(row=>row.method==='initialize').length;
  const shot=name=>page.screenshot({path:join(dir,name+'.png')});
  let web;
  const receive=async child=>{
   const [reply]=await once(child,'message',{signal:AbortSignal.timeout(20_000)});assert.ok(!reply.error,reply.error);return reply;
  };
  const start=async()=>{
   web=fork(new URL('./fixtures/recovery-web.mjs',import.meta.url),[dir,dist,String(port)],{env:{...process.env,CODEX_HOME:home},windowsHide:true});
   const ready=await receive(web);assert.equal(ready.home,home);assert.equal(ready.work,join(dir,'work'));return ready.webPid;
  };
  const command=async action=>{const reply=receive(web);web.send(action);return reply;};
  const stop=async()=>{if(!web?.connected)return;const exited=once(web,'exit');await command('stop');assert.equal((await exited)[0],0);web=undefined;};
  try{
   const firstPid=await start();
   await page.goto(origin);
   await page.locator('input[type=password]').fill('fixture-password-long-enough');
   await page.getByRole('button',{name:en?'Sign in':'登录',exact:true}).click();
   await page.locator('textarea').fill('fixture:reject-first');
   const firstResponse=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/sessions'&&r.request().method()==='POST');
   await page.locator('form button.primary').click();
   const first=await (await firstResponse).json(),id=first.partial?.threadId;
   assert.ok(id,JSON.stringify(first));
   assert.deepEqual(writes(await trace()).map(row=>row.method),['thread/start','turn/start']);
   await page.getByRole('button',{name:en?'Open the created conversation':'打开已创建的会话'}).click();
   await expect(page).toHaveURL(origin+'/sessions/'+id);
   const composer=page.locator('#message'),send=page.getByRole('button',{name:en?'Send':'发送',exact:true});
   const failedFirst=page.locator('.outgoing-message').filter({hasText:'fixture:reject-first'});
   await expect(failedFirst.getByRole('button',{name:en?'Edit again':'重新编辑'})).toBeEnabled();
   const refresh=async()=>{
    await page.getByRole('button',{name:en?'Actions':'操作',exact:true}).click();
    const button=page.getByRole('button',{name:en?'Refresh conversation':'刷新当前会话',exact:true});
    await button.focus();await page.keyboard.press('Enter');
   };
   const threadUrl=origin+'/api/sessions/'+id;
   const fresh=async()=>{const response=await context.request.get(threadUrl+'?restartHistory=true');assert.ok(response.ok(),String(response.status()));return response.json();};
   await composer.fill('original history');await send.click();
   await expect(page.locator('.timeline [data-item-id]').filter({hasText:'original history'})).toHaveCount(1);
   assert.deepEqual(await page.locator('.timeline .outgoing-message,.timeline [data-item-id]').allTextContents().then(rows=>rows.map(row=>row.includes('fixture:reject-first')?'failed':'accepted')),['failed','accepted']);
   const draft='draft retained during recovery',before=await trace();await composer.fill(draft);
   assert.equal((await command('hold-exit')).outcome,'unverified');
   await refresh();
   await expect(page.getByRole('alert').filter({hasText:en?/process to exit/i:/进程退出/}).first()).toBeVisible();
   const blocked=await context.request.get(origin+'/api/runtime/restart-check');
   const pending=await blocked.json();assert.equal(pending.complete,false);assert.ok(pending.blockers.includes('runtimeExit'));
   assert.equal(starts(await trace()),starts(before));await expect(composer).toHaveValue(draft);await shot('exit-pending');
   await command('deliver-exit');
   const allowed=await (await context.request.get(origin+'/api/runtime/restart-check')).json();
   assert.ok(allowed.complete&&allowed.canRestart,JSON.stringify(allowed));
   const [left,right]=await Promise.all([fresh(),fresh()]);
   assert.equal(left.epoch,right.epoch);assert.equal(left.thread.id,id);
   const retry=page.getByRole('button',{name:en?'Resync':'重新同步',exact:true}).first();await retry.focus();await page.keyboard.press('Enter');
   await expect(send).toBeEnabled();await expect(composer).toHaveValue(draft);
   await expect(page.locator('.timeline [data-item-id]').filter({hasText:'original history'})).toHaveCount(1);
   const recovered=await trace();assert.equal(starts(recovered),starts(before)+1);assert.deepEqual(writes(recovered),writes(before));
   await shot('recovered-draft');
   const next='explicit next turn',lost=Promise.withResolvers();
   await page.route('**/api/sessions/'+id+'/messages',async route=>{
    try{const res=await route.fetch();assert.ok(res.ok(),await res.text());lost.resolve(route.request().postDataJSON().clientRequestId);await route.abort('failed');}
    catch(error){lost.reject(error);await route.abort().catch(()=>{});}
   },{times:1});
   await composer.fill(next);await send.click();const clientId=await lost.promise;
   const accepted=async()=>{
    const snapshot=await fresh(),matches=snapshot.thread.turns.filter(turn=>turn.items.some(item=>item.type==='userMessage'&&item.clientId===clientId));
    assert.equal(matches.length,1,JSON.stringify(snapshot.thread.turns));assert.equal(matches[0].status,'completed');return matches[0].id;
   };
   const turnId=await accepted();await expect(page.locator('.timeline [data-item-id]').filter({hasText:next})).toHaveCount(1);
   const after=await trace();assert.deepEqual(writes(after).slice(writes(before).length).map(row=>[row.method,row.clientId]),[['turn/start',clientId]]);
   await stop();const secondPid=await start();assert.notEqual(firstPid,secondPid);
   const newSnapshot=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/sessions/'+id&&r.request().method()==='GET'&&r.ok());
   await refresh();const fromNewWeb=await (await newSnapshot).json();
   assert.notEqual(fromNewWeb.epoch,left.epoch);assert.equal(fromNewWeb.thread.turns.find(turn=>turn.id===turnId)?.status,'completed');
   await expect(failedFirst).toHaveCount(1);await expect(page.locator('.timeline [data-item-id]').filter({hasText:next})).toHaveCount(1);assert.equal(await accepted(),turnId);
   await page.reload();await expect(page.locator('.timeline [data-item-id]').filter({hasText:next})).toHaveCount(1);assert.equal(await accepted(),turnId);
   await expect(failedFirst).toHaveCount(0);
   assert.deepEqual(writes(await trace()),writes(after));await expect(page).toHaveURL(origin+'/sessions/'+id);await shot('reloaded-terminal');
   assert.deepEqual(errors,[]);journeyResults.push({width,locale,firstPid,secondPid,threadId:id,epoch:left.epoch,turnId,clientId,startsBefore:starts(before),startsAfter:starts(recovered),recoveryWrites:0,explicitStarts:1});
   console.log('PASS',locale,width,id,turnId);
  }catch(error){await shot('failure').catch(()=>{});await writeFile(join(dir,'failure.txt'),String(error.stack)+'\n'+await page.locator('body').innerText().catch(()=>''));throw error;}
  finally{await context.close();await stop();}
 }
}finally{await browser.close();await writeFile(join(evidence,'results.json'),JSON.stringify(journeyResults,null,2));}
