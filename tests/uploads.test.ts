import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import Fastify from 'fastify';
import sharp from 'sharp';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createUploadService, registerUploadRoutes } from '../src/server/uploads.ts';
import {prepareAgyAttachments} from '../src/server/agy-attachments.ts';
import {nativeHandoffTurns} from '../src/adapters/codex/conversation-driver.ts';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

test('managed Codex accepts native files and images, with only source names available to the next agent',async t=>{
  const dataDir=await mkdtemp(join(tmpdir(),'managed-native-uploads-'));
  const uploads=await createUploadService({dataDir});
  t.after(async()=>{uploads.close();await rm(dataDir,{recursive:true,force:true});});
  const files=await uploads.storeMany('owner',[
    {name:'colour.png',mime:'image/png',data:png},
    {name:'receipt.pdf',mime:'application/pdf',data:Buffer.from('%PDF-1.7\nprivate document')},
  ]);
  const ids=files.map(file=>file.uploadId),prepare=prepareAgyAttachments(uploads,'owner',()=>true);
  await assert.rejects(prepare('agy:web:turn','acp-attempt',ids,'acp'),{code:'CONVERSATION_ATTACHMENT_UNSUPPORTED'});
  assert.deepEqual(uploads.nativeSources('owner','acp-attempt'),[]);
  await assert.rejects(prepareAgyAttachments(uploads,'unrelated',()=>true)('web:turn','native-attempt',ids,'native'),{statusCode:404});
  const batch=await prepare('web:turn','native-attempt',ids,'native');
  assert.deepEqual(batch.blocks,[]);
  assert.deepEqual(batch.nativeInput?.map(input=>input.type),['localImage','text']);
  await batch.settle('possibly-sent');
  assert.deepEqual(uploads.listForThread('owner','web:turn'),[]);
  await batch.settle('received');
  assert.equal(uploads.listForThread('owner','web:turn').length,2);
  const items=[{type:'userMessage',clientId:'native-attempt',content:[{type:'text',text:'retain this user text'},...batch.nativeInput!]}];
  const [history]=nativeHandoffTurns([{id:'turn',items}],'binding',undefined,id=>uploads.nativeSources('owner',id));
  assert.deepEqual(history.sourceAttachments,[{kind:'image',name:'colour.png',uploadId:ids[0]},{kind:'file',name:'receipt.pdf',uploadId:ids[1]}]);
  assert.equal(history.user,'retain this user text');
  const [moved]=nativeHandoffTurns([{id:'turn',items}],'binding');
  assert.deepEqual(moved.sourceAttachments,[{kind:'image'},{kind:'file',name:'receipt.pdf'}]);
  assert.ok(!JSON.stringify([history,moved]).includes(dataDir));
  assert.ok(!JSON.stringify(moved).includes(ids[1]));
});

test('multipart stores an HDR JPEG with its gain map and releases the staging file', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'upload-hdr-'));
  const service = await createUploadService({ dataDir: dir }), app = Fastify();
  t.after(async () => { await app.close(); service.close(); await rm(dir, { recursive: true, force: true }); });
  await registerUploadRoutes(app, service, { authenticated: () => true, owner: () => 'owner' });
  const jpeg = await sharp({ create: { width: 32, height: 32, channels: 3, background: 'red' } }).withGainMap().jpeg().toBuffer();
  assert.ok((await sharp(jpeg).metadata()).gainMap);
  const form = new FormData();
  form.append('file', new Blob([jpeg], { type: 'image/jpeg' }), '相机原图.JPEG');
  const request = new Request('http://localhost/api/uploads', { method: 'POST', body: form });
  const response = await app.inject({ method: 'POST', url: '/api/uploads', headers: { 'content-type': request.headers.get('content-type')! }, payload: Buffer.from(await request.arrayBuffer()) });
  assert.equal(response.statusCode, 200, response.body);
  const { uploadId, ...metadata } = response.json();
  assert.deepEqual(metadata, { name: '相机原图.JPEG', mime: 'image/jpeg', kind: 'image', size: jpeg.length });
  const download = await app.inject({ url: '/api/uploads/' + uploadId });
  assert.deepEqual(download.rawPayload, jpeg);
  assert.deepEqual(await readdir(join(dir, 'uploads')), [uploadId + '.jpg']);
});

