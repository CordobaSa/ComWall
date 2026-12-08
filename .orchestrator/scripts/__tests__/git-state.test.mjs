// Pruebas de lib/git-state.mjs, lib/machine.mjs y lib/log.mjs sobre repos
// SHA-256 temporales con remoto bare local. Nunca usan el remoto real.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { PreconditionError, applyOp, claimTicket, dispatchEnvelope, prepareState } from '../lib/board.mjs';
import {
  GitError, commitState, listOutbox, loadConfig, materializeView, readState, writeAtomic, writeOutbox,
} from '../lib/git-state.mjs';
import { createLogger } from '../lib/log.mjs';
import { loadMachine, localRoot, mainCheckoutRoot } from '../lib/machine.mjs';
import {
  BUS, MACHINE_A, MACHINE_B, cleanEnv, cleanupTemps, defsOf, git, makeRepos, repoSnapshot, tempDir,
} from './git-state-fixture.test.mjs';

after(cleanupTemps);

const DEFS = defsOf();
const ctxFor = (machine_id, orchestrator = 'claude') => ({ machine_id, orchestrator, now: new Date() });
const claimMutate = (id, machine_id) => (s) => {
  const c = ctxFor(machine_id);
  return claimTicket(prepareState(s, DEFS, c), DEFS, { ticket_id: id }, c);
};
const runBus = (root, ...args) =>
  spawnSync(process.execPath, [BUS, ...args, '--root', root], { encoding: 'utf8', env: cleanEnv() });

