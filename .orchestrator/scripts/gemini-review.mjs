#!/usr/bin/env node
// Revisión automática de un handoff de Claude por Gemini (plan 3.4, Claude -> Gemini).
//
//   node .orchestrator/scripts/gemini-review.mjs [--root <dir>] (--envelope <env_id> | --ticket <ID>) [--dry-run]
//
// 1. Marca el sobre de revisión como despachado (CAS: dos máquinas no revisan lo mismo).
// 2. Arma el paquete: definición del ticket, contrato de read_context, diff de
//    la rama contra origin/<base> acotado a ~60 KB e informe de la compuerta,
//    con la plantilla .orchestrator/templates/gemini-review.md.
// 3. Transporte: agy headless desde la raíz del repo, sin -p:
//      agy --agent vektor-architect --input-format stream-json
//          --output-format stream-json --print-timeout <n>s
//          --json-schema <veredicto> --log-file <ruta> --settings <permisos>
//    con el prompt por stdin como una línea NDJSON (sin BOM). Se lee el último
//    evento `result` del NDJSON. Éxito solo con exit 0, status SUCCESS, sin
//    denied_actions y structured_output presente (o response con JSON válido).
//    Respaldo: API de Gemini con ORCH_GEMINI_API_KEY (salida JSON por esquema;
//    la clave nunca se registra).
// 4. Valida el veredicto contra schemas/verdict.schema.json y lo aplica con las
//    operaciones del bus: consume; approve -> approved (o awaiting_browser_qa si
//    el ticket lo pide) y PR hacia develop si hay gh; request_changes -> sobre
//    fix a Claude (el bus calcula hop_count y abre el circuito); needs_browser_qa
//    -> awaiting_browser_qa.
// Si el transporte falla de forma persistente o el veredicto no es válido, el
// ticket queda en review, el sobre pasa a failed con el motivo y se registra
// para revisión manual en Antigravity.

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { isMainModule, loadTicketDefinitions, runOp } from './bus.mjs';
import { SUBAGENTS, branchFor } from './lib/board.mjs';
import {
  childEnv, envGet, fenced, logPath, renderTemplate, resolveAgy, resolveGh, runProcess, saveLogJson, tail,
} from './lib/dispatch/common.mjs';
import { loadConfig, readState, runGit } from './lib/git-state.mjs';
import { createLogger } from './lib/log.mjs';
import { mainCheckoutRoot } from './lib/machine.mjs';
import { SCRIPT_REPO_ROOT, findGitRoot, toRepoRelative } from './lib/paths.mjs';
import { formatErrors, getSchema, validate } from './lib/schema.mjs';

export const DIFF_MAX_BYTES = 60 * 1024;
const CONTEXT_MAX_BYTES = 30 * 1024;
const CONTEXT_FILE_MAX_BYTES = 12 * 1024;
export const VERDICTS = ['approve', 'request_changes', 'needs_browser_qa'];
/** Agente de Antigravity que revisa (plan 3.4): fijo, no lo elige quien encola el sobre. */
export const REVIEW_AGENT = 'vektor-architect';
const COMMIT_RE = /^[0-9a-f]{40,64}$/;
/**
 * Rutas que nunca entran en el paquete de revisión (van a Gemini y su respuesta
 * puede acabar en ops/state, que es público): .env*, .dev.vars*, el directorio
 * .git, el estado local de la máquina y claves. Sin distinguir mayúsculas: en
 * Windows y macOS ".ENV.local" abre .env.local.
 */
const SECRET_PATH_RE = /(^|\/)(\.env|\.dev\.vars)|(^|\/)\.git(\/|$)|(^|\/)\.orchestrator\/\.local(\/|$)|\.(pem|key|p12|pfx)$/i;
const SEVERITIES = ['blocker', 'major', 'minor', 'info'];
const DEFAULT_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';

/** Esquema de salida para la API de Gemini (subconjunto OpenAPI que acepta generateContent). */
export const API_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    verdict: { type: 'STRING', enum: VERDICTS },
    summary: { type: 'STRING' },
    findings: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          acceptance_id: { type: 'STRING' },
          file: { type: 'STRING' },
          line: { type: 'INTEGER' },
          severity: { type: 'STRING', enum: SEVERITIES },
          text: { type: 'STRING' },
        },
        required: ['severity', 'text'],
      },
    },
  },
  required: ['verdict', 'summary', 'findings'],
};

/** Opciones de la revisión: config.json (bloque opcional gemini_review) y variables de entorno. */
export function reviewConfig(config, env = process.env) {
  const g = config.gemini_review && typeof config.gemini_review === 'object' ? config.gemini_review : {};
  const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  return {
    transport: config.gemini_transport === 'api' ? 'api' : 'agy',
    model: envGet(env, 'ORCH_GEMINI_MODEL') || g.model || 'gemini-2.5-pro',
    fallbackModel: envGet(env, 'ORCH_GEMINI_FALLBACK_MODEL') || g.fallback_model || 'gemini-2.5-flash',
    apiBase: (envGet(env, 'VEKTOR_GEMINI_API_BASE') || DEFAULT_API_BASE).replace(/\/+$/, ''),
    apiAttempts: num(g.api_attempts, 3),
    retryBaseMs: num(envGet(env, 'VEKTOR_GEMINI_RETRY_BASE_MS'), num(g.retry_base_ms, 2000)),
    apiTimeoutMs: num(g.api_timeout_seconds, 180) * 1000,
    agyAttempts: num(g.agy_attempts, 2),
    printTimeoutSec: num(g.print_timeout_seconds, 900),
    diffMaxBytes: num(g.diff_max_bytes, DIFF_MAX_BYTES),
  };
}

