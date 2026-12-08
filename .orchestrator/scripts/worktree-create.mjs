#!/usr/bin/env node
// worktree-create.mjs — hook WorktreeCreate de Claude Code (PLAN_MAESTRO 2.4,
// ADR 0001; ticket F0-008). También lo usa `ticket:resume` con el mismo
// contrato.
//
// Contrato:
//   stdin  {"name": "<nombre>", "cwd": "<directorio del repo>", ...}
//   stdout SOLO la ruta absoluta del worktree (sin nada más).
//   stderr todos los mensajes (también los de git).
//   exit   0 si el worktree existe al terminar; ≠ 0 con el motivo por stderr.
//
// Ubicación: <checkout principal>/.claude/worktrees/<name>. El checkout
// principal sale del git common dir, así que funciona aunque cwd sea otro
// worktree.
//
// Rama:
//   - name es un ID de ticket (WK1-HUD-001): feat/<ID>.
//       · Si existe origin/feat/<ID> (reanudación en otra máquina): rama
//         local que lo sigue. Si la rama local ya existía y está por detrás,
//         se avanza (solo fast-forward; nunca se pierde un commit local).
//       · Si no: feat/<ID> nueva desde origin/develop.
//   - cualquier otro nombre (los subagentes llegan como agent-<id>):
//       wt/<name> desde origin/develop (publish_handoff la sube a feat/<ID>).
// Antes se hace fetch; sin red se usan los últimos refs conocidos y se avisa.
// Idempotente: si el worktree ya existe en la rama correcta, devuelve su ruta.

import { existsSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import { isMainModule } from './bus.mjs';
import { DEFAULT_CONFIG, GitError, isNetworkError, loadConfig, runGit } from './lib/git-state.mjs';
import { readStdinJson } from './lib/session/stdin.mjs';
import {
  TICKET_NAME_RE, invalidNameReason, isInside, listWorktrees, mainCheckoutFrom, samePath, worktreesBase,
} from './lib/session/worktree.mjs';

const FETCH_TIMEOUT_MS = 45_000;

export class WorktreeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'WorktreeError';
  }
}

