import assert from 'node:assert/strict';
import {copyFile,link,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {antigravityModelDiscovery,parseAntigravityModelCatalog,parseAntigravityVariants,supportsModelDiscovery} from '../src/adapters/antigravity/models.ts';
import {providerSelection} from '../src/shared/provider-continuity.ts';

test('concurrent model catalog requests all handle a failed shared CLI version probe',async t=>{
  const cwd=await mkdtemp(join(tmpdir(),'agy-failed-version-'));
  t.after(()=>rm(cwd,{recursive:true,force:true}));
  const pathKey=Object.keys(process.env).find(name=>name.toUpperCase()==='PATH')??'PATH';
  const previous=process.env[pathKey],nodeOptions=process.env.NODE_OPTIONS;
  t.after(()=>{
    if(previous===undefined)delete process.env[pathKey];
    else process.env[pathKey]=previous;
    if(nodeOptions===undefined)delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS=nodeOptions;
  });
  if(process.platform==='win32'){
    const executable=join(cwd,'agy.exe');
    await link(process.execPath,executable).catch(()=>copyFile(process.execPath,executable));
    process.env.NODE_OPTIONS='--invalid-version-probe-fixture';
  }else{
    await writeFile(join(cwd,'agy'),'#!/bin/sh\n/bin/sleep 1\nexit 9\n',{mode:0o755});
  }
  process.env[pathKey]=cwd;
  const discover=antigravityModelDiscovery();
  const catalogs=await Promise.all(Array.from({length:4},()=>discover(cwd,'same-viewer')));
  assert.deepEqual(catalogs.map(item=>item.discovery?.failure),['read-failed','read-failed','read-failed','read-failed']);
});

test('model discovery accepts releases at or above the minimum supported CLI version',()=>{
  for(const version of ['1.5.24','1.5.9','1.5.25-rc.1','invalid','']){
    assert.equal(supportsModelDiscovery(version),false,version);
  }
  for(const version of ['1.5.25\r\n','1.5.25+build.1','1.5.27','1.5.100','1.10.0','2.0.0']){
    assert.equal(supportsModelDiscovery(version),true,version);
  }
});

const carbon='gemini-4-carbon';
const variants=['medium','high','low'].map(level=>[carbon+'-'+level,'Gemini 4 Carbon ('+level+')'].join('\t')).join('\n');
const meta=(name:string,data:object)=>JSON.stringify({
  status:'SUCCESS',conversation_id:'',num_turns:0,usage:{total_tokens:0},command:{name,data},
});
const selected=meta('model',{id:carbon+'-high',label:'Gemini 4 Carbon (high)',effort:'high',is_default:false});
const effort=meta('effort',{adjustable:true,current:'high',available:['low','medium','high']});

test('qualifies the entire model family and reports the CLI current choice separately',()=>{
  const catalog=parseAntigravityModelCatalog(variants+'\nnew-variant\tGemini 4 Carbon (high)',selected,effort);
  assert.deepEqual(catalog.models,[{id:carbon,label:'Gemini 4 Carbon',efforts:['low','medium','high']}]);
  assert.equal(catalog.defaultEffort,undefined);
  assert.deepEqual(catalog.discovery?.current,{model:carbon,effort:'high'});
  assert.deepEqual(catalog.discovery?.candidates,[{id:'new-variant',label:'Gemini 4 Carbon (high)',availability:'unverified'}]);
  assert.deepEqual(providerSelection(catalog,{}).model,undefined);
});

test('withdraws qualified families with missing, additional or conflicting variants',()=>{
  for(const list of [variants.split('\n').slice(1).join('\n'),variants+'\n'+carbon+'-xhigh\tExtra']){
    assert.deepEqual(parseAntigravityModelCatalog(list,selected,effort).models,[]);
  }
  assert.deepEqual(parseAntigravityModelCatalog(variants,selected,effort.replace('"medium",','')).models,[]);
  assert.throws(()=>parseAntigravityVariants(variants+'\n'+variants.split('\n')[0]));
});

test('rejects readback that can neither qualify the command nor prove zero inference',()=>{
  for(const model of [selected.replace('"model"','"prompt"'),selected.replace('"num_turns":0','"num_turns":1'),
    selected.replace('"total_tokens":0','"total_tokens":1'),selected.replace('"conversation_id":""','"conversation_id":"session"')]){
    assert.throws(()=>parseAntigravityModelCatalog(variants,model,effort));
  }
});