// ---------------------------------------------------------------------------
// Paquete de revisión

/** Recorta un diff por archivos completos hasta maxBytes. */
export function truncateDiff(text, maxBytes = DIFF_MAX_BYTES) {
  const s = String(text ?? '');
  if (Buffer.byteLength(s) <= maxBytes) return { text: s, truncated: false, omitted: [] };
  const chunks = s.split(/(?=^diff --git )/m);
  const kept = [];
  const omitted = [];
  let used = 0;
  for (const c of chunks) {
    const size = Buffer.byteLength(c);
    if (used + size <= maxBytes) {
      kept.push(c);
      used += size;
      continue;
    }
    const name = /^diff --git a\/(.+?) b\//.exec(c)?.[1] ?? '(sin nombre)';
    if (!kept.length) {
      // El primer archivo ya no cabe: se incluye su principio, cortado en una línea.
      const cut = Buffer.from(c).subarray(0, maxBytes).toString('utf8');
      kept.push(cut.slice(0, Math.max(0, cut.lastIndexOf('\n') + 1)) + `\n[… ${name}: recortado …]\n`);
      used = maxBytes;
    } else omitted.push(name);
  }
  return { text: kept.join(''), truncated: true, omitted };
}

/**
 * Diff de origin/<branch> contra origin/<base> (merge-base, tres puntos), con
 * fetch previo de ambas ramas. Nunca lanza: devuelve { ok, stat, diff, ... }.
 *
 * Con `commit` (el que registró el handoff tras pasar la compuerta) se revisa
 * ese commit y se exige que la rama del remoto siga apuntando a él: si avanzó
 * después del handoff, lo nuevo no pasó por la compuerta y aprobarlo abriría
 * un PR con commits sin compuerta. Entonces devuelve { ok: false, moved: true }.
 */
export function collectDiff(root, envelope, { maxBytes = DIFF_MAX_BYTES, remote = 'origin', commit = null } = {}) {
  const base = envelope.base_ref || 'develop';
  const branch = envelope.branch;
  const notes = [];
  try {
    const f = runGit(
      root,
      ['fetch', '--no-tags', '--quiet', remote, `+refs/heads/${base}:refs/remotes/${remote}/${base}`, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`],
      { timeout: 90_000 },
    );
    if (f.status !== 0) notes.push(`fetch falló; se usa el último estado conocido (${tail(f.stderr.trim(), 300)})`);
  } catch (err) {
    notes.push(`fetch falló: ${err.message}`);
  }
  let target = `${remote}/${branch}`;
  if (commit) {
    if (!COMMIT_RE.test(commit)) return { ok: false, moved: true, error: 'el handoff registró un commit con formato no válido', notes };
    try {
      const head = runGit(root, ['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${branch}^{commit}`]);
      const sha = head.status === 0 ? head.stdout.toString('utf8').trim() : '';
      if (sha !== commit) {
        return {
          ok: false,
          moved: true,
          error: `la rama ${branch} del remoto apunta a ${sha ? sha.slice(0, 12) : '(nada)'} y el handoff pasó la compuerta con el commit ${commit.slice(0, 12)}: hay cambios sin compuerta`,
          notes,
        };
      }
    } catch (err) {
      return { ok: false, moved: true, error: `no se pudo comprobar la rama ${branch}: ${err.message}`, notes };
    }
    target = commit;
  }
  const range = `${remote}/${base}...${target}`;
  const common = ['diff', '--no-color', '--no-ext-diff', '--no-textconv'];
  try {
    const stat = runGit(root, [...common, '--stat=200', range]);
    const diff = runGit(root, [...common, range]);
    if (stat.status !== 0 || diff.status !== 0) {
      return { ok: false, error: `git diff ${range} falló: ${tail((diff.stderr || stat.stderr).trim(), 500)}`, notes };
    }
    const t = truncateDiff(diff.stdout.toString('utf8'), maxBytes);
    return { ok: true, stat: stat.stdout.toString('utf8').trim(), diff: t.text, truncated: t.truncated, omitted: t.omitted, notes, range };
  } catch (err) {
    return { ok: false, error: err.message, notes };
  }
}

// fenced() vive en lib/dispatch/common.mjs (también lo usa claude-dispatch.md);
// se reexporta aquí por compatibilidad.
export { fenced };

/** true si la ruta relativa (con /) apunta a algo que nunca se envía al revisor. */
export function isSecretPath(rel) {
  return SECRET_PATH_RE.test(String(rel ?? ''));
}

