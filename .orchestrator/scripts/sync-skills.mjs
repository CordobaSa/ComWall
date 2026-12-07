#!/usr/bin/env node
// sync-skills.mjs — espejo de skills sin symlinks (PLAN_MAESTRO 2.5).
//
// Copia cada skill de <raiz>/.agents/skills/ a <raiz>/.claude/skills/ y escribe
// <raiz>/.claude/skills/.skills-lock.json con el SHA-256 de cada archivo.
//
//   node .orchestrator/scripts/sync-skills.mjs            sincroniza
//   node .orchestrator/scripts/sync-skills.mjs --check    solo compara (CI)
//   node .orchestrator/scripts/sync-skills.mjs --root <ruta>
//
// Node puro (>= 24), sin dependencias: corre antes de `npm install` y en
// worktrees sin node_modules. La raiz sale de la ubicacion del script, nunca
// de process.cwd(). Fuera de un repo Git la sincronizacion no hace nada;
// --check nunca escribe y verifica siempre. Codigos de salida: 0 ok, 1 error
// o diferencias, 2 argumentos invalidos.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_ROOT = path.resolve(path.dirname(SCRIPT_PATH), '..', '..');

export const SOURCE_REL = '.agents/skills';
export const DEST_REL = '.claude/skills';
export const LOCK_NAME = '.skills-lock.json';
export const LOCK_VERSION = 1;
const SYNC_HINT = 'npm run skills:sync';
const TAG = '[sync-skills]';
// Basura del sistema operativo y marcadores de carpeta vacia: nunca forman
// parte de una skill (no se copian y no cuentan como diferencia en --check).
const OS_JUNK = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini', '.gitkeep', '.keep']);
// Nombre de skill segun la especificacion de Agent Skills / Claude Code.
const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SKILL_NAME_MAX = 64;
const WIN_RESERVED_RE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;
const IS_WINDOWS = process.platform === 'win32';

class UsageError extends Error {}
class FatalError extends Error {}

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------

const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Contenido binario: contiene al menos un byte 0. */
export function isBinary(buf) {
  return buf.includes(0);
}

/** CRLF -> LF a nivel de bytes en archivos de texto; los binarios no se tocan. */
export function normalizeEol(buf) {
  if (isBinary(buf) || !buf.includes(0x0d)) return buf;
  const out = Buffer.allocUnsafe(buf.length);
  let j = 0;
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b === 0x0d && buf[i + 1] === 0x0a) continue;
    out[j++] = b;
  }
  return out.subarray(0, j);
}

export function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function lstatOrNull(p) {
  try {
    return fs.lstatSync(p);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
    throw err;
  }
}

function removeEntry(p) {
  // rmSync usa lstat: un enlace o junction se elimina sin seguirlo, y en
  // Windows borra tambien archivos de solo lectura.
  fs.rmSync(p, { recursive: true, force: true });
}

/** Escribe un archivo nuevo: borra antes lo que haya (solo lectura, enlace, carpeta). */
function replaceFile(p, data, existing) {
  if (existing) removeEntry(p);
  fs.writeFileSync(p, data);
}

/**
 * Problema de portabilidad de un segmento de ruta, o null.
 * Solo ASCII imprimible (el lock debe ser identico en Windows, macOS y Linux,
 * y macOS puede devolver nombres Unicode en otra normalizacion), sin los
 * caracteres prohibidos en Windows, sin punto o espacio final y sin nombres
 * de dispositivo reservados (CON, NUL, COM1...).
 */
