// Pruebas de las operaciones puras de lib/board.mjs (sin Git).

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';

import {
  OPS, PreconditionError, TRANSITIONS, applyOp, claimTicket, consumeEnvelope, dispatchEnvelope, emptyState,
  ensureTickets, failEnvelope, loadDefinitions, markDispatched, patternWithin, prepareState, promoteReady,
  publishHandoff, releaseTicket, resetCircuit, setStatus, startTicket, takeover, trimReport,
} from '../lib/board.mjs';
import { validateState } from '../lib/git-state.mjs';
import { MACHINE_A, MACHINE_B, TICKETS, cleanupTemps, defsOf, tempDir, write } from './git-state-fixture.test.mjs';

after(cleanupTemps);

const DEFS = defsOf();
const T0 = Date.parse('2026-12-07T18:00:00.000Z');
let seq = 0;
const ids = { envelope: () => `env_TEST${String(++seq).padStart(6, '0')}` };
const ctx = (over = {}) => ({ now: T0, machine_id: MACHINE_A, orchestrator: 'claude', ids, ...over });
const ctxB = (over = {}) => ctx({ machine_id: MACHINE_B, ...over });
const hours = (h) => T0 + h * 3600e3;

/** Comprueba que la operación lanza PreconditionError con ese código; devuelve el error. */
function rejects(fn, code) {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof PreconditionError, `se esperaba PreconditionError y llegó ${err?.name}: ${err?.message}`);
    assert.equal(err.code, code, err.message);
    return err;
  }
  assert.fail(`se esperaba PreconditionError ${code}`);
}

const base = () => prepareState(emptyState(), DEFS, ctx());
const valid = (s) => {
  validateState(s);
  return s;
};

describe('alta y preparación', () => {
  test('ensureTickets añade los definidos como backlog con su entrada de historial', () => {
    const s = ensureTickets(emptyState(), DEFS, ctx());
    assert.deepEqual(Object.keys(s.board.tickets).sort(), Object.keys(DEFS).sort());
    for (const t of Object.values(s.board.tickets)) assert.equal(t.status, 'backlog');
    const h = s.handoffs['F0-ALPHA-001'];
    assert.equal(h.length, 1);
    assert.equal(h[0].from, null);
    assert.equal(h[0].to, 'backlog');
    assert.equal(h[0].machine_id, MACHINE_A);
    assert.equal(h[0].by, 'claude');
    valid(s);
    const again = ensureTickets(s, DEFS, ctx());
    assert.deepEqual(again, s, 'idempotente');
  });

  test('promoteReady pasa a ready solo si las dependencias están en merged', () => {
    const s = promoteReady(ensureTickets(emptyState(), DEFS, ctx()), DEFS, ctx());
    assert.equal(s.board.tickets['F0-ALPHA-001'].status, 'ready');
    assert.equal(s.board.tickets['F0-GAMMA-001'].status, 'backlog');
    valid(s);
  });

  test('las operaciones son puras: no modifican el estado recibido', () => {
    const s = base();
    const copy = structuredClone(s);
    claimTicket(s, DEFS, { ticket_id: 'F0-ALPHA-001' }, ctx());
    dispatchEnvelope(s, DEFS, { envelope: { ticket_id: 'F0-DELTA-001', to: 'claude', intent: 'build', assigned_subagent: 'workers-backend-builder' } }, ctx({ orchestrator: 'gemini' }));
    assert.deepEqual(s, copy);
  });
});