describe('lectura y escritura en ops/state', () => {
  test('sin rama ops/state: estado vacío; solo commitState({create}) (init) la crea, con plumbing y sin tocar el árbol', async () => {
    const { roots, remote } = makeRepos({ state: false });
    const [a] = roots;
    const before = repoSnapshot(a);
    const r0 = readState(a);
    assert.equal(r0.exists, false);
    assert.equal(r0.ref, null);
    assert.deepEqual(r0.state.board.tickets, {});

    await assert.rejects(commitState(a, claimMutate('F0-ALPHA-001', MACHINE_A)), (err) => err.code === 'STATE_MISSING');
    const res = await commitState(a, claimMutate('F0-ALPHA-001', MACHINE_A), { message: 'prueba: claim', create: true });
    assert.equal(res.changed, true);
    assert.equal(res.attempts, 1);
    assert.equal(res.commit.length, 64, 'hash SHA-256');
    assert.equal(git(remote, 'rev-parse', 'refs/heads/ops/state'), res.commit);
    assert.equal(git(a, 'rev-parse', 'refs/remotes/origin/ops/state'), res.commit);

    // Identidad fija del bus y archivos esperados en la rama.
    assert.equal(git(remote, 'log', '-1', '--format=%an <%ae>|%cn <%ce>', 'ops/state'), 'vektor-bus <vektor-bus@invalid>|vektor-bus <vektor-bus@invalid>');
    const files = git(remote, 'ls-tree', '-r', '--name-only', 'ops/state').split('\n');
    for (const f of ['board.json', 'queue/to-claude.json', 'queue/to-gemini.json', 'handoffs/F0-ALPHA-001/0001.json', 'handoffs/F0-ALPHA-001/0003.json']) {
      assert.ok(files.includes(f), `falta ${f} en ops/state`);
    }
    const board = JSON.parse(git(remote, 'show', 'ops/state:board.json'));
    assert.equal(board.tickets['F0-ALPHA-001'].status, 'claimed');

    // Árbol de trabajo, índice y HEAD intactos; la vista materializada está ignorada.
    assert.deepEqual(repoSnapshot(a), before);
    const view = JSON.parse(readFileSync(join(a, '.orchestrator', 'board.json'), 'utf8'));
    assert.equal(view.tickets['F0-ALPHA-001'].lease.machine_id, MACHINE_A);
    assert.ok(existsSync(join(a, '.orchestrator', 'handoffs', 'F0-ALPHA-001', '0003.json')));
    assert.ok(existsSync(join(a, '.orchestrator', 'queue', 'to-gemini.json')));

    // La otra máquina lee lo mismo.
    const rb = readState(roots[1]);
    assert.equal(rb.ref, res.commit);
    assert.equal(rb.stale, false);
    assert.deepEqual(rb.state, res.state);
  });

  test('sin cambios no hay commit; con cambios el padre es el ref leído', async () => {
    const { roots, remote } = makeRepos();
    const [a] = roots;
    const first = await commitState(a, claimMutate('F0-ALPHA-001', MACHINE_A));
    const same = await commitState(a, (s) => s);
    assert.equal(same.changed, false);
    assert.equal(same.commit, first.commit);
    const second = await commitState(a, claimMutate('F0-DELTA-001', MACHINE_A));
    assert.equal(git(remote, 'rev-parse', 'ops/state^'), first.commit);
    assert.equal(git(remote, 'rev-parse', 'ops/state'), second.commit);
    assert.equal(git(remote, 'rev-list', '--count', 'ops/state'), '3', 'init del fixture + dos reclamos');
  });

  test('push rechazado por otra máquina: reintento CAS sobre el estado nuevo', async () => {
    const { roots } = makeRepos();
    const [a, b] = roots;
    await commitState(a, (s) => prepareState(s, DEFS, ctxFor(MACHINE_A)));
    let calls = 0;
    const res = await commitState(a, (s) => {
      calls++;
      if (calls === 1) {
        // Mientras A prepara su commit, B reclama Delta y publica antes.
        const r = runBus(b, 'claim', 'F0-DELTA-001');
        assert.equal(r.status, 0, r.stderr);
      }
      return claimMutate('F0-ALPHA-001', MACHINE_A)(s);
    });
    assert.equal(calls, 2);
    assert.equal(res.attempts, 2);
    const final = readState(b).state.board.tickets;
    assert.equal(final['F0-ALPHA-001'].lease.machine_id, MACHINE_A);
    assert.equal(final['F0-DELTA-001'].lease.machine_id, MACHINE_B, 'el cambio de B no se pierde');
  });

  test('carrera por el mismo ticket: tras el reintento CAS el perdedor recibe PreconditionError', async () => {
    const { roots } = makeRepos();
    const [a, b] = roots;
    await commitState(a, (s) => prepareState(s, DEFS, ctxFor(MACHINE_A)));
    let calls = 0;
    await assert.rejects(
      commitState(a, (s) => {
        calls++;
        if (calls === 1) assert.equal(runBus(b, 'claim', 'F0-ALPHA-001').status, 0);
        return claimMutate('F0-ALPHA-001', MACHINE_A)(s);
      }),
      (err) => {
        assert.ok(err instanceof PreconditionError);
        assert.equal(err.code, 'LEASE_HELD');
        assert.equal(err.attempts, 2);
        return true;
      },
    );
    assert.equal(readState(a).state.board.tickets['F0-ALPHA-001'].lease.machine_id, MACHINE_B);
  });

  test('reintentos agotados: GitError CAS_EXHAUSTED', async () => {
    const { roots } = makeRepos({ config: { cas_max_retries: 0 } });
    const [a, b] = roots;
    await commitState(a, (s) => prepareState(s, DEFS, ctxFor(MACHINE_A)));
    await assert.rejects(
      commitState(a, (s) => {
        assert.equal(runBus(b, 'claim', 'F0-DELTA-001').status, 0);
        return claimMutate('F0-ALPHA-001', MACHINE_A)(s);
      }),
      (err) => err instanceof GitError && err.code === 'CAS_EXHAUSTED',
    );
  });

  test('un rechazo con estado (circuito abierto) se publica y después se relanza', async () => {
    const { roots, remote } = makeRepos({ config: { max_hops: 1 } });
    const [a] = roots;
    const g = { machine_id: MACHINE_A, orchestrator: 'gemini', config: { max_hops: 1 } };
    const env = { ticket_id: 'F0-DELTA-001', to: 'claude', intent: 'build', assigned_subagent: 'workers-backend-builder' };
    await commitState(a, (s) => dispatchEnvelope(prepareState(s, DEFS, g), DEFS, { envelope: env }, g));
    await assert.rejects(
      commitState(a, (s) => dispatchEnvelope(s, DEFS, { envelope: { ...env, intent: 'fix' } }, g)),
      (err) => err.code === 'CIRCUIT_OPEN',
    );
    const board = JSON.parse(git(remote, 'show', 'ops/state:board.json'));
    assert.equal(board.tickets['F0-DELTA-001'].status, 'blocked');
    assert.equal(board.tickets['F0-DELTA-001'].blocked_reason, 'circuit_open');
  });

  test('un estado que no cumple los esquemas no se publica', async () => {
    const { roots, remote } = makeRepos();
    const before = git(remote, 'rev-parse', 'refs/heads/ops/state');
    await assert.rejects(
      commitState(roots[0], (s) => {
        s.board.tickets['F0-ALPHA-001'] = { status: 'inventado' };
        return s;
      }),
      (err) => err instanceof GitError && err.code === 'STATE_INVALID' && /board\.json/.test(err.message),
    );
    assert.equal(git(remote, 'rev-parse', 'refs/heads/ops/state'), before, 'ops/state no cambió');
  });

  test('archivos ajenos al formato en ops/state se conservan', async () => {
    const { roots, remote } = makeRepos();
    const [a] = roots;
    const first = await commitState(a, (s) => s);
    // Añade NOTAS.md a la rama con plumbing desde el propio remoto.
    const blob = spawnSync('git', ['hash-object', '-w', '--stdin'], { cwd: remote, input: 'nota\n', encoding: 'utf8' }).stdout.trim();
    const entries = git(remote, 'ls-tree', 'ops/state') + `\n100644 blob ${blob}\tNOTAS.md\n`;
    const tree = spawnSync('git', ['mktree'], { cwd: remote, input: entries, encoding: 'utf8' }).stdout.trim();
    const commit = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit-tree', tree, '-p', first.commit, '-m', 'nota'], { cwd: remote, encoding: 'utf8' }).stdout.trim();
    git(remote, 'update-ref', 'refs/heads/ops/state', commit);
    await commitState(a, claimMutate('F0-ALPHA-001', MACHINE_A));
    assert.equal(git(remote, 'show', 'ops/state:NOTAS.md'), 'nota');
  });
});

