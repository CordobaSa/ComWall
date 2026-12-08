// Pruebas del CLI bus.mjs y de su capa de servicio (runOp, syncBus) sobre
// repos SHA-256 temporales con remoto bare local y dos "máquinas".

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';

import { main, runOp, parseArgs } from '../bus.mjs';
import { listOutbox, readState } from '../lib/git-state.mjs';
import { BUS, MACHINE_A, MACHINE_B, cleanEnv, cleanupTemps, git, makeRepos, repoSnapshot } from './git-state-fixture.test.mjs';

after(cleanupTemps);

function bus(root, args, env = {}) {
  const r = spawnSync(process.execPath, [BUS, ...args, '--root', root], { encoding: 'utf8', env: cleanEnv(env) });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function busAsync(root, args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BUS, ...args, '--root', root], { env: cleanEnv(env) });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

describe('órdenes básicas', () => {
  test('init crea ops/state y es idempotente; status y board --json', () => {
    const { roots, remote } = makeRepos({ state: false });
    const [a, b] = roots;
    const before = repoSnapshot(a);
    const r1 = bus(a, ['init']);
    assert.equal(r1.code, 0, r1.err);
    assert.match(r1.out, /ops\/state creado/);
    const ref = git(remote, 'rev-parse', 'ops/state');
    const r2 = bus(b, ['init']);
    assert.equal(r2.code, 0, r2.err);
    assert.match(r2.out, /ya existía/);
    assert.equal(git(remote, 'rev-parse', 'ops/state'), ref, 'la segunda vez no cambia nada');

    const st = bus(a, ['status']);
    assert.equal(st.code, 0, st.err);
    assert.match(st.out, new RegExp(`Máquina: ${MACHINE_A}`));
    assert.match(st.out, /F0-ALPHA-001 +\(sin alta\)/);

    const bj = bus(a, ['board', '--json']);
    assert.equal(bj.code, 0, bj.err);
    const data = JSON.parse(bj.out);
    assert.equal(data.ref, ref);
    assert.equal(data.board.schema_version, 1);
    assert.deepEqual(data.queues['to-claude'].envelopes, []);
    assert.deepEqual(repoSnapshot(a), before, 'árbol de trabajo, índice y HEAD intactos');
  });

  test('errores de uso: código 1 con mensaje', () => {
    const { roots } = makeRepos({ clones: 1 });
    const [a] = roots;
    for (const args of [['volar'], ['claim'], ['reset-circuit', 'F0-ALPHA-001'], ['claim', 'F0-ALPHA-001', '--as', 'gpt'], ['status', '--nada']]) {
      const r = bus(a, args);
      assert.equal(r.code, 1, `${args.join(' ')}: ${r.out}${r.err}`);
      assert.match(r.err, /Error de uso/);
    }
    assert.equal(bus(a, ['--help']).code, 0);
    assert.throws(() => parseArgs(['--root']), /necesita un valor/);
  });

  test('claim, precondiciones (código 1), takeover y release', () => {
    const { roots } = makeRepos();
    const [a, b] = roots;
    const before = repoSnapshot(a);
    const c1 = bus(a, ['claim', 'F0-ALPHA-001']);
    assert.equal(c1.code, 0, c1.err);
    assert.match(c1.out, new RegExp(`reclamado por claude en ${MACHINE_A}`));

    const c2 = bus(b, ['claim', 'F0-ALPHA-001']);
    assert.equal(c2.code, 1);
    assert.match(c2.err, /Rechazado \[LEASE_HELD\]/);
    const c3 = bus(b, ['claim', 'F0-BETA-001']);
    assert.equal(c3.code, 1);
    assert.match(c3.err, /\[OVERLAP\].*F0-ALPHA-001/);
    const c4 = bus(b, ['claim', 'F0-GAMMA-001']);
    assert.equal(c4.code, 1);
    assert.match(c4.err, /\[DEPS_NOT_MERGED\]/);
    assert.equal(bus(b, ['claim', 'F0-NADA-001']).code, 1);

    const r1 = bus(b, ['release', 'F0-ALPHA-001']);
    assert.equal(r1.code, 1);
    assert.match(r1.err, /LEASE_HELD/);

    const t = bus(b, ['claim', 'F0-ALPHA-001', '--takeover', '--reason', 'cambio de PC']);
    assert.equal(t.code, 0, t.err);
    const s = readState(a).state;
    assert.equal(s.board.tickets['F0-ALPHA-001'].lease.machine_id, MACHINE_B);
    const last = s.handoffs['F0-ALPHA-001'].at(-1);
    assert.match(last.reason, /Toma forzada.*cambio de PC/);
    assert.equal(last.previous_lease.machine_id, MACHINE_A);
    assert.equal(last.by, 'human');

    const r2 = bus(b, ['release', 'F0-ALPHA-001']);
    assert.equal(r2.code, 0, r2.err);
    assert.match(r2.out, /estado ready/);
    assert.deepEqual(repoSnapshot(a), before);
  });
});

