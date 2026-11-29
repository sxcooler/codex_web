import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import {createHash, randomUUID} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp, mkdir, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AccountUsage} from '../src/server/account-usage.ts';
import {initializeAuth} from '../src/server/auth.ts';
import {buildServer} from '../src/server/app.ts';
import {Projects} from '../src/projects.ts';

const accountId = createHash('sha256').update('native-account-a').digest('hex');
const operation = (creditId = 'credit-1') => ({accountId, creditId, idempotencyKey: randomUUID()});
const credit = () => ({id: 'credit-1', resetType: 'codexRateLimits', status: 'available', title: '一次重置', description: '<script>untrusted</script>', grantedAt: 1_700_000_000, expiresAt: null});
const rawUsage = (): any => ({
  accountId: 'native-account-a',
  rateLimits: {limitId: 'codex', primary: {usedPercent: 29, windowDurationMins: 300, resetsAt: 1_900_000_000}},
  rateLimitsByLimitId: {codex: {limitId: 'codex', primary: {usedPercent: 29, windowDurationMins: 300, resetsAt: 1_900_000_000}}, spark: {limitId: 'spark', primary: {usedPercent: 80, windowDurationMins: 60, resetsAt: 1_900_000_000}}},
  rateLimitResetCredits: {availableCount: 2n, credits: [credit()]},
});

function fakeRuntime() {
  const runtime = Object.assign(new EventEmitter(), {
    setViewerCount:()=>{},touch:()=>{},isRunning:()=>true,background:async(work:()=>Promise<any>)=>work(),
    identity: 'identity-a', resetProtocol: true, raw: rawUsage(), reads: 0,
    calls: [] as {input: {creditId: string; idempotencyKey: string}; accountId: string}[],
    accountIdentity: async () => ({identity: runtime.identity, resetProtocol: runtime.resetProtocol}),
    readAccountUsage: async (): Promise<any> => { runtime.reads++; return structuredClone(runtime.raw); },
    consumeAccountReset: async (input: {creditId: string; idempotencyKey: string}, expectedAccount: string): Promise<any> => {
      runtime.calls.push({input, accountId: expectedAccount}); return {outcome: 'reset'};
    },
    close: async () => {},
  });
  return runtime;
}

function fixture(t: TestContext) {
  const runtime = fakeRuntime(), db = new DatabaseSync(':memory:');
  const service = new AccountUsage(runtime as any, db);
  t.after(() => {service.close(); db.close();});
  return {runtime, db, service};
}

test('multiple tabs reuse a verified usage snapshot without more native identity reads',async t=>{
  const {runtime,service}=fixture(t);let identities=0;
  runtime.accountIdentity=async()=>{identities++;return {identity:runtime.identity,resetProtocol:runtime.resetProtocol};};
  const first=await service.read();
  assert.deepEqual(await Promise.all(Array.from({length:8},()=>service.read())),Array(8).fill(first));
  assert.equal(identities,2,'only before/after checks for the shared successful snapshot');
  runtime.identity='identity-b';runtime.raw.accountId='native-account-b';runtime.emit('accountChanged',{method:'account/updated'});
  assert.notEqual((await service.read()).accountId,first.accountId);
});

test('rate-limit notifications emitted by a usage read do not invalidate its account generation',async t=>{
  const {runtime,service}=fixture(t);
  runtime.readAccountUsage=async()=>{runtime.reads++;runtime.emit('accountChanged',{method:'account/rateLimits/updated'});return rawUsage();};
  assert.equal((await service.read()).accountId,accountId);
  assert.equal(runtime.reads,1);
  assert.equal((await service.read()).accountId,accountId);
  assert.equal(runtime.reads,1);
});

test('cold startup retries an invalidated identity baseline once before publishing verified usage', async t => {
  const {runtime, service} = fixture(t);
  let identities = 0, updates = 0;
  service.on('updated', () => updates++);
  runtime.accountIdentity = async () => {
    if (++identities === 1) runtime.emit('accountChanged', {method: 'account/updated'});
    return {identity: runtime.identity, resetProtocol: runtime.resetProtocol};
  };
  const usage = await service.read();
  assert.equal(usage.accountId, accountId);
  assert.equal(identities, 3, 'restart the baseline, then verify again after quota');
  assert.equal(runtime.reads, 1);
  assert.equal(updates, 1);
  assert.deepEqual(await service.read(), usage);
  assert.equal(identities, 3, 'ordinary reads reuse the recovered verified snapshot');
});

