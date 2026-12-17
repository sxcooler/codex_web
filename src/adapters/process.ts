import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { join } from 'node:path';

export const dockerExecutable = process.platform === 'win32'
  ? join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Docker', 'Docker', 'resources', 'bin', 'docker.exe')
  : '/usr/bin/docker';

export function spawnAdapter(executable: string, args: string[], options: { cwd?: string; env?: Record<string, string>; tree?: boolean }): ChildProcessWithoutNullStreams {
  return spawn(executable, args, { cwd: options.cwd, stdio: 'pipe', shell: false, windowsHide: true,
    detached: options.tree && process.platform !== 'win32',
    env: { ...(process.platform === 'win32' && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}), ...options.env },
  });
}

export async function runCommand(executable: string, args: string[], options: { signal: AbortSignal; cwd?: string; env?: Record<string, string>; tree?: boolean; beforeSpawn?:()=>void }) {
  if (options.signal.aborted) return { code: null, output: '', interrupted: true, missing: false };
  options.beforeSpawn?.();
  const child = spawnAdapter(executable, args, options);
  child.stdin.end();
  child.stdin.on('error', () => {});
  let tail = '';
  const collect = (text: string) => { tail = (tail + text).slice(-24_000); };
  child.stdout.setEncoding('utf8').on('data', collect);
  child.stderr.setEncoding('utf8').on('data', collect);
  const interrupt = () => {
    if (!options.tree || !child.pid) return child.kill('SIGKILL');
    if (process.platform === 'win32') {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const taskkill = spawn(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'), ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true, shell: false });
      taskkill.on('error', () => child.kill('SIGKILL'));
    } else {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    }
  };
  options.signal.addEventListener('abort', interrupt, { once: true });
  try {
    return await new Promise<{ code: number | null; output: string; interrupted: boolean; missing: boolean }>(resolve => {
      child.once('error', error => resolve({ code: null, output: 'The verification process could not be opened.', interrupted: false, missing: (error as NodeJS.ErrnoException).code === 'ENOENT' }));
      child.once('close', code => resolve({ code, output: tail.trim(), interrupted: options.signal.aborted, missing: false }));
    });
  } finally { options.signal.removeEventListener('abort', interrupt); }
}
