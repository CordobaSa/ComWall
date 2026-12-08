// Regresión F0-009 de quality-gate --notify-gemini (TaskCompleted):
// el dispatch-handoff que lanza no hereda las variables CLAUDE* de la sesión
// de Claude Code ni VEKTOR_ENVELOPE_ID (con ninguna combinación de
// mayúsculas), y conserva el resto del entorno.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { notifyEnv, notifyGemini } from '../lib/gate/hooks.mjs';
import { cleanupTemps, makeRepo, tempDir } from './fixtures/guard/helpers.mjs';

after(cleanupTemps);

const F = Number(process.env.VEKTOR_TEST_TIME_FACTOR) || (process.env.CI ? 3 : 1);
const ID = 'F0-ALPHA-001';

const INHERITED = {
  CLAUDECODE: '1',
  CLAUDE_CODE_ENABLE_TASKS: '0',
  CLAUDE_PROJECT_DIR: 'ruta-del-checkout',
  claude_code_entrypoint: 'cli',
  VEKTOR_ENVELOPE_ID: 'env_otro',
  Vektor_Envelope_Id: 'env_otro_2',
  VEKTOR_KEEP_ME: 'si',
  ORCH_GEMINI_API_KEY: 'valor-de-prueba',
};

describe('notifyEnv', () => {
  test('quita CLAUDE* y VEKTOR_ENVELOPE_ID sin distinguir mayúsculas; conserva el resto', () => {
    const out = notifyEnv({ PATH: 'p', ...INHERITED, UNDEF: undefined });
    assert.deepEqual(Object.keys(out).sort(), ['ORCH_GEMINI_API_KEY', 'PATH', 'VEKTOR_KEEP_ME']);
  });
});

describe('notifyGemini', () => {
  test('el hijo lanzado no recibe CLAUDE* ni VEKTOR_ENVELOPE_ID', async () => {
    const root = makeRepo(`feat/${ID}`);
    const dir = tempDir('vektor-f0009-scripts-');
    const marker = join(dir, 'entorno.json');
    writeFileSync(
      join(dir, 'dispatch-handoff.mjs'),
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, JSON.stringify({ argv: process.argv.slice(2), keys: Object.keys(process.env) }));\n`,
    );
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (/^(CLAUDE|VEKTOR_)/i.test(k)) delete env[k];
    Object.assign(env, INHERITED);
    const res = notifyGemini({ cwd: root }, { scriptsDir: dir, env });
    assert.equal(res.launched, true, res.reason);
    for (let i = 0; i < 100 * F && !existsSync(marker); i++) await sleep(50);
    const got = JSON.parse(readFileSync(marker, 'utf8'));
    assert.deepEqual(got.argv, ['--from', 'claude', '--detach', '--ticket', ID]);
    const keys = got.keys.map((k) => k.toUpperCase());
    assert.deepEqual(keys.filter((k) => k.startsWith('CLAUDE')), [], 'sin variables CLAUDE*');
    assert.ok(!keys.includes('VEKTOR_ENVELOPE_ID'), 'sin VEKTOR_ENVELOPE_ID');
    assert.ok(keys.includes('VEKTOR_KEEP_ME'), 'conserva el resto del entorno');
  });
});
