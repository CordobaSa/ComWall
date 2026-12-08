// Pruebas de session-sync.mjs (F0-008 y F0-008b) en sus tres modos: claude
// (SessionStart de Claude Code), gemini (SessionStart de Antigravity, solo en
// la sesión raíz) y cli (npm run session:start). F0-008b: la sincronización no
// ejecuta la compuerta del outbox y las definiciones salen de definitions_ref.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { BUS, MACHINE_A, MACHINE_B, cleanupTemps, copyBusTo, fakeGateSource, gateCalls, git, tempDir, write } from './git-state-fixture.test.mjs';
import { initBus, runOp } from '../bus.mjs';
import { listOutbox, writeOutbox } from '../lib/git-state.mjs';
import { buildSummary, clampBytes } from '../lib/session/summary.mjs';
import { SYNC_OPTIONS } from '../session-sync.mjs';
import { SESSION_SYNC, commitFiles, prepare, runNode, scaled, testEnv } from './fixtures/gate/helpers.mjs';

after(cleanupTemps);

// Margen amplio: estas pruebas comprueban el resumen sincronizado, no el corte por tiempo.
const SLOW_OK = () => testEnv({ VEKTOR_SESSION_SYNC_TIMEOUT_MS: String(scaled(60_000)) });

// skipOutboxGate lo añade a syncBus otro ticket: hasta entonces la prueba de
// extremo a extremo no puede comprobar nada y se omite (la opción es aditiva).
const BUS_SKIPS_OUTBOX_GATE = readFileSync(BUS, 'utf8').includes('skipOutboxGate');

/** Dos máquinas: A trabaja en ALPHA; Gemini (desde B) encola un sobre para Claude en DELTA. */
async function board() {
  const repos = prepare({ clones: 2 });
  const [a, b] = repos.roots;
  await initBus(a);
  await runOp(a, 'claim', { ticket_id: 'F0-ALPHA-001' }, { orchestrator: 'claude' });
  await runOp(a, 'start', { ticket_id: 'F0-ALPHA-001' }, { orchestrator: 'claude' });
  await runOp(b, 'dispatch', { envelope: { ticket_id: 'F0-DELTA-001', to: 'claude', intent: 'build', assigned_subagent: 'workers-backend-builder' } }, { orchestrator: 'gemini' });
  return repos;
}

