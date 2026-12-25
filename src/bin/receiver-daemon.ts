// Keeps `pixling inbox receive` held so the user can type to their resident(s).
//
// Hub mode (default):
//   receiver-daemon.mjs --hub
//   One shared process per Mac holds every active session registered under
//   ~/.cache/pixling-proxy/.receiver-hub-2/entries/ over one multiplexed
//   `pixling --json inbox receive --multiplex` child (falling back cleanly to
//   per-key `pixling inbox receive` children if an older CLI rejects --multiplex).
//   Exits automatically once no entries remain.
//
// Single-session mode (direct / legacy invocation):
//   receiver-daemon.mjs <namespace> <key> <hostPid|0>
import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Clock, Effect, Layer, ManagedRuntime, Option } from 'effect';
import { finishedThreads } from '../adapters/claude-code/t3.ts';
import { restResident } from '../core/Conversation.ts';
import { ProxyConfig } from '../core/services.ts';
import { cliPath } from '../pixling/cli.ts';
import { Desk, type HoldEnd } from '../pixling/Desk.ts';
import { hostGone, ProxyBase } from '../runtimes/base.ts';
import { RECEIVER } from '../runtimes/Daemons.ts';
import { log } from '../runtimes/log.ts';
import { alive } from '../runtimes/process.ts';
import {
  currentReceiver,
  withReceiverLock,
  entryExpiredReason,
  HUB_LOCK,
  type HubEntry,
  hubEntriesDir,
  makeHostAliveCheck,
  pairKey,
  readHubEntries,
  registerHubEntry,
  removeHubEntry,
  restAgainAt,
} from '../runtimes/ReceiverHub.ts';
import { deskLocks, lastActive, SessionLocks, sessionFiles } from '../runtimes/SessionFiles.ts';

// While a new resident may still be appearing, "not bound" is worth another try.
const APPEARING_MS = 30_000;
// A hold that lasted this long was healthy: retries start over.
const HEALTHY_MS = 60_000;
const BACKOFF_MS = 1000;
const BACKOFF_MAX_MS = 60_000;
const SWEEP_MS = 15_000;
const HOST_CHECK_MS = 2_000;
const PID_REUSE_CHECK_MS = 60_000;
const STOW_TIMEOUT = '5 seconds';
const STOW_RUNTIME_IDLE_MS = 5_000;
const DISPOSE_TIMEOUT_MS = 2_000;
const EMPTY_EXIT_GRACE_MS = 250;
const HOLD_ENDS: Record<number, HoldEnd> = { 0: 'closed', 64: 'invalid', 5: 'notBound' };

const hostCheckIntervalMs = (): number => {
  const raw = Number(process.env.PIXLING_PROXY_HOST_CHECK_MS);
  return Number.isFinite(raw) && raw > 0 ? Math.max(20, raw) : HOST_CHECK_MS;
};

// The user is done with these conversations in the app that keeps them, which runs on.
const finishedInApp = (entries: ReadonlyArray<HubEntry>): ((entry: HubEntry) => boolean) => {
  const threads = entries.flatMap(({ appThread, stowOnExit }) => (appThread && stowOnExit ? [appThread] : []));
  const finished = finishedThreads(threads);
  return ({ appThread, stowOnExit }) => !!stowOnExit && !!appThread && finished.has(appThread);
};

