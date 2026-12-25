// The shared receiver hub holds any number of sessions with one Node process and one
// multiplexed `pixling inbox receive --multiplex` child, expires idle or dead-host
// sessions, and exits cleanly when empty.
import { test } from 'vite-plus/test';
import assert from 'node:assert/strict';
import { Effect } from 'effect';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { strings } from '../src/core/text.ts';
import { entryExpiredReason, entryId, withReceiverLock } from '../src/runtimes/ReceiverHub.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hubScript = path.join(root, 'plugins/pixling-proxy/scripts/receiver-daemon.mjs');

const waitFor = async (predicate: () => boolean, timeoutMs = 8_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('timed out waiting for condition');
};

test('entryExpiredReason expires dead host pids and idle sessions even with a live host pid', () => {
  const now = 10_000_000;
  assert.equal(
    entryExpiredReason(
      { namespace: 'antigravity', key: 's1', hostPid: 42, idleCloseMs: 6 * 3600_000, registeredAt: now - 1000 },
      now,
      () => false,
      () => now - 1000,
    ),
    'hostExited',
  );
  assert.equal(
    entryExpiredReason(
      { namespace: 'antigravity', key: 's2', hostPid: 42, idleCloseMs: 3600_000, registeredAt: now - 4000_000 },
      now,
      () => true,
      () => now - 4000_000,
    ),
    'idle',
  );
  assert.equal(
    entryExpiredReason(
      { namespace: 'antigravity', key: 's3', hostPid: 42, idleCloseMs: 3600_000, registeredAt: now - 4000_000 },
      now,
      () => true,
      () => now - 100_000,
    ),
    null,
  );
  assert.equal(
    entryExpiredReason(
      { namespace: 'antigravity', key: 's4', hostPid: 42, idleCloseMs: 0, registeredAt: now - 10_000_000 },
      now,
      () => true,
      () => 0,
    ),
    null,
  );
});

test('the shared hub multiplexes multiple sessions over one pixling child and exits when empty', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pixling-hub-test-'));
  const cache = path.join(dir, 'cache');
  const entriesDir = path.join(cache, 'pixling-proxy', '.receiver-hub-2', 'entries');
  fs.mkdirSync(entriesDir, { recursive: true });
  const calls = path.join(dir, 'calls.jsonl');
  fs.writeFileSync(calls, '');
  const scenario = path.join(dir, 'scenario.json');
  fs.writeFileSync(scenario, JSON.stringify({ 'inbox receive': { hold: true } }));

  const entryPath = (ns: string, key: string) => path.join(entriesDir, `${entryId(ns, key)}.json`);
  const writeEntry = (key: string) =>
    fs.writeFileSync(
      entryPath('antigravity', key),
      JSON.stringify({
        namespace: 'antigravity',
        key,
        hostPid: process.pid,
        idleCloseMs: 3600_000,
        registeredAt: Date.now(),
      }),
    );

  writeEntry('ses_a');
  writeEntry('ses_b');

  const hub = spawn(process.execPath, [hubScript, '--hub'], {
    stdio: 'ignore',
    env: {
      ...process.env,
      PIXLING_CLI: path.join(root, 'test/fake-pixling.mjs'),
      FAKE_LOG: calls,
      FAKE_SCENARIO: scenario,
      XDG_CACHE_HOME: cache,
      XDG_CONFIG_HOME: path.join(dir, 'config'),
    },
  });

  const readCalls = () =>
    fs
      .readFileSync(calls, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as string[]);

  try {
    await waitFor(() => {
      const logged = readCalls();
      const keys = logged.filter((c) => c[1] === 'receive' && !c.includes('--remove')).map((c) => c[5]);
      return keys.includes('ses_a') && keys.includes('ses_b');
    });
    // Only one multiplexed `pixling inbox receive --multiplex` process was spawned.
    const muxSpawns = readCalls().filter((c) => c[1] === 'receive-multiplex');
    assert.equal(muxSpawns.length, 1);

    // Removing ses_a sends a remove command without stopping ses_b.
    fs.rmSync(entryPath('antigravity', 'ses_a'));
    await waitFor(() => readCalls().some((c) => c.includes('--remove') && c.includes('ses_a')));

    // The last receiver going idle releases the multiplex child. Waking it
    // while the watcher is still active must start a fresh child.
    const file = entryPath('antigravity', 'ses_b');
    fs.writeFileSync(
      file,
      JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), receive: false, stowOnExit: true }),
    );
    const muxPid = Number(muxSpawns[0][2]);
    assert.ok(muxPid > 0);
    await waitFor(() => {
      try {
        process.kill(muxPid, 0);
        return false;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'ESRCH';
      }
    });
    writeEntry('ses_b');
    await waitFor(() => readCalls().filter((c) => c[1] === 'receive-multiplex').length === 2);
    fs.rmSync(file);
    const code = await new Promise<number | null>((resolve) => hub.once('exit', (c) => resolve(c)));
    assert.equal(code, 0);
  } finally {
    if (hub.exitCode === null) hub.kill('SIGTERM');
  }
}, 20_000);