test('repeated baseline notifications fail after one retry and explicit refresh can recover', async t => {
  const {runtime, service} = fixture(t);
  let identities = 0, updates = 0;
  service.on('updated', () => updates++);
  runtime.accountIdentity = async () => {
    identities++;
    runtime.emit('accountChanged', {method: 'account/updated'});
    return {identity: runtime.identity, resetProtocol: runtime.resetProtocol};
  };
  await assert.rejects(service.read(), {code: 'ACCOUNT_CHANGED'});
  assert.equal(identities, 2);
  assert.equal(runtime.reads, 0);
  assert.equal(updates, 0);
  assert.equal(service.snapshot(), undefined);
  runtime.accountIdentity = async () => ({identity: runtime.identity, resetProtocol: runtime.resetProtocol});
  await assert.rejects(service.read(), {code: 'ACCOUNT_CHANGED'});
  assert.equal((await service.read(true)).accountId, accountId);
  assert.equal((await service.read()).accountId, accountId);
  assert.equal(runtime.reads, 1);
});

test('account switch during quota invalidates cached usage and never publishes the old account', async t => {
  const {runtime, service} = fixture(t);
  await service.read();
  let updates = 0;
  service.on('updated', () => updates++);
  runtime.readAccountUsage = async () => {
    runtime.reads++;
    const old = structuredClone(runtime.raw);
    runtime.identity = 'identity-b';
    runtime.raw.accountId = 'native-account-b';
    runtime.emit('accountChanged', {method: 'account/updated'});
    assert.equal(service.snapshot(), undefined, 'account notification clears the cache immediately');
    return old;
  };
  await assert.rejects(service.read(true), {code: 'ACCOUNT_CHANGED'});
  assert.equal(runtime.reads, 2, 'quota is never automatically retried');
  assert.equal(updates, 0);
  assert.equal(service.snapshot(), undefined);
  runtime.readAccountUsage = async () => {runtime.reads++; return structuredClone(runtime.raw);};
  assert.notEqual((await service.read(true)).accountId, accountId);
  assert.equal(updates, 1);
});

test('notification during the final identity check rejects even when the account identity is unchanged', async t => {
  const {runtime, service} = fixture(t);
  let identities = 0, updates = 0;
  service.on('updated', () => updates++);
  runtime.accountIdentity = async () => {
    if (++identities === 2) runtime.emit('accountChanged', {method: 'account/updated'});
    return {identity: runtime.identity, resetProtocol: runtime.resetProtocol};
  };
  await assert.rejects(service.read(), {code: 'ACCOUNT_CHANGED'});
  assert.equal(identities, 2);
  assert.equal(runtime.reads, 1);
  assert.equal(updates, 0);
  assert.equal(service.snapshot(), undefined);
});

test('baseline retry shares the original thirty second deadline and cannot publish after timeout', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const {runtime, service} = fixture(t);
  const baseline = Promise.withResolvers<{identity: string; resetProtocol: boolean}>();
  let identities = 0, updates = 0;
  service.on('updated', () => updates++);
  runtime.accountIdentity = async () => {
    if (++identities === 1) {
      t.mock.timers.tick(20_000);
      runtime.emit('accountChanged', {method: 'account/updated'});
      return {identity: runtime.identity, resetProtocol: runtime.resetProtocol};
    }
    return baseline.promise;
  };
  let settled = false;
  const rejected = assert.rejects(service.read(), {code: 'ACCOUNT_IDENTITY_UNVERIFIED'}).then(() => {settled = true;});
  for (let i = 0; i < 8; i++) await Promise.resolve();
  assert.equal(identities, 2);
  assert.equal(settled, false);
  t.mock.timers.tick(9_999);
  for (let i = 0; i < 8; i++) await Promise.resolve();
  assert.equal(settled, false);
  t.mock.timers.tick(1);
  await rejected;
  baseline.resolve({identity: runtime.identity, resetProtocol: runtime.resetProtocol});
  for (let i = 0; i < 8; i++) await Promise.resolve();
  assert.equal(runtime.reads, 0, 'late baseline cannot start quota after the shared deadline');
  assert.equal(updates, 0);
  assert.equal(service.snapshot(), undefined);
});

for(const phase of ['quota','identity','account change'])test(`deadline during ${phase} retains only verified account usage`,async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {runtime,service}=fixture(t);
  const first=await service.read();
  const started=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  if(phase==='identity'){
    const accountIdentity=runtime.accountIdentity;
    let identityReads=0;
    runtime.accountIdentity=async()=>{
      if(++identityReads===2){started.resolve();await release.promise;}
      return accountIdentity();
    };
  }else runtime.readAccountUsage=async()=>{started.resolve();await release.promise;return rawUsage();};
  const failure=assert.rejects(service.read(true),{code:phase==='quota'?'ACCOUNT_USAGE_TIMEOUT':'ACCOUNT_IDENTITY_UNVERIFIED',statusCode:504});
  await started.promise;
  if(phase==='account change')runtime.emit('accountChanged',{method:'account/updated'});
  t.mock.timers.tick(30_000);
  await failure;
  release.resolve();
  for(let i=0;i<8;i++)await Promise.resolve();
  assert.deepEqual(service.snapshot(),phase==='quota'?first:undefined);
});

