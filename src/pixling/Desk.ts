// The anti-corruption layer towards Pixling: the only module that knows the CLI's
// commands, flags and JSON. Everything past it speaks in Desk's types.
//
// Every operation runs over one `pixling rpc` worker (RpcWorker.ts), started with the
// first call and scoped to this Desk layer. Only what holds the inbox open (`inbox wait`,
// `inbox receive`) has no rpc form, and is a process of its own.
import { randomUUID } from 'node:crypto';
import { NodeServices } from '@effect/platform-node';
import { Context, type Duration, Effect, Fiber, Layer, Option, Schema } from 'effect';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';
import { cliPath } from './cli.ts';
import { DeskError } from './DeskError.ts';
import { RpcWorker } from './RpcWorker.ts';

export interface Pair {
  readonly namespace: string;
  readonly key: string;
}

const maybe = <S extends Schema.Constraint>(schema: S) => Schema.optional(Schema.NullOr(schema));

// A state this proxy does not know fails to decode, rather than pass for "on the desk".
const Ensured = Schema.Struct({ state: Schema.Literals(['onDesk', 'stowed', 'unavailable']) });

// `appearing`: the binding exists, but the resident cannot be listed yet.
export type ResidentState = 'onDesk' | 'stowed' | 'appearing';

// One page of the zukan. Only `resident` entries can be bound (`object` ones cannot).
const ZukanPage = Schema.Struct({
  entries: Schema.Array(Schema.Struct({ id: Schema.String, kind: maybe(Schema.String) })),
  nextOffset: maybe(Schema.Number),
});
const ZUKAN_PAGE = 500;
const ZUKAN_MAX_PAGES = 20;

// What the resident does when a message arrives (its speak hook, as it takes effect):
// nothing, a built-in action (poke, settle, pass), one of its animations, or a sequence
// saved for its asset.
const SpeakHook = Schema.Union([
  Schema.Literal('none'),
  Schema.Struct({ builtin: Schema.String }),
  Schema.Struct({ motion: Schema.String }),
  Schema.Struct({ sequence: Schema.String }),
]);
export type SpeakHook = typeof SpeakHook.Type;
// A desk without hooks, or a hook this proxy does not know, pokes: the desk's default.
export const DEFAULT_SPEAK: SpeakHook = { builtin: 'poke' };
const decodeSpeak = Schema.decodeUnknownOption(SpeakHook);

const Described = Schema.Struct({
  resident: maybe(
    Schema.Struct({
      visibility: maybe(Schema.String),
      conversation: maybe(
        Schema.Struct({ questionsPending: maybe(Schema.Number), questionPresented: maybe(Schema.Boolean) }),
      ),
    }),
  ),
  // `effective` is decoded on its own, so a kind this proxy does not know keeps the clips.
  settings: maybe(
    Schema.Struct({
      hooks: maybe(Schema.Struct({ speak: maybe(Schema.Struct({ effective: maybe(Schema.Unknown) })) })),
    }),
  ),
  options: maybe(Schema.Struct({ statuses: maybe(Schema.Array(Schema.Struct({ name: Schema.String }))) })),
  sequence: maybe(
    Schema.Struct({
      animations: maybe(
        Schema.Array(Schema.Struct({ id: Schema.String, name: maybe(Schema.String), motion: maybe(Schema.String) })),
      ),
    }),
  ),
});

// One of the resident's clips: its id, and what its maker called it and wrote about it.
export interface Clip {
  readonly id: string;
  readonly name: string;
  readonly motion: string;
}

// What a reaction can borrow from the resident, and what stands in its way right now.
export interface Traits {
  // What it does when a message arrives (its speak hook).
  readonly speak: SpeakHook;
  // Its clips; the first is its usual motion.
  readonly clips: ReadonlyArray<Clip>;
  // False when no window shows it now (another desktop, hidden, off the screen). A
  // desk that does not say counts as in view.
  readonly inView: boolean;
  // A question waits on it for an answer: it takes no run until then.
  readonly questionOpen: boolean;
  // The state names its asset has a look for (`status define`).
  readonly statuses: ReadonlyArray<string>;
}
// `visibility` of a resident some window shows now.
const VISIBLE = 'visible';
const SavedList = Schema.Struct({ sequences: maybe(Schema.Array(Schema.Struct({ name: Schema.String }))) });

const Sent = Schema.Struct({
  receipts: maybe(Schema.Array(Schema.Struct({ outcome: maybe(Schema.String) }))),
});

