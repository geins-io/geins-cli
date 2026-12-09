import { afterAll, beforeAll, expect, mock, test } from 'bun:test';
import { resolve, join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

const BIN = resolve(import.meta.dir, '../src/bin.ts');

// Under bun test, Bun.main is the test file, so the real selfInvocation would not start the CLI.
const realRuntime = { ...(await import('../src/runtime.ts')) };
mock.module('../src/runtime.ts', () => ({ ...realRuntime, selfInvocation: () => [process.execPath, BIN] }));

const home = mkdtempSync(join(tmpdir(), 'geins-wiring-test-'));
const isolated: Record<string, string> = { HOME: home, USERPROFILE: home, GEINS_API_URL: 'http://127.0.0.1:9/v2', NO_COLOR: '1' };
const cleared = ['GEINS_ACCOUNT', 'GEINS_ACCOUNT_NAME', 'GEINS_MODEL_DRIVEN', 'GEINS_OUTPUT_DIR'];
const saved = new Map<string, string | undefined>();

beforeAll(async () => {
  for (const name of [...Object.keys(isolated), ...cleared]) saved.set(name, process.env[name]);
  Object.assign(process.env, isolated);
  for (const name of cleared) delete process.env[name];
  (await import('../src/output/sink.ts')).setOutputDir(null);
});

afterAll(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

test('a command the copilot model wrote runs with the marker, and a template write is refused', async () => {
  const { executeGeinsCommand } = await import('../src/commands/copilot.ts');
  const result = await executeGeinsCommand('geins template upgrade --env dev --apply', 'model');
  expect(result.output).toContain('A person must run it in a terminal');
  expect(result.exitCode).toBe(1);
});