test('baseline recovery never automatically retries an uncertain reset consume', async t => {
  const {runtime, service, db} = fixture(t);
  let identities = 0;
  runtime.accountIdentity = async () => {
    if (++identities === 1) runtime.emit('accountChanged', {method: 'account/updated'});
    return {identity: runtime.identity, resetProtocol: runtime.resetProtocol};
  };
  runtime.consumeAccountReset = async (input, expectedAccount) => {
    runtime.calls.push({input, accountId: expectedAccount});
    runtime.emit('accountChanged', {method: 'account/updated'});
    throw Error('transport lost');
  };
  const input = operation();
  await assert.rejects(service.reset(input), {code: 'ACCOUNT_RESET_UNKNOWN'});
  assert.equal(runtime.calls.length, 1);
  assert.deepEqual(runtime.calls[0], {input: {creditId: input.creditId, idempotencyKey: input.idempotencyKey}, accountId});
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM account_reset_operations WHERE outcome IS NULL').get()!.count, 1);
  assert.deepEqual({...((await service.read()).pendingReset)}, input);
  assert.equal(runtime.calls.length, 1);
});

test('reset preflight read failure distinguishes a new rejection from an earlier uncertain attempt', async t => {
  const {runtime,service,db}=fixture(t);
  const input=operation();
  const accountIdentity=runtime.accountIdentity;
  runtime.accountIdentity=async()=>{throw Error('identity unavailable');};
  await assert.rejects(service.reset(input),{code:'ACCOUNT_RESET_NOT_STARTED'});
  assert.equal(runtime.calls.length,0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM account_reset_operations').get()!.count,0);

  runtime.accountIdentity=accountIdentity;
  runtime.consumeAccountReset=async(value,expected)=>{runtime.calls.push({input:value,accountId:expected});throw Error('unknown');};
  await assert.rejects(service.reset(input),{code:'ACCOUNT_RESET_UNKNOWN'});
  runtime.accountIdentity=async()=>{throw Error('identity unavailable');};
  await assert.rejects(service.reset(input),{code:'ACCOUNT_IDENTITY_UNVERIFIED'});
  assert.equal(runtime.calls.length,1);
  assert.deepEqual(db.prepare('SELECT idempotency_key AS id FROM account_reset_operations WHERE outcome IS NULL').get()?.id,input.idempotencyKey);
});

test('quota timeout before reset neither consumes credit nor changes the pending operation',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {runtime,service,db}=fixture(t),input=operation(),readUsage=runtime.readAccountUsage;
  let refreshes=0;
  service.on('refreshNeeded',()=>refreshes++);
  const resetWithTimeout=async(code:string)=>{
    runtime.readAccountUsage=readUsage;
    const snapshot=await service.read(true);
    const started=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
    runtime.readAccountUsage=async()=>{started.resolve();await release.promise;return rawUsage();};
    const failure=assert.rejects(service.reset(input),{code});
    await started.promise;
    t.mock.timers.tick(30_000);
    await failure;
    release.resolve();
    return snapshot;
  };
  const previous=await resetWithTimeout('ACCOUNT_RESET_NOT_STARTED');
  assert.deepEqual(service.snapshot(),previous);
  assert.equal(refreshes,1);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM account_reset_operations').get()!.count,0);
  db.prepare('INSERT INTO account_reset_operations VALUES(?,?,?,NULL,?)').run(input.idempotencyKey,input.accountId,input.creditId,Date.now());
  await resetWithTimeout('ACCOUNT_USAGE_TIMEOUT');
  assert.equal(service.snapshot(),undefined);
  assert.equal(db.prepare('SELECT idempotency_key AS id FROM account_reset_operations WHERE outcome IS NULL').get()?.id,input.idempotencyKey);
  assert.equal(runtime.calls.length,0);
});

test('usage reads coalesce, cache for one shared minute, and forced refresh waits for a genuinely fresh read', async t => {
  let now = 1_800_000_000_000;
  t.mock.method(Date, 'now', () => now);
  const {runtime, service} = fixture(t);
  const first = await service.read();
  now += 59_999;
  assert.equal((await service.read()).updatedAt, first.updatedAt);
  assert.equal(runtime.reads, 1);
  now++;
  await service.read();
  assert.equal(runtime.reads, 2);
  await service.read(true);
  assert.equal(runtime.reads, 3);

  service.invalidate();
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  runtime.readAccountUsage = async () => {
    runtime.reads++;
    if (runtime.reads === 4) {started.resolve(); await release.promise;}
    return rawUsage();
  };
  const reading = service.read();
  await started.promise;
  const duplicate = service.read(), forced = service.read(true);
  assert.equal(runtime.reads, 4);
  release.resolve();
  await Promise.all([reading, duplicate, forced]);
  assert.equal(runtime.reads, 5);
});

