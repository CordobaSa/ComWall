// .env.local y .dev.vars por máquina (PLAN_MAESTRO 2.6 paso 6 y 2.7).
//
// - Se crean desde .env.example solo si no existen; nunca se sobrescriben.
// - --import-env <archivo> rellena SOLO claves que están en .env.example y
//   cuyo valor local está vacío (o falta). El valor se copia tal cual viene
//   en el archivo importado (con sus comillas), para no alterar secretos con
//   caracteres especiales.
// - Ningún valor se imprime ni se registra: los informes solo nombran claves.

import { chmodSync, constants, copyFileSync, existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, dirname, join } from 'node:path';

export const ENV_EXAMPLE = '.env.example';
export const ENV_TARGETS = ['.env.local', '.dev.vars'];

const LINE_RE = /^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_.-]*)(\s*=\s*)(.*)$/;

/**
 * Analiza un archivo dotenv. Devuelve una lista de entradas
 * { key, raw, start, end, prefix } con `raw` el valor tal cual (comillas
 * incluidas; sin comentario final si no va entre comillas) y start/end las
 * líneas que ocupa (los valores entre comillas pueden ocupar varias).
 */
export function parseDotenv(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const lines = text.split(/\r?\n/);
  const entries = [];
  for (let i = 0; i < lines.length; i++) {
    const m = LINE_RE.exec(lines[i]);
    if (!m) continue;
    const [, lead, key, eq, rest] = m;
    const start = i;
    let raw;
    let unterminated = false;
    const q = rest[0];
    if (q === '"' || q === "'" || q === '`') {
      // Busca la comilla de cierre (en "..." se respetan los escapes), también en líneas siguientes.
      let acc = rest;
      let j = i;
      let end = findClose(acc, q);
      while (end < 0 && j + 1 < lines.length) {
        j++;
        acc += '\n' + lines[j];
        end = findClose(acc, q);
      }
      if (end < 0) {
        // Comilla sin cerrar: el valor NO se extiende al resto del archivo (eso
        // arrastraría otras claves dentro de este valor). Se marca como inválido
        // y las líneas siguientes se analizan como entradas propias.
        raw = rest;
        unterminated = true;
      } else {
        raw = acc.slice(0, end + 1);
        i = j;
      }
    } else {
      raw = rest.replace(/(^|\s+)#.*$/, '').trim();
    }
    entries.push({ key, raw, start, end: i, prefix: lead + key + eq.replace(/\s+$/, ''), ...(unterminated ? { unterminated } : {}) });
  }
  return entries;
}

function findClose(s, q) {
  for (let j = 1; j < s.length; j++) {
    if (q === '"' && s[j] === '\\') {
      j++;
      continue;
    }
    if (s[j] === q) return j;
  }
  return -1;
}

/** Un valor vacío: nada, "" , '' o ``. */
export function isEmptyValue(raw) {
  return raw === '' || raw === '""' || raw === "''" || raw === '``';
}

/** Claves de .env.example en orden, sin repetir. */
export function exampleKeys(root) {
  const file = join(root, ENV_EXAMPLE);
  if (!existsSync(file)) return null;
  return [...new Set(parseDotenv(readFileSync(file, 'utf8')).map((e) => e.key))];
}

/**
 * Temporal de la escritura atómica, junto al archivo. El nombre empieza por el
 * del destino ("<nombre>.tmp-<pid>-<azar>") para que lo cubran los mismos
 * patrones de .gitignore (".env.*", ".dev.vars.*"): si el proceso muere entre
 * la escritura y el rename, el resto con secretos no queda a un "git add -A"
 * de publicarse en un repo público.
 */
export function envTempName(file) {
  return join(dirname(file), `${basename(file)}.tmp-${process.pid}-${randomBytes(3).toString('hex')}`);
}

/** Escritura atómica que conserva los permisos del archivo anterior (0600 si es nuevo en POSIX). */
function writePrivateAtomic(file, content) {
  let mode = 0o600;
  try {
    mode = statSync(file).mode & 0o777;
  } catch {
    /* archivo nuevo */
  }
  const tmp = envTempName(file);
  writeFileSync(tmp, content, { encoding: 'utf8', mode });
  try {
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * Crea .env.local y .dev.vars desde .env.example si no existen. Nunca
 * sobrescribe (copia exclusiva: si otro proceso lo creó antes, se respeta).
 * Devuelve { example: bool, created: [nombres], kept: [nombres] }.
 */
export function ensureEnvFiles(root, { targets = ENV_TARGETS } = {}) {
  const example = join(root, ENV_EXAMPLE);
  if (!existsSync(example)) return { example: false, created: [], kept: targets.filter((t) => existsSync(join(root, t))) };
  const created = [];
  const kept = [];
  for (const name of targets) {
    const file = join(root, name);
    if (existsSync(file)) {
      kept.push(name);
      continue;
    }
    try {
      copyFileSync(example, file, constants.COPYFILE_EXCL);
      if (process.platform !== 'win32') chmodSync(file, 0o600);
      created.push(name);
    } catch (err) {
      if (err.code === 'EEXIST') kept.push(name);
      else throw err;
    }
  }
  return { example: true, created, kept };
}

/**
 * Lee el archivo exportado del gestor de contraseñas: Map(clave -> valor crudo no vacío).
 * Las claves con comillas sin cerrar se descartan y, si se pasa `invalid`, se
 * anotan allí (solo el nombre).
 */
export function readImportFile(file, { invalid } = {}) {
  if (!existsSync(file)) throw new Error(`No existe el archivo a importar: ${file}`);
  const map = new Map();
  for (const e of parseDotenv(readFileSync(file, 'utf8'))) {
    if (e.unterminated) {
      map.delete(e.key);
      if (invalid && !invalid.includes(e.key)) invalid.push(e.key);
      continue;
    }
    if (!isEmptyValue(e.raw)) map.set(e.key, e.raw);
  }
  return map;
}

/**
 * Rellena en `file` las claves de `keys` cuyo valor local está vacío o falta,
 * con el valor de `imported`. Devuelve { filled: [claves], changed }.
 */
export function fillEnvFile(file, keys, imported) {
  const original = readFileSync(file, 'utf8');
  const bom = original.charCodeAt(0) === 0xfeff ? '﻿' : '';
  const text = bom ? original.slice(1) : original;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const entries = parseDotenv(text);
  const lastByKey = new Map();
  for (const e of entries) lastByKey.set(e.key, e);

  const replacements = []; // { start, end, newLines }
  const appended = [];
  const filled = [];
  for (const key of keys) {
    const value = imported.get(key);
    if (value === undefined) continue;
    const local = lastByKey.get(key);
    if (local && !isEmptyValue(local.raw)) continue; // nunca se pisa un valor local
    const newLines = `${local ? local.prefix : key + '='}${value}`.split('\n');
    if (local) replacements.push({ start: local.start, end: local.end, newLines });
    else appended.push(...newLines);
    filled.push(key);
  }
  if (!filled.length) return { filled, changed: false };

  replacements.sort((a, b) => b.start - a.start);
  for (const r of replacements) lines.splice(r.start, r.end - r.start + 1, ...r.newLines);
  if (appended.length) {
    // Quita líneas vacías finales, añade el bloque y deja un salto de línea final.
    while (lines.length && lines[lines.length - 1] === '') lines.pop();
    if (lines.length) lines.push('');
    lines.push('# Añadidas por setup:machine --import-env', ...appended, '');
  }
  const out = bom + lines.join(eol);
  if (out === original) return { filled: [], changed: false };
  writePrivateAtomic(file, out);
  return { filled, changed: true };
}

/**
 * Aplica --import-env a .env.local y .dev.vars. Devuelve
 * { results: [{ name, filled }], ignored: número de claves importadas que no
 * están en .env.example }. Lanza si no hay .env.example o el archivo no existe.
 */
export function importEnv(root, importFile, { targets = ENV_TARGETS } = {}) {
  const keys = exampleKeys(root);
  if (!keys) throw new Error(`No hay ${ENV_EXAMPLE} en ${root}: no se sabe qué claves admite el proyecto.`);
  const invalid = [];
  const imported = readImportFile(importFile, { invalid });
  const allowed = new Set(keys);
  const ignored = [...imported.keys()].filter((k) => !allowed.has(k)).length;
  const results = [];
  for (const name of targets) {
    const file = join(root, name);
    if (!existsSync(file)) continue;
    results.push({ name, ...fillEnvFile(file, keys, imported) });
  }
  return {
    results,
    ignored,
    available: [...imported.keys()].filter((k) => allowed.has(k)).length,
    invalid: invalid.filter((k) => allowed.has(k)),
  };
}