describe('claimTicket, takeover, releaseTicket y startTicket', () => {
  test('reclamo correcto: arriendo de 4 h, copia de allowed_files y rama', () => {
    const s = valid(claimTicket(base(), DEFS, { ticket_id: 'F0-ALPHA-001' }, ctx()));
    const t = s.board.tickets['F0-ALPHA-001'];
    assert.equal(t.status, 'claimed');
    assert.deepEqual(t.lease, { orchestrator: 'claude', machine_id: MACHINE_A, lease_until: new Date(hours(4)).toISOString() });
    assert.deepEqual(t.allowed_files, ['src/alpha/**']);
    assert.equal(t.branch, 'feat/F0-ALPHA-001');
    const last = s.handoffs['F0-ALPHA-001'].at(-1);
    assert.equal(last.from, 'ready');
    assert.equal(last.to, 'claimed');
  });

  test('precondiciones: definición, dependencias, orquestador', () => {
    rejects(() => claimTicket(base(), DEFS, { ticket_id: 'F0-NADA-001' }, ctx()), 'TICKET_NOT_DEFINED');
    rejects(() => claimTicket(base(), DEFS, { ticket_id: 'malo' }, ctx()), 'BAD_ARGUMENT');
    const e = rejects(() => claimTicket(base(), DEFS, { ticket_id: 'F0-GAMMA-001' }, ctx({ orchestrator: 'gemini' })), 'DEPS_NOT_MERGED');
    assert.deepEqual(e.details.missing, ['F0-ALPHA-001']);
    rejects(() => claimTicket(base(), DEFS, { ticket_id: 'F0-ALPHA-001' }, ctx({ orchestrator: null })), 'BAD_ARGUMENT');
    rejects(() => claimTicket(base(), DEFS, { ticket_id: 'F0-ALPHA-001' }, ctx({ machine_id: 'x' })), 'BAD_ARGUMENT');
  });

  test('arriendo vigente de otra máquina: LEASE_HELD; la misma máquina renueva', () => {
    const s = claimTicket(base(), DEFS, { ticket_id: 'F0-ALPHA-001' }, ctx());
    const e = rejects(() => claimTicket(s, DEFS, { ticket_id: 'F0-ALPHA-001' }, ctxB({ now: hours(1) })), 'LEASE_HELD');
    assert.match(e.message, /--takeover/);
    const renewed = claimTicket(s, DEFS, { ticket_id: 'F0-ALPHA-001' }, ctx({ now: hours(2) }));
    assert.equal(renewed.board.tickets['F0-ALPHA-001'].lease.lease_until, new Date(hours(6)).toISOString());
    assert.equal(renewed.handoffs['F0-ALPHA-001'].at(-1).subject, 'lease');
    valid(renewed);
  });

  test('arriendo vencido: otra máquina lo toma y queda registrado', () => {
    const s = claimTicket(base(), DEFS, { ticket_id: 'F0-ALPHA-001' }, ctx());
    const s2 = valid(claimTicket(s, DEFS, { ticket_id: 'F0-ALPHA-001' }, ctxB({ now: hours(5) })));
    assert.equal(s2.board.tickets['F0-ALPHA-001'].lease.machine_id, MACHINE_B);
    const last = s2.handoffs['F0-ALPHA-001'].at(-1);
    assert.equal(last.previous_lease.machine_id, MACHINE_A);
    assert.match(last.reason, /vencido/);
  });

  test('takeover explícito sobre un arriendo vigente deja historia', () => {
    const s = startTicket(claimTicket(base(), DEFS, { ticket_id: 'F0-ALPHA-001' }, ctx()), DEFS, { ticket_id: 'F0-ALPHA-001' }, ctx());
    const s2 = valid(takeover(s, DEFS, { ticket_id: 'F0-ALPHA-001', reason: 'cambio de PC' }, ctxB({ now: hours(1) })));
    const t = s2.board.tickets['F0-ALPHA-001'];
    assert.equal(t.status, 'in_progress');
    assert.equal(t.lease.machine_id, MACHINE_B);
    const last = s2.handoffs['F0-ALPHA-001'].at(-1);
    assert.equal(last.subject, 'lease');
    assert.match(last.reason, /Toma forzada.*cambio de PC/);
    assert.equal(last.previous_lease.machine_id, MACHINE_A);
  });

  test('solape de allowed_files con un ticket en curso: OVERLAP; con uno fusionado, no', () => {
    const s = claimTicket(base(), DEFS, { ticket_id: 'F0-ALPHA-001' }, ctx());
    const e = rejects(() => claimTicket(s, DEFS, { ticket_id: 'F0-BETA-001' }, ctxB()), 'OVERLAP');
    assert.deepEqual(e.details.overlap, ['F0-ALPHA-001']);
    // Delta no solapa
    valid(claimTicket(s, DEFS, { ticket_id: 'F0-DELTA-001' }, ctxB()));
    // Alpha en merged libera sus archivos
    const merged = structuredClone(s);
    merged.board.tickets['F0-ALPHA-001'].status = 'merged';
    valid(claimTicket(merged, DEFS, { ticket_id: 'F0-BETA-001' }, ctxB()));
    // ... y desbloquea a Gamma, que depende de Alpha
    valid(claimTicket(merged, DEFS, { ticket_id: 'F0-GAMMA-001' }, ctxB({ orchestrator: 'gemini' })));
  });

  test('estado no reclamable y circuito abierto', () => {
    const s = structuredClone(base());
    s.board.tickets['F0-ALPHA-001'].status = 'review';
    rejects(() => claimTicket(s, DEFS, { ticket_id: 'F0-ALPHA-001' }, ctx()), 'BAD_STATUS');
    s.board.tickets['F0-ALPHA-001'].circuit_open = true;
    rejects(() => claimTicket(s, DEFS, { ticket_id: 'F0-ALPHA-001' }, ctx()), 'CIRCUIT_OPEN');
  });

  test('releaseTicket: claimed -> ready; in_progress queda reanudable sin arriendo', () => {
    const s = claimTicket(base(), DEFS, { ticket_id: 'F0-ALPHA-001' }, ctx());
    rejects(() => releaseTicket(s, DEFS, { ticket_id: 'F0-ALPHA-001' }, ctxB()), 'LEASE_HELD');
    const r = valid(releaseTicket(s, DEFS, { ticket_id: 'F0-ALPHA-001' }, ctx()));
    assert.equal(r.board.tickets['F0-ALPHA-001'].status, 'ready');
    assert.equal(r.board.tickets['F0-ALPHA-001'].lease, null);
    rejects(() => releaseTicket(r, DEFS, { ticket_id: 'F0-ALPHA-001' }, ctx()), 'NOT_CLAIMED');
    const p = startTicket(s, DEFS, { ticket_id: 'F0-ALPHA-001' }, ctx());
    const r2 = valid(releaseTicket(p, DEFS, { ticket_id: 'F0-ALPHA-001' }, ctx()));
    assert.equal(r2.board.tickets['F0-ALPHA-001'].status, 'in_progress');
    assert.equal(r2.board.tickets['F0-ALPHA-001'].lease, null);
    // reanudable desde otra máquina
    const r3 = valid(claimTicket(r2, DEFS, { ticket_id: 'F0-ALPHA-001' }, ctxB()));
    assert.equal(r3.board.tickets['F0-ALPHA-001'].lease.machine_id, MACHINE_B);
  });

  test('startTicket exige el arriendo propio y estado claimed', () => {
    const s = claimTicket(base(), DEFS, { ticket_id: 'F0-ALPHA-001' }, ctx());
    rejects(() => startTicket(s, DEFS, { ticket_id: 'F0-ALPHA-001' }, ctxB()), 'NOT_LEASE_OWNER');
    const p = valid(startTicket(s, DEFS, { ticket_id: 'F0-ALPHA-001' }, ctx()));
    assert.equal(p.board.tickets['F0-ALPHA-001'].status, 'in_progress');
    rejects(() => startTicket(p, DEFS, { ticket_id: 'F0-ALPHA-001' }, ctx()), 'BAD_STATUS');
    rejects(() => startTicket(base(), DEFS, { ticket_id: 'F0-DELTA-001' }, ctx()), 'NOT_CLAIMED');
  });
});