test('album uploads use the decoded image format for storage, download and native input', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'upload-image-mime-'));
  const service = await createUploadService({ dataDir: dir }), app = Fastify();
  t.after(async () => { await app.close(); service.close(); await rm(dir, { recursive: true, force: true }); });
  await registerUploadRoutes(app, service, { authenticated: () => true, owner: () => 'owner' });
  for (const mime of ['image/png', 'image/jpeg', '', 'application/octet-stream']) {
    const item = await service.store('owner', { name: 'album.jpg', mime, data: png });
    assert.deepEqual(item, { uploadId: item.uploadId, name: 'album.jpg', kind: 'image', mime: 'image/png', size: png.length });
    const download = await app.inject({ url: '/api/uploads/' + item.uploadId });
    assert.equal(download.headers['content-type'], 'image/png');
    assert.deepEqual(download.rawPayload, png);
    const { inputs } = await service.claim('owner', null, item.uploadId, [item.uploadId]);
    assert.deepEqual(inputs, [{ type: 'localImage', path: join(dir, 'uploads', item.uploadId + '.png') }]);
  }
  await assert.rejects(service.store('owner', { name: 'album.jpg', mime: 'text/plain', data: png }), { code: 'UPLOAD_TYPE_MISMATCH' });
  const gif = await sharp(png).gif().toBuffer();
  await assert.rejects(service.store('owner', { name: 'album.jpg', mime: 'image/jpeg', data: gif }), { statusCode: 400 });
});

test('a valid high-resolution JPEG reports the pixel limit even when its file size is small', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'upload-pixel-limit-'));
  const service = await createUploadService({ dataDir: dir });
  t.after(async () => { service.close(); await rm(dir, { recursive: true, force: true }); });
  const data = await sharp({ create: { width: 8192, height: 6144, channels: 3, background: 'red' } }).jpeg().toBuffer();
  await assert.rejects(service.store('owner', { name: 'camera.jpg', mime: 'image/jpeg', data }), { statusCode: 400, code: 'UPLOAD_IMAGE_PIXEL_LIMIT' });
  assert.deepEqual(await readdir(join(dir, 'uploads')), []);
});

test('reattaching an existing request rebuilds exactly the owned native inputs without claiming drafts',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'upload-recovery-'));
  const service=await createUploadService({dataDir:dir});
  t.after(async()=>{service.close();await rm(dir,{recursive:true,force:true});});
  const image=await service.store('owner',{name:'example.png',mime:'image/png',data:png});
  const text=await service.store('owner',{name:'example.txt',mime:'text/plain',data:Buffer.from('fixture')});
  const ids=[image.uploadId,text.uploadId];
  assert.equal(service.recoveryInputs('owner','request',ids),undefined);
  const original=await service.claim('owner',null,'request',ids);
  assert.deepEqual(service.recoveryInputs('owner','request',ids),original.inputs);
  assert.equal(service.recoveryInputs('different-owner','request',ids),undefined);
  assert.equal(service.recoveryInputs('owner','request',[image.uploadId,image.uploadId]),undefined);
});

