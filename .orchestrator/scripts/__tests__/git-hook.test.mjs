// Pruebas de los hooks de Git (F0-010): shims sh de .githooks que delegan en
// git-hook.mjs. Se ejecutan de verdad con git (sh de Git para Windows en
// Windows) sobre repos SHA-256 temporales con una copia de los scripts.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, readFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

import { checkPushLines } from '../git-hook.mjs';
import { SCRIPTS, cleanEnv, cleanupTemps, git, makeRepos } from './git-state-fixture.test.mjs';
import { GIT_HOOK, put, runScript } from './setup-fixture.test.mjs';

after(cleanupTemps);

const REPO = resolve(SCRIPTS, '..', '..');
const HOOKS = ['pre-commit', 'pre-push', 'post-merge'];
const Z64 = '0'.repeat(64);
const Z40 = '0'.repeat(40);
const A64 = 'a'.repeat(64);

/** Copia shims, scripts (sin pruebas) y configuración del guard; activa core.hooksPath. */
function installHooks(root) {
  for (const h of HOOKS) {
    const dest = join(root, '.githooks', h);
    cpSync(join(REPO, '.githooks', h), dest);
    if (process.platform !== 'win32') chmodSync(dest, 0o755);
  }
  cpSync(SCRIPTS, join(root, '.orchestrator', 'scripts'), {
    recursive: true,
    filter: (src) => !src.split(sep).includes('__tests__'),
  });
  cpSync(join(REPO, '.orchestrator', 'guard.config.json'), join(root, '.orchestrator', 'guard.config.json'));
  git(root, 'config', 'core.hooksPath', '.githooks');
}

function gitTry(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: cleanEnv() });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

describe('shims', () => {
  test('cada shim es sh de una línea que delega en git-hook.mjs con fin de línea LF', () => {
    for (const h of HOOKS) {
      const text = readFileSync(join(REPO, '.githooks', h), 'utf8');
      assert.equal(text, `#!/bin/sh\nexec node .orchestrator/scripts/git-hook.mjs ${h} "$@"\n`);
    }
  });
});

describe('pre-push', () => {
  test('reglas: main rechazado; borrado de main/develop rechazado; lo demás pasa', () => {
    assert.deepEqual(checkPushLines(`refs/heads/develop ${A64} refs/heads/develop ${A64}\n`), []);
    assert.deepEqual(checkPushLines(`refs/heads/x ${A64} refs/heads/ops/state ${A64}\nrefs/heads/feat/F0-X-001 ${A64} refs/heads/feat/F0-X-001 ${Z64}\n`), []);
    assert.deepEqual(checkPushLines(`refs/heads/arch/F0-X-001 ${A64} refs/heads/arch/F0-X-001 ${A64}\n`), []);
    assert.deepEqual(checkPushLines(`(delete) ${Z64} refs/heads/feat/F0-X-001 ${A64}\n`), [], 'borrar una rama de ticket se permite');
    assert.deepEqual(checkPushLines(''), []);
    assert.equal(checkPushLines(`refs/heads/develop ${A64} refs/heads/main ${A64}\n`).length, 1);
    assert.equal(checkPushLines(`refs/heads/x ${A64} refs/heads/main ${Z40}\n`).length, 1, 'también en repos SHA-1');
    assert.match(checkPushLines(`(delete) ${Z64} refs/heads/develop ${A64}\n`)[0], /Borrar develop/);
    assert.match(checkPushLines(`(delete) ${Z64} refs/heads/main ${A64}\n`)[0], /Borrar main/);
    assert.equal(checkPushLines(`refs/heads/a ${A64} refs/heads/feat/F0-X-001 ${A64}\r\nrefs/heads/b ${A64} refs/heads/main ${A64}\r\n`).length, 1);
  });

  test('CLI: exit 1 con motivo en stderr; exit 0 en silencio', () => {
    let r = runScript(GIT_HOOK, ['pre-push', 'origin', 'url'], { input: `refs/heads/x ${A64} refs/heads/main ${Z64}\n` });
    assert.equal(r.code, 1);
    assert.match(r.err, /main solo recibe cambios por PR/);
    assert.equal(r.out, '');
    r = runScript(GIT_HOOK, ['pre-push', 'origin', 'url'], { input: `refs/heads/x ${A64} refs/heads/ops/state ${A64}\n` });
    assert.equal(r.code, 0);
    assert.equal(r.out + r.err, '');
  });

  test('con git real: push a main y borrado de develop rechazados; ticket, develop y ops/state pasan', () => {
    const { roots, remote } = makeRepos({ clones: 1 });
    const a = roots[0];
    installHooks(a);
    let r = gitTry(a, 'push', 'origin', 'HEAD:refs/heads/main');
    assert.notEqual(r.code, 0, 'push a main rechazado');
    assert.match(r.err, /main solo recibe cambios por PR/);
    assert.equal(gitTry(remote, 'rev-parse', '--verify', '--quiet', 'refs/heads/main').code, 1, 'main no llegó al remoto');

    git(a, 'switch', '-q', '-c', 'feat/F0-X-001');
    put(a, 'src/x.txt', 'x\n');
    git(a, 'add', 'src/x.txt');
    git(a, 'commit', '-q', '--no-verify', '-m', 'x');
    r = gitTry(a, 'push', 'origin', 'feat/F0-X-001');
    assert.equal(r.code, 0, r.err);
    r = gitTry(a, 'push', 'origin', 'feat/F0-X-001:refs/heads/develop');
    assert.equal(r.code, 0, `develop (fast-forward) pasa: ${r.err}`);
    r = gitTry(a, 'push', 'origin', 'origin/ops/state:refs/heads/ops/state');
    assert.equal(r.code, 0, r.err);
    r = gitTry(a, 'push', 'origin', '--delete', 'develop');
    assert.notEqual(r.code, 0);
    assert.match(r.err, /Borrar develop está prohibido/);
    r = gitTry(a, 'push', 'origin', '--delete', 'feat/F0-X-001');
    assert.equal(r.code, 0, `borrar una rama de ticket se permite: ${r.err}`);
  });
});

