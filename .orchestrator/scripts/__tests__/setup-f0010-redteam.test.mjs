// Red team de F0-010 (setup-machine, doctor, worktrees-prune, git-hook).
// Cada prueba reproduce un fallo encontrado en la revisión; todas usan repos,
// carpetas personales y PATH temporales (nunca la configuración real).

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

import { importEnv } from '../lib/setup/envfiles.mjs';
import { detectTool } from '../lib/setup/tools.mjs';
import { SCRIPTS, cleanEnv, cleanupTemps, git, makeRepos, tempDir } from './git-state-fixture.test.mjs';
import { PRUNE, fakeHome, fakeTool, put, runScript } from './setup-fixture.test.mjs';

after(cleanupTemps);

const REPO = resolve(SCRIPTS, '..', '..');
const isWin = process.platform === 'win32';
const pathEnv = (dirs) => ({ PATH: dirs.join(isWin ? ';' : ':'), PATHEXT: '.COM;.EXE;.BAT;.CMD' });

// ---------------------------------------------------------------------------
// --import-env: una comilla sin cerrar no debe arrastrar el resto del archivo.

describe('--import-env con comillas sin cerrar', () => {
  test('no cuela en .env.local claves ajenas a .env.example ni se traga las claves siguientes', () => {
    const root = tempDir('vektor-env-');
    writeFileSync(join(root, '.env.example'), 'APP_A=\nAPP_B=\n');
    writeFileSync(join(root, '.env.local'), 'APP_A=\nAPP_B=\n');
    const src = join(tempDir('vektor-import-'), 'export.env');
    // Valores falsos construidos aquí; FUERA_DEL_EJEMPLO no está en .env.example.
    const foreign = ['FUERA', 'DEL', 'EJEMPLO'].join('_');
    writeFileSync(src, `APP_A="sin cerrar\n${foreign}=valor-falso-1\nAPP_B=valor-falso-2\n`);

    const r = importEnv(root, src, { targets: ['.env.local'] });
    const local = readFileSync(join(root, '.env.local'), 'utf8');
    assert.doesNotMatch(local, new RegExp(foreign), 'una clave que no está en .env.example nunca llega a .env.local');
    assert.match(local, /^APP_B=valor-falso-2$/m, 'la clave siguiente se sigue importando');
    assert.match(local, /^APP_A=$/m, 'la clave con comillas sin cerrar no se importa');
    assert.deepEqual(r.invalid, ['APP_A'], 'se informa de la clave inválida (solo su nombre)');
    assert.equal(r.ignored, 1, `${foreign} cuenta como ignorada`);
  });
});

// ---------------------------------------------------------------------------
// pre-commit: mover una skill fuera de .agents/skills también exige el espejo.

function installHooks(root) {
  for (const h of ['pre-commit', 'pre-push', 'post-merge']) {
    const dest = join(root, '.githooks', h);
    cpSync(join(REPO, '.githooks', h), dest);
    if (!isWin) chmodSync(dest, 0o755);
  }
  cpSync(SCRIPTS, join(root, '.orchestrator', 'scripts'), {
    recursive: true,
    filter: (src) => !src.split(sep).includes('__tests__'),
  });
  cpSync(join(REPO, '.orchestrator', 'guard.config.json'), join(root, '.orchestrator', 'guard.config.json'));
  git(root, 'config', 'core.hooksPath', '.githooks');
}

function gitTry(cwd, args, env = cleanEnv()) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

describe('pre-commit y renombrados', () => {
  test('git mv de una skill fuera de .agents/skills deja el espejo desfasado: se bloquea', () => {
    const { roots } = makeRepos({ clones: 1 });
    const a = roots[0];
    installHooks(a);
    put(a, '.agents/skills/demo-skill/SKILL.md', '---\nname: demo-skill\ndescription: Skill de prueba.\n---\n# Demo\n');
    assert.equal(runScript(join(a, '.orchestrator', 'scripts', 'sync-skills.mjs'), ['--root', a]).code, 0);
    git(a, 'add', '.agents/skills', '.claude/skills');
    let r = gitTry(a, ['commit', '-q', '-m', 'skill con espejo']);
    assert.equal(r.code, 0, r.err);

    // Renombrado exacto: con la detección de renombrados de git diff, solo se ve la ruta nueva.
    git(a, 'mv', '.agents/skills/demo-skill/SKILL.md', 'notas-demo.md');
    r = gitTry(a, ['-c', 'diff.renames=true', 'commit', '-m', 'saca la skill sin regenerar el espejo']);
    assert.notEqual(r.code, 0, `el commit debe bloquearse: ${r.err}`);
    assert.match(r.err, /\.claude\/skills no coincide/);
  });
});

