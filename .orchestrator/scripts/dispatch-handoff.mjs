#!/usr/bin/env node
// Arranque del despacho entre orquestadores (plan 3.4).
//
//   node .orchestrator/scripts/dispatch-handoff.mjs --from gemini [--detach] [--root <dir>]
//       Hook Stop de Antigravity (.agents/hooks.json; cwd = .agents/). Lee el
//       stdin del hook y solo actúa si:
//         conversationId === rootConversationId   (Stop también salta en cada subagente)
//         terminationReason === "NO_TOOL_CALL"    (fin normal del turno)
//         fullyIdle === true                       (sin tareas en segundo plano)
//       Entonces toma el candado local de lanzamiento, lanza dispatch-runner.mjs
//       desacoplado (spawn detached + unref) y sale. Retorna en < 1 s siempre,
//       también con errores: nunca lanza una excepción visible (registra en
//       .orchestrator/.local/logs) y su stdout queda VACÍO.
//
//       Salida del hook Stop: según la documentación de hooks de Antigravity
//       (contrato de Stop), solo {"decision":"continue"} impide que el agente se
//       detenga. Aun así no se imprime "{}": en PreToolUse "{}" BLOQUEA
//       (observado en F0-004), y el silencio es el comportamiento por defecto
//       en todos los eventos. Exit 0 siempre.
//
//   node .orchestrator/scripts/dispatch-handoff.mjs --from claude [--ticket <ID>] [--detach] [--root <dir>]
//       Lo lanzan quality-gate.mjs --notify-gemini (TaskCompleted) y el runner.
//       Si hay sobres de revisión (intent review) en cola para Gemini de ese
//       ticket (por defecto, el de la rama o VEKTOR_TICKET), lanza el
//       procesamiento de las colas (desacoplado con --detach). stdout vacío.
//
// Sin --detach, el runner se ejecuta dentro de este proceso y se espera.
// La raíz: --root, VEKTOR_REPO_ROOT o, en modo gemini, la del checkout de este
// script (los hooks no se fían del cwd); siempre se usa el checkout principal.

import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { acquireLock, childEnv, lockStatus, removeLock, setPending } from './lib/dispatch/common.mjs';
import { createLogger, writeLog } from './lib/log.mjs';
import { mainCheckoutRoot } from './lib/machine.mjs';
import { SCRIPT_REPO_ROOT, currentBranch, findGitRoot, ticketFromBranch } from './lib/paths.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const RUNNER_SCRIPT = join(HERE, 'dispatch-runner.mjs');
// Nombres y caducidades compartidos con dispatch-runner.mjs (no se importa
// aquí para que el hook cargue lo mínimo).
const RUNNER_LOCK = 'dispatch-runner.lock';
const LAUNCH_LOCK = 'dispatch-launch.lock';
const RUNNER_LOCK_TTL_MS = 10 * 60_000;
/** Un lanzamiento cuyo runner no tomó su candado en este tiempo se considera huérfano. */
const LAUNCH_LOCK_TTL_MS = 15_000;
const STDIN_DEADLINE_MS = 400;
const HOOK_BUDGET_MS = 900;

/** Decide si un Stop de Antigravity debe despachar. Devuelve { ok, reason }. */
export function shouldDispatchFromStop(payload) {
  if (!payload || typeof payload !== 'object') return { ok: false, reason: 'stdin del hook vacío o no es un objeto' };
  const { conversationId, rootConversationId, terminationReason, fullyIdle } = payload;
  if (typeof conversationId !== 'string' || !conversationId || conversationId !== rootConversationId) {
    return { ok: false, reason: 'Stop de un subagente (conversationId distinto de rootConversationId)' };
  }
  if (terminationReason !== 'NO_TOOL_CALL') return { ok: false, reason: `terminationReason ${JSON.stringify(terminationReason)}` };
  if (fullyIdle !== true) return { ok: false, reason: 'fullyIdle no es true (quedan tareas en segundo plano)' };
  return { ok: true, reason: 'fin normal del turno raíz' };
}

