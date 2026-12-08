// Pruebas de extremo a extremo del despacho (F0-007), con claude, agy y gh
// simulados por scripts Node sobre repos SHA-256 temporales:
//   1. Ida y vuelta completa: Gemini despacha -> hook Stop (desacoplado, < 1 s)
//      -> runner -> claude publica el handoff -> revisión -> approve -> PR.
//   2. Circuito: con request_changes, al tercer salto el bus abre el circuito
//      y rechaza el cuarto.
// La compuerta real (quality-gate.mjs) la construye F0-008: el claude simulado
// publica con el bus pasando gate {passed: true} (compuerta inyectada).

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

import { runOp } from '../bus.mjs';
import { cleanupTemps } from './git-state-fixture.test.mjs';
import {
  ALPHA, HANDOFF, RUNNER, assertHookFast, board, dayLog, dispatchBuild, envelopes, limit, lines, runNode, setup, testEnv, waitFor,
} from './fixtures/dispatch/helpers.mjs';

after(cleanupTemps);

const real = (p) => realpathSync.native(p).toLowerCase();
const ROOT_ID = 'c0ffee00-0000-4000-8000-0000000000aa';

describe('ida y vuelta Gemini -> Claude -> Gemini', () => {
  test('hook Stop -> runner -> claude publica -> revisión approve -> ticket approved con PR', async () => {
    const ctx = setup();
    const build = await dispatchBuild(ctx.root);
    assert.equal(build.hop_count, 0);

    const payload = { conversationId: ROOT_ID, rootConversationId: ROOT_ID, hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL', fullyIdle: true };
    const hook = await runNode(HANDOFF, ['--from', 'gemini', '--detach', '--root', ctx.root], {
      env: testEnv(ctx),
      cwd: join(ctx.root, '.orchestrator'),
      input: JSON.stringify(payload),
    });
    assert.equal(hook.code, 0);
    assert.equal(hook.stdout, '');
    await assertHookFast(assert, hook, ctx.root);

    await waitFor(() => board(ctx.root).board.tickets[ALPHA].status === 'approved', { timeout: limit(180_000), what: 'ticket aprobado' });
    await waitFor(() => /runner terminado/.test(dayLog(ctx.root)), { what: 'fin del runner' });

    const s = board(ctx.root);
    const b = envelopes(s, 'to-claude').find((e) => e.envelope_id === build.envelope_id);
    assert.equal(b.status, 'consumed');
    assert.equal(b.dispatched_by.machine_id, 'm_aaaaaaaa');
    const review = envelopes(s, 'to-gemini').at(-1);
    assert.equal(review.parent_envelope_id, build.envelope_id);
    assert.equal(review.hop_count, 1);
    assert.equal(review.status, 'consumed');
    assert.equal(s.board.tickets[ALPHA].hops, 2);

    // claude: una ejecución, desde la raíz, con el subagente y el worktree del ticket.
    const starts = lines(ctx.logs.claude).filter((l) => l.event === 'start');
    assert.equal(starts.length, 1);
    assert.equal(real(starts[0].cwd), real(ctx.root));
    assert.deepEqual(starts[0].argv.slice(0, 5), ['-p', '--agent', 'hud-frontend-builder', '--worktree', ALPHA]);
    const saved = JSON.parse(readFileSync(join(ctx.root, '.orchestrator', '.local', 'logs', `claude-${build.envelope_id}-1.json`), 'utf8'));
    assert.equal(saved.result.is_error, false);
    assert.equal(saved.exit_code, 0);

    // Revisión: agy recibió el diff de la rama del ticket.
    const [agy] = lines(ctx.logs.agy);
    assert.match(agy.prompt, /src\/alpha\/cambio-\d+\.txt/);
    // PR hacia develop, sin fusionar.
    const create = lines(ctx.logs.gh).find((g) => g.argv[1] === 'create').argv;
    assert.equal(create[create.indexOf('--head') + 1], `feat/${ALPHA}`);
    assert.equal(create[create.indexOf('--base') + 1], 'develop');
    // El runner soltó su candado.
    assert.equal(existsSync(join(ctx.root, '.orchestrator', '.local', 'locks', 'dispatch-runner.lock')), false);
  });
});

describe('circuito entre orquestadores', () => {
  test('request_changes repetido: al tercer salto se abre el circuito y el bus rechaza el cuarto', async () => {
    const ctx = setup();
    const build = await dispatchBuild(ctx.root);
    const env = testEnv(ctx, { FAKE_AGY_MODE: 'request_changes' });
    const r = await runNode(RUNNER, ['--root', ctx.root], { env, cwd: ctx.root, timeoutMs: limit(600_000) });
    assert.equal(r.code, 0, r.stderr);
    const sum = JSON.parse(r.stdout);

    const s = board(ctx.root);
    const t = s.board.tickets[ALPHA];
    assert.equal(t.circuit_open, true);
    assert.equal(t.status, 'blocked');
    assert.equal(t.blocked_reason, 'circuit_open');
    assert.equal(t.hops, 3, 'tres saltos registrados');

    // Saltos aceptados: build (0) -> revisión (1) -> fix (2). El cuarto (la
    // revisión con hop 3) lo rechaza el bus al publicar.
    const accepted = [...envelopes(s, 'to-claude'), ...envelopes(s, 'to-gemini')].sort((a, b) => a.hop_count - b.hop_count);
    assert.deepEqual(accepted.map((e) => [e.intent, e.hop_count]), [['build', 0], ['review', 1], ['fix', 2]]);
    const fix = accepted[2];
    assert.equal(fix.parent_envelope_id, accepted[1].envelope_id);
    assert.equal(fix.status, 'failed', 'el sobre fix termina failed: su handoff no pudo publicarse');
    const rejection = s.handoffs[ALPHA].find((h) => /Circuito abierto: el sobre .* tendría hop_count 3/.test(h.reason));
    assert.ok(rejection, 'el historial registra el rechazo del cuarto salto');
    const publishErr = lines(ctx.logs.claude).find((l) => l.event === 'publish_error');
    assert.equal(publishErr.code, 'CIRCUIT_OPEN');

    // claude: build + fix, sin reintentar con el circuito abierto.
    assert.equal(lines(ctx.logs.claude).filter((l) => l.event === 'start').length, 2);
    assert.deepEqual(sum.claude_runs.map((x) => x.outcome), ['published', 'circuit_open']);
    assert.equal(sum.reviews.length, 1);
    assert.equal(sum.reviews[0].action, 'fix_dispatched');

    // Cualquier despacho posterior también se rechaza hasta que una persona lo reabra.
    await assert.rejects(
      runOp(ctx.root, 'dispatch', { envelope: { ticket_id: ALPHA, to: 'claude', intent: 'fix', assigned_subagent: 'hud-frontend-builder' } }, { orchestrator: 'gemini' }),
      (err) => err.code === 'CIRCUIT_OPEN',
    );
    assert.ok(build.envelope_id);
  });
});