// ---------------------------------------------------------------------------
// worktrees:prune: un worktree recién creado desde develop (subagente en curso)
// está "contenido" en develop de forma trivial y no se debe retirar.

function addWt(root, name, branch, env) {
  const wt = join(root, '.claude', 'worktrees', name);
  const r = spawnSync('git', ['worktree', 'add', '-q', '-b', branch, wt, 'origin/develop'], { cwd: root, encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stderr);
  return wt;
}

describe('worktrees:prune y worktrees recién creados', () => {
  test('un worktree de subagente recién creado (sin commits propios) se conserva; uno antiguo y vacío se retira', () => {
    const { roots } = makeRepos({ clones: 1 });
    const a = roots[0];
    const fresh = addWt(a, 'agent-a1b2c3', 'wt/agent-a1b2c3', cleanEnv());
    const old = addWt(a, 'agent-d4e5f6', 'wt/agent-d4e5f6', cleanEnv({ GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z' }));
    const done = addWt(a, 'agent-0a0b0c', 'wt/agent-0a0b0c', cleanEnv());
    put(done, 'src/hecho.txt', 'x\n');
    git(done, 'add', 'src/hecho.txt');
    git(done, 'commit', '-q', '-m', 'trabajo');
    git(a, 'push', '-q', 'origin', 'wt/agent-0a0b0c:refs/heads/develop');

    const r = runScript(PRUNE, ['--root', a]);
    assert.equal(r.code, 0, r.out + r.err);
    assert.ok(existsSync(fresh), `el worktree recién creado sigue en disco:\n${r.out}`);
    assert.match(r.out, /SE CONSERVA: .*agent-a1b2c3[\s\S]*?recién creado/);
    assert.equal(existsSync(old), false, `el worktree vacío y antiguo se retira:\n${r.out}`);
    assert.equal(existsSync(done), false, `el worktree con su trabajo ya en develop se retira:\n${r.out}`);
  });
});

// ---------------------------------------------------------------------------
// doctor: una herramienta que el despacho no puede lanzar cuenta como ausente.

describe('doctor y ejecutables que no se pueden lanzar', () => {
  test('Windows: claude.cmd suelto en el PATH (sin claude.exe del paquete) no es "OK"', { skip: !isWin && 'solo Windows' }, () => {
    const home = fakeHome();
    const dir = tempDir('vektor-path-');
    fakeTool(dir, 'claude', { ext: '.cmd' });
    let d = detectTool('claude', { env: pathEnv([dir]), home });
    assert.equal(d.found, false, `claude.cmd no se puede lanzar sin shell (EINVAL): ${d.where} ${d.path}`);
    assert.match(d.hint, /claude\.exe/);
    // Con el ejecutable nativo del paquete npm junto al shim, sí.
    const exe = fakeTool(join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin'), 'claude', { ext: '.exe' });
    d = detectTool('claude', { env: pathEnv([dir]), home });
    assert.equal(d.found, true);
    assert.equal(d.path, exe);
  });

  test('Windows: agy.cmd en el PATH no es "OK"', { skip: !isWin && 'solo Windows' }, () => {
    const home = fakeHome();
    const dir = tempDir('vektor-path-');
    fakeTool(dir, 'agy', { ext: '.cmd' });
    assert.equal(detectTool('agy', { env: pathEnv([dir]), home }).found, false);
  });

  test('AGY_BIN se respeta igual que en el despacho', () => {
    const home = fakeHome();
    const empty = tempDir('vektor-path-');
    const agy = fakeTool(tempDir('vektor-agy-'), 'agy');
    const d = detectTool('agy', { env: { ...pathEnv([empty]), AGY_BIN: agy }, home });
    assert.equal(d.found, true);
    assert.equal(d.where, 'AGY_BIN');
  });
});
