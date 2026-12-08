// Ayudantes de las pruebas de F0-008 (compuerta, worktrees y sesión).
// Reutilizan makeRepos de git-state-fixture.test.mjs: remoto bare SHA-256
// temporal y clones con identidades de máquina distintas. Nunca tocan el repo
// real, su remoto ni la configuración del usuario: HOME, USERPROFILE y la
// caché de npm se redirigen a carpetas temporales.

import { spawn } from 'node:child_process';
import { appendFileSync, chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { SCRIPTS, TICKETS, cleanEnv, git, makeRepos, tempDir, write } from '../../git-state-fixture.test.mjs';

export const GATE = join(SCRIPTS, 'quality-gate.mjs');
export const WT_CREATE = join(SCRIPTS, 'worktree-create.mjs');
export const SESSION_SYNC = join(SCRIPTS, 'session-sync.mjs');
export const SESSION_END = join(SCRIPTS, 'session-end.mjs');

/**
 * Factor F de los límites de tiempo de las pruebas (nunca del código de
 * producción): VEKTOR_TEST_TIME_FACTOR, o 3 en CI, o 1. Todo límite de tiempo
 * que mida una prueba se multiplica por F.
 */
export const TIME_FACTOR = Number(process.env.VEKTOR_TEST_TIME_FACTOR) || (process.env.CI ? 3 : 1);
/** `ms` multiplicado por F. */
export const scaled = (ms) => Math.round(ms * TIME_FACTOR);

/**
 * Activa en `root` los hooks de Git del repo (core.hooksPath = .githooks), como
 * hace npm run setup:machine, y deja en cada árbol de trabajo existente un
 * .githooks/pre-commit que deja pasar (en el repo real es el shim del
 * guardrail). La carpeta va a .git/info/exclude: no ensucia el árbol ni entra
 * en los commits de las pruebas.
 */
export function enableRepoHooks(root) {
  git(root, 'config', 'core.hooksPath', '.githooks');
  const common = resolve(root, git(root, 'rev-parse', '--git-common-dir'));
  mkdirSync(join(common, 'info'), { recursive: true });
  appendFileSync(join(common, 'info', 'exclude'), '\n/.githooks/\n');
  const trees = git(root, 'worktree', 'list', '--porcelain')
    .split('\n')
    .filter((l) => l.startsWith('worktree '))
    .map((l) => l.slice('worktree '.length));
  for (const tree of trees) {
    const hook = join(tree, '.githooks', 'pre-commit');
    mkdirSync(dirname(hook), { recursive: true });
    writeFileSync(hook, '#!/bin/sh\nexit 0\n');
    chmodSync(hook, 0o755);
  }
}

/** Tickets extra para las pruebas de la compuerta. */
export const GATE_TICKETS = [
  ...TICKETS,
  {
    id: 'F0-GATE-001',
    title: 'Verify variados',
    orchestrator: 'claude',
    assigned_subagent: 'workers-backend-builder',
    allowed_files: ['src/gate/**'],
    acceptance_criteria: [
      { id: 'AC1', text: 'Sale con 3', verify: 'node -e "process.exit(3)"' },
      { id: 'AC2', text: 'Encadena con shell', verify: 'node -e 0 && node -e 0' },
      { id: 'AC3', text: 'Argumentos y entorno portables', verify: 'VEKTOR_PRUEBA=si node src/gate/check.mjs "con espacio" \'literal $x\'' },
    ],
  },
  {
    id: 'F0-NPM-001',
    title: 'Con dependencias',
    orchestrator: 'claude',
    assigned_subagent: 'workers-backend-builder',
    allowed_files: ['src/npm/**'],
    acceptance_criteria: [{ id: 'AC1', text: 'node existe', verify: 'node -e 0' }],
  },
];

/** package.json y lockfile mínimos, sin dependencias: npm ci es local y rápido. */
export function npmFixture({ testScript = 'node -e 0' } = {}) {
  const pkg = {
    name: 'fixture-gate',
    version: '1.0.0',
    private: true,
    scripts: {
      // Deja constancia de cada npm ci (en node_modules/, ignorado por Git).
      postinstall: "node -e \"const f=require('fs');f.mkdirSync('node_modules',{recursive:true});f.appendFileSync('node_modules/ci-count.txt','x')\"",
      ...(testScript ? { test: testScript } : {}),
    },
  };
  const lock = {
    name: 'fixture-gate',
    version: '1.0.0',
    lockfileVersion: 3,
    requires: true,
    packages: { '': { name: 'fixture-gate', version: '1.0.0' } },
  };
  return { 'package.json': pkg, 'package-lock.json': lock };
}

/**
 * makeRepos + un commit en develop con .gitignore ampliado (node_modules,
 * worktrees) y los archivos `files`; los clones se ponen al día.
 */
export function prepare({ clones = 1, tickets = GATE_TICKETS, files = {}, config } = {}) {
  const repos = makeRepos({ clones, tickets, config });
  const { seed, roots } = repos;
  write(seed, '.gitignore', ['.orchestrator/board.json', '.orchestrator/queue/', '.orchestrator/handoffs/', '.orchestrator/.local/', 'node_modules/', '.claude/worktrees/', ''].join('\n'));
  for (const [rel, content] of Object.entries(files)) write(seed, rel, content);
  git(seed, 'add', '-A');
  git(seed, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'fixture de F0-008');
  git(seed, 'push', '-q', 'origin', 'develop');
  for (const r of roots) git(r, 'pull', '-q', '--ff-only');
  return repos;
}

/** Entorno de los hijos: sin rastros de agente, con HOME y caché de npm temporales. */
export function testEnv(extra = {}) {
  const home = tempDir('vektor-f0008-home-');
  mkdirSync(join(home, '.npm'), { recursive: true });
  writeFileSync(join(home, '.npmrc'), '');
  return cleanEnv({
    HOME: home,
    USERPROFILE: home,
    npm_config_cache: join(home, '.npm'),
    npm_config_userconfig: join(home, '.npmrc'),
    npm_config_update_notifier: 'false',
    npm_config_fund: 'false',
    npm_config_audit: 'false',
    ...extra,
  });
}

/** Lanza `node <script> ...args` con stdin opcional. Devuelve { code, out, err, ms }. */
export function runNode(script, args = [], { input, env, cwd, timeoutMs = scaled(120_000) } = {}) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    // Por defecto, cwd temporal fuera de cualquier repo: un script que cayera
    // al directorio del proceso nunca debe operar sobre el repo real.
    const child = spawn(process.execPath, [script, ...args], {
      cwd: cwd ?? tempDir('vektor-f0008-cwd-'),
      env: env ?? testEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`${script} no terminó en ${timeoutMs} ms\n${err}`));
    }, timeoutMs);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out, err, ms: Date.now() - started });
    });
    child.stdin.on('error', () => {});
    if (input === undefined) child.stdin.end();
    else child.stdin.end(typeof input === 'string' ? input : JSON.stringify(input));
  });
}

/** Confirma `files` en `root` sobre la rama actual. */
export function commitFiles(root, files, message = 'cambios') {
  for (const [rel, content] of Object.entries(files)) write(root, rel, content);
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', message);
  return git(root, 'rev-parse', 'HEAD');
}