describe('pre-commit', () => {
  test('el guardrail audita lo preparado (también con commit -a) y bloquea violaciones', () => {
    const { roots } = makeRepos({ clones: 1 });
    const a = roots[0];
    installHooks(a);
    // Permiso prohibido construido en tiempo de ejecución (base64) para que este archivo no lo contenga.
    const scope = Buffer.from('aHR0cHM6Ly93d3cuZ29vZ2xlYXBpcy5jb20vYXV0aC9nbWFpbC5yZWFkb25seQ==', 'base64').toString('utf8');
    put(a, 'src/scopes.ts', `export const SCOPE = '${scope}';\n`);
    git(a, 'add', 'src/scopes.ts');
    let r = gitTry(a, 'commit', '-m', 'mal');
    assert.notEqual(r.code, 0, 'commit bloqueado');
    assert.match(r.err, /src\/scopes\.ts:1 R2/);
    assert.match(r.err, /\[pre-commit\] El guardrail encontró violaciones/);

    put(a, 'src/scopes.ts', "export const SCOPE = 'https://www.googleapis.com/auth/tasks';\n");
    git(a, 'add', 'src/scopes.ts');
    r = gitTry(a, 'commit', '-m', 'bien');
    assert.equal(r.code, 0, r.err);

    // commit -a usa un índice temporal (GIT_INDEX_FILE): el guard debe verlo.
    put(a, 'src/scopes.ts', `export const SCOPE = '${scope}';\n`);
    r = gitTry(a, 'commit', '-a', '-m', 'mal con -a');
    assert.notEqual(r.code, 0);
    assert.match(r.err, /R2/);
  });

  test('si el commit toca skills, exige el espejo al día', () => {
    const { roots } = makeRepos({ clones: 1 });
    const a = roots[0];
    installHooks(a);
    put(a, '.agents/skills/demo-skill/SKILL.md', '---\nname: demo-skill\ndescription: Skill de prueba.\n---\n# Demo\n');
    let r = gitTry(a, 'add', '.agents/skills');
    r = gitTry(a, 'commit', '-m', 'skill sin espejo');
    assert.notEqual(r.code, 0, 'fuente sin espejo: bloqueado');
    assert.match(r.err, /\.claude\/skills no coincide/);

    assert.equal(runScript(join(a, '.orchestrator', 'scripts', 'sync-skills.mjs'), ['--root', a]).code, 0);
    git(a, 'add', '.agents/skills', '.claude/skills');
    r = gitTry(a, 'commit', '-m', 'skill con espejo');
    assert.equal(r.code, 0, r.err);

    put(a, '.claude/skills/demo-skill/SKILL.md', '---\nname: demo-skill\ndescription: Editado a mano.\n---\n');
    git(a, 'add', '.claude/skills');
    r = gitTry(a, 'commit', '-m', 'espejo editado a mano');
    assert.notEqual(r.code, 0);
    assert.match(r.err, /Edita \.agents\/skills\//);
  });
});

describe('post-merge', () => {
  test('tras un pull que trae skills, el espejo se regenera solo', () => {
    const { roots } = makeRepos({ clones: 2 });
    const [a, b] = roots;
    installHooks(b);
    put(a, '.agents/skills/demo-skill/SKILL.md', '---\nname: demo-skill\ndescription: Skill de prueba.\n---\n# Demo\n');
    git(a, 'add', '.agents/skills');
    git(a, 'commit', '-q', '--no-verify', '-m', 'skill');
    git(a, 'push', '-q', 'origin', 'develop');
    const r = gitTry(b, 'pull', '-q', '--ff', 'origin', 'develop');
    assert.equal(r.code, 0, r.err);
    assert.ok(existsSync(join(b, '.claude', 'skills', 'demo-skill', 'SKILL.md')), 'espejo creado por post-merge');
    assert.ok(existsSync(join(b, '.claude', 'skills', '.skills-lock.json')));
  });

  test('un fallo de sync-skills nunca hace fallar post-merge; hook desconocido: exit 1', () => {
    const { roots } = makeRepos({ clones: 1 });
    const a = roots[0];
    installHooks(a);
    put(a, '.agents/skills/demo-skill/SKILL.md', '---\nname: otro-nombre\n---\n'); // skill inválida: sync-skills falla
    const r = runScript(join(a, '.orchestrator', 'scripts', 'git-hook.mjs'), ['post-merge', '0'], { cwd: a });
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, /\[post-merge\] No se pudo sincronizar el espejo de skills/);
    assert.equal(existsSync(join(a, '.claude', 'skills', 'demo-skill')), false);
    const u = runScript(GIT_HOOK, ['pre-rebase']);
    assert.equal(u.code, 1);
    assert.match(u.err, /Hook desconocido/);
  });
});