const runHub = (): void => {
  const dir = hubEntriesDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  interface Tracked {
    entry: HubEntry;
    held: boolean;
    startedAt: number;
    backoffMs: number;
    retryTimer: ReturnType<typeof setTimeout> | null;
    fallbackChild: ChildProcess | null;
  }

  const tracked = new Map<string, Tracked>();
  let multiplexChild: ChildProcess | null = null;
  let multiplexRestartTimer: ReturnType<typeof setTimeout> | null = null;
  let multiplexBackoffMs = BACKOFF_MS;
  let multiplexBuffer = '';
  let multiplexUnsupported = false;
  let emptyTimer: ReturnType<typeof setTimeout> | null = null;
  let shuttingDown = false;
  let watcher: fs.FSWatcher | null = null;
  let pendingStows = 0;
  const stowing = new Set<string>();
  let stowRuntime: ManagedRuntime.ManagedRuntime<Desk | ProxyConfig, never> | null = null;
  let stowRuntimeIdleTimer: ReturnType<typeof setTimeout> | null = null;
  let lastPidReuseCheckAt = 0;
  let lateTimer: ReturnType<typeof setTimeout> | null = null;

  const disposeStowRuntimeNow = () => {
    clearTimer(stowRuntimeIdleTimer);
    stowRuntimeIdleTimer = null;
    const runtime = stowRuntime;
    stowRuntime = null;
    if (runtime) void runtime.dispose().catch(() => {});
  };

  const scheduleStowRuntimeIdleDispose = () => {
    if (shuttingDown || !stowRuntime || pendingStows > 0 || stowRuntimeIdleTimer) return;
    stowRuntimeIdleTimer = setTimeout(() => {
      stowRuntimeIdleTimer = null;
      if (pendingStows === 0 && !shuttingDown) disposeStowRuntimeNow();
    }, STOW_RUNTIME_IDLE_MS);
    stowRuntimeIdleTimer.unref?.();
  };

  const getStowRuntime = () => {
    clearTimer(stowRuntimeIdleTimer);
    stowRuntimeIdleTimer = null;
    if (!stowRuntime) {
      stowRuntime = ManagedRuntime.make(Layer.mergeAll(ProxyBase, NodeServices.layer));
    }
    return stowRuntime;
  };

  const stowEntry = (entry: HubEntry, why: 'hostExited' | 'finished') => {
    const id = pairKey(entry.namespace, entry.key);
    if (stowing.has(id) || shuttingDown) return;
    stowing.add(id);
    pendingStows++;
    clearTimer(emptyTimer);
    emptyTimer = null;
    const program = withReceiverLock(
      entry,
      Effect.gen(function* () {
        // Registered again since: the session went on, and keeps its resident.
        const current = currentReceiver(entry);
        if (current?.hostPid !== entry.hostPid || current.registeredAt !== entry.registeredAt) return;
        // A prompt may have reopened the conversation since, and a session that runs does
        // not register anew.
        if (why === 'finished' && !finishedInApp([current])(current)) return;
        yield* removeHubEntry(entry.namespace, entry.key);
        const rest = yield* restResident().pipe(Effect.timeoutOption(STOW_TIMEOUT));
        // The host was gone before its resident came. Any other try was the last.
        if (current.retryAt !== undefined || Option.getOrNull(rest) !== 'offDesk') return;
        const retryAt = restAgainAt(current, 'offDesk');
        if (retryAt !== null) yield* registerHubEntry({ ...current, receive: false, retryAt });
      }),
    ).pipe(Effect.provide(sessionFiles({ namespace: entry.namespace, key: entry.key, author: '' })), Effect.ignore);
    void getStowRuntime()
      .runPromise(program)
      .catch(() => {})
      .finally(() => {
        stowing.delete(id);
        pendingStows--;
        if (pendingStows === 0) scheduleStowRuntimeIdleDispose();
        maybeScheduleEmptyExit();
      });
  };

  const hasReceivers = (): boolean => {
    for (const state of tracked.values()) {
      if (state.entry.receive !== false) return true;
    }
    return false;
  };

  const clearTimer = (timer: ReturnType<typeof setTimeout> | null) => {
    if (timer) clearTimeout(timer);
  };

  const dropEntryFile = (namespace: string, key: string) => {
    Effect.runSync(removeHubEntry(namespace, key));
  };

  const writeMultiplex = (command: { op: 'add' | 'remove'; namespace: string; key: string }): boolean => {
    const child = multiplexChild;
    if (!child || !child.stdin || child.stdin.destroyed || child.killed || child.exitCode !== null) return false;
    try {
      child.stdin.write(`${JSON.stringify(command)}\n`);
      return true;
    } catch {
      return false;
    }
  };

  const handleHoldEnded = (id: string, end: HoldEnd) => {
    const state = tracked.get(id);
    if (!state || shuttingDown) return;
    state.held = false;
    state.fallbackChild = null;
    const now = Date.now();
    const { namespace, key, registeredAt } = state.entry;
    log(`receiver ${namespace}/${key} inbox receive ended: ${end}`);
    if (end === 'closed' || end === 'invalid' || (end === 'notBound' && now - registeredAt > APPEARING_MS)) {
      clearTimer(state.retryTimer);
      tracked.delete(id);
      dropEntryFile(namespace, key);
      maybeScheduleEmptyExit();
      return;
    }
    if (now - state.startedAt > HEALTHY_MS) state.backoffMs = BACKOFF_MS;
    const delay = state.backoffMs;
    state.backoffMs = Math.min(state.backoffMs * 2, BACKOFF_MAX_MS);
    clearTimer(state.retryTimer);
    state.retryTimer = setTimeout(() => {
      state.retryTimer = null;
      if (tracked.has(id) && !shuttingDown) startHold(id);
    }, delay);
  };

  const startFallbackChild = (id: string, state: Tracked) => {
    if (state.fallbackChild || shuttingDown) return;
    state.held = true;
    state.startedAt = Date.now();
    const { namespace, key } = state.entry;
    const child = spawn(cliPath(), ['--json', 'inbox', 'receive', `--namespace=${namespace}`, `--key=${key}`], {
      stdio: 'ignore',
      env: process.env,
    });
    state.fallbackChild = child;
    child.on('error', () => {
      if (state.fallbackChild === child) handleHoldEnded(id, 'retry');
    });
    child.on('exit', (code) => {
      if (state.fallbackChild === child) handleHoldEnded(id, HOLD_ENDS[code ?? -1] ?? 'retry');
    });
  };

  const ensureMultiplexChild = (): boolean => {
    if (multiplexUnsupported || shuttingDown) return false;
    if (multiplexChild && !multiplexChild.killed && multiplexChild.exitCode === null) return true;
    if (multiplexRestartTimer) return false;
    const startedAt = Date.now();
    const child = spawn(cliPath(), ['--json', 'inbox', 'receive', '--multiplex'], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: process.env,
    });
    multiplexChild = child;
    multiplexBuffer = '';
    child.stdin?.on('error', () => {
      // EPIPE if child exited (e.g. exit 64 or crash) while writing; exit handler recovers.
    });
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (multiplexChild !== child) return;
      multiplexBuffer += chunk;
      let nl = multiplexBuffer.indexOf('\n');
      while (nl >= 0) {
        const line = multiplexBuffer.slice(0, nl).trim();
        multiplexBuffer = multiplexBuffer.slice(nl + 1);
        if (line) {
          try {
            const event = JSON.parse(line) as { event?: string; namespace?: string; key?: string; end?: string };
            if (
              event.event === 'ended' &&
              typeof event.namespace === 'string' &&
              typeof event.key === 'string' &&
              (event.end === 'closed' || event.end === 'invalid' || event.end === 'notBound' || event.end === 'retry')
            ) {
              handleHoldEnded(pairKey(event.namespace, event.key), event.end);
            }
          } catch {
            // Ignore non-event lines.
          }
        }
        nl = multiplexBuffer.indexOf('\n');
      }
    });
    child.on('error', (err) => {
      log(`receiver hub multiplex spawn failed: ${err.message}`);
      if (multiplexChild !== child) return;
      multiplexChild = null;
      for (const state of tracked.values()) state.held = false;
      scheduleMultiplexRestart(startedAt);
    });
    child.on('exit', (code) => {
      if (multiplexChild !== child) return;
      multiplexChild = null;
      if (shuttingDown) return;
      if (code === 64) {
        log('receiver hub: CLI does not support --multiplex, falling back to per-key children');
        multiplexUnsupported = true;
        for (const [id, state] of tracked) {
          state.held = false;
          startHold(id);
        }
        return;
      }
      log(`receiver hub multiplex exited (${code ?? 'signal'})`);
      for (const state of tracked.values()) state.held = false;
      scheduleMultiplexRestart(startedAt);
    });
    return true;
  };

  const scheduleMultiplexRestart = (startedAt: number) => {
    if (shuttingDown || multiplexRestartTimer || !hasReceivers()) return;
    if (Date.now() - startedAt > HEALTHY_MS) multiplexBackoffMs = BACKOFF_MS;
    const delay = multiplexBackoffMs;
    multiplexBackoffMs = Math.min(multiplexBackoffMs * 2, BACKOFF_MAX_MS);
    multiplexRestartTimer = setTimeout(() => {
      multiplexRestartTimer = null;
      if (shuttingDown || !hasReceivers()) return;
      if (ensureMultiplexChild()) {
        for (const [id, state] of tracked) {
          if (state.entry.receive !== false && !state.held && !state.retryTimer) startHold(id);
        }
      }
    }, delay);
  };

  const startHold = (id: string) => {
    const state = tracked.get(id);
    if (!state || state.entry.receive === false || state.held || shuttingDown) return;
    if (multiplexUnsupported) {
      startFallbackChild(id, state);
      return;
    }
    if (!ensureMultiplexChild()) return;
    state.held = true;
    state.startedAt = Date.now();
    if (!writeMultiplex({ op: 'add', namespace: state.entry.namespace, key: state.entry.key })) {
      state.held = false;
    }
  };

  const releaseHold = (state: Tracked) => {
    clearTimer(state.retryTimer);
    state.retryTimer = null;
    if (state.fallbackChild) {
      const child = state.fallbackChild;
      state.fallbackChild = null;
      state.held = false;
      try {
        child.kill('SIGTERM');
      } catch {
        // Already exited.
      }
    } else if (state.held) {
      state.held = false;
      writeMultiplex({ op: 'remove', namespace: state.entry.namespace, key: state.entry.key });
    }
  };

  const stopHold = (id: string) => {
    const state = tracked.get(id);
    if (!state) return;
    releaseHold(state);
    tracked.delete(id);
  };

  const releaseMultiplex = () => {
    clearTimer(multiplexRestartTimer);
    multiplexRestartTimer = null;
    const child = multiplexChild;
    multiplexChild = null;
    child?.stdin?.end();
    child?.kill('SIGTERM');
  };

  const maybeScheduleEmptyExit = () => {
    if (shuttingDown) return;
    if (!hasReceivers()) releaseMultiplex();
    if (tracked.size > 0 || pendingStows > 0) {
      clearTimer(emptyTimer);
      emptyTimer = null;
      return;
    }
    if (emptyTimer) return;
    emptyTimer = setTimeout(() => {
      emptyTimer = null;
      reconcile();
      if (tracked.size > 0 || pendingStows > 0) return;
      // Release HUB_LOCK before exiting, then re-check entries so a concurrent
      // registration that saw the lock held cannot be stranded without a hub.
      const hubLocks = deskLocks();
      Effect.runSync(hubLocks.unlock(HUB_LOCK));
      if (readHubEntries().length > 0 && Effect.runSync(hubLocks.lock(HUB_LOCK))) {
        reconcile();
        return;
      }
      shutdown(0);
    }, EMPTY_EXIT_GRACE_MS);
  };

  const reconcile = (allowReuseCheck = false) => {
    if (shuttingDown) return;
    const now = Date.now();
    const diskEntries = readHubEntries();
    const checkReuse = allowReuseCheck && now - lastPidReuseCheckAt >= PID_REUSE_CHECK_MS;
    if (checkReuse) lastPidReuseCheckAt = now;
    const checkAlive = makeHostAliveCheck(diskEntries, checkReuse);
    const desired = new Map<string, HubEntry>();
    const isFinished = finishedInApp(diskEntries);
    const toStow: Parameters<typeof stowEntry>[] = [];
    let nextRetryAt = Infinity;
    for (const entry of diskEntries) {
      const expired = entryExpiredReason(entry, now, checkAlive);
      const id = pairKey(entry.namespace, entry.key);
      if (entry.retryAt !== undefined && entry.retryAt > now) {
        // Nothing else can happen to it meanwhile but the session going on.
        desired.set(id, { ...entry, receive: false });
        nextRetryAt = Math.min(nextRetryAt, entry.retryAt);
      } else if (entry.stowOnExit && (entry.retryAt !== undefined || expired === 'hostExited')) {
        toStow.push([entry, 'hostExited']);
      } else if (isFinished(entry)) {
        toStow.push([entry, 'finished']);
      } else if (expired === 'idle' && entry.stowOnExit && entry.hostPid > 0) {
        // Leave the registration intact so a later turn can wake it.
        desired.set(id, { ...entry, receive: false });
      } else if (expired) {
        dropEntryFile(entry.namespace, entry.key);
      } else desired.set(id, entry);
    }

    for (const id of tracked.keys()) {
      if (!desired.has(id)) stopHold(id);
    }

    for (const [id, entry] of desired) {
      const existing = tracked.get(id);
      if (existing) {
        existing.entry = entry;
        if (entry.receive === false) {
          releaseHold(existing);
        } else if (!existing.held && !existing.retryTimer) {
          startHold(id);
        }
      } else {
        tracked.set(id, {
          entry,
          held: false,
          startedAt: 0,
          backoffMs: BACKOFF_MS,
          retryTimer: null,
          fallbackChild: null,
        });
        if (entry.receive !== false) startHold(id);
      }
    }

    clearTimer(lateTimer);
    lateTimer = nextRetryAt < Infinity ? setTimeout(() => reconcile(), nextRetryAt - now) : null;
    for (const stow of toStow) stowEntry(...stow);
    maybeScheduleEmptyExit();
  };

  const shutdown = (exitCode: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearTimer(emptyTimer);
    clearTimer(lateTimer);
    clearTimer(stowRuntimeIdleTimer);
    clearInterval(sweepTimer);
    clearInterval(hostCheckTimer);
    watcher?.close();
    for (const id of tracked.keys()) stopHold(id);
    releaseMultiplex();
    Effect.runSync(deskLocks().unlock(HUB_LOCK));
    log(`receiver hub exiting (pid ${process.pid})`);
    const runtime = stowRuntime;
    stowRuntime = null;
    if (!runtime) {
      process.exit(exitCode);
    }
    const force = setTimeout(() => process.exit(exitCode), DISPOSE_TIMEOUT_MS);
    force.unref?.();
    void runtime
      .dispose()
      .catch(() => {})
      .finally(() => {
        clearTimeout(force);
        process.exit(exitCode);
      });
  };

  log(`receiver hub started (pid ${process.pid})`);
  try {
    watcher = fs.watch(dir, () => reconcile());
    watcher.on('error', () => {
      watcher?.close();
      watcher = null;
    });
  } catch {
    // Periodic sweep still drives reconciliation.
  }
  const sweepTimer = setInterval(() => reconcile(true), SWEEP_MS);
  // Cheap in-memory pid liveness check so force-killed hosts and hosts without
  // SessionEnd stow promptly without scanning disk or spawning `ps`.
  const hostCheckTimer = setInterval(() => {
    if (shuttingDown) return;
    for (const state of tracked.values()) {
      if (state.entry.retryAt === undefined && state.entry.hostPid > 0 && !alive(state.entry.hostPid)) {
        reconcile(false);
        return;
      }
    }
  }, hostCheckIntervalMs());
  process.on('SIGTERM', () => shutdown(0));
  process.on('SIGINT', () => shutdown(0));
  reconcile(true);
};

