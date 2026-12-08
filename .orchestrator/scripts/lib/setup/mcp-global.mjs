// Registro de agent-bus en la configuración MCP global de Antigravity
// (~/.gemini/config/mcp_config.json), para config.antigravity.mcp_scope = "global".
//
// - Conserva todos los demás servidores y claves del archivo.
// - Solo escribe si el bloque cambia; antes deja una copia .bak del original
//   que nunca se pisa (las siguientes van a .bak.1, .bak.2...).
// - Escritura atómica (temporal + rename) en el destino real si el archivo es
//   un enlace simbólico, con los permisos del archivo anterior.
// - Si el archivo no es JSON estricto (BOM, comentarios, comas finales...) o
//   no tiene la forma esperada, NO lo toca: el paso se aborta con la
//   explicación y el archivo queda intacto.

import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { toPosix } from '../paths.mjs';

export const SERVER_NAME = 'agent-bus';
export const MCP_SCOPES = ['workspace', 'global'];

/** Ámbito configurado en .orchestrator/config.json (antigravity.mcp_scope); por defecto "workspace". */
export function mcpScope(config) {
  const scope = config?.antigravity?.mcp_scope ?? 'workspace';
  if (!MCP_SCOPES.includes(scope)) {
    throw new Error(`config.json: antigravity.mcp_scope debe ser ${MCP_SCOPES.map((s) => `"${s}"`).join(' o ')}, no ${JSON.stringify(scope)}.`);
  }
  return scope;
}

export function globalMcpFile(home) {
  return join(home, '.gemini', 'config', 'mcp_config.json');
}

/** Bloque del servidor con la ruta absoluta del script en esta máquina. */
export function agentBusBlock(mainRoot) {
  return {
    command: 'node',
    args: [toPosix(join(mainRoot, '.orchestrator', 'scripts', 'agent-bus-mcp.mjs'))],
  };
}

export class McpConfigError extends Error {}

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** " (línea L, columna C)" si el error de JSON.parse la trae; nunca el texto citado. */
function jsonErrorWhere(err) {
  const m = /\(line (\d+) column (\d+)\)/.exec(String(err?.message ?? ''));
  return m ? ` (línea ${m[1]}, columna ${m[2]})` : '';
}

function sameJson(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Calcula el contenido nuevo sin escribir nada.
 * Devuelve { status: 'unchanged' | 'create' | 'update', data, original }.
 * Lanza McpConfigError si el archivo existe y no se puede fusionar sin riesgo.
 */
export function planMerge(file, block) {
  if (!existsSync(file)) {
    return { status: 'create', data: { mcpServers: { [SERVER_NAME]: block } }, original: null };
  }
  const original = readFileSync(file);
  const text = original.toString('utf8');
  // Un archivo "vacío" creado con PowerShell 5.1 (Out-File/Set-Content -Encoding utf8)
  // es solo la marca BOM y un salto de línea: no hay nada que perder.
  if (text.charCodeAt(0) === 0xfeff && text.slice(1).trim() === '') {
    return { status: 'update', data: { mcpServers: { [SERVER_NAME]: block } }, original };
  }
  if (text.charCodeAt(0) === 0xfeff) {
    throw new McpConfigError(
      `${file} empieza con una marca BOM y no es JSON estricto. No se toca para no estropearlo: guárdalo como UTF-8 sin BOM y vuelve a ejecutar setup:machine.`,
    );
  }
  let data;
  if (text.trim() === '') data = {};
  else {
    try {
      data = JSON.parse(text);
    } catch (err) {
      // El mensaje de JSON.parse de V8 a veces cita un trozo del texto
      // (..."TOKEN": 'valor"...) y este archivo guarda las claves de otros
      // servidores: solo se informa de la posición, nunca del contenido.
      throw new McpConfigError(
        `${file} no es JSON válido${jsonErrorWhere(err)}; puede tener comentarios, comillas simples o comas finales. No se toca para no perder tu configuración: corrígelo a mano y vuelve a ejecutar setup:machine.`,
      );
    }
  }
  if (!isPlainObject(data)) {
    throw new McpConfigError(`${file} no contiene un objeto JSON en la raíz. No se toca: corrígelo a mano.`);
  }
  if (data.mcpServers !== undefined && !isPlainObject(data.mcpServers)) {
    throw new McpConfigError(`${file}: "mcpServers" no es un objeto. No se toca: corrígelo a mano.`);
  }
  const current = data.mcpServers?.[SERVER_NAME];
  if (current !== undefined && !isPlainObject(current)) {
    throw new McpConfigError(`${file}: el servidor "${SERVER_NAME}" no es un objeto. No se toca: corrígelo a mano.`);
  }
  // Se conservan las claves propias del bloque existente (env, disabled...) y se fijan command y args.
  const merged = { ...(current ?? {}), ...block };
  if (current && sameJson(current, merged)) return { status: 'unchanged', data, original };
  const next = { ...data, mcpServers: { ...(data.mcpServers ?? {}), [SERVER_NAME]: merged } };
  return { status: 'update', data: next, original };
}

/**
 * Escritura atómica (temporal + rename) en el archivo real: si `file` es un
 * enlace simbólico (dotfiles), se escribe en su destino y el enlace se
 * conserva. Mantiene los permisos del archivo anterior.
 */
function writeAtomic(file, content) {
  let target = file;
  let mode;
  if (existsSync(file)) {
    target = realpathSync(file);
    mode = statSync(target).mode & 0o777;
  }
  mkdirSync(dirname(target), { recursive: true });
  const tmp = join(dirname(target), `.mcp_config.${process.pid}.${randomBytes(3).toString('hex')}.tmp`);
  writeFileSync(tmp, content, mode === undefined ? 'utf8' : { encoding: 'utf8', mode });
  try {
    if (mode !== undefined && process.platform !== 'win32') chmodSync(tmp, mode);
    renameSync(tmp, target);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * Copia de seguridad que nunca pisa otra: la primera es <archivo>.bak (el
 * original de verdad); si ya existe con otro contenido, <archivo>.bak.1, .2...
 * Si alguna copia existente ya tiene exactamente el contenido actual, no se
 * repite. Devuelve la ruta de la copia.
 */
function backupOnce(file, current) {
  for (let i = 0; i < 1000; i++) {
    const candidate = i === 0 ? `${file}.bak` : `${file}.bak.${i}`;
    if (existsSync(candidate)) {
      try {
        if (readFileSync(candidate).equals(current)) return candidate;
      } catch {
        /* ilegible: se busca otro nombre */
      }
      continue;
    }
    try {
      writeFileSync(candidate, current, { flag: 'wx', mode: statSync(file).mode & 0o777 });
      return candidate;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
  throw new McpConfigError(`Demasiadas copias ${file}.bak.*: ordénalas antes de volver a ejecutar setup:machine.`);
}

/**
 * Fusiona el bloque en el archivo global. Devuelve
 * { status: 'unchanged' | 'created' | 'updated', file, backup }.
 */
export function mergeGlobalMcp({ home, mainRoot, dryRun = false }) {
  const file = globalMcpFile(home);
  const plan = planMerge(file, agentBusBlock(mainRoot));
  if (plan.status === 'unchanged') return { status: 'unchanged', file, backup: null };
  if (dryRun) return { status: plan.status === 'create' ? 'would-create' : 'would-update', file, backup: null };
  const body = JSON.stringify(plan.data, null, 2) + '\n';
  const backup = plan.original ? backupOnce(file, plan.original) : null;
  writeAtomic(file, body);
  return { status: plan.original ? 'updated' : 'created', file, backup };
}