describe('carrera real entre dos procesos', () => {
  test('dos máquinas reclaman el mismo ticket a la vez: exactamente una gana', async () => {
    const { roots, remote } = makeRepos();
    const [a, b] = roots;
    assert.equal(bus(a, ['init']).code, 0);
    const snaps = roots.map(repoSnapshot);
    // El retraso de prueba ensancha la ventana entre leer y empujar: los dos leen
    // el mismo estado, el segundo push se rechaza y el perdedor reintenta.
    const env = { VEKTOR_BUS_TEST_DELAY_MS: '1500' };
    const [ra, rb] = await Promise.all([busAsync(a, ['claim', 'F0-ALPHA-001'], env), busAsync(b, ['claim', 'F0-ALPHA-001'], env)]);
    const results = [ra, rb];
    const winners = results.filter((r) => r.code === 0);
    const losers = results.filter((r) => r.code !== 0);
    assert.equal(winners.length, 1, JSON.stringify(results));
    assert.equal(losers.length, 1);
    assert.equal(losers[0].code, 1);
    assert.match(losers[0].err, /Rechazado \[LEASE_HELD\] \(tras [2-9] intentos CAS\)/);

    const winnerMachine = ra.code === 0 ? MACHINE_A : MACHINE_B;
    const board = JSON.parse(git(remote, 'show', 'ops/state:board.json'));
    assert.equal(board.tickets['F0-ALPHA-001'].lease.machine_id, winnerMachine);
    const claims = JSON.parse(git(remote, 'show', 'ops/state:board.json'));
    assert.equal(claims.tickets['F0-ALPHA-001'].status, 'claimed');
    // Un solo commit de reclamo encima del init.
    assert.equal(git(remote, 'rev-list', '--count', 'ops/state'), '2');
    roots.forEach((r, i) => assert.deepEqual(repoSnapshot(r), snaps[i]));
  });
});

