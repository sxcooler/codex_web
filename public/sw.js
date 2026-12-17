const CACHE = 'codex-static-v2';
self.addEventListener('install', event => { event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(['/','/icon.svg','/manifest.webmanifest']))); self.skipWaiting(); });
self.addEventListener('activate', event => { event.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(key=>key.startsWith('codex-static-')&&key!==CACHE).map(key=>caches.delete(key)))).then(()=>self.clients.claim())); });
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;
  if (event.request.mode === 'navigate') {
    event.respondWith(fetch(event.request).catch(()=>new Response('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Codex Web · 离线</title><h1>暂时无法连接</h1><p>请检查网络，确认设备与开发机连接到同一局域网或虚拟网络，并确认服务在线。任务不会因为页面断线而停止。</p><a href="/">重新连接</a></html>',{headers:{'content-type':'text/html; charset=utf-8'}})));
  } else if (/^\/assets\/[\w.-]+$/.test(url.pathname)) {
    event.respondWith(caches.open(CACHE).then(async cache => (await cache.match(event.request)) ?? fetch(event.request).then(async response=>{if(response.ok)await cache.put(event.request,response.clone());return response;})));
  }
});
let pendingClick,pendingProbe,latestClick=0,activation=Promise.resolve();
let supportsConversationIdentity=false;
async function legacyRoutingAllowed(){
  if(supportsConversationIdentity)return false;
  try{
    const response=await fetch('/api/auth/session',{cache:'no-store',credentials:'same-origin',signal:AbortSignal.timeout(1500)});
    if(!response.ok)return false;
    const session=await response.json();
    if(session.conversationIdentity===true)supportsConversationIdentity=true;
    return !supportsConversationIdentity&&typeof session.authenticated==='boolean';
  }catch{return false;}
}
self.addEventListener('message',event=>{
  if(event.data?.type!=='codex-notification-ready')return;
  try{if(new URL(event.source.url).origin!==self.location.origin)return;}catch{return;}
  if(event.data.conversationIdentity===true||notificationTarget(event.data)?.conversationId)supportsConversationIdentity=true;
  pendingProbe?.resend(event.source.id);
  const pending=pendingClick;if(!pending||pending.readyResent||event.source.id!==pending.clientId)return;
  pending.readyResent=true;pending.deliver();
});
async function currentThreadClient(clients,rawTarget,deadline,clickProbe=true){
  const target=typeof rawTarget==='string'?{threadId:rawTarget}:rawTarget;
  const {threadId,conversationId}=target;
  if(!clients.length||performance.now()>=deadline)return null;
  const messageType=clickProbe?'codex-notification-route':'codex-notification-view';
  const channels=[],finished=new Set(),resent=new Set();let timer,pending;
  try{
    return await new Promise(resolve=>{
      const choose=()=>resolve(null);
      const send=client=>{
        if(performance.now()>=deadline){choose();return;}
        const channel=new MessageChannel();channels.push(channel);
        channel.port1.onmessage=event=>{
          if(event.data?.type!==messageType||finished.has(client))return;
          finished.add(client);
          const identity=notificationTarget(event.data);
          if(identity?.conversationId)supportsConversationIdentity=true;
          const matches=conversationId?identity?.conversationId===conversationId:
            !!threadId&&identity?.threadId===threadId&&!supportsConversationIdentity;
          if(matches&&(clickProbe||event.data.viewing!==false)){resolve(client);return;}
          if(finished.size===clients.length)choose();
        };
        try{client.postMessage({type:messageType},[channel.port2]);}catch{finished.add(client);if(finished.size===clients.length)choose();}
      };
      pending={cancel:()=>resolve(null),resend:id=>{const client=clients.find(item=>item.id===id);if(client&&!finished.has(client)&&!resent.has(client)){resent.add(client);send(client);}}};if(clickProbe)pendingProbe=pending;
      timer=setTimeout(choose,Math.max(0,deadline-performance.now()));
      for(const client of clients)send(client);
    });
  }finally{clearTimeout(timer);for(const channel of channels){channel.port1.close();channel.port2.close();}if(pendingProbe===pending)pendingProbe=undefined;}
}
// A started focus cannot be cancelled; queue newer activations so the newest click finishes last.
function activate(click,action){const job=activation.then(()=>{if(click===latestClick)return action();});activation=job.catch(()=>{});return job;}
function notificationTarget(value){
  if(!value)return null;
  const target={};
  if(value.threadId!==undefined){
    if(typeof value.threadId!=='string'||!/^[a-zA-Z0-9-]{1,256}$/.test(value.threadId))return null;
    target.threadId=value.threadId;
  }
  if(value.conversationId!==undefined){
    if(typeof value.conversationId!=='string'||!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value.conversationId))return null;
    target.conversationId=value.conversationId.toLowerCase();
  }
  if(!target.threadId&&!target.conversationId)return null;
  for(const key of ['turnId','roundId','itemId','requestId']){if(value[key]===undefined)continue;if(typeof value[key]!=='string'||!/^[a-zA-Z0-9:_-]{1,256}$/.test(value[key]))return null;target[key]=value[key];}
  if(target.roundId&&(!target.conversationId||target.threadId||target.turnId||target.itemId))return null;
  if(value.kind!==undefined){if(!['complete','failed','approval','input'].includes(value.kind))return null;target.kind=value.kind;}
  return target;
}