describe('sin red y outbox', () => {
  test('lectura sin red: último ref conocido con stale; escritura: GitError offline', async () => {
    const { roots, base } = makeRepos();
    const [a] = roots;
    const ok = await commitState(a, claimMutate('F0-ALPHA-001', MACHINE_A));
    git(a, 'remote', 'set-url', 'origin', join(base, 'no-existe.git'));
    const r = readState(a);
    assert.equal(r.stale, true);
    assert.equal(r.offline, true);
    assert.equal(r.ref, ok.commit);
    assert.equal(r.state.board.tickets['F0-ALPHA-001'].status, 'claimed');
    await assert.rejects(commitState(a, claimMutate('F0-DELTA-001', MACHINE_A)), (err) => err instanceof GitError && err.offline && err.code === 'OFFLINE');
  });

  test('outbox: se reenvía en el siguiente commit con red; lo imposible va a rejected/', async () => {
    const { roots } = makeRepos();
    const [a] = roots;
    await commitState(a, (s) => prepareState(s, DEFS, ctxFor(MACHINE_A)));
    const replay = (state, data) => {
      const c = { ...data.ctx, now: new Date() };
      return applyOp(prepareState(state, DEFS, c), DEFS, data.op, data.args, c);
    };
    const gctx = { machine_id: MACHINE_A, orchestrator: 'gemini', actor: 'gemini' };
    writeOutbox(a, 'dispatch', {
      args: { envelope: { envelope_id: 'env_OUTBOX0001', ticket_id: 'F0-DELTA-001', to: 'claude', intent: 'build', assigned_subagent: 'workers-backend-builder' } },
      ctx: gctx,
    });
    writeOutbox(a, 'dispatch', { args: { envelope: { ticket_id: 'F0-NADA-001', to: 'claude', intent: 'build', assigned_subagent: 'x' } }, ctx: gctx });
    assert.equal(listOutbox(a).length, 2);
    const res = await commitState(a, claimMutate('F0-ALPHA-001', MACHINE_A), { replay });
    assert.equal(res.replayed, 2);
    assert.equal(listOutbox(a).length, 0);
    assert.ok(res.state.queues['to-claude'].envelopes.some((e) => e.envelope_id === 'env_OUTBOX0001'));
    assert.equal(res.state.board.tickets['F0-ALPHA-001'].status, 'claimed');
    const rejected = readdirSync(join(localRoot(a), 'outbox', 'rejected'));
    assert.equal(rejected.length, 1);
    const log = readdirSync(join(localRoot(a), 'logs')).map((f) => readFileSync(join(localRoot(a), 'logs', f), 'utf8')).join('');
    assert.match(log, /TICKET_NOT_DEFINED/);
  });
});

