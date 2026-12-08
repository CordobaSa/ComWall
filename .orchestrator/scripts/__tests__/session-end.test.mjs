// Pruebas de session-end.mjs (npm run session:end, F0-008): se detiene con
// worktrees sucios, --wip crea commits "wip: <ticket>", sube las ramas de
// ticket sin forzar y libera los arriendos in_progress de esta máquina.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';

import { runOp } from '../bus.mjs';
import { readState } from '../lib/git-state.mjs';
import { createWorktree } from '../worktree-create.mjs';
import { MACHINE_A, cleanupTemps, git, validStateFiles, write, writeRawState } from './git-state-fixture.test.mjs';
import { SESSION_END, commitFiles, enableRepoHooks, prepare, runNode } from './fixtures/gate/helpers.mjs';

after(cleanupTemps);

const ID = 'F0-ALPHA-001';

function remoteHas(remote, ref) {
  try {
    return git(remote, 'rev-parse', '--verify', '--quiet', ref);
  } catch {
    return null;
  }
}

/** A trabaja en ALPHA (in_progress) desde su worktree y en DELTA (solo claimed). */
async function working() {
  const repos = prepare();
  const [a] = repos.roots;
  await runOp(a, 'claim', { ticket_id: ID }, { orchestrator: 'claude' });
  await runOp(a, 'start', { ticket_id: ID }, { orchestrator: 'claude' });
  await runOp(a, 'claim', { ticket_id: 'F0-DELTA-001' }, { orchestrator: 'claude' });
  const wt = createWorktree({ name: ID, cwd: a });
  return { ...repos, a, wt };
}