test('a legacy attachment group follows its native request and full set of inputs into one Web conversation',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'legacy-upload-receipt-'));
  let uploads=await createUploadService({dataDir:dir});
  t.after(async()=>{uploads.close();await rm(dir,{recursive:true,force:true});});
  const files=await uploads.storeMany('owner',['one','two'].map(name=>({name:name+'.txt',mime:'text/plain',data:Buffer.from(name)})));
  const ids=files.map(item=>item.uploadId);
  const {inputs}=await uploads.claim('owner','old-thread','request',ids);
  await uploads.bindClaim('owner','request','old-thread');
  uploads.close();uploads=await createUploadService({dataDir:dir});
  uploads.confirmClaims('owner','web:b',[{clientId:'other',content:inputs},{clientId:'request',content:inputs.slice(1)}],'old-thread');
  uploads.confirmClaims('other-owner','web:b',[{clientId:'request',content:inputs}],'old-thread');
  assert.equal(uploads.listForThread('owner','web:b').length,0);
  assert.equal(uploads.listForThread('owner','old-thread').length,2);
  uploads.confirmClaims('owner','web:a',[{clientId:'request',content:inputs}],'old-thread');
  assert.deepEqual(uploads.listForThread('owner','web:a').map(item=>item.uploadId).sort(),[...ids].sort());
  uploads.confirmClaims('owner','web:b',[{clientId:'request',content:inputs}],'old-thread');
  assert.equal(uploads.listForThread('owner','web:b').length,0);
  assert.equal(uploads.listForThread('owner','old-thread').length,0);
});

test('allowed uploads retain their original suffix and rejected files leave no stored path',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'uploads-suffix-'));
  const service=await createUploadService({dataDir:dir});
  try{
    const samples=[
      ['notes.txt','text/plain','text','.txt'],
      ['notes.md','text/markdown','# md','.md'],
      ['notes.MD','text/markdown','# upper','.MD'],
      ['notes.markdown','text/markdown','# long suffix','.markdown'],
      ['table.csv','text/csv','a,b\r\n1,2','.csv'],
      ['data.json','application/json','{}','.json'],
      ['report.pdf','application/pdf','%PDF-1.7\nfixture','.pdf'],
    ];
    for(const [name,mime,text,suffix] of samples){
      const item=await service.store('owner',{name,mime,data:Buffer.from(text)}),stored=await service.read('owner',item.uploadId);
      assert.equal(stored.relative_path,item.uploadId+suffix);assert.equal(stored.original_name,name);assert.deepEqual(stored.data,Buffer.from(text));
      const {inputs}=await service.claim('owner',null,item.uploadId,[item.uploadId]);assert.equal(inputs[0].type,'text');
      if(inputs[0].type==='text')assert.ok(inputs[0].text.includes(JSON.stringify(join(dir,'uploads',item.uploadId+suffix))));
    }
    const before=(await readdir(join(dir,'uploads'))).sort();
    for(const [name,mime,text] of [['program.exe','text/plain','plain'],['program.EXE','application/octet-stream','MZexe'],['hidden.txt','text/plain','MZexe'],['page.md','text/markdown','<html>bad']]){
      await assert.rejects(service.store('owner',{name,mime,data:Buffer.from(text)}),/not allowed/);
      assert.deepEqual((await readdir(join(dir,'uploads'))).sort(),before);
    }
    await assert.rejects(service.storeMany('owner',[{name:'first.md',mime:'text/markdown',data:Buffer.from('# good')},{name:'second.exe',mime:'text/plain',data:Buffer.from('bad')}]),/not allowed/);
    assert.deepEqual((await readdir(join(dir,'uploads'))).sort(),before);
  }finally{service.close();await rm(dir,{recursive:true,force:true});}
});

