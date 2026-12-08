// Verificación adversarial de F0-007b sobre gemini-review.mjs.
//   V1. Con --output-format stream-json el veredicto viaja en el ÚLTIMO evento
//       (result). Una sesión larga puede superar el límite de captura de
//       runProcess: si solo se guardara el principio de la salida, el result
//       se perdería y una revisión correcta acabaría en revisión manual.
//   V2. El agy revisor no hereda VEKTOR_TICKET ni VEKTOR_ENVELOPE_ID del
//       proceso que lanzó el runner (el claude de otro ticket, vía el hook
//       TaskCompleted): la sesión de Gemini no debe creer que trabaja en él.
// Nunca se lanzan agy, gh ni la API reales.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';

import { reviewConfig, runAgy } from '../gemini-review.mjs';
import { cleanEnv, cleanupTemps, tempDir } from './git-state-fixture.test.mjs';
import { ALPHA, FAKE_AGY, lines } from './fixtures/dispatch/helpers.mjs';

after(cleanupTemps);

const BIN = { cmd: process.execPath, args: [FAKE_AGY] };

async function callAgy(extraEnv = {}) {
  const root = tempDir('vektor-agy-verify-');
  const log = join(root, 'agy.ndjson');
  const r = await runAgy({
    root,
    bin: BIN,
    prompt: 'Revisa F0-ALPHA-001.',
    envelope: { envelope_id: 'env_VERIFY00001', ticket_id: ALPHA },
    cfg: reviewConfig({}),
    env: cleanEnv({ FAKE_AGY_LOG: log, FAKE_AGY_MODE: 'approve', ...extraEnv }),
  });
  return { r, calls: lines(log) };
}

describe('runAgy: salida stream-json larga', () => {
  test('el evento result final se lee aunque la salida supere el límite de captura (32 MB)', async () => {
    const { r } = await callAgy({ FAKE_AGY_FLOOD_BYTES: String(34 * 1024 * 1024) });
    assert.equal(r.ok, true, r.reason);
    assert.equal(JSON.parse(r.text).verdict, 'approve');
  });
});

describe('runAgy: entorno del agy revisor', () => {
  test('no hereda VEKTOR_TICKET ni VEKTOR_ENVELOPE_ID (con ninguna combinación de mayúsculas) y recibe VEKTOR_ORCHESTRATOR=gemini', async () => {
    const { r, calls } = await callAgy({ VEKTOR_TICKET: 'F0-OTRO-999', vektor_envelope_id: 'env_AJENO000001', VEKTOR_ORCHESTRATOR: 'claude' });
    assert.equal(r.ok, true, r.reason);
    assert.deepEqual(calls[0].vektor_env, { VEKTOR_ORCHESTRATOR: 'gemini' });
  });
});
