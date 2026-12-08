// Pruebas de dispatch-handoff.mjs (F0-007): el hook Stop de Antigravity filtra
// subagentes, terminationReason y fullyIdle, retorna en < 1 s con stdout
// vacío (también con errores o con el stdin abierto) y lanza el runner
// desacoplado; el aviso de Claude (--from claude) solo lanza si hay revisiones
// en cola. claude, agy y gh son simuladores Node.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { shouldDispatchFromStop } from '../dispatch-handoff.mjs';
import { acquireLock, consumePending } from '../lib/dispatch/common.mjs';
import { cleanupTemps } from './git-state-fixture.test.mjs';
import {
  ALPHA, HANDOFF, assertHookFast, board, copySetup, dayLog, dispatchBuild, lines, publishWithFake, runNode, setup, testEnv, waitFor,
} from './fixtures/dispatch/helpers.mjs';

after(cleanupTemps);

const ROOT_ID = 'c0ffee00-0000-4000-8000-000000000001';
const stop = (over = {}) => ({
  conversationId: ROOT_ID,
  rootConversationId: ROOT_ID,
  hookEventName: 'Stop',
  executionNum: 1,
  terminationReason: 'NO_TOOL_CALL',
  fullyIdle: true,
  continuationActive: false,
  workspacePaths: ['/ruta/ficticia'],
  cwd: '/ruta/ficticia',
  ...over,
});

const runnerLock = (root) => join(root, '.orchestrator', '.local', 'locks', 'dispatch-runner.lock');

/** Espera a que el runner desacoplado termine (para no borrar su repo en marcha). */
const runnerDone = (root) =>
  waitFor(() => /runner terminado|ya hay un runner en marcha/.test(dayLog(root)) && !existsSync(runnerLock(root)), { what: 'fin del runner' });

describe('shouldDispatchFromStop', () => {
  test('solo el Stop del turno raíz, normal y sin tareas en segundo plano', () => {
    assert.equal(shouldDispatchFromStop(stop()).ok, true);
    assert.equal(shouldDispatchFromStop(stop({ conversationId: 'sub-1' })).ok, false, 'subagente');
    assert.equal(shouldDispatchFromStop(stop({ rootConversationId: undefined })).ok, false, 'sin rootConversationId');
    assert.equal(shouldDispatchFromStop(stop({ conversationId: '', rootConversationId: '' })).ok, false);
    for (const reason of ['ERROR', 'USER_CANCELED', 'MAX_INVOCATIONS', 'TERMINAL_STEP_TYPE', undefined]) {
      assert.equal(shouldDispatchFromStop(stop({ terminationReason: reason })).ok, false, String(reason));
    }
    assert.equal(shouldDispatchFromStop(stop({ fullyIdle: false })).ok, false);
    assert.equal(shouldDispatchFromStop(stop({ fullyIdle: 'true' })).ok, false);
    assert.equal(shouldDispatchFromStop(null).ok, false);
  });
});