test('the shared hub falls back to per-key inbox receive if CLI rejects --multiplex with exit 64', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pixling-hub-fallback-'));
  const cache = path.join(dir, 'cache');
  const entriesDir = path.join(cache, 'pixling-proxy', '.receiver-hub-2', 'entries');
  fs.mkdirSync(entriesDir, { recursive: true });
  const calls = path.join(dir, 'calls.jsonl');
  fs.writeFileSync(calls, '');
  const scenario = path.join(dir, 'scenario.json');
  fs.writeFileSync(
    scenario,
    JSON.stringify({
      'inbox receive --multiplex': { exit: 64 },
      'inbox receive': { exit: 0, result: {} },
    }),
  );

  fs.writeFileSync(
    path.join(entriesDir, `${entryId('claude-code', 'legacy-1')}.json`),
    JSON.stringify({
      namespace: 'claude-code',
      key: 'legacy-1',
      hostPid: process.pid,
      idleCloseMs: 3600_000,
      registeredAt: Date.now(),
    }),
  );

  const hub = spawn(process.execPath, [hubScript, '--hub'], {
    stdio: 'ignore',
    env: {
      ...process.env,
      PIXLING_CLI: path.join(root, 'test/fake-pixling.mjs'),
      FAKE_LOG: calls,
      FAKE_SCENARIO: scenario,
      XDG_CACHE_HOME: cache,
      XDG_CONFIG_HOME: path.join(dir, 'config'),
    },
  });

  try {
    const code = await new Promise<number | null>((resolve) => hub.once('exit', (c) => resolve(c)));
    assert.equal(code, 0);
    const logged = fs
      .readFileSync(calls, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as string[]);
    assert.ok(logged.some((c) => c[0] === 'inbox' && c[1] === 'receive-multiplex'));
    assert.ok(logged.some((c) => c[0] === 'inbox' && c[1] === 'receive' && c.includes('legacy-1')));
  } finally {
    if (hub.exitCode === null) hub.kill('SIGTERM');
  }
}, 20_000);

test('the shared hub expires dead-host entries on reconcile and cleans up entry files', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pixling-hub-expire-'));
  const cache = path.join(dir, 'cache');
  const entriesDir = path.join(cache, 'pixling-proxy', '.receiver-hub-2', 'entries');
  fs.mkdirSync(entriesDir, { recursive: true });
  const calls = path.join(dir, 'calls.jsonl');
  fs.writeFileSync(calls, '');
  const scenario = path.join(dir, 'scenario.json');
  fs.writeFileSync(scenario, JSON.stringify({ 'inbox receive': { hold: true } }));

  const deadFile = path.join(entriesDir, `${entryId('antigravity', 'dead-1')}.json`);
  fs.writeFileSync(
    deadFile,
    JSON.stringify({
      namespace: 'antigravity',
      key: 'dead-1',
      hostPid: 999_999,
      idleCloseMs: 3600_000,
      registeredAt: Date.now(),
    }),
  );

  const hub = spawn(process.execPath, [hubScript, '--hub'], {
    stdio: 'ignore',
    env: {
      ...process.env,
      PIXLING_CLI: path.join(root, 'test/fake-pixling.mjs'),
      FAKE_LOG: calls,
      FAKE_SCENARIO: scenario,
      XDG_CACHE_HOME: cache,
      XDG_CONFIG_HOME: path.join(dir, 'config'),
    },
  });

  try {
    const code = await new Promise<number | null>((resolve) => hub.once('exit', (c) => resolve(c)));
    assert.equal(code, 0);
    assert.equal(fs.existsSync(deadFile), false);
    assert.equal(fs.readFileSync(calls, 'utf8').trim(), '');
  } finally {
    if (hub.exitCode === null) hub.kill('SIGTERM');
  }
}, 20_000);

