// Motor de reglas del guardrail: funciones puras sobre contenido, rutas y
// comandos. Las usan los tres modos (hook claude, hook gemini y --audit).

import { posix } from 'node:path';

import { matchGlob } from '../glob.mjs';
import { literalChains, scanJs } from './js-scan.mjs';
import { normalizeForScan, wordForms } from './normalize.mjs';
import { destructiveFindings, looksLikeWrite, strictParts, writeCmdletIn } from './shell.mjs';
import { CASE_INSENSITIVE_FS, pathMatches } from './target.mjs';

export const RULE_NAMES = {
  R0: 'Ruta no canónica',
  R1: 'Jerga en textos de interfaz',
  R2: 'Gmail prohibido',
  R3: 'Secretos',
  R4: 'Operación destructiva',
  R5: 'Dominio de escritura',
  R6: 'Estado y configuración protegidos',
  R7: 'Autorización humana (HITL)',
  R8: 'Agente de solo lectura',
};

export function violation(rule, reason, fix, line = null) {
  return { rule, reason, fix, line };
}

/** "R5 Dominio de escritura: <motivo> Cómo hacerlo bien: <arreglo>" */
export function formatViolation(v) {
  const reason = /[.!?]$/.test(v.reason) ? v.reason : `${v.reason}.`;
  return `${v.rule} ${RULE_NAMES[v.rule] || ''}: ${reason} Cómo hacerlo bien: ${v.fix}`;
}

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------

function lineIndex(text) {
  const starts = [0];
  for (let k = 0; k < text.length; k++) if (text.charCodeAt(k) === 10) starts.push(k + 1);
  return (offset) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
}

/** Muestra el principio de un secreto sin revelarlo. */
export function mask(value) {
  const s = String(value);
  return s.length <= 6 ? '***' : `${s.slice(0, 4)}…(${s.length} caracteres)`;
}

