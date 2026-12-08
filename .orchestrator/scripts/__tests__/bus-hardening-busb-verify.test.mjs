// Verificación adversarial de BUS-b. Cada prueba reproduce un fallo que quedó
// tras las correcciones:
//  V1: runOp validaba la operación ANTES de repetir la compuerta de los publish
//      del outbox y subía la rama DESPUÉS: la validación podía tener minutos
//      (lo que tarde la compuerta) y una toma del ticket en ese intervalo
//      dejaba feat/<ID> movida en el remoto con el handoff rechazado.
//  V2: el reenvío del outbox sube la rama en el primer intento CAS; si en un
//      reintento applyOp lo rechaza, el elemento se descartaba sin decir en
//      ningún sitio que la rama ya estaba en el remoto.
// Repos SHA-256 temporales con remoto bare local; nunca el repo real.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { runOp, syncBus } from '../bus.mjs';
import { listOutbox, readState, writeOutbox } from '../lib/git-state.mjs';
import { localRoot } from '../lib/machine.mjs';
import { MACHINE_A, TIME_FACTOR, cleanupTemps, git, makeRepos, write } from './git-state-fixture.test.mjs';

after(cleanupTemps);

const ALPHA = 'F0-ALPHA-001';
const DELTA = 'F0-DELTA-001';
const EVIDENCE = [{ ac_id: 'AC1', evidence: 'node -e 0 -> 0' }, { ac_id: 'AC2', evidence: 'visto' }];

