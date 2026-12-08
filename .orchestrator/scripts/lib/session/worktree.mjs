// Utilidades de worktrees compartidas por worktree-create.mjs y session-end.mjs.

import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { GitError, runGit } from '../git-state.mjs';

export const TICKET_NAME_RE = /^[A-Z0-9]+(-[A-Z0-9]+)+$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

/**
 * Valida el nombre de un worktree: una sola carpeta, sin recorridos de ruta,
 * válido como parte de un nombre de rama y portable a Windows. Devuelve el
 * motivo del rechazo o null si es válido.
 */
export function invalidNameReason(name) {
  if (typeof name !== 'string' || !name) return 'falta "name"';
  if (!NAME_RE.test(name)) return 'solo se admiten letras, números, ".", "_" y "-" (máx. 100), empezando por letra o número';
  if (name.includes('..')) return 'no puede contener ".."';
  if (/\.lock$/i.test(name) || name.endsWith('.')) return 'no puede terminar en ".lock" ni en "."';
  if (WINDOWS_RESERVED.test(name)) return 'es un nombre reservado en Windows';
  return null;
}

/** true si `child` está dentro de `parent` (o es él), con la sensibilidad a mayúsculas del sistema. */
export function isInside(parent, child) {
  const rel = relative(resolve(parent), resolve(child));
  if (rel === '') return true;
  return !(rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel));
}

export function samePath(a, b) {
  const x = resolve(a);
  const y = resolve(b);
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
}

/**
 * Checkout principal a partir de cualquier directorio del repo (también desde
 * un worktree): carpeta que contiene el git common dir. Lanza GitError.
 */
export function mainCheckoutFrom(cwd) {
  const r = runGit(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (r.status !== 0) throw new GitError(`${cwd} no está dentro de un repositorio Git: ${r.stderr.trim()}`, { code: 'NOT_A_REPO' });
  const common = resolve(r.stdout.toString('utf8').trim());
  if (basename(common) !== '.git') {
    throw new GitError(`El repositorio de ${cwd} no tiene checkout principal (git common dir: ${common}).`, { code: 'BARE_REPO' });
  }
  return dirname(common);
}

/** Carpeta donde viven los worktrees de Claude Code. */
export function worktreesBase(main) {
  return join(main, '.claude', 'worktrees');
}

/**
 * git worktree list --porcelain -z -> [{ path, head, branch, detached, prunable, bare }].
 * `branch` es el nombre corto (sin refs/heads/) o null.
 */
export function listWorktrees(root) {
  const r = runGit(root, ['worktree', 'list', '--porcelain', '-z']);
  if (r.status !== 0) throw new GitError(`git worktree list falló: ${r.stderr.trim()}`);
  const out = [];
  let cur = null;
  for (const field of r.stdout.toString('utf8').split('\0')) {
    if (field === '') {
      if (cur) out.push(cur);
      cur = null;
      continue;
    }
    const sp = field.indexOf(' ');
    const k = sp === -1 ? field : field.slice(0, sp);
    const v = sp === -1 ? '' : field.slice(sp + 1);
    if (k === 'worktree') {
      if (cur) out.push(cur);
      cur = { path: resolve(v), head: null, branch: null, detached: false, prunable: false, bare: false };
    } else if (cur) {
      if (k === 'HEAD') cur.head = v;
      else if (k === 'branch') cur.branch = v.replace(/^refs\/heads\//, '');
      else if (k === 'detached') cur.detached = true;
      else if (k === 'prunable') cur.prunable = true;
      else if (k === 'bare') cur.bare = true;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** Cambios sin confirmar (incluye archivos sin seguimiento no ignorados) de un árbol. */
export function dirtyEntries(root) {
  const r = runGit(root, ['-c', 'core.quotepath=off', 'status', '--porcelain=v1', '--untracked-files=all']);
  if (r.status !== 0) throw new GitError(`git status falló en ${root}: ${r.stderr.trim()}`);
  return r.stdout
    .toString('utf8')
    .split('\n')
    .map((l) => l.replace(/\r$/, ''))
    .filter(Boolean);
}