test('the shared hub restarts a crashed multiplex child and re-adds active sessions', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pixling-hub-restart-'));
  const cache = path.join(dir, 'cache');
  const entriesDir = path.join(cache, 'pixling-proxy', '.receiver-hub-2', 'entries');
  fs.mkdirSync(entriesDir, { recursive: true });
  const calls = path.join(dir, 'calls.jsonl');
  fs.writeFileSync(calls, '');
  const runsFile = path.join(dir, 'runs');
  const fakeCli = path.join(dir, 'pixling');
  // First multiplex spawn crashes with exit 1; second holds normally.
  fs.writeFileSync(
    fakeCli,
    `#!/bin/sh
n=$(wc -c < ${JSON.stringify(runsFile)} 2>/dev/null || echo 0)
printf x >> ${JSON.stringify(runsFile)}
if [ "$n" -eq 0 ]; then exit 1; fi
exec ${JSON.stringify(path.join(root, 'test/fake-pixling.mjs'))} "$@"
`,
    { mode: 0o755 },
  );
  const scenario = path.join(dir, 'scenario.json');
  fs.writeFileSync(scenario, JSON.stringify({ 'inbox receive': { hold: true } }));

  const entryFile = path.join(entriesDir, `${entryId('antigravity', 'survive-1')}.json`);
  fs.writeFileSync(
    entryFile,
    JSON.stringify({
      namespace: 'antigravity',
      key: 'survive-1',
      hostPid: process.pid,
      idleCloseMs: 3600_000,
      registeredAt: Date.now(),
    }),
  );

  const hub = spawn(process.execPath, [hubScript, '--hub'], {
    stdio: 'ignore',
    env: {
      ...process.env,
      PIXLING_CLI: fakeCli,
      FAKE_LOG: calls,
      FAKE_SCENARIO: scenario,
      XDG_CACHE_HOME: cache,
      XDG_CONFIG_HOME: path.join(dir, 'config'),
    },
  });

  try {
    await waitFor(() => fs.readFileSync(calls, 'utf8').includes('survive-1'), 10_000);
    fs.rmSync(entryFile);
    const code = await new Promise<number | null>((resolve) => hub.once('exit', (c) => resolve(c)));
    assert.equal(code, 0);
  } finally {
    if (hub.exitCode === null) hub.kill('SIGTERM');
  }
}, 20_000);

test('the shared hub stows a resident promptly when its host is force-killed (SIGKILL)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pixling-hub-kill-stow-'));
  const cache = path.join(dir, 'cache');
  const entriesDir = path.join(cache, 'pixling-proxy', '.receiver-hub-2', 'entries');
  fs.mkdirSync(entriesDir, { recursive: true });
  const calls = path.join(dir, 'calls.jsonl');
  fs.writeFileSync(calls, '');
  const scenario = path.join(dir, 'scenario.json');
  fs.writeFileSync(scenario, JSON.stringify({ 'inbox receive': { hold: true } }));

  const dummyHost = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' });
  const entryFile = path.join(entriesDir, `${entryId('antigravity', 'killed-1')}.json`);
  fs.writeFileSync(
    entryFile,
    JSON.stringify({
      namespace: 'antigravity',
      key: 'killed-1',
      hostPid: dummyHost.pid,
      idleCloseMs: 3600_000,
      registeredAt: Date.now(),
      receive: true,
      stowOnExit: true,
    }),
  );

  const hub = spawn(process.execPath, [hubScript, '--hub'], {
    stdio: 'ignore',
    env: {
      ...process.env,
      PIXLING_CLI: path.join(root, 'test/fake-pixling.mjs'),
      FAKE_LOG: calls,
      FAKE_SCENARIO: scenario,
      XDG_CACHE_HOME: cache,
      XDG_CONFIG_HOME: path.join(dir, 'config'),
      PIXLING_PROXY_HOST_CHECK_MS: '50',
    },
  });

  const readCalls = () =>
    fs
      .readFileSync(calls, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as string[]);

  try {
    await waitFor(() => readCalls().some((c) => c[1] === 'receive' && c.includes('killed-1')));
    // Force-kill the host process (no hook can run on SIGKILL).
    dummyHost.kill('SIGKILL');
    const code = await new Promise<number | null>((resolve) => hub.once('exit', (c) => resolve(c)));
    assert.equal(code, 0);
    assert.equal(fs.existsSync(entryFile), false);
    const stow = readCalls().find((c) => c[0] === 'resident' && c[1] === 'stow');
    assert.ok(stow, 'hub stowed resident after host SIGKILL');
    assert.equal(stow[stow.indexOf('--to') + 1], 'client:antigravity/killed-1');
    assert.ok(stow.includes('--rest'), 'the session may be resumed');
  } finally {
    if (dummyHost.exitCode === null) dummyHost.kill('SIGKILL');
    if (hub.exitCode === null) hub.kill('SIGTERM');
  }
}, 20_000);

