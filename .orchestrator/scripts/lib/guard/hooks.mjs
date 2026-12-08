// Adaptadores de los hooks PreToolUse: traducen el stdin de Claude Code y de
// Antigravity a "escrituras" y "comandos" y aplican el motor de reglas.
// No lanzan procesos: solo leen archivos (presupuesto < 300 ms).

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';

import { currentBranch, findGitRoot, ticketFromBranch } from '../paths.mjs';
import {
  allMatch, commandViolations, contentViolations, formatViolation, introducedViolations, jargonIn,
  pathViolations, r2Violations, r3NameViolations, r3PatternViolations, violation,
} from './rules.mjs';
import { IS_WINDOWS, isNetworkOrDevicePath, pathMatches, resolveTarget } from './target.mjs';

/**
 * Directorio local utilizable para buscar la raíz del repo, o null. Una ruta
 * de red o de dispositivo nunca se consulta en disco (puede tardar segundos):
 * se trata como si no hubiera llegado.
 */
function localDir(p) {
  return typeof p === 'string' && p.trim() !== '' && !isNetworkOrDevicePath(p) ? p : null;
}

const IS_DARWIN = process.platform === 'darwin';

export const TICKET_ID_RE = /^[A-Z0-9]+(-[A-Z0-9]+)+$/;

// ---------------------------------------------------------------------------
// Ticket activo (R5, modo claude)
// ---------------------------------------------------------------------------

/** Ticket activo: rama feat/<ID> o arch/<ID>; si no, VEKTOR_TICKET. */
export function activeTicketId(root, env) {
  const fromBranch = root ? ticketFromBranch(currentBranch(root)) : null;
  if (fromBranch) return { id: fromBranch, source: `la rama ${currentBranch(root)}` };
  if (env.VEKTOR_TICKET !== undefined && env.VEKTOR_TICKET !== '') return { id: String(env.VEKTOR_TICKET), source: 'VEKTOR_TICKET' };
  return null;
}

