// Correcciones BUS-b del bus. Cada prueba reproduce un fallo:
//  B1: runOp (y el reenvío del outbox) subía la rama feat/<ID> ANTES de que
//      applyOp validase la operación: un publish rechazado (NOT_CLAIMED,
//      BAD_STATUS, CIRCUIT_OPEN...) dejaba la rama movida en el remoto.
//  B3: los hooks (syncBus) repetían la compuerta de los publish del outbox en
//      cada sincronización; el veredicto no se guardaba entre operaciones; los
//      árboles temporales vektor-gate-* de un proceso muerto quedaban
//      registrados para siempre.
// Repos SHA-256 temporales con remoto bare local; nunca el repo real.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openBus, runOp, syncBus, withCommitTree } from '../bus.mjs';
import { listOutbox, readState, writeOutbox } from '../lib/git-state.mjs';
import { localRoot } from '../lib/machine.mjs';
import { MACHINE_A, cleanupTemps, git, makeRepos, write } from './git-state-fixture.test.mjs';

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

const rejectedFiles = (a) => {
  try {
    return readdirSync(join(localRoot(a), 'outbox', 'rejected'));
  } catch {
    return [];
  }
};

/** Cargadores de compuerta que cuentan sus llamadas. */
function gates() {
  const calls = [];
  const make = (passed, hook) => async () => async ({ root, ticketId }) => {
    calls.push({ ticketId, head: git(root, 'rev-parse', 'HEAD') });
    if (hook) await hook();
    return { passed, report: passed ? 'compuerta de prueba: ok' : 'compuerta de prueba: falla' };
  };
  return { calls, pass: make(true), fail: make(false), passWith: (hook) => make(true, hook) };
}