/** Contenido de los archivos de read_context (sin patrones, sin secretos, dentro del repo, con presupuesto). */
export function readContextFiles(root, paths, { maxBytes = CONTEXT_MAX_BYTES } = {}) {
  const parts = [];
  let used = 0;
  let realRoot = null;
  try {
    realRoot = realpathSync.native(root);
  } catch {
    realRoot = null;
  }
  for (const p of paths ?? []) {
    if (/[*?{]/.test(p)) {
      parts.push(`### ${p}\n(patrón: léelo en el repo si lo necesitas)`);
      continue;
    }
    const rel = toRepoRelative(root, p);
    if (rel === null || rel === '' || isSecretPath(rel)) {
      parts.push(`### ${p}\n(omitido)`);
      continue;
    }
    const abs = join(root, ...rel.split('/'));
    let text;
    try {
      // Ruta real (enlaces resueltos, mayúsculas y nombres cortos de Windows
      // normalizados): debe seguir dentro del repo y no ser un secreto.
      const realRel = realRoot ? toRepoRelative(realRoot, realpathSync.native(abs)) : null;
      if (realRel === null || realRel === '' || isSecretPath(realRel)) {
        parts.push(`### ${rel}\n(omitido)`);
        continue;
      }
      if (!statSync(abs).isFile()) throw new Error('no es un archivo');
      text = readFileSync(abs, 'utf8');
    } catch {
      parts.push(`### ${rel}\n(no encontrado en el checkout)`);
      continue;
    }
    const room = Math.min(CONTEXT_FILE_MAX_BYTES, maxBytes - used);
    if (room <= 200) {
      parts.push(`### ${rel}\n(no cabe en el paquete: léelo en el repo)`);
      continue;
    }
    let body = text;
    if (Buffer.byteLength(body) > room) body = Buffer.from(body).subarray(0, room).toString('utf8') + '\n[… recortado …]';
    used += Buffer.byteLength(body);
    parts.push(`### ${rel}\n${fenced(body)}`);
  }
  return parts.length ? parts.join('\n\n') : '(ninguno)';
}

/** Última entrada de handoff publicada (paso a review con compuerta) del ticket. */
export function lastHandoff(state, ticketId) {
  const list = state?.handoffs?.[ticketId] ?? [];
  for (let i = list.length - 1; i >= 0; i--) {
    const e = list[i];
    if (e.subject === 'ticket' && e.to === 'review' && e.gate) return e;
  }
  return null;
}

/** Esquema del veredicto sin $ref externos, para mostrarlo al revisor. */
function verdictSchemaText() {
  const s = structuredClone(getSchema('verdict'));
  s.$defs.finding.properties.file = { type: 'string', description: 'Ruta relativa al repo con /' };
  delete s.$schema;
  delete s.$id;
  return JSON.stringify(s, null, 2);
}

/** Arma el prompt de revisión. Devuelve { prompt, meta }. */
export function buildReviewPackage({ root, envelope, def, state, maxBytes = DIFF_MAX_BYTES, remote = 'origin' }) {
  const h = lastHandoff(state, envelope.ticket_id);
  const diff = collectDiff(root, envelope, { maxBytes, remote, commit: h?.commit ?? null });
  const evidence = h?.evidence?.length ? h.evidence.map((e) => `- ${e.ac_id}: ${e.evidence}`).join('\n') : '(sin evidencia registrada)';
  const notes = [...(diff.notes ?? [])];
  if (diff.truncated) notes.push(`recortado a ${Math.round(maxBytes / 1024)} KB${diff.omitted.length ? `; archivos omitidos: ${diff.omitted.join(', ')}` : ''}`);
  const prompt = renderTemplate('gemini-review.md', {
    TICKET_ID: envelope.ticket_id,
    TITLE: def?.title ?? envelope.ticket_id,
    ENVELOPE_ID: envelope.envelope_id,
    HOP: envelope.hop_count,
    MAX_HOPS: envelope.max_hops,
    BRANCH: envelope.branch,
    BASE: `${remote}/${envelope.base_ref || 'develop'}`,
    COMMIT: h?.commit ? ` (commit ${h.commit.slice(0, 12)})` : '',
    // Todo lo que no escribe el bus va en bloques que su contenido no puede cerrar.
    VERDICT_SCHEMA: fenced(verdictSchemaText(), 'json'),
    TICKET_DEFINITION: fenced(JSON.stringify(def ?? { id: envelope.ticket_id, acceptance_criteria: envelope.acceptance_criteria }, null, 2), 'json'),
    HANDOFF_SUMMARY: fenced(h?.summary ?? '(sin resumen)'),
    HANDOFF_EVIDENCE: fenced(evidence),
    GATE_REPORT: fenced(h?.gate?.report || '(sin informe)'),
    READ_CONTEXT: readContextFiles(root, envelope.read_context),
    DIFF_NOTE: notes.length ? ` (${notes.join('; ').replace(/\r?\n/g, ' ')})` : '',
    DIFF_STAT: fenced(diff.ok ? diff.stat || '(sin cambios)' : `(no disponible: ${diff.error})`),
    DIFF: fenced(diff.ok ? diff.diff || '(vacío)' : '(no disponible)', 'diff'),
  });
  return {
    prompt,
    meta: {
      diff_ok: diff.ok,
      diff_error: diff.error ?? null,
      branch_moved: !!diff.moved,
      diff_bytes: diff.ok ? Buffer.byteLength(diff.diff) : 0,
      truncated: !!diff.truncated,
      omitted: diff.omitted ?? [],
    },
  };
}

// ---------------------------------------------------------------------------
// Veredicto

/** Extrae el primer objeto JSON de un texto (JSON puro, bloque ```json o {...}). */
export function extractJson(text) {
  if (text && typeof text === 'object') return text;
  const s = String(text ?? '').trim();
  if (!s) return null;
  const tryParse = (t) => {
    try {
      const v = JSON.parse(t);
      return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
    } catch {
      return null;
    }
  };
  const direct = tryParse(s);
  if (direct) return direct;
  for (const m of s.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)) {
    const v = tryParse(m[1].trim());
    if (v) return v;
  }
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  return a !== -1 && b > a ? tryParse(s.slice(a, b + 1)) : null;
}

