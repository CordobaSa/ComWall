// Modo --audit: revisa archivos del repo (pre-commit y CI). Aquí sí se lanza
// git (execFileSync, sin shell): no hay límite de tiempo de hook.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, posix, resolve } from 'node:path';

import { toPosix, toRepoRelative } from '../paths.mjs';
import { contentViolations, isEnvFile, violation } from './rules.mjs';
import { CASE_INSENSITIVE_FS } from './target.mjs';

function git(root, args, encoding = 'utf8') {
  return execFileSync('git', args, { cwd: root, encoding, maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
}

function splitZ(out) {
  return out.split('\0').filter(Boolean);
}

/** Lista de { rel, read() } según el modo. */
export function listAuditFiles(root, { staged = false, files = null, cwd = process.cwd() } = {}) {
  if (files) {
    return files.map((f) => {
      const abs = resolve(cwd, f);
      const rel = toRepoRelative(root, abs) ?? toPosix(f);
      return { rel, read: () => readDisk(abs) };
    });
  }
  if (staged) {
    const names = splitZ(git(root, ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z']));
    return names.map((rel) => ({ rel, read: () => git(root, ['show', `:${rel}`], 'buffer') }));
  }
  const names = [...new Set(splitZ(git(root, ['ls-files', '-co', '--exclude-standard', '-z'])))];
  return names.map((rel) => ({ rel, read: () => readDisk(join(root, ...rel.split('/'))) }));
}

function readDisk(abs) {
  if (!existsSync(abs)) return null;
  const st = statSync(abs);
  if (!st.isFile()) return null;
  return readFileSync(abs);
}

// R4 sobre contenido vive en rules.mjs (lo usan también los hooks).
export { stripSqlComments } from './rules.mjs';

/**
 * Audita los archivos. Devuelve { results: [{ rel, v }], scanned }.
 */
export function runAudit(root, cfg, opts = {}) {
  const ci = opts.ci ?? CASE_INSENSITIVE_FS;
  const entries = listAuditFiles(root, opts);
  const results = [];
  let scanned = 0;
  for (const { rel, read } of entries) {
    const buf = read();
    if (buf === null) continue;
    if (buf.includes(0)) continue; // binario
    scanned++;
    let content = buf.toString('utf8');
    if (content.charCodeAt(0) === 0xfeff) content = content.slice(1);
    const cands = [{ rel, foreign: false, kind: 'audit' }];
    const vs = contentViolations(content, cands, cfg, { ci });
    if (isEnvFile(rel, cfg, ci)) {
      vs.push(violation('R3', `${posix.basename(rel)} es un archivo de secretos y no debe estar en el repo`, 'Sácalo del índice (git rm --cached) y comprueba que .gitignore lo cubre; los valores van en tu gestor de contraseñas.', 1));
    }
    vs.sort((a, b) => (a.line ?? 1) - (b.line ?? 1));
    for (const v of vs) results.push({ rel, v });
  }
  return { results, scanned };
}