function readRef(root, ref) {
  const r = runGit(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  return r.status === 0 ? r.stdout.toString('utf8').trim() : null;
}

function isAncestor(root, a, b) {
  return runGit(root, ['merge-base', '--is-ancestor', a, b]).status === 0;
}

/**
 * fetch de una rama del remoto a su ref de seguimiento.
 * Devuelve 'ok' | 'missing' (no existe en el remoto) | 'offline' | 'error'.
 */
function fetchBranch(root, remote, branch, log) {
  let r;
  try {
    r = runGit(root, ['fetch', '--no-tags', '--no-write-fetch-head', '--quiet', remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`], {
      timeout: FETCH_TIMEOUT_MS,
    });
  } catch (err) {
    log(`git fetch de ${branch}: ${err.message}`);
    return err instanceof GitError && err.offline ? 'offline' : 'error';
  }
  if (r.status === 0) return 'ok';
  if (/couldn't find remote ref|could not find remote ref/i.test(r.stderr)) return 'missing';
  log(r.stderr.trim());
  return isNetworkError(r.stderr) ? 'offline' : 'error';
}

/**
 * Crea (o reutiliza) el worktree. Devuelve la ruta absoluta. Lanza WorktreeError o GitError.
 * log(texto) recibe los mensajes (stderr en el CLI).
 */
export function createWorktree({ name, cwd } = {}, { log = () => {} } = {}) {
  const bad = invalidNameReason(name);
  if (bad) throw new WorktreeError(`Nombre de worktree no válido ${JSON.stringify(name)}: ${bad}.`);
  const start = typeof cwd === 'string' && cwd && existsSync(cwd) ? resolve(cwd) : process.cwd();
  const main = mainCheckoutFrom(start);
  const base = worktreesBase(main);
  const target = join(base, name);
  if (!isInside(base, target) || basename(target) !== name) {
    throw new WorktreeError(`El nombre ${JSON.stringify(name)} saldría de ${base}.`);
  }

  let remote = DEFAULT_CONFIG.remote;
  try {
    remote = loadConfig(main).remote;
  } catch (err) {
    log(`AVISO: .orchestrator/config.json no válido (${err.message.split('\n')[0]}); se usa el remoto "${remote}".`);
  }
  const ticket = TICKET_NAME_RE.test(name) ? name : null;
  const branch = ticket ? `feat/${ticket}` : `wt/${name}`;
  if (runGit(main, ['check-ref-format', '--branch', branch]).status !== 0) {
    throw new WorktreeError(`"${branch}" no es un nombre de rama válido.`);
  }

  // 1) ¿Existe ya?
  let wts = listWorktrees(main);
  const here = wts.find((w) => samePath(w.path, target));
  if (here) {
    if (here.prunable || !existsSync(target)) {
      log(`El worktree registrado en ${target} ya no existe en disco: se limpia su registro (git worktree prune).`);
      runGit(main, ['worktree', 'prune']);
      wts = listWorktrees(main);
    } else if (here.branch === branch) {
      log(`El worktree ${name} ya existe en la rama ${branch}: se reutiliza.`);
      return target;
    } else {
      throw new WorktreeError(
        `Ya existe un worktree en ${target} con ${here.branch ? `la rama ${here.branch}` : 'HEAD desacoplado'}, no con ${branch}. Revísalo a mano (git worktree list).`,
      );
    }
  }
  if (existsSync(target)) {
    throw new WorktreeError(`La carpeta ${target} existe y no es un worktree registrado. Muévela o bórrala a mano si no contiene nada tuyo.`);
  }
  const busy = wts.find((w) => w.branch === branch);
  if (busy) throw new WorktreeError(`La rama ${branch} ya está en uso en ${busy.path}; un worktree por rama.`);

  // 2) fetch de develop y, si es un ticket, de su rama.
  const devState = fetchBranch(main, remote, 'develop', log);
  if (devState === 'offline') log(`AVISO: sin conexión con "${remote}": se usan los últimos refs conocidos.`);
  else if (devState !== 'ok') log(`AVISO: no se pudo actualizar ${remote}/develop: se usa el último conocido.`);
  let featState = 'unknown';
  if (ticket && devState !== 'offline') featState = fetchBranch(main, remote, branch, log);

  const devRef = `refs/remotes/${remote}/develop`;
  const remoteFeatRef = `refs/remotes/${remote}/${branch}`;
  const remoteFeat = ticket && featState !== 'missing' ? readRef(main, remoteFeatRef) : null;
  const local = readRef(main, `refs/heads/${branch}`);

  // 3) Crear.
  let args;
  if (local) {
    if (remoteFeat && local !== remoteFeat) {
      if (isAncestor(main, local, remoteFeat)) {
        const u = runGit(main, ['update-ref', `refs/heads/${branch}`, remoteFeat, local]);
        if (u.status === 0) log(`La rama local ${branch} estaba por detrás de ${remote}/${branch}: avanzada (fast-forward).`);
        else log(`AVISO: no se pudo avanzar ${branch}: ${u.stderr.trim()}`);
      } else if (isAncestor(main, remoteFeat, local)) {
        log(`La rama local ${branch} tiene commits sin publicar: se usa tal cual.`);
      } else {
        log(`AVISO: ${branch} local y ${remote}/${branch} han divergido; se usa la local. Integra los cambios antes de publicar.`);
      }
    }
    args = ['worktree', 'add', target, branch];
  } else if (remoteFeat) {
    log(`Reanudación: ${branch} desde ${remote}/${branch}.`);
    args = ['worktree', 'add', '--track', '-b', branch, target, remoteFeatRef];
  } else {
    if (!readRef(main, devRef)) {
      throw new WorktreeError(`No se conoce ${remote}/develop en este repositorio: conéctate y ejecuta git fetch ${remote} develop.`);
    }
    if (ticket && featState === 'unknown') log(`AVISO: sin red no se sabe si ${remote}/${branch} existe; se crea desde ${remote}/develop.`);
    args = ['worktree', 'add', '--no-track', '-b', branch, target, devRef];
  }
  const r = runGit(main, args, { timeout: 120_000 });
  const msg = `${r.stdout.toString('utf8')}${r.stderr}`.trim();
  if (msg) log(msg);
  if (r.status !== 0) throw new WorktreeError(`git worktree add falló (código ${r.status}).`);
  log(`Worktree ${name} listo en la rama ${branch}.`);
  return target;
}

async function main() {
  const log = (s) => process.stderr.write(`${s}\n`);
  try {
    const input = await readStdinJson({ timeoutMs: 5000 });
    const path = createWorktree({ name: input.name, cwd: input.cwd }, { log });
    await new Promise((done) => process.stdout.write(path, done));
    return 0;
  } catch (err) {
    log(`worktree-create: ${err?.message ?? err}`);
    return 1;
  }
}

if (isMainModule(import.meta)) {
  main().then((code) => process.exit(code));
}
