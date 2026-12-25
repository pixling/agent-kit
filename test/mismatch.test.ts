// A desk that refuses a request as malformed: the user hears of it once, on the session's
// own resident, and the log says what was wrong. The refusals are scripted; what the app
// really refuses is the contract's business (test/contract).
import { assert, it } from '@effect/vitest';
import { Effect, Layer } from 'effect';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach } from 'vite-plus/test';
import { type Feature, strings } from '../src/core/text.ts';
import { Desk } from '../src/pixling/Desk.ts';
import { ProxyBase } from '../src/runtimes/base.ts';
import { sessionFiles } from '../src/runtimes/SessionFiles.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FAKE = path.join(root, 'test/fake-pixling.mjs');
const REFUSED = {
  error: { code: 'invalidArguments', field: 'schemaVersion', problem: 'schemaVersion must be 3', hint: 'fix it' },
};
const SPOKE = { result: { receipts: [{ outcome: 'spoke' }] } };

const saved = { ...process.env };
let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pixling-mismatch-'));
  Object.assign(process.env, {
    PIXLING_CLI: FAKE,
    FAKE_LOG: path.join(dir, 'calls.jsonl'),
    FAKE_SCENARIO: path.join(dir, 'scenario.json'),
    XDG_CACHE_HOME: path.join(dir, 'cache'),
    XDG_CONFIG_HOME: path.join(dir, 'config'),
    PIXLING_PROXY_DEBUG: path.join(dir, 'proxy.log'),
    PIXLING_PROXY_LANGUAGE: 'en',
  });
});
afterEach(() => {
  process.env = { ...saved };
});

const read = (name: string) => {
  const file = path.join(dir, name);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
};
const script = (scenario: object) => fs.writeFileSync(path.join(dir, 'scenario.json'), JSON.stringify(scenario));
// Every message sent: whom to, and what it says.
const said = () =>
  read('calls.jsonl')
    .split('\n')
    .filter(Boolean)
    .map((line): string[] => JSON.parse(line))
    .filter((call) => call[0] === 'message')
    .map((call) => [call[call.indexOf('--to') + 1], call[call.indexOf('--text') + 1]]);

// One session in a proxy of its own, as a hook process is: closed when `use` is done.
const session = (key: string, use: (desk: Desk['Service']) => Effect.Effect<unknown, unknown>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const context = yield* Layer.build(
        Layer.merge(ProxyBase, sessionFiles({ namespace: 'test', key, author: 'Bot' })),
      );
      yield* Desk.pipe(Effect.flatMap(use), Effect.ignore, Effect.provide(context));
    }),
  );
const plays = (desk: Desk['Service']) =>
  desk.sequence({ to: 'client:test/any', steps: [{ kind: 'action', action: 'poke' }] });

it.live('is said once for an operation, whichever session meets it, and again for another', () =>
  Effect.gen(function* () {
    script({ 'sequence start': REFUSED, 'inbox watch': REFUSED, 'message send': SPOKE });
    yield* session('one', (desk) => plays(desk).pipe(Effect.ignore, Effect.andThen(plays(desk))));
    yield* session('two', plays);
    const reactions = ['client:test/one', strings('en').mismatch('reactions')];
    assert.deepStrictEqual(said(), [reactions]);
    yield* session('two', (desk) => desk.unread({ namespace: 'test', key: 'two' }));
    assert.deepStrictEqual(said(), [reactions, ['client:test/two', strings('en').mismatch('inbox')]]);
    assert.strictEqual(
      read('proxy.log').match(/desk sequence.start refused invalidArguments schemaVersion: schemaVersion must be 3$/gm)
        ?.length,
      3,
    );
  }),
);

it.live('two sessions that meet it together say it once', () =>
  Effect.gen(function* () {
    script({ 'sequence start': REFUSED, 'message send': SPOKE });
    yield* Effect.all([session('one', plays), session('two', plays), session('three', plays)], {
      concurrency: 'unbounded',
    });
    assert.strictEqual(said().length, 1);
  }),
);

it.live('counts as said only once it reached the user', () =>
  Effect.gen(function* () {
    script({ 'sequence start': REFUSED, 'message send': { error: { code: 'targetNotFound' } } });
    yield* session('one', plays);
    const memory = path.join(dir, 'cache/pixling-proxy/.desk');
    const memos = () => fs.readdirSync(memory).filter((name) => name.startsWith('memo-'));
    assert.deepStrictEqual(memos(), []);
    // Not at every refusal, though: only once the claim lapsed.
    yield* session('one', plays);
    assert.strictEqual(said().length, 1);
    for (const claim of fs.readdirSync(path.join(memory, 'claimed'))) {
      fs.utimesSync(path.join(memory, 'claimed', claim), 0, 0);
    }
    script({ 'sequence start': REFUSED, 'message send': SPOKE });
    yield* session('one', plays);
    assert.strictEqual(said().length, 2);
    assert.strictEqual(memos().length, 1);
  }),
);