const QuestionFields = {
  promptID: maybe(Schema.String),
  state: maybe(Schema.String),
  selectedChoiceID: maybe(Schema.String),
  enteredText: maybe(Schema.String),
};
const QuestionState = Schema.Struct(QuestionFields);
export type Question = typeof QuestionState.Type;

// `question ask` answers with the question itself or wrapped; `question result` wrapped.
const QuestionDoc = Schema.Struct({ ...QuestionFields, question: maybe(QuestionState) });

const Notice = Schema.Struct({ messageID: Schema.String, sequence: Schema.Number, kind: Schema.String });
export type Notice = typeof Notice.Type;
const Unread = Schema.Struct({ messages: maybe(Schema.Array(Notice)) });

const InboxEntry = Schema.Struct({
  sequence: maybe(Schema.Number),
  kind: Schema.String,
  text: maybe(Schema.String),
  answer: maybe(
    Schema.Struct({
      promptID: maybe(Schema.String),
      outcome: Schema.Literals(['answered', 'cancelled']),
      selectedChoiceID: maybe(Schema.String),
      selectedChoiceIDs: maybe(Schema.Array(Schema.String)),
      enteredText: maybe(Schema.String),
    }),
  ),
});
export type InboxEntry = typeof InboxEntry.Type;

// How one hold of the inbox ended.
//   closed:   the user put the resident away
//   invalid:  this proxy called the CLI wrongly, so trying again cannot help
//   notBound: the pair is not bound (yet)
//   retry:    anything else, such as Pixling restarting
export type HoldEnd = 'closed' | 'invalid' | 'notBound' | 'retry';

const HOLD_ENDS: Record<number, HoldEnd> = { 0: 'closed', 64: 'invalid', 5: 'notBound' };

// The desk no longer knows a question: its answer was handed over already, to a call
// or (when no call was waiting) to the resident's inbox, under the promptID.
export const GONE = 'gone' as const;
export type QuestionGone = typeof GONE;

const envelope = <S extends Schema.Constraint>(result: S) =>
  Schema.fromJsonString(
    Schema.Struct({
      ok: Schema.Boolean,
      result: Schema.optional(result),
      error: maybe(
        Schema.Struct({
          code: Schema.String,
          detail: Schema.optional(Schema.Unknown),
          // Words for a person, read only when they are text: a refusal must never fail
          // to decode over them, or its `code` would be lost.
          field: Schema.optional(Schema.Unknown),
          hint: Schema.optional(Schema.Unknown),
          problem: Schema.optional(Schema.Unknown),
          reason: Schema.optional(Schema.Unknown),
        }),
      ),
    }),
  );

// `--name=value`: a value starting with `-` would otherwise read as another flag.
const flag = (name: string, value: string | number) => `--${name}=${value}`;

const WAIT = 'inbox.wait';
const SEND = 'message.send';
const CALL_TIMEOUT: Duration.Input = '15 seconds';
// A CLI that ignores being asked to stop must not hold its caller, and so the host.
const FORCE_KILL_AFTER: Duration.Input = '1 second';
// How long closing the desk waits for a mismatch still being told: less than any host's
// hook timeout leaves past the event's budget (src/runtimes/hook/budgets.ts).
const MISMATCH_GRACE: Duration.Input = '400 millis';
// The CLI ends a wait itself; this only catches one that never comes back.
const WAIT_MARGIN_MS = 10_000;

const words = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);

const decodeEnvelope = <S extends Schema.Decoder<unknown>>(operation: string, line: string, result: S) =>
  Schema.decodeUnknownEffect(envelope(result))(line).pipe(
    Effect.mapError((cause) => new DeskError({ operation, reason: 'malformed', cause })),
    Effect.flatMap((doc) =>
      doc.ok && doc.result !== undefined
        ? Effect.succeed(doc.result)
        : Effect.fail(
            new DeskError({
              operation,
              reason: 'refused',
              code: doc.error?.code,
              detail: doc.error?.detail,
              field: words(doc.error?.field),
              problem: words(doc.error?.problem),
              explanation:
                [doc.error?.problem, doc.error?.reason, doc.error?.hint].filter(words).join('; ') || undefined,
            }),
          ),
    ),
  );

