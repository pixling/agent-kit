// Drives the pi extension with a fake ExtensionAPI and the fake CLI.
import { test } from 'vite-plus/test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pixling-pi-test-'));
const log = path.join(dir, 'calls.jsonl');
const scen = path.join(dir, 'scenario.json');
fs.writeFileSync(log, '');
fs.writeFileSync(scen, JSON.stringify({ 'resident ensure': { exit: 0, result: { state: 'onDesk' } } }));
Object.assign(process.env, {
  PIXLING_CLI: path.join(root, 'test/fake-pixling.mjs'),
  FAKE_LOG: log,
  FAKE_SCENARIO: scen,
  XDG_CACHE_HOME: path.join(dir, 'cache'),
  XDG_CONFIG_HOME: path.join(dir, 'config'),
  PIXLING_PROXY_RECEIVE: '0',
  PIXLING_PROXY_LANGUAGE: 'en',
});

const { default: extension } = await import('../src/adapters/pi/index.ts');
const { readHubEntries } = await import('../src/runtimes/ReceiverHub.ts');
const entry = (id: string) => readHubEntries().find((e) => e.namespace === 'pi' && e.key === id);
const calls = () =>
  fs
    .readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));

// pi waits for its handlers, so they return before Pixling has answered.
const until = async (done: () => boolean) => {
  for (let i = 0; i < 200 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.ok(done(), 'in time');
};

type Handler = (ev: any, ctx: any) => unknown;

function load() {
  const handlers = new Map<string, Handler>();
  extension({ on: (name: string, fn: Handler) => handlers.set(name, fn), sendUserMessage: () => {} } as any);
  const ctx = (mode: string, id: string) => ({ mode, isIdle: () => true, sessionManager: { getSessionId: () => id } });
  return { emit: (name: string, ev: object, c: object) => handlers.get(name)!(ev, c), ctx };
}

test('a print run gets no resident', async () => {
  const { emit, ctx } = load();
  await emit('session_start', { reason: 'startup' }, ctx('print', 'pi-print'));
  assert.equal(calls().filter((c) => c[1] === 'ensure').length, 0);
});

test('an interactive session binds a resident and shows the settled reply', async () => {
  const { emit, ctx } = load();
  const c = ctx('tui', 'pi-tui');
  assert.equal(await emit('session_start', { reason: 'startup' }, c), undefined);
  await until(() => calls().some((x) => x[1] === 'ensure'));
  const ensure = calls().find((x) => x[1] === 'ensure');
  assert.equal(ensure[ensure.indexOf('--namespace') + 1], 'pi');
  assert.equal(ensure[ensure.indexOf('--key') + 1], 'pi-tui');
  await emit(
    'agent_end',
    {
      messages: [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
      ],
    },
    c,
  );
  await emit('agent_settled', { aborted: false }, c);
  await until(() => calls().some((x) => x[0] === 'message'));
  const send = calls().find((x) => x[0] === 'message');
  assert.equal(send[send.indexOf('--text') + 1], 'Done.');
  await emit('session_shutdown', { reason: 'quit' }, c);
});

test('each assistant message shows as it ends, and the reply is not repeated', async () => {
  const { emit, ctx } = load();
  const c = ctx('tui', 'pi-messages');
  await emit('session_start', { reason: 'startup' }, c);
  const before = calls().length;
  const text = (t: string) => ({ role: 'assistant', content: [{ type: 'text', text: t }] });
  await emit('message_end', { message: { role: 'user', content: 'go' } }, c);
  await emit('message_end', { message: text('Reading the config first.') }, c);
  await emit('message_end', { message: text('All set.') }, c);
  await emit('agent_end', { messages: [text('Reading the config first.'), text('All set.')] }, c);
  await emit('agent_settled', { aborted: false }, c);
  const sentNow = () =>
    calls()
      .slice(before)
      .filter((x) => x[0] === 'message')
      .map((x) => x[x.indexOf('--text') + 1]);
  await until(() => sentNow().length >= 2);
  await new Promise((resolve) => setTimeout(resolve, 200));
  const sent = sentNow();
  assert.deepEqual(sent, ['Reading the config first.', 'All set.']);
  await emit('session_shutdown', { reason: 'quit' }, c);
  const stow = calls()
    .slice(before)
    .find((x) => x[0] === 'resident' && x[1] === 'stow');
  assert.ok(stow, 'session_shutdown(quit) stows resident');
  assert.equal(stow[stow.indexOf('--to') + 1], 'client:pi/pi-messages');
});

test('session_shutdown keeps the resident on /reload and when stowOnExit is off', async () => {
  const { emit, ctx } = load();
  const cReload = ctx('tui', 'pi-reload');
  await emit('session_start', { reason: 'startup' }, cReload);
  await until(() => calls().some((x) => x[1] === 'ensure' && x.includes('pi-reload')));
  const beforeReload = calls().length;
  await emit('session_shutdown', { reason: 'reload' }, cReload);
  assert.equal(
    calls()
      .slice(beforeReload)
      .some((x) => x[0] === 'resident' && x[1] === 'stow'),
    false,
    'reload must keep the resident on desk',
  );

  process.env.PIXLING_PROXY_STOW_ON_EXIT = '0';
  try {
    const cOff = ctx('tui', 'pi-no-stow');
    await emit('session_start', { reason: 'startup' }, cOff);
    await until(() => calls().some((x) => x[1] === 'ensure' && x.includes('pi-no-stow')));
    const beforeOff = calls().length;
    await emit('session_shutdown', { reason: 'quit' }, cOff);
    assert.equal(
      calls()
        .slice(beforeOff)
        .some((x) => x[0] === 'resident' && x[1] === 'stow'),
      false,
      'stowOnExit=false keeps resident on desk',
    );
  } finally {
    delete process.env.PIXLING_PROXY_STOW_ON_EXIT;
  }
});

test('idle timeout does not stow, but a later session_shutdown still stows', async () => {
  process.env.PIXLING_PROXY_IDLE_CLOSE_MS = '1500';
  process.env.PIXLING_PROXY_RECEIVE = '1';
  try {
    const { emit, ctx } = load();
    const c = ctx('tui', 'pi-idle-then-quit');
    await emit('session_start', { reason: 'startup' }, c);
    await until(() => calls().some((x) => x[1] === 'ensure' && x.includes('pi-idle-then-quit')));
    const beforeIdle = calls().length;
    await until(() => entry('pi-idle-then-quit')?.receive === true);
    await until(() => entry('pi-idle-then-quit')?.receive === false);
    assert.equal(entry('pi-idle-then-quit')?.stowOnExit, true);
    assert.equal(entry('pi-idle-then-quit')?.hostPid, process.pid);
    assert.equal(
      calls()
        .slice(beforeIdle)
        .some((x) => x[0] === 'resident' && x[1] === 'stow'),
      false,
      'idle close must not stow the resident',
    );
    await emit('session_shutdown', { reason: 'quit' }, c);
    assert.ok(
      calls()
        .slice(beforeIdle)
        .some((x) => x[0] === 'resident' && x[1] === 'stow' && x.includes('client:pi/pi-idle-then-quit')),
      'subsequent quit still stows an idle-closed session',
    );
    assert.equal(entry('pi-idle-then-quit'), undefined);
  } finally {
    delete process.env.PIXLING_PROXY_IDLE_CLOSE_MS;
    process.env.PIXLING_PROXY_RECEIVE = '0';
  }
});

test('reload releases the idle watch without stowing', async () => {
  process.env.PIXLING_PROXY_IDLE_CLOSE_MS = '1500';
  process.env.PIXLING_PROXY_RECEIVE = '1';
  try {
    const { emit, ctx } = load();
    const id = 'pi-idle-reload';
    const c = ctx('tui', id);
    await emit('session_start', { reason: 'startup' }, c);
    await until(() => entry(id)?.receive === true);
    await until(() => entry(id)?.receive === false);
    await emit('session_shutdown', { reason: 'reload' }, c);
    assert.equal(entry(id), undefined);
    assert.equal(
      calls().some((x) => x[1] === 'stow' && x.includes(`client:pi/${id}`)),
      false,
    );
  } finally {
    delete process.env.PIXLING_PROXY_IDLE_CLOSE_MS;
    process.env.PIXLING_PROXY_RECEIVE = '0';
  }
});

test('a late shutdown cannot stow or remove the replacement listener for the same session', async () => {
  const old = load();
  const next = load();
  const id = 'pi-overlapping-reload';
  const c = old.ctx('tui', id);
  await old.emit('session_start', { reason: 'startup' }, c);
  await until(() => !!entry(id)?.ownerId);
  const first = entry(id)!.ownerId;
  await next.emit('session_start', { reason: 'reload' }, c);
  await until(() => !!entry(id)?.ownerId && entry(id)?.ownerId !== first);
  const replacement = entry(id)!.ownerId;
  await old.emit('session_shutdown', { reason: 'quit' }, c);
  assert.equal(
    calls().some((x) => x[1] === 'stow' && x.includes(`client:pi/${id}`)),
    false,
  );
  assert.equal(entry(id)?.ownerId, replacement);
  await next.emit('session_shutdown', { reason: 'quit' }, c);
  assert.equal(entry(id), undefined);
});

test('resuming with auto-stow off takes over the previous listener', async () => {
  const old = load();
  const next = load();
  const id = 'pi-resume-no-stow';
  const c = old.ctx('tui', id);
  await old.emit('session_start', { reason: 'startup' }, c);
  await until(() => !!entry(id)?.ownerId);
  const first = entry(id)!.ownerId;
  process.env.PIXLING_PROXY_RECEIVE = '1';
  process.env.PIXLING_PROXY_STOW_ON_EXIT = '0';
  try {
    await next.emit('session_start', { reason: 'resume' }, c);
    await until(() => calls().filter((x) => x[1] === 'ensure' && x.includes(id)).length === 2);
    await old.emit('session_shutdown', { reason: 'quit' }, c);
    await until(() => entry(id)?.receive === true);
    assert.notEqual(entry(id)?.ownerId, first);
    assert.equal(entry(id)?.stowOnExit, false);
    await next.emit('session_shutdown', { reason: 'quit' }, c);
    assert.equal(entry(id), undefined);
    assert.ok(!calls().some((x) => x[1] === 'stow' && x.includes(`client:pi/${id}`)));
  } finally {
    process.env.PIXLING_PROXY_RECEIVE = '0';
    delete process.env.PIXLING_PROXY_STOW_ON_EXIT;
  }
});

for (const [operation, reason] of [
  ['resident.ensure', 'quit'],
  ['resident.ensure', 'reload'],
  ['message.send', 'quit'],
] as const) {
  test(`${reason} has one two-second budget even with ${operation} pending`, async () => {
    const { emit, ctx } = load();
    const id = `pi-slow-${operation}-${reason}`;
    const c = ctx('tui', id);
    const cli = process.env.PIXLING_CLI!;
    const slow = path.join(dir, `${id}.mjs`);
    // Hold just this reply in the fake CLI, after it has logged the request.
    fs.writeFileSync(
      slow,
      `#!/usr/bin/env node
import ${JSON.stringify(pathToFileURL(cli).href)};
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (line) => {
  if (JSON.parse(line).operation === '${operation}') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3200);
  return write(line);
};
`,
      { mode: 0o755 },
    );
    process.env.PIXLING_CLI = slow;
    try {
      await emit('session_start', { reason: 'startup' }, c);
      await emit('message_end', { message: { role: 'assistant', content: id } }, c);
      await until(() => calls().some((x) => x[1] === operation.split('.')[1] && x.includes(id)));
      const start = performance.now();
      await emit('session_shutdown', { reason }, c);
      const elapsed = performance.now() - start;
      assert.ok(elapsed < 2400, `pi waited ${elapsed} ms`);
    } finally {
      process.env.PIXLING_CLI = cli;
    }
    if (reason === 'quit') {
      await until(() => entry(id)?.retryAt !== undefined);
      assert.equal(entry(id)?.receive, false);
    } else {
      await emit('session_start', { reason: 'reload' }, c);
      await until(() => !!entry(id)?.ownerId);
      const replacement = entry(id)!.ownerId;
      await new Promise((resolve) => setTimeout(resolve, 1500));
      assert.equal(entry(id)?.ownerId, replacement);
      await emit('session_shutdown', { reason: 'quit' }, c);
      assert.equal(entry(id), undefined);
    }
  }, 10_000);
}
