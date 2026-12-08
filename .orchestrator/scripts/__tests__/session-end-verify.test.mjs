// Verificación adversarial de F0-008b sobre session-end --wip. Cada prueba
// reproduce un fallo encontrado en la revisión y queda como regresión:
//
//   V1  --wip solo comprobaba que core.hooksPath apuntara a .githooks. Si el
//       árbol no tiene .githooks/pre-commit (p. ej. una rama anterior a
//       F0-010), Git no ejecuta ningún hook: el commit wip se creaba sin pasar
//       el guardrail y se subía al remoto público.
//   V2  el commit wip (que ahora siempre ejecuta el pre-commit del guardrail)
//       usaba el límite local de 30 s de runGit: con un guardrail lento, Git
//       moría a mitad del hook, el hook quedaba huérfano y session:end se
//       detenía entero con "se detuvo por un error".
//
// Repos SHA-256 temporales (makeRepos); nunca el repo real ni su remoto.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { runOp } from '../bus.mjs';
import { readState } from '../lib/git-state.mjs';
import { createWorktree } from '../worktree-create.mjs';
import { cleanupTemps, git, write } from './git-state-fixture.test.mjs';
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

async function working() {
  const repos = prepare();
  const [a] = repos.roots;
  await runOp(a, 'claim', { ticket_id: ID }, { orchestrator: 'claude' });
  await runOp(a, 'start', { ticket_id: ID }, { orchestrator: 'claude' });
  const wt = createWorktree({ name: ID, cwd: a });
  return { ...repos, a, wt };
}

describe('session-end --wip: verificación F0-008b', () => {
  test('V1: core.hooksPath = .githooks pero el árbol no tiene .githooks/pre-commit: se niega sin commit, subida ni liberación', async () => {
    const { a, wt, remote } = await working();
    enableRepoHooks(a);
    // El árbol del ticket no tiene el pre-commit (rama anterior a .githooks).
    rmSync(join(wt, '.githooks'), { recursive: true, force: true });
    assert.equal(existsSync(join(wt, '.githooks', 'pre-commit')), false, 'precondición');
    const head = commitFiles(wt, { 'src/alpha/a.ts': 'export const a = 1;\n' });
    write(wt, 'src/alpha/a.ts', 'export const a = 2;\n');
    const r = await runNode(SESSION_END, ['--wip'], { cwd: wt });
    assert.equal(r.code, 1, r.out + r.err);
    assert.match(r.out, /pre-commit/);
    assert.match(r.out, /npm run setup:machine|integra develop/);
    assert.equal(git(wt, 'rev-parse', 'HEAD'), head, 'no se creó un commit wip sin guardrail');
    assert.equal(remoteHas(remote, `refs/heads/feat/${ID}`), null, 'no se subió nada');
    assert.notEqual(readState(a).state.board.tickets[ID].lease, null, 'el arriendo sigue');
  });

  test('V1 (POSIX): un .githooks/pre-commit sin permiso de ejecución (Git lo ignora) también se niega', { skip: process.platform === 'win32' && 'solo POSIX: Windows no tiene bit de ejecución' }, async () => {
    const { a, wt, remote } = await working();
    const head = commitFiles(wt, { 'src/alpha/a.ts': 'export const a = 1;\n' });
    enableRepoHooks(a);
    chmodSync(join(wt, '.githooks', 'pre-commit'), 0o644);
    write(wt, 'src/alpha/a.ts', 'export const a = 2;\n');
    const r = await runNode(SESSION_END, ['--wip'], { cwd: wt });
    assert.equal(r.code, 1, r.out + r.err);
    assert.match(r.out, /no es ejecutable/);
    assert.equal(git(wt, 'rev-parse', 'HEAD'), head);
    assert.equal(remoteHas(remote, `refs/heads/feat/${ID}`), null);
  });

  test('V1b: con el pre-commit del árbol activo, un hook que rechaza el commit deja el ticket sin liberar', async () => {
    const { a, wt, remote } = await working();
    const head = commitFiles(wt, { 'src/alpha/a.ts': 'export const a = 1;\n' });
    enableRepoHooks(a);
    // Hook que rechaza, como haría el guardrail ante un secreto.
    write(wt, '.githooks/pre-commit', '#!/bin/sh\necho "[pre-commit] Rechazado" >&2\nexit 1\n');
    chmodSync(join(wt, '.githooks', 'pre-commit'), 0o755);
    write(wt, 'src/alpha/a.ts', 'export const a = 2;\n');
    const r = await runNode(SESSION_END, ['--wip'], { cwd: wt });
    assert.equal(r.code, 1, r.out + r.err);
    assert.match(r.out, /no se pudo crear el commit wip/);
    assert.equal(git(wt, 'rev-parse', 'HEAD'), head);
    assert.match(r.out, /NO se libera/);
    assert.notEqual(readState(a).state.board.tickets[ID].lease, null, 'el arriendo sigue');
    // La rama confirmada sí puede subirse; lo sin confirmar se queda en local.
    const pushed = remoteHas(remote, `refs/heads/feat/${ID}`);
    assert.ok(pushed === null || pushed === head);
  });

  test('V2: un pre-commit que tarda más de 30 s (el guardrail con la máquina cargada) no corta el commit wip', async () => {
    const { a, wt, remote } = await working();
    commitFiles(wt, { 'src/alpha/a.ts': 'export const a = 1;\n' });
    enableRepoHooks(a);
    // La compuerta da al guardrail hasta 120 s; el pre-commit ejecuta el mismo
    // guardrail sobre todo lo preparado. Aquí, 35 s de espera.
    write(wt, '.githooks/pre-commit', '#!/bin/sh\nexec node -e "setTimeout(() => {}, 35000)"\n');
    chmodSync(join(wt, '.githooks', 'pre-commit'), 0o755);
    write(wt, 'src/alpha/a.ts', 'export const a = 2;\n');
    const r = await runNode(SESSION_END, ['--wip'], { cwd: wt });
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(git(wt, 'log', '-1', '--format=%s'), `wip: ${ID}`);
    assert.equal(remoteHas(remote, `refs/heads/feat/${ID}`), git(wt, 'rev-parse', 'HEAD'));
    assert.equal(existsSync(join(a, '.git', 'worktrees', ID, 'index.lock')), false, 'sin index.lock huérfano');
  });
});
