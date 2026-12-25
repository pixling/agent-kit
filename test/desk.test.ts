// The Desk against the CLI: one that cannot be started must say why in the log line,
// `resident describe` is read into the resident's traits, and unary calls run over one
// persistent `pixling rpc` worker.
import { assert, it } from '@effect/vitest';
import { Effect, Layer } from 'effect';
import { NodeServices } from '@effect/platform-node';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EMOJI } from '../src/extensions/emote/during.ts';
import {
  glowStylesFor,
  lifted,
  lit,
  MOOD_EMOJI,
  MOODS,
  NO_TRAITS,
  ownMotion,
  variantsFor,
  weighted,
  withoutMotion,
} from '../src/extensions/emote/reactions.ts';
import { DEFAULT_SPEAK, Desk } from '../src/pixling/Desk.ts';
import { takeRefused } from './contract/refused.ts';
import { refusalOf } from './contract/validate.mjs';

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-pixling.mjs');

const withFakeDesk = <A, E>(scenarioDoc: Record<string, unknown>, run: (rpcLog: string) => Effect.Effect<A, E, Desk>) =>
  Effect.gen(function* () {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pixling-desk-test-'));
    const scenario = path.join(dir, 'scenario.json');
    const rpcLog = path.join(dir, 'rpc.jsonl');
    fs.writeFileSync(scenario, JSON.stringify(scenarioDoc));
    const saved = {
      cli: process.env.PIXLING_CLI,
      log: process.env.FAKE_LOG,
      rpcLog: process.env.FAKE_RPC_LOG,
      scenario: process.env.FAKE_SCENARIO,
    };
    const restore = (name: string, value: string | undefined) =>
      value === undefined ? delete process.env[name] : (process.env[name] = value);
    return yield* Effect.gen(function* () {
      process.env.PIXLING_CLI = FAKE;
      process.env.FAKE_LOG = path.join(dir, 'calls.jsonl');
      process.env.FAKE_RPC_LOG = rpcLog;
      process.env.FAKE_SCENARIO = scenario;
      return yield* run(rpcLog);
    }).pipe(
      Effect.provide(Desk.layer.pipe(Layer.provide(NodeServices.layer))),
      Effect.ensuring(
        Effect.sync(() => {
          restore('PIXLING_CLI', saved.cli);
          restore('FAKE_LOG', saved.log);
          restore('FAKE_RPC_LOG', saved.rpcLog);
          restore('FAKE_SCENARIO', saved.scenario);
        }),
      ),
    );
  });

const readRpcLog = (file: string) =>
  fs.existsSync(file)
    ? fs
        .readFileSync(file, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];

it.live('a CLI that cannot be started names the error and the path tried', () => {
  const missing = '/nonexistent/pixling-stale-override';
  const before = process.env.PIXLING_CLI;
  process.env.PIXLING_CLI = missing;
  return Effect.gen(function* () {
    const desk = yield* Desk;
    const error = yield* desk.residents().pipe(Effect.flip);
    assert.strictEqual(error.reason, 'unreachable');
    assert.strictEqual(error.summary, `unreachable ENOENT cli=${missing}`);
  }).pipe(
    Effect.provide(Desk.layer.pipe(Layer.provide(NodeServices.layer))),
    Effect.ensuring(
      Effect.sync(() => (before === undefined ? delete process.env.PIXLING_CLI : (process.env.PIXLING_CLI = before))),
    ),
  );
});

const describing = (describe: unknown) =>
  withFakeDesk({ 'resident describe': describe }, () =>
    Effect.gen(function* () {
      const desk = yield* Desk;
      return yield* desk.traits('client:t/k');
    }),
  );

const IDLE = { id: 'idle', name: '', motion: '' };
// A desk that says nothing more: in view, no question, no states.
const PLAIN = { speak: DEFAULT_SPEAK, clips: [], inView: true, questionOpen: false, statuses: [] };

const withSpeak = (effective: unknown) => ({
  exit: 0,
  result: {
    settings: { hooks: { speak: { value: effective, effective, layer: 'resident' } } },
    sequence: { animations: [{ id: 'idle' }] },
  },
});

it.live('reads each kind of speak hook from describe', () =>
  Effect.gen(function* () {
    for (const effective of ['none', { builtin: 'settle' }, { motion: 'wave' }, { sequence: 'hello' }] as const) {
      const traits = yield* describing(withSpeak(effective));
      assert.deepStrictEqual(traits, { ...PLAIN, speak: effective, clips: [IDLE] });
    }
  }),
);

it.live('pokes when describe has no hooks, or a kind this proxy does not know', () =>
  Effect.gen(function* () {
    assert.deepStrictEqual(yield* describing({ exit: 0, result: { settings: {} } }), PLAIN);
    assert.deepStrictEqual(yield* describing(withSpeak({ dance: 'x' })), { ...PLAIN, clips: [IDLE] });
  }),
);

