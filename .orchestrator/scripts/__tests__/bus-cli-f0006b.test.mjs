// F0-006b (refuerzo del bus), CLI y capa de servicio:
//  - punto 4: reset-circuit exige una persona en una terminal interactiva que
//    teclee el ID del ticket (TTY inyectable en main());
//  - punto 5: init por CLI y STATE_MISSING con la instrucción npm run bus:init;
//  - punto 6: un publish del outbox vuelve a pasar la compuerta sobre el commit
//    registrado antes de reenviarse.
// Repos SHA-256 temporales con remoto bare local; nunca el repo real.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import { main, runOp, syncBus } from '../bus.mjs';
import { listOutbox, readState, writeOutbox } from '../lib/git-state.mjs';
import { localRoot } from '../lib/machine.mjs';
import { BUS, MACHINE_A, cleanEnv, cleanupTemps, git, makeRepos, write } from './git-state-fixture.test.mjs';

after(cleanupTemps);

function bus(root, args, env = {}) {
  const r = spawnSync(process.execPath, [BUS, ...args, '--root', root], { encoding: 'utf8', env: cleanEnv(env) });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** Ejecuta main() en el proceso con salidas capturadas y una terminal falsa. */
async function runMain(argv, { tty, env = {} } = {}) {
  let out = '';
  let err = '';
  const code = await main(argv, {
    stdout: { write: (s) => (out += s) },
    stderr: { write: (s) => (err += s) },
    env: cleanEnv(env),
    tty,
  });
  return { code, out, err };
}

const fakeTty = (answer) => {
  const asked = [];
  return {
    asked,
    tty: { interactive: true, ask: async (q) => (asked.push(q), answer) },
  };
};

async function openCircuit(a) {
  const env = { ticket_id: 'F0-DELTA-001', to: 'claude', intent: 'build', assigned_subagent: 'workers-backend-builder' };
  await runOp(a, 'dispatch', { envelope: env }, { orchestrator: 'gemini' });
  await assert.rejects(runOp(a, 'dispatch', { envelope: { ...env, intent: 'fix' } }, { orchestrator: 'gemini' }), (e) => e.code === 'CIRCUIT_OPEN');
}

describe('punto 4: reset-circuit solo para personas en una terminal', () => {
  test('sin TTY se rechaza (también por CLI real); con TTY exige teclear el ID exacto', async () => {
    const { roots } = makeRepos({ clones: 1, config: { max_hops: 1 } });
    const [a] = roots;
    await openCircuit(a);

    const cli = bus(a, ['reset-circuit', 'F0-DELTA-001', '--reason', 'revisado']);
    assert.equal(cli.code, 1);
    assert.match(cli.err, /HUMAN_ONLY.*terminal interactiva/);

    const noTty = await runMain(['reset-circuit', 'F0-DELTA-001', '--reason', 'revisado', '--root', a], { tty: { interactive: false, ask: async () => 'F0-DELTA-001' } });
    assert.equal(noTty.code, 1);
    assert.match(noTty.err, /HUMAN_ONLY/);

    const agent = fakeTty('F0-DELTA-001');
    const withAgentVar = await runMain(['reset-circuit', 'F0-DELTA-001', '--reason', 'x', '--root', a], { tty: agent.tty, env: { CLAUDECODE: '1' } });
    assert.equal(withAgentVar.code, 1);
    assert.match(withAgentVar.err, /HUMAN_ONLY.*CLAUDECODE/);
    assert.equal(agent.asked.length, 0, 'ni siquiera pregunta a un agente');

    const wrong = fakeTty('F0-DELTA-002');
    const bad = await runMain(['reset-circuit', 'F0-DELTA-001', '--reason', 'revisado', '--root', a], { tty: wrong.tty });
    assert.equal(bad.code, 1);
    assert.match(bad.err, /CONFIRMATION_MISMATCH/);
    assert.equal(wrong.asked.length, 1);
    assert.match(wrong.asked[0], /F0-DELTA-001/);
    assert.equal(readState(a).state.board.tickets['F0-DELTA-001'].circuit_open, true, 'sigue abierto');

    const ok = await runMain(['reset-circuit', 'F0-DELTA-001', '--reason', 'revisado a mano', '--root', a], { tty: fakeTty('  F0-DELTA-001 \n').tty });
    assert.equal(ok.code, 0, ok.err);
    const t = readState(a).state.board.tickets['F0-DELTA-001'];
    assert.equal(t.circuit_open, false);
    assert.equal(t.hops, 0);
  });
});

describe('punto 5: init y STATE_MISSING por CLI', () => {
  test('claim sin ops/state: código 2 con npm run bus:init; init la crea; borrado sin ref local: init pide confirmación', async () => {
    const { roots, remote } = makeRepos({ clones: 1, state: false });
    const [a] = roots;
    const c = bus(a, ['claim', 'F0-ALPHA-001']);
    assert.equal(c.code, 2);
    assert.match(c.err, /STATE_MISSING.*\n?.*npm run bus:init/s);
    const sync = bus(a, ['sync']);
    assert.equal(sync.code, 0, sync.err);
    assert.match(sync.out, /npm run bus:init/);
    assert.equal(spawnSync('git', ['rev-parse', '--verify', '--quiet', 'refs/heads/ops/state'], { cwd: remote }).status, 1);

    const i = bus(a, ['init']);
    assert.equal(i.code, 0, i.err);
    assert.match(i.out, /creado/);
    assert.equal(bus(a, ['claim', 'F0-ALPHA-001']).code, 0);

    git(remote, 'update-ref', '-d', 'refs/heads/ops/state');
    git(a, 'update-ref', '-d', 'refs/remotes/origin/ops/state');
    const noTty = bus(a, ['init']);
    assert.equal(noTty.code, 1);
    assert.match(noTty.err, /CONFIRMATION_REQUIRED/);
    const no = await runMain(['init', '--root', a], { tty: fakeTty('no').tty });
    assert.equal(no.code, 1);
    const yes = fakeTty('si');
    const r = await runMain(['init', '--root', a], { tty: yes.tty });
    assert.equal(r.code, 0, r.err);
    assert.equal(yes.asked.length, 1);
    assert.match(r.out, /creado/);
  });
});

describe('punto 6: publish del outbox con la compuerta de nuevo', () => {
  /** Repo con Alpha reclamado por A, un commit en feat/F0-ALPHA-001 y un publish pendiente en el outbox. */
  async function pendingPublish(config = {}) {
    const repos = makeRepos({ clones: 1, config });
    const [a] = repos.roots;
    await runOp(a, 'claim', { ticket_id: 'F0-ALPHA-001' }, { orchestrator: 'claude' });
    git(a, 'checkout', '-q', '-b', 'feat/F0-ALPHA-001');
    write(a, 'src/alpha/a.ts', 'export const a = 1;\n');
    git(a, 'add', '-A');
    git(a, 'commit', '-q', '-m', 'alpha');
    const head = git(a, 'rev-parse', 'HEAD');
    const item = (over = {}) => ({
      args: {
        ticket_id: 'F0-ALPHA-001', summary: 'hecho', evidence: [{ ac_id: 'AC1', evidence: 'a' }, { ac_id: 'AC2', evidence: 'b' }],
        gate: { passed: true, report: 'decía que pasó' }, envelope_id: 'env_OUTBOXGATE01', branch: 'feat/F0-ALPHA-001', commit: head,
        ...(over.args || {}),
      },
      ctx: { machine_id: MACHINE_A, orchestrator: 'claude', actor: 'claude' },
      ...(over.push === null ? {} : { push: { commit: head, ref: 'feat/F0-ALPHA-001', ...(over.push || {}) } }),
    });
    return { ...repos, a, head, item };
  }
  const gateLog = () => {
    const calls = [];
    const make = (passed) => async () => async ({ root, ticketId, def }) => {
      calls.push({ root, ticketId, head: git(root, 'rev-parse', 'HEAD'), allowed: def.allowed_files });
      return { passed, report: passed ? 'compuerta de prueba: ok' : 'compuerta de prueba: falla' };
    };
    return { calls, pass: make(true), fail: make(false) };
  };
  const rejected = (a) => {
    try {
      return readdirSync(join(localRoot(a), 'outbox', 'rejected'));
    } catch {
      return [];
    }
  };

  test('la compuerta pasa sobre el commit registrado: se reenvía con el informe nuevo', async () => {
    const { a, head, item, remote } = await pendingPublish();
    writeOutbox(a, 'publish', item());
    // El checkout ya no está en ese commit: la compuerta corre en un árbol temporal.
    git(a, 'checkout', '-q', 'develop');
    const worktreesBefore = git(a, 'worktree', 'list', '--porcelain');
    const g = gateLog();
    await syncBus(a, { loadGate: g.pass });
    assert.equal(g.calls.length, 1);
    assert.equal(g.calls[0].head, head, 'la compuerta corre sobre el commit del outbox');
    assert.notEqual(g.calls[0].root, a);
    assert.equal(git(a, 'worktree', 'list', '--porcelain'), worktreesBefore, 'el árbol temporal se retira');
    assert.equal(g.calls[0].ticketId, 'F0-ALPHA-001');
    assert.deepEqual(g.calls[0].allowed, ['src/alpha/**']);
    assert.equal(listOutbox(a).length, 0);
    const s = readState(a).state;
    assert.equal(s.board.tickets['F0-ALPHA-001'].status, 'review');
    const entry = s.handoffs['F0-ALPHA-001'].find((e) => e.to === 'review');
    assert.match(entry.gate.report, /compuerta de prueba: ok/);
    assert.equal(git(remote, 'rev-parse', 'refs/heads/feat/F0-ALPHA-001'), head);
  });

  test('compuerta en rojo o commit que no coincide: a outbox/rejected sin publicar nada', async () => {
    const { a, head, item, remote } = await pendingPublish();
    writeOutbox(a, 'publish', item());
    const g = gateLog();
    await syncBus(a, { loadGate: g.fail });
    assert.equal(g.calls.length, 1);
    assert.equal(listOutbox(a).length, 0);
    assert.equal(rejected(a).length, 1);
    assert.equal(readState(a).state.board.tickets['F0-ALPHA-001'].status, 'claimed');
    assert.equal(spawnSync('git', ['rev-parse', '--verify', '--quiet', 'refs/heads/feat/F0-ALPHA-001'], { cwd: remote }).status, 1, 'no se subió la rama');

    // commit del handoff distinto del que se sube, o commit que no existe.
    writeOutbox(a, 'publish', item({ args: { envelope_id: 'env_OUTBOXGATE02', commit: 'a'.repeat(64) } }));
    writeOutbox(a, 'publish', item({ args: { envelope_id: 'env_OUTBOXGATE03', commit: 'b'.repeat(64) }, push: { commit: 'b'.repeat(64) } }));
    writeOutbox(a, 'publish', item({ args: { envelope_id: 'env_OUTBOXGATE04' }, push: null }));
    await runOp(a, 'claim', { ticket_id: 'F0-DELTA-001' }, { orchestrator: 'claude', loadGate: g.pass });
    assert.equal(g.calls.length, 1, 'no se ejecuta la compuerta sobre un registro falsificado');
    assert.equal(listOutbox(a).length, 0);
    assert.equal(rejected(a).length, 4);
    assert.equal(readState(a).state.board.tickets['F0-ALPHA-001'].status, 'claimed');
    assert.ok(head);
  });

  test('sin quality-gate.mjs: pendiente si allow_publish_without_gate es false; se reenvía si es true', async () => {
    const strict = await pendingPublish();
    writeOutbox(strict.a, 'publish', strict.item());
    const noGate = async () => null;
    await syncBus(strict.a, { loadGate: noGate });
    await runOp(strict.a, 'claim', { ticket_id: 'F0-DELTA-001' }, { orchestrator: 'claude', loadGate: noGate });
    assert.equal(listOutbox(strict.a).length, 1, 'sigue pendiente');
    assert.equal(rejected(strict.a).length, 0);
    assert.equal(readState(strict.a).state.board.tickets['F0-ALPHA-001'].status, 'claimed');

    const loose = await pendingPublish({ allow_publish_without_gate: true });
    writeOutbox(loose.a, 'publish', loose.item());
    await syncBus(loose.a, { loadGate: noGate });
    assert.equal(listOutbox(loose.a).length, 0);
    assert.equal(readState(loose.a).state.board.tickets['F0-ALPHA-001'].status, 'review');
  });
});
