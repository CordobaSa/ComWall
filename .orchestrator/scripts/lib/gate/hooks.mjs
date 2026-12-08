// Lógica de los modos hook de quality-gate.mjs (Claude Code):
//   --on stop | --on subagent-stop   red de seguridad al cerrar la sesión
//   --notify-gemini                  TaskCompleted: avisa a dispatch-handoff
//
// Ambos deben responder rápido y no fallar nunca de forma que bloquee por
// error: ante cualquier problema, dejan pasar (stdout vacío, exit 0). La
// compuerta de verdad está en publish_handoff; esto solo recuerda publicar.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

import { loadConfig, listOutbox, runGit } from '../git-state.mjs';
import { loadMachine } from '../machine.mjs';
import { currentBranch, findGitRoot, ticketFromBranch } from '../paths.mjs';

export const STOP_REASON = 'publica con mcp__agent-bus__publish_handoff o libera el ticket';

/** Ticket activo de un directorio: rama feat/<ID> o arch/<ID>, o VEKTOR_TICKET. */
export function ticketOf(root, env = process.env) {
  return ticketFromBranch(currentBranch(root)) ?? (env.VEKTOR_TICKET && /^[A-Z0-9]+(-[A-Z0-9]+)+$/.test(env.VEKTOR_TICKET) ? env.VEKTOR_TICKET : null);
}

/**
 * Lee board.json del último estado conocido (ref de seguimiento local de
 * ops/state), sin red y con UN solo proceso git con tiempo límite corto.
 * Devuelve el tablero o null.
 */
export function readKnownBoard(root, config, timeoutMs = 2000) {
  const ref = `refs/remotes/${config.remote}/${config.state_branch}`;
  const r = runGit(root, ['cat-file', '--batch'], { input: `${ref}:board.json\n`, timeout: timeoutMs });
  if (r.status !== 0) return null;
  const buf = r.stdout;
  const nl = buf.indexOf(0x0a);
  const m = /^[0-9a-f]+ blob (\d+)$/.exec(buf.subarray(0, nl).toString('utf8'));
  if (!m) return null;
  const board = JSON.parse(buf.subarray(nl + 1, nl + 1 + Number(m[1])).toString('utf8'));
  return board && typeof board === 'object' && board.tickets ? board : null;
}

/**
 * Decide el hook Stop/SubagentStop. Devuelve null (dejar pasar) o
 * { decision: 'block', reason }.
 */
export function stopDecision(input, { env = process.env } = {}) {
  if (input?.stop_hook_active === true) return null; // segunda vuelta: nunca en bucle
  const cwd = typeof input?.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  if (!existsSync(cwd)) return null;
  const root = findGitRoot(resolve(cwd));
  if (!root) return null;
  const ticket = ticketOf(root, env);
  if (!ticket) return null;
  const machine = loadMachine(root, { create: false });
  if (!machine) return null;
  const config = loadConfig(root);
  const board = readKnownBoard(root, config);
  const t = board?.tickets?.[ticket];
  if (!t || t.status !== 'in_progress') return null;
  if (t.lease?.machine_id !== machine.machine_id || t.lease?.orchestrator !== 'claude') return null;
  // Publicado sin red: el handoff espera en el outbox de esta máquina.
  const queued = listOutbox(root).some(
    (it) => it.data?.op === 'publish' && it.data?.args?.ticket_id === ticket && it.data?.ctx?.machine_id === machine.machine_id,
  );
  if (queued) return null;
  return {
    decision: 'block',
    reason: `El ticket ${ticket} sigue en in_progress con el arriendo de esta máquina y sin handoff: ${STOP_REASON} (npm run bus -- release ${ticket}).`,
  };
}

/**
 * Entorno del dispatch-handoff que lanza TaskCompleted: el de este hook sin
 * las variables CLAUDE* (CLAUDECODE, CLAUDE_PROJECT_DIR, CLAUDE_CODE_*…) ni
 * VEKTOR_ENVELOPE_ID, con cualquier combinación de mayúsculas. El hook corre
 * dentro de una sesión de Claude Code de un ticket concreto; el despacho
 * atiende a toda la máquina y no debe heredar esa identidad.
 */
export function notifyEnv(env = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (/^CLAUDE/i.test(k) || k.toUpperCase() === 'VEKTOR_ENVELOPE_ID') continue;
    out[k] = v;
  }
  return out;
}

/**
 * TaskCompleted: lanza dispatch-handoff.mjs desacoplado si existe. Nunca
 * bloquea ni espera. Devuelve { launched, reason }.
 */
export function notifyGemini(input, { scriptsDir, env = process.env } = {}) {
  const script = resolve(scriptsDir, 'dispatch-handoff.mjs');
  if (!existsSync(script)) return { launched: false, reason: 'dispatch-handoff.mjs no existe todavía' };
  const cwd = typeof input?.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  if (!existsSync(cwd)) return { launched: false, reason: 'el cwd del hook no existe' };
  const root = findGitRoot(resolve(cwd));
  if (!root) return { launched: false, reason: 'cwd fuera de un repositorio' };
  const ticket = ticketOf(root, env);
  if (!ticket) return { launched: false, reason: 'sin ticket activo' };
  const child = spawn(process.execPath, [script, '--from', 'claude', '--detach', '--ticket', ticket], {
    cwd: root,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    shell: false,
    env: notifyEnv(env),
  });
  child.on('error', () => {});
  child.unref();
  return { launched: true, ticket };
}