describe('B1: la rama solo se sube si la operación pasa la validación', () => {
  test('runOp publish sin reclamar: NOT_CLAIMED y la rama no aparece en el remoto', async () => {
    const { roots, remote } = makeRepos({ clones: 1 });
    const [a] = roots;
    git(a, 'checkout', '-q', '-b', `feat/${ALPHA}`);
    const head = commitIn(a, 'src/alpha/a.ts', 'export const a = 1;\n');
    await assert.rejects(
      runOp(a, 'publish', publishArgs(head), { orchestrator: 'claude', push: { commit: head, ref: `feat/${ALPHA}` } }),
      (e) => e.code === 'NOT_CLAIMED',
    );
    assert.equal(remoteRef(remote, `refs/heads/feat/${ALPHA}`), null, 'un publish rechazado no mueve la rama');
  });

  test('runOp publish en "review" (BAD_STATUS): la rama remota sigue en el commit aceptado', async () => {
    const { roots, remote } = makeRepos({ clones: 1 });
    const [a] = roots;
    await runOp(a, 'claim', { ticket_id: ALPHA }, { orchestrator: 'claude' });
    git(a, 'checkout', '-q', '-b', `feat/${ALPHA}`);
    const first = commitIn(a, 'src/alpha/a.ts', 'export const a = 1;\n');
    await runOp(a, 'publish', publishArgs(first), { orchestrator: 'claude', push: { commit: first, ref: `feat/${ALPHA}` } });
    assert.equal(remoteRef(remote, `refs/heads/feat/${ALPHA}`), first);
    const second = commitIn(a, 'src/alpha/a.ts', 'export const a = 2;\n');
    await assert.rejects(
      runOp(a, 'publish', publishArgs(second), { orchestrator: 'claude', push: { commit: second, ref: `feat/${ALPHA}` } }),
      (e) => e.code === 'BAD_STATUS',
    );
    assert.equal(remoteRef(remote, `refs/heads/feat/${ALPHA}`), first, 'la rama no avanza a un commit que el bus rechazó');
  });

  test('runOp publish con el circuito abierto: CIRCUIT_OPEN y la rama no se sube', async () => {
    const { roots, remote } = makeRepos({ clones: 1, config: { max_hops: 1 } });
    const [a] = roots;
    await runOp(a, 'claim', { ticket_id: ALPHA }, { orchestrator: 'claude' });
    git(a, 'checkout', '-q', '-b', `feat/${ALPHA}`);
    const head = commitIn(a, 'src/alpha/a.ts', 'export const a = 1;\n');
    // Con max_hops 1, el primer sobre de Gemini a Claude agota el circuito.
    await runOp(a, 'dispatch', { envelope: { ticket_id: ALPHA, to: 'claude', intent: 'fix', assigned_subagent: 'hud-frontend-builder' } }, { orchestrator: 'gemini' });
    await assert.rejects(
      runOp(a, 'publish', publishArgs(head), { orchestrator: 'claude', push: { commit: head, ref: `feat/${ALPHA}` } }),
      (e) => e.code === 'CIRCUIT_OPEN',
    );
    assert.equal(remoteRef(remote, `refs/heads/feat/${ALPHA}`), null);
    assert.equal(readState(a).state.board.tickets[ALPHA].circuit_open, true, 'el circuito abierto queda registrado');
  });

  test('runOp publish sin ops/state en el remoto: STATE_MISSING y la rama no se sube', async () => {
    const { roots, remote } = makeRepos({ clones: 1 });
    const [a] = roots;
    await runOp(a, 'claim', { ticket_id: ALPHA }, { orchestrator: 'claude' });
    git(a, 'checkout', '-q', '-b', `feat/${ALPHA}`);
    const head = commitIn(a, 'src/alpha/a.ts', 'export const a = 1;\n');
    git(remote, 'update-ref', '-d', 'refs/heads/ops/state');
    await assert.rejects(
      runOp(a, 'publish', publishArgs(head), { orchestrator: 'claude', push: { commit: head, ref: `feat/${ALPHA}` } }),
      (e) => e.code === 'STATE_MISSING',
    );
    assert.equal(remoteRef(remote, `refs/heads/feat/${ALPHA}`), null);
  });

  // La validación se repite tras la compuerta del outbox (verificación de
  // BUS-b, V1): la toma de B durante la compuerta se detecta antes del push.
  // El caso "el CAS rechaza después del push" está en bus-hardening-busb-verify.
  test('si otra máquina toma el ticket mientras corre la compuerta del outbox, se rechaza sin subir la rama', async () => {
    const { roots, remote } = makeRepos({ clones: 2 });
    const [a, b] = roots;
    await runOp(a, 'claim', { ticket_id: ALPHA }, { orchestrator: 'claude' });
    git(a, 'checkout', '-q', '-b', `feat/${ALPHA}`);
    const head = commitIn(a, 'src/alpha/a.ts', 'export const a = 1;\n');
    // Un publish del outbox de otro ticket hace que la compuerta corra entre la
    // primera validación y el push; mientras, la máquina B toma el ticket.
    const base = git(a, 'rev-parse', 'origin/develop');
    writeOutbox(a, 'publish', {
      args: { ticket_id: DELTA, summary: 'x', evidence: [{ ac_id: 'AC1', evidence: 'x' }], gate: { passed: true, report: 'x' }, envelope_id: 'env_CARRERA00001', branch: `feat/${DELTA}`, commit: base },
      ctx: { machine_id: MACHINE_A, orchestrator: 'claude', actor: 'claude' },
      push: { commit: base, ref: `feat/${DELTA}` },
    });
    const g = gates();
    const loadGate = g.passWith(() => runOp(b, 'takeover', { ticket_id: ALPHA, reason: 'carrera de prueba' }, { orchestrator: 'claude' }));
    let caught;
    try {
      await runOp(a, 'publish', publishArgs(head), { orchestrator: 'claude', push: { commit: head, ref: `feat/${ALPHA}` }, loadGate });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, 'el bus rechaza el publish');
    assert.equal(caught.code, 'NOT_LEASE_OWNER');
    assert.equal(caught.branch_pushed, undefined);
    assert.equal(remoteRef(remote, `refs/heads/feat/${ALPHA}`), null, 'la rama no se sube');
    // El publish del outbox (Delta sin reclamar) se rechazó sin subir su rama.
    assert.equal(remoteRef(remote, `refs/heads/feat/${DELTA}`), null);
    assert.equal(g.calls.length, 1);
  });

  test('reenvío del outbox: un publish que applyOp rechaza no sube la rama', async () => {
    const { roots, remote } = makeRepos({ clones: 1 });
    const [a] = roots;
    git(a, 'checkout', '-q', '-b', `feat/${ALPHA}`);
    const head = commitIn(a, 'src/alpha/a.ts', 'export const a = 1;\n');
    // Alpha nunca se reclamó: la compuerta pasa, pero el handoff no es válido.
    writeOutbox(a, 'publish', {
      args: { ...publishArgs(head), envelope_id: 'env_SINRECLAMO01' },
      ctx: { machine_id: MACHINE_A, orchestrator: 'claude', actor: 'claude' },
      push: { commit: head, ref: `feat/${ALPHA}` },
    });
    const g = gates();
    await syncBus(a, { loadGate: g.pass });
    assert.equal(g.calls.length, 1);
    assert.equal(listOutbox(a).length, 0);
    assert.equal(rejectedFiles(a).length, 1);
    assert.equal(remoteRef(remote, `refs/heads/feat/${ALPHA}`), null, 'el reenvío no sube la rama de un publish rechazado');
  });
});

