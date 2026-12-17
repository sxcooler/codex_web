import type {ActivityFrame,ActivityRow,ActivityState} from '../../src/harness.ts';
export const activityProjects=['web-console','map-viewer','media-kit'].map((name,i)=>({
  id:(i+1).toString().repeat(16),path:'C:/isolated/'+name,name
}));

export function exampleActivity(count=6,en=false,at=Date.now()):ActivityFrame{
  const titles=en?['Fix sidebar keyboard focus','Compare navigation models','Speed up session recovery','Investigate playback stalls','Redesign Git interactions','Investigate input latency']:
    ['修复侧栏键盘焦点','导航模型对照实验','优化会话恢复速度','分析视频末尾卡顿','Git 面板交互改版','排查输入延迟'];
  const statuses:ActivityState[]=['approval','input','running','running','running','unknown'];
  const rows=Array.from({length:count},(_,i):ActivityRow=>{
    const state=statuses[i]??'running',updatedAt=at-1000*([120,60,8,24,42,360][i]??4);
    const startedAt=at-(28-(i%7)*2)*60_000;
    const id='00000000-0000-4000-8000-'+String(i).padStart(12,'0');
    const task=i===4;
    return {id,title:titles[i]??'Session '+i,state,agent:i===3?'antigravity':'codex',startedAt,updatedAt,
      projectId:i===6?undefined:activityProjects[[0,1,0,1,0,2][i]??0].id,
      ...(task?{taskId:'isolated-workflow',step:'review'}:{conversationId:id,roundId:'round-'+i,requestId:i<2?'request-'+i:undefined}),
      events:[
        {at:startedAt,state:'running',kind:'running'},
        {at:startedAt+135000,state:'running',kind:'thinking'},
        {at:startedAt+210000,state:'running',kind:'command'},
        {at:startedAt+255000,state:'running',kind:'toolDone'},
        {at:startedAt+372000,state:'unknown',kind:'unknown'},
        {at:startedAt+420000,state:'running',kind:task?'stage':'running',step:task?'spec':undefined},
        {at:updatedAt-132000,state:'running',kind:i===0?'edited':'toolDone',label:i===2?'TypeScript':undefined},
        {at:updatedAt,state,kind:task?'stage':state==='running'?(i===2?'command':'thinking'):state,step:task?'review':undefined},
      ]};
  });
  return {at,version:10,rows,removed:[],reset:true,nativeOffline:false,limited:false};
}
export function workbenchResponse(path:string){
  switch(path){
    case '/api/auth/session':return {authenticated:true,activityWorkbench:true,csrfToken:'isolated'};
    case '/api/projects':return {projects:activityProjects,workRoot:'C:/isolated'};
    case '/api/project-catalog':return {state:'ready',projects:[],workspaces:[]};
    case '/api/sessions':return {data:[],nextCursor:null};
    case '/api/conversation-attention':return {items:[],coverage:{native:'observed',editor:'observed',canonical:'observed'}};
    case '/api/agents':return {agents:[]};
    case '/api/harness/v1/overview':return {projects:activityProjects.map(p=>({projectId:p.id,tasks:[]}))};
    default:return path.endsWith('/snapshot')?{cursor:0,tasks:[]}:{};
  }
}
