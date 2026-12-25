// Whether the app would take a request, by its own input schemas (operations.json, from
// `npm run contract`) and a few limits it states in words. Used by the fake CLI and by tests that check what they build.
// Plain JavaScript: the fake starts for every hook, and stripping types takes Node a while.
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

/** @typedef {{ field?: string, problem: string }} Refusal */

// Written by compile.ts before the tests run. Under node_modules, where it finds ajv.
export const VALIDATORS = fileURLToPath(new URL('../../node_modules/.cache/contract/validators.cjs', import.meta.url));
/** @type {Record<string, import('ajv').ValidateFunction> | undefined} */
let loaded;
const validators = () => (loaded ??= createRequire(import.meta.url)(VALIDATORS));

// Of all the errors, the one that names the place: a step that is a `cut` also fails
// every other kind of step, which says nothing, and the deepest of the rest is the cause.
/** @param {ReadonlyArray<import('ajv').ErrorObject>} errors */
const cause = (errors) => {
  const otherKinds = errors
    .filter(({ keyword, instancePath }) => keyword === 'const' && instancePath.endsWith('/kind'))
    .map(({ schemaPath }) => schemaPath.replace(/properties\/kind\/const$/, ''));
  const own = errors.filter(({ schemaPath }) => !otherKinds.some((branch) => schemaPath.startsWith(branch)));
  /** @param {import('ajv').ErrorObject} error */
  const depth = ({ instancePath }) => instancePath.split('/').length;
  return (own.length ? own : errors).reduce((best, error) => (depth(error) > depth(best) ? error : best));
};

/** @type {(operation: string, args: unknown) => Refusal | null} */
const refusal = (operation, args) => {
  const validate = validators()?.[operation];
  if (!validate) return { field: 'operation', problem: `no schema for \`${operation}\` (see scripts/contract.ts)` };
  if (validate(args)) return null;
  const { instancePath, message, params } = cause(validate.errors ?? []);
  const field = instancePath
    .slice(1)
    .replace(/\/(\d+)(?=\/|$)/g, '[$1]')
    .replaceAll('/', '.');
  return { ...(field ? { field } : {}), problem: `${message} ${JSON.stringify(params)}` };
};

/** @type {(at: string, inner: Refusal | null) => Refusal | null} */
const under = (at, inner) => inner && { ...inner, field: [at, inner.field].filter(Boolean).join('.') };

// Limits the app states in words only, in the descriptions its schemas come with, counted
// as the app does: trimmed, in characters as the user sees them. Not every such rule is
// here, only those on the texts the proxy writes or passes on.
const TEXT = 4_000;
const QUESTION = 120;
const LABEL = 32;
const AUTHOR = 32;
const characters = new Intl.Segmenter();
/** @type {(field: string, value: string | undefined, max: number) => Refusal | null} */
const text = (field, value, max) => {
  if (value === undefined) return null;
  const trimmed = value.trim();
  if (!trimmed) return { field, problem: 'must be non-empty' };
  // No character is shorter than one unit, so most texts need no counting.
  const fits = trimmed.length <= max || [...characters.segment(trimmed)].length <= max;
  return fits ? null : { field, problem: `must be at most ${max} characters` };
};
/** @type {(author: string | undefined) => Refusal | null} */
const authorOf = (author) =>
  // The app folds a line break into a space instead; what it documents is one line.
  /[\r\n]/.test(author ?? '') ? { field: 'author', problem: 'must be one line' } : text('author', author, AUTHOR);

/** @type {Record<string, (args: any) => Refusal | null>} */
const WORDED = {
  'resident.stow': ({ to, rest }) =>
    rest && !/^client:[^/]+\/./.test(to) ? { field: 'to', problem: '`rest` is for a `client:` resident' } : null,
  'message.send': (args) => text('text', args.text, TEXT) ?? authorOf(args.author),
  'question.ask': (args) => {
    const labels = args.choices.map((/** @type {{ label: string }} */ { label }, /** @type {number} */ at) =>
      text(`choices[${at}].label`, label, LABEL),
    );
    return (
      text('question', args.question, QUESTION) ??
      text('detail', args.detail, TEXT) ??
      labels.find(Boolean) ??
      text('freeText.label', args.freeText?.label, LABEL) ??
      authorOf(args.author)
    );
  },
};

// Two schemas leave a part open and say in words what goes there; it is held to that.
/** @type {(operation: string, args: any) => Refusal | null} */
export const refusalOf = (operation, args) => {
  const refused = refusal(operation, args);
  if (refused) return refused;
  if (WORDED[operation]) return WORDED[operation](args);
  if (operation === 'resident.ensure') {
    // `resident.set`'s fields, without its `to`.
    const settings = args.initial?.settings;
    return settings ? under('initial.settings', refusal('resident.set', { ...settings, to: 'client:any/any' })) : null;
  }
  if (operation === 'sequence.start') {
    // What `repeat` plays are steps like any other.
    for (const [at, { kind, steps }] of (args.steps ?? []).entries()) {
      const inner = kind === 'repeat' ? refusalOf(operation, { ...args, steps }) : null;
      if (inner) return under(`steps[${at}]`, inner);
    }
  }
  return null;
};
