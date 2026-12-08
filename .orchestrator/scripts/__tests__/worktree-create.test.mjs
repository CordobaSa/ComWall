// Pruebas de worktree-create.mjs (hook WorktreeCreate, F0-008): ID nuevo,
// ID con rama remota (reanudación), agent-<id>, idempotencia, desde dentro de
// otro worktree y nombres hostiles.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { invalidNameReason } from '../lib/session/worktree.mjs';
import { cleanupTemps, git } from './git-state-fixture.test.mjs';
import { WT_CREATE, commitFiles, prepare, runNode } from './fixtures/gate/helpers.mjs';

after(cleanupTemps);

const wtPath = (root, name) => join(resolve(root), '.claude', 'worktrees', name);
const sameFile = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

async function create(cwd, name) {
  return runNode(WT_CREATE, [], { input: { session_id: 's1', transcript_path: 'x', cwd, hook_event_name: 'WorktreeCreate', name } });
}

describe('worktree-create', () => {
  test('ID nuevo: feat/<ID> desde origin/develop; stdout es solo la ruta; idempotente', async () => {
    const { roots } = prepare();
    const [a] = roots;
    const r = await create(a, 'F0-ALPHA-001');
    assert.equal(r.code, 0, r.err);
    const expected = wtPath(a, 'F0-ALPHA-001');
    assert.ok(sameFile(r.out, expected), `stdout: ${JSON.stringify(r.out)}`);
    assert.equal(r.out, r.out.trim(), 'sin espacios ni saltos de línea');
    assert.ok(existsSync(join(expected, 'README.md')));
    assert.equal(git(expected, 'branch', '--show-current'), 'feat/F0-ALPHA-001');
    assert.equal(git(expected, 'rev-parse', 'HEAD'), git(a, 'rev-parse', 'origin/develop'));
    assert.match(r.err, /listo en la rama feat\/F0-ALPHA-001/, 'los mensajes van a stderr');

    const again = await create(a, 'F0-ALPHA-001');
    assert.equal(again.code, 0, again.err);
    assert.ok(sameFile(again.out, expected));
    assert.match(again.err, /ya existe/);

    // Desde dentro del propio worktree: el destino sigue siendo el checkout principal.
    const nested = await create(expected, 'agent-a1b2c3');
    assert.equal(nested.code, 0, nested.err);
    assert.ok(sameFile(nested.out, wtPath(a, 'agent-a1b2c3')));
    assert.equal(git(nested.out, 'branch', '--show-current'), 'wt/agent-a1b2c3');
    assert.equal(git(nested.out, 'rev-parse', 'HEAD'), git(a, 'rev-parse', 'origin/develop'));
    assert.equal(git(a, 'status', '--porcelain'), '', 'el checkout principal sigue limpio');
  });

  test('ID con rama remota: reanuda desde origin/feat/<ID> con seguimiento', async () => {
    const { roots } = prepare({ clones: 2 });
    const [a, b] = roots;
    // La máquina B trabajó en el ticket y subió su rama.
    git(b, 'checkout', '-q', '-b', 'feat/F0-DELTA-001');
    const head = commitFiles(b, { 'src/delta/x.ts': 'export const x = 1;\n' });
    git(b, 'push', '-q', 'origin', 'feat/F0-DELTA-001');

    const r = await create(a, 'F0-DELTA-001');
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, /Reanudación/);
    assert.equal(git(r.out, 'rev-parse', 'HEAD'), head);
    assert.equal(git(r.out, 'rev-parse', '--abbrev-ref', '@{upstream}'), 'origin/feat/F0-DELTA-001');
    assert.ok(existsSync(join(r.out, 'src', 'delta', 'x.ts')));
  });

  test('rama local por detrás de la remota: se avanza sin perder nada', async () => {
    const { roots } = prepare({ clones: 2 });
    const [a, b] = roots;
    git(a, 'branch', 'feat/F0-DELTA-001', 'origin/develop');
    git(b, 'checkout', '-q', '-b', 'feat/F0-DELTA-001');
    const head = commitFiles(b, { 'src/delta/y.ts': 'y\n' });
    git(b, 'push', '-q', 'origin', 'feat/F0-DELTA-001');
    const r = await create(a, 'F0-DELTA-001');
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, /avanzada \(fast-forward\)/);
    assert.equal(git(r.out, 'rev-parse', 'HEAD'), head);
  });

  test('nombres hostiles: código ≠ 0, motivo por stderr y nada creado', async () => {
    const { roots, base } = prepare();
    const [a] = roots;
    const hostile = ['../fuera', '..', 'a/b', 'a\\b', '', 'CON', 'nul.txt', 'x.lock', '-rf', '.oculto', 'con espacio', 'ñandú', 'a..b', 'fin.', 'x'.repeat(101)];
    for (const name of hostile) {
      const r = await create(a, name);
      assert.notEqual(r.code, 0, `aceptó ${JSON.stringify(name)}`);
      assert.equal(r.out, '', 'stdout vacío');
      assert.match(r.err, /no válido|Falta|falta/, name);
    }
    const r = await runNode(WT_CREATE, [], { input: { cwd: a } });
    assert.notEqual(r.code, 0, 'sin name');
    assert.ok(!existsSync(join(a, '.claude')), 'no se creó nada');
    assert.ok(!existsSync(join(dirname(a), 'fuera')));
    assert.ok(!readdirSync(base).includes('fuera'));
    assert.equal(git(a, 'worktree', 'list').split('\n').length, 1);
    for (const ok of ['F0-ALPHA-001', 'agent-a1b2c3', 'mi_worktree.2']) assert.equal(invalidNameReason(ok), null, ok);
  });

  test('carpeta ocupada o rama en uso: falla sin tocar nada', async () => {
    const { roots } = prepare();
    const [a] = roots;
    const first = await create(a, 'agent-uno');
    assert.equal(first.code, 0, first.err);
    // La rama wt/agent-uno ya está en ese worktree: otro nombre no puede tomarla, y el mismo nombre en otra rama tampoco.
    git(first.out, 'checkout', '-q', '-b', 'wt/otra');
    const r = await create(a, 'agent-uno');
    assert.notEqual(r.code, 0);
    assert.match(r.err, /wt\/otra/);
    const out = await runNode(WT_CREATE, [], { input: { name: 'F0-ALPHA-001', cwd: join(a, '..') } });
    assert.notEqual(out.code, 0, 'fuera de un repo falla');
    assert.match(out.err, /no está dentro de un repositorio/);
  });
});