const runSingleSession = (namespace: string, key: string, hostPidArg: string | undefined): void => {
  const hostPid = Number(hostPidArg) || 0;
  const label = `receiver ${namespace}/${key}`;

  const hold = Effect.gen(function* () {
    const desk = yield* Desk;
    const born = yield* Clock.currentTimeMillis;
    let backoff = BACKOFF_MS;
    while (true) {
      const started = yield* Clock.currentTimeMillis;
      yield* Effect.logInfo(`${label} holding (pid ${process.pid}, host ${hostPid})`);
      const end = yield* desk.hold({ namespace, key }).pipe(Effect.orElseSucceed(() => 'retry' as const));
      yield* Effect.logInfo(`${label} inbox receive ended: ${end}`);
      const now = yield* Clock.currentTimeMillis;
      // Anything but these (Pixling restarted, CLI connection off): try again, slowly,
      // while the host is alive.
      if (end === 'closed' || end === 'invalid' || (end === 'notBound' && now - born > APPEARING_MS)) return;
      if (now - started > HEALTHY_MS) backoff = BACKOFF_MS;
      yield* Effect.sleep(backoff);
      backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
    }
  });

  Effect.gen(function* () {
    const outcome = yield* hold.pipe(
      Effect.as('ended' as const),
      Effect.raceFirst(hostGone(hostPid, lastActive(namespace, key)).pipe(Effect.as('hostGone' as const))),
    );
    const config = yield* ProxyConfig;
    if (outcome === 'hostGone' && hostPid > 0 && config.stowOnExit) {
      yield* restResident().pipe(Effect.timeoutOption(STOW_TIMEOUT));
    }
  }).pipe(
    Effect.ensuring(SessionLocks.use((locks) => locks.unlock(RECEIVER.lock))),
    Effect.provide(Layer.mergeAll(ProxyBase, NodeServices.layer, sessionFiles({ namespace, key, author: '' }))),
    NodeRuntime.runMain({ disableErrorReporting: true }),
  );
};

if (process.argv[2] === '--hub') {
  runHub();
} else {
  const [namespace = '', key = '', hostPidArg] = process.argv.slice(2);
  runSingleSession(namespace, key, hostPidArg);
}
