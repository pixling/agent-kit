// Fails any test during which the fake CLI refused a request by the app's schemas. The
// proxy swallows a refusal, so without this only a log line would say so. Loaded before
// every test file (vite.config.ts): the fake writes to $FAKE_CONTRACT_LOG, which every
// process a test starts inherits, and does not run without it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach } from 'vite-plus/test';

process.env.FAKE_CONTRACT_LOG ??= path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pixling-contract-')), 'refused');
const file = process.env.FAKE_CONTRACT_LOG;

// What was refused since the last look, for a test that means it to be.
export const takeRefused = (): string[] => {
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  fs.rmSync(file);
  return lines;
};

const noneRefused = () => {
  const refused = takeRefused();
  if (refused.length) throw new Error(`the app would refuse what the proxy sent:\n  ${refused.join('\n  ')}`);
};
afterEach(noneRefused);
// What a detached process sent after the last test.
afterAll(noneRefused);
