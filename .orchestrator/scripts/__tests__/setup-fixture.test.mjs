// Ayudantes de prueba de F0-010 (setup-machine, doctor, ticket-resume,
// worktrees-prune, git-hook). Reutiliza el montaje del bus
// (git-state-fixture). Nunca toca la carpeta personal real: cada prueba usa
// una carpeta temporal como HOME/USERPROFILE/VEKTOR_HOME.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

import { findExecutable } from '../lib/setup/common.mjs';
import { SCRIPTS, cleanEnv, cleanupTemps, git, tempDir } from './git-state-fixture.test.mjs';

export const SETUP = join(SCRIPTS, 'setup-machine.mjs');
export const DOCTOR = join(SCRIPTS, 'doctor.mjs');
export const RESUME = join(SCRIPTS, 'ticket-resume.mjs');
export const PRUNE = join(SCRIPTS, 'worktrees-prune.mjs');
export const GIT_HOOK = join(SCRIPTS, 'git-hook.mjs');
export const REAL_GIT = findExecutable('git');

/** Carpeta personal falsa y entorno que la usa en todas sus formas. */
export function fakeHome() {
  return tempDir('vektor-home-');
}

export function homeEnv(home, extra = {}) {
  return cleanEnv({ VEKTOR_HOME: home, HOME: home, USERPROFILE: home, NO_COLOR: '1', ...extra });
}

/** Ejecuta un script del orquestador como proceso hijo. */
export function runScript(script, args, { env, cwd, input } = {}) {
  const r = spawnSync(process.execPath, [script, ...args], { cwd, env: env ?? cleanEnv({ NO_COLOR: '1' }), input, encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** Crea un ejecutable falso `name` en `dir` (con extensión en Windows). */
export function fakeTool(dir, name, { ext = process.platform === 'win32' ? '.exe' : '' } = {}) {
  mkdirSync(dir, { recursive: true });
  const p = join(dir, name + ext);
  writeFileSync(p, process.platform === 'win32' ? 'falso\n' : '#!/bin/sh\nexit 0\n');
  if (process.platform !== 'win32') chmodSync(p, 0o755);
  return p;
}

function walk(dir, base, out, skip) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const rel = relative(base, full).split('\\').join('/');
    if (skip(rel)) continue;
    const st = statSync(full);
    if (st.isDirectory()) walk(full, base, out, skip);
    else out[rel] = createHash('sha256').update(readFileSync(full)).digest('hex');
  }
  return out;
}

/** Huella de un árbol de carpetas (contenido de cada archivo). */
export function treeHash(dir, skip = () => false) {
  return walk(dir, dir, {}, skip);
}

/**
 * Huella completa de un clon: archivos del árbol de trabajo (sin .git),
 * configuración local de git, refs, y los archivos de la carpeta personal.
 */
export function machineSnapshot(root, home) {
  return {
    files: treeHash(root, (rel) => rel === '.git' || rel.startsWith('.git/')),
    config: git(root, 'config', '--local', '--list'),
    refs: git(root, 'for-each-ref', '--format=%(refname) %(objectname) %(symref)'),
    home: home ? treeHash(home) : null,
  };
}

/** Escribe un archivo creando carpetas. */
export function put(root, rel, content) {
  const full = join(root, ...rel.split('/'));
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
  return full;
}

if (import.meta.main) {
  after(cleanupTemps);
  test('fixture F0-010: git real localizable y herramientas falsas', () => {
    assert.ok(REAL_GIT, 'git está en el PATH de las pruebas');
    const dir = tempDir('vektor-tools-');
    const p = fakeTool(dir, 'gh');
    assert.equal(findExecutable('gh', { env: { PATH: dir, PATHEXT: '.EXE;.CMD' } }), p);
  });
}
