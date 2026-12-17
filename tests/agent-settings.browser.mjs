import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {chromium} from 'playwright';
import {createServer} from 'vite';
import viteConfig from '../vite.config.ts';

const output='.local/qa-temp/agent-settings';
await mkdir(output,{recursive:true});
const project={id:'fixture',name:'Fixture project',path:'C:/fake/fixture'};
const instructions={path:project.path+'/AGENTS.md',content:'# Directions\nWork in the fixture.\n',version:'old',exists:true,writable:true,overriddenBy:null};
let pluginCalls=0,write;
const json=(res,value,status=200)=>{res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(value));};
const server=await createServer({...viteConfig,configFile:false,cacheDir:output+'/vite',server:{...viteConfig.server,host:'127.0.0.1',port:0},plugins:[...viteConfig.plugins,{name:'agent-settings-fixture',configureServer(vite){vite.middlewares.use(async(req,res,next)=>{
  const {pathname:path,searchParams}=new URL(req.url,'http://fixture');
  if(!path.startsWith('/api/'))return next();
  if(path==='/api/auth/session')return json(res,{authenticated:true,csrfToken:'fixture'});
  if(path==='/api/projects')return json(res,{projects:[project],workRoot:'C:/fake'});
  if(path==='/api/project-catalog')return json(res,{state:'ready',projects:[],workspaces:[]});
  if(path==='/api/sessions')return json(res,{data:[]});
  if(path==='/api/agents/antigravity/plugins')return json(res,{kind:'adapter_native',plugins:++pluginCalls===1?[]:[{name:'Fixture plugin',version:'2.0.0',enabled:true}]});
  if(path==='/api/codex/extensions')return json(res,{section:searchParams.get('section'),items:[],sources:[],contextKey:'fixture',userVersion:'old',cache:{lastSuccessAt:Date.now(),stale:false}});
  if(path==='/api/codex/settings')return json(res,{fields:{model:{userValue:null,effectiveValue:null},sandbox_mode:{effectiveValue:null}},supported:false,writable:false});
  if(path==='/api/codex/instructions'&&req.method==='POST'){
    let data='';for await(const chunk of req)data+=chunk;write=JSON.parse(data);
    return json(res,{...instructions,content:write.content,version:'new'});
  }
  if(path==='/api/codex/instructions')return json(res,instructions);
  return json(res,{});
});}}]});
await server.listen();
const origin='http://127.0.0.1:'+server.httpServer.address().port;
let browser;
try{
  browser=await chromium.launch({channel:'chrome',headless:true});
  const errors=[];
  for(const [locale,width] of [['en-US',1440],['zh-CN',390],['en-US',390],['zh-CN',1440]]){
    const page=await browser.newPage({locale,viewport:{width,height:940}}),en=locale==='en-US';
    page.on('pageerror',error=>errors.push(error.message));
    await page.goto(origin+'/settings?section=plugins');
    const summary=page.getByText(en?'Native Antigravity plugins':'Antigravity 原生插件',{exact:true});
    const before=pluginCalls;
    await summary.focus();
    assert.equal(await summary.evaluate(element=>getComputedStyle(element).outlineWidth),'2px');
    assert.equal(pluginCalls,before);
    await page.keyboard.press('Enter');
    if(before===0)await page.getByText('No native Antigravity plugins found.',{exact:true}).waitFor();
    else await page.getByText('Fixture plugin',{exact:true}).waitFor();
    await page.screenshot({path:`${output}/${locale}-${width}-plugins.png`});

    await page.goto(origin+'/settings?section=personalization&view=instructions');
    const warning=page.locator('#instruction-compatibility-warning');
    assert.equal(await warning.count(),0);
    await page.locator('#instructions-scope').selectOption('project');
    await page.locator('.settings-editor label select').selectOption(project.id);
    const textarea=page.locator('#instructions-form textarea');
    await textarea.waitFor();
    await textarea.fill('# Fixture directions\n'+Array.from({length:420},(_,index)=>`- Rule ${index+1}. Use the fixture project directory and save the synthetic output.\n`).join(''));
    await warning.waitFor();
    await warning.scrollIntoViewIfNeeded();
    assert.match(await warning.textContent(),/24 KiB/);
    assert.equal(await textarea.getAttribute('aria-describedby'),'instruction-compatibility instruction-compatibility-warning');
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    await page.screenshot({path:`${output}/${locale}-${width}-instructions.png`});
    const save=page.locator('button[form=instructions-form]');
    assert.equal(await save.isEnabled(),true);
    await save.click();
    await page.waitForURL('**/settings?section=personalization');
    assert.equal(write.expectedVersion,'old');
    assert.equal(write.projectId,project.id);
    await page.close();
  }
  assert.deepEqual(errors,[]);
  console.log('PASS: lazy native plugin directory, empty/available responses, UTF-8 rule budget warning and unchanged saving, zh/en desktop/mobile keyboard');
}finally{
  await browser?.close();
  await server.close();
}
