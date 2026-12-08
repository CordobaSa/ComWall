#!/usr/bin/env node
// validate-orchestrator.mjs — comprueba la configuración de los dos
// orquestadores (ticket F0-009, PLAN_MAESTRO 3.1 y 3.5, ADR 0001).
//
//   node .orchestrator/scripts/validate-orchestrator.mjs [--root <ruta>]
//
// Revisa, sin lanzar procesos ni tocar la red:
//   - los 6 agentes (.agents/agents/*.md de Antigravity y .claude/agents/*.md
//     de Claude Code): frontmatter, herramientas y aislamiento;
//   - .claude/settings.json: hooks en forma exec con los scripts correctos,
//     matcher del guard, worktree.baseRef y permisos deny;
//   - .agents/hooks.json: SessionStart, PreToolUse (matcher y timeout) y Stop;
//   - que no haya otra configuración de Antigravity que cargue hooks o
//     servidores (.agent/, _agents/, _agent/, .agents/plugins/, plugins.json);
//   - .mcp.json y .agents/mcp_config.json: servidor agent-bus;
//   - .github/workflows: actions/checkout fijado por SHA y >= v6.0.3.
//
// Exit 0 sin problemas; 1 con la lista de problemas en stderr; 2 si no pudo
// validar (argumentos o error inesperado).
// Node puro, sin dependencias: corre antes de npm install y en CI.

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_REPO_ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..');

// ---------------------------------------------------------------------------
// Datos de referencia
// ---------------------------------------------------------------------------

export const GEMINI_AGENTS = ['vektor-architect', 'hud-browser-qa', 'oauth-security-auditor'];
export const CLAUDE_AGENTS = ['hud-frontend-builder', 'workers-backend-builder', 'db-qa-gatekeeper'];
export const READ_ONLY_AGENT = 'db-qa-gatekeeper';
export const BUILDERS = ['hud-frontend-builder', 'workers-backend-builder'];

/** Lista cerrada de herramientas válidas en agentes de Antigravity (ADR 0001). */
export const GEMINI_TOOLS = [
  'read_file', 'write_file', 'edit_file', 'run_command', 'invoke_subagent', 'send_message',
  'grep_search', 'list_dir', 'find_by_name', 'search_web', 'read_url_content',
];
/** Nombres que existen en agy pero NO valen en "tools" (alias heredados o herramientas de sistema). */
export const GEMINI_FORBIDDEN_TOOLS = {
  call_mcp_tool: 'no es válido en "tools" (ADR 0001): las herramientas MCP llegan por .agents/mcp_config.json',
  view_file: 'alias heredado de read_file',
  write_to_file: 'alias heredado de write_file',
  replace_file_content: 'alias heredado de edit_file',
  multi_replace_file_content: 'alias heredado de edit_file',
  sed_file: 'alias heredado',
  notebook_edit: 'alias heredado',
};

/** Herramientas de Claude Code conocidas. */
export const CLAUDE_TOOLS = new Set([
  'Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Glob', 'Grep', 'Bash', 'PowerShell',
  'WebFetch', 'WebSearch', 'TodoWrite', 'Task', 'Agent', 'Skill', 'ToolSearch', 'LSP',
  'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'TaskOutput', 'TaskStop', 'Monitor',
]);
export const CLAUDE_WRITE_TOOLS = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'PowerShell'];
/** Herramientas del servidor MCP agent-bus (agent-bus-mcp.mjs). */
export const BUS_TOOLS = ['read_board', 'claim_ticket', 'publish_handoff', 'dispatch_to_claude', 'dispatch_to_gemini'];

/** Hooks exigidos en .claude/settings.json: evento -> script y argumentos. */
export const CLAUDE_HOOKS = {
  SessionStart: { script: 'session-sync.mjs', args: ['--agent', 'claude'] },
  PreToolUse: { script: 'guard-vektor-rules.mjs', args: ['--agent', 'claude'] },
  WorktreeCreate: { script: 'worktree-create.mjs', args: [] },
  TaskCompleted: { script: 'quality-gate.mjs', args: ['--notify-gemini'] },
  SubagentStop: { script: 'quality-gate.mjs', args: ['--on', 'subagent-stop'] },
  Stop: { script: 'quality-gate.mjs', args: ['--on', 'stop'] },
};
export const CLAUDE_GUARD_TOOLS = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash', 'PowerShell'];
export const CLAUDE_SCRIPT_PREFIX = '${CLAUDE_PROJECT_DIR}/.orchestrator/scripts/';

