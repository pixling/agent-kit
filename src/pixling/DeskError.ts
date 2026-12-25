// What can go wrong between the proxy and the desk.
import { Schema } from 'effect';
import { cliPath } from './cli.ts';

const MAX_LOGGED_WORDS = 300;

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

  // For the log, of a mismatch only: the desk then names an argument and the rule it
  // breaks (`steps[0].turn: must be a number`), and quotes no value a message could be in.
  // The words of any other refusal are not held to that, so they are not logged.
  get mismatchWords(): string {
    if (!this.mismatch) return '';
    const words = [this.field, this.problem].filter(Boolean).join(': ');
    return words.replace(/\s+/g, ' ').slice(0, MAX_LOGGED_WORDS);
  }

  // Another process bound this pair first, possibly with another resident.
  get alreadyBound(): boolean {
    return this.code === 'clientKeyConflict' || this.detail === 'clientKeyConflict';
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
