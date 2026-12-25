// Tells the user, once, that this proxy and the app no longer agree on an operation: the
// proxy swallows refusals, so a feature would otherwise just stop, with only a log to say
// why. On the session's own resident, and once per proxy version and operation on this
// Mac, whichever session meets it first.
import fs from 'node:fs';
import { Effect, Layer, Option } from 'effect';
import { CurrentSession, ProxyConfig } from '../core/services.ts';
import { type Feature, strings } from '../core/text.ts';
import { Mismatched } from '../pixling/Desk.ts';
import { deskMemory } from './SessionFiles.ts';

// What gives a session its resident (`zukan.list`, `resident.ensure`) is not here: refused,
// it leaves no resident to say so, and `auto` could put one on the desk. Desk logs it.
const FEATURES: Readonly<Record<string, Feature>> = {
  'resident.stow': 'stowing',
  'resident.describe': 'reactions',
  'resident.emote': 'reactions',
  'resident.status': 'reactions',
  'sequence.list': 'reactions',
  'sequence.start': 'reactions',
  'question.ask': 'permission',
  'question.result': 'permission',
  'question.cancel': 'permission',
  'inbox.read': 'inbox',
  'inbox.wait': 'inbox',
  'inbox.watch': 'inbox',
};

// The user sees it, now or once the resident can show it. Any other outcome says nobody did.
const REACHED = new Set(['spoke', 'queued', 'held']);

// The manifest beside the built scripts: a plugin's or a package's.
const MANIFESTS = ['../.claude-plugin/plugin.json', '../.codex-plugin/plugin.json', '../package.json'];
const proxyVersion = (): string => {
  for (const manifest of MANIFESTS) {
    try {
      const { version } = JSON.parse(fs.readFileSync(new URL(manifest, import.meta.url), 'utf8'));
      if (typeof version === 'string') return version;
    } catch {
      // Not this kind of distribution.
    }
  }
  return 'unknown';
};

export const MismatchNotice = Layer.effect(Mismatched)(
  Effect.gen(function* () {
    const { language } = yield* ProxyConfig;
    // Now, not later: a host that runs for days may see its files replaced by an update.
    const version = proxyVersion();
    return (error, desk) =>
      Effect.gen(function* () {
        const feature = FEATURES[error.operation];
        const session = Option.getOrUndefined(yield* Effect.serviceOption(CurrentSession));
        if (!feature || !session) return;
        const memory = deskMemory();
        const name = `mismatch-${version}-${error.operation}`;
        // The claim keeps two sessions from both saying it. It lapses by itself, so one
        // that reached nobody (no resident yet, a hook cut short) is tried again later.
        if ((yield* memory.memo(name)) === true || !(yield* memory.claim(name))) return;
        const { outcomes } = yield* desk.send({
          to: session.selector,
          author: session.author,
          text: strings(language).mismatch(feature),
        });
        if (outcomes.some((outcome) => REACHED.has(outcome))) yield* memory.setMemo(name, true);
      }).pipe(Effect.ignore);
  }),
);
