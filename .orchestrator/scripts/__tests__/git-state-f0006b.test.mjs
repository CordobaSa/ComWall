// F0-006b (refuerzo del bus), capa lib/git-state.mjs y bus.mjs como biblioteca:
//  - punto 2: definiciones de tickets leídas de un ref confirmado (definitions_ref);
//  - punto 3: config.antigravity.mcp_scope;
//  - punto 5: solo init crea ops/state; STATE_MISSING en cualquier otra operación.
// Repos SHA-256 temporales con remoto bare local; nunca el repo real.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

import { initBus, loadTicketDefinitions, openBus, runOp, syncBus } from '../bus.mjs';
import { claimTicket, prepareState } from '../lib/board.mjs';
import { commitState, loadConfig, loadDefinitionsFromRef, readState, writeAtomic } from '../lib/git-state.mjs';
import {
  MACHINE_A, TICKETS, cleanupTemps, defsOf, git, makeRepos, repoSnapshot, write,
} from './git-state-fixture.test.mjs';

after(cleanupTemps);

const DEFS = defsOf();
const claimMutate = (id) => (s) => {
  const c = { machine_id: MACHINE_A, orchestrator: 'claude', now: new Date() };
  return claimTicket(prepareState(s, DEFS, c), DEFS, { ticket_id: id }, c);
};
const remoteRef = (remote, ref = 'refs/heads/ops/state') =>
  spawnSync('git', ['rev-parse', '--verify', '--quiet', ref], { cwd: remote, encoding: 'utf8' }).stdout.trim();

/** Sube a develop del remoto, desde el clon `seed`, un cambio en las definiciones. */
function pushDefinitions(seed, tickets) {
  write(seed, '.orchestrator/contracts/tickets/F0.json', { schema_version: 1, tickets });
  git(seed, 'add', '-A');
  git(seed, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'defs');
  git(seed, 'push', '-q', 'origin', 'develop');
}

describe('punto 2: definiciones desde un ref confirmado', () => {
  test('loadDefinitionsFromRef lee el ref tras fetch, ignora el árbol de trabajo y sin red usa el último conocido con aviso', () => {
    const { roots, seed, base } = makeRepos({ clones: 1 });
    const [a] = roots;
    const before = repoSnapshot(a);
    // El árbol de trabajo amplía allowed_files de Alpha: no debe verse.
    const widened = TICKETS.map((t) => (t.id === 'F0-ALPHA-001' ? { ...t, allowed_files: ['**'] } : t));
    write(a, '.orchestrator/contracts/tickets/F0.json', { schema_version: 1, tickets: widened });
    const cfg = loadConfig(a);
    const r = loadDefinitionsFromRef(a, { config: cfg, ref: 'origin/develop' });
    assert.deepEqual(r.defs['F0-ALPHA-001'].allowed_files, ['src/alpha/**']);
    assert.equal(r.stale, false);
    assert.equal(r.sha.length, 64);

    // Develop avanza en el remoto: se ve tras el fetch implícito.
    pushDefinitions(seed, [...TICKETS, { ...TICKETS[0], id: 'F0-NUEVO-001', allowed_files: ['src/nuevo/**'] }]);
    const r2 = loadDefinitionsFromRef(a, { config: cfg, ref: 'origin/develop' });
    assert.ok(r2.defs['F0-NUEVO-001'], 'el ticket nuevo de develop aparece');

    // Sin red: último ref conocido y aviso.
    git(a, 'remote', 'set-url', 'origin', join(base, 'no-existe.git'));
    const r3 = loadDefinitionsFromRef(a, { config: cfg, ref: 'origin/develop' });
    assert.equal(r3.stale, true);
    assert.match(r3.warning, /sin conexión/i);
    assert.ok(r3.defs['F0-NUEVO-001']);
    assert.deepEqual(repoSnapshot(a).head, before.head);
  });

  test('definiciones inválidas en el ref: DefinitionsError; ref inexistente: error claro', () => {
    const { roots, seed } = makeRepos({ clones: 1 });
    const [a] = roots;
    pushDefinitions(seed, [{ id: 'x' }]);
    assert.throws(() => loadDefinitionsFromRef(a, { config: loadConfig(a), ref: 'origin/develop' }), (e) => e.name === 'DefinitionsError' && /ticket-defs/.test(e.message));
    assert.throws(() => loadDefinitionsFromRef(a, { config: loadConfig(a), ref: 'origin/no-existe' }), /origin\/no-existe/);
  });

  test('con config.definitions_ref el bus usa el ref; sin la clave, el árbol de trabajo (comportamiento anterior)', async () => {
    const withRef = makeRepos({ clones: 1, config: { definitions_ref: 'origin/develop' } });
    const a = withRef.roots[0];
    const widened = TICKETS.map((t) => (t.id === 'F0-ALPHA-001' ? { ...t, allowed_files: ['**'] } : t));
    write(a, '.orchestrator/contracts/tickets/F0.json', { schema_version: 1, tickets: widened });
    const info = loadTicketDefinitions(a);
    assert.equal(info.source, 'ref');
    assert.deepEqual(info.defs['F0-ALPHA-001'].allowed_files, ['src/alpha/**']);
    assert.deepEqual(openBus(a).getDefs()['F0-ALPHA-001'].allowed_files, ['src/alpha/**']);
    const res = await runOp(a, 'claim', { ticket_id: 'F0-ALPHA-001' }, { orchestrator: 'claude' });
    assert.deepEqual(res.state.board.tickets['F0-ALPHA-001'].allowed_files, ['src/alpha/**'], 'el tablero guarda los allowed_files del ref');

    const plain = makeRepos({ clones: 1 });
    const b = plain.roots[0];
    write(b, '.orchestrator/contracts/tickets/F0.json', { schema_version: 1, tickets: widened });
    const info2 = loadTicketDefinitions(b);
    assert.equal(info2.source, 'worktree');
    assert.deepEqual(info2.defs['F0-ALPHA-001'].allowed_files, ['**']);
  });
});

