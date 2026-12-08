// Regresión del CI en Linux: el runner daba por publicado un sobre de
// corrección porque una revisión ANTERIOR del mismo ticket tenía la misma marca
// de tiempo que el despacho. handoffAfter ya no compara fechas.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { handoffAfter } from '../dispatch-runner.mjs';

const AT = '2026-12-08T00:28:20.000Z';

function state(envelopes) {
  return { queues: { 'to-gemini': { envelopes } } };
}

test('una revisión que ya existía antes de lanzar claude no cuenta como handoff nuevo', () => {
  const previa = { envelope_id: 'env_previa', ticket_id: 'F0-ALPHA-001', parent_envelope_id: 'env_build', created_at: AT };
  const fix = { envelope_id: 'env_fix', ticket_id: 'F0-ALPHA-001', created_at: AT };
  assert.equal(handoffAfter(state([previa]), fix, new Set(['env_previa'])), undefined);
});

test('cuenta la revisión hija del despacho o una que no existía antes', () => {
  const fix = { envelope_id: 'env_fix', ticket_id: 'F0-ALPHA-001', created_at: AT };
  const hija = { envelope_id: 'env_hija', ticket_id: 'F0-ALPHA-001', parent_envelope_id: 'env_fix', created_at: AT };
  const nueva = { envelope_id: 'env_nueva', ticket_id: 'F0-ALPHA-001', parent_envelope_id: null, created_at: AT };
  assert.equal(handoffAfter(state([hija]), fix, new Set(['env_hija'])).envelope_id, 'env_hija');
  assert.equal(handoffAfter(state([nueva]), fix, new Set()).envelope_id, 'env_nueva');
});

test('sin lista previa solo cuenta un hijo explícito; nunca sobres de otro ticket', () => {
  const fix = { envelope_id: 'env_fix', ticket_id: 'F0-ALPHA-001', created_at: AT };
  const todoConocido = { has: () => true };
  const suelta = { envelope_id: 'env_suelta', ticket_id: 'F0-ALPHA-001', created_at: AT };
  const otro = { envelope_id: 'env_otro', ticket_id: 'F0-DELTA-001', parent_envelope_id: 'env_fix', created_at: AT };
  assert.equal(handoffAfter(state([suelta]), fix, todoConocido), undefined);
  assert.equal(handoffAfter(state([otro]), fix, new Set()), undefined);
});
