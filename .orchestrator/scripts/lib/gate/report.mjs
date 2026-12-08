// Informe de la compuerta: texto legible para el agente, con lo importante
// primero (los fallos y cómo corregirlos), después el resumen de todos los
// pasos y al final la salida recortada de cada fallo. El bus lo recorta a
// 8000 caracteres (board.mjs trimReport); aquí se ajusta antes a REPORT_LIMIT
// para que ese recorte no se lleve la parte importante.
//
// El informe acaba en el historial de ops/state, que es público: se
// sustituyen la ruta de la raíz, cualquier carpeta personal y los valores de
// las variables de entorno con nombre de secreto por marcadores.

import { homedir } from 'node:os';
import { resolve } from 'node:path';

export const REPORT_LIMIT = 7600;
const OUTPUT_MAX_PER_STEP = 2000;

const TAG = { ok: '[ok]     ', fail: '[FALLA]  ', skip: '[omitido]' };

export function stepLabel(step) {
  const [k, rest] = String(step.key).split(':');
  return `(${k}) ${step.title}${rest && !step.title.includes(rest) ? ` ${rest}` : ''}`;
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Nombres de variables de entorno cuyo valor se trata como secreto. Los pasos
 * hijo (pruebas, verify) heredan el entorno del servidor MCP; si imprimen una
 * de estas variables, su valor no debe llegar al informe público.
 */
export const SECRET_ENV_NAME =
  /(TOKEN|SECRET|PASSW(OR)?D|PASSPHRASE|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CLIENT_?KEY|CREDENTIAL|AUTH|COOKIE|SESSION|SIGNING|WEBHOOK|VAPID|DSN|_PAT$|_KEY$|^KEY$)/i;
const SECRET_MIN_LENGTH = 8;

/** Valores de `env` que parecen secretos (por el nombre de la variable), del más largo al más corto. */
export function secretValues(env = {}) {
  const out = new Set();
  for (const [k, v] of Object.entries(env ?? {})) {
    if (typeof v === 'string' && v.trim().length >= SECRET_MIN_LENGTH && SECRET_ENV_NAME.test(k)) out.add(v.trim());
  }
  return [...out].sort((a, b) => b.length - a.length);
}

/**
 * Cualquier carpeta personal que quede tras sustituir la propia: C:\Users\x,
 * C:\\Users\\x (JSON), /c/Users/x (MSYS), /Users/x, /home/x, también con
 * nombres cortos 8.3 (PERSON~1) u otros usuarios. Solo al principio de una
 * ruta: src/components/Users/List.tsx no se toca.
 */
const HOME_ANYWHERE = /(?<![\w.~-])((?:[A-Za-z]:|\/[A-Za-z](?=[\\/]))?(?:\\\\|\\|\/)(?:Users|home)(?:\\\\|\\|\/))(?!<usuario>)([^\\/\s"'`<>|:*?]+)/gi;

/**
 * Sustituye rutas locales (raíz evaluada, carpeta personal) y valores secretos
 * del entorno (`env`) por marcadores.
 */
export function redactor(root, { env } = {}) {
  const pairs = [];
  for (const v of secretValues(env)) pairs.push([new RegExp(escapeRe(v), 'g'), '<secreto>']);
  const add = (p, mark) => {
    if (!p || p.length < 4) return;
    const variants = new Set([p, p.replace(/\\/g, '/'), p.replace(/\//g, '\\'), p.replace(/\\/g, '\\\\')]);
    // Estilo MSYS/Git Bash: C:\x -> /c/x.
    const drive = /^([A-Za-z]):[\\/]/.exec(p);
    if (drive) variants.add(`/${drive[1].toLowerCase()}/${p.slice(3).replace(/\\/g, '/')}`);
    // Del más largo al más corto: C:\\x antes que C:\x.
    for (const v of [...variants].sort((a, b) => b.length - a.length)) {
      pairs.push([new RegExp(escapeRe(v), process.platform === 'win32' || drive ? 'gi' : 'g'), mark]);
    }
  };
  if (root) add(resolve(root), '<raíz>');
  try {
    add(homedir(), '~');
  } catch {
    /* sin carpeta personal */
  }
  return (text) => {
    let s = String(text ?? '');
    for (const [re, mark] of pairs) s = s.replace(re, mark);
    return s.replace(HOME_ANYWHERE, (_, prefix) => `${prefix}<usuario>`);
  };
}

function indent(text, pad = '    ') {
  return text
    .split('\n')
    .map((l) => pad + l)
    .join('\n');
}

/** Conserva el final de un texto largo (los errores suelen estar al final). */
function tail(text, max) {
  const s = String(text ?? '').trim();
  if (s.length <= max) return s;
  return `…[${s.length - max} caracteres anteriores omitidos]…\n${s.slice(s.length - max)}`;
}

/**
 * Construye el informe. steps: resultados de lib/gate/steps.mjs.
 * Devuelve el texto (≤ REPORT_LIMIT caracteres).
 */
export function buildReport({ ticketId, steps, passed, root, notes = [], env = process.env }) {
  const redact = redactor(root, { env });
  const failed = steps.filter((s) => s.status === 'fail');
  const head = [
    `COMPUERTA DE CALIDAD ${ticketId}: ${passed ? 'PASA' : `FALLA (${failed.length} paso${failed.length === 1 ? '' : 's'} con error)`}`,
    ...notes.map((n) => `Nota: ${redact(n)}`),
  ];

  const failBlocks = failed.map((s) => {
    const lines = [`${TAG.fail} ${stepLabel(s)}: ${redact(s.detail)}`];
    if (s.inline) lines.push(indent(redact(s.inline), '  '));
    if (s.fix) lines.push(`    Cómo corregir: ${redact(s.fix)}`);
    return lines.join('\n');
  });

  const summary = ['PASOS:', ...steps.map((s) => `  ${TAG[s.status]} ${stepLabel(s)} — ${redact(s.detail)}`)];
  const footer = `Para probar la compuerta sin gastar intentos de publicación: node .orchestrator/scripts/quality-gate.mjs --ticket ${ticketId}`;

  const fixed = [
    head.join('\n'),
    failBlocks.length ? `\nFALLOS (corrige esto primero):\n${failBlocks.join('\n')}` : '',
    `\n${summary.join('\n')}`,
    `\n${footer}`,
  ].join('\n');

  // Salidas de los pasos fallidos con el espacio que quede.
  const withOutput = failed.filter((s) => s.output && String(s.output).trim());
  let outputs = '';
  if (withOutput.length) {
    const room = REPORT_LIMIT - fixed.length - 40 - withOutput.length * 60;
    const each = Math.min(OUTPUT_MAX_PER_STEP, Math.floor(room / withOutput.length));
    if (each > 200) {
      outputs =
        '\n\nSALIDA DE LOS PASOS FALLIDOS:\n' +
        withOutput.map((s) => `--- ${stepLabel(s)}\n${indent(tail(redact(s.output), each))}`).join('\n');
    }
  }
  // Orden final: cabecera y fallos, salidas (detalle de los fallos), resumen y pie.
  const firstPart = [head.join('\n'), failBlocks.length ? `\nFALLOS (corrige esto primero):\n${failBlocks.join('\n')}` : ''].join('\n');
  let text = `${firstPart}${outputs}\n\n${summary.join('\n')}\n\n${footer}\n`;
  if (text.length > REPORT_LIMIT) text = `${text.slice(0, REPORT_LIMIT - 40)}\n…[informe recortado]\n`;
  return text;
}
