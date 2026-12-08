// Normalización de rutas de destino para el guardrail.
//
// Una escritura llega con una ruta absoluta (con '\' en Windows) o relativa.
// resolveTarget() la convierte en "candidatos" relativos al repo con '/':
//   - léxico: relativo a la raíz objetivo (findGitRoot del cwd del hook);
//   - real: relativo a la raíz real, resolviendo enlaces, uniones y nombres
//     cortos 8.3 del ancestro existente más profundo (realpath.native);
//   - otro árbol: si el archivo cae en OTRO worktree o checkout del MISMO
//     repositorio (mismo directorio git común), relativo a ese árbol.
// Las reglas de protección (R5/R6) se aplican si CUALQUIER candidato coincide;
// las exenciones solo si TODOS coinciden. Así un truco de ruta no puede
// convertir una escritura protegida en exenta.
//
// Además se rechazan las formas de ruta que solo sirven para engañar a la
// comparación: segmentos '..', prefijos de dispositivo \\?\ y \\.\, barras
// mezcladas y, en Windows, rutas relativas a unidad (C:x), flujos alternativos
// (archivo:stream) y segmentos terminados en punto o espacio.

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

import { findGitRoot, resolveGitDir, toRepoRelative } from '../paths.mjs';
import { matchGlob } from '../glob.mjs';

export const IS_WINDOWS = process.platform === 'win32';
// NTFS y APFS (el sistema de archivos por defecto de macOS) no distinguen
// mayúsculas: en los dos, .ORCHESTRATOR/Board.json ES .orchestrator/board.json.
export const CASE_INSENSITIVE_FS = IS_WINDOWS || process.platform === 'darwin';