describe('vista, máquina y registro', () => {
  test('materializeView escribe de forma atómica y quita historiales que ya no existen', () => {
    const root = tempDir('vektor-view-');
    const s = claimMutate('F0-ALPHA-001', MACHINE_A)(prepareState(undefined, DEFS, ctxFor(MACHINE_A)));
    writeFileSync(join(root, 'x'), '');
    materializeView(root, s, { ref: 'a'.repeat(64) });
    const hdir = join(root, '.orchestrator', 'handoffs');
    assert.deepEqual(readdirSync(join(hdir, 'F0-ALPHA-001')), ['0001.json', '0002.json', '0003.json']);
    writeAtomic(join(hdir, 'F0-VIEJO-001', '0001.json'), '{}');
    materializeView(root, s, { ref: 'b'.repeat(64), stale: true });
    assert.ok(!existsSync(join(hdir, 'F0-VIEJO-001')));
    const meta = JSON.parse(readFileSync(join(root, '.orchestrator', '.local', 'view.json'), 'utf8'));
    assert.equal(meta.stale, true);
    const all = [];
    const walk = (d) => readdirSync(d, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(join(d, e.name)) : all.push(e.name)));
    walk(join(root, '.orchestrator'));
    assert.ok(!all.some((f) => f.endsWith('.tmp')), 'sin temporales');
  });

  test('machine.json: se crea una vez, m_ + 8 hex, y los worktrees comparten la del checkout principal', () => {
    const { roots } = makeRepos({ clones: 1 });
    const [a] = roots;
    const fresh = tempDir('vektor-machine-');
    git(fresh, 'init', '-q', '--object-format=sha256');
    const m1 = loadMachine(fresh);
    assert.match(m1.machine_id, /^m_[0-9a-f]{8}$/);
    assert.ok(m1.label.length > 0);
    assert.deepEqual(loadMachine(fresh), m1, 'estable');
    assert.equal(loadMachine(tempDir('vektor-machine-'), { create: false }), null);

    const wt = join(tempDir('vektor-wt-'), 'wt');
    git(a, 'worktree', 'add', '-q', '-b', 'feat/F0-ALPHA-001', wt);
    assert.equal(mainCheckoutRoot(wt), a);
    assert.equal(loadMachine(wt).machine_id, MACHINE_A);
    assert.equal(repoSnapshot(wt).status, '');
  });

  test('machine.json corrupto: error claro, no se regenera en silencio', () => {
    const root = tempDir('vektor-machine-');
    git(root, 'init', '-q', '--object-format=sha256');
    writeAtomic(join(root, '.orchestrator', '.local', 'machine.json'), '{"machine_id":"x"}');
    assert.throws(() => loadMachine(root), /machine_id válido/);
  });

  test('log: escribe en .local/logs/<fecha>.log y nunca lanza', () => {
    const root = tempDir('vektor-log-');
    const log = createLogger(root, 'prueba');
    const file = log.info('hola\nmundo', { a: 1 });
    assert.ok(file.endsWith(`${new Date().toISOString().slice(0, 10)}.log`));
    const text = readFileSync(file, 'utf8');
    assert.match(text, /INFO \[prueba\] .*hola ⏎ mundo \{"a":1\}/);
    const circular = {};
    circular.self = circular;
    assert.ok(log.warn('circular', circular));
  });

  test('loadConfig: valores por defecto, mezcla y validación', () => {
    const { roots } = makeRepos({ clones: 1, config: { cas_max_retries: 7 } });
    const cfg = loadConfig(roots[0]);
    assert.equal(cfg.cas_max_retries, 7);
    assert.equal(cfg.remote, 'origin');
    assert.equal(cfg.dispatch.max_parallel, 2);
    writeAtomic(join(roots[0], '.orchestrator', 'config.json'), JSON.stringify({ schema_version: 1, max_hops: 0 }));
    assert.throws(() => loadConfig(roots[0]), /max_hops: debe ser >= 1/);
  });
});
