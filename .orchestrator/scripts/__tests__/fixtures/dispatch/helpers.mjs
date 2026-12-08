// Ayudantes compartidos por las pruebas de despacho y revisión (F0-007).
// Repos temporales (makeRepos), simuladores de claude/agy/gh por Node y HOME
// redirigido: las pruebas nunca lanzan los binarios reales ni tocan la
// configuración del usuario.

import { spawn } from 'node:child_process';
import { cpSync, existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { runOp } from '../../../bus.mjs';
import { readState } from '../../../lib/git-state.mjs';
import { cleanEnv, git, makeRepos, tempDir } from '../../git-state-fixture.test.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const SCRIPTS = resolve(HERE, '..', '..', '..');
export const FAKE_CLAUDE = join(HERE, 'fake-claude.mjs');
export const FAKE_AGY = join(HERE, 'fake-agy.mjs');
export const FAKE_GH = join(HERE, 'fake-gh.mjs');
export const HANDOFF = join(SCRIPTS, 'dispatch-handoff.mjs');
export const RUNNER = join(SCRIPTS, 'dispatch-runner.mjs');
export const REVIEW = join(SCRIPTS, 'gemini-review.mjs');
export const ALPHA = 'F0-ALPHA-001';

/**
 * Factor de tiempo de las pruebas (convención común): todo límite de tiempo de
 * una prueba, nunca del código de producción, se multiplica por F. En CI vale 3
 * por defecto; VEKTOR_TEST_TIME_FACTOR lo fija a mano en máquinas lentas.
 */
export const TIME_FACTOR = Number(process.env.VEKTOR_TEST_TIME_FACTOR) || (process.env.CI ? 3 : 1);
/** Límite de tiempo de prueba escalado por TIME_FACTOR. */
export const limit = (ms) => ms * TIME_FACTOR;

function withLogs(repos) {
  const dir = tempDir('vektor-dispatch-');
  return {
    ...repos,
    root: repos.roots[0],
    home: join(dir, 'home'),
    logs: { claude: join(dir, 'claude.ndjson'), agy: join(dir, 'agy.ndjson'), gh: join(dir, 'gh.ndjson') },
  };
}

/** Repos temporales + archivos de registro de los simuladores + HOME vacío. */
export function setup({ clones = 1, config = {}, tickets } = {}) {
  return withLogs(makeRepos({ clones, config, ...(tickets ? { tickets } : {}) }));
}

/**
 * Copia independiente de un montaje ya preparado (remoto bare + clones), para
 * no repetir operaciones lentas del bus en cada prueba. Los clones apuntan al
 * remoto copiado; los worktrees del original no se usan en la copia.
 */
export function copySetup(ctx) {
  const base = tempDir('vektor-dispatch-copy-');
  cpSync(ctx.base, base, { recursive: true });
  const remote = join(base, 'remote.git');
  const roots = ctx.roots.map((r) => join(base, basename(r)));
  for (const r of roots) git(r, 'remote', 'set-url', 'origin', remote);
  return withLogs({ base, remote, seed: join(base, 'seed'), roots });
}

const cmd = (file) => JSON.stringify([process.execPath, file]);

/**
 * Entorno para los procesos de prueba: sin variables CLAUDE*, VEKTOR_* ni
 * GIT_* heredadas, sin clave de la API, con los simuladores inyectados y HOME
 * redirigido.
 */
export function testEnv(ctx, extra = {}) {
  const env = cleanEnv({
    VEKTOR_CLAUDE_CMD: cmd(FAKE_CLAUDE),
    VEKTOR_AGY_CMD: cmd(FAKE_AGY),
    VEKTOR_GH_CMD: cmd(FAKE_GH),
    FAKE_CLAUDE_LOG: ctx.logs.claude,
    FAKE_AGY_LOG: ctx.logs.agy,
    FAKE_GH_LOG: ctx.logs.gh,
    HOME: ctx.home,
    USERPROFILE: ctx.home,
    ...extra,
  });
  for (const k of ['ORCH_GEMINI_API_KEY', 'ORCH_GEMINI_MODEL', 'ORCH_GEMINI_FALLBACK_MODEL', 'CLAUDE_BIN', 'AGY_BIN', 'GH_BIN', 'VEKTOR_GEMINI_API_BASE']) {
    if (!(k in extra)) delete env[k];
  }
  return env;
}

/** Gemini despacha un sobre build a Claude (como dispatch_to_claude). Devuelve el sobre. */
export async function dispatchBuild(root, ticket = ALPHA, subagent = 'hud-frontend-builder') {
  const res = await runOp(root, 'dispatch', { envelope: { ticket_id: ticket, to: 'claude', intent: 'build', assigned_subagent: subagent } }, { orchestrator: 'gemini' });
  return res.state.queues['to-claude'].envelopes.filter((e) => e.ticket_id === ticket).at(-1);
}

export const board = (root) => readState(root).state;
export const envelopes = (state, queue, ticket = ALPHA) => state.queues[queue].envelopes.filter((e) => e.ticket_id === ticket);

/** Líneas JSON de un registro de simulador ([] si no existe). */
export function lines(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

/**
 * Ejecuta `node script ...args` y espera. Con keepStdinOpen no cierra stdin
 * (simula un hook cuyo pipe no se cierra). Devuelve { code, stdout, stderr, ms }.
 */
export function runNode(script, args = [], { env, cwd, input, keepStdinOpen = false, timeoutMs = limit(300_000) } = {}) {
  return new Promise((done, fail) => {
    const t0 = performance.now();
    const child = spawn(process.execPath, [script, ...args], { env, cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.stdin.on('error', () => {});
    const timer = setTimeout(() => {
      child.kill();
      fail(new Error(`${script} no terminó en ${timeoutMs} ms. stderr: ${stderr}`));
    }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      done({ code, stdout, stderr, ms: performance.now() - t0 });
    });
    if (input !== undefined) child.stdin.write(input);
    if (!keepStdinOpen) child.stdin.end();
    else setTimeout(() => child.stdin.destroy(), 5000).unref();
  });
}

/** Espera hasta que pred() devuelva algo verdadero (o lanza al vencer el plazo). */
export async function waitFor(pred, { timeout = limit(90_000), interval = 300, what = 'condición' } = {}) {
  const end = Date.now() + timeout;
  let last;
  for (;;) {
    try {
      last = await pred();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    if (Date.now() > end) throw new Error(`No se cumplió "${what}" en ${timeout} ms (último valor: ${last?.message ?? JSON.stringify(last)})`);
    await sleep(interval);
  }
}

/** Ejecuta el simulador de claude directamente (para dejar una revisión en cola). */
export function publishWithFake(ctx, ticket = ALPHA, extraEnv = {}) {
  return runNode(FAKE_CLAUDE, ['-p', '--worktree', ticket], { env: testEnv(ctx, extraEnv), cwd: ctx.root, input: 'prompt de prueba' });
}

/** Registros del día de .orchestrator/.local/logs de un clon. */
export function dayLog(root) {
  const d = join(root, '.orchestrator', '.local', 'logs');
  const now = new Date().toISOString().slice(0, 10);
  const f = join(d, `${now}.log`);
  return existsSync(f) ? readFileSync(f, 'utf8') : '';
}

/** Tiempo de arrancar y cerrar un `node` vacío ahora mismo (referencia bajo carga). */
export async function nodeBaselineMs() {
  const t0 = performance.now();
  await new Promise((done) => spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true }).on('close', done));
  return performance.now() - t0;
}

/**
 * Comprueba que el hook retornó en < 1 s (× TIME_FACTOR): su propio tiempo
 * interno (registrado por el hook) y el tiempo total descontando el arranque de
 * Node medido en las mismas condiciones de carga.
 */
export async function assertHookFast(assert, r, root) {
  const base = await nodeBaselineMs();
  const max = limit(1000);
  assert.ok(r.ms - base < max, `el hook tardó ${Math.round(r.ms)} ms (arranque de node: ${Math.round(base)} ms; límite ${max} ms)`);
  const m = [...dayLog(root).matchAll(/hook Stop atendido en (\d+) ms/g)].at(-1);
  if (m) assert.ok(Number(m[1]) < max, `tiempo interno del hook: ${m[1]} ms (límite ${max} ms)`);
  return { total: r.ms, base, internal: m ? Number(m[1]) : null };
}