test('direct and multipart uploads normalize declared MIME and identify invalid document or image content',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'upload-mime-'));
  const service=await createUploadService({dataDir:dir}),app=Fastify();
  t.after(async()=>{await app.close();service.close();await rm(dir,{recursive:true,force:true});});
  await registerUploadRoutes(app,service,{authenticated:()=>true,owner:()=>'owner'});
  const text=Buffer.from('sample');
  assert.equal((await service.store('owner',{name:'sample.txt',mime:' Text/Plain ; charset=utf-8 ',data:text})).mime,'text/plain');
  assert.equal((await service.store('owner',{name:'sample.txt',mime:'',data:text})).mime,'text/plain');
  await assert.rejects(service.store('owner',{name:'sample.txt',mime:'application/octet-stream',data:text}),{code:'UPLOAD_TYPE_UNSUPPORTED'});
  const before=(await readdir(join(dir,'uploads'))).sort();
  for(const [name,mime,data] of [['a.pdf',' Application/PDF ; version=1 ',text],['a.png','IMAGE/PNG',text],['a.txt','text/plain',Buffer.from([97,0,98])]] as const){
    const first={name:'first.txt',mime:'text/plain',data:text};
    await assert.rejects(service.storeMany('owner',[first,{name,mime,data}]),{code:'UPLOAD_TYPE_MISMATCH',statusCode:400});
    const body=Buffer.concat([Buffer.from('--sample\r\nContent-Disposition: form-data; name="file"; filename="first.txt"\r\nContent-Type: text/plain\r\n\r\nfirst\r\n--sample\r\nContent-Disposition: form-data; name="file"; filename="'+name+'"\r\nContent-Type: '+mime+'\r\n\r\n'),data,Buffer.from('\r\n--sample--\r\n')]);
    const res=await app.inject({url:'/api/uploads',method:'POST',headers:{'content-type':'multipart/form-data; boundary=sample'},payload:body});
    assert.equal(res.statusCode,400);assert.equal(res.json().code,'UPLOAD_TYPE_MISMATCH');
    assert.deepEqual((await readdir(join(dir,'uploads'))).sort(),before);
  }
});

test('default upload limits accept five 15 MiB files and reject larger files or a sixth attachment',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'uploads-defaults-'));
  const service=await createUploadService({dataDir:dir});
  try{
    const data=Buffer.alloc(15*1024*1024,65);
    const inputs=Array.from({length:5},(_,i)=>({name:`${i}.txt`,mime:'text/plain',data}));
    await assert.rejects(service.store('owner',{...inputs[0],data:Buffer.alloc(data.length+1,65)}),/15728640 bytes/);
    await assert.rejects(service.storeMany('owner',[...inputs,inputs[0]]),/5 files/);
    const uploaded=await service.storeMany('owner',inputs);
    assert.equal(uploaded.reduce((sum,item)=>sum+item.size,0),75*1024*1024);
    const claimed=await service.claim('owner',null,'default-limits',uploaded.map(item=>item.uploadId));
    assert.equal(claimed.inputs.length,5);
  }finally{service.close();await rm(dir,{recursive:true,force:true});}
});

test('multipart rejects a truncated file and rolls back the entire batch', async () => {
  const dir=await mkdtemp(join(tmpdir(),'uploads-route-'));
  const service=await createUploadService({dataDir:dir,maxFileBytes:4,quotaBytes:8});
  const app=Fastify();
  try{
    await registerUploadRoutes(app,service,{authenticated:()=>true,owner:()=> 'owner'});
    const body=(values:string[])=>values.map((value,i)=>`--boundary\r\nContent-Disposition: form-data; name="file"; filename="${i}.txt"\r\nContent-Type: text/plain\r\n\r\n${value}\r\n`).join('')+'--boundary--\r\n';
    const rejected=await app.inject({method:'POST',url:'/api/uploads',headers:{'content-type':'multipart/form-data; boundary=boundary'},payload:body(['ok','abcde'])});
    assert.equal(rejected.statusCode,413,rejected.body);
    assert.deepEqual(await readdir(join(dir,'uploads')),[]);
    const accepted=await app.inject({method:'POST',url:'/api/uploads',headers:{'content-type':'multipart/form-data; boundary=boundary'},payload:body(['abcd','efgh'])});
    assert.equal(accepted.statusCode,200,accepted.body);
    assert.deepEqual(accepted.json().uploads.map((x:any)=>x.size),[4,4]);
  }finally{await app.close();service.close();await rm(dir,{recursive:true,force:true});}
});

