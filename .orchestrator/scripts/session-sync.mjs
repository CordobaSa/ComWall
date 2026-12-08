#!/usr/bin/env node
// session-sync.mjs — arranque de sesión (PLAN_MAESTRO 2.2, 2.3, 3.4 y 3.5;
// ticket F0-008). Sincroniza el tablero (fetch de ops/state y reenvío del
// outbox), materializa la vista de solo lectura y resume lo que importa.
// La sincronización no ejecuta la compuerta de los publish pendientes del
// outbox (SYNC_OPTIONS.skipOutboxGate): quedan para npm run bus -- sync. Las
// definiciones de tickets salen de loadTicketDefinitions del bus (respeta
// config.definitions_ref), igual que al publicar.
//
//   --agent claude   hook SessionStart de Claude Code. stdin {session_id, cwd, ...}.
//                    stdout: {"hookSpecificOutput":{"hookEventName":"SessionStart",
//                    "additionalContext":"<resumen>"}} (el modelo lo recibe como contexto).
//   --agent gemini   hook SessionStart de Antigravity (cwd del proceso = .agents/).
//                    stdin {conversationId, rootConversationId, workspacePaths, cwd, ...}.
//                    Solo en la sesión raíz (conversationId === rootConversationId):
//                    stdout {"injectSteps":[{"systemMessage":{"systemMessage":"<resumen>"}}]}
//                    (formato de docs/hooks.md de agy, "SessionStart Contract").
//                    En un subagente: stdout vacío y exit 0 (nunca "{}").
//   --agent cli      npm run session:start: el resumen en texto.
//   --root <dir>     repo sobre el que operar (por defecto, el del cwd del stdin o del proceso).
//
// Nunca bloquea la sesión: ante cualquier error imprime un resumen mínimo con
// el aviso y sale con 0. La sincronización con red corre en un proceso hijo
// con tiempo límite (VEKTOR_SESSION_SYNC_TIMEOUT_MS, 8 s por defecto); si se
// agota, se usa el último estado conocido y se dice.

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isMainModule, loadTicketDefinitions, syncBus } from './bus.mjs';
import { listOutbox, loadConfig, materializeView, readState } from './lib/git-state.mjs';
import { childEnv, runProcess } from './lib/gate/proc.mjs';
import { loadMachine } from './lib/machine.mjs';
import { currentBranch, findGitRoot, ticketFromBranch } from './lib/paths.mjs';
import { readStdinJson } from './lib/session/stdin.mjs';
import { buildSummary, minimalSummary } from './lib/session/summary.mjs';

const SELF = fileURLToPath(import.meta.url);
const AGENTS = ['claude', 'gemini', 'cli'];
const DEFAULT_SYNC_TIMEOUT_MS = 8000;
/** Margen sobre el de la sincronización para leer el estado y escribir el resumen. */
const EXTRA_BUDGET_MS = 7000;

/**
 * Opciones de syncBus en el arranque de sesión: sin la compuerta completa del
 * outbox (npm ci, typecheck, pruebas...) dentro del hook; los publish
 * pendientes esperan a npm run bus -- sync o a la siguiente operación del bus.
 */
export const SYNC_OPTIONS = Object.freeze({ skipOutboxGate: true });

function syncTimeoutMs() {
  const v = Number(process.env.VEKTOR_SESSION_SYNC_TIMEOUT_MS);
  return v > 0 ? v : DEFAULT_SYNC_TIMEOUT_MS;
}

export function parseArgs(argv) {
  const out = { agent: null, root: null, internalSync: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--agent') out.agent = argv[++i];
    else if (a === '--root') out.root = argv[++i];
    else if (a === '--internal-sync') out.internalSync = true;
    else throw new Error(`opción desconocida: ${a}`);
  }
  if (!out.internalSync && !AGENTS.includes(out.agent)) throw new Error('uso: --agent claude | gemini | cli [--root <dir>]');
  return out;
}

/** true si el stdin de Antigravity corresponde a un subagente (no a la sesión raíz). */
export function isGeminiSubagent(input) {
  const c = input?.conversationId;
  const r = input?.rootConversationId;
  return typeof c === 'string' && typeof r === 'string' && c !== '' && r !== '' && c !== r;
}

/** Da formato al resumen según quién lo recibe. */
export function formatOutput(agent, text) {
  if (agent === 'claude') return JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } });
  if (agent === 'gemini') return JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: text } }] });
  return `${text}\n`;
}

function rootFrom(opts, input) {
  if (opts.root) return resolve(opts.root);
  // Si el hook indica dónde está la sesión, solo se mira ahí: caer al cwd del
  // proceso podría resumir (y sincronizar) otro repositorio.
  const hinted = [input?.cwd, ...(Array.isArray(input?.workspacePaths) ? input.workspacePaths : [])].filter((c) => typeof c === 'string' && c);
  const candidates = hinted.length ? hinted : [process.cwd()];
  for (const c of candidates) {
    if (typeof c !== 'string' || !c || !existsSync(c)) continue;
    const r = findGitRoot(resolve(c));
    if (r) return r;
  }
  return null;
}