export function portabilityProblem(segment) {
  if (segment === '' || segment === '.' || segment === '..') return 'segmento de ruta vacio o relativo';
  if (!/^[\x20-\x7e]+$/.test(segment)) return 'usa caracteres fuera de ASCII imprimible';
  if (/[<>:"/\\|?*]/.test(segment)) return 'contiene un caracter prohibido en Windows (<>:"/\\|?*)';
  if (/[. ]$/.test(segment)) return 'termina en punto o espacio (no valido en Windows)';
  if (WIN_RESERVED_RE.test(segment)) return 'es un nombre de dispositivo reservado en Windows';
  return null;
}

/** Problema del nombre de carpeta de una skill, o null. */
export function skillNameProblem(name) {
  if (name.length > SKILL_NAME_MAX) return `supera ${SKILL_NAME_MAX} caracteres`;
  if (!SKILL_NAME_RE.test(name)) return 'solo admite minusculas, digitos y guiones (p. ej. "mi-skill")';
  return portabilityProblem(name);
}

// ---------------------------------------------------------------------------
// Frontmatter: parser minimo (claves de primer nivel, escalares y bloques |, >)
// ---------------------------------------------------------------------------

const KEY_RE = /^(?:"([^"\\]*)"|'([^']*)'|([A-Za-z0-9_][A-Za-z0-9_.-]*))[ \t]*:(?:[ \t]+(.*))?$/;
const NESTED_LINE_RE = /^[ \t]*(?:-(?:[ \t]|$)|(?:[^\s#'"][^:]*|"[^"]*"|'[^']*')[ \t]*:(?:[ \t]|$))/;
const NULL_RE = /^(?:~|null|Null|NULL)$/;
const BLOCK_RE = /^([|>])([1-9]?)([+-]?)([1-9]?)(?:[ \t]+#.*)?$/;
const NESTED = Object.freeze({ nested: true });

/** Une lineas de un escalar multilinea (plano o entre comillas) segun YAML. */
function foldFlowLines(parts) {
  let out = '';
  let breaks = 0;
  let first = true;
  for (const part of parts) {
    if (part === '') {
      breaks++;
      continue;
    }
    if (!first) out += breaks > 0 ? '\n'.repeat(breaks) : ' ';
    out += part;
    breaks = 0;
    first = false;
  }
  return out;
}

function parseBlockScalar(header, contLines, lineNo) {
  const m = BLOCK_RE.exec(header);
  const style = m[1];
  const explicitIndent = Number(m[2] || m[4] || 0);
  const chomp = m[3];

  let indent = explicitIndent;
  if (!indent) {
    const firstText = contLines.find((l) => l.trim() !== '');
    indent = firstText ? firstText.match(/^ */)[0].length : 0;
  }
  const lines = [];
  for (let k = 0; k < contLines.length; k++) {
    const l = contLines[k];
    if (l.trim() === '') {
      lines.push(l.length > indent ? l.slice(indent) : '');
      continue;
    }
    if (indent === 0 || l.match(/^ */)[0].length < indent) {
      throw new Error(`linea ${lineNo + 1 + k}: indentacion insuficiente en el bloque "${header}"`);
    }
    lines.push(l.slice(indent));
  }
  let trailing = 0;
  while (lines.length && lines[lines.length - 1].trim() === '') {
    lines.pop();
    trailing++;
  }

  let text;
  if (style === '|') {
    text = lines.join('\n');
  } else {
    text = '';
    let breaks = 0;
    let first = true;
    let prevMore = false;
    for (const l of lines) {
      if (l.trim() === '') {
        breaks++;
        continue;
      }
      const more = /^[ \t]/.test(l);
      if (first) text += '\n'.repeat(breaks);
      else if (breaks > 0) text += '\n'.repeat(breaks + (more || prevMore ? 1 : 0));
      else text += more || prevMore ? '\n' : ' ';
      text += l;
      breaks = 0;
      first = false;
      prevMore = more;
    }
  }
  if (text === '') return '';
  if (chomp === '-') return text;
  if (chomp === '+') return `${text}\n${'\n'.repeat(trailing)}`;
  return `${text}\n`;
}

// Escapes de una sola letra de las comillas dobles de YAML 1.2.
const DQ_ESCAPES = Object.freeze({
  0: '\0', a: '\x07', b: '\b', t: '\t', '\t': '\t', n: '\n', v: '\v', f: '\f', r: '\r', e: '\x1b',
  ' ': ' ', '"': '"', '/': '/', '\\': '\\', N: '\x85', _: '\xa0', L: '\u2028', P: '\u2029',
});

function parseQuoted(raw, contLines, lineNo) {
  const q = raw[0];
  const joined = foldFlowLines([raw.trimEnd(), ...contLines.map((l) => l.trim())]);
  let out = '';
  let i = 1;
  for (; i < joined.length; i++) {
    const c = joined[i];
    if (q === "'") {
      if (c === "'") {
        if (joined[i + 1] === "'") {
          out += "'";
          i++;
          continue;
        }
        break;
      }
      out += c;
    } else {
      if (c === '"') break;
      if (c === '\\') {
        const e = joined[++i];
        const hexLen = { x: 2, u: 4, U: 8 }[e];
        if (e !== undefined && Object.hasOwn(DQ_ESCAPES, e)) out += DQ_ESCAPES[e];
        else if (hexLen && new RegExp(`^[0-9A-Fa-f]{${hexLen}}$`).test(joined.slice(i + 1, i + 1 + hexLen))) {
          const cp = parseInt(joined.slice(i + 1, i + 1 + hexLen), 16);
          if (cp > 0x10ffff) throw new Error(`linea ${lineNo}: punto de codigo fuera de rango "\\${e}"`);
          out += String.fromCodePoint(cp);
          i += hexLen;
        } else throw new Error(`linea ${lineNo}: secuencia de escape no soportada "\\${e ?? ''}"`);
        continue;
      }
      out += c;
    }
  }
  if (i >= joined.length) throw new Error(`linea ${lineNo}: comilla ${q} sin cerrar`);
  const rest = joined.slice(i + 1).trim();
  if (rest !== '' && !rest.startsWith('#')) {
    throw new Error(`linea ${lineNo}: texto inesperado despues de la comilla de cierre`);
  }
  return out;
}

function parsePlain(raw, contLines, lineNo) {
  const parts = [raw, ...contLines.map((l) => l.trim())].map((p) => p.replace(/(^|[ \t])#.*$/, '').trim());
  // Una linea vacia tras quitar un comentario no es un salto de parrafo.
  const cleaned = parts.filter((p, k) => p !== '' || contLines[k - 1]?.trim() === '');
  for (const p of cleaned) {
    if (/:([ \t]|$)/.test(p)) {
      throw new Error(
        `linea ${lineNo}: un valor sin comillas no puede contener ": " (usa comillas o un bloque ">-")`,
      );
    }
  }
  const first = cleaned[0] ?? '';
  if (/^[@`%|>\]},]/.test(first) || /^[-?:]([ \t]|$)/.test(first)) {
    throw new Error(`linea ${lineNo}: un valor sin comillas no puede empezar por "${first[0]}" (usa comillas)`);
  }
  if (/^[*&!]/.test(first)) {
    throw new Error(`linea ${lineNo}: anclas, alias y etiquetas YAML no estan soportados`);
  }
  const value = foldFlowLines(cleaned);
  // En YAML un ~ o null sin comillas es nulo, no el texto "null".
  return NULL_RE.test(value) ? null : value;
}

/**
 * Lee el frontmatter YAML del inicio de un texto.
 * Devuelve { data } o lanza Error con un mensaje legible.
 * Los valores no escalares (mapas, listas) quedan como { nested: true }.
 */
export function parseFrontmatter(input) {
  const text = String(input).replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  if (!/^---[ \t]*$/.test(lines[0])) {
    throw new Error('no empieza con un frontmatter YAML ("---" en la primera linea)');
  }
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (/^(---|\.\.\.)[ \t]*$/.test(lines[i])) {
      end = i;
      break;
    }
  }
  if (end === -1) throw new Error('el frontmatter no tiene linea de cierre "---"');

  const body = lines.slice(1, end);
  const data = new Map();
  let i = 0;
  while (i < body.length) {
    const line = body[i];
    const lineNo = i + 2; // numero de linea dentro del archivo
    if (line.trim() === '' || /^[ \t]*#/.test(line)) {
      i++;
      continue;
    }
    if (/^[ \t]/.test(line)) throw new Error(`linea ${lineNo}: indentacion inesperada`);
    const m = KEY_RE.exec(line);
    if (!m) throw new Error(`linea ${lineNo}: se esperaba "clave: valor"`);
    const key = m[1] ?? m[2] ?? m[3];
    const raw = (m[4] ?? '').trim();
    if (data.has(key)) throw new Error(`linea ${lineNo}: clave duplicada "${key}"`);
    i++;
    const cont = [];
    while (i < body.length && (body[i].trim() === '' || /^[ \t]/.test(body[i]))) cont.push(body[i++]);

    let value;
    if (BLOCK_RE.test(raw)) {
      value = parseBlockScalar(raw, cont, lineNo);
    } else if (raw === '' || raw.startsWith('#')) {
      const firstText = cont.find((l) => l.trim() !== '' && !/^[ \t]*#/.test(l));
      if (!firstText) value = '';
      else if (NESTED_LINE_RE.test(firstText)) value = NESTED;
      else value = parsePlain('', cont, lineNo);
    } else if (raw[0] === '"' || raw[0] === "'") {
      value = parseQuoted(raw, cont, lineNo);
    } else if (raw[0] === '[' || raw[0] === '{') {
      value = NESTED;
    } else {
      value = parsePlain(raw, cont, lineNo);
    }
    data.set(key, value);
  }
  return { data: Object.fromEntries(data) };
}

// ---------------------------------------------------------------------------
// Fuente
// ---------------------------------------------------------------------------

/**
 * Recorre una carpeta de skill y devuelve Map<rutaRelativa, Buffer normalizado>.
 * Las rutas ejecutables (bit x en POSIX) se anaden a `execs`.
 */
function readSkillFiles(skillDir, errors, name, execs) {
  const files = new Map();
  const walk = (dir, relBase) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => byCodeUnit(a.name, b.name));
    for (const ent of entries) {
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      const full = path.join(dir, ent.name);
      if (OS_JUNK.has(ent.name)) continue;
      const problem = portabilityProblem(ent.name);
      if (problem) {
        errors.push(`${name}: "${rel}" ${problem}; renombralo`);
        continue;
      }
      if (ent.isSymbolicLink()) {
        errors.push(`${name}: "${rel}" es un enlace simbolico o junction; las skills solo pueden contener archivos reales`);
      } else if (ent.isDirectory()) {
        walk(full, rel);
      } else if (ent.isFile()) {
        files.set(rel, normalizeEol(fs.readFileSync(full)));
        if (!IS_WINDOWS && fs.statSync(full).mode & 0o111) execs.add(rel);
      } else {
        errors.push(`${name}: "${rel}" no es un archivo regular`);
      }
    }
  };
  walk(skillDir, '');
  return files;
}

function validateSkill(name, files, errors, warnings) {
  // Choques de mayusculas en cualquier nivel: archivos y carpetas intermedias.
  const seen = new Map();
  const reported = new Set();
  for (const rel of files.keys()) {
    const parts = rel.split('/');
    for (let k = 1; k <= parts.length; k++) {
      const prefix = parts.slice(0, k).join('/');
      const lower = prefix.toLowerCase();
      const prev = seen.get(lower);
      if (prev === undefined) seen.set(lower, prefix);
      else if (prev !== prefix && !reported.has(lower)) {
        reported.add(lower);
        errors.push(`${name}: "${prev}" y "${prefix}" solo difieren en mayusculas (chocan en Windows y macOS)`);
      }
    }
  }
  const skillMd = files.get('SKILL.md');
  if (!skillMd) {
    errors.push(`${name}: falta SKILL.md`);
    return;
  }
  if (skillMd[0] === 0xef && skillMd[1] === 0xbb && skillMd[2] === 0xbf) {
    warnings.push(`${name}: SKILL.md empieza con BOM UTF-8; guardalo como UTF-8 sin BOM (.editorconfig)`);
  }
  let data;
  try {
    ({ data } = parseFrontmatter(skillMd.toString('utf8')));
  } catch (err) {
    errors.push(`${name}: SKILL.md ${err.message}`);
    return;
  }
  const declared = data.name;
  if (declared === NESTED) {
    errors.push(`${name}: SKILL.md tiene "name" que no es un texto simple`);
  } else if (typeof declared !== 'string' || declared.trim() === '') {
    errors.push(`${name}: SKILL.md no declara "name" en el frontmatter`);
  } else if (declared !== name) {
    errors.push(`${name}: SKILL.md declara name "${declared}", que debe ser identico al nombre de la carpeta`);
  }
  const description = data.description;
  if (description === NESTED) {
    errors.push(`${name}: SKILL.md tiene "description" que no es un texto (usa comillas o un bloque ">-")`);
  } else if (typeof description !== 'string' || description.trim() === '') {
    errors.push(`${name}: SKILL.md tiene "description" vacia o ausente`);
  }
}

/**
 * Lee y valida todas las skills.
 * Devuelve { skills: Map<name, Map<rel, Buffer>>, execs: Map<name, Set<rel>>, errors, warnings }.
 */
function readSource(sourceDir) {
  const skills = new Map();
  const execs = new Map();
  const errors = [];
  const warnings = [];
  const result = { skills, execs, errors, warnings };
  const st = (() => {
    try {
      return fs.statSync(sourceDir);
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  })();
  if (!st) return result;
  if (!st.isDirectory()) {
    errors.push(`${SOURCE_REL} existe pero no es una carpeta`);
    return result;
  }
  const entries = fs.readdirSync(sourceDir, { withFileTypes: true }).sort((a, b) => byCodeUnit(a.name, b.name));
  for (const ent of entries) {
    if (ent.name.startsWith('.')) continue;
    if (ent.isSymbolicLink()) {
      warnings.push(`se ignora ${SOURCE_REL}/${ent.name}: es un enlace, no una carpeta real`);
      continue;
    }
    if (!ent.isDirectory()) continue;
    const nameProblem = skillNameProblem(ent.name);
    if (nameProblem) {
      errors.push(`${ent.name}: nombre de skill invalido: ${nameProblem}`);
      continue;
    }
    const errorsBefore = errors.length;
    const skillExecs = new Set();
    const files = readSkillFiles(path.join(sourceDir, ent.name), errors, ent.name, skillExecs);
    if (files.size === 0 && errors.length === errorsBefore) {
      // Carpeta vacia (o solo .gitkeep / basura del SO): Git no la versiona;
      // suele quedar tras un cambio de rama. No es un error.
      warnings.push(`se ignora ${SOURCE_REL}/${ent.name}: carpeta sin archivos`);
      continue;
    }
    validateSkill(ent.name, files, errors, warnings);
    skills.set(ent.name, files);
    execs.set(ent.name, skillExecs);
  }
  return result;
}

/** true si a y b (rutas reales) son la misma carpeta o una contiene a la otra. */
function overlaps(a, b) {
  const inside = (parent, child) => {
    const rel = path.relative(parent, child);
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
  };
  return inside(a, b) || inside(b, a);
}

function realpathOrNull(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
}

export function buildLock(skills) {
  const lockSkills = {};
  for (const name of [...skills.keys()].sort(byCodeUnit)) {
    const entry = {};
    for (const rel of [...skills.get(name).keys()].sort(byCodeUnit)) entry[rel] = sha256(skills.get(name).get(rel));
    lockSkills[name] = entry;
  }
  const lock = { version: LOCK_VERSION, source: SOURCE_REL, skills: lockSkills };
  return `${JSON.stringify(lock, null, 2)}\n`;
}

// ---------------------------------------------------------------------------
// Destino
// ---------------------------------------------------------------------------

/** .claude y .claude/skills deben ser carpetas reales (nunca enlaces ni junctions). */
function destProblem(root) {
  for (const rel of ['.claude', DEST_REL]) {
    const st = lstatOrNull(path.join(root, ...rel.split('/')));
    if (!st) continue;
    if (st.isSymbolicLink()) return `${rel} es un enlace simbolico o junction; debe ser una carpeta real`;
    if (!st.isDirectory()) return `${rel} existe pero no es una carpeta`;
  }
  return null;
}

function readOldLockSkills(destDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(destDir, LOCK_NAME), 'utf8'));
    if (parsed && typeof parsed.skills === 'object' && parsed.skills) return new Set(Object.keys(parsed.skills));
  } catch {
    // Sin lock o lock ilegible: solo se borran carpetas con SKILL.md.
  }
  return new Set();
}

/**
 * Carpetas de destino que ya no estan en la fuente.
 * Solo son candidatas a borrar las que figuran en el lock anterior, contienen
 * SKILL.md o solo difieren en mayusculas de una skill de la fuente (en Windows
 * y macOS son la misma carpeta, y en Linux chocarian al clonar en ellos).
 */
function findObsolete(destDir, skills) {
  const obsolete = [];
  const unknown = [];
  if (!lstatOrNull(destDir)) return { obsolete, unknown };
  const oldLock = readOldLockSkills(destDir);
  const lowerSkills = new Set([...skills.keys()].map((n) => n.toLowerCase()));
  const entries = fs.readdirSync(destDir, { withFileTypes: true }).sort((a, b) => byCodeUnit(a.name, b.name));
  for (const ent of entries) {
    if (ent.name.startsWith('.') || skills.has(ent.name)) continue;
    const full = path.join(destDir, ent.name);
    const managed = oldLock.has(ent.name) || lowerSkills.has(ent.name.toLowerCase());
    if (ent.isDirectory()) {
      if (managed || lstatOrNull(path.join(full, 'SKILL.md'))?.isFile()) obsolete.push(ent.name);
      else unknown.push(ent.name);
    } else if (ent.isSymbolicLink()) {
      if (managed) obsolete.push(ent.name);
      else unknown.push(ent.name);
    }
  }
  return { obsolete, unknown };
}

/** Lista archivos y carpetas reales bajo dir; los enlaces cuentan como "otros". */
function walkDest(dir) {
  const files = new Map(); // rel -> ruta absoluta
  const others = []; // rel de enlaces u objetos raros
  const walk = (d, relBase) => {
    const entries = fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => byCodeUnit(a.name, b.name));
    for (const ent of entries) {
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) walk(full, rel);
      else if (ent.isFile()) files.set(rel, full);
      else others.push(rel);
    }
  };
  walk(dir, '');
  return { files, others };
}

function expectedDirsOf(files) {
  const dirs = new Set();
  for (const rel of files.keys()) {
    const parts = rel.split('/');
    for (let k = 1; k < parts.length; k++) dirs.add(parts.slice(0, k).join('/'));
  }
  return dirs;
}

/** Borra dentro de la skill espejada todo lo que no corresponde a la fuente. */
function pruneSkillDir(skillDir, files) {
  const dirs = expectedDirsOf(files);
  let removed = 0;
  const walk = (d, relBase) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      const full = path.join(d, ent.name);
      if (ent.isDirectory() && dirs.has(rel)) {
        walk(full, rel);
      } else if (!(ent.isFile() && files.has(rel))) {
        removeEntry(full);
        removed++;
      }
    }
  };
  walk(skillDir, '');
  return removed;
}

/** POSIX: copia el bit de ejecucion de la fuente. En Windows no existe. Devuelve true si cambio. */
function syncExecBit(target, exec) {
  if (IS_WINDOWS) return false;
  const mode = fs.statSync(target).mode & 0o7777;
  const want = exec ? mode | ((mode & 0o444) >> 2) : mode & ~0o111;
  if (want === mode) return false;
  fs.chmodSync(target, want);
  return true;
}

function syncSkill(destDir, name, files, execs) {
  const skillDir = path.join(destDir, name);
  const st = lstatOrNull(skillDir);
  if (st && !(st.isDirectory() && !st.isSymbolicLink())) removeEntry(skillDir);
  fs.mkdirSync(skillDir, { recursive: true });

  const removed = pruneSkillDir(skillDir, files);
  let written = 0;
  for (const [rel, buf] of files) {
    const target = path.join(skillDir, ...rel.split('/'));
    const cur = lstatOrNull(target);
    const same = cur?.isFile() && cur.size === buf.length && fs.readFileSync(target).equals(buf);
    if (!same) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      // Borrar antes de escribir: writeFileSync falla (EPERM) sobre un archivo
      // de solo lectura y seguiria un enlace.
      replaceFile(target, buf, cur);
    }
    if (syncExecBit(target, execs.has(rel)) || !same) written++;
  }
  return { written, removed };
}

// ---------------------------------------------------------------------------
// Modos
// ---------------------------------------------------------------------------

function runSync(root, skills, execs, out) {
  const destDir = path.join(root, ...DEST_REL.split('/'));
  const problem = destProblem(root);
  if (problem) throw new FatalError(`${problem}. No se escribio nada.`);

  // Primero se borran las skills obsoletas: en sistemas sin distincion de
  // mayusculas, "Foo" obsoleta y "foo" nueva son la misma carpeta.
  const { obsolete, unknown } = findObsolete(destDir, skills);
  fs.mkdirSync(destDir, { recursive: true });
  for (const name of obsolete) {
    removeEntry(path.join(destDir, name));
    out.log(`${TAG} ${name}: eliminada (ya no existe en ${SOURCE_REL})`);
  }
  for (const name of unknown) {
    out.warn(`${TAG} aviso: se conserva ${DEST_REL}/${name} (no figura en el lock ni contiene SKILL.md)`);
  }

  let totalWritten = 0;
  let totalRemoved = 0;
  for (const name of [...skills.keys()].sort(byCodeUnit)) {
    const files = skills.get(name);
    const { written, removed } = syncSkill(destDir, name, files, execs.get(name) ?? new Set());
    totalWritten += written;
    totalRemoved += removed;
    const detail = written || removed ? `${written} escritos, ${removed} eliminados` : 'sin cambios';
    out.log(`${TAG} ${name}: ${files.size} archivos (${detail})`);
  }

  // El lock se escribe al final: si algo falla antes, --check lo detecta.
  const lockPath = path.join(destDir, LOCK_NAME);
  const lockText = buildLock(skills);
  const lockSt = lstatOrNull(lockPath);
  let lockChanged = true;
  if (lockSt?.isFile()) lockChanged = fs.readFileSync(lockPath, 'utf8') !== lockText;
  if (lockChanged) replaceFile(lockPath, lockText, lockSt);

  out.log(
    `${TAG} ${skills.size} skills en ${DEST_REL}: ${totalWritten} archivos escritos, ` +
      `${totalRemoved} eliminados, ${obsolete.length} skills eliminadas, ` +
      `lock ${lockChanged ? 'actualizado' : 'sin cambios'}`,
  );
  return 0;
}

function runCheck(root, skills, out) {
  const destDir = path.join(root, ...DEST_REL.split('/'));
  const diffs = [];
  const problem = destProblem(root);
  if (problem) {
    diffs.push(problem);
  } else {
    for (const name of [...skills.keys()].sort(byCodeUnit)) {
      const skillDir = path.join(destDir, name);
      const st = lstatOrNull(skillDir);
      if (!st || st.isSymbolicLink() || !st.isDirectory()) {
        diffs.push(`skill faltante: ${DEST_REL}/${name}`);
        continue;
      }
      const expected = skills.get(name);
      const actual = walkDest(skillDir);
      for (const [rel, buf] of expected) {
        const full = actual.files.get(rel);
        if (!full) diffs.push(`archivo faltante: ${DEST_REL}/${name}/${rel}`);
        else if (!fs.readFileSync(full).equals(buf)) diffs.push(`archivo distinto: ${DEST_REL}/${name}/${rel}`);
      }
      for (const rel of actual.files.keys()) {
        const base = rel.slice(rel.lastIndexOf('/') + 1);
        if (!expected.has(rel) && !OS_JUNK.has(base)) diffs.push(`archivo sobrante: ${DEST_REL}/${name}/${rel}`);
      }
      for (const rel of actual.others) diffs.push(`no es un archivo regular: ${DEST_REL}/${name}/${rel}`);
    }

    const { obsolete, unknown } = findObsolete(destDir, skills);
    for (const name of obsolete) diffs.push(`skill sobrante: ${DEST_REL}/${name}`);
    for (const name of unknown) {
      out.warn(`${TAG} aviso: ${DEST_REL}/${name} no figura en el lock ni contiene SKILL.md; se ignora`);
    }

    const lockPath = path.join(destDir, LOCK_NAME);
    const lockSt = lstatOrNull(lockPath);
    if (!lockSt?.isFile()) diffs.push(`lock desactualizado: falta ${DEST_REL}/${LOCK_NAME}`);
    else if (fs.readFileSync(lockPath, 'utf8') !== buildLock(skills)) {
      diffs.push(`lock desactualizado: ${DEST_REL}/${LOCK_NAME}`);
    }
  }

  if (diffs.length === 0) {
    out.log(`${TAG} espejo al dia: ${skills.size} skills de ${SOURCE_REL} coinciden con ${DEST_REL}`);
    return 0;
  }
  out.error(`${TAG} ${DEST_REL} no coincide con ${SOURCE_REL} (${diffs.length} diferencias):`);
  for (const d of diffs) out.error(`  - ${d}`);
  out.error(`${TAG} Edita ${SOURCE_REL}/ y ejecuta: ${SYNC_HINT}`);
  return 1;
}

function parseArgs(argv) {
  const opts = { check: false, root: DEFAULT_ROOT, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--check') opts.check = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--root' || a.startsWith('--root=')) {
      const v = a === '--root' ? argv[++i] : a.slice('--root='.length);
      if (!v || (a === '--root' && v.startsWith('-'))) throw new UsageError('--root requiere una ruta');
      opts.root = path.resolve(v);
    } else throw new UsageError(`argumento desconocido: ${a}`);
  }
  return opts;
}

/** Punto de entrada reutilizable. Devuelve el codigo de salida. */
export function run(argv, out = console) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    out.error(`${TAG} ${err.message}`);
    out.error('Uso: node .orchestrator/scripts/sync-skills.mjs [--check] [--root <ruta>]');
    return 2;
  }
  if (opts.help) {
    out.log('Uso: node .orchestrator/scripts/sync-skills.mjs [--check] [--root <ruta>]');
    out.log(`Copia ${SOURCE_REL}/ a ${DEST_REL}/ y escribe ${DEST_REL}/${LOCK_NAME}.`);
    return 0;
  }

  const root = opts.root;
  // Solo la sincronizacion se salta fuera de Git (prepare en un tarball, etc.).
  // --check es de solo lectura y en CI debe fallar, nunca pasar en silencio.
  // .git puede ser carpeta (clon) o archivo (worktree, submodulo).
  if (!opts.check && !lstatOrNull(path.join(root, '.git'))) {
    out.warn(`${TAG} aviso: ${root} no es un repositorio Git; no se hace nada.`);
    return 0;
  }

  try {
    const sourceDir = path.join(root, ...SOURCE_REL.split('/'));
    const destDir = path.join(root, ...DEST_REL.split('/'));
    const realSource = realpathOrNull(sourceDir);
    const realDest = realpathOrNull(destDir);
    if (realSource && realDest && overlaps(realSource, realDest)) {
      throw new FatalError(`${SOURCE_REL} y ${DEST_REL} apuntan a la misma carpeta o una contiene a la otra. No se escribio nada.`);
    }
    const { skills, execs, errors, warnings } = readSource(sourceDir);
    for (const w of warnings) out.warn(`${TAG} aviso: ${w}`);
    if (errors.length) {
      out.error(`${TAG} skills invalidas en ${SOURCE_REL} (no se escribio nada):`);
      for (const e of errors) out.error(`  - ${e}`);
      out.error(
        `${TAG} Cada skill necesita una carpeta en minusculas-con-guiones, SKILL.md con frontmatter ` +
          '"name" igual a su carpeta y "description" no vacia, y nombres de archivo ASCII portables.',
      );
      return 1;
    }
    return opts.check ? runCheck(root, skills, out) : runSync(root, skills, execs, out);
  } catch (err) {
    out.error(`${TAG} error: ${err instanceof FatalError ? err.message : err.stack || err.message}`);
    return 1;
  }
}

function isMain() {
  // import.meta.main existe desde Node 24.2; antes se comparan rutas reales.
  if (typeof import.meta.main === 'boolean') return import.meta.main;
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(SCRIPT_PATH);
  } catch {
    return false;
  }
}

if (isMain()) {
  process.exitCode = run(process.argv.slice(2));
}
