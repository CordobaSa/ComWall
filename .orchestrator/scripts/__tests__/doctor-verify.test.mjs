// Verificación adversarial de F0-010r (doctor). Repos temporales: nunca el real.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { runDoctor } from '../doctor.mjs';
import { SCRIPTS, cleanupTemps, git, makeRepos } from './git-state-fixture.test.mjs';
import { REAL_GIT, fakeHome, put } from './setup-fixture.test.mjs';

after(cleanupTemps);

const REPO = resolve(SCRIPTS, '..', '..');
const SHIMS = ['pre-commit', 'pre-push', 'post-merge'];
const byId = (res, id) => res.checks.find((c) => c.id === id);

describe('shims de .githooks', () => {
  test('en el índice sin permiso de ejecución (100644, lo que deja un git add desde Windows): aviso; con 100755: OK', () => {
    const { roots } = makeRepos({ clones: 1 });
    const root = roots[0];
    const home = fakeHome();
    const paths = SHIMS.map((h) => `.githooks/${h}`);
    for (const h of SHIMS) put(root, `.githooks/${h}`, readFileSync(join(REPO, '.githooks', h)));
    git(root, 'add', '--chmod=-x', ...paths);
    git(root, 'commit', '-q', '--no-verify', '-m', 'shims sin x');
    git(root, 'config', 'core.hooksPath', '.githooks');
    assert.match(git(root, 'ls-files', '-s', '--', '.githooks/pre-push'), /^100644 /);

    // En macOS y Linux Git ignora un hook sin permiso de ejecución: el
    // guardrail del pre-commit y la protección de main no correrían.
    let c = byId(runDoctor({ root, home, gitBin: REAL_GIT }), 'hooks-exec');
    assert.ok(c, 'doctor comprueba los shims');
    assert.equal(c.status, 'warn', JSON.stringify(c));
    assert.match(c.detail, /permiso de ejecución/);
    assert.match(c.hint, /--chmod=\+x/);

    git(root, 'update-index', '--chmod=+x', ...paths);
    git(root, 'commit', '-q', '--no-verify', '-m', 'shims con x');
    if (process.platform !== 'win32') for (const h of SHIMS) chmodSync(join(root, '.githooks', h), 0o755);
    c = byId(runDoctor({ root, home, gitBin: REAL_GIT }), 'hooks-exec');
    assert.equal(c.status, 'ok', JSON.stringify(c));
  });

  test('si falta un shim: aviso que lo nombra', () => {
    const { roots } = makeRepos({ clones: 1 });
    const root = roots[0];
    for (const h of SHIMS) put(root, `.githooks/${h}`, readFileSync(join(REPO, '.githooks', h)));
    rmSync(join(root, '.githooks', 'pre-push'));
    const c = byId(runDoctor({ root, home: fakeHome(), gitBin: REAL_GIT }), 'hooks-exec');
    assert.equal(c.status, 'warn', JSON.stringify(c));
    assert.match(c.detail, /\.githooks\/pre-push/);
  });

  test('en el sistema de archivos sin permiso de ejecución (macOS/Linux): aviso', { skip: process.platform === 'win32' && 'permisos POSIX' }, () => {
    const { roots } = makeRepos({ clones: 1 });
    const root = roots[0];
    for (const h of SHIMS) {
      put(root, `.githooks/${h}`, readFileSync(join(REPO, '.githooks', h)));
      chmodSync(join(root, '.githooks', h), 0o644);
    }
    const c = byId(runDoctor({ root, home: fakeHome(), gitBin: REAL_GIT }), 'hooks-exec');
    assert.equal(c.status, 'warn', JSON.stringify(c));
    assert.match(c.detail, /permiso de ejecución/);
  });
});
