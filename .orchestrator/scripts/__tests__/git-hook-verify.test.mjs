// Verificación adversarial de F0-010r (git-hook y shims de .githooks).
// Solo lee el índice del repo real; los cambios ocurren en repos temporales.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { SCRIPTS, cleanupTemps, git, makeRepos } from './git-state-fixture.test.mjs';
import { put } from './setup-fixture.test.mjs';

after(cleanupTemps);

const REPO = resolve(SCRIPTS, '..', '..');
const SHIMS = ['pre-commit', 'pre-push', 'post-merge'];

describe('modo de los shims en Git', () => {
  test('premisa: un git add normal desde Windows los deja en 100644 (en macOS y Linux Git los ignoraría)', { skip: process.platform !== 'win32' && 'solo Windows' }, () => {
    const { roots } = makeRepos({ clones: 1 });
    const root = roots[0];
    for (const h of SHIMS) put(root, `.githooks/${h}`, readFileSync(join(REPO, '.githooks', h)));
    git(root, 'add', '.githooks');
    for (const h of SHIMS) assert.match(git(root, 'ls-files', '-s', '--', `.githooks/${h}`), /^100644 /, h);
  });

  test('en el repo real, cada shim versionado es ejecutable (100755)', () => {
    // Mientras no estén versionados no hay nada que comprobar; al confirmarlos
    // hay que hacerlo con: git add --chmod=+x .githooks/pre-commit .githooks/pre-push .githooks/post-merge
    for (const h of SHIMS) {
      const line = git(REPO, 'ls-files', '-s', '--', `.githooks/${h}`);
      if (!line) continue;
      assert.match(line, /^100755 /, `.githooks/${h} está en el índice sin permiso de ejecución: ${line}`);
    }
  });
});
