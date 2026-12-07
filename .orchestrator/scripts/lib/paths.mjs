// Utilidades de rutas compartidas por los scripts del orquestador.
// Node puro, sin dependencias, sin lanzar procesos (los hooks tienen poco tiempo).

import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Raíz del checkout que contiene ESTE script (.orchestrator/scripts/lib -> raíz). */
export const SCRIPT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** Convierte separadores de Windows a '/'. No toca nada más. */
export function toPosix(p) {
  return String(p).replace(/\\/g, '/');
}

/**
 * Busca hacia arriba la carpeta que contiene `.git` (carpeta en el checkout
 * principal, archivo en un worktree). Devuelve la ruta absoluta o null.
 */
export function findGitRoot(startDir) {
  let dir = resolve(startDir);
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Carpeta git real de un árbol de trabajo: `<root>/.git` si es carpeta, o la
 * indicada por la línea `gitdir:` si `.git` es un archivo (worktree).
 */
export function resolveGitDir(root) {
  const dotGit = join(root, '.git');
  const st = statSync(dotGit);
  if (st.isDirectory()) return dotGit;
  const m = /^gitdir:\s*(.+)\s*$/m.exec(readFileSync(dotGit, 'utf8'));
  if (!m) throw new Error(`.git sin "gitdir:" en ${root}`);
  return resolve(root, m[1].trim());
}

/**
 * Rama actual leyendo HEAD sin lanzar git. Devuelve el nombre corto
 * (p. ej. "feat/WK1-HUD-001") o null si HEAD está desacoplado o no hay repo.
 */
export function currentBranch(root) {
  try {
    const head = readFileSync(join(resolveGitDir(root), 'HEAD'), 'utf8').trim();
    const m = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

/**
 * Ruta relativa a `root` con '/' como separador, o null si queda fuera de root.
 * Acepta rutas absolutas o relativas (relativas se resuelven contra root).
 */
export function toRepoRelative(root, p) {
  if (p === undefined || p === null || p === '') return null;
  const abs = isAbsolute(p) ? resolve(p) : resolve(root, p);
  const rel = relative(resolve(root), abs);
  if (rel === '') return '';
  if (rel === '..' || rel.startsWith('..' + sep) || rel.startsWith('../') || isAbsolute(rel)) return null;
  return toPosix(rel);
}

/** ID de ticket contenido en un nombre de rama feat/<ID> o arch/<ID>, o null. */
export function ticketFromBranch(branch) {
  if (!branch) return null;
  const m = /^(?:feat|arch)\/([A-Z0-9]+(?:-[A-Z0-9]+)+)$/.exec(branch);
  return m ? m[1] : null;
}