/** Comparación de rutas: insensible a mayúsculas en Windows y macOS. */
export function samePath(a, b, ci = CASE_INSENSITIVE_FS) {
  if (a == null || b == null) return false;
  const na = resolve(a);
  const nb = resolve(b);
  return ci ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

/** true si la ruta relativa coincide con alguno de los patrones (sin distinguir mayúsculas en Windows y macOS). */
export function pathMatches(rel, patterns, ci = CASE_INSENSITIVE_FS) {
  if (rel == null) return false;
  for (const p of patterns || []) {
    if (ci ? matchGlob(rel.toLowerCase(), String(p).toLowerCase()) : matchGlob(rel, p)) return true;
  }
  return false;
}

/**
 * true si la ruta es de red o de dispositivo: empieza por dos barras de
 * cualquier tipo (\\host\..., //host/..., \\?\..., \\.\...). Se decide solo
 * por el texto, sin tocar el disco: comprobar si existe una ruta de red puede
 * tardar segundos (resolución del nombre, SMB) y agotar el presupuesto del
 * hook, y en Antigravity un hook que agota su tiempo deja pasar la escritura.
 */
export function isNetworkOrDevicePath(raw) {
  return typeof raw === 'string' && /^[\\/]{2}/.test(raw);
}

/** Problemas de forma de una ruta en bruto (lista vacía si es aceptable). */
export function pathShapeProblems(raw, win = IS_WINDOWS) {
  const problems = [];
  if (typeof raw !== 'string' || raw.trim() === '') return ['ruta vacía o no textual'];
  if (raw.includes('\0')) problems.push('contiene un byte nulo');
  if (/^[\\/]{2}[?.][\\/]/.test(raw)) problems.push('usa un prefijo de dispositivo (\\\\?\\ o \\\\.\\)');
  // \\servidor\recurso o //servidor/recurso (también \\localhost\C$\...): el
  // mismo archivo con otra forma de ruta. En macOS/Linux "//x" tampoco es una
  // ruta canónica (POSIX deja su significado a cada sistema).
  else if (isNetworkOrDevicePath(raw)) problems.push('es una ruta de red (UNC)');
  const segments = raw.split(/[\\/]+/);
  if (segments.includes('..')) problems.push("contiene segmentos '..'");
  if (win) {
    if (raw.includes('/') && raw.includes('\\')) problems.push("mezcla barras '/' y '\\'");
    if (/^[A-Za-z]:(?![\\/])/.test(raw)) problems.push('es relativa a una unidad (C:archivo)');
    const rest = raw.replace(/^[A-Za-z]:/, '').replace(/^[\\/]{2}[?.][\\/]/, '');
    if (rest.includes(':')) problems.push("contiene ':' (flujo de datos alternativo)");
    if (segments.some((s) => s !== '.' && s !== '..' && s !== '' && /[. ]$/.test(s))) {
      problems.push('tiene un segmento que termina en punto o espacio');
    }
  } else if (raw.includes('\\')) {
    problems.push("contiene '\\' (en macOS/Linux no es un separador)");
  }
  return problems;
}

/** realpath del ancestro existente más profundo + el resto de segmentos. */
export function realpathNearest(abs) {
  let cur = abs;
  const tail = [];
  for (let guard = 0; guard < 4096; guard++) {
    if (existsSync(cur)) {
      try {
        return join(realpathSync.native(cur), ...tail.reverse());
      } catch {
        return null;
      }
    }
    const parent = dirname(cur);
    if (parent === cur) return null;
    tail.push(basename(cur));
    cur = parent;
  }
  return null;
}

function realOrSelf(p) {
  try {
    return realpathSync.native(p);
  } catch {
    return p;
  }
}

/** Directorio git común (el mismo para todos los worktrees de un repositorio). */
export function commonGitDir(root) {
  try {
    const gd = resolveGitDir(root);
    const cd = join(gd, 'commondir');
    if (existsSync(cd)) return realOrSelf(resolve(gd, readFileSync(cd, 'utf8').trim()));
    return realOrSelf(gd);
  } catch {
    return null;
  }
}

/**
 * Resuelve la ruta de una escritura.
 * @returns {{ abs: string|null, problems: string[], candidates: {rel:string, foreign:boolean, kind:string}[] }}
 */
export function resolveTarget(rawPath, baseDir, root, { win = IS_WINDOWS } = {}) {
  const problems = pathShapeProblems(rawPath, win);
  if (typeof rawPath !== 'string' || rawPath.trim() === '' || rawPath.includes('\0')) {
    return { abs: null, problems, candidates: [] };
  }
  // Ruta de red o de dispositivo: se rechaza (R0, ya en problems) ANTES de
  // cualquier acceso al disco. Lo mismo si la base contra la que se resolvería
  // una ruta relativa es de red.
  if (isNetworkOrDevicePath(rawPath)) return { abs: null, problems, candidates: [] };
  if (!isAbsolute(rawPath) && (isNetworkOrDevicePath(baseDir) || isNetworkOrDevicePath(root))) {
    problems.push('es relativa a una carpeta de red (UNC)');
    return { abs: null, problems, candidates: [] };
  }
  // Una ruta relativa se resuelve contra baseDir (el cwd del hook) y, si es
  // distinta, también contra la raíz del repo: no sabemos cuál usará la
  // herramienta, así que cuentan las dos. Sin ninguna de las dos, es R0.
  if (!isAbsolute(rawPath) && !baseDir && !root) {
    problems.push('es relativa y el hook no recibió el directorio de trabajo (cwd)');
    return { abs: null, problems, candidates: [] };
  }
  const abss = isAbsolute(rawPath) ? [resolve(rawPath)] : [resolve(baseDir || root, rawPath)];
  if (!isAbsolute(rawPath) && root && baseDir && !samePath(baseDir, root, win)) abss.push(resolve(root, rawPath));
  const abs = abss[0];
  const candidates = [];
  const add = (rel, foreign, kind) => {
    if (rel === null || rel === undefined) return;
    const exists = candidates.some((c) => (win ? c.rel.toLowerCase() === rel.toLowerCase() : c.rel === rel) && c.foreign === foreign);
    if (!exists) candidates.push({ rel, foreign, kind });
  };
  const stripWinTail = (rel) => (win && rel ? rel.split('/').map((s) => s.replace(/[. ]+$/, '') || s).join('/') : rel);

  if (abss.length > 1) {
    const r = toRepoRelative(root, abss[1]);
    add(stripWinTail(r), false, 'relative-to-root');
  }
  if (root) {
    add(stripWinTail(toRepoRelative(root, abs)), false, 'lexical');
    const real = realpathNearest(abs);
    if (real) add(stripWinTail(toRepoRelative(realOrSelf(root), real)), false, 'real');

    const fileRoot = findGitRoot(dirname(abs));
    if (fileRoot && !samePath(fileRoot, root, win)) {
      const a = commonGitDir(fileRoot);
      const b = commonGitDir(root);
      if (a && b && samePath(a, b, win)) add(stripWinTail(toRepoRelative(fileRoot, abs)), true, 'other-worktree');
    }
    if (real) {
      const realRoot = findGitRoot(dirname(real));
      if (realRoot && !samePath(realRoot, root, win) && !samePath(realRoot, realOrSelf(root), win)) {
        const a = commonGitDir(realRoot);
        const b = commonGitDir(root);
        if (a && b && samePath(a, b, win)) add(stripWinTail(toRepoRelative(realRoot, real)), true, 'other-worktree');
      }
    }
  }
  // '' es la propia raíz: no es un archivo del repo.
  return { abs, problems, candidates: candidates.filter((c) => c.rel !== '') };
}
