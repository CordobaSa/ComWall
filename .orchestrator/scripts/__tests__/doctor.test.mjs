// Pruebas de doctor.mjs (F0-010): cada herramienta ausente se detecta, con
// PATH vacío o simulado; la tabla se lee sin color; exit 1 solo con fallos
// bloqueantes.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';

import { formatDoctor, runDoctor } from '../doctor.mjs';
import { TOOLS, detectTool } from '../lib/setup/tools.mjs';
import { cleanupTemps, git, makeRepos, tempDir } from './git-state-fixture.test.mjs';
import { DOCTOR, REAL_GIT, fakeHome, fakeTool, homeEnv, put, runScript } from './setup-fixture.test.mjs';

after(cleanupTemps);

const byId = (res, id) => res.checks.find((c) => c.id === id);
const pathEnv = (dirs) => ({ PATH: dirs.join(process.platform === 'win32' ? ';' : ':'), PATHEXT: '.COM;.EXE;.BAT;.CMD' });

describe('herramientas', () => {
  test('PATH sin herramientas: claude, agy, gh y wrangler ausentes (avisos), Git presente: exit 0', () => {
    const { roots } = makeRepos({ clones: 1 });
    const root = roots[0];
    const home = fakeHome();
    const empty = tempDir('vektor-path-');
    const res = runDoctor({ root, home, env: pathEnv([empty]), gitBin: REAL_GIT });
    for (const t of TOOLS) {
      const c = byId(res, `tool:${t.id}`);
      assert.equal(c.status, 'warn', `${t.id} ausente -> aviso`);
      assert.equal(c.detail, 'no encontrado');
      assert.equal(c.hint, t.hint, `${t.id} trae su instrucción de instalación`);
    }
    assert.equal(byId(res, 'git').status, 'ok');
    assert.equal(res.blocking, false);
    const table = formatDoctor(res);
    for (const t of TOOLS) assert.match(table, new RegExp(`\\[AVISO\\] ${t.label.replace(/[()]/g, '\\$&')} +no encontrado`));
    assert.doesNotMatch(table, /\x1b\[/, 'sin color por defecto');
  });

  test('cada herramienta se detecta por separado cuando está (y solo ella)', () => {
    const { roots } = makeRepos({ clones: 1 });
    const root = roots[0];
    const home = fakeHome();
    for (const t of TOOLS) {
      const dir = tempDir('vektor-path-');
      const p = fakeTool(dir, t.id);
      const res = runDoctor({ root, home, env: pathEnv([dir]), gitBin: REAL_GIT });
      for (const other of TOOLS) {
        const c = byId(res, `tool:${other.id}`);
        if (other.id === t.id) {
          assert.equal(c.status, 'ok', `${t.id} presente`);
          assert.ok(c.detail.endsWith(p), c.detail);
        } else assert.equal(c.status, 'warn', `${other.id} sigue ausente con solo ${t.id} en el PATH`);
      }
    }
  });

  test('agy en ~/.gemini/bin, claude por CLAUDE_BIN y wrangler en node_modules/.bin', () => {
    const { roots } = makeRepos({ clones: 1 });
    const root = roots[0];
    const home = fakeHome();
    const empty = tempDir('vektor-path-');
    const agy = fakeTool(join(home, '.gemini', 'bin'), 'agy');
    const claude = fakeTool(tempDir('vektor-claude-'), 'claude');
    const wrangler = fakeTool(join(root, 'node_modules', '.bin'), 'wrangler', { ext: process.platform === 'win32' ? '.cmd' : '' });
    const env = { ...pathEnv([empty]), CLAUDE_BIN: claude };
    assert.deepEqual([detectTool('agy', { env, home }).path, detectTool('agy', { env, home }).where], [agy, '~/.gemini/bin']);
    assert.equal(detectTool('claude', { env, home }).where, 'CLAUDE_BIN');
    assert.equal(detectTool('wrangler', { env, home, root }).path, wrangler);
    const res = runDoctor({ root, home, env, gitBin: REAL_GIT });
    for (const t of ['agy', 'claude', 'wrangler']) assert.equal(byId(res, `tool:${t}`).status, 'ok', t);
    assert.equal(byId(res, 'tool:gh').status, 'warn');
  });

  test('CLI con PATH vacío: Git ausente es bloqueante (exit 1) y se listan todas las ausentes', () => {
    const { roots } = makeRepos({ clones: 1 });
    const root = roots[0];
    const home = fakeHome();
    const empty = tempDir('vektor-path-');
    const r = runScript(DOCTOR, ['--root', root], { env: homeEnv(home, pathEnv([empty])) });
    assert.equal(r.code, 1, r.out + r.err);
    assert.match(r.out, /\[FALLO\] Git +Git no está en el PATH/);
    assert.match(r.out, /-> Instala Git 2\.42 o superior/);
    for (const t of TOOLS) assert.ok(r.out.includes(`[AVISO] ${t.label}`), `${t.id} en la tabla`);
    assert.match(r.out, /\[ --  \] Repo SHA-256 +requiere Git/);
    assert.match(r.out, /Resultado: FALLO/);
  });
});

describe('estado del repo', () => {
  test('repo recién clonado: avisos que setup:machine arregla, nada bloqueante', () => {
    const { roots } = makeRepos({ clones: 1 });
    const root = roots[0];
    const home = fakeHome();
    const res = runDoctor({ root, home, gitBin: REAL_GIT, nodeVersion: process.versions.node });
    assert.equal(byId(res, 'object-format').status, 'ok');
    assert.equal(byId(res, 'object-format').detail, 'objetos sha256');
    assert.equal(byId(res, 'hooks-path').status, 'warn');
    assert.equal(byId(res, 'origin-head').status, 'ok', 'git clone deja origin/HEAD -> develop');
    assert.equal(byId(res, 'machine').status, 'ok');
    assert.equal(byId(res, 'ops-state').status, 'ok');
    assert.equal(byId(res, 'env:.env.local').status, 'warn');
    assert.equal(res.blocking, false);

    git(root, 'config', 'core.hooksPath', '.githooks');
    git(root, 'remote', 'set-head', 'origin', '-d');
    put(root, '.env.local', 'APP_URL=\n');
    const res2 = runDoctor({ root, home, gitBin: REAL_GIT });
    assert.equal(byId(res2, 'hooks-path').status, 'ok');
    assert.equal(byId(res2, 'origin-head').status, 'warn');
    assert.equal(byId(res2, 'env:.env.local').status, 'ok');
  });

  test('machine.json dañado es bloqueante; Node fuera de .nvmrc también', () => {
    const { roots } = makeRepos({ clones: 1 });
    const root = roots[0];
    const home = fakeHome();
    put(root, '.orchestrator/.local/machine.json', '{"machine_id": "x"}');
    put(root, '.nvmrc', '24\n');
    const res = runDoctor({ root, home, gitBin: REAL_GIT, nodeVersion: '20.5.0' });
    assert.equal(byId(res, 'machine').status, 'fail');
    assert.equal(byId(res, 'node').status, 'fail');
    assert.match(byId(res, 'node').hint, /nvm install 24/);
    assert.equal(res.blocking, true);
  });

  test('ops/state ausente o remoto inaccesible: aviso, no bloqueante', () => {
    const { roots } = makeRepos({ clones: 1, state: false });
    const root = roots[0];
    const home = fakeHome();
    const res = runDoctor({ root, home, gitBin: REAL_GIT });
    assert.equal(byId(res, 'ops-state').status, 'warn');
    assert.match(byId(res, 'ops-state').hint, /bus:init/);
    git(root, 'remote', 'set-url', 'origin', join(tempDir('vektor-noremote-'), 'no-existe.git'));
    const res2 = runDoctor({ root, home, gitBin: REAL_GIT });
    assert.equal(byId(res2, 'ops-state').status, 'warn');
    assert.match(byId(res2, 'ops-state').detail, /no se pudo consultar origin/);
    assert.equal(res2.blocking, false);
  });

  test('repo SHA-1: fallo bloqueante', () => {
    const dir = tempDir('vektor-sha1-');
    git(dir, 'init', '-q', '--object-format=sha1');
    const res = runDoctor({ root: dir, home: fakeHome(), gitBin: REAL_GIT });
    assert.equal(byId(res, 'object-format').status, 'fail');
    assert.match(byId(res, 'object-format').detail, /sha1/);
  });

  test('color solo si se pide; el texto es el mismo sin él', () => {
    const { roots } = makeRepos({ clones: 1 });
    const res = runDoctor({ root: roots[0], home: fakeHome(), gitBin: REAL_GIT });
    const plain = formatDoctor(res);
    const colored = formatDoctor(res, { color: true });
    assert.match(colored, /\x1b\[32m\[ OK  \]\x1b\[0m/);
    assert.equal(colored.replace(/\x1b\[[0-9;]*m/g, ''), plain);
  });
});