describe('B3: compuerta del outbox en hooks, veredicto guardado y árboles huérfanos', () => {
  /** Alpha reclamado, commit en feat/ALPHA y un publish pendiente en el outbox. */
  async function pendingPublish() {
    const repos = makeRepos({ clones: 1 });
    const [a] = repos.roots;
    await runOp(a, 'claim', { ticket_id: ALPHA }, { orchestrator: 'claude' });
    git(a, 'checkout', '-q', '-b', `feat/${ALPHA}`);
    const head = commitIn(a, 'src/alpha/a.ts', 'export const a = 1;\n');
    git(a, 'checkout', '-q', 'develop');
    writeOutbox(a, 'publish', {
      args: { ...publishArgs(head), envelope_id: 'env_PENDIENTE001' },
      ctx: { machine_id: MACHINE_A, orchestrator: 'claude', actor: 'claude' },
      push: { commit: head, ref: `feat/${ALPHA}` },
    });
    return { ...repos, a, head };
  }
  const verdictDir = (a) => join(localRoot(a), 'outbox-gate');
  const verdictFiles = (a) => (existsSync(verdictDir(a)) ? readdirSync(verdictDir(a)).filter((f) => f.endsWith('.json')) : []);

  test('syncBus({skipOutboxGate}) no ejecuta la compuerta y deja el publish pendiente para una sincronización normal', async () => {
    const { a, head, remote } = await pendingPublish();
    const g = gates();
    const r = await syncBus(a, { skipOutboxGate: true, loadGate: g.pass });
    assert.equal(g.calls.length, 0, 'sin compuerta en el hook');
    assert.equal(r.pending, 1);
    assert.equal(listOutbox(a).length, 1);
    assert.equal(readState(a).state.board.tickets[ALPHA].status, 'claimed');
    assert.equal(remoteRef(remote, `refs/heads/feat/${ALPHA}`), null);
    await syncBus(a, { loadGate: g.pass });
    assert.equal(g.calls.length, 1);
    assert.equal(listOutbox(a).length, 0);
    assert.equal(readState(a).state.board.tickets[ALPHA].status, 'review');
    assert.equal(remoteRef(remote, `refs/heads/feat/${ALPHA}`), head);
  });

  test('un fallo guardado evita repetir la compuerta; skipOutboxGate también lo aplica', async () => {
    const { a, remote } = await pendingPublish();
    const g = gates();
    await openBus(a, { loadGate: g.fail }).verifyOutbox();
    assert.equal(g.calls.length, 1);
    assert.equal(verdictFiles(a).length, 1, 'el veredicto se guarda en .orchestrator/.local');
    const saved = JSON.parse(readFileSync(join(verdictDir(a), verdictFiles(a)[0]), 'utf8'));
    assert.equal(saved.status, 'rejected');
    assert.deepEqual(saved.key, { ticket_id: ALPHA, envelope_id: 'env_PENDIENTE001', commit: saved.key.commit, ref: `feat/${ALPHA}` });
    // Otra operación (otro proceso): no vuelve a ejecutar la compuerta.
    await openBus(a, { loadGate: g.pass }).verifyOutbox();
    assert.equal(g.calls.length, 1, 'un fallo guardado no se repite');
    await syncBus(a, { skipOutboxGate: true, loadGate: g.pass });
    assert.equal(g.calls.length, 1);
    assert.equal(listOutbox(a).length, 0, 'el publish con el fallo guardado se descarta');
    assert.equal(rejectedFiles(a).length, 1);
    assert.equal(remoteRef(remote, `refs/heads/feat/${ALPHA}`), null);
    assert.equal(verdictFiles(a).length, 0, 'los veredictos de elementos que ya no están se limpian');
  });

  test('un veredicto "aprobado" guardado (o falsificado) no salta la compuerta: se vuelve a ejecutar', async () => {
    const { a, remote } = await pendingPublish();
    const g = gates();
    await openBus(a, { loadGate: g.pass }).verifyOutbox();
    assert.equal(g.calls.length, 1);
    const [file] = verdictFiles(a);
    assert.ok(file);
    assert.equal(JSON.parse(readFileSync(join(verdictDir(a), file), 'utf8')).status, 'ok');
    // El archivo dice aprobado, pero la compuerta ahora falla: manda la compuerta.
    await syncBus(a, { loadGate: g.fail });
    assert.equal(g.calls.length, 2, 'se vuelve a ejecutar la compuerta');
    assert.equal(rejectedFiles(a).length, 1);
    assert.equal(readState(a).state.board.tickets[ALPHA].status, 'claimed');
    assert.equal(remoteRef(remote, `refs/heads/feat/${ALPHA}`), null);
  });

  test('un fallo guardado de otro commit o ticket no se aplica a este elemento', async () => {
    const { a } = await pendingPublish();
    const g = gates();
    await openBus(a, { loadGate: g.fail }).verifyOutbox();
    const [file] = verdictFiles(a);
    const path = join(verdictDir(a), file);
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    writeFileSync(path, JSON.stringify({ ...saved, key: { ...saved.key, ticket_id: DELTA } }));
    await syncBus(a, { loadGate: g.pass });
    assert.equal(g.calls.length, 2, 'la clave del archivo no coincide: se ejecuta la compuerta');
    assert.equal(readState(a).state.board.tickets[ALPHA].status, 'review');
  });

  test('árboles vektor-gate-* de un proceso muerto se retiran (sin forzar) en la siguiente ejecución; los de un proceso vivo no', async () => {
    const { roots } = makeRepos({ clones: 1 });
    const [a] = roots;
    const commit = git(a, 'rev-parse', 'HEAD');
    const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
    const deadPid = Number(dead.stdout);
    assert.ok(deadPid > 0);
    const orphan = (pid) => {
      const dir = mkdtempSync(join(tmpdir(), 'vektor-gate-'));
      writeFileSync(join(dir, 'owner.json'), JSON.stringify({ pid, started_at: new Date().toISOString() }));
      const tree = join(dir, 'arbol');
      git(a, 'worktree', 'add', '--detach', '--quiet', tree, commit);
      return { dir, tree };
    };
    const stale = orphan(deadPid);
    const live = orphan(process.pid);
    // Registrado pero sin carpeta (se borró el temporal): lo poda git worktree prune.
    const gone = mkdtempSync(join(tmpdir(), 'vektor-gate-'));
    git(a, 'worktree', 'add', '--detach', '--quiet', join(gone, 'arbol'), commit);
    spawnSync(process.execPath, ['-e', 'require("fs").rmSync(process.argv[1], { recursive: true, force: true })', gone]);
    const listed = () => git(a, 'worktree', 'list', '--porcelain');
    const norm = (p) => p.replace(/\\/g, '/').toLowerCase();
    const has = (dir) => norm(listed()).includes(norm(dir).split('/').pop());
    assert.ok(has(stale.dir) && has(live.dir) && has(gone));

    let seen;
    await withCommitTree(a, commit, async (tree) => {
      seen = tree;
    });
    assert.ok(seen);
    assert.equal(has(stale.dir), false, 'el árbol del proceso muerto ya no está registrado');
    assert.equal(existsSync(stale.dir), false, 'y su carpeta temporal se retiró');
    assert.equal(has(gone), false, 'el registro sin carpeta se podó');
    assert.equal(has(live.dir), true, 'el de un proceso vivo se respeta');
    assert.equal(existsSync(live.tree), true);
    git(a, 'worktree', 'remove', live.tree);
    rmSync(live.dir, { recursive: true, force: true });
  });

  test('un árbol huérfano sucio no se fuerza: se retira su carpeta temporal propia y se poda el registro', async () => {
    const { roots } = makeRepos({ clones: 1 });
    const [a] = roots;
    const commit = git(a, 'rev-parse', 'HEAD');
    const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
    const dir = mkdtempSync(join(tmpdir(), 'vektor-gate-'));
    writeFileSync(join(dir, 'owner.json'), JSON.stringify({ pid: Number(dead.stdout) }));
    const tree = join(dir, 'arbol');
    git(a, 'worktree', 'add', '--detach', '--quiet', tree, commit);
    mkdirSync(join(tree, 'salida'), { recursive: true });
    writeFileSync(join(tree, 'salida', 'residuo.txt'), 'archivo sin confirmar\n');
    await withCommitTree(a, commit, async () => {});
    assert.equal(existsSync(dir), false);
    assert.ok(!git(a, 'worktree', 'list', '--porcelain').toLowerCase().includes(dir.split(/[\\/]/).pop().toLowerCase()));
  });
});
