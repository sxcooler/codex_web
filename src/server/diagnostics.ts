import {appendFile,rename,stat} from 'node:fs/promises';
import {join} from 'node:path';
import {monitorEventLoopDelay,performance} from 'node:perf_hooks';
import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';

import {diagnosticId,type ConversationReadBranch,type ConversationReadPhase,type ConversationReadTiming,type DiagnosticEvent} from '../shared/diagnostics.ts';
export { diagnosticCode, diagnosticId, type DiagnosticEvent } from '../shared/diagnostics.ts';
const FILE_BYTES=1024*1024,QUEUE_BYTES=64*1024,SLOW_HTTP_MS=1000;

type ReadOutcome='ok'|'failed'|'deferred';
type ReadPhases={attempt:number;branch:ConversationReadBranch;phase:ConversationReadPhase;elapsedMs:number;outcome:ReadOutcome}[];
type ConversationReadTrace={attempt:(number:number,branch:ConversationReadBranch)=>ConversationReadTiming};

export async function traceConversationRead<T>(request:FastifyRequest,reply:FastifyReply,read:'timeline'|'capabilities',
  record:((event:DiagnosticEvent)=>void)|undefined,isDeferredRead:(request:FastifyRequest,error:unknown)=>boolean,
  operation:(trace?:ConversationReadTrace)=>Promise<T>):Promise<T>{
  if(!record||!/^[A-Za-z0-9_-]{1,128}$/.test(request.id))return operation();
  const started=performance.now(),phases:ReadPhases=[];
  let aborted=false,statusCode=500;
  let outcome:ReadOutcome='failed';
  const close=()=>{aborted=!reply.raw.writableFinished;};
  reply.raw.once('close',close);
  try{
    const result=await operation({attempt(attempt,branch){
      return {branch(value){branch=value;},start(phase){
        const began=performance.now();
        return (result,error)=>{
          if(phases.length<32)phases.push({attempt,branch,phase,elapsedMs:Math.round(performance.now()-began),
            outcome:result==='failed'&&isDeferredRead(request,error)?'deferred':result});
        };
      }};
    }});
    statusCode=reply.statusCode;
    outcome=statusCode>=400?'failed':'ok';
    return result;
  }catch(error){
    if(isDeferredRead(request,error)){
      statusCode=200;outcome='deferred';
    }else{
      const status=(error as {statusCode?:number}|undefined)?.statusCode;
      if(typeof status==='number'&&Number.isInteger(status)&&status>=400&&status<=599)statusCode=status;
    }
    throw error;
  }finally{
    reply.raw.off('close',close);
    const elapsedMs=Math.round(performance.now()-started);
    if(aborted||elapsedMs>=SLOW_HTTP_MS||statusCode>=500){
      try{record({event:'conversation_read_end',requestId:request.id,read,statusCode,outcome,elapsedMs,transportAborted:aborted,phases});}
      catch{/* Diagnostics cannot alter the response. */}
    }
  }
}

// Local, bounded records; API exception fields are explicit, never request bodies or raw error objects.
export class Diagnostics {
  private file:string;
  private queue:string[]=[];
  private queuedBytes=0;
  private size:number|undefined;
  private writing?:Promise<void>;
  private closed=false;
  private dropped=0;
  private writeFailures=0;
  private lastWriteAt:number|null=null;
  private loop=monitorEventLoopDelay({resolution:20});
  private cpu=process.cpuUsage();
  private sampledAt=performance.now();
  private timer:ReturnType<typeof setInterval>;
  private sequence=0;
  private http=new Map<number,{id:number;requestId:string;method:string;route:string;threadId?:string;recovery?:string;started:number}>();
  private httpRequests=new WeakMap<FastifyRequest,{id:number;requestId:string;method:string;route:string;threadId?:string;recovery?:string}>();
  private active=0;
  private streams=0;
  private runtime:()=>unknown;
  private agentAvailability?:{checkedAt:string;sources:{id:string;available:boolean}[]};

  observeAgents(agents:readonly {id:string;available:boolean}[]){
    this.agentAvailability={checkedAt:new Date().toISOString(),sources:agents.map(({id,available})=>({id,available}))};
  }