for (const failingRead of ['identity','quota']) test(`a foreground return shares one recovery read after a transient ${failingRead} failure`, async t => {
  const {runtime,service}=fixture(t);
  await service.read();
  let identityReads=0,offline=true;
  const unavailable=()=>Object.assign(new Error('native read unavailable'),{statusCode:503,code:'RUNTIME_UNAVAILABLE'});
  runtime.accountIdentity=async()=>{
    identityReads++;
    if(offline&&failingRead==='identity')throw unavailable();
    return {identity:'identity-a-new-process',resetProtocol:true};
  };
  runtime.readAccountUsage=async()=>{
    runtime.reads++;
    if(offline&&failingRead==='quota')throw unavailable();
    return structuredClone(runtime.raw);
  };
  await assert.rejects(service.read(true),{code:'ACCOUNT_IDENTITY_UNVERIFIED'});
  assert.equal(service.snapshot(),undefined);
  const failedReads=runtime.reads,failedChecks=identityReads;
  await assert.rejects(service.read());
  assert.equal(identityReads,failedChecks,'a passive cache read cannot start recovery');
  await Promise.all(Array.from({length:6},()=>assert.rejects(service.read(false,true),{code:'ACCOUNT_IDENTITY_UNVERIFIED'})));
  assert.equal(identityReads,failedChecks+1,'only one foreground recovery attempt is sent');
  assert.equal(runtime.reads,failedReads+Number(failingRead==='quota'));
  offline=false;
  await assert.rejects(service.read(false,true));
  assert.equal(identityReads,failedChecks+1,'repeated returns after a failed recovery respect the cooldown');
  assert.equal((await service.read(true)).accountId,accountId);
});

test('identity changes discard cached data and reject a snapshot spanning an account change', async t => {
  const {runtime, service} = fixture(t);
  await service.read();
  runtime.identity = 'identity-b';
  runtime.raw.accountId = 'native-account-b';
  runtime.emit('accountChanged',{method:'account/updated'});
  assert.notEqual((await service.read()).accountId, accountId);
  assert.equal(runtime.reads, 2);
  runtime.emit('accountChanged');
  await service.read();
  assert.equal(runtime.reads, 3);
  runtime.readAccountUsage = async () => {runtime.identity = 'identity-c'; return rawUsage();};
  await assert.rejects(service.read(true), {code: 'ACCOUNT_CHANGED'});
});

test('usage preserves separate buckets and serializes bigint without coercing unavailable values to zero', async t => {
  const {runtime, service} = fixture(t);
  runtime.raw.rateLimitResetCredits.availableCount = 900719925474099312345n;
  runtime.raw.rateLimits.primary = {usedPercent: null, windowDurationMins: Infinity, resetsAt: -1};
  runtime.raw.rateLimitResetCredits.credits.push({...credit(), id: 'invalid-expiry', grantedAt: NaN, expiresAt: 'tomorrow'});
  const data = JSON.parse(JSON.stringify(await service.read()));
  assert.equal(data.accountId, accountId);
  assert.equal(data.rateLimitResetCredits.availableCount, '900719925474099312345');
  assert.deepEqual(data.rateLimits.primary, {usedPercent: null, windowDurationMins: null, resetsAt: null});
  assert.equal(data.rateLimitsByLimitId.codex.primary.usedPercent, 29);
  assert.equal(data.rateLimitsByLimitId.spark.primary.usedPercent, 80);
  assert.equal(data.rateLimitResetCredits.credits[0].expiresAt, null);
  assert.equal(data.rateLimitResetCredits.credits[0].description, '<script>untrusted</script>');
  assert.equal(data.rateLimitResetCredits.credits[1].grantedAt, null);
  assert.equal(Object.hasOwn(data.rateLimitResetCredits.credits[1], 'expiresAt'), false);
  for (const value of [null, -1, 1.5, NaN, Infinity, 'unknown', {}, 9007199254740992]) {
    runtime.raw.rateLimitResetCredits.availableCount = value;
    assert.equal((await service.read(true)).rateLimitResetCredits.availableCount, null);
  }
  for (const value of [NaN, Infinity, 8640000000001, 1.5, '1900000000', null]) {
    runtime.raw.rateLimits.primary.resetsAt = value;
    assert.equal((await service.read(true)).rateLimits.primary.resetsAt, null);
  }
});