describe('session-end', () => {
  test('worktree con cambios sin confirmar: se detiene con exit 1 sin subir ni liberar nada', async () => {
    const { a, wt, remote } = await working();
    commitFiles(wt, { 'src/alpha/a.ts': 'export const a = 1;\n' });
    write(wt, 'src/alpha/a.ts', 'export const a = 2;\n');
    write(wt, 'src/alpha/nuevo.ts', 'x\n');
    const r = await runNode(SESSION_END, ['--root', a]);
    assert.equal(r.code, 1, r.out + r.err);
    assert.match(r.out, /DETENIDO: 1 worktree\(s\) con cambios sin confirmar/);
    assert.match(r.out, /feat\/F0-ALPHA-001/);
    assert.match(r.out, /--wip/);
    assert.equal(remoteHas(remote, `refs/heads/feat/${ID}`), null, 'no se subió nada');
    assert.notEqual(readState(a).state.board.tickets[ID].lease, null, 'el arriendo sigue');
  });

  test('--wip sin core.hooksPath = .githooks: se niega (npm run setup:machine) sin commit, subida ni liberación', async () => {
    const { a, wt, remote } = await working();
    const head = commitFiles(wt, { 'src/alpha/a.ts': 'export const a = 1;\n' });
    write(wt, 'src/alpha/a.ts', 'export const a = 2;\n');
    for (const hooksPath of [null, '.git/hooks', 'otros-hooks']) {
      if (hooksPath) git(a, 'config', 'core.hooksPath', hooksPath);
      const r = await runNode(SESSION_END, ['--wip'], { cwd: wt });
      assert.equal(r.code, 1, `${hooksPath}: ${r.out}${r.err}`);
      assert.match(r.out, /core\.hooksPath/);
      assert.match(r.out, /npm run setup:machine/);
      assert.equal(git(wt, 'rev-parse', 'HEAD'), head, `${hooksPath}: no se creó ningún commit wip`);
      assert.notEqual(git(wt, 'status', '--porcelain'), '', 'los cambios siguen sin confirmar');
      assert.equal(remoteHas(remote, `refs/heads/feat/${ID}`), null, 'no se subió nada');
      assert.notEqual(readState(a).state.board.tickets[ID].lease, null, 'el arriendo sigue');
    }
    // Con los hooks del repo activos, --wip sigue adelante.
    enableRepoHooks(a);
    const ok = await runNode(SESSION_END, ['--wip'], { cwd: wt });
    assert.equal(ok.code, 0, ok.out + ok.err);
    assert.equal(git(wt, 'log', '-1', '--format=%s'), `wip: ${ID}`);
  });

  test('ticket sin rama registrada: la rama sale de su definición (arch/<ID> para Gemini) y no se libera si no se subió', async () => {
    // Definiciones leídas del ref confirmado (definitions_ref), como el bus.
    const repos = prepare({ clones: 2, config: { definitions_ref: 'origin/develop' } });
    const [a, b] = repos.roots;
    const GAMMA = 'F0-GAMMA-001';
    const until = new Date(Date.now() + 3600_000).toISOString();
    const now = new Date().toISOString();
    writeRawState(
      repos.remote,
      validStateFiles({
        schema_version: 1,
        tickets: {
          [GAMMA]: {
            status: 'in_progress',
            lease: { orchestrator: 'gemini', machine_id: MACHINE_A, lease_until: until },
            hops: 0, circuit_open: false, blocked_reason: null, gate_attempts: 0, updated_at: now,
          },
        },
      }),
      { message: 'estado sin rama registrada' },
    );
    // Otra máquina sube a arch/<ID> un historial distinto: la de A no se puede subir sin forzar.
    git(b, 'checkout', '-q', '-b', `arch/${GAMMA}`);
    commitFiles(b, { 'docs/gamma/b.md': 'b\n' });
    git(b, 'push', '-q', 'origin', `arch/${GAMMA}`);
    git(a, 'checkout', '-q', '-b', `arch/${GAMMA}`);
    commitFiles(a, { 'docs/gamma/a.md': 'a\n' });
    const r = await runNode(SESSION_END, ['--root', a]);
    assert.equal(r.code, 1, r.out + r.err);
    assert.match(r.out, /arch\/F0-GAMMA-001: NO se pudo subir/);
    assert.match(r.out, /F0-GAMMA-001: NO se libera porque su rama arch\/F0-GAMMA-001 no está subida/);
    assert.notEqual(readState(a).state.board.tickets[GAMMA].lease, null, 'el arriendo sigue');
  });

  test('--wip: commit "wip: <ticket>", rama subida y arriendo in_progress liberado (reanudable)', async () => {
    const { a, wt, remote } = await working();
    enableRepoHooks(a);
    commitFiles(wt, { 'src/alpha/a.ts': 'export const a = 1;\n' });
    write(wt, 'src/alpha/a.ts', 'export const a = 2;\n');
    const r = await runNode(SESSION_END, ['--wip'], { cwd: wt });
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(git(wt, 'log', '-1', '--format=%s'), `wip: ${ID}`);
    assert.equal(git(wt, 'status', '--porcelain'), '');
    assert.equal(remoteHas(remote, `refs/heads/feat/${ID}`), git(wt, 'rev-parse', 'HEAD'), 'rama subida sin forzar');
    const t = readState(a).state.board.tickets[ID];
    assert.equal(t.status, 'in_progress');
    assert.equal(t.lease, null, 'arriendo liberado: reanudable desde otra máquina');
    const delta = readState(a).state.board.tickets['F0-DELTA-001'];
    assert.equal(delta.status, 'claimed');
    assert.notEqual(delta.lease, null, 'solo se liberan los in_progress');
    assert.match(r.out, /F0-ALPHA-001: arriendo liberado/);
    assert.match(r.out, /F0-DELTA-001 \[claimed\]: sigue con el arriendo/);

    // Segunda vez: nada pendiente, todo en orden.
    const again = await runNode(SESSION_END, ['--root', a]);
    assert.equal(again.code, 0, again.out + again.err);
    assert.match(again.out, /Nada que subir/);
  });

  test('una rama que no se puede subir sin forzar: no se libera su ticket y sale con 1', async () => {
    const repos = prepare({ clones: 2 });
    const [a, b] = repos.roots;
    await runOp(a, 'claim', { ticket_id: ID }, { orchestrator: 'claude' });
    await runOp(a, 'start', { ticket_id: ID }, { orchestrator: 'claude' });
    // Otra máquina sube a la misma rama un historial distinto.
    git(b, 'checkout', '-q', '-b', `feat/${ID}`);
    commitFiles(b, { 'src/alpha/b.ts': 'b\n' });
    git(b, 'push', '-q', 'origin', `feat/${ID}`);
    git(a, 'checkout', '-q', '-b', `feat/${ID}`);
    commitFiles(a, { 'src/alpha/a.ts': 'a\n' });
    const r = await runNode(SESSION_END, ['--root', a]);
    assert.equal(r.code, 1, r.out + r.err);
    assert.match(r.out, /feat\/F0-ALPHA-001: NO se pudo subir/);
    assert.match(r.out, /F0-ALPHA-001: NO se libera/);
    assert.notEqual(readState(a).state.board.tickets[ID].lease, null);
  });

  test('sin red: lo dice y sale con 1 sin liberar nada', async () => {
    const { a, base } = await working();
    git(a, 'remote', 'set-url', 'origin', `${base}/no-existe.git`);
    const r = await runNode(SESSION_END, ['--root', a]);
    assert.equal(r.code, 1, r.out + r.err);
    assert.match(r.out, /Sin conexión/);
  });
});