describe('publishHandoff', () => {
  const inProgress = () => {
    let s = claimTicket(base(), DEFS, { ticket_id: 'F0-ALPHA-001' }, ctx());
    s = startTicket(s, DEFS, { ticket_id: 'F0-ALPHA-001' }, ctx());
    return s;
  };
  const evidence = [
    { ac_id: 'AC1', evidence: 'node -e 0 -> exit 0' },
    { ac_id: 'AC2', evidence: 'revisado' },
  ];
  const args = (over = {}) => ({ ticket_id: 'F0-ALPHA-001', summary: 'Hecho.', evidence, gate: { passed: true, report: 'ok' }, ...over });

  test('compuerta en verde: review, historial con evidencia y sobre de revisión a Gemini', () => {
    const s = valid(publishHandoff(inProgress(), DEFS, args({ envelope_id: 'env_REVIEW0001', branch: 'feat/F0-ALPHA-001' }), ctx({ now: hours(1) })));
    const t = s.board.tickets['F0-ALPHA-001'];
    assert.equal(t.status, 'review');
    assert.equal(t.gate_attempts, 0);
    assert.equal(t.lease.lease_until, new Date(hours(5)).toISOString(), 'renueva el arriendo');
    const entry = s.handoffs['F0-ALPHA-001'].find((e) => e.to === 'review');
    assert.deepEqual(entry.evidence, evidence);
    assert.equal(entry.gate.passed, true);
    const q = s.queues['to-gemini'].envelopes;
    assert.equal(q.length, 1);
    assert.equal(q[0].envelope_id, 'env_REVIEW0001');
    assert.equal(q[0].intent, 'review');
    assert.equal(q[0].from, 'claude');
    assert.equal(q[0].to, 'gemini');
    assert.equal(q[0].assigned_subagent, 'vektor-architect');
    assert.equal(q[0].hop_count, 0);
    assert.deepEqual(q[0].allowed_files, ['src/alpha/**']);
    // idempotente: reenviar el mismo handoff (outbox) no duplica nada
    assert.deepEqual(publishHandoff(s, DEFS, args({ envelope_id: 'env_REVIEW0001' }), ctx()), s);
  });

  test('el sobre de vuelta lleva hop_count + 1 del sobre recibido', () => {
    let s = dispatchEnvelope(base(), DEFS, { envelope: { envelope_id: 'env_BUILD00001', ticket_id: 'F0-ALPHA-001', to: 'claude', intent: 'build', assigned_subagent: 'hud-frontend-builder' } }, ctx({ orchestrator: 'gemini' }));
    s = claimTicket(s, DEFS, { ticket_id: 'F0-ALPHA-001' }, ctx());
    s = valid(publishHandoff(s, DEFS, args({ envelope_id: 'env_REVIEW0002' }), ctx()));
    const back = s.queues['to-gemini'].envelopes[0];
    assert.equal(back.parent_envelope_id, 'env_BUILD00001');
    assert.equal(back.hop_count, 1);
  });

  test('precondiciones: arriendo de la máquina que llama, estado, evidencia completa y compuerta', () => {
    rejects(() => publishHandoff(inProgress(), DEFS, args(), ctxB()), 'NOT_LEASE_OWNER');
    rejects(() => publishHandoff(base(), DEFS, args(), ctx()), 'NOT_CLAIMED');
    const e = rejects(() => publishHandoff(inProgress(), DEFS, args({ evidence: [evidence[0]] }), ctx()), 'EVIDENCE_MISSING');
    assert.deepEqual(e.details.missing, ['AC2']);
    rejects(() => publishHandoff(inProgress(), DEFS, args({ evidence: [...evidence, { ac_id: 'AC9', evidence: 'x' }] }), ctx()), 'EVIDENCE_UNKNOWN_AC');
    rejects(() => publishHandoff(inProgress(), DEFS, args({ summary: ' ' }), ctx()), 'BAD_ARGUMENT');
    rejects(() => publishHandoff(inProgress(), DEFS, args({ gate: undefined }), ctx()), 'GATE_MISSING');
  });

  test('compuerta fallida: el error trae el estado a guardar; a la tercera, gate_failed', () => {
    let s = inProgress();
    const long = 'x'.repeat(20000);
    for (let i = 1; i <= 3; i++) {
      const e = rejects(() => publishHandoff(s, DEFS, args({ gate: { passed: false, report: `fallo ${i} ${long}` } }), ctx()), 'GATE_FAILED');
      assert.ok(e.state, 'el rechazo se registra');
      s = valid(e.state);
      assert.equal(s.board.tickets['F0-ALPHA-001'].gate_attempts, i);
      const last = s.handoffs['F0-ALPHA-001'].at(-1);
      assert.equal(last.gate.passed, false);
      assert.equal(last.gate.attempt, i);
      assert.ok(last.gate.report.length <= 8000, 'informe recortado');
      assert.match(last.gate.report, /recortados/);
      assert.match(e.message, new RegExp(`fallo ${i}`));
    }
    assert.equal(s.board.tickets['F0-ALPHA-001'].status, 'gate_failed');
    assert.equal(s.queues['to-gemini'].envelopes.length, 0, 'nada se encola sin compuerta');
  });

  test('trimReport conserva principio y final', () => {
    assert.equal(trimReport('corto'), 'corto');
    const r = trimReport('A'.repeat(5000) + 'B'.repeat(5000), 1000);
    assert.ok(r.startsWith('A') && r.endsWith('B') && r.length <= 1000);
  });
});

