// What can go wrong between the proxy and the desk.
import { Schema } from 'effect';
import { cliPath } from './cli.ts';

const MAX_LOGGED_WORDS = 300;
const CARRIES_WORDS = new Set(['message.send', 'question.ask']);

// Why a call failed. `refused`: the CLI answered with an error of its own (`code`),
// `unsupported`: the CLI has no `rpc`, so it is older than this proxy can use; and the
// rest mean no such answer came back. `cause` keeps what happened underneath.
export class DeskError extends Schema.TaggedError<DeskError>()('DeskError', {
  operation: Schema.String,
  reason: Schema.Literals(['unreachable', 'unsupported', 'timedOut', 'malformed', 'refused']),
  code: Schema.optional(Schema.String),
  detail: Schema.optional(Schema.Unknown),
  // What the CLI says about a refusal, in words: its `problem`, `reason` and `hint`.
  explanation: Schema.optional(Schema.String),
  // The argument the desk turned down, and what is wrong with it.
  field: Schema.optional(Schema.String),
  problem: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  // The desk could not read the request at all. That is no passing state: this proxy and
  // the app disagree on what the operation takes, so one of them is out of date.
  get mismatch(): boolean {
    return this.reason === 'refused' && this.code === 'invalidArguments';
  }

  // For the log, of a mismatch only: which argument, and what the desk says is wrong with
  // it (`steps[0].turn: must be a number`). Today's app states the rule there without the
  // value, but nothing promises that, so where the arguments hold what the user or the
  // agent wrote, only the argument's name is logged.
  get mismatchWords(): string {
    if (!this.mismatch) return '';
    const problem = CARRIES_WORDS.has(this.operation) ? undefined : this.problem;
    const words = [this.field, problem].filter(Boolean).join(': ');
    return words.replace(/\s+/g, ' ').slice(0, MAX_LOGGED_WORDS);
  }

  // Another process bound this pair first, possibly with another resident.
  get alreadyBound(): boolean {
    return this.code === 'clientKeyConflict' || this.detail === 'clientKeyConflict';
  }

  // The desk knows no such pair: never bound, or dropped to make room for others.
  get needsAsset(): boolean {
    return this.reason === 'refused' && this.detail === 'creationRequiresAsset';
  }

  // The resident named is not on the desk.
  get offDesk(): boolean {
    return this.reason === 'refused' && this.code === 'targetNotFound';
  }

  // For the log: never a message body. A CLI that could not be started names the
  // error code and the path tried (a stale PIXLING_CLI in a long-lived host otherwise
  // shows only as "unreachable"); the cause's own words are left out, as they can
  // carry the arguments.
  get summary(): string {
    const started =
      this.reason === 'unreachable'
        ? [startFailure(this.cause), `cli=${cliPath()}`]
        : this.reason === 'unsupported'
          ? [`(this pixling has no rpc: update Pixling) cli=${cliPath()}`]
          : [];
    return [this.reason, this.code, typeof this.detail === 'string' ? this.detail : undefined, ...started]
      .filter(Boolean)
      .join(' ');
  }
}

// The system's code for a CLI that could not be started (ENOENT, EACCES), from either
// Effect's PlatformError or Node's child_process error event.
const startFailure = (cause: unknown): string | undefined => {
  const reason = (cause as { reason?: { _tag?: unknown; cause?: { code?: unknown } } } | undefined)?.reason;
  const code = reason?.cause?.code ?? reason?._tag ?? (cause as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' && /^[A-Za-z]+$/.test(code) ? code : undefined;
};
