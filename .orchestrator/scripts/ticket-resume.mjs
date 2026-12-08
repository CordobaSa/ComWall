#!/usr/bin/env node
// ticket-resume.mjs — reanudar un ticket en esta máquina (PLAN_MAESTRO 2.3, ticket F0-010).
//
//   npm run ticket:resume -- <ID> [--takeover] [--reason "..."] [--root <dir>]
//
// 1. Transfiere el arriendo del ticket a esta máquina con la operación del bus:
//    `claim` (si el arriendo es de esta máquina o está vencido) o `takeover`
//    con --takeover (quita un arriendo vigente de otra máquina y deja
//    constancia en el historial del ticket). Si el bus lo rechaza, no se crea
//    ningún worktree.
// 2. Crea (o reutiliza) el worktree .claude/worktrees/<ID> desde
//    origin/feat/<ID> llamando al hook worktree-create.mjs (F0-008) por su
//    contrato: stdin JSON {name, cwd} -> stdout SOLO la ruta absoluta.
//    La ruta del hook se puede cambiar con VEKTOR_WORKTREE_HOOK (pruebas).
//    Si el hook falla, un arriendo recién tomado se libera (no queda el
//    ticket bloqueado por una máquina sin worktree); uno que ya era de esta
//    máquina se conserva.
// Las definiciones salen de loadTicketDefinitions (config.definitions_ref),
// igual que en el bus.
// 3. Imprime cómo continuar: claude --worktree <ID>.
//
// Códigos de salida: 0 ok · 1 uso o precondición · 2 error de Git, de red o del hook.

import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

import { isMainModule, loadTicketDefinitions, resolveRoot, runOp } from './bus.mjs';
import { DefinitionsError, PreconditionError, TICKET_ID_RE } from './lib/board.mjs';
import { GitError } from './lib/git-state.mjs';
import { mainCheckoutRoot } from './lib/machine.mjs';
import { SCRIPT_REPO_ROOT } from './lib/paths.mjs';
import { envGet, gitEnv, makeGit, samePath } from './lib/setup/common.mjs';
import { findWorktree, worktreesDir } from './lib/setup/worktrees.mjs';

const HOOK_TIMEOUT_MS = 5 * 60_000;

const USAGE = `Uso: npm run ticket:resume -- <ID> [--takeover] [--reason "..."] [--root <dir>]

  --takeover   quita el arriendo vigente de otra máquina (queda registrado en el historial)
  --reason     motivo que se guarda en el historial del ticket`;

class UsageError extends Error {}
class HookError extends Error {}

export function parseArgs(argv) {
  const o = { id: null, takeover: false, reason: null, root: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--takeover') o.takeover = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--reason' || a === '--root') {
      if (i + 1 >= argv.length) throw new UsageError(`${a} necesita un valor.`);
      o[a.slice(2)] = argv[++i];
    } else if (a.startsWith('-')) throw new UsageError(`Opción desconocida: ${a}`);
    else if (!o.id) o.id = a;
    else throw new UsageError(`Sobra el argumento ${a}: solo se reanuda un ticket cada vez.`);
  }
  return o;
}

/** Ruta del hook WorktreeCreate: VEKTOR_WORKTREE_HOOK o la del repo de este script. */
export function hookPath(env = process.env) {
  const v = envGet(env, 'VEKTOR_WORKTREE_HOOK');
  return v ? resolve(v) : join(SCRIPT_REPO_ROOT, '.orchestrator', 'scripts', 'worktree-create.mjs');
}

/** Entorno del hook: sin variables de redirección de Git ni restos de una sesión de Claude. */
function hookEnv(env) {
  const out = {};
  for (const [k, v] of Object.entries(gitEnv(env))) if (!/^CLAUDE/i.test(k)) out[k] = v;
  return out;
}

