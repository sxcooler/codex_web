// Run with node tests/git-operations.browser.mjs. Isolated Git repositories and real panel, no CLI sessions.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'vite';
import {chromium} from 'playwright';
import {Projects} from '../src/projects.ts';
import {GitService} from '../src/server/git/service.ts';

const root=await mkdtemp(join(tmpdir(),'git-panel-browser-'));
const artifacts='.local/git12/browser';
const server=await createServer({cacheDir:'.local/git12/vite',optimizeDeps:{entries:['tests/git-operations.html']},server:{host:'127.0.0.1',port:0,strictPort:true,hmr:false,watch:null}});
const projects=new Projects(root),service=new GitService(projects,root);
let browser;
try{
  await mkdir(artifacts,{recursive:true});
  await server.listen();
  browser=await chromium.launch({channel:process.env.GIT_TEST_BROWSER??'msedge',headless:true});
  for(const [locale,width] of [['zh-CN',1440],['en',390],['zh-CN',320],['en',1440]]){
    const zh=locale==='zh-CN',name=locale+'-'+width;
    const repo=join(root,name);
    await mkdir(join(repo,'src'),{recursive:true});
    const git=(...args)=>execFileSync('git',args,{cwd:repo,windowsHide:true,stdio:'pipe',encoding:'utf8'}).trim();
    git('init','-b','feature');
    git('config','user.email','qa@example.invalid');git('config','user.name','Git Panel');
    git('config','commit.gpgSign','false');git('config','core.autocrlf','false');
    const remote=join(root,name+'.git');
    git('init','--bare','-b','main',remote);
    git('remote','add','origin',remote);
    const file=join(repo,'src','demo.ts');
    await writeFile(file,'export const answer = 40;\n');
    git('add','.');git('commit','-m','Start project');
    await writeFile(file,'export const answer = 42;\n');
    const nested='workspace-map';
    await mkdir(join(repo,nested));
    const nestedGit=(...args)=>git('-C',nested,...args);
    nestedGit('init','-b','map');
    nestedGit('config','user.email','qa@example.invalid');nestedGit('config','user.name','Git Panel');
    nestedGit('config','commit.gpgSign','false');nestedGit('config','core.autocrlf','false');
    await writeFile(join(repo,nested,'map.txt'),'original map\n');
    nestedGit('add','.');nestedGit('commit','-m','Start map');
    await writeFile(join(repo,nested,'map.txt'),'updated map\n');
    await writeFile(join(repo,'.git','info','exclude'),nested+'/\n');
    const id=(await projects.list()).find(project=>project.name===name).id;
    let writerConfirmed=false;
    const access={owner:name,workspaceId:id,busy:()=>false,authorize:async()=>{},writerConfirmed:()=>writerConfirmed};
    if(!zh)access.ai={agent:'fixture',model:'test-only',generate:async input=>{
      assert.ok(input.includes('export const answer = 42'));
      return 'Update answer';
    }};
    console.log('Checking',name);
    const page=await browser.newPage({locale,viewport:{width,height:width>680?960:850}});
    const errors=[];
    let requests=0,checkedReceipt=false,blockReceipt=false,savedReceipt;
    page.on('pageerror',error=>errors.push(error.message));
    page.setDefaultTimeout(45_000);
    await page.route('**/api/**',async route=>{
      const req=route.request(),url=new URL(req.url()),query=url.searchParams;
      const path=url.pathname.split('/git/')[1];
      try{
        let response;
        const repository=query.get('repository')??'';
        switch(path){
          case 'operations':
            ++requests;
            assert.equal(req.headers()['x-web-conversation'],'fixture-proof');
            if(blockReceipt&&req.postDataJSON().mode==='result'){
              await route.fulfill({status:409,json:{error:'Temporary receipt conflict'}});
              return;
            }
            response=await service.request(access,req.postDataJSON());
            if(req.postDataJSON().mode==='execute'&&req.postDataJSON().command.action==='commit'){
              savedReceipt=await page.evaluate(()=>Object.entries(sessionStorage).find(([key])=>key.startsWith('codex.git.receipt.')));
              if(zh)await route.abort('connectionclosed');
              else await route.fulfill({status:409,json:{error:'Recheck the completed operation'}});
              return;
            }
            if(req.postDataJSON().mode==='result')checkedReceipt=true;
            break;
          case 'log':response=await projects.gitLog(id,query.get('ref')??'HEAD',undefined,repository);break;
          case 'files':response=await projects.gitFileGroups(id,repository);break;
          case 'diff':response=await projects.gitFileDiff(id,query.get('path'),query.get('staged')==='true',repository);break;
          case 'repositories':response={...await projects.gitRepositories(id),complete:false};break;
          case 'commit':response=await projects.gitCommit(id,query.get('commit'),query.get('parent')||undefined,repository);break;
          case 'commit/diff':response=await projects.gitCommitDiff(id,query.get('commit'),query.get('parent')||undefined,query.get('path'),repository);break;
          default:throw Error('Unexpected route '+url.pathname);
        }
        await route.fulfill({json:response});
      }catch(e){
        if(e.message.includes('closed'))return;
        errors.push(e.message);
        await route.fulfill({status:e.statusCode??500,json:{error:e.message}}).catch(()=>{});
      }
    });
    const button=(cn,en)=>page.getByRole('button',{name:zh?cn:en,exact:true});
    const capture=async part=>{
      const target=page.locator('dialog[open]').first();
      await (part!=='panel'&&await target.count()?target:page.locator('.git-panel')).screenshot({path:artifacts+'/'+name+'-'+part+'.png'});
    };
    try{
      await page.goto('http://127.0.0.1:'+server.httpServer.address().port+'/tests/git-operations.html?id='+id+(!zh&&width>680?'&compact=1':''),{timeout:120_000});
      const uncommitted=page.locator('.git-uncommitted');
      const changes=page.locator('.change-details');
      const repository=page.locator('.git-history-controls select').first();
      await uncommitted.waitFor();
      assert.equal(await changes.count(),0,'Uncommitted changes opened without selecting them');
      assert.equal(requests,0,'Legacy server must not receive new API calls');
      await page.evaluate(()=>window.upgradeGit());
      const writerNotice=page.getByText(zh?'当前会话的写入状态尚未确认，暂时无法执行 Git 修改操作。':'This conversation’s write access is unconfirmed. Git changes are unavailable for now.');
      const scanNotice=page.getByText(zh?'仓库扫描不完整，部分仓库可能未显示。':'Repository scan is incomplete. Some repositories may be missing.');
      await writerNotice.waitFor();await scanNotice.waitFor();
      assert.ok(await button('获取','Fetch').isDisabled());
      await page.locator('.git-commit').filter({hasText:'Start project'}).click();
      await page.locator('.commit-details .git-file-diff').click();
      await page.locator('dialog:modal .diff-view').waitFor();
      await page.keyboard.press('Escape');
      await repository.selectOption(nested);
      await page.locator('.git-commit').filter({hasText:'Start map'}).waitFor();
      assert.equal(await page.locator('.commit-details').count(),0,'Old commit preview survived the repository change');
      assert.equal(await changes.count(),0,'Selecting a dirty repository switched from history to changes');
      await page.locator('.git-history-controls select').last().selectOption('all');
      await page.locator('.git-commit').filter({hasText:'Start map'}).waitFor();
      assert.equal(await changes.count(),0,'Selecting a branch switched from history to changes');
      await repository.focus();await page.keyboard.press('Tab');
      assert.ok(await page.locator('.git-history-controls select').last().evaluate(el=>el===document.activeElement));
      await capture('repository-history');
      await uncommitted.focus();await page.keyboard.press('Enter');
      await page.locator('.git-return-log').waitFor();
      assert.ok(await page.locator('.git-return-log').evaluate(el=>el===document.activeElement));
      const mapFile=page.locator('.git-file-diff').filter({hasText:'map.txt'});
      await mapFile.waitFor();
      await capture('changes-list');
      await mapFile.click();
      await page.locator('.diff-view').getByText('+ updated map',{exact:true}).waitFor();
      assert.equal(await page.locator('.git-stage-button').count(),0);
      assert.equal(await page.locator('.git-file-edit').count(),0);
      await capture('read-only-changes');
      await repository.selectOption('');
      await changes.locator('.git-file-diff').filter({hasText:'demo.ts'}).waitFor();
      assert.equal(await page.locator('.diff-view').count(),0,'Old worktree preview survived the repository change');
      assert.equal(await scanNotice.count(),1,'Changes view hid the repository scan warning');
      writerConfirmed=true;
      await page.locator('.panel-refresh').click();
      await writerNotice.waitFor({state:'detached'});
      await button('暂存 src/demo.ts','Stage src/demo.ts').waitFor();
      const branch=page.locator('.git-branch-current');
      await page.locator('.git-return-log').click();
      await page.locator('.git-uncommitted').click();
      await page.locator('.git-change-group').last().locator('.git-group-heading').click();
      await button('暂存 src/demo.ts','Stage src/demo.ts').waitFor({state:'hidden'});
      await page.locator('.git-change-group').last().locator('.git-group-heading').click();
      if(width===320||width===1440&&!zh){
        await page.locator('.git-row-more').first().click();
        await page.locator('.git-row-menu:popover-open').waitFor();
        await page.keyboard.press('Escape');
      }
      await branch.focus();await page.keyboard.press('Enter');
      await button('新建分支','New branch').waitFor();
      await capture('branches');
      await page.keyboard.press('Escape');
      await page.waitForFunction(()=>document.activeElement?.matches('.git-branch-current'));
      await page.locator('.git-file-diff').first().click();
      await button('添加到会话','Add to chat').click();
      assert.match(await page.evaluate(()=>window.draft),/src\/demo.ts/);
      await capture('panel');
      for(const selector of ['.git-panel','.git-operations','.git-change-tree-row','.git-work-actions']){
        assert.ok(await page.locator(selector).evaluateAll(nodes=>nodes.every(el=>el.scrollWidth<=el.clientWidth+1)),selector+' overflow at '+name);
      }
      if(width===320||width===1440&&!zh){
        await button('暂存 src/','Stage src/').click();
        await button('取消暂存 src/demo.ts','Unstage src/demo.ts').waitFor();
        await button('取消暂存 src/demo.ts','Unstage src/demo.ts').click();
        await button('暂存 src/demo.ts','Stage src/demo.ts').waitFor();
        assert.equal(git('diff','--cached','--name-only'),'');
      }else{
        await button('暂存块','Stage block').click();
        await button('预览差异块','Review block').click();
        await page.locator('dialog[open] .primary').filter({hasText:zh?'暂存块':'Stage block'}).click();
        await button('提交 1','Commit 1').click();
        const subject=page.locator('.git-change-dialog input:not([type=checkbox])').first();
        await subject.fill(zh?'Update answer':'Original draft');
        if(zh){
          await page.locator('.git-change-dialog').getByRole('button',{name:'添加到会话'}).click();
          assert.match(await page.evaluate(()=>window.draft),/暂存区/);
          await button('提交 1','Commit 1').click();
          assert.equal(await subject.inputValue(),'Update answer');
        }else{
          await button('AI 草稿','AI draft').click();
          await button('生成建议','Generate suggestion').click();
          await button('替换说明','Replace message').waitFor();
          assert.equal(await subject.inputValue(),'Original draft');
          await capture('suggestion');
          await button('替换说明','Replace message').click();
          assert.equal(await subject.inputValue(),'Update answer');
        }
        await button('审查改动','Review changes').click();
        await button('提交 1 个文件','Commit 1 file').waitFor();
        await capture('commit');
        await button('提交 1 个文件','Commit 1 file').click();
        await page.locator('dialog.git-change-dialog[open]').waitFor({state:'hidden'});
        assert.equal(git('log','-1','--format=%s'),'Update answer');
        assert.ok(checkedReceipt,'A lost commit response must be reconciled from the operation receipt');
        assert.equal(git('rev-list','--count','HEAD'),'2');
        if(!zh){
          // Restore the browser's in-flight record as if the tab reloaded during commit.
          assert.ok(savedReceipt);
          await page.evaluate(([key,value])=>sessionStorage.setItem(key,value),savedReceipt);
          checkedReceipt=false;blockReceipt=true;
          await page.reload({timeout:90_000});
          await page.evaluate(()=>window.upgradeGit());
          await page.locator('.git-action-message[role=alert]').waitFor();
          assert.equal(await page.evaluate(key=>sessionStorage.getItem(key),savedReceipt[0]),savedReceipt[1]);
          blockReceipt=false;
          await page.locator('.git-panel .panel-refresh').click();
          await page.locator('.git-action-message[role=status]').waitFor();
          assert.ok(checkedReceipt);
          assert.equal(await page.evaluate(key=>sessionStorage.getItem(key),savedReceipt[0]),null);
          assert.equal(git('rev-list','--count','HEAD'),'2');
        }
        await branch.click();
        await button('新建分支','New branch').click();
        await page.locator('dialog[open] form input').first().fill('trial');
        await page.locator('dialog[open] form button[type=submit]').click();
        await page.locator('dialog[open] .git-branch-confirm .git-branch-primary').last().click();
        await page.locator('.git-branch-current').filter({hasText:'trial'}).waitFor();
        assert.equal(git('branch','--show-current'),'trial');
        git('switch','feature');
        await writeFile(file,'export const answer = 43;\n');git('commit','-am','incoming');
        git('switch','trial');
        await writeFile(file,'export const answer = 44;\n');git('commit','-am','local');
        await page.reload({timeout:90_000});
        await page.evaluate(()=>window.upgradeGit());
        await branch.click();
        await page.locator('.git-branch-picker-list select').selectOption('refs/heads/feature');
        await button('将 feature 合并到 trial','Merge feature into trial').click();
        const confirm=page.locator('.git-branch-confirm .git-branch-primary');
        await confirm.click();
        await page.locator('.git-branch-list button').filter({hasText:'src/demo.ts'}).click();
        await button('本块使用传入侧','Use incoming block').click();
        await capture('conflict');
        await button('确认本块并继续','Confirm block and continue').click();
        await button('审查保存并暂存','Review save and stage').click();
        await confirm.click();
        await button('继续','Continue').click();
        await confirm.click();
        await page.locator('.git-branch-dialog[open]').waitFor({state:'hidden'});
        assert.equal(git('show','HEAD:src/demo.ts'),'export const answer = 43;');
        assert.equal(git('rev-list','-1','--parents','HEAD').split(' ').length,3);
        if(zh){
          await button('推送','Push').click();
          await button('核对远端','Check remote').click();
          await button('确认推送','Confirm push').waitFor();
          await capture('push');
          await button('确认推送','Confirm push').click();
          await page.locator('.git-change-dialog[open]').waitFor({state:'hidden'});
          assert.equal(git('rev-parse','@{upstream}'),git('rev-parse','HEAD'));
          const other=join(root,'peer');
          git('clone','--branch','trial',remote,other);
          await writeFile(join(other,'readme.txt'),'reviewed change\n');
          git('-C',other,'add','readme.txt');
          git('-C',other,'-c','user.name=QA','-c','user.email=qa@example.invalid','-c','commit.gpgSign=false','commit','-m','From upstream');
          git('-C',other,'push','origin','trial');
          await page.locator('.git-branch-toolbar button').nth(1).click();
          await button('拉取…','Pull…').click();
          await button('审查快进','Review fast-forward').click();
          await confirm.waitFor();
          await capture('pull');
          await confirm.click();
          await page.locator('.git-branch-dialog[open]').waitFor({state:'hidden'});
          assert.equal(git('log','-1','--format=%s'),'From upstream');
        }
      }
      assert.deepEqual(errors,[]);
      console.log('PASS',name);
    }catch(error){
      await page.screenshot({path:artifacts+'/failure.png'});
      console.log(name,errors,(await page.locator('body').innerText({timeout:3000}).catch(()=>'')).slice(-800));
      throw error;
    }finally{await page.close();}
  }
}finally{
  await browser?.close();
  await server.close();
  service.close();
  await rm(root,{recursive:true,force:true});
}