describe('sin red, outbox y circuito', () => {
  test('claim sin red: código 2; status usa el último estado conocido', () => {
    const { roots, base } = makeRepos({ clones: 1 });
    const [a] = roots;
    assert.equal(bus(a, ['claim', 'F0-ALPHA-001']).code, 0);
    git(a, 'remote', 'set-url', 'origin', join(base, 'no-existe.git'));
    const c = bus(a, ['claim', 'F0-DELTA-001']);
    assert.equal(c.code, 2);
    assert.match(c.err, /\[OFFLINE\].*reclamar un ticket sin red está prohibido/);
    const st = bus(a, ['status']);
    assert.equal(st.code, 0, st.err);
    assert.match(st.out, /sin conexión/);
    assert.match(st.out, /F0-ALPHA-001 +claimed/);
    assert.equal(bus(a, ['init']).code, 2);
  });

  test('despacho sin red va al outbox y sync lo reenvía', async () => {
    const { roots, base, remote } = makeRepos();
    const [a, b] = roots;
    assert.equal(bus(a, ['init']).code, 0);
    const url = git(a, 'remote', 'get-url', 'origin');
    git(a, 'remote', 'set-url', 'origin', join(base, 'no-existe.git'));
    const envelope = { envelope_id: 'env_OFFLINE001', ticket_id: 'F0-DELTA-001', to: 'claude', intent: 'build', assigned_subagent: 'workers-backend-builder' };
    const res = await runOp(a, 'dispatch', { envelope }, { orchestrator: 'gemini' });
    assert.equal(res.queued_offline, true);
    assert.equal(listOutbox(a).length, 1);
    // Lo imposible se rechaza ya, sin red y sin outbox.
    await assert.rejects(
      runOp(a, 'dispatch', { envelope: { ...envelope, envelope_id: undefined, allowed_files: ['src/**'] } }, { orchestrator: 'gemini' }),
      (err) => err.code === 'FILES_OUTSIDE_TICKET',
    );
    assert.equal(listOutbox(a).length, 1);
    const st = bus(a, ['status']);
    assert.match(st.out, /Outbox: 1 operaciones pendientes/);

    git(a, 'remote', 'set-url', 'origin', url);
    const s = bus(a, ['sync']);
    assert.equal(s.code, 0, s.err);
    assert.match(s.out, /Reenviadas: 1\. Pendientes en outbox: 0/);
    assert.equal(listOutbox(a).length, 0);
    const q = JSON.parse(git(remote, 'show', 'ops/state:queue/to-claude.json'));
    assert.equal(q.envelopes[0].envelope_id, 'env_OFFLINE001');
    assert.equal(q.envelopes[0].created_by.machine_id, MACHINE_A);
    // La otra máquina lo ve.
    const bj = JSON.parse(bus(b, ['board', '--json']).out);
    assert.equal(bj.queues['to-claude'].envelopes.length, 1);
  });

  test('reset-circuit: solo personas (no desde una sesión de agente) y con motivo', async () => {
    const { roots } = makeRepos({ config: { max_hops: 1 } });
    const [a] = roots;
    const env = { ticket_id: 'F0-DELTA-001', to: 'claude', intent: 'build', assigned_subagent: 'workers-backend-builder' };
    await runOp(a, 'dispatch', { envelope: env }, { orchestrator: 'gemini' });
    await assert.rejects(runOp(a, 'dispatch', { envelope: { ...env, intent: 'fix' } }, { orchestrator: 'gemini' }), (e) => e.code === 'CIRCUIT_OPEN');
    assert.equal(readState(a).state.board.tickets['F0-DELTA-001'].status, 'blocked');

    const agent = bus(a, ['reset-circuit', 'F0-DELTA-001', '--reason', 'x'], { CLAUDECODE: '1' });
    assert.equal(agent.code, 1);
    assert.match(agent.err, /HUMAN_ONLY.*CLAUDECODE/);
    // Por CLI real no hay terminal interactiva: rechazado (F0-006b). Una persona
    // en su terminal confirma tecleando el ID (TTY inyectada en main()).
    const piped = bus(a, ['reset-circuit', 'F0-DELTA-001', '--reason', 'revisado a mano']);
    assert.equal(piped.code, 1);
    assert.match(piped.err, /HUMAN_ONLY/);
    const human = (argv) => {
      let out = '';
      let err = '';
      return main([...argv, '--root', a], {
        stdout: { write: (s) => (out += s) },
        stderr: { write: (s) => (err += s) },
        env: cleanEnv(),
        tty: { interactive: true, ask: async () => 'F0-DELTA-001' },
      }).then((code) => ({ code, out, err }));
    };
    const ok = await human(['reset-circuit', 'F0-DELTA-001', '--reason', 'revisado a mano']);
    assert.equal(ok.code, 0, ok.err);
    const t = readState(a).state.board.tickets['F0-DELTA-001'];
    assert.equal(t.circuit_open, false);
    assert.equal(t.hops, 0);
    const again = await human(['reset-circuit', 'F0-DELTA-001', '--reason', 'otra vez']);
    assert.equal(again.code, 1);
    assert.match(again.err, /CIRCUIT_NOT_OPEN/);
  });

  test('definiciones de tickets inválidas: código 1 con el motivo', () => {
    const { roots } = makeRepos({ clones: 1 });
    const [a] = roots;
    spawnSync(process.execPath, ['-e', `require('fs').writeFileSync(${JSON.stringify(join(a, '.orchestrator/contracts/tickets/MAL.json'))}, '{"schema_version":1,"tickets":[{"id":"x"}]}')`]);
    const r = bus(a, ['claim', 'F0-ALPHA-001']);
    assert.equal(r.code, 1);
    assert.match(r.err, /MAL\.json no cumple el esquema ticket-defs/);
  });
});