describe('dispatchEnvelope y circuito', () => {
  const g = (over = {}) => ctx({ orchestrator: 'gemini', ...over });
  const env = (over = {}) => ({ ticket_id: 'F0-DELTA-001', to: 'claude', intent: 'build', assigned_subagent: 'workers-backend-builder', ...over });

  test('sobre válido: allowed_files, criterios y contexto salen de la definición', () => {
    const s = valid(dispatchEnvelope(base(), DEFS, { envelope: env({ envelope_id: 'env_DISPATCH01' }) }, g()));
    const e = s.queues['to-claude'].envelopes[0];
    assert.equal(e.envelope_id, 'env_DISPATCH01');
    assert.equal(e.status, 'queued');
    assert.equal(e.from, 'gemini');
    assert.equal(e.branch, 'feat/F0-DELTA-001');
    assert.equal(e.base_ref, 'develop');
    assert.deepEqual(e.allowed_files, DEFS['F0-DELTA-001'].allowed_files);
    assert.deepEqual(e.acceptance_criteria, DEFS['F0-DELTA-001'].acceptance_criteria);
    assert.deepEqual(e.created_by, { orchestrator: 'gemini', machine_id: MACHINE_A });
    assert.equal(e.dispatched_by, null);
    assert.equal(s.board.tickets['F0-DELTA-001'].hops, 1);
    assert.equal(s.handoffs['F0-DELTA-001'].at(-1).envelope_id, 'env_DISPATCH01');
  });

  test('allowed_files fuera de la definición: rechazado; un subconjunto, aceptado', () => {
    const e = rejects(() => dispatchEnvelope(base(), DEFS, { envelope: env({ allowed_files: ['src/delta/**', 'src/otro/**'] }) }, g()), 'FILES_OUTSIDE_TICKET');
    assert.deepEqual(e.details.outside, ['src/otro/**']);
    rejects(() => dispatchEnvelope(base(), DEFS, { envelope: env({ allowed_files: ['src/**'] }) }, g()), 'FILES_OUTSIDE_TICKET');
    valid(dispatchEnvelope(base(), DEFS, { envelope: env({ allowed_files: ['src/delta/api/**', 'src/delta/a.ts'] }) }, g()));
    assert.ok(patternWithin('src/delta/x/**', ['src/delta/**']));
    assert.ok(!patternWithin('src/deltax/**', ['src/delta/**']));
  });

  test('sobre inválido rechazado con motivo legible', () => {
    const e = rejects(() => dispatchEnvelope(base(), DEFS, { envelope: env({ findings: [{ text: 'sin referencia' }], read_context: ['../secreto'] }) }, g()), 'ENVELOPE_INVALID');
    assert.match(e.message, /\$\.findings\[0\]/);
    assert.match(e.message, /\$\.read_context\[0\]/);
    rejects(() => dispatchEnvelope(base(), DEFS, { envelope: env({ intent: 'deploy' }) }, g()), 'BAD_ARGUMENT');
    rejects(() => dispatchEnvelope(base(), DEFS, { envelope: env({ to: 'gpt' }) }, g()), 'BAD_ARGUMENT');
    rejects(() => dispatchEnvelope(base(), DEFS, { envelope: env({ assigned_subagent: 'vektor-architect' }) }, g()), 'UNKNOWN_SUBAGENT');
    rejects(() => dispatchEnvelope(base(), DEFS, { envelope: env() }, ctx()), 'SAME_ORCHESTRATOR');
    rejects(() => dispatchEnvelope(base(), DEFS, { envelope: env({ parent_envelope_id: 'env_NOEXISTE1' }) }, g()), 'PARENT_UNKNOWN');
  });

  test('solape con un ticket en curso: build rechazado', () => {
    const s = claimTicket(base(), DEFS, { ticket_id: 'F0-ALPHA-001' }, ctx());
    rejects(() => dispatchEnvelope(s, DEFS, { envelope: env({ ticket_id: 'F0-BETA-001', assigned_subagent: 'hud-frontend-builder' }) }, g()), 'OVERLAP');
  });

  test('circuito: hop_count >= max_hops abre el circuito, bloquea el ticket y rechaza lo siguiente', () => {
    let s = base();
    // Ida y vuelta: G->C (0), C->G (1), G->C (2) se aceptan.
    s = dispatchEnvelope(s, DEFS, { envelope: env({ envelope_id: 'env_HOP0000000' }) }, g());
    s = dispatchEnvelope(s, DEFS, { envelope: { ticket_id: 'F0-DELTA-001', to: 'gemini', intent: 'review', assigned_subagent: 'vektor-architect', envelope_id: 'env_HOP0000001', parent_envelope_id: 'env_HOP0000000' } }, ctx());
    s = dispatchEnvelope(s, DEFS, { envelope: env({ intent: 'fix', envelope_id: 'env_HOP0000002', parent_envelope_id: 'env_HOP0000001', hop_count: 0 }) }, g());
    s = valid(s);
    assert.deepEqual(s.queues['to-claude'].envelopes.map((e) => e.hop_count), [0, 2], 'el llamante no puede bajar hop_count');
    assert.equal(s.board.tickets['F0-DELTA-001'].hops, 3);

    // El cuarto (hop_count 3) abre el circuito: el error trae el estado a guardar.
    const e = rejects(
      () => dispatchEnvelope(s, DEFS, { envelope: { ticket_id: 'F0-DELTA-001', to: 'gemini', intent: 'review', assigned_subagent: 'vektor-architect', envelope_id: 'env_HOP0000003' } }, ctx()),
      'CIRCUIT_OPEN',
    );
    assert.match(e.message, /reset-circuit F0-DELTA-001/);
    const blocked = valid(e.state);
    const t = blocked.board.tickets['F0-DELTA-001'];
    assert.equal(t.status, 'blocked');
    assert.equal(t.blocked_reason, 'circuit_open');
    assert.equal(t.circuit_open, true);
    assert.ok(!blocked.queues['to-gemini'].envelopes.some((x) => x.envelope_id === 'env_HOP0000003'), 'el sobre rechazado no se encola');
    assert.ok(
      blocked.queues['to-claude'].envelopes.filter((x) => x.status === 'circuit_open').length === 2,
      'los sobres pendientes quedan en circuit_open',
    );
    // Con el circuito abierto se rechaza sin más cambios.
    const again = rejects(() => dispatchEnvelope(blocked, DEFS, { envelope: env() }, g()), 'CIRCUIT_OPEN');
    assert.equal(again.state, undefined);
    rejects(() => setStatus(blocked, DEFS, { ticket_id: 'F0-DELTA-001', to: 'ready', reason: 'x' }, ctx({ actor: 'human' })), 'CIRCUIT_OPEN');
    rejects(() => claimTicket(blocked, DEFS, { ticket_id: 'F0-DELTA-001' }, ctx()), 'CIRCUIT_OPEN');

    // Solo una persona lo reabre.
    rejects(() => resetCircuit(blocked, DEFS, { ticket_id: 'F0-DELTA-001', reason: 'x' }, g()), 'HUMAN_ONLY');
    rejects(() => resetCircuit(blocked, DEFS, { ticket_id: 'F0-DELTA-001' }, ctx({ actor: 'human' })), 'BAD_ARGUMENT');
    const reset = valid(resetCircuit(blocked, DEFS, { ticket_id: 'F0-DELTA-001', reason: 'revisado a mano' }, ctx({ actor: 'human', orchestrator: null })));
    const rt = reset.board.tickets['F0-DELTA-001'];
    assert.equal(rt.circuit_open, false);
    assert.equal(rt.hops, 0);
    assert.equal(rt.status, blocked.board.tickets['F0-DELTA-001'].blocked_from);
    assert.equal(reset.handoffs['F0-DELTA-001'].at(-1).by, 'human');
    rejects(() => resetCircuit(reset, DEFS, { ticket_id: 'F0-DELTA-001', reason: 'x' }, ctx({ actor: 'human' })), 'CIRCUIT_NOT_OPEN');
    valid(dispatchEnvelope(reset, DEFS, { envelope: env({ intent: 'fix' }) }, g()));
  });

  test('fix sobre un ticket en review lo devuelve a in_progress', () => {
    let s = claimTicket(base(), DEFS, { ticket_id: 'F0-ALPHA-001' }, ctx());
    s = publishHandoff(s, DEFS, { ticket_id: 'F0-ALPHA-001', summary: 's', evidence: [{ ac_id: 'AC1', evidence: 'a' }, { ac_id: 'AC2', evidence: 'b' }], gate: { passed: true, report: '' } }, ctx());
    s = valid(dispatchEnvelope(s, DEFS, { envelope: { ticket_id: 'F0-ALPHA-001', to: 'claude', intent: 'fix', assigned_subagent: 'hud-frontend-builder', findings: [{ ac_id: 'AC1', text: 'falta x' }] } }, g()));
    assert.equal(s.board.tickets['F0-ALPHA-001'].status, 'in_progress');
    assert.equal(s.queues['to-claude'].envelopes[0].hop_count, 1);
  });
});