/** Llama al hook por su contrato CLI. Devuelve la ruta absoluta del worktree. */
export function callWorktreeHook(hook, { root, name, env = process.env }) {
  const r = spawnSync(process.execPath, [hook], {
    cwd: root,
    input: JSON.stringify({ hook_event_name: 'WorktreeCreate', session_id: 'ticket-resume', name, cwd: root }),
    env: hookEnv(env),
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: HOOK_TIMEOUT_MS,
    windowsHide: true,
  });
  const stderr = (r.stderr ?? '').trim();
  if (r.error) throw new HookError(`No se pudo ejecutar el hook ${hook}: ${r.error.message}`);
  if (r.status !== 0) throw new HookError(`El hook worktree-create terminó con código ${r.status}.${stderr ? `\n${stderr}` : ''}`);
  const lines = (r.stdout ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length !== 1 || !isAbsolute(lines[0])) {
    throw new HookError(`El hook worktree-create no cumplió su contrato (stdout debe ser solo la ruta absoluta del worktree). Recibido: ${JSON.stringify((r.stdout ?? '').slice(0, 300))}`);
  }
  const path = resolve(lines[0]);
  if (!existsSync(path) || !statSync(path).isDirectory()) throw new HookError(`El hook devolvió ${path}, que no existe.`);
  return { path, stderr };
}

/**
 * Reanuda un ticket. Devuelve { lease, worktree, reused, hookStderr }.
 * Lanza UsageError, PreconditionError, DefinitionsError, GitError o HookError.
 */
export async function resumeTicket({ root, id, takeover = false, reason = null, env = process.env }) {
  if (!id) throw new UsageError('Falta el ID del ticket.');
  if (!TICKET_ID_RE.test(id)) throw new UsageError(`ID de ticket no válido: ${JSON.stringify(id)} (formato WK1-HUD-001).`);
  root = mainCheckoutRoot(root);
  // Las mismas definiciones que usará el bus: con config.definitions_ref, las
  // del ref confirmado (tras fetch), nunca las del árbol de trabajo.
  const { defs, source, ref } = loadTicketDefinitions(root);
  const def = defs[id];
  if (!def) {
    const where = source === 'ref' ? `${ref} (definitions_ref)` : '.orchestrator/contracts/tickets/ (¿falta git pull en develop?)';
    throw new PreconditionError('UNKNOWN_TICKET', `${id} no está definido en ${where}.`);
  }
  if (def.orchestrator !== 'claude') {
    throw new PreconditionError(
      'NOT_A_WORKTREE_TICKET',
      `${id} es un ticket de ${def.orchestrator} (rama arch/${id}): se trabaja en el checkout principal, no en un worktree. ` +
        `Para mover su arriendo a esta máquina: npm run bus -- claim ${id}${takeover ? ' --takeover' : ''} --as ${def.orchestrator}`,
    );
  }

  const git = makeGit('git', env);
  const target = join(worktreesDir(root), id);
  const existing = findWorktree(git, root, target);
  const hook = hookPath(env);
  const hookAvailable = existsSync(hook);
  // Antes de tocar el tablero: sin hook y sin worktree no se podría terminar.
  if (!existing && !hookAvailable) {
    throw new HookError(`No existe el hook ${hook} (lo entrega F0-008) y el worktree ${target} no existe todavía. No se ha reclamado nada.`);
  }
  if (!existing && existsSync(target)) {
    throw new PreconditionError('PATH_IN_USE', `${target} existe pero no es un worktree de este repo. Muévelo o renómbralo y repite. No se ha reclamado nada.`);
  }

  // 1. Arriendo (atómico en ops/state; sin red se rechaza).
  const op = takeover ? 'takeover' : 'claim';
  const why = ['Reanudación con ticket:resume.', reason].filter(Boolean).join(' ');
  const res = await runOp(root, op, { ticket_id: id, reason: why }, { orchestrator: 'claude', actor: 'human' });
  const lease = res.state.board.tickets[id].lease;
  // ¿El arriendo ya era de esta máquina antes de este reclamo? (la entrada que
  // acaba de añadir el bus guarda el arriendo anterior en previous_lease)
  const prevLease = res.state.handoffs?.[id]?.at(-1)?.previous_lease ?? null;
  const hadLease = !!prevLease && prevLease.machine_id === lease.machine_id;

  // 2. Worktree (el hook es idempotente: reutiliza y avanza la rama si puede).
  let path = existing?.path ?? null;
  let hookStderr = '';
  if (hookAvailable) {
    try {
      const h = callWorktreeHook(hook, { root, name: id, env });
      path = h.path;
      hookStderr = h.stderr;
    } catch (err) {
      if (err instanceof HookError) err.message += '\n' + (await settleLeaseAfterHookFailure(root, id, { hadLease, lease, takeover }));
      throw err;
    }
  }
  return { lease, status: res.state.board.tickets[id].status, worktree: path, reused: !!existing, sameAsExpected: samePath(path, target), hookStderr, root };
}