async function deliverNotificationTarget(client,target,deadline){
  if(performance.now()>=deadline)return false;
  const channels=[];let timer,pending;
  try{
    const accepted=new Promise(resolve=>{
      pendingClick?.cancel();timer=setTimeout(()=>resolve(false),deadline-performance.now());
      const deliver=()=>{if(performance.now()>=deadline){resolve(false);return;}const channel=new MessageChannel();channels.push(channel);channel.port1.onmessage=event=>{const reply=event.data;if(reply?.type==='codex-notification-accepted'&&Object.keys(target).every(key=>reply.target?.[key]===target[key]))resolve(performance.now()<deadline);};try{client.postMessage({type:'codex-notification-target',target},[channel.port2]);}catch{resolve(false);}};
      pending={target,clientId:client.id,deliver,cancel:()=>resolve(true),readyResent:false};pendingClick=pending;
    });
    pending.deliver();
    return await accepted;
  }finally{clearTimeout(timer);for(const channel of channels){channel.port1.close();channel.port2.close();}if(pendingClick===pending)pendingClick=undefined;}
}
async function isViewingThread(target){
  const deadline=performance.now()+1000;let timer;
  const foreground=client=>{try{return client?.frameType==='top-level'&&client.focused===true&&client.visibilityState==='visible'&&new URL(client.url).origin===self.location.origin;}catch{return false;}};
  try{
    return await Promise.race([
      (async()=>{
        const clients=(await self.clients.matchAll({type:'window',includeUncontrolled:true})).filter(foreground);
        const client=await currentThreadClient(clients,target,deadline,false);
        return !!client&&performance.now()<deadline&&foreground(await self.clients.get(client.id))&&performance.now()<deadline;
      })(),
      new Promise(resolve=>{timer=setTimeout(()=>resolve(false),Math.max(0,deadline-performance.now()));})
    ]);
  }catch{return false;}finally{clearTimeout(timer);}
}
function harnessTarget(value){
  if(!value||typeof value.projectId!=='string'||typeof value.taskId!=='string'||!(/^[a-f0-9]{24}$/.test(value.projectId)&&/^[a-f0-9-]{36}$/.test(value.taskId))||!['needs_you','ready','unknown','blocked'].includes(value.kind))return null;
  return {projectId:value.projectId,taskId:value.taskId,kind:value.kind};
}
function showWorkbenchNotice(title){
  return self.registration.showNotification(title,{body:'点击打开工作台',requireInteraction:true,icon:'/icon.svg',data:{openWorkbench:true}});
}
self.addEventListener('push',event=>{
  let data;try{data=event.data?.json();}catch{return;}
  const task=harnessTarget(data);
  if(task){
    const title={needs_you:'需要确认',ready:'任务待验收',unknown:'需要核查',blocked:'任务阻塞'}[task.kind];
    event.waitUntil(self.registration.showNotification(title,{body:'点击查看任务与证据',requireInteraction:true,icon:'/icon.svg',tag:'harness-'+task.taskId,data:task}));return;
  }
  if(data?.openWorkbench===true){
    const title=['任务完成','任务失败','需要确认'].includes(data.title)?data.title:'Codex 通知';
    event.waitUntil(showWorkbenchNotice(title));return;
  }
  const target=notificationTarget(data);if(!target)return;
  const title=['任务完成','任务失败','需要确认'].includes(data.title)?data.title:'Codex 通知';
  const body=target.kind==='failed'?'点击查看失败原因':target.kind==='approval'||target.kind==='input'?'点击查看待确认项':target.kind==='complete'?'点击查看本轮答复':'点击打开会话';
  event.waitUntil((async()=>{
    if(!target.conversationId&&!await legacyRoutingAllowed())return showWorkbenchNotice(title);
    const viewing=await isViewingThread(target);
    if(!target.conversationId&&supportsConversationIdentity)return showWorkbenchNotice(title);
    if(!viewing)return self.registration.showNotification(title,{body,requireInteraction:true,icon:'/icon.svg',tag:'codex-'+(target.conversationId??target.threadId),data:target});
  })());
});
self.addEventListener('notificationclick',event=>{
  event.notification.close();
  const task=harnessTarget(event.notification.data);
  if(task){
    const url=new URL('/harness',self.location.origin);
    url.searchParams.set('project',task.projectId);url.searchParams.set('task',task.taskId);
    event.waitUntil(self.clients.openWindow(url.href));return;
  }
  if(event.notification.data?.openWorkbench===true){
    const click=++latestClick;pendingClick?.cancel();pendingProbe?.cancel();
    event.waitUntil(activate(click,()=>self.clients.openWindow(new URL('/',self.location.origin).href)));return;
  }
  const target=notificationTarget(event.notification.data);if(!target)return;
  const click=++latestClick,deadline=performance.now()+5000;pendingClick?.cancel();pendingProbe?.cancel();
  const url=new URL(target.conversationId?'/conversations/'+target.conversationId:'/sessions/'+encodeURIComponent(target.threadId),self.location.origin);
  const position=['turnId','roundId','itemId','requestId','kind'];
  if(position.some(key=>target[key])){
    url.searchParams.set('notification','1');
    if(target.conversationId&&target.threadId)url.searchParams.set('nativeThreadId',target.threadId);
    for(const key of position)if(target[key])url.searchParams.set(key,target[key]);
  }
  event.waitUntil((async()=>{
    if(!target.conversationId&&!await legacyRoutingAllowed())return activate(click,()=>self.clients.openWindow(new URL('/',url).href));
    let clients=await self.clients.matchAll({type:'window',includeUncontrolled:true});
    if(click!==latestClick)return;
    clients=clients.filter(item=>{try{return item.frameType==='top-level'&&new URL(item.url).origin===url.origin;}catch{return false;}});
    const client=await currentThreadClient(clients,target,deadline);
    return activate(click,async()=>{
      if(!target.conversationId&&supportsConversationIdentity)return self.clients.openWindow(new URL('/',url).href);
      if(client&&await deliverNotificationTarget(client,target,deadline)){
        if(click!==latestClick)return;
        try{await client.focus();return;}catch{}
      }
      if(click===latestClick)return self.clients.openWindow(!target.conversationId&&supportsConversationIdentity?new URL('/',url).href:url.href);
    });
  })());
});