function snippet(s, max = 60) {
  const one = String(s).replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

function extOf(rel) {
  const e = posix.extname(rel || '').toLowerCase();
  return e;
}

/** Candidatos -> exento si TODOS coinciden (y hay al menos uno). */
export function allMatch(candidates, patterns, ci = CASE_INSENSITIVE_FS) {
  return candidates.length > 0 && candidates.every((c) => pathMatches(c.rel, patterns, ci));
}

/** Candidatos -> aplica si ALGUNO coincide. */
export function anyMatch(candidates, patterns, ci = CASE_INSENSITIVE_FS) {
  return candidates.some((c) => pathMatches(c.rel, patterns, ci));
}

// ---------------------------------------------------------------------------
// R1 Jerga
// ---------------------------------------------------------------------------

/**
 * Términos prohibidos en un texto. Se busca en el texto normalizado (NFKC,
 * sin invisibles, homoglifos plegados) y, si no hay nada, en la variante sin
 * guiones entre letras ("Web-hook").
 */
export function jargonIn(value, cfg) {
  let v = String(value);
  for (const phrase of cfg.R1.allowPhrases) v = v.split(phrase).join(' ');
  for (const form of wordForms(v)) {
    const hits = [];
    cfg.R1.re.lastIndex = 0;
    let m;
    while ((m = cfg.R1.re.exec(form))) hits.push(m[0]);
    if (hits.length) return hits;
  }
  return [];
}

function r1Violations(content, rel, cfg) {
  const out = [];
  const fix = 'Usa el vocabulario oficial (Protocolos, Cola de Autorización, Motor Rápido, Vincular cuenta...). Si es un nombre propio legal exacto, decláralo en R1.allow_phrases de guard.config.json (lo cambia una persona).';
  const ext = extOf(rel);
  const isCode = cfg.R1.codeExt.includes(ext);
  if (isCode) {
    const { literals, code } = scanJs(content);
    const check = (text, line) => {
      const hits = jargonIn(text, cfg);
      if (hits.length) out.push(violation('R1', `el texto "${snippet(text)}" contiene el término prohibido "${hits[0]}"`, fix, line));
      return hits.length > 0;
    };
    for (const lit of literals) {
      if (lit.isKey) continue;
      // `To${'ke'}n`: también las partes de la plantilla unidas.
      if (!check(lit.value, lit.line) && lit.joined !== undefined && lit.joined !== lit.value) check(lit.joined, lit.line);
    }
    // 'Tu To' + 'ken'
    for (const ch of literalChains(literals, code)) check(ch.value, ch.line);
    if (ext === '.tsx' || ext === '.jsx') {
      // Texto JSX entre etiquetas: <p>Tu API</p>
      const lineOf = lineIndex(code);
      const re = />([^<>{}]*\p{L}[^<>{}]*)</gu;
      let m;
      while ((m = re.exec(code))) check(m[1], lineOf(m.index));
    }
  } else {
    const lines = String(content).split('\n');
    lines.forEach((ln, k) => {
      const hits = jargonIn(ln, cfg);
      if (hits.length) out.push(violation('R1', `el texto "${snippet(ln)}" contiene el término prohibido "${hits[0]}"`, fix, k + 1));
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// R2 Gmail
// ---------------------------------------------------------------------------

/**
 * Busca cada patrón en el texto tal cual y en su forma normalizada
 * (literales concatenados unidos, %2F, \u002e, barras invertidas, NFKC...).
 * Llama a onMatch(pattern, matchedText, line) una vez por coincidencia
 * (sin repetir la misma en las dos formas).
 */
function scanPatterns(content, patterns, onMatch) {
  const text = String(content);
  const lineOf = lineIndex(text);
  const seen = new Set();
  const forms = [{ text, map: null }];
  const norm = normalizeForScan(text);
  if (norm.text !== text) forms.push(norm);
  for (const form of forms) {
    for (const p of patterns) {
      p.re.lastIndex = 0;
      let m;
      while ((m = p.re.exec(form.text))) {
        if (m[0] === '') {
          p.re.lastIndex++;
          continue;
        }
        const at = form.map ? form.map[m.index] : m.index;
        const line = lineOf(at);
        const key = `${p.label}\u0000${line}`;
        if (form.map && seen.has(key)) continue;
        seen.add(key);
        onMatch(p, m[0], line);
      }
    }
  }
}

export function r2Violations(content, cfg) {
  const out = [];
  const lines = new Set();
  scanPatterns(content, cfg.R2.patterns, (p, found, line) => {
    // Los patrones se solapan (el scope completo también casa con "auth/<gmail>" y con "<gmail>.<permiso>"): uno por línea.
    if (lines.has(line)) return;
    lines.add(line);
    out.push(violation('R2', `aparece "${snippet(found)}" (${p.label}); Command Wall no pide ningún permiso de Gmail`, 'Usa solo calendar.events, calendar.readonly y tasks (constitución, regla 3). Si documentas la prohibición, hazlo en docs/**.', line));
  });
  return out;
}

// ---------------------------------------------------------------------------
// R3 Secretos
// ---------------------------------------------------------------------------

function decodeJwtPayload(token) {
  try {
    const part = token.split('.')[1];
    return Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
  } catch {
    return '';
  }
}

export function r3NameViolations(content, cfg) {
  const out = [];
  const text = String(content);
  const lineOf = lineIndex(text);
  cfg.R3.publicRe.lastIndex = 0;
  let m;
  while ((m = cfg.R3.publicRe.exec(text))) {
    // Sin distinguir mayúsculas: el prefijo en minúsculas también cuenta.
    const name = m[0];
    const upper = name.toUpperCase();
    if (cfg.R3.publicAllow.has(upper)) continue;
    if (!cfg.R3.publicWords.some((w) => upper.includes(w))) continue;
    out.push(violation('R3', `la variable ${name} expondría un secreto al navegador (todo NEXT_PUBLIC_* acaba en el bundle público)`, 'Quita el prefijo NEXT_PUBLIC_ y lee el valor solo en el servidor (Worker). Solo se permiten NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, NEXT_PUBLIC_VAPID_PUBLIC_KEY y NEXT_PUBLIC_TURNSTILE_SITE_KEY.', lineOf(m.index)));
  }
  return out;
}

export function r3PatternViolations(content, cfg) {
  const out = [];
  scanPatterns(content, cfg.R3.patterns, (p, val, line) => {
    if (cfg.R3.allowValues.has(val)) return;
    if (p.requireMixed && !(/[0-9]/.test(val) && /[A-Z]/.test(val) && /[a-z]/.test(val.replace(/^sk-/, '')))) return;
    if (p.jwtClaim && !decodeJwtPayload(val).includes(p.jwtClaim)) return;
    out.push(violation('R3', `parece una ${p.label} real (${mask(val)})`, 'Nunca pongas secretos en el repo (es público): guárdalo en .env.local/.dev.vars (local) o con wrangler secret put, y léelo por variable de entorno. En pruebas, construye la cadena en tiempo de ejecución.', line));
  });
  return out;
}

export function isEnvFile(rel, cfg, ci = CASE_INSENSITIVE_FS) {
  if (!rel) return false;
  const base = posix.basename(rel);
  const b = ci ? base.toLowerCase() : base;
  const allowed = cfg.R3.envFileAllowed.some((a) => (ci ? a.toLowerCase() : a) === b);
  if (allowed) return false;
  return cfg.R3.envFileNames.some((pat) => matchGlob(b, ci ? pat.toLowerCase() : pat));
}

export function isEnvExample(rel, cfg, ci = CASE_INSENSITIVE_FS) {
  if (!rel) return false;
  const base = posix.basename(rel);
  return ci ? base.toLowerCase() === cfg.R3.envExample.toLowerCase() : base === cfg.R3.envExample;
}

export function r3EnvExampleViolations(content, cfg) {
  const out = [];
  String(content).split('\n').forEach((ln, k) => {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(ln.replace(/\r$/, ''));
    if (!m) return;
    const name = m[1];
    let value = m[2].trim();
    if (value.startsWith('#')) value = '';
    else value = value.replace(/\s+#.*$/, '').trim();
    if (/^(""|'')$/.test(value)) value = '';
    if (value === '') return;
    if (cfg.R3.envExampleAllowedPrefixes.some((p) => name.startsWith(p))) return;
    if (cfg.R3.envExampleAllowedNames.has(name)) return;
    out.push(violation('R3', `${name} tiene un valor en .env.example; ese archivo solo lleva nombres`, 'Deja la variable vacía (NOMBRE=) y pon el valor en .env.local o .dev.vars, que no se versionan. Solo las FEATURE_* (y la lista blanca de guard.config.json) llevan valor.', k + 1));
  });
  return out;
}

// ---------------------------------------------------------------------------
// R7 HITL
// ---------------------------------------------------------------------------

/** true si el especificador (o texto) apunta al módulo de escritura de Google. */
function pointsToWriteModule(spec, dir, frag) {
  const s = String(spec).replace(/\\/g, '/').toLowerCase();
  if (!s.includes('/') && !s.includes('write')) return false;
  const forms = [s, posix.normalize(s)];
  if (s.startsWith('.')) forms.push(posix.normalize(posix.join(dir, s)));
  return forms.some((f) => f.includes(frag));
}

export function r7Violations(content, rel, cfg) {
  const out = [];
  const { code, literals } = scanJs(content);
  const lineOf = lineIndex(code);
  const frag = cfg.R7.fragment.toLowerCase();
  const dir = posix.dirname((rel || '').toLowerCase());
  const specs = [];
  const res = [
    /\b(?:from|import)\s*(['"])([^'"\n]+)\1/g,
    /\b(?:require|import)\s*\(\s*(['"`])([^'"`\n]+)\1/g,
  ];
  for (const re of res) {
    let m;
    while ((m = re.exec(code))) specs.push({ spec: m[2], line: lineOf(m.index) });
  }
  const seen = new Set();
  const fix = 'Los adaptadores de escritura de Google solo se importan desde src/server/hitl/ (constitución, regla 1). Llama a la puerta claim_approved_action a través del módulo HITL en lugar de importar el adaptador.';
  for (const { spec, line } of specs) {
    if (pointsToWriteModule(spec, dir, frag)) {
      seen.add(line);
      out.push(violation('R7', `importa "${spec}" fuera de src/server/hitl/`, fix, line));
    }
  }
  // Cualquier literal, plantilla (`${'write'}`) o concatenación que nombre el módulo.
  const texts = [];
  for (const lit of literals) {
    texts.push({ value: lit.value, line: lit.line });
    if (lit.joined !== undefined && lit.joined !== lit.value) texts.push({ value: lit.joined, line: lit.line });
  }
  for (const ch of literalChains(literals, code)) texts.push(ch);
  for (const t of texts) {
    if (seen.has(t.line)) continue;
    if (pointsToWriteModule(t.value, dir, frag)) {
      seen.add(t.line);
      out.push(violation('R7', `menciona el módulo "${snippet(t.value)}" fuera de src/server/hitl/`, fix, t.line));
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// R4 en contenido (migraciones SQL, scripts npm, hooks de Git y workflows)
// ---------------------------------------------------------------------------

// SQL sin comentarios de línea (--) ni de bloque, respetando literales '...'.
// Conserva los saltos de línea para que los números de línea sigan valiendo.
export function stripSqlComments(sql) {
  let out = '';
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    if (ch === "'") {
      let j = i + 1;
      while (j < n && !(sql[j] === "'" && sql[j + 1] !== "'")) j += sql[j] === "'" ? 2 : 1;
      out += sql.slice(i, j + 1);
      i = j + 1;
    } else if (ch === '-' && sql[i + 1] === '-') {
      while (i < n && sql[i] !== '\n') {
        out += ' ';
        i++;
      }
    } else if (ch === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      out += sql.slice(i, stop).replace(/[^\n]/g, ' ');
      i = stop;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

function r4Sql(content) {
  const out = [];
  const text = stripSqlComments(content);
  const lineOf = lineIndex(text);
  const checks = [
    { re: /\bdrop\s+(table|schema|database)\b/gi, what: (m) => `DROP ${m[1].toUpperCase()}`, fix: 'Cambia el esquema con migraciones que no borren tablas (alter table ... add column, etc.).' },
    { re: /\btruncate\s+(?!on\b)(?:table\s+)?(?:only\s+)?["A-Za-z_]/gi, what: () => 'TRUNCATE', fix: 'Borra filas concretas con DELETE ... WHERE; en pruebas, usa datos únicos por ejecución.' },
  ];
  for (const c of checks) {
    let m;
    while ((m = c.re.exec(text))) out.push(violation('R4', `la migración contiene ${c.what(m)}`, c.fix, lineOf(m.index)));
  }
  return out;
}

function r4Commands(rel, content) {
  const out = [];
  if (posix.basename(rel) === 'package.json') {
    let pkg;
    try {
      pkg = JSON.parse(content);
    } catch {
      return out;
    }
    const lines = content.split('\n');
    for (const [name, cmd] of Object.entries(pkg?.scripts || {})) {
      if (typeof cmd !== 'string') continue;
      const idx = lines.findIndex((l) => l.includes(JSON.stringify(name) + ':') || l.includes(JSON.stringify(name) + ' :'));
      for (const f of destructiveFindings(cmd)) {
        out.push(violation('R4', `el script npm "${name}" contiene ${f.what}`, f.fix, idx === -1 ? 1 : idx + 1));
      }
    }
    return out;
  }
  content.split('\n').forEach((ln, k) => {
    if (/^\s*#/.test(ln)) return;
    for (const f of destructiveFindings(ln)) out.push(violation('R4', `contiene ${f.what}`, f.fix, k + 1));
  });
  return out;
}

/** R4 sobre el contenido de un archivo según su ruta (vacío si no aplica). */
export function r4ContentViolations(content, rel, cfg, ci = CASE_INSENSITIVE_FS) {
  if (!rel || pathMatches(rel, cfg.R4.skipPaths, ci)) return [];
  const out = [];
  if (cfg.R4.sqlExt.includes(extOf(rel))) out.push(...r4Sql(String(content)));
  if (pathMatches(rel, cfg.R4.commandPaths, ci)) out.push(...r4Commands(rel, String(content)));
  return out;
}

// ---------------------------------------------------------------------------
// Contenido completo de un archivo (hooks y --audit)
// ---------------------------------------------------------------------------

/**
 * Reglas de contenido para un archivo cuyos candidatos de ruta se conocen.
 * opts.secretsOnly: solo R2 y R3 (para valores sueltos de gemini).
 */
export function contentViolations(content, candidates, cfg, opts = {}) {
  const ci = opts.ci ?? CASE_INSENSITIVE_FS;
  const out = [];
  const rel = candidates[0]?.rel ?? null;
  if (!allMatch(candidates, cfg.R2.exempt, ci)) out.push(...r2Violations(content, cfg));
  if (!allMatch(candidates, cfg.R3.namesExempt, ci)) out.push(...r3NameViolations(content, cfg));
  if (!allMatch(candidates, cfg.R3.patternsExempt, ci)) out.push(...r3PatternViolations(content, cfg));
  if (opts.secretsOnly || rel === null) return out;
  if (candidates.some((c) => isEnvExample(c.rel, cfg, ci))) out.push(...r3EnvExampleViolations(content, cfg));
  const r1Cand = candidates.find((c) => pathMatches(c.rel, cfg.R1.paths, ci));
  if (r1Cand) out.push(...r1Violations(content, r1Cand.rel, cfg));
  const r7Cand = candidates.find(
    (c) => pathMatches(c.rel, cfg.R7.paths, ci) && !pathMatches(c.rel, cfg.R7.allowedImporters, ci) && cfg.R7.codeExt.includes(extOf(c.rel)),
  );
  if (r7Cand) out.push(...r7Violations(content, r7Cand.rel, cfg));
  const r4Cand = candidates.find((c) => !pathMatches(c.rel, cfg.R4.skipPaths, ci));
  if (r4Cand) out.push(...r4ContentViolations(content, r4Cand.rel, cfg, ci));
  return out;
}

/** Violaciones de `after` que no estaban ya en `before` (para ediciones parciales). */
export function introducedViolations(before, after) {
  const key = (v) => `${v.rule}\u0000${v.reason}`;
  const counts = new Map();
  for (const v of before) counts.set(key(v), (counts.get(key(v)) || 0) + 1);
  const out = [];
  for (const v of after) {
    const k = key(v);
    const c = counts.get(k) || 0;
    if (c > 0) counts.set(k, c - 1);
    else out.push(v);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Rutas (solo hooks): R0, R3(c), R5, R6
// ---------------------------------------------------------------------------

/**
 * @param target  resultado de resolveTarget
 * @param ctx     { cfg, mode, agentContext, ticket, ticketError, strict, ci }
 */
export function pathViolations(target, ctx) {
  const { cfg } = ctx;
  const ci = ctx.ci ?? CASE_INSENSITIVE_FS;
  const out = [];
  for (const p of target.problems) {
    out.push(violation('R0', `la ruta de destino ${p}`, 'Escribe con la ruta absoluta canónica del archivo dentro del repo, con un solo tipo de barra y sin "..".'));
  }
  const cands = target.candidates;
  const absBase = target.abs ? target.abs.replace(/\\/g, '/') : '';
  if (isEnvFile(absBase, cfg, ci) || cands.some((c) => isEnvFile(c.rel, cfg, ci))) {
    out.push(violation('R3', `escribir en ${posix.basename(absBase)} está prohibido para agentes (contiene secretos)`, 'Los secretos los pone una persona desde su gestor de contraseñas (npm run setup:machine -- --import-env). Para documentar una variable nueva, añade su NOMBRE vacío en .env.example.'));
  }

  // R6
  for (const e of cfg.R6.always) {
    if (anyMatch(cands, [e.pattern], ci)) out.push(violation('R6', `${e.pattern} no se edita a mano`, e.fix));
  }
  if (ctx.agentContext) {
    for (const e of cfg.R6.agentOnly) {
      if (anyMatch(cands, [e.pattern], ci)) out.push(violation('R6', `${e.pattern} está protegido frente a agentes`, e.fix));
    }
  }

  // R5
  if (ctx.mode === 'gemini') {
    const outside = cands.filter((c) => !pathMatches(c.rel, cfg.R5.geminiDomain, ci));
    if (outside.length) {
      out.push(violation('R5', `${outside[0].rel} está fuera del dominio de Gemini (${cfg.R5.geminiDomain.join(', ')})`, 'Gemini solo escribe contratos y documentación. Para cambiar código, crea o actualiza un ticket y despáchalo a Claude con dispatch_to_claude.'));
    }
  } else if (ctx.mode === 'claude') {
    if (ctx.ticketError) {
      out.push(violation('R5', ctx.ticketError, 'Comprueba que la definición del ticket existe en .orchestrator/contracts/tickets/*.json en esta rama; si falta, devuélvelo al arquitecto.'));
    } else if (ctx.ticket) {
      const foreign = cands.find((c) => c.foreign);
      if (foreign) {
        out.push(violation('R5', `${foreign.rel} pertenece a otro árbol de trabajo del repo, no al del ticket ${ctx.ticket.id}`, `Escribe solo dentro del worktree del ticket ${ctx.ticket.id}.`));
      } else {
        const bad = cands.find((c) => !pathMatches(c.rel, ctx.ticket.allowed, ci));
        if (bad) {
          out.push(violation('R5', `${bad.rel} no está en los allowed_files del ticket ${ctx.ticket.id} (${ctx.ticket.allowed.join(', ')})`, 'Toca solo los archivos de tu ticket. Si de verdad hace falta otro archivo, publica un handoff pidiendo al arquitecto que amplíe allowed_files.'));
        }
      }
    } else if (ctx.strict) {
      out.push(violation('R5', 'VEKTOR_STRICT=1 y no hay ticket activo (ni rama feat/<ID> o arch/<ID> ni VEKTOR_TICKET)', 'Trabaja en la rama o el worktree del ticket, o reclama uno con claim_ticket antes de escribir.'));
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Comandos: R4, R6/R3(c) heurístico, R8
// ---------------------------------------------------------------------------

function literalPrefix(pattern) {
  const idx = pattern.search(/[*?{]/);
  return (idx === -1 ? pattern : pattern.slice(0, idx)).replace(/\/$/, '');
}

const ENV_MENTION = /(?:^|[\s'"=/\\:;(>,])(\.(?:env|dev\.vars)(?:\.[A-Za-z0-9_.-]+)?)(?=$|[\s'";|&)>,])/gi;
const BOUNDARY_BEFORE = /[\s/'"=:;(>,@`|&]/;
const BOUNDARY_AFTER = /[\s/'";|&)>,]/;

/** true si `norm` (minúsculas, '/') menciona `word` como componente de ruta. */
function mentionsWord(norm, word) {
  let from = 0;
  for (;;) {
    const k = norm.indexOf(word, from);
    if (k === -1) return false;
    const before = k === 0 ? undefined : norm[k - 1];
    const after = norm[k + word.length];
    if ((before === undefined || BOUNDARY_BEFORE.test(before)) && (after === undefined || BOUNDARY_AFTER.test(after))) return true;
    from = k + 1;
  }
}

/**
 * ¿El comando menciona la ruta protegida? Vale la ruta completa o, para
 * cubrir `cd .orchestrator && echo {} > board.json`, el último componente
 * junto con todos los directorios de la ruta.
 */
function mentionsPath(norm, pattern) {
  const lit = literalPrefix(pattern).toLowerCase();
  if (!lit) return false;
  const segs = lit.split('/');
  if (mentionsWord(norm, lit)) return true;
  if (segs.length < 2) return false;
  return segs.every((s) => mentionsWord(norm, s));
}

export function commandViolations(command, ctx) {
  const { cfg } = ctx;
  const out = [];
  const text = String(command);
  // R2 sin exenciones en comandos; R3(b) para no filtrar claves a registros y transcripciones.
  for (const v of r2Violations(text, cfg)) out.push({ ...v, line: null });
  for (const v of r3PatternViolations(text, cfg)) out.push({ ...v, line: null });
  for (const f of destructiveFindings(text, { scripting: true })) {
    out.push(violation('R4', `el comando contiene ${f.what}`, f.fix));
  }

  if (looksLikeWrite(text)) {
    // Forma normalizada: une '.orchestrator/bo' + 'ard.json', %2F, '\' -> '/'.
    const normText = normalizeForScan(text).text;
    const norms = [text.replace(/\\/g, '/').toLowerCase(), normText.toLowerCase()];
    const lists = [...cfg.R6.always, ...(ctx.agentContext ? cfg.R6.agentOnly : [])];
    for (const e of lists) {
      if (norms.some((n) => mentionsPath(n, e.pattern))) out.push(violation('R6', `el comando parece escribir en ${e.pattern}`, e.fix));
    }
    for (const t of [text, normText]) {
      ENV_MENTION.lastIndex = 0;
      let m;
      let hit = null;
      while ((m = ENV_MENTION.exec(t))) {
        const name = m[1];
        if (cfg.R3.envFileAllowed.some((a) => a.toLowerCase() === name.toLowerCase())) continue;
        hit = name;
        break;
      }
      if (hit) {
        out.push(violation('R3', `el comando parece escribir en ${hit} (archivo de secretos)`, 'Los secretos los pone una persona (npm run setup:machine -- --import-env). Documenta variables nuevas en .env.example sin valor.'));
        break;
      }
    }
  }

  if (ctx.readOnlyAgent) out.push(...readOnlyCommandViolations(text, ctx));
  return out;
}

export function readOnlyCommandViolations(command, ctx) {
  const { cfg } = ctx;
  const out = [];
  const agent = ctx.agentType;
  const fix = `${agent} es de solo lectura: usa solo comandos de la lista blanca (npm test, npm run test|lint|typecheck|build, npx vitest run, npx tsc --noEmit, npx eslint, node --test, supabase test db, supabase db lint, git status|diff|log|show, ls, cat, rg, grep, Get-Content...) uno a uno, sin redirecciones. Para cambiar algo, devuelve el hallazgo en el handoff.`;
  const { parts, problems } = strictParts(command);
  for (const p of [...new Set(problems)]) out.push(violation('R8', `el comando usa ${p}`, fix));
  const cmdlet = writeCmdletIn(command);
  if (cmdlet) out.push(violation('R8', `el comando usa ${cmdlet}, que escribe archivos`, fix));
  if (parts.length === 0) out.push(violation('R8', 'comando vacío', fix));
  for (const part of parts) {
    const normPart = part.replace(/\s+/g, ' ').trim();
    if (!cfg.R8.allow.some((re) => re.test(normPart))) {
      out.push(violation('R8', `"${snippet(normPart, 80)}" no está en la lista blanca de solo lectura`, fix));
      continue;
    }
    const d = cfg.R8.deny.find((x) => x.re.test(normPart));
    if (d) out.push(violation('R8', `"${snippet(normPart, 80)}": ${d.why}`, fix));
  }
  return out;
}