/** Valida un veredicto. Devuelve { ok: true, verdict } o { ok: false, errors }. */
export function parseVerdict(raw) {
  const obj = extractJson(raw);
  if (!obj) return { ok: false, errors: ['La respuesta no contiene un objeto JSON.'] };
  const schemaErrors = validate('verdict', obj);
  const errors = schemaErrors.length ? [formatErrors(schemaErrors)] : [];
  if (!errors.length && obj.verdict === 'request_changes' && !(obj.findings ?? []).length) {
    errors.push('request_changes sin hallazgos: no hay nada concreto que corregir.');
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, verdict: { verdict: obj.verdict, summary: obj.summary, findings: obj.findings ?? [] } };
}

// ---------------------------------------------------------------------------
// Transportes

/**
 * Copia de `node` con los $ref resueltos (internos "#/$defs/x" y de otro
 * esquema "common.schema.json#/$defs/x"). Sin ciclos: los esquemas del bus no
 * los tienen.
 */
function inlineRefs(node, doc) {
  if (Array.isArray(node)) return node.map((n) => inlineRefs(n, doc));
  if (!node || typeof node !== 'object') return node;
  if (typeof node.$ref === 'string') {
    const [file, pointer = ''] = node.$ref.split('#');
    const target = file ? getSchema(file) : doc;
    let sub = target;
    for (const part of pointer.split('/').filter(Boolean)) sub = sub?.[part.replace(/~1/g, '/').replace(/~0/g, '~')];
    if (!sub) throw new Error(`$ref sin resolver en verdict.schema.json: ${node.$ref}`);
    const { $ref, ...rest } = node;
    return inlineRefs({ ...sub, ...rest }, target);
  }
  const out = {};
  for (const [k, v] of Object.entries(node)) out[k] = inlineRefs(v, doc);
  return out;
}

/**
 * Esquema del veredicto para `agy --json-schema`: el de verdict.schema.json con
 * los $ref resueltos y sin $schema, $id ni $defs (la salida estructurada de
 * Gemini no resuelve referencias a otros archivos). Se quitan también los
 * `pattern` con lookarounds (el de repo_path): los validadores de salida
 * estructurada basados en RE2 no los admiten [validar]. No se pierde nada: el
 * veredicto se valida después contra verdict.schema.json completo.
 */
export function agyVerdictSchema() {
  const strip = (n) => {
    if (Array.isArray(n)) return n.map(strip);
    if (!n || typeof n !== 'object') return n;
    const out = {};
    for (const [k, v] of Object.entries(n)) {
      if (['$schema', '$id', '$defs'].includes(k)) continue;
      if (k === 'pattern' && /\(\?<?[=!]/.test(String(v))) continue;
      out[k] = strip(v);
    }
    return out;
  };
  const doc = getSchema('verdict');
  return strip(inlineRefs(doc, doc));
}

/** Permisos de la sesión de agy (docs/adr/0001: sin regla, call_mcp_tool queda soft-denied). */
const AGY_SETTINGS = { permissions: { allow: ['mcp(agent-bus/*)'] } };

/**
 * Argumentos de agy headless (sin el ejecutable), según lo observado con agy
 * 1.5.25 (docs/adr/0001, fila "agy headless, corrección de la ola 2"):
 *   - sin -p: -p TOMA UN VALOR y se tragaría la opción siguiente (exit 2);
 *   - --input-format stream-json exige --output-format stream-json;
 *   - --print-timeout con unidad (`900s`);
 *   - --json-schema fuerza la salida estructurada (result.structured_output).
 * Siempre vektor-architect: el subagente del sobre lo elige quien lo encola
 * (dispatch_to_gemini desde Claude), y no debe escoger quién le revisa.
 */
export function agyArgs({ cfg, logFile }) {
  return [
    '--agent', REVIEW_AGENT,
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--print-timeout', `${cfg.printTimeoutSec}s`,
    '--json-schema', JSON.stringify(agyVerdictSchema()),
    '--log-file', logFile,
    '--settings', JSON.stringify(AGY_SETTINGS),
  ];
}

/**
 * Línea NDJSON con el prompt para stdin. Nunca lleva un BOM: agy rechaza la
 * entrada con "invalid character U+FEFF". JSON.stringify deja U+FEFF literal
 * dentro de las cadenas; se escapa como \ufeff (mismo valor al decodificar).
 */
export function agyInput(prompt) {
  return JSON.stringify({ event: 'user', message: { content: String(prompt ?? '') } }).replace(/\uFEFF/g, '\\ufeff') + '\n';
}

/** Eventos de una salida NDJSON (las líneas que no son objetos JSON se ignoran). */
export function parseNdjson(text) {
  const events = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const l = line.trim();
    if (!l.startsWith('{')) continue;
    try {
      const v = JSON.parse(l);
      if (v && typeof v === 'object' && !Array.isArray(v)) events.push(v);
    } catch {
      /* línea con ruido: se ignora */
    }
  }
  return events;
}

const hasDenied = (v) => (Array.isArray(v) ? v.length > 0 : !!v);

