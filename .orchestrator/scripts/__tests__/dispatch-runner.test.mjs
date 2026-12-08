// Pruebas de dispatch-runner.mjs (F0-007): resolución de binarios, candados,
// despacho por CAS (un sobre nunca se ejecuta dos veces), claude ausente,
// paralelismo con allowed_files disjuntos, límite diario, reintento y fallo,
// tiempo límite y entorno sin CLAUDE*. claude y agy son simuladores Node.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { runDispatch } from '../dispatch-runner.mjs';
import {
  acquireLock, childEnv, commandFromEnv, consumePending, lockStatus, pidAlive, resolveAgy, resolveClaude, setPending,
} from '../lib/dispatch/common.mjs';
import { cleanupTemps, tempDir } from './git-state-fixture.test.mjs';
import {
  ALPHA, FAKE_CLAUDE, RUNNER, board, dayLog, dispatchBuild, envelopes, limit, lines, runNode, setup, testEnv,
} from './fixtures/dispatch/helpers.mjs';

after(cleanupTemps);

const isWin = process.platform === 'win32';
const real = (p) => realpathSync.native(p).toLowerCase();
const DELTA = 'F0-DELTA-001';
const BETA = 'F0-BETA-001';

function touchExe(file) {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, isWin ? '' : '#!/bin/sh\nexit 0\n');
  if (!isWin) chmodSync(file, 0o755);
}