/** Hooks exigidos en .agents/hooks.json (cwd = .agents/). */
export const GEMINI_HOOKS = {
  SessionStart: { script: 'session-sync.mjs', args: ['--agent', 'gemini'] },
  PreToolUse: { script: 'guard-vektor-rules.mjs', args: ['--agent', 'gemini'] },
  Stop: { script: 'dispatch-handoff.mjs', args: ['--from', 'gemini', '--detach'] },
};
/** Herramientas de escritura y ejecución de Antigravity que el matcher del guard debe cubrir. */
export const GEMINI_GUARD_TOOLS = [
  'write_file', 'edit_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content',
  'notebook_edit', 'sed_file', 'run_command', 'call_mcp_tool',
  // Ejecutan sin que el guard vea qué (evento init de agy 1.5.25): el guard las deniega,
  // pero solo si el matcher se las pasa (red team F0-009).
  'send_command_input', 'notebook_execution', 'run_workflow',
];
export const GEMINI_SCRIPT_PREFIX = '../.orchestrator/scripts/';
export const GEMINI_GUARD_MAX_TIMEOUT = 10;
/** Por debajo, el timeout de agy vence antes que el presupuesto propio del guard (1,5 s) más el arranque de Node: fail-open. */
export const GEMINI_GUARD_MIN_TIMEOUT = 3;
/** En Claude Code un hook que vence su timeout no bloquea: el guard necesita más que su presupuesto (4 s). */
export const CLAUDE_GUARD_MIN_TIMEOUT = 10;

/**
 * Otras raíces y archivos de los que Antigravity carga hooks o servidores sin
 * preguntar (docs de agy-customizations; .agent/, _agents/ y
 * .agents/plugins/<x>/hooks.json comprobados con agy 1.5.25). El repo solo usa
 * .agents/hooks.json y .agents/mcp_config.json.
 */
export const GEMINI_STRAY_ROOTS = ['.agent', '_agents', '_agent'];
export const GEMINI_STRAY_FILES = ['.agents/plugins.json', '.agents/skills.json'];
export const GEMINI_PLUGINS_DIR = '.agents/plugins';

/** SHA conocidos de actions/checkout con soporte SHA-256 (>= v6.0.3, ADR 0001). Igual que __tests__/ci-workflows.test.mjs. */
export const CHECKOUT_KNOWN = new Map([['3d3c42e5aac5ba805825da76410c181273ba90b1', 'v7.0.1']]);
export const CHECKOUT_MIN = 'v6.0.3';

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------

function readText(root, rel) {
  const p = join(root, ...rel.split('/'));
  if (!existsSync(p) || !statSync(p).isFile()) return null;
  return readFileSync(p, 'utf8');
}