/**
 * Ejecuta agy headless con el prompt por stdin (una línea NDJSON) y lee el
 * último evento `result` de la salida NDJSON. Éxito = exit 0, status SUCCESS,
 * sin denied_actions (ni en result ni en el nivel superior del evento) y
 * structured_output presente o, si falta, un response con JSON válido.
 * Devuelve { ok, text, reason }: text es el veredicto en JSON, que se valida
 * después contra verdict.schema.json.
 */
export async function runAgy({ root, bin, prompt, envelope, cfg, env, attempt = 1, log }) {
  const logFile = logPath(root, `agy-${envelope.envelope_id}-${attempt}.log`);
  const r = await runProcess({
    cmd: bin.cmd,
    args: [...bin.args, ...agyArgs({ cfg, logFile })],
    cwd: root,
    // Sin VEKTOR_TICKET ni VEKTOR_ENVELOPE_ID: el runner puede haberlos heredado
    // del claude de otro ticket (hook TaskCompleted) y el revisor no trabaja en él.
    env: childEnv(env, { MSYS_NO_PATHCONV: '1', VEKTOR_ORCHESTRATOR: 'gemini' }, { drop: ['VEKTOR_TICKET', 'VEKTOR_ENVELOPE_ID'] }),
    input: agyInput(prompt),
    timeoutMs: (cfg.printTimeoutSec + 120) * 1000,
  });
  const events = parseNdjson(r.stdout);
  const ev = events.findLast((e) => e.event === 'result') ?? null;
  const res = ev?.result && typeof ev.result === 'object' ? ev.result : null;
  const denied = hasDenied(res?.denied_actions) || events.some((e) => hasDenied(e.denied_actions));
  const response = typeof res?.response === 'string' ? res.response : '';
  const structured = res?.structured_output && typeof res.structured_output === 'object' && !Array.isArray(res.structured_output) ? res.structured_output : null;
  const fromResponse = structured ? null : extractJson(response);
  const why = res?.error ? `: ${clip(String(res.error), 300)}` : '';
  let reason = null;
  if (r.error) reason = `no se pudo lanzar agy (${r.error.code ?? r.error.message})`;
  else if (r.timedOut) reason = 'agy superó el tiempo límite';
  else if (r.code !== 0) {
    const detail = res?.status ? ` (${res.status}${why})` : !r.stdout.trim() && r.stderr.trim() ? ` (${clip(r.stderr.trim().split(/\r?\n/)[0], 300)})` : '';
    reason = `agy salió con código ${r.code}${detail}`;
  } else if (!res) reason = 'agy no devolvió el evento result';
  else if (res.status !== 'SUCCESS') reason = `status ${res.status}${why}`;
  else if (denied) reason = 'acciones denegadas por permisos (denied_actions)';
  else if (!structured && !fromResponse) reason = response.trim() ? 'sin structured_output y response sin JSON válido' : 'sin structured_output y response vacío';
  saveLogJson(root, `agy-${envelope.envelope_id}-${attempt}.json`, {
    envelope_id: envelope.envelope_id,
    attempt,
    exit_code: r.code,
    timed_out: r.timedOut,
    conversation_id: res?.conversation_id ?? null,
    status: res?.status ?? null,
    error: res?.error ?? null,
    finished_reason: res?.finished_reason ?? null,
    denied_actions: res?.denied_actions ?? events.find((e) => hasDenied(e.denied_actions))?.denied_actions ?? null,
    structured_output: !!structured,
    duration_seconds: res?.duration_seconds ?? null,
    num_turns: res?.num_turns ?? null,
    events: events.length,
    response: tail(response, 20_000),
    stdout_tail: res ? undefined : tail(r.stdout, 2000),
    stderr_tail: tail(r.stderr, 2000),
    log_file: logFile,
  });
  if (reason) log?.warn(`agy, intento ${attempt} para ${envelope.envelope_id}: ${reason}`);
  const verdict = structured ?? fromResponse;
  return { ok: !reason, text: verdict ? JSON.stringify(verdict) : response, reason };
}

