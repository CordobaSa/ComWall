#!/usr/bin/env node
// worktrees-prune.mjs — retira los worktrees de tickets terminados (PLAN_MAESTRO 2.4, ticket F0-010).
//
//   npm run worktrees:prune [-- --dry-run] [--root <dir>]
//
// Para cada worktree bajo <checkout principal>/.claude/worktrees:
//   - Candidato si su ticket está en "merged" en el tablero o si su HEAD ya
//     está contenido en origin/develop (salvo que el ticket siga en claimed o
//     in_progress: un worktree recién creado aún no tiene commits propios).
//     Tampoco cuenta la "contención" de una rama creada desde develop que no
//     ha avanzado nunca (reflog con solo la creación) durante sus primeras
//     24 h: es un worktree recién creado, p. ej. de un subagente en curso.
//   - Se conserva, explicando por qué, si tiene cambios sin confirmar, archivos
//     sin seguimiento, archivos ignorados que no se pueden regenerar (p. ej.
//     .env.local), commits sin publicar en el remoto, un candado de un
//     proceso que sigue vivo o un candado puesto a mano (sin pid).
//   - Si se retira: git worktree unlock (si lo bloqueaba un proceso muerto) y
//     git worktree remove SIN forzar; si git se niega, se vuelve a bloquear.
// Nunca borra ramas. --dry-run solo informa.
//
// Códigos de salida: 0 ok · 1 uso · 2 error de Git.

import { basename } from 'node:path';

import { isMainModule, resolveRoot } from './bus.mjs';
import { TICKET_ID_RE } from './lib/board.mjs';
import { loadConfig, readState } from './lib/git-state.mjs';
import { mainCheckoutRoot } from './lib/machine.mjs';
import { ticketFromBranch } from './lib/paths.mjs';
import { firstLine, makeGit } from './lib/setup/common.mjs';
import { FRESH_WINDOW_MS, freshFromDevelop, lockState, ticketWorktrees, unpushedCount, worktreeStatus } from './lib/setup/worktrees.mjs';

const IN_WORK = ['claimed', 'in_progress'];

const USAGE = `Uso: npm run worktrees:prune [-- --dry-run] [--root <dir>]

Retira los worktrees de .claude/worktrees cuyo ticket está fusionado y que no
tienen cambios pendientes. Nunca fuerza ni borra ramas.`;

class UsageError extends Error {}

export function parseArgs(argv) {
  const o = { dryRun: false, root: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run' || a === '-n') o.dryRun = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--root') {
      if (i + 1 >= argv.length) throw new UsageError('--root necesita un valor.');
      o.root = argv[++i];
    } else throw new UsageError(`Opción desconocida: ${a}`);
  }
  return o;
}

/**
 * Decide y (salvo dryRun) retira. Devuelve { notes, results } con
 * results = [{ path, branch, ticket, action: 'removed'|'would-remove'|'kept'|'error', reason }].
 */
