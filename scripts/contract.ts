// The input schemas of the operations the proxy sends, as the Pixling app states them:
// test/contract/operations.json, which the fake CLI holds every request to.
//
// usage: node scripts/contract.ts          take the snapshot again from the installed CLI
//        node scripts/contract.ts --check  say where the snapshot and the installed CLI differ
//
// Only `pixling schema` is run, which reads and never touches the desk.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cliPath } from '../src/pixling/cli.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SNAPSHOT = path.join(root, 'test/contract/operations.json');
// An operation the proxy starts to send goes here: the fake refuses one it has no schema for.
const OPERATIONS = [
  'inbox.read',
  'inbox.watch',
  'message.send',
  'question.ask',
  'question.cancel',
  'question.result',
  'resident.describe',
  'resident.emote',
  'resident.ensure',
  // Never sent: it says what `resident.ensure` takes as `initial.settings`.
  'resident.set',
  'resident.status',
  'resident.stow',
  'sequence.list',
  'sequence.start',
  'zukan.list',
];

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
const isObject = (value: Json | undefined): value is { [key: string]: Json } =>
  !!value && typeof value === 'object' && !Array.isArray(value);

// Without the descriptions, which refuse nothing. A property may be called `description`:
// its value is a schema, not words.
const rules = (value: Json): Json =>
  Array.isArray(value)
    ? value.map(rules)
    : isObject(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .filter((key) => key !== 'description' || typeof value[key] !== 'string')
            .map((key) => [key, rules(value[key]!)]),
        )
      : value;

const installed = (): { [id: string]: Json } => {
  const answer = JSON.parse(execFileSync(cliPath(), ['schema'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
  const all: ReadonlyArray<{ id: string; inputSchema: Json }> = answer.result.operations;
  return Object.fromEntries(
    OPERATIONS.flatMap((id) => {
      const operation = all.find((each) => each.id === id);
      return operation ? [[id, rules(operation.inputSchema)]] : [];
    }),
  );
};

// Every place the two differ, by path.
const differences = (at: string, before: Json | undefined, now: Json | undefined): string[] => {
  if (JSON.stringify(before) === JSON.stringify(now)) return [];
  if (isObject(before) && isObject(now)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(now)])].sort();
    return keys.flatMap((key) => differences(at ? `${at} > ${key}` : key, before[key], now[key]));
  }
  const words = (value: Json | undefined) =>
    value === undefined ? 'nothing' : JSON.stringify(value).slice(0, 200).trim();
  return [`${at}: ${words(before)} -> ${words(now)}`];
};

const now = installed();
const missing = OPERATIONS.filter((id) => !(id in now));
if (missing.length) {
  console.error(`the installed CLI (${cliPath()}) has no ${missing.join(', ')}`);
  process.exit(1);
}
if (process.argv.includes('--check')) {
  const found = differences('', JSON.parse(fs.readFileSync(SNAPSHOT, 'utf8')), now);
  if (found.length) {
    console.error(`${found.length} difference(s) between the snapshot and ${cliPath()}:\n  ${found.join('\n  ')}`);
    console.error('Run `npm run contract`, then the tests: they fail where the proxy has to follow.');
    process.exit(1);
  }
  console.log(`ok (${OPERATIONS.length} operations as in ${cliPath()})`);
} else {
  fs.mkdirSync(path.dirname(SNAPSHOT), { recursive: true });
  fs.writeFileSync(SNAPSHOT, `${JSON.stringify(now, null, 1)}\n`);
  console.log(`wrote ${path.relative(root, SNAPSHOT)} (${OPERATIONS.length} operations)`);
}