test('usage projects credit balance strings without rounding, merging buckets or exposing private fields',async t=>{
 const {runtime,service}=fixture(t);
 runtime.raw.rateLimits.credits={hasCredits:true,unlimited:false,balance:'900719925474099312345.000001',secret:'private-credits'};
 runtime.raw.rateLimitsByLimitId.codex.credits={hasCredits:true,unlimited:false,balance:'0'};
 runtime.raw.rateLimitsByLimitId.spark.credits={hasCredits:false,unlimited:true,balance:null};
 const data=await service.read();
 assert.deepEqual(data.rateLimits.credits,{hasCredits:true,unlimited:false,balance:'900719925474099312345.000001'});
 assert.deepEqual(data.rateLimitsByLimitId.codex.credits,{hasCredits:true,unlimited:false,balance:'0'});
 assert.deepEqual(data.rateLimitsByLimitId.spark.credits,{hasCredits:false,unlimited:true,balance:null});assert.equal(JSON.stringify(data).includes('private-credits'),false);
 for(const raw of [null,undefined,[],42,'62500']){runtime.raw.rateLimits.credits=raw;assert.equal((await service.read(true)).rateLimits.credits,null);}
 for(const balance of [0,Infinity,'unknown','',{},null]){runtime.raw.rateLimits.credits={hasCredits:'true',unlimited:0,balance};assert.deepEqual((await service.read(true)).rateLimits.credits,{hasCredits:null,unlimited:null,balance:typeof balance==='string'?balance:null});}
 runtime.identity='identity-b';runtime.raw.accountId='native-account-b';runtime.raw.rateLimits.credits={hasCredits:false,unlimited:false,balance:'0'};
 runtime.emit('accountChanged',{method:'account/updated'});
 assert.deepEqual((await service.read()).rateLimits.credits,{hasCredits:false,unlimited:false,balance:'0'});
});

test('all four native outcomes are returned, invalidate usage, and replay without another consume', async t => {
  const {runtime, service} = fixture(t);
  for (const outcome of ['reset', 'nothingToReset', 'noCredit', 'alreadyRedeemed']) {
    const input = operation();
    runtime.consumeAccountReset = async (nativeInput, expectedAccount) => {
      runtime.calls.push({input: nativeInput, accountId: expectedAccount}); return {outcome};
    };
    assert.deepEqual(await service.reset(input), {outcome});
    const reads = runtime.reads, consumes = runtime.calls.length;
    await service.read();
    assert.equal(runtime.reads, reads + 1);
    runtime.raw.rateLimitResetCredits.credits = [];
    assert.deepEqual(await service.reset(input), {outcome});
    assert.equal(runtime.calls.length, consumes);
    assert.deepEqual(runtime.calls.at(-1), {input: {creditId: input.creditId, idempotencyKey: input.idempotencyKey}, accountId});
    runtime.raw.rateLimitResetCredits.credits = [credit()];
  }
});

test('reset requires a reliable ChatGPT account matching the confirmation', async t => {
  const {runtime, service} = fixture(t);
  runtime.raw.accountId = null;
  assert.equal((await service.read()).resetSupported, false);
  await assert.rejects(service.reset(operation()));
  runtime.raw.accountId = 'native-account-a';
  runtime.resetProtocol = false;
  assert.equal((await service.read(true)).resetSupported, false);
  await assert.rejects(service.reset(operation()), {code: 'ACCOUNT_RESET_UNSUPPORTED'});
  runtime.resetProtocol = true;
  await service.read(true);
  runtime.identity = 'identity-b'; runtime.raw.accountId = 'native-account-b';
  await assert.rejects(service.reset(operation()), {code: 'ACCOUNT_CHANGED'});
  assert.equal(runtime.calls.length, 0);
});

test('definite pre-consume rejection clears only a new operation, never an earlier uncertain attempt',async t=>{
  const {runtime,service}=fixture(t);
  for(const [nativeCode,code] of [['RUNTIME_ACCOUNT_CHANGED','ACCOUNT_CHANGED'],['RUNTIME_ACCOUNT_UNSUPPORTED','ACCOUNT_RESET_UNSUPPORTED']]){
    runtime.consumeAccountReset=async()=>{throw Object.assign(Error('未执行'),{code:nativeCode});};
    await assert.rejects(service.reset(operation()),{code});
    assert.equal((await service.read()).pendingReset,null);
  }
  const input=operation();
  runtime.consumeAccountReset=async()=>{throw Error('connection lost');};
  await assert.rejects(service.reset(input),{code:'ACCOUNT_RESET_UNKNOWN'});
  runtime.consumeAccountReset=async()=>{throw Object.assign(Error('Method not found'),{code:'RUNTIME_ACCOUNT_UNSUPPORTED'});};
  await assert.rejects(service.reset(input),{code:'ACCOUNT_RESET_UNKNOWN'});
  assert.deepEqual({...((await service.read()).pendingReset)},input);
});