export function pruneWorktrees({ root, dryRun = false, env = process.env } = {}) {
  root = mainCheckoutRoot(root);
  const git = makeGit('git', env);
  const config = loadConfig(root);
  const remote = config.remote;
  const notes = [];

  // origin/develop al día (sin red se usa el último conocido).
  const f = git(root, ['fetch', '--no-tags', '--quiet', remote, `+refs/heads/develop:refs/remotes/${remote}/develop`], { timeout: 90_000 });
  if (f.status !== 0) notes.push(`No se pudo actualizar ${remote}/develop (${firstLine(f.stderr) || f.error?.message}); se usa el último estado conocido.`);
  const developRef = `refs/remotes/${remote}/develop`;
  const haveDevelop = git(root, ['rev-parse', '--verify', '--quiet', developRef]).status === 0;
  if (!haveDevelop) notes.push(`No existe ${remote}/develop en este clon: solo cuenta el estado "merged" del tablero.`);

  // Tablero (sin red, último estado conocido).
  let board = null;
  try {
    const known = readState(root, { config });
    board = known.state.board;
    if (known.stale) notes.push('Sin conexión: se usa el último tablero conocido.');
  } catch (err) {
    notes.push(`No se pudo leer el tablero (${firstLine(err.message)}): solo cuenta la fusión en ${remote}/develop.`);
  }

  const results = [];
  for (const wt of ticketWorktrees(git, root)) {
    const ticket = ticketFromBranch(wt.branch) ?? (TICKET_ID_RE.test(basename(wt.path)) ? basename(wt.path) : null);
    const status = ticket ? board?.tickets?.[ticket]?.status ?? null : null;
    const item = { path: wt.path, branch: wt.branch, ticket, boardStatus: status };
    const keep = (reason) => results.push({ ...item, action: 'kept', reason });

    if (wt.prunable) {
      keep('su carpeta ya no existe; git lo limpiará con "git worktree prune"');
      continue;
    }
    if (!wt.head) {
      keep('sin HEAD (repo vacío o worktree dañado)');
      continue;
    }
    const mergedOnBoard = status === 'merged';
    const contained = haveDevelop && git(root, ['merge-base', '--is-ancestor', wt.head, developRef]).status === 0;
    if (!mergedOnBoard && !contained) {
      keep(`${ticket ? `ticket ${ticket} en ${status ?? 'estado desconocido'}` : 'sin ticket asociado'} y su rama no está en ${remote}/develop`);
      continue;
    }
    if (!mergedOnBoard && status && IN_WORK.includes(status)) {
      keep(`el ticket ${ticket} sigue en ${status} (la rama aún no tiene commits propios)`);
      continue;
    }
    if (!mergedOnBoard) {
      // "Contenida en develop" sin un solo commit propio: worktree recién
      // creado (p. ej. un subagente que acaba de arrancar). Se respeta un día.
      const created = freshFromDevelop(git, root, wt.branch, remote);
      if (created !== null && Date.now() - created < FRESH_WINDOW_MS) {
        const hours = Math.max(0, Math.floor((Date.now() - created) / 3600_000));
        keep(`recién creado desde ${remote}/develop (hace ${hours} h) y sin commits propios: probablemente una sesión en curso; se retirará cuando pasen 24 h si sigue vacío`);
        continue;
      }
    }
    if (wt.locked) {
      // Solo se quita el candado de una sesión que dejó su pid y ya no vive.
      // Un candado sin pid lo puso una persona (git worktree lock): se respeta.
      const lock = lockState(wt.lockReason);
      if (lock.kind === 'live') {
        keep(`bloqueado por un proceso vivo (pid ${lock.pid}): probablemente una sesión en uso`);
        continue;
      }
      if (lock.kind === 'manual') {
        keep(`bloqueado a mano${wt.lockReason ? ` ("${wt.lockReason}")` : ''}; si ya no hace falta, quita el candado con "git worktree unlock" y repite`);
        continue;
      }
    }
    let st;
    let ahead;
    try {
      st = worktreeStatus(git, wt.path);
      ahead = unpushedCount(git, wt.path, remote);
    } catch (err) {
      results.push({ ...item, action: 'error', reason: firstLine(err.message) });
      continue;
    }
    if (st.dirty.length) {
      keep(`tiene ${st.dirty.length} cambios sin confirmar o archivos sin seguimiento (p. ej. ${st.dirty.slice(0, 3).join(', ')})`);
      continue;
    }
    if (st.ignoredKeep.length) {
      keep(`tiene archivos ignorados que no se pueden regenerar (p. ej. ${st.ignoredKeep.slice(0, 3).join(', ')}); muévelos o bórralos tú`);
      continue;
    }
    if (ahead > 0) {
      keep(`tiene ${ahead} commits sin publicar en ${remote}`);
      continue;
    }
    const why = mergedOnBoard ? `ticket ${ticket} en merged` : `rama contenida en ${remote}/develop`;
    if (dryRun) {
      results.push({ ...item, action: 'would-remove', reason: `${why}; sin cambios pendientes${wt.locked ? ' (está bloqueado: se desbloquearía)' : ''}` });
      continue;
    }
    if (wt.locked) {
      const u = git(root, ['worktree', 'unlock', wt.path]);
      if (u.status !== 0) {
        results.push({ ...item, action: 'error', reason: `no se pudo desbloquear: ${firstLine(u.stderr)}` });
        continue;
      }
    }
    const r = git(root, ['worktree', 'remove', wt.path]);
    if (r.status !== 0) {
      if (wt.locked) {
        const args = ['worktree', 'lock'];
        if (wt.lockReason) args.push('--reason', wt.lockReason);
        git(root, [...args, wt.path]);
      }
      results.push({ ...item, action: 'error', reason: `git worktree remove se negó: ${firstLine(r.stderr)}` });
      continue;
    }
    results.push({ ...item, action: 'removed', reason: `${why}${wt.locked ? '; desbloqueado' : ''}` });
  }
  return { notes, results, root };
}

const ACTION_LABEL = { removed: 'RETIRADO', 'would-remove': 'SE RETIRARÍA', kept: 'SE CONSERVA', error: 'ERROR' };

export function formatPrune({ notes, results }, { dryRun = false } = {}) {
  const lines = [`worktrees:prune${dryRun ? ' (--dry-run: no se cambia nada)' : ''}`];
  for (const n of notes) lines.push(`AVISO: ${n}`);
  if (!results.length) lines.push('No hay worktrees en .claude/worktrees.');
  for (const r of results) {
    lines.push(`- ${ACTION_LABEL[r.action]}: ${r.path}${r.branch ? ` [${r.branch}]` : ''}`);
    lines.push(`    ${r.reason}`);
  }
  const n = (a) => results.filter((r) => r.action === a).length;
  lines.push(`Resumen: ${dryRun ? `${n('would-remove')} se retirarían` : `${n('removed')} retirados`}, ${n('kept')} conservados, ${n('error')} errores. Las ramas no se tocan.`);
  return lines.join('\n');
}

export async function main(argv, { stdout = process.stdout, stderr = process.stderr, env = process.env } = {}) {
  try {
    const o = parseArgs(argv);
    if (o.help) {
      stdout.write(USAGE + '\n');
      return 0;
    }
    const res = pruneWorktrees({ root: resolveRoot(o.root), dryRun: o.dryRun, env });
    stdout.write(formatPrune(res, { dryRun: o.dryRun }) + '\n');
    return res.results.some((r) => r.action === 'error') ? 2 : 0;
  } catch (err) {
    if (err instanceof UsageError) {
      stderr.write(`Error de uso: ${err.message}\n\n${USAGE}\n`);
      return 1;
    }
    stderr.write(`worktrees:prune: ${err?.message ?? err}\n`);
    return 2;
  }
}

if (isMainModule(import.meta)) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