/** Clave de la API: entorno o .env.local del checkout principal. Nunca se registra. */
export function apiKeyFrom(root, env = process.env) {
  const k = envGet(env, 'ORCH_GEMINI_API_KEY');
  if (k) return k.trim();
  const file = join(root, '.env.local');
  if (!existsSync(file)) return null;
  try {
    const m = /^\s*(?:export\s+)?ORCH_GEMINI_API_KEY\s*=\s*(.*)$/m.exec(readFileSync(file, 'utf8'));
    const v = m?.[1]?.trim().replace(/^(['"])(.*)\1$/, '$2');
    return v || null;
  } catch {
    return null;
  }
}

/**
 * Respaldo: API de Gemini (generateContent con salida JSON por esquema).
 * Reintenta con espera ante 429, 5xx o error de red y, si persiste, prueba el
 * modelo alternativo. La clave va en una cabecera y nunca en registros.
 */
export async function runGeminiApi({ prompt, apiKey, cfg, fetchImpl = fetch, log }) {
  const models = [...new Set([cfg.model, cfg.fallbackModel].filter(Boolean))];
  const body = JSON.stringify({
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { responseMimeType: 'application/json', responseSchema: API_RESPONSE_SCHEMA, temperature: 0.2 },
  });
  const problems = [];
  for (const model of models) {
    const url = `${cfg.apiBase}/models/${encodeURIComponent(model)}:generateContent`;
    for (let attempt = 1; attempt <= cfg.apiAttempts; attempt++) {
      let res;
      let retryable = true;
      let why;
      try {
        res = await fetchImpl(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
          body,
          signal: AbortSignal.timeout(cfg.apiTimeoutMs),
        });
      } catch (err) {
        why = `error de red (${err?.name ?? 'Error'})`;
      }
      if (res) {
        if (res.ok) {
          let data = null;
          try {
            data = await res.json();
          } catch {
            data = null;
          }
          const text = (data?.candidates?.[0]?.content?.parts ?? []).map((p) => p?.text ?? '').join('').trim();
          if (text) {
            log?.info(`API de Gemini respondió (${model}, intento ${attempt})`);
            return { ok: true, text, model };
          }
          why = `respuesta vacía (${data?.candidates?.[0]?.finishReason ?? data?.promptFeedback?.blockReason ?? 'sin candidatos'})`;
        } else {
          why = `HTTP ${res.status}`;
          retryable = res.status === 429 || res.status >= 500;
          try {
            await res.body?.cancel();
          } catch {
            /* sin efecto */
          }
        }
      }
      log?.warn(`API de Gemini (${model}), intento ${attempt}: ${why}`);
      problems.push(`${model}#${attempt}: ${why}`);
      if (!retryable) break;
      if (attempt < cfg.apiAttempts) {
        const ra = Number(res?.headers?.get?.('retry-after'));
        const base = cfg.retryBaseMs * 2 ** (attempt - 1);
        const wait = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 60_000) : base + Math.floor(Math.random() * base * 0.5);
        await sleep(wait);
      }
    }
  }
  return { ok: false, reason: `API de Gemini sin respuesta válida (${problems.slice(-4).join('; ')})` };
}

/**
 * ¿Hay en esta máquina algún transporte hacia Gemini (agy o clave de la API)?
 * Sin ninguno, la revisión se deja en cola para otra máquina, igual que un
 * sobre para Claude cuando falta claude (plan 3.7).
 */
export function transportAvailable(root, cfg, env = process.env) {
  if (cfg.transport !== 'api') {
    try {
      if (resolveAgy(env)) return true;
    } catch {
      /* variable de inyección mal formada: cuenta como no disponible */
    }
  }
  return !!apiKeyFrom(root, env);
}

/** agy (por defecto) y, si falta o falla, la API. Devuelve { ok, text, transport, reason }. */
export async function runTransport({ root, envelope, prompt, cfg, env, log, fetchImpl }) {
  const tries = [];
  if (cfg.transport !== 'api') {
    let agy = null;
    try {
      agy = resolveAgy(env);
    } catch (err) {
      tries.push(err.message);
    }
    if (agy) {
      for (let a = 1; a <= cfg.agyAttempts; a++) {
        const r = await runAgy({ root, bin: agy, prompt, envelope, cfg, env, attempt: a, log });
        if (r.ok) return { ok: true, text: r.text, transport: 'agy' };
        tries.push(`agy intento ${a}: ${r.reason}`);
      }
    } else tries.push('agy no está disponible en esta máquina');
  }
  const key = apiKeyFrom(root, env);
  if (key) {
    const r = await runGeminiApi({ prompt, apiKey: key, cfg, fetchImpl, log });
    if (r.ok) return { ok: true, text: r.text, transport: 'api', model: r.model };
    tries.push(r.reason);
  } else tries.push('sin ORCH_GEMINI_API_KEY para el respaldo por API');
  return { ok: false, reason: tries.join('; ') };
}

// ---------------------------------------------------------------------------
// Aplicación del veredicto

const AS_GEMINI = { orchestrator: 'gemini', actor: 'gemini' };
const AS_BUS = { orchestrator: 'gemini', actor: 'bus' };
const clip = (s, n) => (String(s ?? '').length > n ? String(s).slice(0, n - 1) + '…' : String(s ?? ''));

/** Abre (si no existe) el PR de la rama del ticket hacia develop con gh. Nunca fusiona. */
export async function openPullRequest({ root, def, branch, verdict, env = process.env, log }) {
  let gh = null;
  try {
    gh = resolveGh(env);
  } catch (err) {
    log?.warn(err.message);
  }
  if (!gh) {
    log?.info(`PR de ${branch} no abierto: gh no está disponible en esta máquina`);
    return { opened: false, reason: 'gh no disponible' };
  }
  const run = (args) => runProcess({ cmd: gh.cmd, args: [...gh.args, ...args], cwd: root, env: childEnv(env, { GH_PROMPT_DISABLED: '1' }), timeoutMs: 60_000 });
  const list = await run(['pr', 'list', '--head', branch, '--base', 'develop', '--state', 'open', '--json', 'number,url']);
  if (list.code !== 0) {
    log?.warn(`gh pr list falló (código ${list.code}): no se abre PR`, { stderr: tail(list.stderr, 500) });
    return { opened: false, reason: 'gh pr list falló' };
  }
  let existing = [];
  try {
    existing = JSON.parse(list.stdout || '[]');
  } catch {
    existing = [];
  }
  if (Array.isArray(existing) && existing.length) {
    log?.info(`ya hay un PR abierto para ${branch}: no se duplica`, { pr: existing[0].url ?? existing[0].number });
    return { opened: false, existing: existing[0].url ?? existing[0].number };
  }
  const title = clip(`${def.id}: ${def.title}`, 200);
  const body = [
    `Ticket ${def.id} aprobado por la revisión automática (vektor-architect).`,
    '',
    `Resumen del revisor: ${clip(verdict.summary, 2000)}`,
    '',
    'PR abierto por el bus del orquestador; la fusión la decide una persona.',
  ].join('\n');
  const created = await run(['pr', 'create', '--base', 'develop', '--head', branch, '--title', title, '--body', body]);
  if (created.code !== 0) {
    log?.warn(`gh pr create falló (código ${created.code})`, { stderr: tail(created.stderr, 500) });
    return { opened: false, reason: 'gh pr create falló' };
  }
  const url = created.stdout.trim().split(/\r?\n/).pop();
  log?.info(`PR abierto para ${branch}`, { url });
  return { opened: true, url };
}

/**
 * Aplica un veredicto válido a un sobre de revisión ya despachado.
 * Devuelve { action, ... }. Los rechazos del bus (p. ej. CIRCUIT_OPEN) se
 * devuelven, no se lanzan: el bus ya los dejó registrados.
 */
export async function applyVerdict({ root, envelope, def, verdict, state, env = process.env, log }) {
  const id = envelope.ticket_id;
  try {
    await runOp(root, 'consume', { envelope_id: envelope.envelope_id, reason: clip(`Revisión aplicada: ${verdict.verdict}.`, 500) }, AS_GEMINI);
  } catch (err) {
    if (err?.code !== 'ENVELOPE_NOT_PENDING') throw err;
  }
  const reason = clip(`Revisión de vektor-architect: ${verdict.verdict}. ${verdict.summary}`, 1900);
  if (verdict.verdict === 'approve' || verdict.verdict === 'needs_browser_qa') {
    const to = verdict.verdict === 'approve' && !def?.requires_browser_qa ? 'approved' : 'awaiting_browser_qa';
    await runOp(root, 'set_status', { ticket_id: id, to, reason }, AS_GEMINI);
    const out = { action: to };
    if (to === 'approved') out.pr = await openPullRequest({ root, def, branch: envelope.branch || branchFor(def), verdict, env, log });
    return out;
  }
  // request_changes: sobre fix a Claude. El bus calcula hop_count y abre el circuito.
  const lastToClaude = (state?.queues?.['to-claude']?.envelopes ?? []).filter((e) => e.ticket_id === id).at(-1);
  const subagent = SUBAGENTS.claude.includes(def?.assigned_subagent) ? def.assigned_subagent : lastToClaude?.assigned_subagent;
  const findings = verdict.findings.map((f) => {
    const o = { text: clip(f.text, 4000) };
    if (f.acceptance_id) o.ac_id = f.acceptance_id;
    if (f.file) o.file = f.file;
    if (f.line) o.line = f.line;
    if (f.severity) o.severity = f.severity;
    return o;
  });
  try {
    const res = await runOp(
      root,
      'dispatch',
      { envelope: { ticket_id: id, to: 'claude', intent: 'fix', assigned_subagent: subagent, parent_envelope_id: envelope.envelope_id, findings } },
      AS_GEMINI,
    );
    const fix = res.state?.queues?.['to-claude']?.envelopes?.filter((e) => e.ticket_id === id).at(-1);
    return { action: 'fix_dispatched', envelope_id: fix?.envelope_id ?? null, hop_count: fix?.hop_count ?? null };
  } catch (err) {
    if (err?.name === 'PreconditionError') {
      log?.warn(`request_changes de ${id} rechazado por el bus: ${err.code}`, { message: err.message });
      return { action: err.code === 'CIRCUIT_OPEN' ? 'circuit_open' : 'dispatch_rejected', code: err.code, message: err.message };
    }
    throw err;
  }
}

/** Deja el sobre en failed con el motivo; el ticket sigue en review para revisión manual. */
async function toManual(root, envelope, why, log) {
  const reason = clip(`Revisión manual necesaria en Antigravity: ${why}`, 1900);
  log.error(`revisión de ${envelope.ticket_id} (${envelope.envelope_id}) pasa a manual: ${why}`);
  try {
    await runOp(root, 'fail', { envelope_id: envelope.envelope_id, reason }, AS_BUS);
  } catch (err) {
    log.warn(`no se pudo marcar el sobre ${envelope.envelope_id} como fallido`, { code: err.code, message: err.message });
  }
  return { status: 'manual', reason: why };
}

/**
 * Revisa un sobre de revisión de la cola to-gemini de principio a fin.
 * Devuelve { status: 'applied'|'manual'|'skipped', ... }. Nunca deja el sobre
 * en "dispatched" salvo que el propio bus falle.
 */
export async function reviewEnvelope({ root, envelope, env = process.env, fetchImpl }) {
  root = mainCheckoutRoot(resolve(root));
  const log = createLogger(root, 'gemini-review');
  const envelopeId = typeof envelope === 'string' ? envelope : envelope.envelope_id;
  // Antes de tomar el sobre: sin transporte no se marca como despachado, así
  // otra máquina (o la sesión de Antigravity) lo recoge en vez de quemarlo.
  let cfg0 = null;
  try {
    cfg0 = reviewConfig(loadConfig(root), env);
  } catch (err) {
    log.warn(`config.json no válido: ${err.message.split('\n')[0]}`);
  }
  if (cfg0 && !transportAvailable(root, cfg0, env)) {
    log.warn(`sobre ${envelopeId} se queda en cola: ni agy ni ORCH_GEMINI_API_KEY en esta máquina`);
    return { status: 'skipped', code: 'NO_TRANSPORT' };
  }
  let state;
  try {
    const r = await runOp(root, 'mark_dispatched', { envelope_id: envelopeId, reason: 'Revisión automática en curso (gemini-review).' }, AS_BUS);
    state = r.state;
  } catch (err) {
    if (err?.name === 'PreconditionError') {
      log.info(`sobre ${envelopeId} no se revisa aquí: ${err.code}`);
      return { status: 'skipped', code: err.code };
    }
    throw err;
  }
  const env0 = state.queues['to-gemini'].envelopes.find((e) => e.envelope_id === envelopeId);
  try {
    if (!env0 || env0.intent !== 'review') return await toManual(root, env0 ?? { envelope_id: envelopeId, ticket_id: '?' }, 'el sobre no es una revisión', log);
    const config = loadConfig(root);
    const cfg = reviewConfig(config, env);
    let def = null;
    try {
      // Con config.definitions_ref, del ref confirmado; nunca de cambios sin confirmar del checkout.
      def = loadTicketDefinitions(root, { config }).defs[env0.ticket_id] ?? null;
    } catch (err) {
      log.warn(`definiciones de tickets no válidas: ${err.message.split('\n')[0]}`);
    }
    if (!def) return await toManual(root, env0, `el ticket ${env0.ticket_id} no está definido en este checkout`, log);
    const pkg = buildReviewPackage({ root, envelope: env0, def, state, maxBytes: cfg.diffMaxBytes, remote: config.remote });
    log.info(`revisando ${env0.ticket_id} (${envelopeId})`, pkg.meta);
    if (pkg.meta.branch_moved) return await toManual(root, env0, pkg.meta.diff_error, log);
    const t = await runTransport({ root, envelope: env0, prompt: pkg.prompt, cfg, env, log, fetchImpl });
    if (!t.ok) return await toManual(root, env0, `el transporte hacia Gemini falló de forma persistente: ${t.reason}`, log);
    const v = parseVerdict(t.text);
    if (!v.ok) {
      saveLogJson(root, `verdict-invalid-${envelopeId}.json`, { envelope_id: envelopeId, transport: t.transport, errors: v.errors, response: tail(t.text, 20_000) });
      return await toManual(root, env0, `veredicto inválido (${clip(v.errors.join(' '), 600)})`, log);
    }
    const applied = await applyVerdict({ root, envelope: env0, def, verdict: v.verdict, state, env, log });
    log.info(`veredicto ${v.verdict.verdict} aplicado a ${env0.ticket_id}`, { transport: t.transport, ...applied });
    return { status: 'applied', transport: t.transport, verdict: v.verdict.verdict, ...applied };
  } catch (err) {
    log.error(`error al revisar ${envelopeId}`, { message: err.message, stack: err.stack });
    return toManual(root, env0 ?? { envelope_id: envelopeId, ticket_id: '?' }, `error interno: ${err.message}`, log);
  }
}

// ---------------------------------------------------------------------------
// CLI

const USAGE = `Uso: node .orchestrator/scripts/gemini-review.mjs [--root <dir>] (--envelope <env_id> | --ticket <ID>) [--dry-run]

  --envelope   sobre de revisión (cola to-gemini) que se revisa
  --ticket     revisa el sobre de revisión en cola más reciente de ese ticket
  --dry-run    solo imprime el paquete de revisión; no cambia el tablero`;

export async function main(argv, { stdout = process.stdout, stderr = process.stderr, env = process.env } = {}) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--dry-run' || k === '--help' || k === '-h') a[k.replace(/^-+/, '')] = true;
    else if (['--root', '--envelope', '--ticket'].includes(k) && i + 1 < argv.length) a[k.slice(2)] = argv[++i];
    else {
      stderr.write(`Argumento no reconocido: ${k}\n${USAGE}\n`);
      return 1;
    }
  }
  if (a.help || a.h || (!a.envelope && !a.ticket)) {
    stdout.write(USAGE + '\n');
    return a.help || a.h ? 0 : 1;
  }
  const root = mainCheckoutRoot(resolve(a.root ?? env.VEKTOR_REPO_ROOT ?? findGitRoot(process.cwd()) ?? SCRIPT_REPO_ROOT));
  const known = readState(root);
  const queue = known.state.queues['to-gemini'].envelopes;
  const envelope = a.envelope
    ? queue.find((e) => e.envelope_id === a.envelope)
    : queue.filter((e) => e.ticket_id === a.ticket && e.intent === 'review' && e.status === 'queued').at(-1);
  if (!envelope) {
    stderr.write(`No hay sobre de revisión ${a.envelope ? a.envelope : `en cola para ${a.ticket}`}.\n`);
    return 1;
  }
  if (a['dry-run']) {
    const config = loadConfig(root);
    const def = loadTicketDefinitions(root, { config }).defs[envelope.ticket_id];
    const pkg = buildReviewPackage({ root, envelope, def, state: known.state, maxBytes: reviewConfig(config, env).diffMaxBytes, remote: config.remote });
    stdout.write(pkg.prompt + '\n');
    return 0;
  }
  const r = await reviewEnvelope({ root, envelope, env });
  stdout.write(JSON.stringify(r, null, 2) + '\n');
  return r.status === 'applied' || r.status === 'skipped' ? 0 : 1;
}

if (isMainModule(import.meta)) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`Error: ${err?.message ?? err}\n`);
      process.exitCode = 1;
    },
  );
}
