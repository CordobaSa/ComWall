// Registro del bus en .orchestrator/.local/logs/<AAAA-MM-DD>.log.
// Nunca escribe en stdout (el servidor MCP reserva stdout para el protocolo)
// y nunca lanza: un fallo al registrar no puede romper una operación.

import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { localRoot } from './machine.mjs';

/** Carpeta de registros de la máquina (compartida por todos los worktrees). */
export function logsDir(root) {
  return join(localRoot(root), 'logs');
}

function safeJson(data) {
  try {
    return JSON.stringify(data);
  } catch {
    return '"<no serializable>"';
  }
}

/**
 * Añade una línea al registro del día. `level`: info | warn | error.
 * Devuelve la ruta escrita o null si no se pudo escribir.
 */
export function writeLog(root, level, component, message, data) {
  try {
    const now = new Date();
    const dir = logsDir(root);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${now.toISOString().slice(0, 10)}.log`);
    let line = `${now.toISOString()} ${String(level).toUpperCase()} [${component}] pid=${process.pid} ${message}`;
    if (data !== undefined) line += ' ' + safeJson(data);
    appendFileSync(file, line.replace(/\r?\n/g, ' ⏎ ') + '\n', 'utf8');
    return file;
  } catch {
    return null;
  }
}

/** Registrador con componente fijo: log.info(msg, data), log.warn(...), log.error(...). */
export function createLogger(root, component) {
  return {
    info: (msg, data) => writeLog(root, 'info', component, msg, data),
    warn: (msg, data) => writeLog(root, 'warn', component, msg, data),
    error: (msg, data) => writeLog(root, 'error', component, msg, data),
  };
}