describe('resolución de binarios sin shell', () => {
  const exe = isWin ? 'claude.exe' : 'claude';

  test('VEKTOR_CLAUDE_CMD: array JSON o "none"', () => {
    assert.deepEqual(resolveClaude({ VEKTOR_CLAUDE_CMD: JSON.stringify([process.execPath, FAKE_CLAUDE]) }), {
      cmd: process.execPath,
      args: [FAKE_CLAUDE],
      source: 'VEKTOR_CLAUDE_CMD',
    });
    assert.equal(resolveClaude({ VEKTOR_CLAUDE_CMD: 'none', CLAUDE_BIN: process.execPath }), null);
    assert.throws(() => commandFromEnv({ X: 'claude' }, 'X'), /array JSON/);
  });

  test('CLAUDE_BIN: un .mjs se lanza con node; uno inexistente es "no disponible"', () => {
    const c = resolveClaude({ CLAUDE_BIN: FAKE_CLAUDE, PATH: '' });
    assert.equal(c.cmd, process.execPath);
    assert.deepEqual(c.args, [FAKE_CLAUDE]);
    assert.equal(resolveClaude({ CLAUDE_BIN: join(tempDir(), 'no-existe.exe'), PATH: '' }), null);
  });

  test(`${exe} en el PATH y, si no, el ejecutable nativo junto al shim de npm`, () => {
    const d = tempDir('vektor-bin-');
    const onPath = join(d, 'bin');
    touchExe(join(onPath, exe));
    assert.equal(resolveClaude({ PATH: onPath }).cmd, join(onPath, exe));

    const npm = join(d, 'npm');
    writeFileSync((mkdirSync(npm, { recursive: true }), join(npm, isWin ? 'claude.cmd' : 'claude')), 'shim');
    const native = join(npm, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', exe);
    touchExe(native);
    if (isWin) assert.equal(resolveClaude({ PATH: npm }).cmd, native, 'el .cmd no sirve sin shell: se usa claude.exe');
    assert.equal(resolveClaude({ PATH: join(d, 'vacio') }), null);
  });

  test('agy: PATH o ~/.gemini/bin (HOME/USERPROFILE redirigidos)', () => {
    const home = tempDir('vektor-home-');
    const agy = join(home, '.gemini', 'bin', isWin ? 'agy.exe' : 'agy');
    touchExe(agy);
    assert.equal(resolveAgy({ PATH: '', HOME: home, USERPROFILE: home }).cmd, agy);
    assert.equal(resolveAgy({ PATH: '', HOME: tempDir(), USERPROFILE: tempDir() }), null);
    assert.equal(resolveAgy({ VEKTOR_AGY_CMD: 'none', HOME: home, USERPROFILE: home }), null);
  });

  test('childEnv quita CLAUDE* y la clave de la API, y conserva el resto', () => {
    const env = childEnv({ PATH: 'x', CLAUDECODE: '1', claude_code_entrypoint: 'cli', CLAUDE_PROJECT_DIR: 'y', ORCH_GEMINI_API_KEY: 'k', GIT_DIR: 'z' }, { A: '1' });
    assert.deepEqual(env, { PATH: 'x', A: '1' });
    assert.equal(childEnv({ ORCH_GEMINI_API_KEY: 'k' }, {}, { keep: ['ORCH_GEMINI_API_KEY'] }).ORCH_GEMINI_API_KEY, 'k');
  });
});

describe('candados locales', () => {
  test('exclusivo, con caducidad y sustituible si su dueño murió', () => {
    const ctx = setup();
    const a = acquireLock(ctx.root, 'x.lock', { ttlMs: 60_000 });
    assert.ok(a);
    assert.equal(acquireLock(ctx.root, 'x.lock', { ttlMs: 60_000 }), null, 'segundo intento con el dueño vivo');
    assert.equal(lockStatus(ctx.root, 'x.lock').held, true);
    a.release();
    assert.equal(lockStatus(ctx.root, 'x.lock').held, false);

    // Candado huérfano: pid inexistente.
    const dir = join(ctx.root, '.orchestrator', '.local', 'locks');
    writeFileSync(join(dir, 'y.lock'), JSON.stringify({ pid: 2 ** 22 + 12345, at: new Date().toISOString() }));
    assert.equal(pidAlive(2 ** 22 + 12345), false);
    const b = acquireLock(ctx.root, 'y.lock', { ttlMs: 60_000 });
    assert.ok(b, 'un candado de un proceso muerto se sustituye');
    b.release();

    // Sin comprobar pid (lanzamiento): solo la caducidad.
    writeFileSync(join(dir, 'z.lock'), JSON.stringify({ pid: 2 ** 22 + 12345, at: new Date().toISOString() }));
    assert.equal(acquireLock(ctx.root, 'z.lock', { ttlMs: 60_000, checkPid: false }), null);
    const old = new Date(Date.now() - 120_000);
    utimesSync(join(dir, 'z.lock'), old, old);
    assert.ok(acquireLock(ctx.root, 'z.lock', { ttlMs: 60_000, checkPid: false }), 'caducado: se sustituye');
  });

  test('runner ocupado: no hace nada y deja la señal para el que está en marcha', async () => {
    const ctx = setup();
    await dispatchBuild(ctx.root);
    const held = acquireLock(ctx.root, 'dispatch-runner.lock');
    try {
      consumePending(ctx.root);
      const s = await runDispatch({ root: ctx.root, env: testEnv(ctx) });
      assert.equal(s.status, 'busy');
      assert.equal(consumePending(ctx.root), true, 'deja la señal de trabajo pendiente');
      assert.equal(lines(ctx.logs.claude).length, 0);
      assert.equal(envelopes(board(ctx.root), 'to-claude')[0].status, 'queued');
    } finally {
      held.release();
    }
    setPending(ctx.root);
  });
});

describe('despacho a Claude', () => {
  test('claude ausente: el sobre se queda en queued y se registra', async () => {
    const ctx = setup();
    const env0 = await dispatchBuild(ctx.root);
    const s = await runDispatch({ root: ctx.root, env: testEnv(ctx, { VEKTOR_CLAUDE_CMD: 'none', PATH: tempDir('vektor-path-') }) });
    assert.equal(s.claude_missing, true);
    assert.equal(s.claude_runs.length, 0);
    const e = board(ctx.root).queues['to-claude'].envelopes.find((x) => x.envelope_id === env0.envelope_id);
    assert.equal(e.status, 'queued');
    assert.equal(e.dispatched_by, null);
    assert.match(dayLog(ctx.root), /claude no está disponible en esta máquina/);
  });

  test('dos máquinas con su runner a la vez sobre el mismo sobre: solo una lo ejecuta (CAS)', async () => {
    const ctx = setup({ clones: 2 });
    const env0 = await dispatchBuild(ctx.root);
    // VEKTOR_BUS_TEST_DELAY_MS ensancha la ventana entre leer el estado y el
    // push: los dos runners ven el sobre en cola e intentan marcarlo.
    const env = testEnv(ctx, { FAKE_CLAUDE_SLEEP_MS: String(limit(1500)), VEKTOR_BUS_TEST_DELAY_MS: '700' });
    const [a, b] = await Promise.all(ctx.roots.map((r) => runNode(RUNNER, ['--root', r], { env, cwd: r })));
    assert.equal(a.code, 0, a.stderr);
    assert.equal(b.code, 0, b.stderr);
    const starts = lines(ctx.logs.claude).filter((l) => l.event === 'start');
    assert.equal(starts.length, 1, `claude se ejecutó ${starts.length} veces`);
    const sums = [a, b].map((o) => JSON.parse(o.stdout));
    assert.equal(sums.filter((x) => x.claude_runs.length === 1).length, 1);
    const loser = sums.find((x) => x.claude_runs.length === 0);
    assert.ok(
      loser.skipped.some((k) => k.envelope_id === env0.envelope_id && k.code === 'ENVELOPE_NOT_QUEUED'),
      `el perdedor intentó marcar el sobre y el CAS se lo negó: ${JSON.stringify(loser)}`,
    );
    const s = board(ctx.root);
    const e = s.queues['to-claude'].envelopes.find((x) => x.envelope_id === env0.envelope_id);
    assert.equal(e.status, 'consumed');
    const winner = e.dispatched_by.machine_id;
    assert.ok(['m_aaaaaaaa', 'm_bbbbbbbb'].includes(winner));
    // El historial registra un único paso a dispatched.
    assert.equal(s.handoffs[ALPHA].filter((h) => h.envelope_id === env0.envelope_id && h.to === 'dispatched').length, 1);
    // La revisión también se hizo una sola vez y el ticket quedó aprobado.
    assert.equal(lines(ctx.logs.agy).length, 1);
    assert.equal(s.board.tickets[ALPHA].status, 'approved');
  });

  test('dos runners en la misma máquina: uno trabaja y el otro solo avisa', async () => {
    const ctx = setup();
    await dispatchBuild(ctx.root);
    const env = testEnv(ctx, { FAKE_CLAUDE_MODE: 'noop', FAKE_CLAUDE_SLEEP_MS: String(limit(1500)) });
    const outs = await Promise.all([0, 1].map(() => runNode(RUNNER, ['--root', ctx.root], { env, cwd: ctx.root })));
    const sums = outs.map((o) => JSON.parse(o.stdout));
    assert.equal(lines(ctx.logs.claude).filter((l) => l.event === 'start').length, 2, 'un sobre: dos intentos del mismo runner, nunca en paralelo');
    const starts = lines(ctx.logs.claude).filter((l) => l.event === 'start');
    assert.equal(new Set(starts.map((l) => l.vektor_envelope)).size, 1);
    assert.ok(sums.some((x) => x.status === 'busy') || sums.filter((x) => x.claude_runs.length).length === 1);
  });

  test('argumentos, cwd, prompt por stdin y entorno sin CLAUDE*; paralelo solo con allowed_files disjuntos', async () => {
    const ctx = setup();
    await dispatchBuild(ctx.root, ALPHA);
    await dispatchBuild(ctx.root, BETA); // solapa con ALPHA: debe esperar
    await dispatchBuild(ctx.root, DELTA, 'workers-backend-builder');
    const env = testEnv(ctx, { FAKE_CLAUDE_MODE: 'noop', FAKE_CLAUDE_SLEEP_MS: String(limit(1200)), CLAUDECODE: '1', CLAUDE_CODE_ENABLE_TASKS: '0', CLAUDE_PROJECT_DIR: ctx.root });
    const s = await runDispatch({ root: ctx.root, env });
    assert.equal(s.claude_runs.length, 3);

    const log = lines(ctx.logs.claude);
    const spans = {};
    for (const l of log) {
      const id = l.vektor_ticket;
      spans[id] ??= { start: Infinity, end: 0 };
      if (l.event === 'start') spans[id].start = Math.min(spans[id].start, l.at);
      if (l.event === 'end') spans[id].end = Math.max(spans[id].end, l.at);
    }
    assert.ok(spans[ALPHA].start < spans[DELTA].end && spans[DELTA].start < spans[ALPHA].end, 'ALPHA y DELTA (disjuntos) corren a la vez');
    assert.ok(spans[BETA].start >= spans[ALPHA].end, 'BETA (solapa con ALPHA) espera a que ALPHA termine');

    for (const l of log.filter((x) => x.event === 'start')) {
      assert.deepEqual(l.claude_env, [], 'el hijo no hereda variables CLAUDE*');
      assert.equal(real(l.cwd), real(ctx.root), 'claude se lanza desde la raíz del repo');
      const a = l.argv;
      const agent = l.vektor_ticket === DELTA ? 'workers-backend-builder' : 'hud-frontend-builder';
      assert.deepEqual(a, [
        '-p', '--agent', agent, '--worktree', l.vektor_ticket, '--permission-mode', 'acceptEdits',
        '--allowedTools', 'TaskCreate,TaskUpdate,mcp__agent-bus__*', '--max-turns', '80', '--output-format', 'json',
      ]);
      assert.match(l.stdin_head, new RegExp(l.vektor_ticket), 'el prompt llega por stdin');
      assert.match(l.stdin_head, /Criterios de aceptación/);
    }
  });

  test('sin handoff tras dos intentos: sobre failed, ticket blocked y resultados JSON guardados', async () => {
    const ctx = setup();
    const env0 = await dispatchBuild(ctx.root);
    const r = await runNode(RUNNER, ['--root', ctx.root], { env: testEnv(ctx, { FAKE_CLAUDE_MODE: 'noop' }), cwd: ctx.root });
    assert.equal(r.code, 0, r.stderr);
    const sum = JSON.parse(r.stdout);
    assert.equal(sum.claude_runs[0].outcome, 'failed');
    assert.equal(lines(ctx.logs.claude).filter((l) => l.event === 'start').length, 2, 'un reintento');
    const s = board(ctx.root);
    assert.equal(s.queues['to-claude'].envelopes.find((e) => e.envelope_id === env0.envelope_id).status, 'failed');
    assert.equal(s.board.tickets[ALPHA].status, 'blocked');
    assert.match(s.board.tickets[ALPHA].blocked_reason, /sin publicar el handoff/);
    for (const n of [1, 2]) {
      const f = join(ctx.root, '.orchestrator', '.local', 'logs', `claude-${env0.envelope_id}-${n}.json`);
      assert.ok(existsSync(f), `falta ${f}`);
      const saved = JSON.parse(readFileSync(f, 'utf8'));
      assert.equal(saved.result.is_error, false);
      assert.equal(saved.result.subtype, 'success');
    }
  });

  test('tiempo límite: claude colgado se mata, se reintenta una vez y el ticket queda bloqueado', async () => {
    const ctx = setup();
    const env0 = await dispatchBuild(ctx.root);
    const t0 = Date.now();
    const beat = join(tempDir('vektor-beat-'), 'latido');
    const s = await runDispatch({ root: ctx.root, env: testEnv(ctx, { FAKE_CLAUDE_MODE: 'hang', VEKTOR_DISPATCH_TIMEOUT_MS: '2000', FAKE_CLAUDE_HEARTBEAT: beat }) });
    assert.ok(Date.now() - t0 < limit(300_000));
    assert.equal(s.claude_runs[0].outcome, 'failed');
    assert.match(s.claude_runs[0].reason, /tiempo límite/);
    const starts = lines(ctx.logs.claude).filter((l) => l.event === 'start');
    assert.equal(starts.length, 2);
    // Los procesos colgados dejaron de latir: se mataron de verdad.
    const read = () => starts.map((st) => (existsSync(`${beat}-${st.pid}`) ? readFileSync(`${beat}-${st.pid}`, 'utf8') : 'sin latido'));
    const before = read();
    await new Promise((r) => setTimeout(r, 1500));
    assert.deepEqual(read(), before, 'el proceso colgado ya no existe');
    assert.equal(board(ctx.root).queues['to-claude'].envelopes.find((e) => e.envelope_id === env0.envelope_id).status, 'failed');
  });

  test('límite diario por máquina: el resto espera en cola', async () => {
    const ctx = setup({ config: { dispatch: { max_per_machine_per_day: 1 } } });
    const a = await dispatchBuild(ctx.root, ALPHA);
    const d = await dispatchBuild(ctx.root, DELTA, 'workers-backend-builder');
    const s = await runDispatch({ root: ctx.root, env: testEnv(ctx, { FAKE_CLAUDE_MODE: 'noop' }) });
    assert.equal(s.daily_limit_reached, true);
    const st = board(ctx.root);
    assert.equal(st.queues['to-claude'].envelopes.find((e) => e.envelope_id === a.envelope_id).status, 'failed');
    assert.equal(st.queues['to-claude'].envelopes.find((e) => e.envelope_id === d.envelope_id).status, 'queued');
    const counter = JSON.parse(readFileSync(join(ctx.root, '.orchestrator', '.local', 'dispatch-counter.json'), 'utf8'));
    assert.equal(counter.count, 1);
  });
});