it.live('a refused message is only logged', () =>
  Effect.gen(function* () {
    script({ 'message send': REFUSED });
    yield* session('one', (desk) => desk.send({ to: 'client:test/one', author: 'Bot', text: 'my secret' }));
    assert.deepStrictEqual(said(), [['client:test/one', 'my secret']]);
    assert.match(read('proxy.log'), /desk message.send refused invalidArguments schemaVersion$/m);
    assert.notInclude(read('proxy.log'), 'secret');
  }),
);

it.live('a session refused its resident is only logged: there is none to say it', () =>
  Effect.gen(function* () {
    script({ 'resident ensure': REFUSED, 'message send': SPOKE });
    yield* session('one', (desk) => desk.ensure({ namespace: 'test', key: 'one' }));
    assert.deepStrictEqual(said(), []);
    assert.match(
      read('proxy.log'),
      /desk resident.ensure refused invalidArguments schemaVersion: schemaVersion must be 3$/m,
    );
  }),
);

it.live('a refusal that passes says nothing, and its words stay out of the log', () =>
  Effect.gen(function* () {
    script({ 'sequence start': { error: { code: 'rejected', detail: 'busy', problem: 'quotes my secret' } } });
    yield* session('one', plays);
    assert.deepStrictEqual(said(), []);
    assert.notInclude(read('proxy.log'), 'secret');
  }),
);

it.live('a desk slow to take the notice holds up neither the call nor the exit', () =>
  Effect.gen(function* () {
    script({ 'sequence start': REFUSED, 'message send': { ...SPOKE, delayMs: 10_000 } });
    let answered = 0;
    const started = performance.now();
    yield* session('one', (desk) =>
      plays(desk).pipe(Effect.ensuring(Effect.sync(() => (answered = performance.now() - started)))),
    );
    const exited = performance.now() - started - answered;
    // 400 ms for the notice, and up to a second to stop a CLI that is still at it.
    assert.isBelow(exited, 2_000);
    assert.strictEqual(said().length, 1);
  }),
);

it('says it in every language, for every feature', () => {
  for (const language of ['en', 'ja', 'zh-Hant', 'ko']) {
    const features: Feature[] = ['reactions', 'permission', 'inbox', 'stowing'];
    const texts = features.map((feature) => strings(language).mismatch(feature));
    assert.strictEqual(new Set(texts).size, features.length);
    for (const text of texts) {
      assert.match(text, /pixling-proxy.*Pixling/);
      assert.notInclude(text, 'undefined');
    }
  }
});

it('a hook says it on the resident, under the version of the plugin, and still answers', () => {
  script({
    'resident ensure': { result: { state: 'onDesk' } },
    'inbox watch': REFUSED,
    'message send': SPOKE,
  });
  const hook = (id: string) =>
    spawnSync(process.execPath, [path.join(root, 'plugins/pixling-proxy/scripts/hook.mjs'), 'claude-code', 'prompt'], {
      input: JSON.stringify({ session_id: id }),
      encoding: 'utf8',
      env: {
        ...process.env,
        PIXLING_PROXY_LANGUAGE: 'ja',
        PIXLING_PROXY_RECEIVE: '0',
        PIXLING_PROXY_STOW_ON_EXIT: '0',
        CLAUDE_PID: '',
        CLAUDE_CODE_ENTRYPOINT: 'cli',
        CLAUDE_CODE_SESSION_ATTENDED: '1',
      },
    });
  for (const id of ['first', 'second']) {
    const { status, stdout, stderr } = hook(id);
    assert.deepStrictEqual([status, stderr], [0, '']);
    assert.isObject(JSON.parse(stdout));
  }
  assert.deepStrictEqual(said(), [['client:claude-code/first', strings('ja').mismatch('inbox')]]);
  const { version } = JSON.parse(
    fs.readFileSync(path.join(root, 'plugins/pixling-proxy/.claude-plugin/plugin.json'), 'utf8'),
  );
  assert.isTrue(
    fs.existsSync(path.join(dir, 'cache/pixling-proxy/.desk', `memo-mismatch-${version}-inbox.watch.json`)),
  );
}, 20_000);