describe('ciclo de vida de los sobres', () => {
  const queued = () =>
    dispatchEnvelope(base(), DEFS, { envelope: { envelope_id: 'env_LIFE000001', ticket_id: 'F0-DELTA-001', to: 'claude', intent: 'build', assigned_subagent: 'workers-backend-builder' } }, ctx({ orchestrator: 'gemini' }));

  test('markDispatched solo desde queued y registra la máquina', () => {
    const s = valid(markDispatched(queued(), DEFS, { envelope_id: 'env_LIFE000001' }, ctxB({ now: hours(1) })));
    const e = s.queues['to-claude'].envelopes[0];
    assert.equal(e.status, 'dispatched');
    assert.deepEqual(e.dispatched_by, { machine_id: MACHINE_B, at: new Date(hours(1)).toISOString() });
    const err = rejects(() => markDispatched(s, DEFS, { envelope_id: 'env_LIFE000001' }, ctx()), 'ENVELOPE_NOT_QUEUED');
    assert.match(err.message, new RegExp(MACHINE_B));
    rejects(() => markDispatched(s, DEFS, { envelope_id: 'env_NOEXISTE1' }, ctx()), 'ENVELOPE_NOT_FOUND');
  });

  test('consumeEnvelope y failEnvelope', () => {
    const d = markDispatched(queued(), DEFS, { envelope_id: 'env_LIFE000001' }, ctx());
    const c = valid(consumeEnvelope(d, DEFS, { envelope_id: 'env_LIFE000001' }, ctx()));
    assert.equal(c.queues['to-claude'].envelopes[0].status, 'consumed');
    rejects(() => consumeEnvelope(c, DEFS, { envelope_id: 'env_LIFE000001' }, ctx()), 'ENVELOPE_NOT_PENDING');
    rejects(() => failEnvelope(d, DEFS, { envelope_id: 'env_LIFE000001' }, ctx()), 'BAD_ARGUMENT');
    const f = valid(failEnvelope(d, DEFS, { envelope_id: 'env_LIFE000001', reason: 'claude no instalado' }, ctx()));
    assert.equal(f.queues['to-claude'].envelopes[0].status, 'failed');
    const last = f.handoffs['F0-DELTA-001'].at(-1);
    assert.equal(last.subject, 'envelope');
    assert.equal(last.from, 'dispatched');
    assert.equal(last.to, 'failed');
    assert.equal(last.reason, 'claude no instalado');
  });
});

