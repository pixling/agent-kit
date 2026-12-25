// What T3 Code's own records say about its conversations. It tells nobody when the user
// settles one: `claude` may have ended long before, and T3 Code runs on.
import os from 'node:os';
import path from 'node:path';
import { log } from '../../runtimes/log.ts';

const records = (): string => path.join(os.homedir(), '.t3', 'userdata', 'statev2.sqlite');

// Settled, archived or deleted. T3 Code clears `settledOverride` when the conversation
// goes on, before it starts the turn.
const FINISHED = `
  SELECT 1 FROM orchestration_v2_projection_threads
  WHERE thread_id = ?
    AND (archived_at IS NOT NULL
      OR deleted_at IS NOT NULL
      OR json_extract(payload_json, '$.settledOverride') = 'settled')`;

let complained = false;

// Which of these T3 Code threads the user is done with. These records are T3 Code's own
// and may change shape with any version: when they cannot be read, none is.
export const finishedThreads = (threads: ReadonlyArray<string>): ReadonlySet<string> => {
  const finished = new Set<string>();
  if (!threads.length) return finished;
  try {
    // Loaded only here: it warns that it is experimental on some versions of Node.js.
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    const db = new DatabaseSync(records(), { readOnly: true });
    try {
      const query = db.prepare(FINISHED);
      for (const thread of threads) if (query.get(thread)) finished.add(thread);
    } finally {
      db.close();
    }
  } catch (error) {
    if (!complained) log(`T3 Code's records cannot be read: ${error instanceof Error ? error.message : String(error)}`);
    complained = true;
    return new Set();
  }
  return finished;
};