test('new operations reject absent, expired, unknown, redeeming, and invalidly dated credits', async t => {
  const {runtime, service} = fixture(t);
  const expiresNow = Math.floor(Date.now() / 1000);
  for (const detail of [null, {...credit(), expiresAt: expiresNow}, {...credit(), resetType: 'unknown'}, {...credit(), status: 'redeeming'}, {...credit(), status: 'redeemed'}, {...credit(), expiresAt: 'never'}, {...credit(), expiresAt: undefined}, {...credit(), expiresAt: -1}]) {
    runtime.raw.rateLimitResetCredits.credits = detail ? [detail] : [];
    await assert.rejects(service.reset(operation()), {code: 'ACCOUNT_CREDIT_UNAVAILABLE'});
  }
  runtime.raw.rateLimitResetCredits.credits = [credit()];
  for (const count of [0n, null]) {
    runtime.raw.rateLimitResetCredits.availableCount = count;
    await assert.rejects(service.reset(operation()), {code: 'ACCOUNT_CREDIT_UNAVAILABLE'});
  }
  assert.equal(runtime.calls.length, 0);
});

test('invalid reset parameters never consume; opaque credit IDs cannot alter the operation ledger', async t => {
  const {runtime, service, db} = fixture(t);
  for (const input of [null, {}, {...operation(), accountId: '../account'}, {...operation(), idempotencyKey: 'not-a-uuid'}, {...operation(), creditId: ''}, {...operation(), creditId: '  '}, {...operation(), creditId: 'x'.repeat(513)}, {...operation(), creditId: 'credit\n1'}, {...operation(), creditId: {id: 'credit-1'}}]) {
    await assert.rejects(service.reset(input as any), {code: 'ACCOUNT_INVALID_INPUT'});
  }
  assert.equal(runtime.calls.length, 0);
  const input = operation("'; DROP TABLE account_reset_operations; --");
  runtime.raw.rateLimitResetCredits.credits[0].id = input.creditId;
  await service.reset(input);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM account_reset_operations').get()!.count, 1);
  assert.equal(runtime.calls[0].input.creditId, input.creditId);
});

test('concurrent retries share one consume, while another operation on the same account is busy', async t => {
  const {runtime, service} = fixture(t);
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  runtime.consumeAccountReset = async (input, expectedAccount) => {
    runtime.calls.push({input, accountId: expectedAccount}); started.resolve(); await release.promise; return {outcome: 'reset'};
  };
  const input = operation(), first = service.reset(input);
  await started.promise;
  const retry = service.reset({...input});
  await assert.rejects(service.reset(operation()), {code: 'ACCOUNT_RESET_BUSY'});
  release.resolve();
  assert.deepEqual(await Promise.all([first, retry]), [{outcome: 'reset'}, {outcome: 'reset'}]);
  assert.equal(runtime.calls.length, 1);
});

test('unknown outcome survives restart, blocks new keys, and retries the original tuple despite missing credit', async t => {
  const {runtime, service, db} = fixture(t);
  runtime.consumeAccountReset = async (input, expectedAccount) => {
    runtime.calls.push({input, accountId: expectedAccount}); throw new Error('transport lost');
  };
  const input = operation();
  await assert.rejects(service.reset(input), {code: 'ACCOUNT_RESET_UNKNOWN'});
  assert.deepEqual({...((await service.read()).pendingReset)}, input);
  service.close();
  const restarted = new AccountUsage(runtime as any, db);
  t.after(() => restarted.close());
  await assert.rejects(restarted.reset(operation()), {code: 'ACCOUNT_RESET_BUSY'});
  await assert.rejects(restarted.reset({...input, creditId: 'other-credit'}), {code: 'ACCOUNT_RESET_CONFLICT'});
  assert.equal(runtime.calls.length, 1);
  runtime.raw.rateLimitResetCredits = {availableCount: 0n, credits: []};
  runtime.consumeAccountReset = async (nativeInput, expectedAccount) => {
    runtime.calls.push({input: nativeInput, accountId: expectedAccount}); return {outcome: 'unrecognized'};
  };
  await assert.rejects(restarted.reset(input), {code: 'ACCOUNT_RESET_UNKNOWN'});
  runtime.raw.rateLimitResetCredits.credits = [{...credit(), status: 'redeemed'}];
  runtime.consumeAccountReset = async (nativeInput, expectedAccount) => {
    runtime.calls.push({input: nativeInput, accountId: expectedAccount}); return {outcome: 'alreadyRedeemed'};
  };
  assert.deepEqual(await restarted.reset(input), {outcome: 'alreadyRedeemed'});
  assert.equal((await restarted.read()).pendingReset, null);
  assert.equal(runtime.calls.length, 3);
  for (const call of runtime.calls) assert.deepEqual(call, {input: {creditId: input.creditId, idempotencyKey: input.idempotencyKey}, accountId});
  assert.deepEqual(await restarted.reset(input), {outcome: 'alreadyRedeemed'});
  assert.equal(runtime.calls.length, 3);
});