describe('setStatus y applyOp', () => {
  test('transiciones válidas e inválidas según la máquina de estados', () => {
    const h = ctx({ actor: 'human' });
    let s = claimTicket(base(), DEFS, { ticket_id: 'F0-ALPHA-001' }, ctx());
    rejects(() => setStatus(s, DEFS, { ticket_id: 'F0-ALPHA-001', to: 'merged', reason: 'x' }, h), 'BAD_TRANSITION');
    rejects(() => setStatus(s, DEFS, { ticket_id: 'F0-ALPHA-001', to: 'review', reason: 'x' }, h), 'BAD_TRANSITION');
    rejects(() => setStatus(s, DEFS, { ticket_id: 'F0-DELTA-001', to: 'claimed', reason: 'x' }, h), 'BAD_TRANSITION');
    rejects(() => setStatus(s, DEFS, { ticket_id: 'F0-ALPHA-001', to: 'in_progress' }, h), 'BAD_ARGUMENT');
    rejects(() => setStatus(s, DEFS, { ticket_id: 'F0-ALPHA-001', to: 'hecho', reason: 'x' }, h), 'BAD_ARGUMENT');
    s = setStatus(s, DEFS, { ticket_id: 'F0-ALPHA-001', to: 'blocked', reason: 'espera decisión' }, h);
    assert.equal(s.board.tickets['F0-ALPHA-001'].blocked_reason, 'espera decisión');
    s = setStatus(s, DEFS, { ticket_id: 'F0-ALPHA-001', to: 'in_progress', reason: 'decidido' }, h);
    assert.equal(s.board.tickets['F0-ALPHA-001'].blocked_reason, null);
    s = publishHandoff(s, DEFS, { ticket_id: 'F0-ALPHA-001', summary: 's', evidence: [{ ac_id: 'AC1', evidence: 'a' }, { ac_id: 'AC2', evidence: 'b' }], gate: { passed: true, report: '' } }, ctx());
    s = setStatus(s, DEFS, { ticket_id: 'F0-ALPHA-001', to: 'approved', reason: 'aprobado' }, ctx({ orchestrator: 'gemini' }));
    s = valid(setStatus(s, DEFS, { ticket_id: 'F0-ALPHA-001', to: 'merged', reason: 'PR fusionado' }, h));
    assert.equal(s.board.tickets['F0-ALPHA-001'].lease, null);
    rejects(() => setStatus(s, DEFS, { ticket_id: 'F0-ALPHA-001', to: 'ready', reason: 'x' }, h), 'BAD_TRANSITION');
    assert.deepEqual(TRANSITIONS.merged, []);
    // Con Alpha fusionado, Gamma pasa a ready.
    assert.equal(promoteReady(s, DEFS, ctx()).board.tickets['F0-GAMMA-001'].status, 'ready');
  });

  test('cada transición deja una entrada (quién, máquina, de, a, motivo, fecha) con secuencia continua', () => {
    let s = claimTicket(base(), DEFS, { ticket_id: 'F0-ALPHA-001' }, ctx());
    s = startTicket(s, DEFS, { ticket_id: 'F0-ALPHA-001' }, ctx());
    s = releaseTicket(s, DEFS, { ticket_id: 'F0-ALPHA-001' }, ctx());
    const h = s.handoffs['F0-ALPHA-001'];
    assert.deepEqual(h.map((e) => e.seq), h.map((_, i) => i + 1));
    for (const e of h) {
      for (const k of ['by', 'machine_id', 'from', 'to', 'reason', 'at']) assert.ok(k in e, `falta ${k}`);
    }
    valid(s);
  });

  test('applyOp despacha por nombre y rechaza operaciones desconocidas', () => {
    assert.ok(['claim', 'takeover', 'release', 'start', 'publish', 'dispatch', 'mark_dispatched', 'consume', 'fail', 'reset_circuit', 'set_status'].every((k) => typeof OPS[k] === 'function'));
    const s = applyOp(base(), DEFS, 'claim', { ticket_id: 'F0-ALPHA-001' }, ctx());
    assert.equal(s.board.tickets['F0-ALPHA-001'].status, 'claimed');
    rejects(() => applyOp(base(), DEFS, 'borrar_todo', {}, ctx()), 'BAD_ARGUMENT');
  });
});