/**
 * Lanza el runner. Con detach: si ya hay uno en marcha, solo le avisa; si no,
 * toma el candado de lanzamiento (evita lanzar varios a la vez; el runner lo
 * suelta al tomar el suyo) y lo lanza desacoplado. Sin detach: lo ejecuta aquí.
 * `spawnRunner` (por defecto spawn de node:child_process) solo se sustituye en
 * las pruebas.
 */
export async function launchRunner(root, { detach = true, env = process.env, log = createLogger(root, 'dispatch-handoff'), spawnRunner = spawn } = {}) {
  if (!detach) {
    const { runDispatch } = await import('./dispatch-runner.mjs');
    const summary = await runDispatch({ root, env });
    return { launched: true, inline: true, summary };
  }
  // La petición se anuncia ANTES de mirar los candados. Si se anunciara
  // después de ver el candado del runner tomado, el runner podría soltarlo y
  // comprobar la señal justo en medio: el aviso se perdería y nadie miraría
  // las colas. Anunciada antes, o el runner en marcha la ve al terminar, o ya
  // soltó su candado y aquí se lanza uno nuevo (que la consume al arrancar).
  setPending(root);
  if (lockStatus(root, RUNNER_LOCK, { ttlMs: RUNNER_LOCK_TTL_MS }).held) {
    return { launched: false, reason: 'ya hay un runner en marcha: se le avisa' };
  }
  const lock = acquireLock(root, LAUNCH_LOCK, { ttlMs: LAUNCH_LOCK_TTL_MS, checkPid: false });
  if (!lock) {
    return { launched: false, reason: 'otro lanzamiento está en curso: se le avisa' };
  }
  try {
    const child = spawnRunner(process.execPath, [RUNNER_SCRIPT, '--root', root], {
      cwd: root,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      // El runner sí conserva ORCH_GEMINI_API_KEY (respaldo de la revisión);
      // él la quita del entorno de sus propios hijos. No hereda la identidad
      // del proceso que avisa (el claude de un ticket, vía TaskCompleted): el
      // runner atiende a toda la máquina y fija la de cada hijo.
      env: childEnv(env, {}, { keep: ['ORCH_GEMINI_API_KEY'], drop: ['VEKTOR_TICKET', 'VEKTOR_ENVELOPE_ID', 'VEKTOR_ORCHESTRATOR'] }),
    });
    child.on('error', (err) => log.error(`no se pudo lanzar el runner: ${err.message}`));
    child.unref();
    return { launched: true, pid: child.pid };
  } catch (err) {
    removeLock(root, LAUNCH_LOCK);
    throw err;
  }
}

/** Modo gemini: decide con el stdin del hook Stop y lanza el runner. */
export async function fromGemini({ root, stdinText, detach = true, env = process.env }) {
  const log = createLogger(root, 'dispatch-handoff');
  let payload = null;
  try {
    payload = JSON.parse(stdinText);
  } catch {
    payload = null;
  }
  const d = shouldDispatchFromStop(payload);
  if (!d.ok) {
    log.info(`Stop ignorado: ${d.reason}`);
    return { launched: false, reason: d.reason };
  }
  const r = await launchRunner(root, { detach, env, log });
  log.info(r.launched ? `Stop: runner lanzado${r.pid ? ` (pid ${r.pid})` : ' en este proceso'}` : `Stop: ${r.reason}`);
  return r;
}

/**
 * Modo claude: si hay revisiones en cola para Gemini (del ticket dado, o del
 * de la rama de `root`), lanza el procesamiento de las colas.
 * Con detach usa el último estado conocido (sin red: el handoff acaba de
 * publicarse desde esta máquina); sin detach sincroniza antes.
 */
