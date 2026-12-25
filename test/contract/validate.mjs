// Whether the app would take a request, by its own input schemas (operations.json, from
// `npm run contract`). Used by the fake CLI and by tests that check what they build.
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

// Two schemas leave a part open and say in words what goes there; it is held to that.
/** @type {(operation: string, args: any) => Refusal | null} */
export const refusalOf = (operation, args) => {
  const refused = refusal(operation, args);
  if (refused) return refused;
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
