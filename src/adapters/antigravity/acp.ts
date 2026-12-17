import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

export class AcpError extends Error {
  readonly code: number;
  constructor(code: number) { super(`ACP request failed (${code}).`); this.code = code; }
}

export class Acp {
  private readonly pending = new Map<number, PromiseWithResolvers<any>&{onResponse?:()=>void}>();
  private id = 0;
  private ended?: Error;
  private line = '';
  private readonly decoder = new StringDecoder('utf8');
  private readonly child: ChildProcessWithoutNullStreams;
  onMessage?: (msg: any) => void;
  onEnd?: (error: Error) => void;

  get failure() { return this.ended; }

  constructor(child: ChildProcessWithoutNullStreams) {
    this.child = child;
    child.stdout.on('data', (data: Buffer) => {
      if (this.ended) return;
      try {
        const lines = (this.line + this.decoder.write(data)).split('\n');
        this.line = lines.pop()!;
        if (this.line.length > 2 * 1024 * 1024) throw new Error('ACP frame exceeded the limit.');
        for (const line of lines) {
          if (this.ended) break;
          if (line.length > 2 * 1024 * 1024) throw new Error('ACP frame exceeded the limit.');
          if (!line.trim()) continue;
          const msg = JSON.parse(line);
          if (!msg || msg.jsonrpc !== '2.0') throw new Error('Invalid ACP frame.');
          const waiter = typeof msg.method === 'undefined' && this.pending.get(msg.id);
          if (waiter) {
            this.pending.delete(msg.id);
            waiter.onResponse?.();
            if (Number.isSafeInteger(msg.error?.code)) waiter.reject(new AcpError(msg.error.code));
            else if (Object.hasOwn(msg, 'result')) waiter.resolve(msg.result);
            else waiter.reject(new Error('ACP response had no result.'));
          } else if (typeof msg.method === 'string') this.onMessage?.(msg);
        }
      } catch { this.end(new Error('Invalid or oversized ACP stream.')); }
    });
    // Native diagnostics can include account details. Keep only protocol receipts in run evidence.
    child.stderr.on('error', () => {}).resume();
    child.stdout.on('error', () => this.end(new Error('ACP output pipe failed.')));
    child.stdin.on('error', () => this.end(new Error('ACP input pipe failed.')));
    child.on('error', () => this.end(new Error('ACP process could not be opened.')));
    child.on('close', () => this.end(new Error('ACP stream closed before the expected response.')));
  }

  end(error: Error) {
    if (this.ended) return;
    this.ended = error;
    for (const waiter of this.pending.values()) waiter.reject(this.ended);
    this.pending.clear();
    queueMicrotask(() => this.onEnd?.(error));
  }

  request(method: string, params: object, beforeSend?:()=>void,onResponse?:()=>void): Promise<any> {
    if (this.ended) return Promise.reject(this.ended);
    beforeSend?.();
    const id = ++this.id;
    const waiter = Promise.withResolvers<any>();
    this.pending.set(id, {...waiter,onResponse});
    this.send({ id, method, params });
    return waiter.promise;
  }

  send(body: object) {
    if (this.ended) return false;
    try {
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\n');
      return true;
    } catch {
      this.end(new Error('ACP input pipe closed.'));
      return false;
    }
  }
}