test('the shared hub watches host exit without holding inbox when receive=false, and does not stow on idle', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pixling-hub-watch-only-'));
  const cache = path.join(dir, 'cache');
  const entriesDir = path.join(cache, 'pixling-proxy', '.receiver-hub-2', 'entries');
  fs.mkdirSync(entriesDir, { recursive: true });
  const calls = path.join(dir, 'calls.jsonl');
  fs.writeFileSync(calls, '');
  const scenario = path.join(dir, 'scenario.json');
  fs.writeFileSync(scenario, JSON.stringify({ 'inbox receive': { hold: true } }));

  const dummyHost = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' });
  const watchFile = path.join(entriesDir, `${entryId('claude-code', 'watch-only')}.json`);
  fs.writeFileSync(
    watchFile,
    JSON.stringify({
      namespace: 'claude-code',
      key: 'watch-only',
      hostPid: dummyHost.pid,
      idleCloseMs: 3600_000,
      registeredAt: Date.now(),
      receive: false,
      stowOnExit: true,
    }),
  );
  // Idle-expired entry with a live host must NOT be stowed even with stowOnExit: true.
  const idleFile = path.join(entriesDir, `${entryId('claude-code', 'idle-1')}.json`);
  fs.writeFileSync(
    idleFile,
    JSON.stringify({
      namespace: 'claude-code',
      key: 'idle-1',
      hostPid: dummyHost.pid,
      idleCloseMs: 1000,
      registeredAt: Date.now() - 10_000,
      receive: true,
      stowOnExit: true,
    }),
  );

  const hub = spawn(process.execPath, [hubScript, '--hub'], {
    stdio: 'ignore',
    env: {
      ...process.env,
      PIXLING_CLI: path.join(root, 'test/fake-pixling.mjs'),
      FAKE_LOG: calls,
      FAKE_SCENARIO: scenario,
      XDG_CACHE_HOME: cache,
      XDG_CONFIG_HOME: path.join(dir, 'config'),
      PIXLING_PROXY_HOST_CHECK_MS: '50',
    },
  });

  const readCalls = () =>
    fs
      .readFileSync(calls, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as string[]);

  try {
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.ok(fs.existsSync(idleFile));
    // Neither entry should have started inbox receive, and idle-1 must not be stowed.
    assert.equal(
      readCalls().some((c) => c[0] === 'inbox'),
      false,
    );
    assert.equal(
      readCalls().some((c) => c[0] === 'resident' && c[1] === 'stow'),
      false,
    );
    dummyHost.kill('SIGKILL');
    const code = await new Promise<number | null>((resolve) => hub.once('exit', (c) => resolve(c)));
    assert.equal(code, 0);
    const stows = readCalls().filter((c) => c[0] === 'resident' && c[1] === 'stow');
    assert.deepEqual(stows.map((c) => c[c.indexOf('--to') + 1]).sort(), [
      'client:claude-code/idle-1',
      'client:claude-code/watch-only',
    ]);
  } finally {
    if (dummyHost.exitCode === null) dummyHost.kill('SIGKILL');
    if (hub.exitCode === null) hub.kill('SIGTERM');
  }
}, 20_000);