// Called when the desk refuses an operation as malformed (DeskError.mismatch), for whoever
// can tell the user. It runs on its own, so the call it is about never waits for it, with
// the caller's services in reach. Never called for a refused message: telling is one.
export const Mismatched = Context.Reference<(error: DeskError, desk: Desk['Service']) => Effect.Effect<void>>(
  'pixling-proxy/pixling/Mismatched',
  { defaultValue: () => () => Effect.void },
);

export class Desk extends Context.Service<
  Desk,
  {
    // Brings back a resident that rests since its session ended.
    // `initial`: settings for a resident this call creates (an existing one keeps its own).
    ensure(
      pair: Pair,
      resident?: { assetID: string; name: string; initial?: Record<string, unknown> | undefined },
    ): Effect.Effect<ResidentState, DeskError>;
    // The session of this resident ended: it leaves the desk, and the next `ensure` of its
    // pair brings the same one back. Only the person puts a resident away for good.
    rest(to: string): Effect.Effect<void, DeskError>;
    // Whether it is on the desk, without bringing it back if it is not (as `ensure` would).
    isOnDesk(to: string): Effect.Effect<boolean, DeskError>;
    // The ids of every resident in the zukan, in zukan order.
    residents(): Effect.Effect<ReadonlyArray<string>, DeskError>;
    // How each receipt went, for the log, and whether the resident was off the desk.
    // An empty `author` (a background process knows no name) is left out: the desk refuses it.
    send(message: {
      readonly to: string;
      readonly author: string;
      readonly text: string;
      // A retry with the same id and text is not shown twice.
      readonly requestID?: string | undefined;
      // The resident does not move for it.
      readonly still?: boolean | undefined;
    }): Effect.Effect<{ readonly outcomes: ReadonlyArray<string>; readonly offDesk: boolean }, DeskError>;
    // Starts a run of sequence steps on one resident (the CLI's JSON plan), without
    // waiting for it to end. The resident goes back to where it was afterwards.
    // `name`: a sequence saved for the resident's asset, instead of steps.
    sequence(
      run: { readonly to: string } & ({ readonly steps: ReadonlyArray<unknown> } | { readonly name: string }),
    ): Effect.Effect<void, DeskError>;
    // The names of the sequences saved for the resident's asset.
    savedSequences(to: string): Effect.Effect<ReadonlyArray<string>, DeskError>;
    traits(to: string): Effect.Effect<Traits, DeskError>;
    // Pops a short text or emoji over the resident's head, `count` copies at once.
    emote(pop: {
      readonly to: string;
      readonly text: string;
      readonly count?: number | undefined;
    }): Effect.Effect<void, DeskError>;
    // Gives the session's own resident a temporary state by name, or takes it away. A
    // name its asset has no look for is accepted and shows nothing.
    status(
      state: { readonly to: string } & ({ readonly name: string } | { readonly clear: true }),
    ): Effect.Effect<void, DeskError>;
    // Shows a question without waiting for its answer.
    ask(question: {
      readonly to: string;
      readonly author: string;
      readonly question: string;
      readonly detail: string;
      readonly choices: ReadonlyArray<{ readonly id: string; readonly label: string }>;
      readonly freeText: { readonly id: string; readonly label: string };
      // The resident's state while the card waits, by name.
      readonly status?: string | undefined;
    }): Effect.Effect<Question, DeskError>;
    // Waits up to `waitMs` and returns the question as it stands then.
    questionResult(promptID: string, waitMs: number): Effect.Effect<Question | QuestionGone, DeskError>;
    // Withdraws a question, and returns it as it stood: it may be answered by now.
    cancelQuestion(promptID: string): Effect.Effect<Question | QuestionGone, DeskError>;
    // What is unread, without reading it: reading marks it read.
    unread(pair: Pair): Effect.Effect<ReadonlyArray<Notice>, DeskError>;
    read(pair: Pair, messageID: string): Effect.Effect<InboxEntry, DeskError>;
    // Blocks until something past `since` arrives or `timeoutMs` passes; true when it arrived.
    wait(
      pair: Pair,
      options: { readonly since: number; readonly timeoutMs: number },
    ): Effect.Effect<boolean, DeskError>;
    // Holds the inbox open so the user can type to the resident, until this ends.
    hold(pair: Pair): Effect.Effect<HoldEnd, DeskError>;
  }
