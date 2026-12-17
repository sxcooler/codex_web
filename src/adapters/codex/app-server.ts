import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { WEB_CLIENT_NAME } from '../../codex/client-info.ts';
import {childEnvironment} from '../../shared/process-environment.ts';
import {diagnosticCode,diagnosticId,type DiagnosticEvent} from '../../shared/diagnostics.ts';

type Id = string | number;
export type LateOutcome<T=unknown> = {result:T;error?:never}|{error:Error & {outcomeUnknown?:boolean};result?:never};
type Options = { executable: string; args?: string[]; cwd?: string; timeoutMs?: number; maxMessageBytes?: number; diagnostic?:(event:DiagnosticEvent)=>void };
type Pending = { resolve: (result: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout>; method:string;threadId?:string;started:number };
const isId = (value: unknown): value is Id => typeof value === 'string' || (typeof value === 'number' && Number.isSafeInteger(value));
const isObject = (value: unknown): value is Record<string, any> => value !== null && typeof value === 'object' && !Array.isArray(value);

export class AppServer extends EventEmitter {
  private child: ChildProcessWithoutNullStreams;
  private timeoutMs: number;
  private maxMessageBytes: number;
  private pending = new Map<Id, Pending>();
  private lateOutcomes = new Map<Id,(outcome:LateOutcome<any>)=>void>();
  private approvals = new Set<Id>();
  private nextId = 0;
  private parts: Buffer[] = [];
  private frameBytes = 0;
  private stopped: Error | undefined;
  private closing = false;
  private ended: Promise<void>;
  private closePromise?: Promise<void>;
  private initialization?: Promise<unknown>;
  private diagnostic?:Options['diagnostic'];
  private receivedBytes=0;
  private lastReceived=performance.now();

  constructor(options: Options) {
    super();
    this.diagnostic=options.diagnostic;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.maxMessageBytes = options.maxMessageBytes ?? 16 * 1024 * 1024;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1 || !Number.isSafeInteger(this.maxMessageBytes) || this.maxMessageBytes < 1) {
      throw new Error('timeoutMs and maxMessageBytes must be positive integers');
    }
    const env = childEnvironment();
    // A new Web runtime must not inherit the hosting client's identity or active thread.
    delete env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE;
    delete env.CODEX_THREAD_ID;
    delete env.CODEX_SESSION_ID;
    this.child = spawn(options.executable, options.args ?? ['app-server'], {
      cwd: options.cwd, env, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.record({event:'native_start'});
    this.ended = new Promise((resolve) => {
      this.child.once('close', (code, signal) => {
        this.record({event:'native_exit',exitCode:code,signal,expected:this.closing});
        if (!this.closing) this.fail(new Error(`App-server exited (code ${code}, signal ${signal})`));
        resolve();
      });
    });
    this.child.on('error', (error) => this.fail(error));
    this.child.stdin.on('error', (error) => this.fail(error));
    this.child.stdout.on('error', (error) => this.fail(error));
    this.child.stderr.on('error', (error) => this.fail(error));
    this.child.stdout.on('data', (chunk: Buffer) => {this.receivedBytes+=chunk.length;this.lastReceived=performance.now();this.consume(chunk);});
    this.child.stdout.on('end', () => {
      if (this.frameBytes) this.fail(new Error('Incomplete JSONL protocol frame at EOF'));
    });
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk: string) => this.emit('diagnostic', chunk.slice(0, 8192)));
  }

  initialize(): Promise<unknown> {
    return this.initialization ??= this.request('initialize', {
      clientInfo: { name: WEB_CLIENT_NAME, title: 'Codex Web', version: '0.1.0' },
      capabilities: { experimentalApi: true },
    }).then((result) => { this.notify('initialized', {}); return result; });
  }

  request<T = unknown>(method: string, params: unknown, timeoutMs=this.timeoutMs,onLateOutcome?:(outcome:LateOutcome<T>)=>void,beforeSend?:()=>void): Promise<T> {
    if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1)return Promise.reject(new Error('timeoutMs must be a positive integer'));
    if (this.stopped) return Promise.reject(this.stopped);
    const id = this.nextId++;
    const started=performance.now(),threadId=diagnosticId(isObject(params)?params.threadId:undefined);
    const finish=(outcome:string,error?:any)=>{const originalThread=isObject(params)?params.threadId:undefined,errorClass=error?.code===-32600&&method==='thread/turns/list'&&typeof originalThread==='string'&&error.message===`thread ${originalThread} is not materialized yet; thread/turns/list is unavailable before first user message`?'history-not-materialized':error?.code===-32601&&['thread/read','thread/turns/list'].includes(method)&&error.message==='list_turns is not supported yet'?'history-unsupported':'rpc-error';const elapsedMs=Math.round(performance.now()-started);if(elapsedMs>=1000||outcome!=='ok')this.record({event:'rpc_end',id,method,threadId,elapsedMs,outcome,errorCode:diagnosticCode(error?.code),...(outcome!=='ok'?{errorClass}:{})});};
    let timedOut=false;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        timedOut=true;
        this.pending.delete(id);
        if(onLateOutcome)this.lateOutcomes.set(id,onLateOutcome);
        reject(Object.assign(new Error(`RPC ${method} timed out; outcome is uncertain, do not automatically retry`),onLateOutcome?{outcomeUnknown:true}:{}));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer,method,threadId,started });
      try { beforeSend?.();this.send({ id, method, params }); }
      catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    }).then(result=>{finish('ok');return result;},error=>{finish(timedOut?'timeout':'error',error);throw error;});
  }

  private record(event:DiagnosticEvent){try{this.diagnostic?.({...event,nativePid:this.child.pid});}catch{/* Diagnostics cannot change RPC outcomes. */}}
  diagnosticState(){return {nativePid:this.child.pid,pendingCount:this.pending.size,lateOutcomeCount:this.lateOutcomes.size,receivedBytes:this.receivedBytes,lastReceivedAgoMs:Math.round(performance.now()-this.lastReceived),pending:[...this.pending.entries()].slice(0,10).map(([id,pending])=>({id,method:pending.method,threadId:pending.threadId,elapsedMs:Math.round(performance.now()-pending.started)}))};}

  private settleLate(id:Id,outcome:LateOutcome<any>):void {
    const observer=this.lateOutcomes.get(id);
    this.lateOutcomes.delete(id);
    try{observer?.(outcome);}catch{/* An opt-in cleanup observer cannot change RPC transport outcomes. */}
  }

  notify(method: string, params: unknown): void { this.send({ method, params }); }

  respond(id: Id, result: unknown,beforeWrite?:()=>void): void { this.answer(id, { id, result },beforeWrite); }

  respondError(id: Id, code: number, message: string): void {
    if (!Number.isSafeInteger(code) || typeof message !== 'string') throw new Error('Invalid RPC error');
    this.answer(id, { id, error: { code, message } });
  }

  private answer(id: Id, message: Record<string, unknown>,beforeWrite?:()=>void): void {
    if (!this.approvals.has(id)) throw new Error('No pending server request: stale or already answered');
    if(this.stopped)throw this.stopped;
    beforeWrite?.();
    this.send(message);
    this.approvals.delete(id);
  }

  private send(message: Record<string, unknown>): void {
    if (this.stopped) throw this.stopped;
    if ('method' in message && (typeof message.method !== 'string' || !message.method)) throw new Error('Invalid RPC method');
    const line = JSON.stringify(message);
    if (Buffer.byteLength(line) > this.maxMessageBytes) throw new Error('Outgoing message exceeds maxMessageBytes');
    if ('result' in message && !Object.hasOwn(JSON.parse(line), 'result')) throw new Error('RPC result must be a JSON value');
    this.child.stdin.write(line + '\n', (error) => { if (error) this.fail(error); });
  }

  private consume(chunk: Buffer): void {
    if (this.stopped) return;
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset);
      const end = newline < 0 ? chunk.length : newline;
      const part = chunk.subarray(offset, end);
      this.frameBytes += part.length;
      if (this.frameBytes > this.maxMessageBytes) { this.fail(new Error('Protocol frame exceeds maxMessageBytes')); return; }
      this.parts.push(part);
      if (newline < 0) return;
      const frame = Buffer.concat(this.parts, this.frameBytes);
      this.parts = [];
      this.frameBytes = 0;
      try { this.receive(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(frame))); }
      catch { this.fail(new Error('Invalid JSON/protocol frame')); return; }
      if (this.stopped) return;
      offset = newline + 1;
    }
  }

  private receive(message: unknown): void {
    if (!isObject(message)) throw new Error('Expected protocol object');
    const hasId = Object.hasOwn(message, 'id');
    if (hasId && !isId(message.id)) throw new Error('Invalid request id');
    if (Object.hasOwn(message, 'method')) {
      if (typeof message.method !== 'string' || !message.method || 'result' in message || 'error' in message) throw new Error('Invalid method message');
      if (hasId) {
        if (this.approvals.has(message.id)) throw new Error('Duplicate pending server request id');
        this.approvals.add(message.id);
        this.emit('request', message);
      } else {
        if (message.method === 'serverRequest/resolved') {
          if (!isObject(message.params) || !isId(message.params.requestId)) throw new Error('Invalid resolved request id');
          this.approvals.delete(message.params.requestId);
        }
        this.emit('notification', message);
      }
      return;
    }
    if (!hasId || Object.hasOwn(message, 'result') === Object.hasOwn(message, 'error')) throw new Error('Invalid response');
    if ('error' in message && (!isObject(message.error) || !Number.isSafeInteger(message.error.code) || typeof message.error.message !== 'string')) throw new Error('Invalid RPC error');
    const pending = this.pending.get(message.id);
    if (!pending) {
      this.settleLate(message.id,'error' in message?{error:Object.assign(new Error(message.error.message),message.error)}:{result:message.result});
      return; // A timed-out request can still finish; never send it again.
    }
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if ('error' in message) pending.reject(Object.assign(new Error(message.error.message), message.error));
    else pending.resolve(message.result);
  }

  private stop(error: Error): void {
    this.stopped ??= error;
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.pending.clear();
    for(const id of this.lateOutcomes.keys())this.settleLate(id,{error:this.stopped});
    this.approvals.clear();
    this.parts = [];
    this.frameBytes = 0;
  }

  private fail(error: Error): void {
    if (this.stopped) return;
    this.record({event:'native_failure',reason:/frame|JSON|protocol|maxMessageBytes/i.test(error.message)?'protocol':'transport',errorCode:diagnosticCode((error as any).code)});
    this.stop(error);
    this.child.kill();
    this.emit('failure', error);
  }

  close(force=false): Promise<void> {
    return this.closePromise ??= this.shutdown(force).catch(error=>{this.closePromise=undefined;throw error;});
  }

  whenExited(): Promise<void> { return this.ended; }

  private async shutdown(force:boolean): Promise<void> {
    this.closing = true;
    this.stop(new Error('App-server closed'));
    this.child.stdin.end();
    let timer!: ReturnType<typeof setTimeout>,forcedTimer:ReturnType<typeof setTimeout>|undefined;
    const timeout = new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => {
        const error = Object.assign(new Error('App-server shutdown timed out after 5000 ms; attempted to stop owned child'),{code:'APP_SERVER_EXIT_UNCONFIRMED'});
        if(this.child.exitCode===null&&this.child.signalCode===null)this.child.kill(force?'SIGKILL':undefined);
        this.child.stdin.destroy();
        this.child.stdout.destroy();
        this.child.stderr.destroy();
        // Terminating a child is asynchronous; retain ownership until its exit is confirmed.
        this.ended.then(resolve);
        forcedTimer=setTimeout(()=>{this.emit('failure',error);reject(error);},2000);
      }, 5000);
    });
    try { await Promise.race([this.ended, timeout]); }
    finally { clearTimeout(timer);clearTimeout(forcedTimer); }
  }
}
