// Carga y valida guard.config.json. Sin valores por defecto ocultos: si el
// archivo falta o está mal formado, el guardrail falla cerrado.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { SCRIPT_REPO_ROOT } from '../paths.mjs';

export const DEFAULT_CONFIG_PATH = join(SCRIPT_REPO_ROOT, '.orchestrator', 'guard.config.json');

function compile(regex, flags, where) {
  try {
    return new RegExp(regex, flags);
  } catch (err) {
    throw new Error(`guard.config.json: expresión regular inválida en ${where}: ${err.message}`);
  }
}

function need(cond, msg) {
  if (!cond) throw new Error(`guard.config.json: ${msg}`);
}

const isStrList = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string');

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Lee, valida y precompila la configuración. Lanza Error con un mensaje claro. */
export function loadConfig(path = DEFAULT_CONFIG_PATH) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(`no se pudo leer la configuración del guardrail (${path}): ${err.message}`);
  }
  need(raw && raw.schema_version === 1, 'schema_version debe ser 1');
  need(raw.rules && typeof raw.rules === 'object', 'falta "rules"');
  need(isStrList(raw.guard_files), '"guard_files" debe ser una lista de patrones');
  const expand = (list) => (list || []).flatMap((p) => (p === '@guard_files' ? raw.guard_files : [p]));
  const r = raw.rules;
  for (const id of ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8']) need(r[id] && typeof r[id] === 'object', `falta la regla ${id}`);

  // R1
  need(isStrList(r.R1.paths) && isStrList(r.R1.terms) && isStrList(r.R1.allow_phrases) && isStrList(r.R1.code_extensions), 'R1 incompleta');
  const terms = [...r.R1.terms].sort((a, b) => b.length - a.length);
  // Las palabras de un término pueden ir juntas o separadas por espacio, '_' o
  // '-' (API Key, APIKey, api_key, api-key). Plural en -s o -es (Tokens, crones).
  const alt = terms.map((t) => t.split(/\s+/).map(escapeRe).join('[\\s_-]*') + '(?:e?s)?').join('|');
  const r1Re = compile(`(?<![\\p{L}\\p{M}])(?:${alt})(?![\\p{L}\\p{M}])`, 'giu', 'R1.terms');

  // R2
  need(Array.isArray(r.R2.patterns), 'R2.patterns debe ser una lista');
  const r2 = r.R2.patterns.map((p, k) => ({ label: String(p.label || p.regex), re: compile(p.regex, 'g' + (p.flags || '').replace('g', ''), `R2.patterns[${k}]`) }));

  // R3
  need(typeof r.R3.public_prefix === 'string' && isStrList(r.R3.public_secret_words) && isStrList(r.R3.public_name_allowlist), 'R3 (nombres públicos) incompleta');
  need(Array.isArray(r.R3.secret_patterns), 'R3.secret_patterns debe ser una lista');
  const r3patterns = r.R3.secret_patterns.map((p, k) => ({
    id: String(p.id),
    label: String(p.label || p.id),
    re: compile(p.regex, 'g' + (p.flags || '').replace('g', ''), `R3.secret_patterns[${k}]`),
    requireMixed: !!p.require_mixed,
    jwtClaim: p.jwt_claim ? String(p.jwt_claim) : null,
  }));
  // Sin distinguir mayúsculas: el prefijo en minúsculas se trata igual.
  const publicRe = compile(`(?<![A-Za-z0-9_])${escapeRe(r.R3.public_prefix)}[A-Za-z0-9_]+`, 'gi', 'R3.public_prefix');
  need(isStrList(r.R3.env_file_names) && isStrList(r.R3.env_file_allowed), 'R3 (archivos .env) incompleta');

  // R6
  const r6list = (list, name) => {
    need(Array.isArray(list), `R6.${name} debe ser una lista`);
    return list.map((e) => {
      need(e && typeof e.pattern === 'string' && typeof e.fix === 'string', `R6.${name}: cada entrada necesita pattern y fix`);
      return { pattern: e.pattern, fix: e.fix };
    });
  };

  // R8
  need(isStrList(r.R8.agent_types) && isStrList(r.R8.allow) && Array.isArray(r.R8.deny), 'R8 incompleta');

  return {
    path,
    budgetMs: { gemini: Number(raw.budget_ms?.gemini) || 1500, claude: Number(raw.budget_ms?.claude) || 4000 },
    maxInputBytes: Number(raw.max_input_bytes) || 2 * 1024 * 1024,
    guardFiles: raw.guard_files,
    R1: { paths: r.R1.paths, codeExt: r.R1.code_extensions.map((e) => e.toLowerCase()), re: r1Re, allowPhrases: r.R1.allow_phrases },
    R2: { patterns: r2, exempt: expand(r.R2.exempt_paths) },
    R3: {
      publicRe,
      publicWords: r.R3.public_secret_words.map((w) => w.toUpperCase()),
      publicAllow: new Set(r.R3.public_name_allowlist.map((n) => n.toUpperCase())),
      namesExempt: expand(r.R3.names_exempt_paths),
      patterns: r3patterns,
      allowValues: new Set(r.R3.allow_values || []),
      patternsExempt: expand(r.R3.patterns_exempt_paths),
      envFileNames: r.R3.env_file_names,
      envFileAllowed: r.R3.env_file_allowed,
      envExample: String(r.R3.env_example || '.env.example'),
      envExampleAllowedPrefixes: r.R3.env_example_allowed_prefixes || [],
      envExampleAllowedNames: new Set(r.R3.env_example_allowed_names || []),
    },
    R4: {
      sqlExt: (r.R4.audit_sql_extensions || []).map((e) => e.toLowerCase()),
      commandPaths: r.R4.audit_command_paths || [],
      skipPaths: r.R4.audit_skip_paths || [],
    },
    R5: { ticketsDir: String(r.R5.tickets_dir || '.orchestrator/contracts/tickets'), geminiDomain: r.R5.gemini_domain || [] },
    R6: { always: r6list(r.R6.always, 'always'), agentOnly: r6list(r.R6.agent_only, 'agent_only') },
    R7: {
      paths: r.R7.paths || [],
      allowedImporters: r.R7.allowed_importers || [],
      fragment: String(r.R7.module_fragment || 'server/google/write'),
      codeExt: (r.R7.code_extensions || []).map((e) => e.toLowerCase()),
    },
    R8: {
      agentTypes: new Set(r.R8.agent_types),
      allow: r.R8.allow.map((s, k) => compile(s, 'i', `R8.allow[${k}]`)),
      deny: r.R8.deny.map((d, k) => ({ re: compile(d.regex, 'i', `R8.deny[${k}]`), why: String(d.why || d.regex) })),
    },
  };
}
