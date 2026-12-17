import {readFile} from 'node:fs/promises';
import {expect,test} from '@playwright/test';
import sharp from 'sharp';

function demoPdf(){
  const content='BT /F1 24 Tf 40 110 Td (Attachment PDF preview) Tj ET';
  const objects=[
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 360 220] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let pdf='%PDF-1.4\n';
  const positions=objects.map((body,index)=>{
    const position=pdf.length;
    pdf+=`${index+1} 0 obj\n${body}\nendobj\n`;
    return position;
  });
  return Buffer.from(pdf+'xref\n0 6\n0000000000 65535 f \n'+positions.map(offset=>`${String(offset).padStart(10,'0')} 00000 n \n`).join('')+
    `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`);
}

test('a recovered draft previews files on demand, stops playback on switch and reports expiration',async({page},info)=>{
  const pdf=demoPdf();
  const video=await readFile(new URL('./fixtures/video/sample.mp4',import.meta.url));
  const json=Buffer.from('{"safe":"<script>not executed</script>"}');
  const uploads=[
    {name:'document.pdf',type:'application/pdf',data:pdf},
    {name:'recording.mp4',type:'video/mp4',data:video},
    {name:'report.json',type:'application/json',data:json},
    {name:'expired.txt',type:'text/plain',data:undefined},
  ].map((file,index)=>({...file,uploadId:`00000000-0000-4000-8000-00000000000${index}`,size:file.data?.length??20,status:'ready'}));
  const scope='f'.repeat(64),tab='00000000-0000-4000-8000-000000000009';
  const reads:string[]=[];
  await page.setViewportSize({width:390,height:900});
  await page.addInitScript(({scope,tab,labels})=>{
    history.replaceState({codexWebNativeCreationTab:tab},'');
    localStorage.setItem('codex-web:locale:v1','zh-CN');
    localStorage.setItem('codex-web.agent','antigravity');
    sessionStorage.setItem('codex-web:creation-draft:v1:new:',JSON.stringify({scope,tab,draft:{text:'恢复的草稿',
      creation:{agentId:'antigravity',mode:'existing',projectId:'',name:'',folder:'',repo:''},attachments:labels}}));
    window.EventSource=class extends EventTarget {close(){}} as unknown as typeof EventSource;
    const revoked:string[]=[];
    const revokeObjectURL=URL.revokeObjectURL.bind(URL);
    URL.revokeObjectURL=url=>{revoked.push(url);revokeObjectURL(url);};
    Reflect.set(window,'fixtureRevokedUrls',revoked);
  },{scope,tab,labels:uploads.map(({name,size,uploadId,status})=>({name,size,uploadId,status}))});
  await page.route('**/api/**',route=>{
    const path=new URL(route.request().url()).pathname;
    if(path==='/api/auth/session')return route.fulfill({json:{authenticated:true,csrfToken:'fixture',roundDraftScope:scope}});
    if(path==='/api/agents')return route.fulfill({json:{agents:[{id:'antigravity',label:'Antigravity',view:'standard',available:true,conversation:false}]}});
    if(path==='/api/projects')return route.fulfill({json:{projects:[],workRoot:'C:/isolated'}});
    if(path==='/api/project-catalog')return route.fulfill({json:{state:'ready',projects:[],workspaces:[]}});
    if(path.endsWith('/models'))return route.fulfill({json:{models:[]}});
    const file=uploads.find(file=>path==='/api/uploads/'+file.uploadId);
    if(file){
      reads.push(file.name);
      return file.data?route.fulfill({contentType:file.type,body:file.data}):route.fulfill({status:404,json:{error:'Expired'}});
    }
    return route.fulfill({json:{data:[],nextCursor:null}});
  });
  await page.goto('/new',{waitUntil:'domcontentloaded'});
  const prompt=page.locator('.home textarea');
  await expect(prompt).toHaveValue('恢复的草稿');
  await expect(page.locator('[data-draft-attachment]')).toHaveCount(4);
  expect(reads).toEqual([]);
  const trigger=page.getByRole('button',{name:'预览附件 document.pdf'});
  await prompt.evaluate(field=>(field as HTMLTextAreaElement).setSelectionRange(1,3));
  await trigger.click();
  const preview=page.locator('.attachment-preview:modal');
  await expect(preview).toHaveAccessibleName('document.pdf');
  const supportsPdf=await page.evaluate(()=>navigator.pdfViewerEnabled);
  if(supportsPdf){
    const frame=preview.locator('iframe[title="document.pdf"]');
    await expect(frame).toHaveAttribute('src',/^blob:/);
    await expect.poll(async()=>{
      const {channels}=await sharp(await frame.screenshot()).stats();
      return channels[0].stdev;
    },{timeout:10000}).toBeGreaterThan(10);
    await page.screenshot({path:info.outputPath('pdf-zh-mobile.png')});
  }else await expect(preview.getByText('浏览器无法预览这个附件',{exact:false})).toBeVisible();
  await expect(preview.getByRole('link',{name:'下载完整文件'})).toHaveAttribute('download','document.pdf');
  await preview.getByRole('button',{name:'下一个附件'}).click();
  const videoElement=preview.locator('video');
  await expect(videoElement).toHaveAttribute('controls','');
  await expect.poll(()=>videoElement.evaluate(node=>(node as HTMLVideoElement).readyState)).toBeGreaterThanOrEqual(2);
  await videoElement.evaluate(async node=>{
    const player=node as HTMLVideoElement;
    player.muted=true;
    player.loop=true;
    await player.play();
    Reflect.set(window,'fixtureVideoPlayer',player);
  });
  const videoUrl=await videoElement.getAttribute('src');
  await page.screenshot({path:info.outputPath('video-zh-mobile.png')});
  await preview.getByRole('button',{name:'下一个附件'}).click();
  await expect(preview.locator('video')).toHaveCount(0);
  expect(await page.evaluate(()=>Reflect.get(window,'fixtureVideoPlayer').paused)).toBe(true);
  await expect(preview.locator('pre')).toHaveText(json.toString());
  await expect(preview.locator('script')).toHaveCount(0);
  await expect.poll(()=>page.evaluate(()=>Reflect.get(window,'fixtureRevokedUrls'))).toContain(videoUrl);
  await page.screenshot({path:info.outputPath('json-zh-mobile.png')});
  await preview.getByRole('button',{name:'下一个附件'}).click();
  await expect(preview.getByText('附件暂不可读或已过期。请重新添加。')).toBeVisible();
  await expect(preview.getByRole('link',{name:'下载完整文件'})).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await expect(prompt).toHaveValue('恢复的草稿');
  expect(await prompt.evaluate(field=>[(field as HTMLTextAreaElement).selectionStart,(field as HTMLTextAreaElement).selectionEnd])).toEqual([1,3]);
  expect(reads).toEqual(uploads.map(file=>file.name));
});