const remoteRef = (remote, ref) => {
  const r = spawnSync('git', ['rev-parse', '--verify', '--quiet', ref], { cwd: remote, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
};

function commitIn(root, rel, content, msg = 'cambio') {
  write(root, rel, content);
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', msg);
  return git(root, 'rev-parse', 'HEAD');
}

const publishArgs = (commit, over = {}) => ({
  ticket_id: ALPHA,
  summary: 'hecho',
  evidence: EVIDENCE,
  gate: { passed: true, report: 'ok' },
  branch: `feat/${ALPHA}`,
  commit,
  ...over,
});

const logText = (root) => {
  const dir = join(localRoot(root), 'logs');
  try {
    return readdirSync(dir).map((f) => readFileSync(join(dir, f), 'utf8')).join('\n');
  } catch {
    return '';
  }
};

/**
 * Ejecuta `start()` con VEKTOR_BUS_TEST_DELAY_MS alto: el bus queda dormido
 * entre crear su commit de estado y el push CAS. Mientras duerme se ejecuta
 * `during()` sin retraso. Devuelve { first } (la promesa de `start()`). Todo lo anterior al
 * sueño es síncrono (spawnSync), así que el orden es determinista.
 */
async function withCasRace(start, during) {
  const prev = process.env.VEKTOR_BUS_TEST_DELAY_MS;
  process.env.VEKTOR_BUS_TEST_DELAY_MS = String(4000 * TIME_FACTOR);
  let first;
  try {
    first = start();
    first.catch(() => {}); // se examina después
    await new Promise((r) => setTimeout(r, 0));
  } finally {
    process.env.VEKTOR_BUS_TEST_DELAY_MS = '0';
  }
  try {
    await during();
  } finally {
    if (prev === undefined) delete process.env.VEKTOR_BUS_TEST_DELAY_MS;
    else process.env.VEKTOR_BUS_TEST_DELAY_MS = prev;
  }
  return { first };
}

describe('V1: la validación previa se hace justo antes de subir la rama', () => {
  test('la compuerta del outbox corre entre la validación y el push; si entretanto otra máquina toma el ticket, la rama NO se sube', async () => {
    const { roots, remote } = makeRepos({ clones: 2 });
    const [a, b] = roots;
    await runOp(a, 'claim', { ticket_id: ALPHA }, { orchestrator: 'claude' });
    git(a, 'checkout', '-q', '-b', `feat/${ALPHA}`);
    const head = commitIn(a, 'src/alpha/a.ts', 'export const a = 1;\n');
    // Un publish pendiente de otro ticket obliga a repetir su compuerta (lenta).
    const base = git(a, 'rev-parse', 'origin/develop');
    writeOutbox(a, 'publish', {
      args: { ticket_id: DELTA, summary: 'x', evidence: [{ ac_id: 'AC1', evidence: 'x' }], gate: { passed: true, report: 'x' }, envelope_id: 'env_VENTANA00001', branch: `feat/${DELTA}`, commit: base },
      ctx: { machine_id: MACHINE_A, orchestrator: 'claude', actor: 'claude' },
      push: { commit: base, ref: `feat/${DELTA}` },
    });
    let gateCalls = 0;
    const loadGate = async () => async () => {
      gateCalls++;
      // Mientras corre la compuerta, la máquina B toma Alpha.
      await runOp(b, 'takeover', { ticket_id: ALPHA, reason: 'carrera de prueba' }, { orchestrator: 'claude' });
      return { passed: true, report: 'compuerta de prueba: ok' };
    };
    let caught;
    try {
      await runOp(a, 'publish', publishArgs(head), { orchestrator: 'claude', push: { commit: head, ref: `feat/${ALPHA}` }, loadGate });
    } catch (err) {
      caught = err;
    }
    assert.equal(gateCalls, 1);
    assert.ok(caught, 'el publish se rechaza');
    assert.equal(caught.code, 'NOT_LEASE_OWNER');
    assert.equal(caught.branch_pushed, undefined, 'la rama no llegó a subirse');
    assert.equal(remoteRef(remote, `refs/heads/feat/${ALPHA}`), null, 'un publish que el bus rechaza no mueve la rama');
    assert.equal(readState(a).state.board.tickets[ALPHA].lease.machine_id, readState(b).state.board.tickets[ALPHA].lease.machine_id);
  });

  test('si el CAS rechaza después del push (carrera real en el CAS), el error lleva branch_pushed y el AVISO', async () => {
    const { roots, remote } = makeRepos({ clones: 2 });
    const [a, b] = roots;
    await runOp(a, 'claim', { ticket_id: ALPHA }, { orchestrator: 'claude' });
    git(a, 'checkout', '-q', '-b', `feat/${ALPHA}`);
    const head = commitIn(a, 'src/alpha/a.ts', 'export const a = 1;\n');
    const { first: pub } = await withCasRace(
      () => runOp(a, 'publish', publishArgs(head), { orchestrator: 'claude', push: { commit: head, ref: `feat/${ALPHA}` } }),
      () => runOp(b, 'takeover', { ticket_id: ALPHA, reason: 'carrera de prueba' }, { orchestrator: 'claude' }),
    );
    const caught = await pub.then(() => null, (e) => e);
    assert.ok(caught, 'el CAS rechaza el publish en el reintento');
    assert.equal(caught.code, 'NOT_LEASE_OWNER');
    assert.deepEqual(caught.branch_pushed, { commit: head, ref: `feat/${ALPHA}` });
    assert.match(caught.message, /ya se subió/);
    assert.equal(remoteRef(remote, `refs/heads/feat/${ALPHA}`), head);
    assert.match(logText(a), /rechazado por el CAS después de subir la rama/);
  });
});

describe('V2: reenvío del outbox rechazado en un reintento CAS tras subir la rama', () => {
  test('queda registrado que la rama ya está en el remoto', async () => {
    const { roots, remote } = makeRepos({ clones: 2 });
    const [a, b] = roots;
    await runOp(a, 'claim', { ticket_id: ALPHA }, { orchestrator: 'claude' });
    git(a, 'checkout', '-q', '-b', `feat/${ALPHA}`);
    const head = commitIn(a, 'src/alpha/a.ts', 'export const a = 1;\n');
    git(a, 'checkout', '-q', 'develop');
    writeOutbox(a, 'publish', {
      args: { ...publishArgs(head), envelope_id: 'env_REINTENTO001' },
      ctx: { machine_id: MACHINE_A, orchestrator: 'claude', actor: 'claude' },
      push: { commit: head, ref: `feat/${ALPHA}` },
    });
    const loadGate = async () => async () => ({ passed: true, report: 'compuerta de prueba: ok' });
    const { first: sync } = await withCasRace(
      () => syncBus(a, { loadGate }),
      () => runOp(b, 'takeover', { ticket_id: ALPHA, reason: 'carrera de prueba' }, { orchestrator: 'claude' }),
    );
    await sync;
    assert.equal(listOutbox(a).length, 0);
    assert.equal(remoteRef(remote, `refs/heads/feat/${ALPHA}`), head, 'la rama se subió en el primer intento');
    assert.equal(readState(a).state.board.tickets[ALPHA].status, 'claimed', 'el handoff no se registró');
    const rejected = readdirSync(join(localRoot(a), 'outbox', 'rejected'));
    assert.equal(rejected.length, 1);
    assert.match(logText(a), /ya se subió/, 'el registro dice que la rama ya está en el remoto');
  });
});