export async function notifyGemini({ root, ticket = null, detach = true, env = process.env } = {}) {
  const work = resolve(root);
  const main = mainCheckoutRoot(work);
  const log = createLogger(main, 'dispatch-handoff');
  const id = ticket ?? ticketFromBranch(currentBranch(work)) ?? (env.VEKTOR_TICKET || null);
  const { readState } = await import('./lib/git-state.mjs');
  const known = readState(main, { fetch: !detach });
  const pending = known.state.queues['to-gemini'].envelopes.filter(
    (e) => e.status === 'queued' && e.intent === 'review' && (!id || e.ticket_id === id),
  );
  if (!pending.length) {
    log.info(`aviso de Claude${id ? ` (${id})` : ''}: no hay revisiones en cola para Gemini`);
    return { launched: false, reason: 'no hay revisiones en cola para Gemini' };
  }
  const r = await launchRunner(main, { detach, env, log });
  log.info(`aviso de Claude${id ? ` (${id})` : ''}: ${pending.length} revisión(es) en cola; ${r.launched ? 'runner lanzado' : r.reason}`);
  return { ...r, pending: pending.map((e) => e.envelope_id) };
}

// ---------------------------------------------------------------------------
// CLI

function parseArgs(argv) {
  const a = { detach: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--detach') a.detach = true;
    else if (['--from', '--ticket', '--root'].includes(k) && i + 1 < argv.length) a[k.slice(2)] = argv[++i];
    else throw new Error(`argumento no reconocido: ${k}`);
  }
  if (!['gemini', 'claude'].includes(a.from)) throw new Error('falta --from gemini|claude');
  return a;
}

/** stdin del hook con plazo: nunca espera más de `ms` aunque el pipe siga abierto. */
function readStdin(ms) {
  return new Promise((done) => {
    if (process.stdin.isTTY) return done('');
    let data = '';
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      process.stdin.removeAllListeners('data');
      process.stdin.pause();
      done(data);
    };
    const timer = setTimeout(finish, ms);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => {
      data += c;
      if (data.length > 1024 * 1024) return finish();
      // Si el pipe sigue abierto pero ya llegó un JSON completo, no se espera más.
      try {
        JSON.parse(data);
        finish();
      } catch {
        /* incompleto: se sigue leyendo */
      }
    });
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
  });
}

async function main(argv, env = process.env) {
  const started = Date.now();
  // La raíz se busca antes de validar el resto: así un error de argumentos
  // también queda en el registro del repo correcto.
  const i = argv.indexOf('--root');
  let root = resolve(i !== -1 && argv[i + 1] ? argv[i + 1] : env.VEKTOR_REPO_ROOT ?? SCRIPT_REPO_ROOT);
  try {
    const a = parseArgs(argv);
    if (a.from === 'gemini') {
      // Presupuesto duro: pase lo que pase, el hook termina antes de 1 s.
      if (a.detach) setTimeout(() => process.exit(0), HOOK_BUDGET_MS).unref();
      root = mainCheckoutRoot(resolve(a.root ?? env.VEKTOR_REPO_ROOT ?? SCRIPT_REPO_ROOT));
      const stdinText = await readStdin(STDIN_DEADLINE_MS);
      const r = await fromGemini({ root, stdinText, detach: a.detach, env });
      // performance.now() cuenta desde el arranque del proceso: incluye la carga de módulos.
      createLogger(root, 'dispatch-handoff').info(`hook Stop atendido en ${Math.round(performance.now())} ms desde el arranque`, {
        launched: r.launched,
        main_ms: Date.now() - started,
      });
    } else {
      root = resolve(a.root ?? env.VEKTOR_REPO_ROOT ?? findGitRoot(process.cwd()) ?? SCRIPT_REPO_ROOT);
      await notifyGemini({ root, ticket: a.ticket ?? null, detach: a.detach, env });
    }
  } catch (err) {
    // Nunca una excepción visible: el hook debe dejar pasar siempre.
    writeLog(mainCheckoutRoot(root), 'error', 'dispatch-handoff', `error: ${err?.message ?? err}`, { stack: err?.stack });
  }
}

// Como isMainModule de bus.mjs, sin importarlo (el hook carga lo mínimo).
const isMain = (() => {
  if (typeof import.meta.main === 'boolean') return import.meta.main;
  try {
    const a = resolve(process.argv[1] ?? '');
    const b = fileURLToPath(import.meta.url);
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
})();

if (isMain) {
  main(process.argv.slice(2)).finally(() => process.exit(0));
}
