// Pruebas de worktrees-prune.mjs (F0-010): solo retira worktrees de
// .claude/worktrees de tickets fusionados (tablero en merged o rama contenida
// en origin/develop) sin nada pendiente; nunca fuerza ni borra ramas.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

import { cleanupTemps, git, makeRepos, validStateFiles, writeRawState } from './git-state-fixture.test.mjs';
import { PRUNE, put, runScript } from './setup-fixture.test.mjs';

after(cleanupTemps);

const now = () => new Date().toISOString();
const ticket = (status, lease = null) => ({
  status, lease, hops: 0, circuit_open: false, blocked_reason: null, blocked_from: null, gate_attempts: 0, last_gate: null, updated_at: now(),
});

function addWorktree(root, id, base = 'origin/develop') {
  const wt = join(root, '.claude', 'worktrees', id);
  git(root, 'worktree', 'add', '-q', '-b', `feat/${id}`, wt, base);
  return wt;
}

function commit(wt, file, text = 'x\n') {
  put(wt, file, text);
  git(wt, 'add', file);
  git(wt, 'commit', '-q', '-m', `cambio ${file}`);
}

function prune(root, args = []) {
  return runScript(PRUNE, [...args, '--root', root]);
}

function lineFor(out, id) {
  const lines = out.split('\n');
  const i = lines.findIndex((l) => l.includes(`[feat/${id}]`));
  assert.ok(i >= 0, `sin línea para ${id}:\n${out}`);
  return `${lines[i]} ${lines[i + 1]}`;
}