test('a session registered again before the hub gets to it keeps its resident', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pixling-hub-resumed-'));
  const cache = path.join(dir, 'cache');
  const calls = path.join(dir, 'calls.jsonl');
  fs.writeFileSync(calls, '');
  fs.writeFileSync(path.join(dir, 'scenario.json'), '{}');
  const pair = { namespace: 'claude-code', key: 'resumed-1' };
  const file = path.join(
    cache,
    'pixling-proxy',
    '.receiver-hub-2',
    'entries',
    `${entryId(pair.namespace, pair.key)}.json`,
  );
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const host = () => spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' });
  const [last, next] = [host(), host()];
  const register = (hostPid: number, registeredAt: number) =>
    fs.writeFileSync(
      file,
      JSON.stringify({ ...pair, hostPid, idleCloseMs: 0, registeredAt, receive: false, stowOnExit: true }),
    );
  register(last.pid!, 1);
  const saved = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = cache;
  const hub = spawn(process.execPath, [hubScript, '--hub'], {
    stdio: 'ignore',
    env: {
      ...process.env,
      PIXLING_CLI: path.join(root, 'test/fake-pixling.mjs'),
      FAKE_LOG: calls,
      FAKE_SCENARIO: path.join(dir, 'scenario.json'),
      XDG_CONFIG_HOME: path.join(dir, 'config'),
      PIXLING_PROXY_HOST_CHECK_MS: '50',
    },
  });
  try {
    // The resuming hook holds the lock while the hub finds the last host gone and queues.
    await Effect.runPromise(
      withReceiverLock(
        pair,
        Effect.promise(async () => {
          await new Promise((resolve) => setTimeout(resolve, 400));
          last.kill('SIGKILL');
          await new Promise((resolve) => setTimeout(resolve, 600));
          register(next.pid!, 2);
        }),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal(fs.readFileSync(calls, 'utf8'), '');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).hostPid, next.pid);
    // It is still watched: when this host goes too, the resident rests.
    next.kill('SIGKILL');
    await waitFor(() => fs.readFileSync(calls, 'utf8').includes('"--rest"'));
  } finally {
    if (saved === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = saved;
    last.kill('SIGKILL');
    next.kill('SIGKILL');
    if (hub.exitCode === null) hub.kill('SIGTERM');
  }
}, 20_000);

test('a host killed before its resident came gets one later try, and only that', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pixling-hub-late-'));
  const cache = path.join(dir, 'cache');
  const calls = path.join(dir, 'calls.jsonl');
  fs.writeFileSync(calls, '');
  const scenario = path.join(dir, 'scenario.json');
  fs.writeFileSync(scenario, JSON.stringify({ 'resident stow': { error: { code: 'targetNotFound' } } }));
  const entriesDir = path.join(cache, 'pixling-proxy', '.receiver-hub-2', 'entries');
  fs.mkdirSync(entriesDir, { recursive: true });
  // One was still being asked for; the other had come, and has left the desk since.
  for (const [key, binding] of [
    ['late-1', true],
    ['left-1', false],
  ] as const) {
    fs.writeFileSync(
      path.join(entriesDir, `${entryId('pi', key)}.json`),
      JSON.stringify({
        namespace: 'pi',
        key,
        hostPid: 999_999,
        registeredAt: 1,
        receive: false,
        stowOnExit: true,
        binding,
      }),
    );
  }
  const hub = spawn(process.execPath, [hubScript, '--hub'], {
    stdio: 'ignore',
    env: {
      ...process.env,
      PIXLING_CLI: path.join(root, 'test/fake-pixling.mjs'),
      FAKE_LOG: calls,
      FAKE_SCENARIO: scenario,
      XDG_CACHE_HOME: cache,
      XDG_CONFIG_HOME: path.join(dir, 'config'),
    },
  });
  try {
    const began = Date.now();
    assert.equal(await new Promise<number | null>((resolve) => hub.once('exit', (c) => resolve(c))), 0);
    assert.ok(Date.now() - began > 4500, 'it stayed for the later try');
    const logged = fs.readFileSync(calls, 'utf8');
    assert.equal(logged.split('client:pi/late-1').length - 1, 2);
    assert.equal(logged.split('client:pi/left-1').length - 1, 1);
  } finally {
    if (hub.exitCode === null) hub.kill('SIGTERM');
  }
}, 20_000);

