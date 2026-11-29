import type { IncomingMessage } from 'node:http';
import { Readable, Transform } from 'node:stream';
import { MIMEType } from 'node:util';
import { Dicer } from '@fastify/busboy';

type Limits = { maxBatchBytes: number; maxFiles: number };
type Part = { name: string; mime: string; data: Readable };

function badMultipart() {
  return Object.assign(new Error('Invalid multipart upload'), { statusCode: 400 });
}

function multipartBoundary(contentType: string | undefined) {
  const mime = contentType && new MIMEType(contentType);
  const boundary = mime && mime.params.get('boundary');
  if (!mime || mime.essence !== 'multipart/form-data' || !boundary || !/^[\w'()+_,./:=? -]{1,70}$/.test(boundary) || boundary.endsWith(' ')) {
    throw badMultipart();
  }
  return boundary;
}

function filename(value: string | undefined) {
  if (!value) return null;
  const disposition = new MIMEType(`x/${value}`);
  const field = disposition.params.get('name');
  if (disposition.subtype !== 'form-data' || !field || field in Object.prototype) throw badMultipart();
  const extended = disposition.params.get('filename*');
  if (extended) {
    const encoded = /^utf-8'[^']*'(.*)$/i.exec(extended);
    if (!encoded) throw badMultipart();
    return decodeURIComponent(encoded[1]);
  }
  const ordinary = disposition.params.get('filename');
  if (ordinary === null) return null;
  return Buffer.from(ordinary, 'latin1').toString('utf8');
}

function alignHeaderSeparators() {
  const separator = Buffer.from('\r\n\r\n');
  let pending = Buffer.alloc(0);
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      const data = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      // Dicer can lose the last header when its separator arrives across writes.
      const separatorStart = data.lastIndexOf(separator);
      const afterSeparator = separatorStart === -1 ? data.length : data.length - separatorStart - separator.length;
      let carry = Math.min(afterSeparator, separator.length - 1);
      while (carry && !data.subarray(data.length - carry).equals(separator.subarray(0, carry))) carry--;
      const split = data.length - carry;
      pending = Buffer.from(data.subarray(split));
      callback(null, data.subarray(0, split));
    },
    flush(callback) { callback(null, pending); },
  });
}

export async function* readUploadParts(input: IncomingMessage, limits: Limits): AsyncGenerator<Part> {
  let boundary: string;
  try { boundary = multipartBoundary(input.headers['content-type']); }
  catch { throw badMultipart(); }

  // The higher-level multipart API substitutes text/plain for a missing header.
  const parser = new Dicer({ boundary });
  const aligned = alignHeaderSeparators();
  const files = new Readable({ objectMode: true, read() {} });
  const active = new Set<Readable>();
  let failed = false;
  let sourceEnded = false;
  let parserEnded = false;
  let parts = 0;
  let bytes = 0;
  const maxRequestBytes = limits.maxBatchBytes + 80 * 1024 * limits.maxFiles + 64 * 1024;

  function fail(error: Error) {
    if (failed) return;
    failed = true;
    input.unpipe(aligned);
    aligned.unpipe(parser);
    for (const part of active) part.destroy(error);
    files.destroy(error);
  }

  function onBadRequest() { fail(badMultipart()); }
  function onClose() { if (!sourceEnded) onBadRequest(); }
  function finish() { if (!failed && sourceEnded && parserEnded) files.push(null); }
  function onEnd() {
    if (input.complete === false) { onBadRequest(); return; }
    sourceEnded = true;
    finish();
  }
  function countBytes(chunk: Buffer) {
    bytes += chunk.length;
    if (bytes > maxRequestBytes) fail(Object.assign(new Error(`Batch exceeds ${limits.maxBatchBytes} bytes`), { statusCode: 413, code: 'UPLOAD_ERROR' }));
  }

  parser.on('error', onBadRequest);
  parser.once('finish', () => { parserEnded = true; finish(); });
  parser.on('part', part => {
    active.add(part);
    part.once('end', () => active.delete(part));
    part.on('error', onBadRequest);
    if (++parts > limits.maxFiles) {
      fail(Object.assign(new Error(`At most ${limits.maxFiles} files are allowed`), { statusCode: 400, code: 'UPLOAD_TOO_MANY_FILES' }));
      return;
    }
    part.once('header', (fields: Record<string, string[]>) => {
      if (failed) return;
      try {
        const name = filename(fields['content-disposition']?.[0]);
        const contentTypes = fields['content-type'] ?? [];
        if (contentTypes.length > 1) throw badMultipart();
        if (name === null) { part.resume(); return; }
        if (!name || /[\0\r\n]/.test(name)) throw badMultipart();
        const mime = contentTypes[0]?.split(';', 1)[0].trim().toLowerCase() ?? '';
        files.push({ name, mime, data: part });
      } catch { onBadRequest(); }
    });
    part.read(0);
  });

  input.on('error', onBadRequest);
  input.on('aborted', onBadRequest);
  input.on('close', onClose);
  input.on('end', onEnd);
  input.on('data', countBytes);
  input.pipe(aligned).pipe(parser);
  try {
    for await (const file of files) yield file;
  } finally {
    input.unpipe(aligned);
    aligned.unpipe(parser);
    input.off('data', countBytes);
    input.off('aborted', onBadRequest);
    input.off('close', onClose);
    input.off('end', onEnd);
    input.off('error', onBadRequest);
    for (const part of active) part.destroy();
    aligned.destroy();
    parser.destroy();
    input.resume();
  }
}