/**
 * Tras un fallo del hook: un arriendo recién tomado (reclamo nuevo, vencido o
 * --takeover) se devuelve, para no dejar el ticket bloqueado durante horas por
 * una máquina sin worktree; uno que ya era de esta máquina se conserva.
 * Devuelve el texto que explica qué pasó con el arriendo.
 */
async function settleLeaseAfterHookFailure(root, id, { hadLease, lease, takeover }) {
  if (hadLease) {
    return `El arriendo de ${id} sigue siendo de esta máquina (${lease.machine_id}), como antes; corrige el problema y repite ticket:resume (sin --takeover).`;
  }
  try {
    await runOp(
      root,
      'release',
      { ticket_id: id, reason: 'ticket:resume no pudo preparar el worktree; se devuelve el arriendo recién tomado.' },
      { orchestrator: 'claude', actor: 'human' },
    );
    return `Se ha liberado el arriendo de ${id} que se acababa de tomar${takeover ? ' (la toma forzada queda en el historial)' : ''}; corrige el problema y repite ticket:resume.`;
  } catch (e) {
    return `El arriendo de ${id} ya es de esta máquina (${lease.machine_id}) y no se pudo liberar (${e?.message ?? e}): libéralo con "npm run bus -- release ${id}" o repite ticket:resume (sin --takeover) cuando lo corrijas.`;
  }
}

export async function main(argv, { stdout = process.stdout, stderr = process.stderr, env = process.env } = {}) {
  const say = (s) => stdout.write(s + '\n');
  try {
    const o = parseArgs(argv);
    if (o.help) {
      say(USAGE);
      return 0;
    }
    if (!o.id) throw new UsageError('Falta el ID del ticket.');
    const r = await resumeTicket({ root: resolveRoot(o.root), id: o.id, takeover: o.takeover, reason: o.reason, env });
    if (r.hookStderr) stderr.write(r.hookStderr + '\n');
    say(`${o.id}: arriendo de ${r.lease.orchestrator} en ${r.lease.machine_id} hasta ${r.lease.lease_until} (estado ${r.status}${o.takeover ? ', toma forzada registrada' : ''}).`);
    say(`Worktree ${r.reused ? 'reutilizado' : 'creado'}: ${r.worktree}`);
    if (!r.sameAsExpected) say(`AVISO: el hook usó una ruta distinta de .claude/worktrees/${o.id}.`);
    say('');
    say('Para continuar, desde la raíz del repo:');
    say(`  claude --worktree ${o.id}`);
    return 0;
  } catch (err) {
    if (err instanceof UsageError) {
      stderr.write(`Error de uso: ${err.message}\n\n${USAGE}\n`);
      return 1;
    }
    if (err instanceof PreconditionError || err?.name === 'PreconditionError') {
      stderr.write(`Rechazado [${err.code}]: ${err.message}\n`);
      return 1;
    }
    if (err instanceof DefinitionsError) {
      stderr.write(`${err.message}\n`);
      return 1;
    }
    if (err instanceof GitError) {
      stderr.write(`Error de Git [${err.code}]: ${err.message}\n`);
      return 2;
    }
    if (err instanceof HookError) {
      stderr.write(`Error del worktree: ${err.message}\n`);
      return 2;
    }
    stderr.write(`Error: ${err?.message ?? err}\n`);
    return 1;
  }
}

if (isMainModule(import.meta)) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