/** Sincroniza en un proceso hijo con tiempo límite. Devuelve { ok, offline, timedOut, error, replayed }. */
async function syncWithTimeout(root) {
  const timeoutMs = syncTimeoutMs();
  const r = await runProcess(process.execPath, [SELF, '--internal-sync', '--root', root], { cwd: root, env: childEnv(), timeoutMs, maxBytes: 64 * 1024 });
  if (r.timedOut) return { ok: false, timedOut: true, reason: `la sincronización superó ${Math.round(timeoutMs / 1000)} s` };
  if (r.error) return { ok: false, reason: `no se pudo sincronizar: ${r.error.message}` };
  try {
    const data = JSON.parse(r.stdout.trim().split('\n').pop());
    if (data.error) return { ok: false, offline: !!data.offline, reason: data.offline ? 'sin red' : data.error };
    return {
      ok: !data.offline,
      offline: !!data.offline,
      reason: data.offline ? 'sin red' : null,
      replayed: data.replayed ?? 0,
      defsWarning: typeof data.defs_warning === 'string' ? data.defs_warning : null,
    };
  } catch {
    return { ok: false, reason: `la sincronización terminó sin resultado (código ${r.code})` };
  }
}

/** Prepara el resumen. Lanza si no puede leer nada; el llamador lo convierte en resumen mínimo. */
export async function prepareSummary(agent, root, { now = new Date() } = {}) {
  const sync = await syncWithTimeout(root);
  const config = loadConfig(root);
  const known = readState(root, { fetch: false, config });
  const stale = !sync.ok;
  materializeView(root, known.state, { ref: known.ref, stale });
  // Las mismas definiciones que usa el bus (definitions_ref si está
  // configurado). Sin fetch aquí: el proceso hijo de la sincronización ya trajo
  // el ref con tiempo límite; si no pudo, se usa el último conocido.
  let defs = {};
  let defsError = null;
  const errors = [];
  try {
    const info = loadTicketDefinitions(root, { config, fetch: false });
    defs = info.defs;
    if (info.source === 'ref' && sync.defsWarning) errors.push(sync.defsWarning);
  } catch (err) {
    defsError = err.message.split('\n').slice(0, 2).join(' ').slice(0, 200);
  }
  if (sync.replayed) errors.push(`reenviadas ${sync.replayed} operación(es) del outbox`);
  return buildSummary(agent, {
    state: known.state,
    defs,
    defsError,
    machine: loadMachine(root),
    exists: known.exists,
    stale,
    staleReason: sync.reason,
    pending: listOutbox(root).length,
    ref: known.ref,
    activeTicket: ticketFromBranch(currentBranch(root)),
    now,
    errors,
  });
}

async function internalSync(opts) {
  let out;
  try {
    const root = resolve(opts.root);
    const r = await syncBus(root, { ...SYNC_OPTIONS });
    out = { offline: !!r.offline, exists: !!r.exists, ref: r.ref ?? null, pending: r.pending ?? 0, replayed: r.replayed ?? 0 };
    if (!r.offline) {
      // Trae el ref de definiciones (definitions_ref) dentro del tiempo límite;
      // el proceso padre las lee después sin red.
      try {
        const info = loadTicketDefinitions(root);
        if (info.warning) out.defs_warning = String(info.warning).slice(0, 300);
      } catch {
        /* el proceso padre vuelve a leerlas y muestra el error en el resumen */
      }
    }
  } catch (err) {
    out = { error: String(err?.message ?? err).split('\n')[0].slice(0, 300), offline: !!err?.offline };
  }
  await new Promise((done) => process.stdout.write(`${JSON.stringify(out)}\n`, done));
  return 0;
}

function emit(text) {
  return new Promise((done) => {
    if (!text) done();
    else process.stdout.write(text, done);
  });
}

export async function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`session-sync: ${err.message}\n`);
    return 0; // un hook mal configurado no bloquea la sesión
  }
  if (opts.internalSync) return internalSync(opts);
  const agent = opts.agent;
  const budget = setTimeout(() => {
    process.stdout.write(formatOutput(agent, minimalSummary(agent, 'el resumen tardó demasiado')), () => process.exit(0));
  }, syncTimeoutMs() + EXTRA_BUDGET_MS);
  budget.unref();
  let input = {};
  if (agent !== 'cli') input = await readStdinJson({ timeoutMs: 1500 });
  if (agent === 'gemini' && isGeminiSubagent(input)) {
    clearTimeout(budget);
    return 0; // subagente de Antigravity: solo la sesión raíz recibe el resumen
  }
  let text;
  try {
    const root = rootFrom(opts, input);
    if (!root) throw new Error('el directorio de la sesión no está dentro de un repositorio Git');
    text = await prepareSummary(agent, root);
  } catch (err) {
    text = minimalSummary(agent, String(err?.message ?? err).split('\n')[0].slice(0, 300));
  }
  clearTimeout(budget);
  await emit(formatOutput(agent, text));
  return 0;
}

if (isMainModule(import.meta)) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
