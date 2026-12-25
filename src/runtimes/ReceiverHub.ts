// Shared receiver hub registry: lets every active session on this Mac share one
// receiver-daemon process and one multiplexed `pixling inbox receive --multiplex`
// process, instead of spawning 1 Node + 1 CLI process per session.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Effect } from 'effect';
import type { RestOutcome } from '../core/Conversation.ts';
import { alive, startedAtBatch } from './process.ts';
import { cacheBase, deskLocks, lastActive } from './SessionFiles.ts';

const PRIVATE_DIR = 0o700;
const PRIVATE_FILE = 0o600;

export const HUB_LOCK = 'receiver-hub-2';
export const RECEIVER_HUB_DIR = '.receiver-hub-2';
// The registry of versions up to 0.1.51, whose hub puts a resident away for good when its
// host is gone. It runs on beside this one for as long as such a session does.
const OLD_RECEIVER_HUB_DIR = '.receiver-hub';
export const FORWARDER_HUB_LOCK = 'codex-forwarder-hub';
export const FORWARDER_HUB_DIR = '.codex-forwarder-hub';

export interface HubEntry {
  readonly namespace: string;
  readonly key: string;
  readonly hostPid: number;
  readonly hostStartedAt?: string | undefined;
  readonly idleCloseMs: number;
  readonly registeredAt: number;
  readonly receive?: boolean | undefined;
  readonly stowOnExit?: boolean | undefined;
  readonly ownerId?: string | undefined;
  // The id the host's app has for the conversation (HookHost's `appThread`).
  readonly appThread?: string | undefined;
  // Registered before the resident was asked for, and nothing has answered since.
  readonly binding?: boolean | undefined;
  // The session is over, and its resident is still to rest: one try, at this time.
  readonly retryAt?: number | undefined;
  readonly extra?: ReadonlyArray<string> | undefined;
}

export const hubEntriesDir = (hubDir: string = RECEIVER_HUB_DIR): string => path.join(cacheBase(), hubDir, 'entries');

export const entryId = (namespace: string, key: string): string =>
  createHash('sha256').update(`${namespace}\0${key}`).digest('hex').slice(0, 24);

const entryFile = (namespace: string, key: string, hubDir: string = RECEIVER_HUB_DIR): string =>
  path.join(hubEntriesDir(hubDir), `${entryId(namespace, key)}.json`);

export const pairKey = (namespace: string, key: string): string => `${namespace}\0${key}`;

export const registerHubEntry = (entry: HubEntry, hubDir: string = RECEIVER_HUB_DIR): Effect.Effect<void> =>
  Effect.sync(() => {
    try {
      const dir = hubEntriesDir(hubDir);
      fs.mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR });
      const file = entryFile(entry.namespace, entry.key, hubDir);
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(entry), { mode: PRIVATE_FILE });
      fs.renameSync(tmp, file);
    } catch {
      // Cache directory unavailable: never block the agent's hook.
    }
  });

export const removeHubEntry = (
  namespace: string,
  key: string,
  hubDir: string = RECEIVER_HUB_DIR,
): Effect.Effect<void> =>
  Effect.sync(() => {
    try {
      fs.rmSync(entryFile(namespace, key, hubDir));
    } catch {
      // Already removed.
    }
  });

// The session is this version's from here on: the hub of an earlier one must not see it.
export const leaveOldHub = ({ namespace, key }: Pair): Effect.Effect<void> =>
  removeHubEntry(namespace, key, OLD_RECEIVER_HUB_DIR);