test('account usage API enforces authentication, CSRF, strict inputs, and returns JSON-safe usage', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'account-usage-api-')), runtime = fakeRuntime();
  let app: Awaited<ReturnType<typeof buildServer>> | undefined;
  try {
    await mkdir(join(dir, 'work'));
    await initializeAuth(join(dir, 'data'), 'account-usage-test-password');
    app = await buildServer({dataDir: join(dir, 'data'), origin: 'http://localhost:3000', projects: new Projects(join(dir, 'work')), runtime: runtime as any});
    const url = '/api/account/usage', resetUrl = url + '/reset';
    assert.equal((await app.inject({url, headers: {host: 'localhost:3000'}})).statusCode, 401);
    for(const stream of ['/api/state/events','/%61pi/state/events'])assert.equal((await app.inject({url:stream,headers:{host:'localhost:3000'}})).statusCode,401);
    const session = await app.inject({url: '/api/auth/session', headers: {host: 'localhost:3000'}});
    const headers = {host: 'localhost:3000', origin: 'http://localhost:3000', 'x-csrf-token': session.json().csrfToken, cookie: String(session.headers['set-cookie']).split(';')[0]};
    assert.equal((await app.inject({method: 'POST', url: resetUrl, headers, payload: operation()})).statusCode, 401);
    const login = await app.inject({method: 'POST', url: '/api/auth/login', headers, payload: {password: 'account-usage-test-password'}});
    assert.equal(login.statusCode, 200, login.body);
    headers.cookie += '; ' + String(login.headers['set-cookie']).split(';')[0];
    assert.equal((await app.inject({url:'/api/state/events?unexpected=1',headers})).statusCode,400);
    for (const change of [{'x-csrf-token': ''}, {origin: 'https://evil.example'}]) {
      assert.equal((await app.inject({method: 'POST', url: resetUrl, headers: {...headers, ...change}, payload: operation()})).statusCode, 403);
    }
    for (const query of ['?refresh=maybe', '?refresh=true&refresh=false', '?unexpected=1']) {
      assert.equal((await app.inject({url: url + query, headers})).statusCode, 400, query);
    }
    for (const payload of [{}, {...operation(), force: true}, {...operation(), idempotencyKey: 123}, {...operation(), creditId: []}]) {
      assert.equal((await app.inject({method: 'POST', url: resetUrl, headers, payload})).statusCode, 400);
    }
    assert.equal((await app.inject({method: 'POST', url: resetUrl + '?force=true', headers, payload: operation()})).statusCode, 400);
    assert.equal(runtime.calls.length, 0);
    const usage = await app.inject({url, headers});
    assert.equal(usage.statusCode, 200, usage.body);
    assert.equal(usage.headers['cache-control'], 'no-store');
    assert.equal(usage.json().rateLimitResetCredits.availableCount, '2');
    assert.equal(usage.json().accountId, accountId);
    const reads = runtime.reads;
    assert.equal((await app.inject({url: url + '?refresh=true', headers})).statusCode, 200);
    assert.equal(runtime.reads, reads + 1);
    const changed = await app.inject({method: 'POST', url: resetUrl, headers, payload: {...operation(), accountId: 'b'.repeat(64)}});
    assert.equal(changed.statusCode, 409, changed.body);
    assert.equal(changed.json().code, 'ACCOUNT_CHANGED');
    const reset = await app.inject({method: 'POST', url: resetUrl, headers, payload: operation()});
    assert.equal(reset.statusCode, 200, reset.body);
    assert.equal(reset.json().outcome, 'reset');
    assert.equal(runtime.calls.length, 1);
    runtime.consumeAccountReset = async () => {throw new Error('private native failure');};
    const unknown = await app.inject({method: 'POST', url: resetUrl, headers, payload: operation()});
    assert.equal(unknown.statusCode, 504, unknown.body);
    assert.equal(unknown.json().code, 'ACCOUNT_RESET_UNKNOWN');
    assert.doesNotMatch(unknown.body, /private native failure/);
  } finally {
    await app?.close();
    await rm(dir, {recursive: true, force: true});
  }
});

for(const scenario of ['same','native start','other workspace','other user','missing scope','logout','wrong quota'])test('native restart with held usage checks '+scenario,async t=>{
  const {runtime,service}=fixture(t), firstIdentity='user-and-workspace';
  let principal=firstIdentity,quotaAccountId:string|undefined=accountId;
  runtime.accountIdentity=async()=>({identity:principal,quotaAccountId,resetProtocol:true});
  const first=await service.read();
  if(scenario==='native start')runtime.emit('nativeAccountContextStarted');
  else runtime.emit('accountChanged',scenario==='logout'?undefined:{method:'account/updated'});
  assert.equal(service.snapshot(),undefined);
  if(scenario==='other workspace')quotaAccountId=createHash('sha256').update('other').digest('hex');
  if(scenario==='other user')principal='different-user';
  if(scenario==='missing scope')quotaAccountId=undefined;
  const entered=Promise.withResolvers<void>(),finish=Promise.withResolvers<void>();
  runtime.readAccountUsage=async()=>{entered.resolve();await finish.promise;return {...rawUsage(),accountId:scenario==='other workspace'?'other':scenario==='wrong quota'?'unexpected':'native-account-a'};};
  const published:any[]=[];service.on('updated',v=>published.push(v));const refresh=service.read(true);await entered.promise;
  if(scenario==='same'||scenario==='native start'||scenario==='wrong quota'){
    assert.equal(service.snapshot()?.updatedAt,first.updatedAt);assert.equal(service.snapshot()?.stale,true);assert.equal(published.length,1);
  }else{assert.equal(service.snapshot(),undefined);assert.equal(published.length,0);}
  finish.resolve();
  if(scenario==='wrong quota'){await assert.rejects(refresh,{code:'ACCOUNT_CHANGED'});assert.equal(service.snapshot(),undefined);return;}
  assert.ok(!(await refresh).stale);
});

