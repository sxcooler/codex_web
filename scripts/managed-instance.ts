import { createHash, randomUUID } from 'node:crypto';
import { link, readFile, unlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export type ManagedInstance = {
  root: string;
  token: string;
  port: number;
  pid: number;
  origin: string;
  diagnosticsEnabled?: boolean;
  updateLaunchId?: string;
  maintenanceProtocol?: number;
  restartAttemptId?: string;
};

export function supportsMaintenance(state: Pick<ManagedInstance,'maintenanceProtocol'>): boolean {
  const version=state.maintenanceProtocol;
  return typeof version==='number'&&Number.isSafeInteger(version)&&version>=1;
}

export async function readManagedInstance(root: string): Promise<ManagedInstance | null> {
  let content: string;
  try {
    content = await readFile(join(root, '.local/web/server-control.json'), 'utf8');
  } catch (error: any) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  let state: ManagedInstance;
  try { state = JSON.parse(content); } catch { throw Error('Invalid managed server record.'); }
  if (!state || typeof state.root !== 'string' || !isAbsolute(state.root) || resolve(state.root) !== resolve(root)
      || typeof state.token !== 'string' || !/^[a-f0-9]{64}$/.test(state.token)
      || !Number.isInteger(state.port) || state.port < 1 || state.port > 65535
      || (state.restartAttemptId!==undefined&&(typeof state.restartAttemptId!=='string'||!/^[a-f0-9]{32}$/.test(state.restartAttemptId)))
      || !Number.isInteger(state.pid) || state.pid < 1 || state.pid > 0x7fffffff) {
    throw Error('Invalid managed server record.');
  }
  return state;
}

export function sameManagedInstance(expected: ManagedInstance, actual: unknown): boolean {
  if (!actual || typeof actual !== 'object') return false;
  const candidate = actual as Partial<ManagedInstance>;
  return candidate.token === expected.token && candidate.port === expected.port && candidate.pid === expected.pid
    && candidate.root === expected.root && candidate.updateLaunchId === expected.updateLaunchId
    && candidate.origin === expected.origin && candidate.diagnosticsEnabled === expected.diagnosticsEnabled
    && candidate.restartAttemptId === expected.restartAttemptId
    && candidate.maintenanceProtocol === expected.maintenanceProtocol;
}

export function instanceFingerprint(state: ManagedInstance): string {
  const identity = [resolve(state.root), state.port, state.pid, state.token, state.updateLaunchId];
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

// Worker and updater race for the same receipt. Zero reserves an unclaimed launch for cancellation.
export async function claimUpdateLaunch(root: string, id: string, pid: number): Promise<number> {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) throw Error('Invalid update launch ID.');
  const receipt = join(root, '.local/updates', 'launch-' + id + '.pid');
  const temporary = receipt + '.' + randomUUID();
  await writeFile(temporary, String(pid), { flag: 'wx', mode: 0o600 });
  try {
    try { await link(temporary, receipt); return pid; }
    catch (error: any) { if (error.code !== 'EEXIST') throw error; }
    const owner = await readFile(receipt, 'utf8');
    if (!/^(0|[1-9]\d{0,9})$/.test(owner) || Number(owner)>0x7fffffff) throw Error('Invalid update launch receipt.');
    return Number(owner);
  } finally { await unlink(temporary); }
}

export function managedProcessExited(pid: number): boolean {
  if (!Number.isInteger(pid) || pid < 1 || pid > 0x7fffffff) throw Error('Invalid managed Web PID.');
  try { process.kill(pid, 0); return false; }
  catch (error: any) { if (error.code === 'ESRCH') return true; throw error; }
}

export async function waitForManagedExit(root: string, target: ManagedInstance): Promise<void> {
  const deadline = Date.now() + 15_000;
  do {
    const exited = managedProcessExited(target.pid);
    const current = await readManagedInstance(root);
    if (current && !sameManagedInstance(target, current)) {
      throw Error('Managed server identity changed during shutdown; the replacement was left running.');
    }
    // The control socket and its record can disappear before the Web process exits.
    if (exited) return;
    await delay(100);
  } while (Date.now() < deadline);
  throw Error('Could not confirm the original Web process exited before the shutdown deadline.');
}