export const readHubEntries = (hubDir: string = RECEIVER_HUB_DIR, only?: string): HubEntry[] => {
  const dir = hubEntriesDir(hubDir);
  let files: string[];
  try {
    files = only ? [only] : fs.readdirSync(dir);
  } catch {
    return [];
  }
  const entries: HubEntry[] = [];
  for (const name of files) {
    if (!name.endsWith('.json')) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as Partial<HubEntry>;
      if (
        typeof raw.namespace === 'string' &&
        raw.namespace.length > 0 &&
        typeof raw.key === 'string' &&
        raw.key.length > 0
      ) {
        const extra = Array.isArray(raw.extra)
          ? raw.extra.filter((v): v is string => typeof v === 'string')
          : undefined;
        const hostStartedAt =
          typeof raw.hostStartedAt === 'string' && raw.hostStartedAt.length > 0 ? raw.hostStartedAt : undefined;
        entries.push({
          namespace: raw.namespace,
          key: raw.key,
          hostPid: typeof raw.hostPid === 'number' && Number.isFinite(raw.hostPid) ? raw.hostPid : 0,
          ...(hostStartedAt ? { hostStartedAt } : {}),
          idleCloseMs: typeof raw.idleCloseMs === 'number' && Number.isFinite(raw.idleCloseMs) ? raw.idleCloseMs : 0,
          registeredAt:
            typeof raw.registeredAt === 'number' && Number.isFinite(raw.registeredAt) ? raw.registeredAt : Date.now(),
          receive: raw.receive !== false,
          stowOnExit: raw.stowOnExit === true,
          ownerId: typeof raw.ownerId === 'string' ? raw.ownerId : undefined,
          appThread: typeof raw.appThread === 'string' ? raw.appThread : undefined,
          binding: raw.binding === true,
          retryAt: typeof raw.retryAt === 'number' && Number.isFinite(raw.retryAt) ? raw.retryAt : undefined,
          ...(extra && extra.length ? { extra } : {}),
        });
      }
    } catch {
      // Skip unreadable or concurrently replaced entries.
    }
  }
  return entries;
};

type Pair = Pick<HubEntry, 'namespace' | 'key'>;

export const currentReceiver = ({ namespace, key }: Pair) =>
  readHubEntries(RECEIVER_HUB_DIR, `${entryId(namespace, key)}.json`)[0];

// The resident was off the desk while still being asked for: the hook that asked may be
// gone, and the desk may bring it yet. That is looked at once more, after this long.
const LATE_ARRIVAL_MS = 5000;

// When to try again to rest the resident of an entry, or null: it rests, or is not there.
export const restAgainAt = (entry: HubEntry, rest: RestOutcome): number | null => {
  if (rest === 'failed') return Date.now();
  return rest === 'offDesk' && entry.binding ? Date.now() + LATE_ARRIVAL_MS : null;
};

// A resume and an old host's shutdown can race across processes. Serialize the
// owner check and the desk operation with registration for just this pair.
export const withReceiverLock = <A, E, R>(pair: Pair, work: Effect.Effect<A, E, R>) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const locks = deskLocks();
      const name = 'owner-' + entryId(pair.namespace, pair.key);
      for (let i = 0; i < 100; i++) {
        if (yield* locks.lock(name)) return yield* restore(work).pipe(Effect.ensuring(locks.unlock(name)));
        yield* restore(Effect.sleep(50));
      }
      yield* Effect.logInfo('receiver ownership lock unavailable');
      return undefined;
    }),
  );

// Builds a liveness predicate for a batch of hub entries. Uses cheap `alive(pid)` by
// default; when `checkReuse` is true, fetches start times for all live pids that
// recorded `hostStartedAt` in one batched `ps` call (never one `ps` per entry).
export const makeHostAliveCheck = (
  entries: ReadonlyArray<HubEntry>,
  checkReuse = false,
): ((pid: number, expectedStart?: string) => boolean) => {
  if (!checkReuse) return (pid) => alive(pid);
  const pidsToCheck = entries
    .filter((entry) => entry.hostPid > 0 && entry.hostStartedAt && alive(entry.hostPid))
    .map((entry) => entry.hostPid);
  const starts = startedAtBatch(pidsToCheck);
  return (pid, expectedStart) => {
    if (!alive(pid)) return false;
    if (!expectedStart) return true;
    const current = starts.get(pid);
    return !current || current === expectedStart;
  };
};

// An entry is retired when its host process has exited, OR when the session has been
// quiet for `idleCloseMs` (catching long-lived multi-session hosts without SessionEnd).
export const entryExpiredReason = (
  entry: HubEntry,
  now: number,
  checkAlive: (pid: number, expectedStart?: string) => boolean = (pid) => alive(pid),
  getLastActive: (namespace: string, key: string) => number = (ns, k) => lastActive(ns, k)(),
): 'hostExited' | 'idle' | null => {
  if (entry.hostPid > 0 && !checkAlive(entry.hostPid, entry.hostStartedAt)) return 'hostExited';
  if (entry.idleCloseMs > 0) {
    const active = Math.max(entry.registeredAt, getLastActive(entry.namespace, entry.key));
    if (now - active >= entry.idleCloseMs) return 'idle';
  }
  return null;
};