for(const boundary of ['restart','logout','native logout','other workspace','other user'])test('web restart restores only verified quota windows after '+boundary,async t=>{
  const {runtime,service,db}=fixture(t);let principal='verified-user',quotaAccountId=accountId;
  runtime.accountIdentity=async()=>({identity:principal,quotaAccountId,resetProtocol:true});
  runtime.raw.rateLimitsByLimitId.codex.credits={hasCredits:true,balance:'private-balance'};
  const first=await service.read();if(boundary==='logout')runtime.emit('accountChanged');if(boundary==='native logout')runtime.emit('accountChanged',{method:'account/updated',signedOut:true});service.close();
  if(boundary==='other user')principal='another-user';
  if(boundary==='other workspace'){runtime.raw.accountId='other';quotaAccountId=createHash('sha256').update('other').digest('hex');}
  const next=new AccountUsage(runtime as any,db);t.after(()=>next.close());assert.equal(next.snapshot(),undefined);
  const started=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();runtime.readAccountUsage=async()=>{started.resolve();await release.promise;return runtime.raw;};
  const read=next.read(true);await started.promise;const snapshot=next.snapshot();release.resolve();await read;
  if(boundary!=='restart'){assert.equal(snapshot,undefined);return;}
  assert.equal(snapshot?.updatedAt,first.updatedAt);assert.equal(snapshot?.rateLimits.primary.usedPercent,29);
  assert.equal(snapshot?.stale,true);assert.equal(snapshot?.resetSupported,false);
  assert.doesNotMatch(JSON.stringify(snapshot),/private-balance|credit-1|example.test|native-account-a/);
  const stored=db.prepare('select * from account_usage_display').all();assert.equal(stored.length,1);
  assert.doesNotMatch(JSON.stringify(stored),/private-balance|credit-1|example.test|native-account-a/);
});

test('a quota deadline after a verified workspace baseline reports a quota error even on first use',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});const {runtime,service}=fixture(t);
  runtime.accountIdentity=async()=>({identity:'scoped-user',quotaAccountId:accountId,resetProtocol:true});
  runtime.emit('accountChanged',{method:'account/updated'});
  const start=Promise.withResolvers<void>(),finish=Promise.withResolvers<void>();runtime.readAccountUsage=async()=>{start.resolve();await finish.promise;return rawUsage();};
  const read=assert.rejects(service.read(true),{code:'ACCOUNT_USAGE_TIMEOUT'});await start.promise;t.mock.timers.tick(30000);finish.resolve();await read;assert.equal(service.snapshot(),undefined);
});

test('logout during a held identity read cannot repopulate the cleared saved display',async t=>{
  const {runtime,service,db}=fixture(t);const scoped={identity:'scoped-user',quotaAccountId:accountId,resetProtocol:true};
  runtime.accountIdentity=async()=>scoped;await service.read();
  const gate=Promise.withResolvers<void>();runtime.accountIdentity=async()=>{await gate.promise;return scoped;};
  const pending=service.read(true);runtime.emit('accountChanged');gate.resolve();
  await assert.rejects(pending,{code:'ACCOUNT_CHANGED'});assert.equal(service.snapshot(),undefined);assert.equal(db.prepare('select * from account_usage_display').all().length,0);
});

test('a transient lack of workspace routing hides the saved value until strong identity returns',async t=>{
  const {runtime,service}=fixture(t);const strong={identity:'scoped-user',quotaAccountId:accountId,resetProtocol:true};
  runtime.accountIdentity=async()=>strong;const first=await service.read();
  runtime.emit('accountChanged',{method:'account/updated'});runtime.accountIdentity=async()=>({identity:'legacy-epoch',resetProtocol:true});
  runtime.readAccountUsage=async()=>{throw Error('unavailable');};await assert.rejects(service.read(true));assert.equal(service.snapshot(),undefined);
  runtime.accountIdentity=async()=>strong;await assert.rejects(service.read(true),{code:'ACCOUNT_USAGE_UNAVAILABLE'});
  assert.equal(service.snapshot()?.updatedAt,first.updatedAt);assert.equal(service.snapshot()?.stale,true);
});