describe('session-sync', () => {
  test('--agent claude: JSON hookSpecificOutput con el resumen, vista materializada', async () => {
    const { roots } = await board();
    const [a] = roots;
    git(a, 'checkout', '-q', '-b', 'feat/F0-ALPHA-001');
    const r = await runNode(SESSION_SYNC, ['--agent', 'claude'], { env: SLOW_OK(), input: { session_id: 's', cwd: a, hook_event_name: 'SessionStart', source: 'startup' } });
    assert.equal(r.code, 0, r.err);
    const out = JSON.parse(r.out);
    assert.equal(out.hookSpecificOutput.hookEventName, 'SessionStart');
    const text = out.hookSpecificOutput.additionalContext;
    assert.ok(Buffer.byteLength(text) < 2048, `${Buffer.byteLength(text)} bytes`);
    assert.match(text, new RegExp(`máquina ${MACHINE_A}`));
    assert.match(text, /Ticket activo de esta sesión: F0-ALPHA-001/);
    assert.match(text, /F0-ALPHA-001 \[in_progress\] arriendo tuyo/);
    assert.match(text, /Sobres en cola para ti: 1 en cola/);
    assert.match(text, /F0-DELTA-001 build → workers-backend-builder \(de gemini/);
    assert.doesNotMatch(text, /sin sincronizar/);
    const view = JSON.parse(readFileSync(join(a, '.orchestrator', 'board.json'), 'utf8'));
    assert.equal(view.tickets['F0-ALPHA-001'].status, 'in_progress');
    assert.equal(git(a, 'status', '--porcelain'), '', 'la vista está ignorada por Git');
  });

  test('--agent gemini: injectSteps solo en la sesión raíz; en un subagente, stdout vacío', async () => {
    const { roots } = await board();
    const [, b] = roots;
    const agentsDir = join(b, '.agents');
    mkdirSync(agentsDir, { recursive: true }); // cwd del hook en Antigravity
    const common = { workspacePaths: [b], hookEventName: 'SessionStart', modelName: 'auto' };
    const root = await runNode(SESSION_SYNC, ['--agent', 'gemini'], { env: SLOW_OK(), cwd: agentsDir, input: { ...common, conversationId: 'c-1', rootConversationId: 'c-1' } });
    assert.equal(root.code, 0, root.err);
    const out = JSON.parse(root.out);
    assert.equal(out.injectSteps.length, 1);
    const text = out.injectSteps[0].systemMessage.systemMessage;
    assert.equal(typeof text, 'string');
    assert.match(text, new RegExp(`máquina ${MACHINE_B}`));
    assert.match(text, /resumen para Gemini/);
    assert.match(text, /Sobres en cola para ti: ninguno/);
    assert.match(text, /Tus tickets en curso o reanudables: ninguno/, 'ALPHA es de Claude en otra máquina con arriendo vigente');

    const sub = await runNode(SESSION_SYNC, ['--agent', 'gemini'], { env: SLOW_OK(), cwd: agentsDir, input: { ...common, conversationId: 'c-2', rootConversationId: 'c-1' } });
    assert.equal(sub.code, 0);
    assert.equal(sub.out, '', 'nunca "{}": en Antigravity un "{}" puede bloquear');
  });

  test('--agent cli: texto con ambas colas y el outbox pendiente', async () => {
    const { roots } = await board();
    const [a] = roots;
    writeOutbox(a, 'publish', { args: { ticket_id: 'F0-ALPHA-001' }, ctx: { machine_id: MACHINE_A, orchestrator: 'claude' } });
    const r = await runNode(SESSION_SYNC, ['--agent', 'cli', '--root', a], { env: SLOW_OK() });
    assert.equal(r.code, 0, r.err);
    assert.ok(!r.out.trim().startsWith('{'));
    assert.match(r.out, /resumen para esta máquina/);
    assert.match(r.out, /Sobres para claude: 1 en cola/);
    assert.match(r.out, /Sobres para gemini: ninguno/);
    assert.ok(Buffer.byteLength(r.out) < 2048);
  });

  test('sin red: último estado conocido y aviso; fuera de un repo: resumen mínimo; nunca falla', async () => {
    const { roots, base } = await board();
    const [a] = roots;
    git(a, 'remote', 'set-url', 'origin', join(base, 'no-existe.git'));
    const r = await runNode(SESSION_SYNC, ['--agent', 'cli', '--root', a], { env: SLOW_OK() });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /sin sincronizar \(sin red\): se muestra el último estado conocido/);
    assert.match(r.out, /F0-ALPHA-001 \[in_progress\]/);

    const lone = tempDir('vektor-f0008-norepo-');
    const c = await runNode(SESSION_SYNC, ['--agent', 'claude'], { input: { cwd: lone } });
    assert.equal(c.code, 0);
    assert.match(JSON.parse(c.out).hookSpecificOutput.additionalContext, /no se pudo preparar el resumen/);
    const bad = await runNode(SESSION_SYNC, ['--agent', 'nadie']);
    assert.equal(bad.code, 0, 'un hook mal configurado no bloquea la sesión');
  });

  test('sincronización que tarda demasiado: se corta y se usa el último estado', async () => {
    const { roots } = await board();
    const [a] = roots;
    const r = await runNode(SESSION_SYNC, ['--agent', 'cli', '--root', a], { env: testEnv({ VEKTOR_SESSION_SYNC_TIMEOUT_MS: '1' }) });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /la sincronización superó/);
    assert.ok(existsSync(join(a, '.orchestrator', '.local', 'view.json')));
  });

  test('la sincronización del arranque pide a syncBus que no ejecute la compuerta del outbox', () => {
    assert.equal(SYNC_OPTIONS.skipOutboxGate, true);
    assert.ok(Object.isFrozen(SYNC_OPTIONS));
  });

  test('un publish pendiente en el outbox no ejecuta la compuerta dentro del hook de inicio', { skip: !BUS_SKIPS_OUTBOX_GATE && 'bus.mjs aún no admite skipOutboxGate' }, async () => {
    const repos = prepare();
    const [a] = repos.roots;
    const ID = 'F0-ALPHA-001';
    const branch = `feat/${ID}`;
    await runOp(a, 'claim', { ticket_id: ID }, { orchestrator: 'claude' });
    git(a, 'checkout', '-q', '-b', branch);
    const head = commitFiles(a, { 'src/alpha/a.ts': 'export const a = 1;\n' });
    writeOutbox(a, 'publish', {
      args: {
        ticket_id: ID, summary: 'hecho', evidence: [{ ac_id: 'AC1', evidence: 'a' }, { ac_id: 'AC2', evidence: 'b' }],
        gate: { passed: true, report: 'pasó' }, envelope_id: 'env_SESSIONGATE1', branch, commit: head,
      },
      ctx: { machine_id: MACHINE_A, orchestrator: 'claude', actor: 'claude' },
      push: { commit: head, ref: branch },
    });
    // Copia de los scripts con una compuerta falsa que anota cada llamada.
    const dir = tempDir('vektor-f0008b-scripts-');
    const log = join(dir, 'gate-calls.jsonl');
    const { scripts } = copyBusTo(dir, { gate: fakeGateSource(log) });
    const r = await runNode(join(scripts, 'session-sync.mjs'), ['--agent', 'cli', '--root', a], { env: SLOW_OK() });
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(gateCalls(log), [], 'la compuerta no corre en el arranque de sesión');
    assert.equal(listOutbox(a).length, 1, 'el publish sigue pendiente para npm run bus -- sync');
    assert.match(r.out, /outbox con 1 operación/);
  });

  test('con definitions_ref, el resumen usa las definiciones del ref confirmado, no las del árbol de trabajo', async () => {
    const repos = prepare({ config: { definitions_ref: 'origin/develop' } });
    const [a] = repos.roots;
    await runOp(a, 'claim', { ticket_id: 'F0-ALPHA-001' }, { orchestrator: 'claude' });
    await runOp(a, 'start', { ticket_id: 'F0-ALPHA-001' }, { orchestrator: 'claude' });
    // El contrato del árbol de trabajo está roto (sin confirmar): no debe leerse.
    write(a, '.orchestrator/contracts/tickets/F0.json', '{ roto');
    const r = await runNode(SESSION_SYNC, ['--agent', 'claude'], { env: SLOW_OK(), input: { session_id: 's', cwd: a } });
    assert.equal(r.code, 0, r.err);
    const text = JSON.parse(r.out).hookSpecificOutput.additionalContext;
    assert.doesNotMatch(text, /definiciones de tickets no válidas/);
    assert.match(text, /F0-ALPHA-001 \[in_progress\] arriendo tuyo/);
    assert.doesNotMatch(text, /sin sincronizar/);
  });

  test('el resumen se acota a menos de 2 KB aunque haya muchos tickets', () => {
    const tickets = {};
    for (let i = 0; i < 300; i++) {
      tickets[`F9-T-${String(i).padStart(3, '0')}`] = { status: i % 2 ? 'review' : 'blocked', circuit_open: i % 3 === 0, lease: null };
    }
    const text = buildSummary('cli', {
      state: { board: { tickets }, queues: { 'to-claude': { envelopes: [] }, 'to-gemini': { envelopes: [] } } },
      machine: { machine_id: MACHINE_A },
      exists: true,
      ref: 'f'.repeat(64),
      pending: 3,
    });
    assert.ok(Buffer.byteLength(text) < 2048);
    assert.match(text, /CIRCUITO ABIERTO/);
    assert.ok(Buffer.byteLength(clampBytes('ñ'.repeat(5000))) <= 1900);
  });
});