describe('hook Stop de Antigravity (--from gemini --detach)', () => {
  const cases = [
    ['subagente', JSON.stringify(stop({ conversationId: 'sub-7' })), /Stop ignorado: Stop de un subagente/],
    ['terminationReason ERROR', JSON.stringify(stop({ terminationReason: 'ERROR' })), /Stop ignorado: terminationReason "ERROR"/],
    ['fullyIdle false', JSON.stringify(stop({ fullyIdle: false })), /Stop ignorado: fullyIdle/],
    ['stdin que no es JSON', '{no es json', /Stop ignorado: stdin del hook vacío/],
    ['stdin vacío', '', /Stop ignorado: stdin del hook vacío/],
  ];
  for (const [name, input, expected] of cases) {
    test(`${name}: no lanza nada, stdout vacío, exit 0 y < 1 s`, async () => {
      const ctx = setup();
      const r = await runNode(HANDOFF, ['--from', 'gemini', '--detach', '--root', ctx.root], { env: testEnv(ctx), cwd: join(ctx.root, '.orchestrator'), input });
      assert.equal(r.code, 0);
      assert.equal(r.stdout, '', 'Stop no imprime nada (ni siquiera "{}")');
      await assertHookFast(assert, r, ctx.root);
      assert.match(dayLog(ctx.root), expected);
      assert.doesNotMatch(dayLog(ctx.root), /runner lanzado/);
    });
  }

  test('Stop raíz, NO_TOOL_CALL y fullyIdle: lanza el runner desacoplado y retorna en < 1 s', async () => {
    const ctx = setup();
    const r = await runNode(HANDOFF, ['--from', 'gemini', '--detach', '--root', ctx.root], { env: testEnv(ctx), cwd: ctx.root, input: JSON.stringify(stop()) });
    assert.equal(r.code, 0);
    assert.equal(r.stdout, '');
    await assertHookFast(assert, r, ctx.root);
    assert.match(dayLog(ctx.root), /Stop: runner lanzado \(pid \d+\)/);
    await runnerDone(ctx.root);
  });

  test('stdin que nunca se cierra: igualmente retorna en < 1 s', async () => {
    const ctx = setup();
    const r = await runNode(HANDOFF, ['--from', 'gemini', '--detach', '--root', ctx.root], {
      env: testEnv(ctx),
      cwd: ctx.root,
      input: JSON.stringify(stop()),
      keepStdinOpen: true,
    });
    assert.equal(r.code, 0);
    assert.equal(r.stdout, '');
    await assertHookFast(assert, r, ctx.root);
    await runnerDone(ctx.root);
  });

  test('error interno (argumento desconocido): exit 0, stdout y stderr vacíos, < 1 s y queda registrado', async () => {
    const ctx = setup();
    const r = await runNode(HANDOFF, ['--from', 'gemini', '--detach', '--root', ctx.root, '--desconocido'], {
      env: testEnv(ctx),
      cwd: ctx.root,
      input: JSON.stringify(stop()),
    });
    assert.equal(r.code, 0);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, '', 'ninguna excepción visible');
    await assertHookFast(assert, r, ctx.root);
    assert.match(dayLog(ctx.root), /ERROR \[dispatch-handoff\].*argumento no reconocido: --desconocido/);
  });

  test('con un runner ya en marcha: no lanza otro, le deja la señal', async () => {
    const ctx = setup();
    const held = acquireLock(ctx.root, 'dispatch-runner.lock');
    try {
      consumePending(ctx.root);
      const r = await runNode(HANDOFF, ['--from', 'gemini', '--detach', '--root', ctx.root], { env: testEnv(ctx), cwd: ctx.root, input: JSON.stringify(stop()) });
      assert.equal(r.stdout, '');
      assert.match(dayLog(ctx.root), /Stop: ya hay un runner en marcha: se le avisa/);
      assert.equal(consumePending(ctx.root), true);
    } finally {
      held.release();
    }
  });
});

describe('aviso de Claude (--from claude)', () => {
  test('sin revisiones en cola: no lanza nada', async () => {
    const ctx = setup();
    await dispatchBuild(ctx.root);
    const r = await runNode(HANDOFF, ['--from', 'claude', '--ticket', ALPHA, '--detach', '--root', ctx.root], { env: testEnv(ctx), cwd: ctx.root });
    assert.equal(r.code, 0);
    assert.equal(r.stdout, '');
    assert.match(dayLog(ctx.root), /no hay revisiones en cola para Gemini/);
    assert.equal(lines(ctx.logs.agy).length, 0);
  });

  test('con la revisión del ticket en cola: lanza el procesamiento y Gemini aprueba', async () => {
    const t = setup();
    await dispatchBuild(t.root);
    assert.equal((await publishWithFake(t)).code, 0);
    const ctx = copySetup(t);
    // La revisión en cola es de ALPHA: el aviso de otro ticket no lanza nada.
    const other = await runNode(HANDOFF, ['--from', 'claude', '--ticket', 'F0-DELTA-001', '--detach', '--root', ctx.root], { env: testEnv(ctx), cwd: ctx.root });
    assert.equal(other.stdout, '');
    assert.match(dayLog(ctx.root), /aviso de Claude \(F0-DELTA-001\): no hay revisiones en cola/);
    const r = await runNode(HANDOFF, ['--from', 'claude', '--ticket', ALPHA, '--detach', '--root', ctx.root], { env: testEnv(ctx), cwd: ctx.root });
    assert.equal(r.code, 0);
    assert.equal(r.stdout, '');
    assert.match(dayLog(ctx.root), /aviso de Claude \(F0-ALPHA-001\): 1 revisión\(es\) en cola; runner lanzado/);
    await waitFor(() => board(ctx.root).board.tickets[ALPHA].status === 'approved', { what: 'ticket aprobado' });
    await runnerDone(ctx.root);
    assert.equal(lines(ctx.logs.agy).length, 1);
  });
});