/** Busca la definición del ticket en <root>/<tickets_dir>/*.json. */
export function loadTicket(root, id, cfg) {
  if (!TICKET_ID_RE.test(id)) return { error: `el ticket activo "${id}" no tiene forma de ID de ticket` };
  if (!root) return { error: `hay ticket activo (${id}) pero el destino no está en un repo Git` };
  const dir = join(root, ...cfg.R5.ticketsDir.split('/'));
  let names = [];
  try {
    names = readdirSync(dir).filter((n) => n.toLowerCase().endsWith('.json')).sort();
  } catch {
    return { error: `no existe ${cfg.R5.ticketsDir}/ en ${root}; no se puede comprobar el dominio del ticket ${id}` };
  }
  const broken = [];
  for (const name of names) {
    let doc;
    try {
      doc = JSON.parse(readFileSync(join(dir, name), 'utf8'));
    } catch {
      broken.push(name);
      continue;
    }
    const list = Array.isArray(doc?.tickets) ? doc.tickets : [];
    const t = list.find((x) => x && x.id === id);
    if (!t) continue;
    const allowed = t.allowed_files;
    if (!Array.isArray(allowed) || allowed.length === 0 || !allowed.every((p) => typeof p === 'string' && p.trim() !== '')) {
      return { error: `el ticket ${id} (${name}) no tiene allowed_files válidos` };
    }
    const badPattern = allowed.find((p) => /(^|[\\/])\.\.([\\/]|$)/.test(p) || p.startsWith('/') || /^[A-Za-z]:/.test(p));
    if (badPattern) return { error: `el ticket ${id} (${name}) tiene un patrón no relativo al repo: ${badPattern}` };
    return { ticket: { id, allowed: allowed.map((p) => p.replace(/\\/g, '/').replace(/^\.\//, '')), file: name } };
  }
  const extra = broken.length ? ` (archivos ilegibles: ${broken.join(', ')})` : '';
  return { error: `no se encontró la definición del ticket ${id} en ${cfg.R5.ticketsDir}/*.json${extra}` };
}

// ---------------------------------------------------------------------------
// Escrituras
// ---------------------------------------------------------------------------

function readIfFile(abs) {
  try {
    if (!abs || !existsSync(abs) || !statSync(abs).isFile()) return null;
    return readFileSync(abs, 'utf8');
  } catch {
    return null;
  }
}

/** Aplica ediciones (old -> new) en orden. Devuelve null si alguna no encaja. */
export function applyEdits(text, edits) {
  let cur = text;
  for (const e of edits) {
    if (typeof e.old !== 'string' || typeof e.new !== 'string') return null;
    if (e.old === '') {
      if (cur !== '') return null;
      cur = e.new;
      continue;
    }
    if (!cur.includes(e.old)) return null;
    cur = e.all ? cur.split(e.old).join(e.new) : cur.replace(e.old, () => e.new);
  }
  return cur;
}

function fragmentViolations(fragment, cands, ctx) {
  const { cfg } = ctx;
  const out = contentViolations(fragment, cands, cfg, { ci: ctx.ci });
  // Un trozo sin comillas (dentro de un literal existente) se evalúa como texto.
  if (!/['"`]/.test(fragment) && cands.some((c) => pathMatches(c.rel, cfg.R1.paths, ctx.ci))) {
    const hits = jargonIn(fragment, cfg);
    if (hits.length) {
      out.push(violation('R1', `el texto añadido contiene el término prohibido "${hits[0]}"`, 'Usa el vocabulario oficial (sección 4 de la constitución).'));
    }
  }
  return out;
}

/**
 * Evalúa una escritura.
 * change: { type: 'full', content } | { type: 'edits', edits: [{old,new,all}] } | { type: 'fragments', texts: [] }
 */
export function evaluateWrite(ctx, rawPath, change) {
  const target = resolveTarget(rawPath, ctx.baseDir, ctx.root, { win: ctx.win });
  const out = pathViolations(target, ctx);
  if (ctx.readOnlyAgent) {
    out.push(violation('R8', `${ctx.agentType} es de solo lectura y esta herramienta escribe archivos`, 'Devuelve lo que habría que cambiar como hallazgo en el handoff; otro agente con el ticket correspondiente lo aplicará.'));
  }
  const cands = target.candidates;
  // R2/R3 pueden repetirse con lo que el modo gemini ya revisó en todos los
  // valores: dedupe() los une después (mismo motivo).

  if (change.type === 'full') {
    out.push(...(contentViolations(String(change.content ?? ''), cands, ctx.cfg, { ci: ctx.ci })));
  } else if (change.type === 'edits') {
    for (const e of change.edits) {
      out.push(...contentViolations(String(e.new ?? ''), cands, ctx.cfg, { ci: ctx.ci, secretsOnly: true }));
    }
    const before = readIfFile(target.abs);
    const after = before === null ? (change.edits.length === 1 && change.edits[0].old === '' ? change.edits[0].new : null) : applyEdits(before, change.edits);
    if (after !== null) {
      const b = before === null ? [] : contentViolations(before, cands, ctx.cfg, { ci: ctx.ci });
      const a = contentViolations(after, cands, ctx.cfg, { ci: ctx.ci });
      out.push(...(introducedViolations(b, a)));
    } else {
      for (const e of change.edits) out.push(...(fragmentViolations(String(e.new ?? ''), cands, ctx)));
    }
  } else if (change.type === 'fragments') {
    for (const t of change.texts) out.push(...(fragmentViolations(String(t ?? ''), cands, ctx)));
  }
  return out;
}

/** Quita duplicados (misma regla y motivo). */
export function dedupe(list) {
  const seen = new Set();
  return list.filter((v) => {
    const k = `${v.rule}\u0000${v.reason}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// ---------------------------------------------------------------------------
// Claude Code
// ---------------------------------------------------------------------------

const CLAUDE_WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const CLAUDE_COMMAND_TOOLS = new Set(['Bash', 'PowerShell']);

export function evaluateClaude(input, { cfg, env = process.env, win = IS_WINDOWS }) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('el stdin del hook no es un objeto JSON');
  const tool = input.tool_name;
  if (typeof tool !== 'string') throw new Error('falta tool_name en el stdin del hook');
  const ti = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const cwd = localDir(input.cwd);
  const agentType = typeof input.agent_type === 'string' && input.agent_type.trim() ? input.agent_type.trim() : null;
  const strict = env.VEKTOR_STRICT === '1';
  const hasEnvTicket = env.VEKTOR_TICKET !== undefined && env.VEKTOR_TICKET !== '';

  const ctx = {
    cfg,
    mode: 'claude',
    win,
    ci: win || IS_DARWIN,
    agentType,
    agentContext: !!agentType || hasEnvTicket || strict,
    readOnlyAgent: !!agentType && cfg.R8.agentTypes.has(agentType),
    strict,
    root: null,
    baseDir: cwd,
    ticket: null,
    ticketError: null,
  };

  if (CLAUDE_COMMAND_TOOLS.has(tool)) {
    if (typeof ti.command !== 'string') throw new Error(`${tool} sin "command" en tool_input`);
    return dedupe(commandViolations(ti.command, ctx));
  }
  if (!CLAUDE_WRITE_TOOLS.has(tool)) return [];

  const rawPath = tool === 'NotebookEdit' ? ti.notebook_path : ti.file_path;
  if (typeof rawPath !== 'string' || rawPath.trim() === '') throw new Error(`${tool} sin ruta de destino en tool_input`);
  const fileDir = isAbsolute(rawPath) ? localDir(dirname(rawPath)) : null;
  ctx.root = (cwd && findGitRoot(cwd)) || (fileDir && findGitRoot(fileDir)) || null;
  ctx.baseDir = cwd || ctx.root || fileDir;

  const active = activeTicketId(ctx.root, env);
  if (active) {
    const r = loadTicket(ctx.root, active.id, cfg);
    if (r.error) ctx.ticketError = `${r.error} (ticket deducido de ${active.source})`;
    else ctx.ticket = r.ticket;
  }

  let change;
  if (tool === 'Write') {
    if (typeof ti.content !== 'string') throw new Error('Write sin "content" en tool_input');
    change = { type: 'full', content: ti.content };
  } else if (tool === 'Edit') {
    change = { type: 'edits', edits: [{ old: ti.old_string, new: ti.new_string, all: ti.replace_all === true }] };
  } else if (tool === 'MultiEdit') {
    if (!Array.isArray(ti.edits)) throw new Error('MultiEdit sin lista "edits"');
    change = { type: 'edits', edits: ti.edits.map((e) => ({ old: e?.old_string, new: e?.new_string, all: e?.replace_all === true })) };
  } else {
    change = { type: 'fragments', texts: [typeof ti.new_source === 'string' ? ti.new_source : ''] };
  }
  return dedupe(evaluateWrite(ctx, rawPath, change));
}

// ---------------------------------------------------------------------------
// Antigravity (gemini)
// ---------------------------------------------------------------------------

const PATH_KEYS = new Set(['path', 'targetfile', 'absolutepath', 'filepath', 'file', 'file_path']);
// Otras claves que nombran rutas (DestinationPath, SourcePath, NewFile, Directory...):
// cuentan si el valor tiene forma de ruta.
const PATH_LIKE_KEY = /(?:path|file|filename|dir|directory|destination|dest)$/i;
const PATH_LIKE_VALUE = /^[^\n\r]{1,1000}$/;
const COMMAND_KEYS = new Set(['commandline', 'command']);
// Claves de contenido: su valor nunca es la ruta de destino aunque lo parezca.
const CONTENT_KEY = /^(?:target|.*(?:content|replacement|text|summary|description|instruction|prompt|message|note|notes|expr|pattern))$/i;
// Herramientas que escriben: sin ruta de destino reconocible, se deniega.
const WRITE_LIKE_NAME = /write|edit|replace|sed|patch|create|move|rename|delete|remove|copy|append|insert|save|mkdir|update/i;
const READ_ONLY_NAME = /^(?:read|view|list|get|search|find|grep|query|stat|describe|show|fetch)(?:[_-]|$|[A-Z])/i;
const ABS_PATH_LIKE = /^(?:[A-Za-z]:[\\/]|\\\\|\/)[^\n\r]{0,1000}$/;
/**
 * Herramientas de agy que ejecutan algo que el guardrail no puede revisar
 * (vistas en el evento init de agy 1.5.25, red team F0-009). Se deniegan
 * siempre; .agents/hooks.json debe incluirlas en el matcher del guard.
 *   - send_command_input: escribe en la entrada de un comando ya lanzado (una
 *     consola abierta con run_command acepta así cualquier orden sin revisar).
 *   - notebook_execution: ejecuta las celdas de un cuaderno.
 *   - run_workflow: ejecuta un flujo con el intérprete de Python integrado.
 */
export const GEMINI_OPAQUE_EXEC_TOOLS = new Set(['send_command_input', 'notebook_execution', 'run_workflow']);

/** Recorre recursivamente y devuelve { key, value } de cada string. */
export function collectStrings(node, key = '', out = [], depth = 0) {
  if (depth > 32) throw new Error('toolCall demasiado anidado');
  if (typeof node === 'string') out.push({ key, value: node });
  else if (Array.isArray(node)) for (const x of node) collectStrings(x, key, out, depth + 1);
  else if (node && typeof node === 'object') for (const [k, v] of Object.entries(node)) collectStrings(v, k, out, depth + 1);
  return out;
}

export function evaluateGemini(input, { cfg, env = process.env, win = IS_WINDOWS }) {
  void env;
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('el stdin del hook no es un objeto JSON');
  const tc = input.toolCall;
  if (!tc || typeof tc !== 'object' || Array.isArray(tc)) throw new Error('falta toolCall en el stdin del hook');
  const name = typeof tc.name === 'string' ? tc.name : '';
  if (GEMINI_OPAQUE_EXEC_TOOLS.has(name.toLowerCase())) {
    return [violation('R0', `la herramienta ${name} ejecuta algo que el guardrail no puede revisar`, 'Lanza cada orden completa con run_command (una por llamada), sin consolas abiertas, cuadernos ni flujos.')];
  }
  let args = tc.args;
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args);
    } catch {
      args = { raw: args };
    }
  }
  if (args === undefined || args === null) args = {};
  if (typeof args !== 'object') throw new Error('toolCall.args no es un objeto');

  const strings = collectStrings({ ...tc, args });
  const argStrings = collectStrings(args);
  const isPathKey = (s) => {
    const k = s.key.toLowerCase();
    if (PATH_KEYS.has(k)) return true;
    return PATH_LIKE_KEY.test(k) && PATH_LIKE_VALUE.test(s.value) && (/[\\/]/.test(s.value) ||/\.[A-Za-z0-9]{1,10}$/.test(s.value));
  };
  let pathStrings = argStrings.filter(isPathKey);
  const commandStrings = argStrings.filter((s) => COMMAND_KEYS.has(s.key.toLowerCase()));
  const isCommandTool = name === 'run_command' || commandStrings.length > 0;
  const effectiveName = name === 'call_mcp_tool' ? String(args.ToolName ?? '') : name;
  const readOnlyTool = READ_ONLY_NAME.test(effectiveName);
  if (name === 'run_command' && !commandStrings.some((s) => s.value.trim() !== '')) {
    throw new Error('run_command sin CommandLine: no se puede revisar el comando');
  }
  // El bus (agent-bus) no escribe archivos del árbol: sus argumentos no son rutas de destino.
  const busCall = name === 'call_mcp_tool' && args.ServerName === 'agent-bus';
  if (!readOnlyTool && name !== 'run_command' && !busCall) {
    // Además, cualquier valor con forma de ruta absoluta cuenta (herramientas heredadas o desconocidas).
    for (const s of argStrings) {
      if (CONTENT_KEY.test(s.key) || COMMAND_KEYS.has(s.key.toLowerCase()) || pathStrings.includes(s)) continue;
      if (ABS_PATH_LIKE.test(s.value)) pathStrings.push(s);
    }
  }
  if (busCall) pathStrings = pathStrings.filter((s) => PATH_KEYS.has(s.key.toLowerCase()));
  const missingTarget = pathStrings.length === 0 && !readOnlyTool && name !== 'run_command' && !busCall && WRITE_LIKE_NAME.test(effectiveName);

  const workspace = Array.isArray(input.workspacePaths) ? localDir(input.workspacePaths[0]) : null;
  const cwd = localDir(input.cwd) || workspace;
  const firstAbs = pathStrings.map((s) => s.value).find((v) => isAbsolute(v) && !isNetworkOrDevicePath(v));
  const root = (cwd && findGitRoot(cwd)) || (workspace && findGitRoot(workspace)) || (firstAbs && findGitRoot(dirname(firstAbs))) || null;

  const ctx = {
    cfg,
    mode: 'gemini',
    win,
    ci: win || IS_DARWIN,
    agentType: null,
    agentContext: true,
    readOnlyAgent: false,
    strict: false,
    root,
    baseDir: cwd || root,
    ticket: null,
    ticketError: null,
  };

  const out = [];
  if (missingTarget) {
    out.push(violation('R0', `la herramienta ${effectiveName || '(sin nombre)'} escribe pero no trae una ruta de destino reconocible`, 'Indica la ruta absoluta del archivo (Path o TargetFile) para que el guardrail pueda revisarla.'));
  }
  const targets = pathStrings.map((s) => resolveTarget(s.value, ctx.baseDir, root, { win }));
  const exemptFor = (patterns) => !isCommandTool && targets.length > 0 && targets.every((t) => allMatch(t.candidates, patterns, win));

  // R2 y R3 sobre TODOS los valores de texto del toolCall.
  const r2Exempt = exemptFor(cfg.R2.exempt);
  const r3NamesExempt = exemptFor(cfg.R3.namesExempt);
  const r3PatternsExempt = exemptFor(cfg.R3.patternsExempt);
  for (const s of strings) {
    if (!r2Exempt) out.push(...r2Violations(s.value, cfg));
    if (!r3NamesExempt) out.push(...r3NameViolations(s.value, cfg));
    if (!r3PatternsExempt) out.push(...r3PatternViolations(s.value, cfg));
  }

  for (const s of commandStrings) out.push(...commandViolations(s.value, ctx));

  if (!readOnlyTool && name !== 'run_command') {
    const contentStrings = argStrings.filter((s) => !PATH_KEYS.has(s.key.toLowerCase()) && !COMMAND_KEYS.has(s.key.toLowerCase()));
    for (const ps of pathStrings) {
      let change;
      if (name === 'write_file' || (typeof args.Content === 'string' && pathStrings.length === 1) || (typeof args.CodeContent === 'string' && pathStrings.length === 1)) {
        change = { type: 'full', content: typeof args.Content === 'string' ? args.Content : String(args.CodeContent ?? '') };
      } else if (name === 'edit_file' && typeof args.Target === 'string' && typeof args.Replacement === 'string') {
        change = { type: 'edits', edits: [{ old: args.Target, new: args.Replacement, all: false }] };
      } else {
        change = { type: 'fragments', texts: contentStrings.map((s) => s.value) };
      }
      out.push(...evaluateWrite(ctx, ps.value, change));
    }
  }
  return dedupe(out);
}

export function formatAll(list) {
  return list.map(formatViolation);
}