test('Markdown paste multipart preserves UTF-8 and CRLF and claims only a file reference',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'uploads-pasted-markdown-'));
  const service=await createUploadService({dataDir:dir}),app=Fastify();
  try{
    await registerUploadRoutes(app,service,{authenticated:()=>true,owner:()=> 'owner'});
    const source='# 粘贴原文\r\n\r\n'+('中文😀 `code`\r\n'.repeat(700))+'\r\n最后一行  ';
    const name='pasted-text-2026-10-29.md',boundary='markdown-paste-fixture';
    const multipart=(text:string)=>Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: text/markdown\r\n\r\n${text}\r\n--${boundary}--\r\n`,'utf8');
    const response=await app.inject({method:'POST',url:'/api/uploads',headers:{'content-type':`multipart/form-data; boundary=${boundary}`},payload:multipart(source)});
    assert.equal(response.statusCode,200,response.body);
    const item=response.json();assert.equal(item.name,name);assert.equal(item.mime,'text/markdown');assert.equal(item.kind,'file');assert.equal(item.size,Buffer.byteLength(source));
    const stored=await service.read('owner',item.uploadId);assert.deepEqual(stored.data,Buffer.from(source));assert.equal(stored.sha256,createHash('sha256').update(source).digest('hex'));
    const claimed=await service.claim('owner',null,'markdown-request',[item.uploadId]);assert.equal(claimed.inputs.length,1);
    const input=claimed.inputs[0];assert.equal(input.type,'text');
    if(input.type==='text'){assert.deepEqual(input.text_elements,[]);assert.ok(input.text.includes(name));assert.ok(input.text.includes(JSON.stringify(stored.path)));assert.ok(!input.text.includes(source));}
    const download=await app.inject({method:'GET',url:'/api/uploads/'+item.uploadId});
    assert.equal(download.headers['content-type'],'text/markdown');assert.equal(download.headers['x-content-type-options'],'nosniff');assert.match(String(download.headers['content-disposition']),/attachment;.*\.md/);assert.deepEqual(download.rawPayload,Buffer.from(source));
    const rejected=await app.inject({method:'POST',url:'/api/uploads',headers:{'content-type':`multipart/form-data; boundary=${boundary}`},payload:multipart('<script>'+('x'.repeat(5000)))});
    assert.equal(rejected.statusCode,400,rejected.body);assert.match(rejected.body,/content is not allowed/);assert.equal((await readdir(join(dir,'uploads'))).length,1);
  }finally{await app.close();service.close();await rm(dir,{recursive:true,force:true});}
});

test('upload streams chunks into private temp storage and hashes the original bytes', async () => {
  const dir=await mkdtemp(join(tmpdir(),'uploads-stream-'));
  const service=await createUploadService({dataDir:dir});
  try{
    async function* chunks(){
      yield Buffer.from('first');
      const paths=await readdir(join(dir,'uploads'));
      assert.equal(paths.length,1);
      assert.ok(paths[0].endsWith('.tmp'));
      assert.equal(await readFile(join(dir,'uploads',paths[0]),'utf8'),'first');
      yield Buffer.from('second');
    }
    const [item]=await service.storeStreams('owner',[{name:'a.txt',mime:'text/plain',data:chunks()}]);
    const stored=await service.read('owner',item.uploadId);
    assert.equal(stored.data.toString(),'firstsecond');
    assert.equal(stored.sha256,createHash('sha256').update('firstsecond').digest('hex'));
  }finally{service.close();await rm(dir,{recursive:true,force:true});}
});

test('upload validates content, persists privately, and claim is idempotent', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'uploads-'));
  let service: Awaited<ReturnType<typeof createUploadService>> | undefined;
  try {
    service = await createUploadService({ dataDir: dir, quotaBytes: 1024 });
    await assert.rejects(service.store('owner', { name: 'x.png', mime: 'image/png', data: Buffer.from('<html>') }), /content/i);
    await assert.rejects(service.store('owner', { name: 'notes.txt', mime: 'text/plain', data: Buffer.from('MZfake executable') }), /content/i);
    await assert.rejects(service.store('owner', { name: 'notes.json', mime: 'text/plain', data: Buffer.from('plain') }), /extension/i);
    const pdf=await service.store('owner',{name:'binary.pdf',mime:'application/pdf',data:Buffer.from([37,80,68,70,45,49,46,55,10,0,1])});
    assert.equal(pdf.kind,'file');
    const uploaded = await service.store('owner', { name: '../../photo.png', mime: 'image/png', data: png });
    assert.equal(uploaded.kind, 'image');
    assert.equal(uploaded.name, 'photo.png');
    await assert.rejects(service.store('owner', { name: 'cut.png', mime: 'image/png', data: png.subarray(0, 33) }), /image content/i);
    const first = await service.claim('owner', null, 'request-1', [uploaded.uploadId]);
    assert.equal(await service.bindClaim('owner', 'request-1', 'thread-1'), 1);
    const again = await service.claim('owner', null, 'request-1', [uploaded.uploadId]);
    assert.deepEqual(again, first);
    assert.equal(first.inputs[0].type, 'localImage');
    assert.deepEqual(await readFile((first.inputs[0] as {path:string}).path), png);
    await assert.rejects(service.bindClaim('owner', 'request-1', 'thread-2'), /another thread/i);
    assert.equal(await service.rollbackClaim('owner', 'request-1'), 0);
    assert.equal(service.listForThread('owner', 'thread-1').length, 1);
    await assert.rejects(service.claim('other', 'thread-1', 'request-1', [uploaded.uploadId]), /not found/i);
  } finally { service?.close(); await rm(dir, { recursive: true, force: true }); }
});

test('upload enforces per-file, batch, count, and durable quota limits', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'uploads-'));
  try {
    const service = await createUploadService({ dataDir: dir, maxFileBytes: 10, maxBatchBytes: 15, quotaBytes: 20 });
    await assert.rejects(service.store('owner', { name: 'a.txt', mime: 'text/plain', data: Buffer.alloc(11) }), /10 bytes/);
    await assert.rejects(service.storeMany('owner', Array.from({length: 6}, (_, i) => ({ name: `${i}.txt`, mime: 'text/plain', data: Buffer.from('a') }))), /5 files/);
    await assert.rejects(service.storeMany('owner', [{name:'a.txt',mime:'text/plain',data:Buffer.alloc(8)},{name:'b.txt',mime:'text/plain',data:Buffer.alloc(8)}]), /15 bytes/);
    await service.store('owner', { name: 'a.txt', mime: 'text/plain', data: Buffer.alloc(10, 65) });
    await service.store('owner', { name: 'b.txt', mime: 'text/plain', data: Buffer.alloc(10, 66) });
    await assert.rejects(service.store('owner', { name: 'c.txt', mime: 'text/plain', data: Buffer.from('x') }), /quota/i);
    await service.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('concurrent stores reserve quota and failed batches leave no durable rows', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'uploads-'));
  const service = await createUploadService({ dataDir: dir, maxFileBytes: 20, maxBatchBytes: 30, quotaBytes: 20 });
  try {
    const settled=await Promise.allSettled([
      service.store('owner',{name:'a.txt',mime:'text/plain',data:Buffer.alloc(12,65)}),
      service.store('owner',{name:'b.txt',mime:'text/plain',data:Buffer.alloc(12,66)})
    ]);
    assert.equal(settled.filter(x=>x.status==='fulfilled').length,1);
    await assert.rejects(service.storeMany('owner',[{name:'ok.txt',mime:'text/plain',data:Buffer.from('ok')},{name:'bad.svg',mime:'image/svg+xml',data:Buffer.from('<svg/>')}]),/allowed/);
    const winner=(settled.find(x=>x.status==='fulfilled') as PromiseFulfilledResult<any>).value;
    assert.deepEqual((await service.read('owner',winner.uploadId)).data,Buffer.alloc(12,winner.name==='a.txt'?65:66));
  } finally { service.close(); await rm(dir,{recursive:true,force:true}); }
});

test('claim enforces aggregate bytes and only rolls back unaccepted requests', async () => {
  const dir=await mkdtemp(join(tmpdir(),'uploads-'));
  const service=await createUploadService({dataDir:dir,maxFileBytes:20,maxBatchBytes:15,quotaBytes:100});
  try{
    const a=await service.store('owner',{name:'a.txt',mime:'text/plain',data:Buffer.alloc(8,65)});
    const b=await service.store('owner',{name:'b.txt',mime:'text/plain',data:Buffer.alloc(8,66)});
    await assert.rejects(service.claim('owner',null,'too-large',[a.uploadId,b.uploadId]),/15 bytes/);
    await service.claim('owner',null,'retryable',[a.uploadId]);
    assert.equal(await service.rollbackClaim('owner','retryable'),1);
    await service.claim('owner','thread-1','accepted',[a.uploadId]);
    await service.bindClaim('owner','accepted','thread-1');
    assert.equal(await service.rollbackClaim('owner','accepted'),0);
  }finally{service.close();await rm(dir,{recursive:true,force:true});}
});

test('cleanup and claim cannot produce a claimed missing attachment', async () => {
  const dir=await mkdtemp(join(tmpdir(),'uploads-'));
  const service=await createUploadService({dataDir:dir,draftTtlMs:1});
  try{
    const item=await service.store('owner',{name:'a.txt',mime:'text/plain',data:Buffer.from('a')});
    const [cleaned,claimed]=await Promise.allSettled([service.cleanup(Date.now()+10),service.claim('owner',null,'request',[item.uploadId])]);
    assert.ok(cleaned.status==='fulfilled');
    if(claimed.status==='fulfilled')assert.deepEqual((await service.read('owner',item.uploadId)).data,Buffer.from('a'));
    else await assert.rejects(service.read('owner',item.uploadId),/not found/);
  }finally{service.close();await rm(dir,{recursive:true,force:true});}
});

test('pending and accepted attachments occupy their actual quota across restart until an explicit rejection frees a draft',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'claim-quota-')),options={dataDir:dir,quotaBytes:6,draftTtlMs:60000};
  let uploads=await createUploadService(options);
  t.after(async()=>{uploads.close();await rm(dir,{recursive:true,force:true});});
  const file=(name:string,value:string)=>({name,mime:'text/plain',data:Buffer.from(value)});
  const [pending,rejected]=await uploads.storeMany('owner',[file('one.txt','one'),file('two.txt','two')]);
  const {inputs}=await uploads.claim('owner',null,'pending',[pending.uploadId]);
  await uploads.claim('owner','thread','rejected',[rejected.uploadId]);
  uploads.close();uploads=await createUploadService(options);
  await assert.rejects(uploads.claim('owner',null,'pending',[pending.uploadId]),{code:'RUNTIME_RESULT_UNKNOWN'});
  await uploads.cleanup(Date.now()+120000);
  await assert.rejects(uploads.store('owner',file('more.txt','x')),/quota/i);
  assert.equal(await uploads.rollbackClaim('owner','rejected'),1);
  assert.equal(await uploads.cleanup(Date.now()+120000),1);
  await uploads.store('owner',file('replacement.txt','new'));
  uploads.confirmClaims('owner','thread',[{clientId:'pending',content:inputs}]);
  const original=await uploads.read('owner',pending.uploadId);
  assert.deepEqual(original.data,Buffer.from('one'));
  assert.equal(original.sha256,createHash('sha256').update('one').digest('hex'));
  assert.equal(await uploads.rollbackClaim('owner','pending'),0);
  await assert.rejects(uploads.store('owner',file('more.txt','x')),/quota/i);
});