  constructor(directory:string,runtime:()=>unknown=()=>undefined){
    this.file=join(directory,'diagnostics.jsonl');this.runtime=runtime;
    this.loop.enable();this.timer=setInterval(()=>this.sample(),10_000);this.timer.unref();
    this.record({event:'start',parentPid:process.ppid,nodeVersion:process.version});
  }
  record=(event:DiagnosticEvent):void=>{
    if(this.closed)return;
    try {
      const line=JSON.stringify({...event,time:new Date().toISOString(),pid:process.pid})+'\n',bytes=Buffer.byteLength(line);
      if(bytes>16*1024||this.queuedBytes+bytes>QUEUE_BYTES){this.dropped++;return;}
      this.queue.push(line);this.queuedBytes+=bytes;
      this.startWrite();
    } catch {this.dropped++;}
  };
  private startWrite(){this.writing??=this.drain().finally(()=>{this.writing=undefined;if(this.queue.length)this.startWrite();});}
  private async drain(){
    let batchCount=0;
    try {
      this.size??=(await stat(this.file).catch((error:NodeJS.ErrnoException)=>{if(error.code==='ENOENT')return {size:0};throw error;})).size;
      while(this.queue.length){
        const batch=this.queue.join('');batchCount=this.queue.length;this.queue=[];this.queuedBytes=0;const bytes=Buffer.byteLength(batch);
        if(this.size+bytes>FILE_BYTES){await rename(this.file,this.file+'.1');this.size=0;}
        await appendFile(this.file,batch,{mode:0o600});this.lastWriteAt=Date.now();this.size+=bytes;batchCount=0;
      }
    } catch {
      this.writeFailures++;this.dropped+=batchCount+this.queue.length;this.queue=[];this.queuedBytes=0;this.size=undefined;
      if(this.writeFailures===1)console.error('Diagnostic log unavailable; service continues without durable diagnostics.');
    }
  }
  async flush(){while(this.writing)await this.writing;}
  status(){return {enabled:!this.closed,lastWriteAt:this.lastWriteAt,dropped:this.dropped,writeFailures:this.writeFailures};}
  sample=()=>{
    if(this.closed)return;
    try {
    const now=performance.now(),cpu=process.cpuUsage(),memory=process.memoryUsage();
    this.record({event:'sample',intervalMs:Math.round(now-this.sampledAt),cpuUserMs:(cpu.user-this.cpu.user)/1000,cpuSystemMs:(cpu.system-this.cpu.system)/1000,
      rssBytes:memory.rss,heapUsedBytes:memory.heapUsed,externalBytes:memory.external,loopMaxMs:Math.round(this.loop.max/1e6),
      http:{active:this.active,streams:this.streams,tracked:this.http.size,pending:[...this.http.values()].slice(0,10).map(({started,...request})=>({...request,elapsedMs:Math.round(now-started)}))},
      runtime:this.runtime(),agentAvailability:this.agentAvailability,dropped:this.dropped,writeFailures:this.writeFailures});
    this.cpu=cpu;this.sampledAt=now;this.loop.reset();
    } catch {this.dropped++;}
  };
  recordHttpError(request:FastifyRequest,exception:DiagnosticEvent){
    const metadata=this.httpRequests.get(request);
    if(metadata)this.record({...exception,...metadata,event:'http_error'});
  }
  attach(app:FastifyInstance){
    app.addHook('onRequest',async(request,reply)=>{
      const route=request.routeOptions.url;if(!route?.startsWith('/api/'))return;
      const stream=route.endsWith('/events'),id=++this.sequence,started=performance.now();
      const hint=(request.query as any)?.recovery,recovery=route==='/api/sessions'&&request.method==='GET'&&typeof hint==='string'&&['foreground','stream-ready','shared-update','manual'].includes(hint)?hint:undefined;
      const metadata={id,requestId:request.id,method:request.method,route,threadId:diagnosticId((request.params as any)?.threadId),...(recovery?{recovery}:{})};
      this.httpRequests.set(request,metadata);
      if(stream)this.streams++;else{this.active++;if(this.http.size<256)this.http.set(id,{...metadata,started});}
      let ended=false;
      const finish=(outcome:string)=>{
        if(ended)return;ended=true;
        if(stream)this.streams--;else{this.active--;this.http.delete(id);}
        const elapsedMs=Math.round(performance.now()-started);
        if((!stream&&(elapsedMs>=SLOW_HTTP_MS||outcome==='aborted'))||reply.statusCode>=500)this.record({event:'http_end',...metadata,elapsedMs,statusCode:reply.statusCode,outcome});
      };
      reply.raw.once('finish',()=>finish('complete'));
      reply.raw.once('close',()=>finish(reply.raw.writableFinished?'complete':'aborted'));
    });
  }
  async close(){
    if(!this.closed){clearInterval(this.timer);this.loop.disable();this.record({event:'stop'});this.closed=true;}
    await this.flush();
  }
}