test('worktrees:prune retira solo lo fusionado y limpio, respeta lo pendiente y nunca borra ramas', () => {
  const { roots, remote } = makeRepos({ clones: 1 });
  const a = roots[0];
  appendFileSync(join(a, '.git', 'info', 'exclude'), '.env.local\nnode_modules/\n');

  // Fusionados en develop (merge en el checkout principal + push).
  const merged = ['F0-W1-001', 'F0-W2-001', 'F0-W3-001', 'F0-W4-001', 'F0-W5-001', 'F0-W10-001', 'F0-W11-001'];
  const wts = {};
  for (const id of merged) {
    wts[id] = addWorktree(a, id);
    commit(wts[id], `src/${id}.txt`);
    git(a, 'push', '-q', 'origin', `feat/${id}`);
  }
  for (const id of merged) git(a, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'merge', '-q', '--no-ff', '-m', `merge ${id}`, `feat/${id}`);
  git(a, 'push', '-q', 'origin', 'develop');

  // Estado pendiente en algunos fusionados.
  put(wts['F0-W2-001'], 'src/F0-W2-001.txt', 'modificado\n'); // cambio sin confirmar
  put(wts['F0-W3-001'], 'nuevo.txt', 'sin seguimiento\n'); // archivo sin seguimiento
  put(wts['F0-W4-001'], '.env.local', 'APP_URL=\n'); // ignorado y no regenerable
  put(wts['F0-W5-001'], 'node_modules/pkg/index.js', '// regenerable\n'); // ignorado regenerable
  // Candado de una sesión que ya terminó (su pid no existe): se puede quitar.
  // Un candado sin pid (puesto a mano) se respeta: lo cubre setup-redteam.test.mjs.
  const deadPid = spawnSync(process.execPath, ['-e', '0']).pid;
  git(a, 'worktree', 'lock', '--reason', `claude agent (pid ${deadPid})`, wts['F0-W10-001']);
  git(a, 'worktree', 'lock', '--reason', `claude agent (pid ${process.pid})`, wts['F0-W11-001']);

  // Fusionado por squash: commits publicados que no están en develop, tablero en merged.
  const squash = addWorktree(a, 'F0-DELTA-001');
  commit(squash, 'src/delta/a.txt');
  git(a, 'push', '-q', 'origin', 'feat/F0-DELTA-001');
  // En merged, pero con un commit sin publicar.
  const unpushed = addWorktree(a, 'F0-W7-001');
  commit(unpushed, 'src/w7.txt');
  // Sin fusionar.
  const open = addWorktree(a, 'F0-W8-001');
  commit(open, 'src/w8.txt');
  git(a, 'push', '-q', 'origin', 'feat/F0-W8-001');
  // Recién creado (contenido en develop) pero el ticket está en curso.
  addWorktree(a, 'F0-ALPHA-001');
  // Fuera de .claude/worktrees: nunca se toca.
  const outside = join(a, '..', 'fuera-wt');
  git(a, 'worktree', 'add', '-q', '-b', 'feat/F0-OUT-001', outside, 'origin/develop');

  writeRawState(remote, validStateFiles({
    schema_version: 1,
    tickets: {
      'F0-DELTA-001': ticket('merged'),
      'F0-W7-001': ticket('merged'),
      'F0-W8-001': ticket('review'),
      'F0-ALPHA-001': ticket('claimed', { orchestrator: 'claude', machine_id: 'm_aaaaaaaa', lease_until: new Date(Date.now() + 3600e3).toISOString() }),
    },
  }));

  const branchesBefore = git(a, 'branch', '--list', 'feat/*', '--format=%(refname:short)');
  const expectRemoved = ['F0-W1-001', 'F0-W5-001', 'F0-W10-001', 'F0-DELTA-001'];
  const expectKept = {
    'F0-W2-001': /cambios sin confirmar/,
    'F0-W3-001': /sin seguimiento.*nuevo\.txt/,
    'F0-W4-001': /ignorados que no se pueden regenerar.*\.env\.local/,
    'F0-W11-001': new RegExp(`proceso vivo \\(pid ${process.pid}\\)`),
    'F0-W7-001': /1 commits sin publicar/,
    'F0-W8-001': /ticket F0-W8-001 en review y su rama no está en origin\/develop/,
    'F0-ALPHA-001': /sigue en claimed/,
  };

  // --dry-run: informa y no cambia nada.
  const listBefore = git(a, 'worktree', 'list', '--porcelain');
  const dry = prune(a, ['--dry-run']);
  assert.equal(dry.code, 0, dry.out + dry.err);
  for (const id of expectRemoved) assert.match(lineFor(dry.out, id), /SE RETIRARÍA/, id);
  for (const [id, why] of Object.entries(expectKept)) assert.match(lineFor(dry.out, id), why, id);
  assert.match(lineFor(dry.out, 'F0-W10-001'), /se desbloquearía/);
  assert.equal(git(a, 'worktree', 'list', '--porcelain'), listBefore, '--dry-run no cambia nada');

  // Ejecución real.
  const r = prune(a);
  assert.equal(r.code, 0, r.out + r.err);
  for (const id of expectRemoved) {
    assert.match(lineFor(r.out, id), /RETIRADO/, id);
    assert.equal(existsSync(join(a, '.claude', 'worktrees', id)), false, `${id} retirado`);
  }
  assert.match(lineFor(r.out, 'F0-W10-001'), /desbloqueado/);
  for (const [id, why] of Object.entries(expectKept)) {
    assert.match(lineFor(r.out, id), /SE CONSERVA/, id);
    assert.match(lineFor(r.out, id), why, id);
    assert.ok(existsSync(join(a, '.claude', 'worktrees', id)), `${id} sigue en disco`);
  }
  assert.ok(existsSync(join(wts['F0-W4-001'], '.env.local')), 'el .env.local del worktree sigue ahí');
  assert.ok(existsSync(outside), 'el worktree fuera de .claude/worktrees no se toca');
  assert.ok(!r.out.includes('fuera-wt'));
  assert.equal(git(a, 'branch', '--list', 'feat/*', '--format=%(refname:short)'), branchesBefore, 'ninguna rama borrada');
  assert.match(r.out, /Resumen: 4 retirados, 7 conservados, 0 errores\. Las ramas no se tocan\./);

  // Segunda ejecución: nada más que retirar.
  const r2 = prune(a);
  assert.equal(r2.code, 0);
  assert.match(r2.out, /Resumen: 0 retirados, 7 conservados/);
});

test('sin worktrees: lo dice y termina bien', () => {
  const { roots } = makeRepos({ clones: 1 });
  const r = prune(roots[0]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /No hay worktrees en \.claude\/worktrees\./);
});