it.live('reads what stands in the way of a reaction, and what the resident offers', () =>
  Effect.gen(function* () {
    const described = (resident: object, more: object = {}) => describing({ exit: 0, result: { resident, ...more } });
    assert.isFalse((yield* described({ visibility: 'otherDesktop' })).inView);
    assert.isTrue((yield* described({ visibility: 'visible' })).inView);
    assert.isTrue((yield* described({ conversation: { questionsPending: 1 } })).questionOpen);
    assert.isTrue((yield* described({ conversation: { questionPresented: true } })).questionOpen);
    assert.isFalse((yield* described({ conversation: { questionsPending: 0 } })).questionOpen);
    const offers = yield* described(
      {},
      {
        options: { statuses: [{ name: 'working', hold: { animation: 'm2' } }] },
        sequence: { animations: [{ id: 'm2', name: 'ダンス', motion: 'sways' }] },
      },
    );
    assert.deepStrictEqual(offers.statuses, ['working']);
    assert.deepStrictEqual(offers.clips, [{ id: 'm2', name: 'ダンス', motion: 'sways' }]);
  }),
);

it.live('reuses one pixling rpc worker across calls and keeps message text out of argv', () =>
  withFakeDesk(
    {
      'resident ensure': { exit: 0, result: { state: 'onDesk' } },
      'message send': { exit: 0, result: { receipts: [{ outcome: 'spoke' }] } },
      'sequence start': { exit: 0, result: { runID: 'r1' } },
    },
    (rpcLog) =>
      Effect.gen(function* () {
        const desk = yield* Desk;
        yield* desk.ensure({ namespace: 'test', key: 'k1' }, { assetID: 'No.1', name: 'A' });
        yield* desk.send({ to: 'client:test/k1', author: 'Bot', text: '- secret bullet line' });
        yield* desk.sequence({ to: 'client:test/k1', steps: [{ kind: 'action', action: 'poke' }] });
        const records = readRpcLog(rpcLog);
        assert.strictEqual(records.length, 3);
        // All three calls ran on the same persistent worker process.
        assert.strictEqual(new Set(records.map((r) => r.pid)).size, 1);
        // Payloads traveled over stdin JSON, never in argv.
        assert.isFalse(records.some((r) => r.argv.join(' ').includes('secret bullet')));
        assert.strictEqual(records[2].req.op, 'sequence.start');
        assert.isString(records[2].req.args.requestID);
      }),
  ),
);

it.live('a resident whose session ended rests: it is never put away for good', () =>
  withFakeDesk(
    { 'resident stow': { exit: 0, result: { stowed: { selector: 'No.1#1' }, remainingOnDesk: 0 } } },
    (rpcLog) =>
      Effect.gen(function* () {
        const desk = yield* Desk;
        yield* desk.rest('client:test/k1');
        const records = readRpcLog(rpcLog);
        assert.strictEqual(records.length, 1);
        assert.strictEqual(records[0].req.op, 'resident.stow');
        assert.deepStrictEqual(records[0].req.args, { to: 'client:test/k1', rest: true });
      }),
  ),
);

it.live('looks whether a resident is on the desk without asking to have it', () =>
  withFakeDesk(
    {
      'resident describe': [
        { result: {} },
        { error: { code: 'targetNotFound' } },
        { error: { code: 'unavailable', detail: 'restarting' } },
      ],
    },
    (rpcLog) =>
      Effect.gen(function* () {
        const desk = yield* Desk;
        assert.isTrue(yield* desk.isOnDesk('client:test/k1'));
        assert.isFalse(yield* desk.isOnDesk('client:test/k1'));
        assert.strictEqual((yield* desk.isOnDesk('client:test/k1').pipe(Effect.flip)).code, 'unavailable');
        assert.deepStrictEqual(
          readRpcLog(rpcLog).map((r) => r.req.op),
          ['resident.describe', 'resident.describe', 'resident.describe'],
        );
      }),
  ),
);

it.live('a CLI without rpc fails the call, and the log says to update Pixling', () =>
  withFakeDesk({ rpc: { exit: 64 } }, () =>
    Effect.gen(function* () {
      const desk = yield* Desk;
      const error = yield* desk.send({ to: 'client:t/k', author: 'Bot', text: '- hello' }).pipe(Effect.flip);
      assert.strictEqual(error.reason, 'unsupported');
      assert.strictEqual(error.summary, `unsupported (this pixling has no rpc: update Pixling) cli=${FAKE}`);
      // Nothing else was tried.
      assert.deepStrictEqual(readRpcLog(process.env.FAKE_LOG!), []);
    }),
  ),
);

