// One persistent `pixling rpc` process: requests go in as JSON lines on stdin, never as
// arguments (where any process could read them), and are answered by id.
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { Effect, Predicate } from 'effect';
import { DeskError } from './DeskError.ts';

const RPC_CONCURRENCY = 16;
const FORCE_KILL_MS = 1000;
// How the CLI exits when it was called wrongly.
const USAGE_EXIT = 64;

interface PendingRpc {
  readonly operation: string;
  readonly resolve: (line: string) => void;
  readonly fail: (error: DeskError) => void;
}

export class RpcWorker {
  readonly bin: string;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, PendingRpc>();
  private nextId = 1;
  private answeredAny = false;
  private buffer = '';
  closed = false;
  private exited = false;

  constructor(bin: string, onExit: (worker: RpcWorker) => void) {
    this.bin = bin;
    const child = spawn(bin, ['rpc', '--concurrency', String(RPC_CONCURRENCY)], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    child.stdin.on('error', () => {});
    child.stderr.resume();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      this.buffer += chunk;
      let nl = this.buffer.indexOf('\n');
      while (nl >= 0) {
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (line) this.handleLine(line);
        nl = this.buffer.indexOf('\n');
      }
    });
    child.on('error', (cause) => {
      this.closed = true;
      this.exited = true;
      onExit(this);
      this.failAll((operation) => new DeskError({ operation, reason: 'unreachable', cause }));
    });
    child.on('exit', (code) => {
      this.closed = true;
      this.exited = true;
      onExit(this);
      // A CLI without `rpc` turns the command itself down, before any answer.
      const unsupported = !this.answeredAny && code === USAGE_EXIT;
      this.failAll(
        (operation) =>
          new DeskError({
            operation,
            reason: unsupported ? 'unsupported' : 'unreachable',
            cause: new Error(`pixling rpc exited ${code ?? 'signal'}`),
          }),
      );
    });
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!Predicate.isObject(parsed) || typeof parsed.id !== 'number') return;
    const entry = this.pending.get(parsed.id);
    if (!entry) return;
    this.answeredAny = true;
    this.pending.delete(parsed.id);
    entry.resolve(line);
  }

  private failAll(makeError: (operation: string) => DeskError): void {
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const entry of entries) entry.fail(makeError(entry.operation));
  }

  request(operation: string, args: Record<string, unknown>): Effect.Effect<string, DeskError> {
    return Effect.callback<string, DeskError>((resume) => {
      if (this.closed) {
        resume(Effect.fail(new DeskError({ operation, reason: 'unreachable' })));
        return;
      }
      const id = this.nextId++;
      this.pending.set(id, {
        operation,
        resolve: (line) => resume(Effect.succeed(line)),
        fail: (error) => resume(Effect.fail(error)),
      });
      try {
        this.child.stdin.write(`${JSON.stringify({ id, op: operation, args })}\n`);
      } catch (cause) {
        this.pending.delete(id);
        resume(Effect.fail(new DeskError({ operation, reason: 'unreachable', cause })));
        return;
      }
      return Effect.sync(() => {
        this.pending.delete(id);
      });
    });
  }

  get hasAnswered(): boolean {
    return this.answeredAny;
  }

  close(force = false): Effect.Effect<void> {
    return Effect.callback<void>((resume) => {
      const immediate = force || !this.answeredAny || this.pending.size > 0;
      this.closed = true;
      if (this.exited || this.child.exitCode !== null) {
        resume(Effect.void);
        return;
      }
      let settled = false;
      const timers: ReturnType<typeof setTimeout>[] = [];
      const finish = () => {
        if (settled) return;
        settled = true;
        for (const t of timers) clearTimeout(t);
        resume(Effect.void);
      };
      this.child.once('exit', finish);
      this.child.once('error', finish);
      try {
        this.child.stdin.end();
      } catch {}
      const scheduleKill = (delayMs: number) => {
        const killTimer = setTimeout(() => {
          if (this.exited || this.child.exitCode !== null) return finish();
          try {
            this.child.kill('SIGKILL');
          } catch {}
          const fallback = setTimeout(finish, 200);
          fallback.unref?.();
          timers.push(fallback);
        }, delayMs);
        killTimer.unref?.();
        timers.push(killTimer);
      };
      if (immediate) {
        try {
          this.child.kill('SIGTERM');
        } catch {}
        scheduleKill(FORCE_KILL_MS);
      } else {
        const termTimer = setTimeout(() => {
          if (this.exited || this.child.exitCode !== null) return finish();
          try {
            this.child.kill('SIGTERM');
          } catch {}
          scheduleKill(FORCE_KILL_MS);
        }, 200);
        termTimer.unref?.();
        timers.push(termTimer);
      }
    });
  }
}