>()('pixling-proxy/pixling/Desk') {
  static readonly layer = Layer.effect(
    Desk,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const mismatched = yield* Mismatched;
      const telling = new Set<Fiber.Fiber<void>>();
      let worker: RpcWorker | null = null;

      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          yield* Effect.interruptible(Fiber.awaitAll(telling)).pipe(Effect.timeoutOption(MISMATCH_GRACE));
          yield* Fiber.interruptAll(telling);
          const current = worker;
          worker = null;
          if (current) yield* current.close();
        }),
      );

      const getWorker = (bin: string): RpcWorker => {
        if (worker && worker.bin === bin && !worker.closed) return worker;
        if (worker) void Effect.runPromise(worker.close());
        worker = new RpcWorker(bin, (exited) => {
          if (worker === exited) worker = null;
        });
        return worker;
      };

      const answered = <S extends Schema.Decoder<unknown>>(operation: string, line: string, result: S) =>
        decodeEnvelope(operation, line, result).pipe(
          Effect.tapError((error) =>
            Effect.gen(function* () {
              if (!error.mismatch) return;
              yield* Effect.logInfo(`desk ${operation} ${error.summary} ${error.mismatchWords}`);
              if (operation === SEND) return;
              const fiber = yield* Effect.forkDetach(mismatched(error, desk).pipe(Effect.ignoreCause));
              telling.add(fiber);
              fiber.addObserver(() => telling.delete(fiber));
            }),
          ),
        );

      // The CLI is looked up each time: a long-lived host may outlive an install.
      const call = <S extends Schema.Decoder<unknown>>(
        operation: string,
        payload: Record<string, unknown>,
        result: S,
        timeout: Duration.Input = CALL_TIMEOUT,
      ): Effect.Effect<S['Type'], DeskError> =>
        Effect.suspend(() => {
          const current = getWorker(cliPath());
          return current.request(operation, payload).pipe(
            Effect.timeoutOrElse({
              duration: timeout,
              orElse: () =>
                (current.hasAnswered ? Effect.void : current.close(true)).pipe(
                  Effect.andThen(Effect.fail(new DeskError({ operation, reason: 'timedOut' }))),
                ),
            }),
            Effect.flatMap((line) => answered(operation, line, result)),
          );
        });

      const inbox = ({ namespace, key }: Pair) => [flag('namespace', namespace), flag('key', key)];

      const desk: Desk['Service'] = Desk.of({
        ensure: (pair, resident) =>
          call(
            'resident.ensure',
            {
              namespace: pair.namespace,
              key: pair.key,
              ...(resident ? { assetID: resident.assetID, name: resident.name } : {}),
              ...(resident?.initial ? { initial: { settings: resident.initial } } : {}),
            },
            Ensured,
          ).pipe(Effect.map(({ state }) => (state === 'unavailable' ? 'appearing' : state))),
        rest: (to) => call('resident.stow', { to, rest: true }, Schema.Unknown).pipe(Effect.asVoid),
        isOnDesk: (to) =>
          call('resident.describe', { to }, Schema.Unknown).pipe(
            Effect.as(true),
            Effect.catchIf(
              (error) => error.offDesk,
              () => Effect.succeed(false),
            ),
          ),
        residents: () =>
          Effect.gen(function* () {
            const ids: string[] = [];
            let offset: number | null | undefined = 0;
            for (let page = 0; page < ZUKAN_MAX_PAGES && offset != null; page++) {
              const doc: typeof ZukanPage.Type = yield* call('zukan.list', { limit: ZUKAN_PAGE, offset }, ZukanPage);
              for (const entry of doc.entries) if ((entry.kind ?? 'resident') === 'resident') ids.push(entry.id);
              offset = doc.entries.length ? doc.nextOffset : null;
            }
            return ids;
          }),
        send: ({ to, author, text, requestID, still }) =>
          call(
            SEND,
            {
              to,
              ...(author ? { author } : {}),
              text,
              ...(requestID ? { requestID } : {}),
              ...(still ? { action: 'none' } : {}),
            },
            Sent,
          ).pipe(
            Effect.map((sent) => {
              const outcomes = (sent.receipts ?? []).flatMap((receipt) => receipt.outcome ?? []);
              return { outcomes, offDesk: outcomes.includes('notOnDesk') };
            }),
          ),
        sequence: (run) =>
          call(
            'sequence.start',
            {
              schemaVersion: 2,
              requestID: `proxy-${randomUUID()}`,
              to: run.to,
              ...('steps' in run ? { steps: run.steps } : { name: run.name }),
            },
            Schema.Unknown,
          ).pipe(Effect.asVoid),
        savedSequences: (to) =>
          call('sequence.list', { to }, SavedList).pipe(
            Effect.map(({ sequences }) => (sequences ?? []).map(({ name }) => name)),
          ),
        traits: (to) =>
          call('resident.describe', { to }, Described).pipe(
            Effect.map(({ resident, settings, options, sequence }) => ({
              speak: Option.getOrElse(decodeSpeak(settings?.hooks?.speak?.effective), () => DEFAULT_SPEAK),
              clips: (sequence?.animations ?? []).map(({ id, name, motion }) => ({
                id,
                name: name ?? '',
                motion: motion ?? '',
              })),
              inView: (resident?.visibility ?? VISIBLE) === VISIBLE,
              questionOpen:
                (resident?.conversation?.questionsPending ?? 0) > 0 || !!resident?.conversation?.questionPresented,
              statuses: (options?.statuses ?? []).map(({ name }) => name),
            })),
          ),
        emote: ({ to, text, count }) =>
          call('resident.emote', { to, text, ...(count ? { count } : {}) }, Schema.Unknown).pipe(Effect.asVoid),
        status: (state) =>
          call(
            'resident.status',
            { to: state.to, ...('name' in state ? { name: state.name } : { clear: true }) },
            Schema.Unknown,
          ).pipe(Effect.asVoid),
        ask: ({ to, author, question, detail, choices, freeText, status }) =>
          call(
            'question.ask',
            {
              to,
              ...(author ? { author } : {}),
              question,
              detail,
              choices: choices.map(({ id, label }) => ({ id, label })),
              freeText: { id: freeText.id, label: freeText.label },
              ...(status ? { status } : {}),
              waitMs: 0,
            },
            QuestionDoc,
          ).pipe(Effect.map((doc) => doc.question ?? doc)),
        questionResult: (promptID, waitMs) =>
          call('question.result', { promptID, waitMs }, QuestionDoc, waitMs + WAIT_MARGIN_MS).pipe(
            Effect.map((doc) => doc.question ?? GONE),
          ),
        cancelQuestion: (promptID) =>
          call('question.cancel', { promptID }, QuestionDoc).pipe(
            Effect.map((doc) => doc.question ?? GONE),
            // Already answered, or withdrawn elsewhere.
            Effect.catchIf(
              (error) => error.reason === 'refused',
              () => Effect.succeed(GONE),
            ),
          ),
        unread: (pair) =>
          call('inbox.watch', { namespace: pair.namespace, key: pair.key, waitMs: 0 }, Unread).pipe(
            Effect.map((unread) => unread.messages ?? []),
          ),
        read: (pair, messageID) =>
          call('inbox.read', { namespace: pair.namespace, key: pair.key, messageID }, InboxEntry),
        // A stream of its own: `inbox wait` has no rpc form.
        wait: (pair, { since, timeoutMs }) =>
          Effect.suspend(() =>
            spawner.string(
              ChildProcess.make(
                cliPath(),
                ['--json', 'inbox', 'wait', ...inbox(pair), flag('since', since), flag('timeout-ms', timeoutMs)],
                { forceKillAfter: FORCE_KILL_AFTER },
              ),
            ),
          ).pipe(
            Effect.mapError((cause) => new DeskError({ operation: WAIT, reason: 'unreachable', cause })),
            Effect.timeoutOrElse({
              duration: timeoutMs + WAIT_MARGIN_MS,
              orElse: () => Effect.fail(new DeskError({ operation: WAIT, reason: 'timedOut' })),
            }),
            Effect.flatMap((stdout) => answered(WAIT, stdout.trim().split('\n').at(-1) ?? '', Unread)),
            Effect.map((unread) => (unread.messages ?? []).length > 0),
          ),
        hold: (pair) =>
          spawner
            .exitCode(
              ChildProcess.make(cliPath(), ['--json', 'inbox', 'receive', ...inbox(pair)], {
                stdin: 'ignore',
                stdout: 'ignore',
                stderr: 'ignore',
                forceKillAfter: FORCE_KILL_AFTER,
              }),
            )
            .pipe(
              Effect.map((code) => HOLD_ENDS[Number(code)] ?? 'retry'),
              Effect.mapError((cause) => new DeskError({ operation: 'inbox.receive', reason: 'unreachable', cause })),
            ),
      });
      return desk;
    }),
  ).pipe(Layer.provide(NodeServices.layer));
}