it.live(
  'the app takes every built-in reaction, on a resident with clips of its own or none',
  () =>
    withFakeDesk({}, () =>
      Effect.gen(function* () {
        const desk = yield* Desk;
        const to = 'client:t/k';
        const runs = new Map<string, ReadonlyArray<unknown>>();
        for (const mood of MOODS) {
          for (const traits of [NO_TRAITS, { pleased: 'dance', downcast: 'droop' }]) {
            for (const [at, variant] of variantsFor(mood, traits).entries()) {
              for (const style of glowStylesFor(mood)) {
                for (const weight of ['light', 'normal', 'heavy'] as const) {
                  const name = [mood, traits.pleased ? 'clips' : 'plain', at, style, weight].join(' ');
                  const steps = weighted(mood, lit(variant, style), weight);
                  runs.set(name, steps);
                  runs.set(`${name} on the floor`, lifted(steps, 40));
                  runs.set(`${name} without motion`, withoutMotion(steps));
                }
              }
            }
          }
        }
        assert.isAbove(runs.size, 1000);
        const refused: string[] = [];
        yield* Effect.forEach(
          runs,
          ([name, steps]) =>
            desk
              .sequence({ to, steps })
              .pipe(Effect.catch((error) => Effect.sync(() => refused.push(`${name}: ${error.mismatchWords}`)))),
          { concurrency: 16, discard: true },
        );
        assert.deepStrictEqual(refused, []);
        for (const text of Object.values(MOOD_EMOJI)) if (text) yield* desk.emote({ to, text, count: 2 });
        for (const text of Object.values(EMOJI)) yield* desk.emote({ to, text });
        for (const speak of [DEFAULT_SPEAK, { motion: 'wave' }, { sequence: 'hello' }]) {
          yield* desk.sequence({ to, ...ownMotion(speak)! });
        }
      }),
    ),
  30_000,
);

it.live('a request the app would refuse is refused, and noted for the test to fail on', () =>
  withFakeDesk({}, () =>
    Effect.gen(function* () {
      const desk = yield* Desk;
      const refusal = (steps: ReadonlyArray<unknown>) => desk.sequence({ to: 'client:t/k', steps }).pipe(Effect.flip);
      const cut = { kind: 'cut', holdMs: 300, easing: 'smooth' };
      const error = yield* refusal([cut, { kind: 'repeat', times: 2, steps: [{ ...cut, turn: 'left' }] }]);
      assert.deepStrictEqual([error.reason, error.code], ['refused', 'invalidArguments']);
      const [noted, ...more] = takeRefused().map((line) => JSON.parse(line));
      assert.deepStrictEqual([noted.op, noted.field, more], ['sequence.start', 'steps[1].steps[0].turn', []]);
    }),
  ),
);

it('holds the texts of a message and a question to the limits the app states in words', () => {
  const to = 'client:t/k';
  const message = { to, text: 'x', author: 'Bot' };
  const choices = [
    { id: 'a', label: 'Yes' },
    { id: 'b', label: 'No' },
  ];
  const question = { to, question: 'Ok?', choices, author: 'Bot' };
  const field = (operation: string, args: object) => refusalOf(operation, args)?.field;
  // One character to the user, eleven to JavaScript.
  const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}';
  for (const args of [
    message,
    { to, text: 'x'.repeat(4_000) },
    { ...message, author: family.repeat(32) },
    { ...message, author: 'x'.repeat(32) },
  ]) {
    assert.isNull(refusalOf('message.send', args));
  }
  assert.isNull(refusalOf('question.ask', { ...question, question: 'x'.repeat(120), detail: 'x'.repeat(4_000) }));
  for (const author of ['', ' ', 'a\nb', 'x'.repeat(33), family.repeat(33)]) {
    assert.strictEqual(field('message.send', { ...message, author }), 'author');
    assert.strictEqual(field('question.ask', { ...question, author }), 'author');
  }
  for (const text of ['', ' \n', 'x'.repeat(4_001)]) {
    assert.strictEqual(field('message.send', { ...message, text }), 'text');
    assert.strictEqual(field('question.ask', { ...question, detail: text }), 'detail');
  }
  for (const text of ['', 'x'.repeat(121)]) {
    assert.strictEqual(field('question.ask', { ...question, question: text }), 'question');
  }
  for (const label of ['', 'x'.repeat(33)]) {
    const args = { ...question, choices: [choices[0], { id: 'b', label }] };
    assert.strictEqual(field('question.ask', args), 'choices[1].label');
    assert.strictEqual(field('question.ask', { ...question, freeText: { id: 'f', label } }), 'freeText.label');
  }
});