test('a stow the app refuses as malformed is said on the resident, by a hub that knows no author', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pixling-hub-refused-'));
  const cache = path.join(dir, 'cache');
  const entriesDir = path.join(cache, 'pixling-proxy', '.receiver-hub-2', 'entries');
  fs.mkdirSync(entriesDir, { recursive: true });
  const requests = path.join(dir, 'rpc.jsonl');
  const scenario = path.join(dir, 'scenario.json');
  fs.writeFileSync(
    scenario,
    JSON.stringify({
      'resident stow': { error: { code: 'invalidArguments', field: 'to', problem: 'must be an object' } },
      'message send': { result: { receipts: [{ outcome: 'spoke' }] } },
    }),
  );
  const dummyHost = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' });
  fs.writeFileSync(
    path.join(entriesDir, `${entryId('claude-code', 'refused-1')}.json`),
    JSON.stringify({
      namespace: 'claude-code',
      key: 'refused-1',
      hostPid: dummyHost.pid,
      idleCloseMs: 3600_000,
      registeredAt: Date.now(),
      receive: false,
      stowOnExit: true,
    }),
  );
  const hub = spawn(process.execPath, [hubScript, '--hub'], {
    stdio: 'ignore',
    env: {
      ...process.env,
      PIXLING_CLI: path.join(root, 'test/fake-pixling.mjs'),
      FAKE_LOG: path.join(dir, 'calls.jsonl'),
      FAKE_RPC_LOG: requests,
      FAKE_SCENARIO: scenario,
      XDG_CACHE_HOME: cache,
      XDG_CONFIG_HOME: path.join(dir, 'config'),
      PIXLING_PROXY_HOST_CHECK_MS: '50',
      PIXLING_PROXY_LANGUAGE: 'en',
    },
  });
  try {
    const exited = new Promise<number | null>((resolve) => hub.once('exit', (c) => resolve(c)));
    dummyHost.kill('SIGKILL');
    assert.equal(await exited, 0);
    const sent = fs
      .readFileSync(requests, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).req)
      .filter((req) => req?.op === 'message.send')
      .map((req) => req.args);
    assert.deepEqual(sent, [{ to: 'client:claude-code/refused-1', text: strings('en').mismatch('stowing') }]);
    const memos = fs.readdirSync(path.join(cache, 'pixling-proxy', '.desk')).filter((name) => name.startsWith('memo-'));
    assert.equal(memos.length, 1);
    assert.match(memos[0]!, /^memo-mismatch-.*-resident\.stow\.json$/);
  } finally {
    if (dummyHost.exitCode === null) dummyHost.kill('SIGKILL');
    if (hub.exitCode === null) hub.kill('SIGTERM');
  }
}, 20_000);

test('the shared hub never attaches receive=false entries on multiplex exit-64 fallback or restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pixling-hub-mixed-'));
  const cache = path.join(dir, 'cache');
  const entriesDir = path.join(cache, 'pixling-proxy', '.receiver-hub-2', 'entries');
  fs.mkdirSync(entriesDir, { recursive: true });
  const calls = path.join(dir, 'calls.jsonl');
  fs.writeFileSync(calls, '');
  const scenario = path.join(dir, 'scenario.json');
  fs.writeFileSync(
    scenario,
    JSON.stringify({
      'inbox receive --multiplex': { exit: 64 },
      'inbox receive': { exit: 0, result: {} },
    }),
  );

  const receiverFile = path.join(entriesDir, `${entryId('claude-code', 'recv-1')}.json`);
  const watchFile = path.join(entriesDir, `${entryId('claude-code', 'watch-1')}.json`);
  fs.writeFileSync(
    receiverFile,
    JSON.stringify({
      namespace: 'claude-code',
      key: 'recv-1',
      hostPid: process.pid,
      idleCloseMs: 3600_000,
      registeredAt: Date.now(),
      receive: true,
      stowOnExit: true,
    }),
  );
  fs.writeFileSync(
    watchFile,
    JSON.stringify({
      namespace: 'claude-code',
      key: 'watch-1',
      hostPid: process.pid,
      idleCloseMs: 3600_000,
      registeredAt: Date.now(),
      receive: false,
      stowOnExit: true,
    }),
  );

  const hub = spawn(process.execPath, [hubScript, '--hub'], {
    stdio: 'ignore',
    env: {
      ...process.env,
      PIXLING_CLI: path.join(root, 'test/fake-pixling.mjs'),
      FAKE_LOG: calls,
      FAKE_SCENARIO: scenario,
      XDG_CACHE_HOME: cache,
      XDG_CONFIG_HOME: path.join(dir, 'config'),
    },
  });

  const readCalls = () =>
    fs
      .readFileSync(calls, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as string[]);

  try {
    await waitFor(() => readCalls().some((c) => c[0] === 'inbox' && c[1] === 'receive' && c.includes('recv-1')));
    // Remove watch-1 so the hub exits cleanly after recv-1 closed.
    fs.rmSync(watchFile);
    const code = await new Promise<number | null>((resolve) => hub.once('exit', (c) => resolve(c)));
    assert.equal(code, 0);
    const logged = readCalls();
    assert.equal(
      logged.some((c) => c[0] === 'inbox' && c.includes('watch-1')),
      false,
      'receive=false entry must never be attached to inbox receive',
    );
  } finally {
    if (hub.exitCode === null) hub.kill('SIGTERM');
  }
}, 20_000);
