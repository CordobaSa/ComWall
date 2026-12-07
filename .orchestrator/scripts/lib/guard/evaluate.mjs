// Evaluación de un stdin de hook ya leído. La usan el hilo principal (entradas
// pequeñas) y hook-worker.mjs (entradas grandes, con el temporizador a salvo).

import { loadConfig } from './config.mjs';
import { evaluateClaude, evaluateGemini, formatAll } from './hooks.mjs';

const cache = new Map();

/** Configuración validada (una vez por proceso o worker). */
export function configFor(configPath) {
  if (!cache.has(configPath)) cache.set(configPath, loadConfig(configPath));
  return cache.get(configPath);
}

/**
 * Devuelve las líneas de violación (vacío = permitir). Lanza Error ante un
 * stdin inválido o una configuración rota: quien llama falla cerrado.
 */
export function evaluateRaw(agent, raw, configPath) {
  const cfg = configFor(configPath);
  if (typeof raw !== 'string' || raw.trim() === '') throw new Error('stdin vacío');
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    throw new Error('stdin no es JSON válido');
  }
  const list = agent === 'gemini' ? evaluateGemini(input, { cfg }) : evaluateClaude(input, { cfg });
  return formatAll(list);
}
