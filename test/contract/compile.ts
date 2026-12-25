// Turns the app's input schemas (operations.json) into plain validator code, once before a
// test run (vite.config.ts): a hook test starts the fake CLI anew for every event, and
// compiling the schemas each time would slow it down enough to upset the tests on time.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Ajv } from 'ajv';
import { VALIDATORS } from './validate.mjs';

const standalone = createRequire(import.meta.url)('ajv/dist/standalone').default;
const UUID = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

export default function setup(): void {
  const schemas: Record<string, object> = JSON.parse(
    fs.readFileSync(new URL('./operations.json', import.meta.url), 'utf8'),
    // The one format in use, as a pattern: ajv has no formats of its own.
    (_key, value) => {
      if (value?.format !== 'uuid') return value;
      const { format: _, ...rest } = value;
      return { ...rest, pattern: UUID };
    },
  );
  // Not strict: the schemas are the app's, not ours to correct.
  const ajv = new Ajv({ allErrors: true, strict: false, code: { source: true } });
  for (const [id, schema] of Object.entries(schemas)) ajv.addSchema(schema, id);
  const code: string = standalone(ajv, Object.fromEntries(Object.keys(schemas).map((id) => [id, id])));
  fs.mkdirSync(path.dirname(VALIDATORS), { recursive: true });
  const tmp = `${VALIDATORS}.${process.pid}`;
  fs.writeFileSync(tmp, code);
  fs.renameSync(tmp, VALIDATORS);
}