describe('loadDefinitions', () => {
  test('lee, valida y normaliza; sin carpeta devuelve vacío', () => {
    const root = tempDir('vektor-defs-');
    assert.deepEqual(loadDefinitions(root), {});
    write(root, '.orchestrator/contracts/tickets/F0.json', { schema_version: 1, tickets: TICKETS.slice(0, 2) });
    write(root, '.orchestrator/contracts/tickets/F1.json', { schema_version: 1, tickets: TICKETS.slice(2) });
    write(root, '.orchestrator/contracts/tickets/LEEME.md', 'no es json');
    const defs = loadDefinitions(root);
    assert.deepEqual(Object.keys(defs).sort(), TICKETS.map((t) => t.id).sort());
    assert.deepEqual(defs['F0-BETA-001'].depends_on, []);
    assert.deepEqual(defs['F0-BETA-001'].read_context, []);
  });

  test('IDs duplicados, dependencias inexistentes y errores de esquema con ruta', () => {
    const root = tempDir('vektor-defs-');
    write(root, '.orchestrator/contracts/tickets/A.json', { schema_version: 1, tickets: [TICKETS[0], { ...TICKETS[3], depends_on: ['F0-NADA-001'] }] });
    write(root, '.orchestrator/contracts/tickets/B.json', { schema_version: 1, tickets: [TICKETS[0]] });
    write(root, '.orchestrator/contracts/tickets/C.json', { schema_version: 1, tickets: [{ ...TICKETS[1], allowed_files: ['src\\win\\**'] }] });
    write(root, '.orchestrator/contracts/tickets/D.json', '{ roto');
    assert.throws(
      () => loadDefinitions(root),
      (err) => {
        assert.equal(err.name, 'DefinitionsError');
        assert.match(err.message, /B\.json: el ticket F0-ALPHA-001 ya está definido en .*A\.json/);
        assert.match(err.message, /F0-DELTA-001 depende de F0-NADA-001, que no está definido/);
        assert.match(err.message, /C\.json no cumple el esquema ticket-defs:\n\s+- \$\.tickets\[0\]\.allowed_files\[0\]/);
        assert.match(err.message, /D\.json: JSON no válido/);
        return true;
      },
    );
  });
});