/** Lee JSON; devuelve { data } o { error }. */
function readJson(root, rel) {
  const text = readText(root, rel);
  if (text === null) return { error: `${rel}: no existe` };
  if (text.charCodeAt(0) === 0xfeff) return { error: `${rel}: empieza por BOM (guárdalo como UTF-8 sin BOM)` };
  try {
    return { data: JSON.parse(text), text };
  } catch (err) {
    return { error: `${rel}: no es JSON válido (${err.message})` };
  }
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const sameList = (a, b) => Array.isArray(a) && a.length === b.length && a.every((x, i) => x === b[i]);

function unquote(s) {
  const t = String(s).trim();
  if (t.length >= 2 && ((t[0] === '"' && t.endsWith('"')) || (t[0] === "'" && t.endsWith("'")))) return t.slice(1, -1);
  return t;
}

function scalar(raw) {
  const v = raw.trim();
  if (v === 'true') return true;
  if (v === 'false') return false;
  const inline = /^\[(.*)\]$/.exec(v);
  if (inline) return inline[1].split(',').map(unquote).filter((x) => x !== '');
  return unquote(v);
}

/**
 * Frontmatter YAML mínimo: "clave: valor", listas en línea [a, b], listas en
 * bloque ("- x") y escalares de bloque (| o >). Devuelve { data, body, errors }.
 */
export function parseFrontmatter(text) {
  const errors = [];
  if (typeof text !== 'string') return { data: null, body: '', errors: ['archivo ilegible'] };
  if (text.charCodeAt(0) === 0xfeff) errors.push('empieza por BOM');
  const src = text.replace(/^﻿/, '').replace(/\r\n/g, '\n');
  const lines = src.split('\n');
  if (lines[0] !== '---') return { data: null, body: src, errors: [...errors, 'no empieza por un frontmatter (---)'] };
  const end = lines.indexOf('---', 1);
  if (end === -1) return { data: null, body: src, errors: [...errors, 'el frontmatter no se cierra (---)'] };
  const data = {};
  let listKey = null;
  let blockKey = null;
  let blockLines = [];
  let blockFold = false;
  const closeBlock = () => {
    if (blockKey) data[blockKey] = (blockFold ? blockLines.join(' ') : blockLines.join('\n')).trim();
    blockKey = null;
    blockLines = [];
  };
  for (let i = 1; i < end; i++) {
    const line = lines[i];
    if (blockKey) {
      if (line.trim() === '' || /^\s+/.test(line)) {
        blockLines.push(line.trim());
        continue;
      }
      closeBlock();
    }
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    const item = /^\s+-\s+(.*)$/.exec(line) || /^-\s+(.*)$/.exec(line);
    if (item && listKey) {
      data[listKey].push(unquote(item[1]));
      continue;
    }
    const m = /^([A-Za-z_][A-Za-z0-9_-]*):(?:\s+(.*))?$/.exec(line);
    if (!m) {
      errors.push(`línea ${i + 1} del frontmatter no se entiende: ${line.trim().slice(0, 60)}`);
      listKey = null;
      continue;
    }
    const [, key, rawValue = ''] = m;
    if (Object.prototype.hasOwnProperty.call(data, key)) errors.push(`clave repetida en el frontmatter: ${key}`);
    listKey = null;
    if (rawValue.trim() === '') {
      data[key] = [];
      listKey = key;
    } else if (/^[|>][-+]?$/.test(rawValue.trim())) {
      blockKey = key;
      blockFold = rawValue.trim().startsWith('>');
    } else {
      data[key] = scalar(rawValue);
    }
  }
  closeBlock();
  return { data, body: lines.slice(end + 1).join('\n'), errors };
}

/** Lista de herramientas: lista YAML o texto separado por comas. */
function toolList(v) {
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
  if (typeof v === 'string') return v.split(',').map((x) => x.trim()).filter(Boolean);
  return null;
}

function skillExists(root, name) {
  return /^[a-z0-9][a-z0-9-]*$/.test(name) && existsSync(join(root, '.agents', 'skills', name, 'SKILL.md'));
}

function scriptExists(root, name) {
  return existsSync(join(root, '.orchestrator', 'scripts', name));
}

// ---------------------------------------------------------------------------
// Agentes
// ---------------------------------------------------------------------------

function commonAgentChecks(rel, name, fm, problems) {
  for (const e of fm.errors) problems.push(`${rel}: ${e}`);
  if (!fm.data) return false;
  if (fm.data.name !== name) problems.push(`${rel}: "name" debe ser "${name}" (igual que el nombre del archivo); es ${JSON.stringify(fm.data.name ?? null)}`);
  if (typeof fm.data.description !== 'string' || fm.data.description.trim().length < 20) {
    problems.push(`${rel}: falta "description" (una frase que diga qué hace y cuándo usarlo)`);
  }
  if (!/PROJECT_CONSTITUTION\.md/.test(fm.body)) problems.push(`${rel}: las instrucciones deben remitir a PROJECT_CONSTITUTION.md`);
  return true;
}

/** Referencias a skills en el cuerpo (.agents/skills/<nombre>): todas deben existir. */
function bodySkillRefs(root, rel, body, problems) {
  const refs = [...body.matchAll(/\.(?:agents|claude)\/skills\/([a-z0-9][a-z0-9-]*)/g)].map((m) => m[1]);
  for (const s of new Set(refs)) if (!skillExists(root, s)) problems.push(`${rel}: cita el skill "${s}", que no existe en .agents/skills/`);
  return refs;
}

export function checkGeminiAgent(root, name) {
  const rel = `.agents/agents/${name}.md`;
  const problems = [];
  const text = readText(root, rel);
  if (text === null) return [`${rel}: no existe (agente de Antigravity obligatorio)`];
  const fm = parseFrontmatter(text);
  if (!commonAgentChecks(rel, name, fm, problems)) return problems;
  const d = fm.data;
  if (d.mainAgent !== true) problems.push(`${rel}: necesita "mainAgent: true" (sin él no se puede usar con agy --agent)`);
  if (d.subagent !== true) problems.push(`${rel}: necesita "subagent: true" (para invoke_subagent)`);
  if (!Array.isArray(d.tools) || d.tools.length === 0) {
    problems.push(`${rel}: "tools" debe ser una lista YAML no vacía de la lista cerrada (${GEMINI_TOOLS.join(', ')})`);
  } else {
    const seen = new Set();
    for (const t of d.tools) {
      if (seen.has(t)) problems.push(`${rel}: herramienta repetida en "tools": ${t}`);
      seen.add(t);
      if (Object.prototype.hasOwnProperty.call(GEMINI_FORBIDDEN_TOOLS, t)) problems.push(`${rel}: "${t}" ${GEMINI_FORBIDDEN_TOOLS[t]}`);
      else if (!GEMINI_TOOLS.includes(t)) problems.push(`${rel}: herramienta desconocida "${t}" (un nombre inválido hace fallar el agente). Válidas: ${GEMINI_TOOLS.join(', ')}`);
    }
  }
  const refs = bodySkillRefs(root, rel, fm.body, problems);
  if (refs.length === 0) problems.push(`${rel}: las instrucciones deben citar sus skills (.agents/skills/<nombre>)`);
  return problems;
}

export function checkClaudeAgent(root, name, { busServers = ['agent-bus'], readOnlyAgents = [READ_ONLY_AGENT] } = {}) {
  const rel = `.claude/agents/${name}.md`;
  const problems = [];
  const text = readText(root, rel);
  if (text === null) return [`${rel}: no existe (agente de Claude Code obligatorio)`];
  const fm = parseFrontmatter(text);
  if (!commonAgentChecks(rel, name, fm, problems)) return problems;
  const d = fm.data;
  const tools = toolList(d.tools);
  if (!tools || tools.length === 0) {
    problems.push(`${rel}: "tools" es obligatorio (sin él el agente hereda todas las herramientas, también las de escritura)`);
  } else {
    for (const t of tools) {
      const mcp = /^mcp__([A-Za-z0-9_-]+?)__([A-Za-z0-9_-]+)$/.exec(t);
      if (mcp) {
        if (!busServers.includes(mcp[1])) problems.push(`${rel}: "${t}" es de un servidor MCP que no está en .mcp.json`);
        else if (mcp[1] === 'agent-bus' && !BUS_TOOLS.includes(mcp[2])) problems.push(`${rel}: "${t}" no es una herramienta del bus (${BUS_TOOLS.join(', ')})`);
      } else if (!CLAUDE_TOOLS.has(t)) {
        problems.push(`${rel}: herramienta desconocida "${t}"`);
      }
    }
  }
  if (name === READ_ONLY_AGENT) {
    for (const t of CLAUDE_WRITE_TOOLS) if (tools?.includes(t)) problems.push(`${rel}: ${name} es de solo lectura y no puede tener ${t}`);
    for (const t of tools || []) if (/^mcp__/.test(t)) problems.push(`${rel}: ${name} es de solo lectura y no usa herramientas MCP (${t}); su veredicto lo aplica la sesión que lo invoca`);
    if (d.isolation !== undefined) problems.push(`${rel}: ${name} no escribe y no necesita "isolation"`);
    if (!readOnlyAgents.includes(name)) problems.push(`.orchestrator/guard.config.json: R8.agent_types debe incluir ${name} (limita su terminal a comandos de lectura)`);
  }
  if (BUILDERS.includes(name)) {
    if (d.isolation !== 'worktree') problems.push(`${rel}: los constructores trabajan en su worktree: falta "isolation: worktree"`);
    if (!tools?.includes('mcp__agent-bus__publish_handoff')) problems.push(`${rel}: falta mcp__agent-bus__publish_handoff en "tools" (sin él no puede entregar)`);
  }
  if (d.skills !== undefined) {
    const skills = toolList(d.skills);
    if (!skills) problems.push(`${rel}: "skills" debe ser una lista`);
    for (const s of skills || []) if (!skillExists(root, s)) problems.push(`${rel}: el skill "${s}" no existe en .agents/skills/`);
  }
  const refs = bodySkillRefs(root, rel, fm.body, problems);
  if (!toolList(d.skills)?.length && refs.length === 0) problems.push(`${rel}: debe cargar sus skills ("skills:" o citas a .claude/skills/<nombre>)`);
  return problems;
}

// ---------------------------------------------------------------------------
// Claude Code: .claude/settings.json
// ---------------------------------------------------------------------------

/** ¿El matcher de un hook (regex anclada) cubre este nombre de herramienta? */
export function matcherCovers(matcher, tool) {
  if (matcher === undefined || matcher === '' || matcher === '*') return true;
  if (typeof matcher !== 'string') return false;
  try {
    return new RegExp(`^(?:${matcher})$`).test(tool);
  } catch {
    return false;
  }
}

function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      re += '.*';
      i++;
      if (glob[i + 1] === '/') i++;
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

/** Regla "Tool(especificador)" -> { tool, spec } o null. */
function parseRule(rule) {
  if (typeof rule !== 'string') return null;
  const m = /^([A-Za-z_][A-Za-z0-9_-]*)(?:\((.*)\))?$/.exec(rule.trim());
  return m ? { tool: m[1], spec: m[2] } : null;
}

/** ¿La regla Bash(...) cubre este comando? (sintaxis "prefijo *", "prefijo:*" o exacta). */
export function bashRuleCovers(rule, command) {
  const r = parseRule(rule);
  if (!r || r.tool !== 'Bash') return false;
  if (r.spec === undefined || r.spec === '*' || r.spec === '') return true;
  let spec = r.spec;
  if (spec.endsWith(':*')) spec = `${spec.slice(0, -2)} *`;
  const re = new RegExp(`^${spec.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
  // "git push *" cubre también "git push" a secas.
  return re.test(command) || (spec.endsWith(' *') && command === spec.slice(0, -2));
}

/** ¿La regla Read(...) cubre este archivo de la raíz del repo? */
export function readRuleCovers(rule, file) {
  const r = parseRule(rule);
  if (!r || r.tool !== 'Read') return false;
  if (r.spec === undefined || r.spec === '') return true;
  let spec = r.spec.replace(/^\.\//, '');
  if (spec.startsWith('/') && !spec.startsWith('//')) spec = spec.slice(1);
  const re = globToRegExp(spec);
  return re.test(file);
}

/** Problemas de un handler en forma exec de Claude Code; null si no apunta a un script del orquestador. */
function claudeHandlerScript(h) {
  if (!isObj(h) || h.type !== 'command' || h.command !== 'node' || !Array.isArray(h.args) || typeof h.args[0] !== 'string') return null;
  if (!h.args[0].startsWith(CLAUDE_SCRIPT_PREFIX)) return null;
  return { script: h.args[0].slice(CLAUDE_SCRIPT_PREFIX.length), rest: h.args.slice(1) };
}

/** Comando o argumentos que imprimen "{}" (en Antigravity, "{}" en PreToolUse bloquea). */
function printsEmptyObject(text) {
  const t = String(text ?? '');
  return /(^|[\s;&|(])echo\b/i.test(t) || /(^|[\s;&|(])(?:printf|Write-Output|Write-Host)\b/i.test(t) || t.includes('{}');
}

export function checkClaudeSettings(root) {
  const rel = '.claude/settings.json';
  const { data, error } = readJson(root, rel);
  if (error) return [error];
  const problems = [];
  if (!isObj(data)) return [`${rel}: debe ser un objeto JSON`];

  if (!isObj(data.worktree) || data.worktree.baseRef !== 'fresh') problems.push(`${rel}: worktree.baseRef debe ser "fresh"`);
  if (data.disableAllHooks === true) problems.push(`${rel}: "disableAllHooks": true apaga el guard y la compuerta`);
  if (isObj(data.permissions) && data.permissions.defaultMode === 'bypassPermissions') {
    problems.push(`${rel}: permissions.defaultMode "bypassPermissions" aprueba cualquier comando sin preguntar`);
  }

  const hooks = isObj(data.hooks) ? data.hooks : null;
  if (!hooks) problems.push(`${rel}: falta "hooks"`);
  else {
    for (const [event, groups] of Object.entries(hooks)) {
      if (!Array.isArray(groups)) {
        problems.push(`${rel}: hooks.${event} debe ser una lista`);
        continue;
      }
      for (const g of groups) {
        for (const h of Array.isArray(g?.hooks) ? g.hooks : []) {
          if (!isObj(h) || h.type !== 'command') continue;
          if (h.command !== 'node' || !Array.isArray(h.args)) {
            problems.push(`${rel}: hooks.${event}: usa la forma exec ("command": "node", "args": [...]), no una línea de shell (${JSON.stringify(h.command).slice(0, 80)})`);
          }
          if ([h.command, ...(Array.isArray(h.args) ? h.args : [])].some(printsEmptyObject)) {
            problems.push(`${rel}: hooks.${event}: un hook no imprime "{}" ni usa echo (en Antigravity "{}" bloquea; aquí no hace falta)`);
          }
          const s = claudeHandlerScript(h);
          if (s && !scriptExists(root, s.script)) problems.push(`${rel}: hooks.${event}: el script .orchestrator/scripts/${s.script} no existe`);
        }
      }
    }
    for (const [event, want] of Object.entries(CLAUDE_HOOKS)) {
      const groups = Array.isArray(hooks[event]) ? hooks[event] : [];
      const matches = [];
      for (const g of groups) {
        for (const h of Array.isArray(g?.hooks) ? g.hooks : []) {
          const s = claudeHandlerScript(h);
          if (s && s.script === want.script && sameList(s.rest, want.args)) matches.push({ group: g, handler: h });
        }
      }
      if (matches.length === 0) {
        problems.push(`${rel}: falta el hook ${event} -> node ${CLAUDE_SCRIPT_PREFIX}${want.script}${want.args.length ? ' ' + want.args.join(' ') : ''} (forma exec)`);
        continue;
      }
      if (event === 'PreToolUse') {
        const ok = matches.some(({ group }) => CLAUDE_GUARD_TOOLS.every((t) => matcherCovers(group.matcher, t)));
        if (!ok) {
          const missing = CLAUDE_GUARD_TOOLS.filter((t) => !matches.some(({ group }) => matcherCovers(group.matcher, t)));
          problems.push(`${rel}: el matcher de PreToolUse del guard debe cubrir ${CLAUDE_GUARD_TOOLS.join(', ')} (faltan: ${missing.join(', ')})`);
        }
      }
      for (const { handler } of matches) {
        if (handler.timeout !== undefined && !(Number.isFinite(handler.timeout) && handler.timeout > 0)) problems.push(`${rel}: hooks.${event}: timeout inválido`);
        else if (event === 'PreToolUse' && handler.timeout !== undefined && handler.timeout < CLAUDE_GUARD_MIN_TIMEOUT) {
          problems.push(`${rel}: hooks.PreToolUse: el guard necesita "timeout" >= ${CLAUDE_GUARD_MIN_TIMEOUT} s o ninguno (es ${handler.timeout}; un hook que vence no bloquea)`);
        }
      }
    }
  }

  const perms = isObj(data.permissions) ? data.permissions : {};
  const deny = Array.isArray(perms.deny) ? perms.deny : [];
  const allow = Array.isArray(perms.allow) ? perms.allow : [];
  for (const f of ['.env', '.env.local', '.env.production', '.dev.vars', '.dev.vars.preview', 'sub/.env']) {
    if (!deny.some((r) => readRuleCovers(r, f))) problems.push(`${rel}: permissions.deny debe impedir leer ${f} (reglas Read de .env* y .dev.vars*)`);
  }
  const dangerous = ['git push --force origin develop', 'git push -f origin develop', 'git push origin develop', 'git reset --hard HEAD~1', 'rm -rf build'];
  for (const c of dangerous) {
    if (!deny.some((r) => bashRuleCovers(r, c))) problems.push(`${rel}: permissions.deny debe cubrir "${c}"`);
    const bad = allow.find((r) => bashRuleCovers(r, c));
    if (bad) problems.push(`${rel}: permissions.allow "${bad}" permite "${c}"`);
  }
  for (const r of allow) {
    if (r === 'Bash' || r === 'Bash(*)' || r === 'PowerShell' || r === 'PowerShell(*)') problems.push(`${rel}: permissions.allow "${r}" permite cualquier comando`);
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Antigravity: .agents/hooks.json
// ---------------------------------------------------------------------------

/** "node ../.orchestrator/scripts/x.mjs a b" -> { script, rest } o null. */
function geminiCommandScript(command) {
  if (typeof command !== 'string') return null;
  const parts = command.trim().split(/\s+/);
  if (parts[0] !== 'node' || !parts[1] || !parts[1].startsWith(GEMINI_SCRIPT_PREFIX)) return null;
  return { script: parts[1].slice(GEMINI_SCRIPT_PREFIX.length), rest: parts.slice(2) };
}

export function checkGeminiHooks(root) {
  const rel = '.agents/hooks.json';
  const { data, error } = readJson(root, rel);
  if (error) return [error];
  const problems = [];
  if (!isObj(data)) return [`${rel}: debe ser un objeto JSON (nombre de hook -> eventos)`];
  /** event -> [{ hookName, group, handler }] */
  const byEvent = {};
  for (const [hookName, spec] of Object.entries(data)) {
    if (!isObj(spec)) {
      problems.push(`${rel}: "${hookName}" debe ser un objeto`);
      continue;
    }
    const enabled = spec.enabled !== false;
    for (const [event, list] of Object.entries(spec)) {
      if (event === 'enabled') continue;
      if (!Array.isArray(list)) {
        problems.push(`${rel}: ${hookName}.${event} debe ser una lista`);
        continue;
      }
      const grouped = event === 'PreToolUse' || event === 'PostToolUse';
      for (const entry of list) {
        const handlers = grouped ? (Array.isArray(entry?.hooks) ? entry.hooks : []) : [entry];
        if (grouped && !Array.isArray(entry?.hooks)) problems.push(`${rel}: ${hookName}.${event} necesita { "matcher", "hooks": [...] }`);
        for (const h of handlers) {
          if (!isObj(h)) continue;
          if (h.type !== undefined && h.type !== 'command') problems.push(`${rel}: ${hookName}.${event}: type debe ser "command"`);
          if (printsEmptyObject(h.command)) problems.push(`${rel}: ${hookName}.${event}: un hook no imprime "{}" ni usa echo ("{}" en PreToolUse bloquea; para permitir, salida vacía)`);
          if (typeof h.command === 'string' && /\.orchestrator[\\/]scripts[\\/]/.test(h.command) && !h.command.includes(GEMINI_SCRIPT_PREFIX)) {
            problems.push(`${rel}: ${hookName}.${event}: los scripts se citan con ${GEMINI_SCRIPT_PREFIX}… (el hook corre en .agents/)`);
          }
          if (/[A-Za-z]:[\\/]|\$\{|%[A-Za-z_]+%/.test(String(h.command ?? ''))) problems.push(`${rel}: ${hookName}.${event}: sin rutas absolutas ni variables en el comando`);
          const s = geminiCommandScript(h.command);
          if (s && !scriptExists(root, s.script)) problems.push(`${rel}: ${hookName}.${event}: el script .orchestrator/scripts/${s.script} no existe`);
          (byEvent[event] ??= []).push({ hookName, enabled, group: grouped ? entry : null, handler: h, s });
        }
      }
    }
  }
  for (const [event, want] of Object.entries(GEMINI_HOOKS)) {
    const matches = (byEvent[event] || []).filter((x) => x.s && x.s.script === want.script && sameList(x.s.rest, want.args));
    const line = `node ${GEMINI_SCRIPT_PREFIX}${want.script} ${want.args.join(' ')}`;
    if (matches.length === 0) {
      problems.push(`${rel}: falta el hook ${event} -> ${line}`);
      continue;
    }
    if (!matches.some((x) => x.enabled)) problems.push(`${rel}: el hook ${event} (${line}) está desactivado ("enabled": false)`);
    if (event === 'PreToolUse') {
      const active = matches.filter((x) => x.enabled);
      const covered = (t) => active.some((x) => typeof x.group?.matcher === 'string' && x.group.matcher !== '' && matcherCovers(x.group.matcher, t));
      const missing = GEMINI_GUARD_TOOLS.filter((t) => !covered(t));
      if (missing.length) problems.push(`${rel}: el matcher del guard no cubre ${missing.join(', ')}`);
      for (const x of active) {
        try {
          new RegExp(x.group?.matcher ?? '');
        } catch {
          problems.push(`${rel}: el matcher del guard no es una expresión regular válida`);
        }
        // agy evalúa el matcher con RE2 (Go): sin lookaround ni referencias
        // atrás. JavaScript las acepta, pero agy no compilaría el matcher.
        if (typeof x.group?.matcher === 'string' && /\(\?<?[=!]|\\[1-9]|\\k</.test(x.group.matcher)) {
          problems.push(`${rel}: el matcher del guard usa lookaround o referencias atrás, que agy (RE2) no admite`);
        }
        const t = x.handler.timeout;
        if (!(Number.isFinite(t) && t >= GEMINI_GUARD_MIN_TIMEOUT && t <= GEMINI_GUARD_MAX_TIMEOUT)) {
          problems.push(`${rel}: el guard necesita "timeout" entre ${GEMINI_GUARD_MIN_TIMEOUT} y ${GEMINI_GUARD_MAX_TIMEOUT} s (es ${JSON.stringify(t ?? null)}; por defecto serían 30 s, con menos de ${GEMINI_GUARD_MIN_TIMEOUT} vence antes que el guard, y un hook que vence deja pasar la acción)`);
        }
      }
    }
  }
  return problems;
}

/**
 * Configuración de Antigravity fuera de .agents/hooks.json y
 * .agents/mcp_config.json: otras raíces (.agent/, _agents/, _agent/), plugins
 * (.agents/plugins/<x>/hooks.json y mcp_config.json, que se activan solos) y
 * registros (plugins.json, skills.json). Cualquiera de ellos ejecutaría
 * comandos o servidores que este validador no revisa.
 */
export function checkGeminiStray(root) {
  const problems = [];
  for (const d of GEMINI_STRAY_ROOTS) {
    if (existsSync(join(root, d))) problems.push(`${d}/: Antigravity también carga hooks y servidores de aquí; el repo solo usa .agents/`);
  }
  for (const f of GEMINI_STRAY_FILES) {
    if (existsSync(join(root, ...f.split('/')))) problems.push(`${f}: registra plugins o skills fuera de .agents/ (con sus hooks y servidores); el repo no lo usa`);
  }
  if (existsSync(join(root, ...GEMINI_PLUGINS_DIR.split('/')))) {
    problems.push(`${GEMINI_PLUGINS_DIR}/: cada plugin trae hooks y servidores que Antigravity activa sin preguntar; el repo no usa plugins`);
  }
  return problems;
}

// ---------------------------------------------------------------------------
// MCP
// ---------------------------------------------------------------------------

export function checkClaudeMcp(root) {
  const rel = '.mcp.json';
  const { data, error } = readJson(root, rel);
  if (error) return [error];
  const s = data?.mcpServers?.['agent-bus'];
  if (!isObj(s)) return [`${rel}: falta mcpServers["agent-bus"]`];
  const problems = [];
  if (s.type !== undefined && s.type !== 'stdio') problems.push(`${rel}: agent-bus debe ser "stdio"`);
  if (s.command !== 'node') problems.push(`${rel}: agent-bus debe lanzarse con "command": "node"`);
  const want = ['${CLAUDE_PROJECT_DIR:-.}/.orchestrator/scripts/agent-bus-mcp.mjs'];
  if (!sameList(s.args, want)) problems.push(`${rel}: agent-bus "args" debe ser ${JSON.stringify(want)} (con valor por defecto: sin él queda literal en claude -p)`);
  if (s.env?.VEKTOR_ORCHESTRATOR !== 'claude') problems.push(`${rel}: agent-bus necesita env.VEKTOR_ORCHESTRATOR = "claude"`);
  if (!scriptExists(root, 'agent-bus-mcp.mjs')) problems.push(`${rel}: .orchestrator/scripts/agent-bus-mcp.mjs no existe`);
  return problems;
}

export function checkGeminiMcp(root) {
  const rel = '.agents/mcp_config.json';
  const { data, error, text } = readJson(root, rel);
  if (error) return [error];
  const problems = [];
  if (text.includes('${')) problems.push(`${rel}: contiene "\${": Antigravity no expande variables (ADR 0001); usa rutas relativas a la raíz del repo`);
  const s = data?.mcpServers?.['agent-bus'];
  if (!isObj(s)) return [...problems, `${rel}: falta mcpServers["agent-bus"]`];
  if (s.command !== 'node') problems.push(`${rel}: agent-bus debe lanzarse con "command": "node"`);
  if (!sameList(s.args, ['.orchestrator/scripts/agent-bus-mcp.mjs'])) {
    problems.push(`${rel}: agent-bus "args" debe ser [".orchestrator/scripts/agent-bus-mcp.mjs"] (relativa a la raíz del repo, desde donde se lanza agy)`);
  }
  if (s.env?.VEKTOR_ORCHESTRATOR !== 'gemini') problems.push(`${rel}: agent-bus necesita env.VEKTOR_ORCHESTRATOR = "gemini"`);
  if (/[A-Za-z]:[\\/]|%[A-Za-z_]+%|\$[A-Za-z_]/.test(JSON.stringify(s))) problems.push(`${rel}: sin rutas absolutas ni variables de entorno`);
  return problems;
}

// ---------------------------------------------------------------------------
// Workflows
// ---------------------------------------------------------------------------

function semver(tag) {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(tag);
  return m ? [Number(m[1]), Number(m[2] || 0), Number(m[3] || 0)] : null;
}

export function semverGte(a, b) {
  const x = semver(a);
  const y = semver(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return true;
}

/** Problemas de actions/checkout en el texto de un workflow. */
export function checkoutProblemsIn(text, rel = 'workflow') {
  const problems = [];
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  lines.forEach((line, i) => {
    if (/^\s*#/.test(line)) return;
    const m = /^\s*(?:-\s+)?uses:\s*['"]?(actions\/checkout)(?:@([^\s'"#]*))?['"]?\s*(?:#\s*(.*))?$/.exec(line);
    if (!m) {
      if (/actions\/checkout/.test(line.replace(/#.*$/, ''))) problems.push(`${rel}:${i + 1}: referencia a actions/checkout que no se puede comprobar`);
      return;
    }
    const ref = m[2] ?? '';
    const comment = (m[3] ?? '').trim();
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(ref)) {
      problems.push(`${rel}:${i + 1}: actions/checkout@${ref || '(sin versión)'} no está fijado por SHA completo`);
      return;
    }
    const tag = CHECKOUT_KNOWN.get(ref);
    if (!tag) problems.push(`${rel}:${i + 1}: actions/checkout@${ref} no es un SHA conocido >= ${CHECKOUT_MIN} (añádelo a la lista tras verificarlo)`);
    else {
      if (!semverGte(tag, CHECKOUT_MIN)) problems.push(`${rel}:${i + 1}: actions/checkout ${tag} < ${CHECKOUT_MIN} (falla con repos SHA-256)`);
      if (!comment.startsWith(tag)) problems.push(`${rel}:${i + 1}: el comentario "${comment}" no coincide con ${tag}`);
    }
  });
  return problems;
}

export function checkWorkflows(root) {
  const dir = join(root, '.github', 'workflows');
  if (!existsSync(dir)) return [];
  const problems = [];
  for (const f of readdirSync(dir).filter((n) => /\.ya?ml$/i.test(n)).sort()) {
    problems.push(...checkoutProblemsIn(readFileSync(join(dir, f), 'utf8'), `.github/workflows/${f}`));
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Todo
// ---------------------------------------------------------------------------

function guardReadOnlyAgents(root) {
  const { data } = readJson(root, '.orchestrator/guard.config.json');
  const list = data?.rules?.R8?.agent_types;
  return Array.isArray(list) ? list : [];
}

function mcpServerNames(root) {
  const { data } = readJson(root, '.mcp.json');
  return isObj(data?.mcpServers) ? Object.keys(data.mcpServers) : [];
}

/** Ejecuta todas las comprobaciones. Devuelve la lista de problemas (vacía = todo bien). */
export function validateOrchestrator(root) {
  const problems = [];
  const busServers = mcpServerNames(root);
  const readOnlyAgents = guardReadOnlyAgents(root);
  for (const n of GEMINI_AGENTS) problems.push(...checkGeminiAgent(root, n));
  for (const n of CLAUDE_AGENTS) problems.push(...checkClaudeAgent(root, n, { busServers, readOnlyAgents }));
  problems.push(...checkClaudeSettings(root));
  problems.push(...checkGeminiHooks(root));
  problems.push(...checkGeminiStray(root));
  problems.push(...checkClaudeMcp(root));
  problems.push(...checkGeminiMcp(root));
  problems.push(...checkWorkflows(root));
  return problems;
}

function parseArgs(argv) {
  const opts = { root: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root') {
      opts.root = argv[++i];
      if (!opts.root) throw new Error('--root necesita una ruta');
    } else if (a.startsWith('--root=')) opts.root = a.slice(7);
    else throw new Error(`argumento desconocido: ${a}`);
  }
  return opts;
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`validate-orchestrator: ${err.message}\nuso: node .orchestrator/scripts/validate-orchestrator.mjs [--root <ruta>]\n`);
    process.exitCode = 2;
    return;
  }
  const root = resolve(opts.root ?? SCRIPT_REPO_ROOT);
  let problems;
  try {
    problems = validateOrchestrator(root);
  } catch (err) {
    process.stderr.write(`validate-orchestrator: no se pudo validar ${root}: ${err.message}\n`);
    process.exitCode = 2;
    return;
  }
  if (problems.length) {
    process.stderr.write(`validate-orchestrator: ${problems.length} problema(s):\n${problems.map((p) => `- ${p}`).join('\n')}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`validate-orchestrator: sin problemas (${GEMINI_AGENTS.length + CLAUDE_AGENTS.length} agentes, hooks, MCP y workflows revisados).\n`);
}

const norm = (p) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
if (process.argv[1] && norm(process.argv[1]) === norm(fileURLToPath(import.meta.url))) main();
