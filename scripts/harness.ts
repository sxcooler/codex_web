import { createReadStream } from 'node:fs';
import { request as requestHttp, type IncomingMessage, type RequestOptions } from 'node:http';
import { request as requestHttps } from 'node:https';
import { isIPv4 } from 'node:net';

const help = `用法
  node scripts/harness.ts <Web origin> <project-id> snapshot
  node scripts/harness.ts <Web origin> <project-id> command [文件|-]

command 默认从标准输入读取 JSON。commandId 和 expectedVersion 由调用方提供。
密码使用 CODEX_WEB_HARNESS_PASSWORD 环境变量。可用密钥管理器或 PowerShell 的隐藏输入设置
  $env:CODEX_WEB_HARNESS_PASSWORD = Read-Host -MaskInput
  # 执行命令后清理父 shell 中的副本
  Remove-Item Env:CODEX_WEB_HARNESS_PASSWORD

远程连接使用 HTTPS。HTTP 仅接受 localhost 或回环 IP。结果以 JSON 输出。`;

class CliError extends Error {}
const authToken = /^[A-Za-z0-9_-]{43}$/;

function originFor(value: string) {
  let url: URL;
  try { url = new URL(value); } catch { throw new CliError('请输入 Web origin，例如 http://localhost:3000。'); }
  const loopback = url.hostname === 'localhost' || url.hostname === '[::1]' || (isIPv4(url.hostname) && url.hostname.startsWith('127.'));
  if (!(url.protocol === 'https:' || url.protocol === 'http:' && loopback) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new CliError('请输入 HTTPS origin 或回环 HTTP origin。Origin 只包含协议、主机和端口。');
  }
  return url;
}

async function readBounded(input: AsyncIterable<Buffer>, limit: number) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of input) {
    bytes += chunk.length;
    if (bytes > limit) throw new CliError('输入或响应超过大小限制。');
    chunks.push(chunk);
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
}

async function commandBody(path?: string) {
  try {
    const text = await readBounded(!path || path === '-' ? process.stdin : createReadStream(path), 1024 * 1024);
    const json = JSON.parse(text);
    if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error();
    // The command receipt deduplicates the same input regardless of its manual entry point.
    return json.type==='create'?JSON.stringify({...json,intakeSource:'cli'}):text;
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError('无法读取有效的 JSON 命令对象。');
  }
}

function request(origin: URL, path: string, headers: Record<string, string> = {}, body?: string) {
  const url = new URL(path, origin);
  const http = origin.protocol === 'http:';
  const options: RequestOptions = {
    agent: false, method: body === undefined ? 'GET' : 'POST', signal: AbortSignal.timeout(15_000),
    headers: { accept: 'application/json', host: origin.host, ...headers,
      ...(body === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) }),
    },
  };
  // Connect directly to loopback even if local name resolution or proxy settings differ.
  if (http && url.hostname === 'localhost') url.hostname = '127.0.0.1';
  return new Promise<IncomingMessage>((resolve, reject) => {
    const req = http ? requestHttp(url, options, resolve) : requestHttps(url, { ...options, rejectUnauthorized: true }, resolve);
    req.once('error', reject);
    req.end(body);
  });
}

function cookie(response: IncomingMessage, name: string) {
  const values = (response.headers['set-cookie'] ?? []).filter(value => value.startsWith(`${name}=`));
  const value = values.length === 1 ? values[0].slice(name.length + 1).split(';', 1)[0] : '';
  if (!authToken.test(value)) throw new CliError('Web 服务返回的登录 Cookie 无效。');
  return value;
}

async function responseBody(response: IncomingMessage, operation: string, expectedStatus: number, limit = 1024 * 1024) {
  if (response.statusCode !== expectedStatus) {
    response.destroy();
    throw new CliError(`${operation}失败（HTTP ${response.statusCode ?? '未知'}）。`);
  }
  try { return JSON.parse(await readBounded(response, limit)); }
  catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError(`${operation}返回的 JSON 无效。`);
  }
}

async function main(args: string[]) {
  if (!args.length || args.length === 1 && ['--help', '-h'].includes(args[0])) {
    process.stdout.write(help + '\n');
    return;
  }
  const [value, project, action, file] = args;
  if (!/^[a-f0-9]{24}$/.test(project ?? '') || !['snapshot', 'command'].includes(action) || args.length > (action === 'snapshot' ? 3 : 4)) {
    throw new CliError('参数无效。使用 node scripts/harness.ts --help 查看用法。');
  }
  const origin = originFor(value);
  const password = process.env.CODEX_WEB_HARNESS_PASSWORD;
  delete process.env.CODEX_WEB_HARNESS_PASSWORD;
  if (!password || password.length > 256) throw new CliError('请通过隐藏输入或密钥管理器设置 CODEX_WEB_HARNESS_PASSWORD。');
  const body = action === 'command' ? await commandBody(file) : undefined;
  const auth = await request(origin, '/api/auth/session');
  const bootstrap = await responseBody(auth, 'CSRF 初始化', 200);
  const csrf = cookie(auth, 'codex_csrf');
  if (bootstrap?.csrfToken !== csrf) throw new CliError('Web 服务返回的 CSRF 信息不一致。');
  const headers = { origin: origin.origin, 'x-csrf-token': csrf, cookie: `codex_csrf=${csrf}` };
  const login = await request(origin, '/api/auth/login', headers, JSON.stringify({ password }));
  const identity = await responseBody(login, 'Web 登录', 200);
  const session = cookie(login, 'codex_session');
  if (identity?.authenticated !== true) throw new CliError('Web 服务未确认登录。');
  headers.cookie += `; codex_session=${session}`;
  try {
    const endpoint = `/api/harness/v1/projects/${project}/${action === 'snapshot' ? 'snapshot' : 'commands'}`;
    const response = await request(origin, endpoint, headers, body);
    const result = await responseBody(response, action === 'snapshot' ? '读取任务' : '提交命令', action === 'snapshot' ? 200 : 202, 64 * 1024 * 1024);
    const output = JSON.stringify(result, null, 2);
    if ([password, csrf, session].some(secret => output.includes(JSON.stringify(secret).slice(1, -1)))) throw new CliError('Web 响应包含本次登录信息，已拦截输出。');
    process.stdout.write(output + '\n');
  } finally {
    await request(origin, '/api/auth/logout', headers, '{}').then(response => response.resume(), () => {});
  }
}

main(process.argv.slice(2)).catch(error => {
  process.stderr.write((error instanceof CliError ? error.message : '无法连接到 Web 服务或完成请求。') + '\n');
  process.exitCode = 1;
});