describe('punto 3: antigravity.mcp_scope en la configuración', () => {
  test('por defecto workspace; acepta global; rechaza otros valores', () => {
    const { roots } = makeRepos({ clones: 1, state: false });
    const [a] = roots;
    assert.deepEqual(loadConfig(a).antigravity, { mcp_scope: 'workspace' });
    writeAtomic(join(a, '.orchestrator', 'config.json'), JSON.stringify({ schema_version: 1, antigravity: { mcp_scope: 'global' } }));
    assert.equal(loadConfig(a).antigravity.mcp_scope, 'global');
    writeAtomic(join(a, '.orchestrator', 'config.json'), JSON.stringify({ schema_version: 1, antigravity: { mcp_scope: 'todo' } }));
    assert.throws(() => loadConfig(a), /mcp_scope/);
    writeAtomic(join(a, '.orchestrator', 'config.json'), JSON.stringify({ schema_version: 1, definitions_ref: 'origen raro;' }));
    assert.throws(() => loadConfig(a), /definitions_ref/);
  });
});

describe('punto 5: solo init crea ops/state', () => {
  test('sin rama en el remoto y sin ref local: commitState, runOp y sync no la crean (STATE_MISSING con npm run bus:init)', async () => {
    const { roots, remote } = makeRepos({ clones: 1, state: false });
    const [a] = roots;
    await assert.rejects(commitState(a, claimMutate('F0-ALPHA-001')), (e) => e.code === 'STATE_MISSING' && /npm run bus:init/.test(e.message));
    await assert.rejects(runOp(a, 'claim', { ticket_id: 'F0-ALPHA-001' }, { orchestrator: 'claude' }), (e) => e.code === 'STATE_MISSING');
    await assert.rejects(
      runOp(a, 'dispatch', { envelope: { ticket_id: 'F0-DELTA-001', to: 'claude', intent: 'build', assigned_subagent: 'workers-backend-builder' } }, { orchestrator: 'gemini' }),
      (e) => e.code === 'STATE_MISSING',
    );
    const s = await syncBus(a);
    assert.equal(s.exists, false);
    assert.equal(remoteRef(remote), '', 'nadie salvo init crea la rama');

    // commitState con create: true (lo que usa init) sí la crea.
    const created = await commitState(a, (x) => x, { create: true });
    assert.equal(remoteRef(remote), created.commit);
    assert.equal(git(remote, 'rev-list', '--count', 'ops/state'), '1');
  });

  test('init: crea la rama huérfana si nunca existió; restaura desde el ref local; con indicios de que existió pide confirmación', async () => {
    const { roots, remote } = makeRepos({ clones: 1, state: false });
    const [a] = roots;
    const r1 = await initBus(a);
    assert.equal(r1.created, true);
    assert.ok(remoteRef(remote), "rama creada en el remoto");
    assert.equal(git(remote, 'rev-list', '--count', 'ops/state'), '1', 'rama huérfana');
    const claim = await commitState(a, claimMutate('F0-ALPHA-001'));

    // Borrada en el remoto con ref local: init restaura sin preguntar.
    git(remote, 'update-ref', '-d', 'refs/heads/ops/state');
    await assert.rejects(runOp(a, 'claim', { ticket_id: 'F0-DELTA-001' }, { orchestrator: 'claude' }), (e) => e.code === 'STATE_MISSING' && /bus:init/.test(e.message));
    let asked = 0;
    const r2 = await initBus(a, { confirm: async () => (asked++, false) });
    assert.equal(r2.restored, true);
    assert.equal(asked, 0);
    assert.equal(remoteRef(remote), claim.commit);

    // Borrada en el remoto y también el ref local, pero la vista local dice que existió.
    git(remote, 'update-ref', '-d', 'refs/heads/ops/state');
    git(a, 'update-ref', '-d', 'refs/remotes/origin/ops/state');
    await assert.rejects(runOp(a, 'claim', { ticket_id: 'F0-DELTA-001' }, { orchestrator: 'claude' }), (e) => e.code === 'STATE_MISSING');
    await assert.rejects(initBus(a), (e) => e.code === 'CONFIRMATION_REQUIRED' && /existió/.test(e.message));
    await assert.rejects(initBus(a, { confirm: async () => false }), (e) => e.code === 'CONFIRMATION_REQUIRED');
    assert.equal(remoteRef(remote), '');
    const questions = [];
    const r3 = await initBus(a, { confirm: async (q) => (questions.push(q), true) });
    assert.equal(r3.created, true);
    assert.equal(questions.length, 1);
    assert.match(questions[0], /vac[ií]a/);
    // Se creó vacía: no se restauró el estado con el reclamo. (No se compara con
    // `first`: dentro del mismo segundo Git genera un commit idéntico, porque
    // árbol, autor, fecha y mensaje coinciden; pasaba en el CI de Linux.)
    assert.notEqual(remoteRef(remote), claim.commit);
    assert.deepEqual(readState(a).state.board.tickets, {});
  });
});
