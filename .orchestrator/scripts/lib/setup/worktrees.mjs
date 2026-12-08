// Lectura de los worktrees de un repo (git worktree list --porcelain -z) y
// comprobaciones de seguridad que comparten ticket-resume y worktrees-prune.

import { join, resolve } from 'node:path';

import { isInside, samePath } from './common.mjs';

/** Carpeta donde viven los worktrees de tickets: <checkout principal>/.claude/worktrees. */
export function worktreesDir(mainRoot) {
  return join(mainRoot, '.claude', 'worktrees');
}

/**
 * Lista los worktrees. Devuelve [{ path, head, branch, detached, bare, locked,
 * lockReason, prunable }]; `branch` es el nombre corto (sin refs/heads/).
 */
export function listWorktrees(git, root) {
  const r = git(root, ['worktree', 'list', '--porcelain', '-z']);
  if (r.status !== 0) throw new Error(`git worktree list falló: ${r.stderr.trim() || r.error?.message}`);
  const out = [];
  let cur = null;
  for (const field of r.stdout.split('\0')) {
    if (field === '') {
      if (cur) out.push(cur);
      cur = null;
      continue;
    }
    const sp = field.indexOf(' ');
    const key = sp < 0 ? field : field.slice(0, sp);
    const val = sp < 0 ? '' : field.slice(sp + 1);
    if (key === 'worktree') {
      if (cur) out.push(cur);
      cur = { path: resolve(val), head: null, branch: null, detached: false, bare: false, locked: false, lockReason: '', prunable: false };
      continue;
    }
    if (!cur) continue;
    if (key === 'HEAD') cur.head = val;
    else if (key === 'branch') cur.branch = val.replace(/^refs\/heads\//, '');
    else if (key === 'detached') cur.detached = true;
    else if (key === 'bare') cur.bare = true;
    else if (key === 'locked') {
      cur.locked = true;
      cur.lockReason = val;
    } else if (key === 'prunable') cur.prunable = true;
  }
  if (cur) out.push(cur);
  return out;
}

/** El worktree registrado en `path`, o null. */
export function findWorktree(git, root, path) {
  return listWorktrees(git, root).find((w) => samePath(w.path, path)) ?? null;
}

/** Worktrees bajo .claude/worktrees del checkout principal. */
export function ticketWorktrees(git, mainRoot) {
  const dir = worktreesDir(mainRoot);
  return listWorktrees(git, mainRoot).filter((w) => !samePath(w.path, dir) && isInside(w.path, dir));
}

/**
 * Archivos ignorados que se pueden regenerar y por tanto no impiden retirar un
 * worktree (git worktree remove los borra con él). Cualquier otro archivo
 * ignorado (p. ej. .env.local, .dev.vars, .claude/settings.local.json) hace
 * que el worktree se conserve.
 */
const REGENERABLE = [
  /(^|\/)node_modules\//,
  /^\.next\//,
  /^\.open-next\//,
  /^\.wrangler\//,
  /^dist\//,
  /^coverage\//,
  /\.tsbuildinfo$/,
  /^next-env\.d\.ts$/,
  /^\.orchestrator\/(board\.json$|queue\/|handoffs\/|\.local\/)/,
  /(^|\/)(\.DS_Store|Thumbs\.db)$/,
];

export function isRegenerable(rel) {
  return REGENERABLE.some((re) => re.test(rel));
}

/**
 * Estado del árbol de trabajo de un worktree.
 * Devuelve { dirty: [rutas], ignoredKeep: [rutas ignoradas no regenerables] }.
 */
export function worktreeStatus(git, wtPath) {
  const r = git(wtPath, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching']);
  if (r.status !== 0) throw new Error(`git status falló en ${wtPath}: ${r.stderr.trim() || r.error?.message}`);
  const dirty = [];
  const ignoredKeep = [];
  const fields = r.stdout.split('\0');
  for (let i = 0; i < fields.length; i++) {
    const rec = fields[i];
    if (!rec) continue;
    const code = rec.slice(0, 2);
    const path = rec.slice(3);
    if (code[0] === 'R' || code[0] === 'C') i++; // la ruta de origen va en el campo siguiente
    if (code === '!!') {
      if (!isRegenerable(path)) ignoredKeep.push(path);
    } else dirty.push(path);
  }
  return { dirty, ignoredKeep };
}

/** Número de commits de HEAD que no están en ninguna rama remota de `remote`. */
export function unpushedCount(git, wtPath, remote) {
  const r = git(wtPath, ['rev-list', '--count', 'HEAD', '--not', `--remotes=${remote}`]);
  if (r.status !== 0) throw new Error(`git rev-list falló en ${wtPath}: ${r.stderr.trim() || r.error?.message}`);
  return Number(r.stdout.trim()) || 0;
}

/** Ventana en la que un worktree recién creado y sin commits propios se considera en uso. */
export const FRESH_WINDOW_MS = 24 * 3600_000;

/**
 * Si la rama `branch` se creó desde <remote>/develop y nunca ha avanzado
 * (su reflog tiene solo la entrada de creación), devuelve el instante de
 * creación en ms; si no (o no se puede saber), null.
 *
 * Una rama así está "contenida en develop" de forma trivial: no hay nada
 * fusionado, solo un worktree recién creado (p. ej. el de un subagente que
 * acaba de arrancar con WorktreeCreate, que no queda bloqueado).
 */
export function freshFromDevelop(git, root, branch, remote) {
  if (!branch) return null;
  const r = git(root, ['reflog', 'show', '--date=unix', '--format=%gd%x09%gs', `refs/heads/${branch}`, '--']);
  if (r.status !== 0) return null;
  const lines = r.stdout.split(/\r?\n/).filter(Boolean);
  if (lines.length !== 1) return null;
  const tab = lines[0].indexOf('\t');
  const sel = lines[0].slice(0, tab);
  const msg = lines[0].slice(tab + 1);
  const m = /@\{(\d+)\}$/.exec(sel);
  if (!m) return null;
  const from = /^branch: Created from (.+)$/.exec(msg)?.[1];
  if (from !== `${remote}/develop` && from !== `refs/remotes/${remote}/develop`) return null;
  return Number(m[1]) * 1000;
}

/** PID de un candado del tipo "... pid 1234 ..." si ese proceso sigue vivo; si no, null. */
export function livePidInLock(reason) {
  const s = lockState(reason);
  return s.kind === 'live' ? s.pid : null;
}

/**
 * Clasifica el motivo de un candado de worktree:
 *   { kind: 'live', pid }   lo puso un proceso (deja "pid N") que sigue vivo
 *   { kind: 'dead', pid }   lo puso un proceso que ya no existe: se puede quitar
 *   { kind: 'manual' }      sin pid: lo puso una persona y se respeta
 */
export function lockState(reason) {
  const m = /\bpid[\s:=]*(\d+)/i.exec(String(reason ?? ''));
  if (!m) return { kind: 'manual' };
  const pid = Number(m[1]);
  if (!pid || pid === process.pid) return { kind: 'dead', pid };
  try {
    process.kill(pid, 0);
    return { kind: 'live', pid };
  } catch (err) {
    return err.code === 'EPERM' ? { kind: 'live', pid } : { kind: 'dead', pid };
  }
}
