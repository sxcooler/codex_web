import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {test} from 'node:test';
import {readAntigravityPermissions,readAntigravityPermissionSources} from '../src/adapters/antigravity/permissions.ts';
import {acpConversationDriver} from '../src/adapters/antigravity/conversation-driver.ts';
import {supportsAcpModeOverride} from '../src/adapters/antigravity/cli.ts';
import {AcpSessionConfig} from '../src/adapters/antigravity/config.ts';

test('the verified ACP session mode feature accepts its minimal release and later semantic versions',()=>{
  assert.equal(supportsAcpModeOverride('1.5.27'),false);
  assert.equal(supportsAcpModeOverride('1.5.28\n'),true);
  assert.equal(supportsAcpModeOverride('1.5.30'),true);
  assert.equal(supportsAcpModeOverride('1.10.0'),true);
});

test('reports only the permission preset and rule categories for the current native project',async t=>{
  const home=await mkdtemp(join(tmpdir(),'agy-permissions-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const cwd=join(home,'project');
  const config=join(home,'.gemini','config');
  const cli=join(home,'.gemini','antigravity-cli');
  await Promise.all([mkdir(join(config,'projects'),{recursive:true}),mkdir(cli,{recursive:true})]);
  await Promise.all([
    writeFile(join(config,'config.json'),JSON.stringify({userSettings:{permissionPreset:'AGENT_PERMISSION_PRESET_AUTO',
      globalPermissionGrants:{allow:['read_file(redacted)','mcp(test/tool)','read_file(another)']},account:'secret'}})),
    writeFile(join(config,'projects','example.json'),JSON.stringify({projectResources:{resources:[{folderUri:pathToFileURL(cwd).href}]},
      settings:{permissionPreset:'AGENT_PERMISSION_PRESET_REQUEST_REVIEW'},permissionGrants:{deny:['command(anything)']}})),
    writeFile(join(cli,'settings.json'),JSON.stringify({agentMode:'auto',toolPermission:'strict',
      permissions:{ask:['read_url(redacted.example)']},token:'secret'})),
  ]);
  const evidence=await readAntigravityPermissions(home,cwd);
  assert.deepEqual(evidence,{
    app:{state:'configured',preset:'auto',categories:['mcp','read_file']},
    cli:{state:'configured',preset:'strict',categories:['read_url']},
    project:{state:'configured',preset:'review',categories:['command']},
    approvals:['allow_once','reject_once'],
    writeScope:'unknown',
  });
  const unrelated=await readAntigravityPermissions(home,join(home,'other'));
  assert.deepEqual(unrelated.project,{state:'default',categories:[]});
  assert.equal((await readAntigravityPermissionSources(home,cwd)).cliAuto,false);
  await writeFile(join(cli,'settings.json'),JSON.stringify({agentMode:'auto'}));
  assert.equal((await readAntigravityPermissionSources(home,cwd)).cliAuto,false);
  await writeFile(join(config,'config.json'),'{}');
  assert.equal((await readAntigravityPermissionSources(home,join(cwd,'subdir'))).cliAuto,false);
  assert.equal((await readAntigravityPermissionSources(home,join(home,'other'))).cliAuto,true);
  await writeFile(join(cli,'settings.json'),JSON.stringify({agentMode:'auto',enableTerminalSandbox:false}));
  assert.equal((await readAntigravityPermissionSources(home,cwd)).cliAuto,false);
  await writeFile(join(cli,'settings.json'),'invalid json');
  assert.deepEqual((await readAntigravityPermissions(home,cwd)).cli,{state:'unverified',categories:[]});
});

test('ACP Auto is applied through the advertised mode option and requires strict readback',async()=>{
  const mode=(currentValue:string)=>[{id:'execution-mode',category:'mode',type:'select',currentValue,
    options:[{value:'default',name:'Default'},{value:'auto',name:'Auto'}]}];
  const initial={configOptions:mode('default')};
  const request=async(method:string,params:object)=>{
    assert.equal(method,'session/set_config_option');
    assert.deepEqual(params,{sessionId:'approved-session',configId:'execution-mode',value:'auto'});
    return {configOptions:mode('auto')};
  };
  const confirmed=new AcpSessionConfig({request},'approved-session',initial);
  assert.equal((await confirmed.selectPermissionMode('auto')||undefined)?.selected,'auto');
  const refused=new AcpSessionConfig({request:async()=>initial},'approved-session',initial);
  await assert.rejects(refused.selectPermissionMode('auto'),/acknowledge/);
  const disabled=mode('default');
  Object.assign(disabled[0].options[1],{disabled:true});
  const restricted=new AcpSessionConfig({request:async()=>assert.fail('A disabled native mode cannot be selected')},
    'approved-session',{configOptions:disabled});
  assert.equal(await restricted.selectPermissionMode('auto'),false);
});

test('Web leaves ACP Default intact for App-only Auto or when CLI Auto has tighter local rules',async t=>{
  const home=await mkdtemp(join(tmpdir(),'agy-restricted-auto-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const cwd=join(home,'project');
  const app=join(home,'.gemini','config','config.json');
  const cli=join(home,'.gemini','antigravity-cli','settings.json');
  await Promise.all([mkdir(join(app,'..'),{recursive:true}),mkdir(join(cli,'..'),{recursive:true})]);
  await writeFile(app,JSON.stringify({userSettings:{permissionPreset:'AGENT_PERMISSION_PRESET_AUTO'}}));
  assert.equal((await readAntigravityPermissionSources(home,cwd)).cliAuto,false);
  await writeFile(cli,JSON.stringify({agentMode:'auto'}));
  await writeFile(app,JSON.stringify({userSettings:{nonWorkspaceFileAccessPolicy:'AGENT_SETTING_POLICY_ASK'}}));
  assert.equal((await readAntigravityPermissionSources(home,cwd)).cliAuto,false);
  await writeFile(app,'{}');
  await writeFile(cli,JSON.stringify({agentMode:'auto',permissions:{ask:['command(sample)']}}));
  assert.equal((await readAntigravityPermissionSources(home,cwd)).cliAuto,false);
});

test('Antigravity offers four Web policies without granting configured ACP agents full access',async()=>{
  const target={agentId:'antigravity',cwd:process.cwd(),scope:'verified-command'};
  const agy=acpConversationDriver({agentId:target.agentId,scope:()=>target.scope});
  const controls=agy.liveCapabilities!(target);
  assert.equal(controls.defaultPermissionMode,'auto');
  assert.deepEqual(controls.permissions.map(mode=>mode.id),['ask','accept-edits','auto','full-access']);
  for(const mode of controls.permissions)assert.equal((await agy.validate!({permissionMode:mode.id},target))?.permissionMode,mode.id);
  assert.equal((await agy.validate!({},target))?.permissionMode,'native');
  assert.equal((await agy.validate!({permissionMode:'prompt'},target))?.permissionMode,'native');
  await assert.rejects(agy.validate!({permissionMode:'invalid'},target),{code:'CONVERSATION_CAPABILITY_UNAVAILABLE'});
  const other=acpConversationDriver({agentId:'paper-kite',configuredAgent:'Paper Kite',scope:()=>target.scope});
  await assert.rejects(other.validate!({permissionMode:'full-access'},target),{code:'CONVERSATION_CAPABILITY_UNAVAILABLE'});
  assert.equal(other.liveCapabilities!(target).defaultPermissionMode,'prompt');
});
