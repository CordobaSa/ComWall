#!/usr/bin/env node
// guard-vektor-rules.mjs — guardrail del Dual-Orquestador (PLAN_MAESTRO 3.6, ticket F0-004).
//
// Un motor de reglas (R1-R8, más R0 para rutas no canónicas) y tres modos:
//
//   node .orchestrator/scripts/guard-vektor-rules.mjs --agent claude
//       Hook PreToolUse de Claude Code. stdin: {session_id, cwd, hook_event_name,
//       tool_name, tool_input, agent_type?}. Bloquear = exit 2 con el motivo en
//       stderr. Permitir = exit 0 sin salida. Error interno = exit 2.
//
//   node .orchestrator/scripts/guard-vektor-rules.mjs --agent gemini
//       Hook PreToolUse de Antigravity. stdin: {conversationId, cwd,
//       workspacePaths, hookEventName, toolCall:{id,name,args}}. Bloquear =
//       {"decision":"deny","reason":...} en stdout y exit 0. En Antigravity
//       cualquier fallo de un hook deja pasar la acción (fail-open), así que todo
//       error interno, stdin inválido o tiempo agotado (presupuesto propio de
//       budget_ms.gemini, 1.5 s) responde deny.
//
//       PERMITIR = stdout VACÍO y exit 0. Comprobado el 2026-12-07 con agy 1.5.25
//       (Windows, repo SHA-256 temporal con .agents/hooks.json, `agy -p` lanzado
//       desde Node con spawn shell:false, --mode accept-edits, sin
//       --dangerously-skip-permissions, 2 ejecuciones con --log-file):
//         - stdout vacío      -> la escritura ocurre ("Created file."), sin errores
//                                de parseo en el log.
//         - stdout "{}"       -> la escritura se BLOQUEA: el modelo recibe
//                                "tool call denied by pre-tool hook: " (motivo
//                                vacío). Sin "decision", agy lo trata como deny.
//         - stdout deny       -> bloqueada con el motivo dado.
//       Repetido en orden inverso con el mismo resultado. Por eso aquí nunca se
//       imprime "{}" ni {"decision":"allow"} (que además no concede permisos,
//       ADR 0001): el silencio mantiene el comportamiento por defecto.
//
//   node .orchestrator/scripts/guard-vektor-rules.mjs --audit [--staged | --files a b ...] [--root <ruta>]
//       pre-commit y CI. Una línea por violación: "ruta:linea R<n> <mensaje>".
//       Exit 0 sin violaciones, 1 con violaciones, 2 si no pudo auditar.
//
// Opción común: --config <ruta> (por defecto .orchestrator/guard.config.json junto a este script).
//
// Robustez de los hooks (red team F0-004):
//   - stdin mayor que max_input_bytes (2 MiB) se bloquea en cuanto se supera,
//     sin evaluarlo.
//   - Las reglas son lineales en el tamaño de la entrada. Hasta
//     inline_max_bytes (32 KiB, lo normal) se evalúan en el hilo principal;
//     por encima, en un worker (lib/guard/hook-worker.mjs) y el hilo
//     principal solo vigila el presupuesto (budget_ms): si la evaluación se
//     atasca, el temporizador salta igualmente y se bloquea a tiempo, en lugar
//     de quedarse colgado y que Antigravity deje pasar la acción al vencer su
//     timeout. Una respuesta que llega fuera de presupuesto también bloquea.
// Node >= 24, solo módulos node:. Corre antes de npm install y en worktrees sin node_modules.

import process from 'node:process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

// Los módulos de reglas se cargan en el worker (hooks) o bajo demanda
// (--audit): el hilo principal de un hook arranca sin ellos.
const DEFAULT_CONFIG_PATH = fileURLToPath(new URL('../guard.config.json', import.meta.url));
const DEFAULT_BUDGET = { gemini: 1500, claude: 4000 };
// Tope de stdin (max_input_bytes en guard.config.json). Más grande se bloquea
// sin evaluar: revisarlo podría no caber en el presupuesto de tiempo.
const DEFAULT_MAX_INPUT = 2 * 1024 * 1024;
// Hasta este tamaño (inline_max_bytes) se evalúa en el hilo principal; por
// encima, en un worker que el temporizador puede adelantar.
const DEFAULT_INLINE_MAX = 32 * 1024;
const HEADER_CLAUDE = 'Command Wall guard: acción bloqueada.';

function parseArgs(argv) {
  const opts = { agent: null, audit: false, staged: false, files: null, root: null, config: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--agent') opts.agent = argv[++i];
    else if (a.startsWith('--agent=')) opts.agent = a.slice(8);
    else if (a === '--audit') opts.audit = true;
    else if (a === '--staged') opts.staged = true;
    else if (a === '--root') opts.root = argv[++i];
    else if (a === '--config') opts.config = argv[++i];
    else if (a === '--files') {
      opts.files = [];
      while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) opts.files.push(argv[++i]);
    } else throw new Error(`argumento desconocido: ${a}`);
  }
  if (opts.audit && opts.agent) throw new Error('usa --audit o --agent, no ambos');
  if (!opts.audit && opts.agent !== 'claude' && opts.agent !== 'gemini') {
    throw new Error('uso: --agent claude | --agent gemini | --audit [--staged | --files ...] [--root <ruta>]');
  }
  if (opts.staged && opts.files) throw new Error('usa --staged o --files, no ambos');
  return opts;
}

let finished = false;
function finish(code, out = '', err = '') {
  if (finished) return;
  finished = true;
  let pending = 0;
  const done = () => {
    if (--pending <= 0) process.exit(code);
  };
  if (out) {
    pending++;
    process.stdout.write(out, done);
  }
  if (err) {
    pending++;
    process.stderr.write(err, done);
  }
  if (pending === 0) process.exit(code);
}

// Sin salto de línea final: es exactamente la forma comprobada con agy.
function denyJson(reason) {
  return JSON.stringify({ decision: 'deny', reason });
}

/**
 * Lee stdin con un tope de bytes. onDone(raw) al cerrar; onTooBig(bytes) en
 * cuanto se supera el tope (sin esperar al final).
 */
function readStdin(maxBytes, onProgress, onDone, onTooBig, onError) {
  const chunks = [];
  let total = 0;
  let stopped = false;
  process.stdin.on('data', (c) => {
    if (stopped) return;
    total += c.length;
    if (total > maxBytes) {
      stopped = true;
      onTooBig(total);
      return;
    }
    chunks.push(c);
    onProgress(total);
  });
  process.stdin.on('end', () => {
    if (!stopped) onDone(Buffer.concat(chunks).toString('utf8'));
  });
  process.stdin.on('error', (err) => {
    if (!stopped) onError(err);
  });
}

/** Presupuesto y tope de entrada leídos del JSON sin validar (la validación completa la hace el worker). */
function quickLimits(path, agent) {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    const inlineMax = Number(raw?.inline_max_bytes);
    return {
      budget: Number(raw?.budget_ms?.[agent]) || DEFAULT_BUDGET[agent],
      maxBytes: Number(raw?.max_input_bytes) || DEFAULT_MAX_INPUT,
      inlineMax: Number.isFinite(inlineMax) && inlineMax >= 0 ? inlineMax : DEFAULT_INLINE_MAX,
    };
  } catch {
    return { budget: DEFAULT_BUDGET[agent], maxBytes: DEFAULT_MAX_INPUT, inlineMax: DEFAULT_INLINE_MAX };
  }
}

function runHook(agent, argv) {
  const failClosed = (msg) => {
    if (agent === 'gemini') {
      finish(0, denyJson(`Command Wall guard (error interno, se bloquea por seguridad): ${msg}. Cómo hacerlo bien: reintenta; si persiste, avisa a una persona para revisar .orchestrator/scripts/guard-vektor-rules.mjs.`));
    } else {
      finish(2, '', `${HEADER_CLAUDE}\nError interno del guardrail, se bloquea por seguridad: ${msg}\nCómo hacerlo bien: reintenta; si persiste, avisa a una persona para revisar .orchestrator/scripts/guard-vektor-rules.mjs.\n`);
    }
  };
  const block = (lines) => {
    if (agent === 'gemini') finish(0, denyJson(`Command Wall guard: ${lines.join(' | ')}`));
    else finish(2, '', `${HEADER_CLAUDE}\n${lines.map((l) => `- ${l}`).join('\n')}\n`);
  };

  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    failClosed(err.message);
    return;
  }
  const configPath = opts.config ? resolve(opts.config) : DEFAULT_CONFIG_PATH;
  const { budget, maxBytes, inlineMax } = quickLimits(configPath, agent);
  const timeout = () => failClosed(`tiempo agotado (${budget} ms) evaluando la acción`);
  // El temporizador vive en el hilo principal: salta si stdin no se cierra o
  // si la evaluación en el worker se atasca.
  const timer = setTimeout(timeout, budget);
  const respond = (lines) => {
    clearTimeout(timer);
    // Una respuesta tardía nunca permite: el llamador ya podría haber vencido su timeout.
    if (performance.now() > budget) timeout();
    else if (lines.length === 0) finish(0); // permitir: sin salida (ver cabecera para el caso de Antigravity)
    else block(lines);
  };

  // Entradas grandes: evaluación en un worker, lanzado en cuanto el stdin
  // supera inline_max_bytes (carga módulos mientras termina la lectura).
  let worker = null;
  let answered = false;
  const startWorker = () => {
    if (worker) return;
    worker = new Worker(new URL('./lib/guard/hook-worker.mjs', import.meta.url), {
      workerData: { agent, configPath },
      // Lo que el worker imprima no debe llegar al stdout del hook (Antigravity lo leería como respuesta).
      stdout: true,
      stderr: true,
    });
    worker.once('message', (msg) => {
      answered = true;
      if (!msg || msg.ok !== true || !Array.isArray(msg.lines)) failClosed(msg && msg.message ? msg.message : 'respuesta inválida del evaluador');
      else respond(msg.lines);
    });
    worker.once('error', (e) => failClosed(e && e.message ? e.message : String(e)));
    worker.once('exit', (code) => {
      if (!answered) failClosed(`el evaluador terminó sin responder (código ${code})`);
    });
  };

  readStdin(
    maxBytes,
    (total) => {
      if (total > inlineMax) {
        try {
          startWorker();
        } catch (e) {
          failClosed(e && e.message ? e.message : String(e));
        }
      }
    },
    async (raw) => {
      try {
        if (worker) {
          worker.postMessage(raw);
          return;
        }
        // Entradas pequeñas (lo normal): en este hilo, sin el coste de arrancar
        // un worker. Las reglas son lineales, así que cabe de sobra en el presupuesto.
        const { evaluateRaw } = await import('./lib/guard/evaluate.mjs');
        respond(evaluateRaw(agent, raw, configPath));
      } catch (e) {
        clearTimeout(timer);
        failClosed(e && e.message ? e.message : String(e));
      }
    },
    (bytes) => {
      clearTimeout(timer);
      block([`R0 Entrada demasiado grande: la acción ocupa más de ${maxBytes} bytes (${bytes} leídos) y no se puede revisar a tiempo. Cómo hacerlo bien: divide el contenido en escrituras o comandos más pequeños.`]);
    },
    (err) => failClosed(err && err.message ? err.message : String(err)),
  );
}

async function runAuditMode(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    finish(2, '', `guard --audit: ${err.message}\n`);
    return;
  }
  try {
    const [{ findGitRoot, SCRIPT_REPO_ROOT }, { loadConfig }, { runAudit }, { formatViolation }] = await Promise.all([
      import('./lib/paths.mjs'),
      import('./lib/guard/config.mjs'),
      import('./lib/guard/audit.mjs'),
      import('./lib/guard/rules.mjs'),
    ]);
    const cfg = loadConfig(opts.config ? resolve(opts.config) : DEFAULT_CONFIG_PATH);
    const root = opts.root ? resolve(opts.root) : findGitRoot(process.cwd()) || SCRIPT_REPO_ROOT;
    const { results, scanned } = runAudit(root, cfg, { staged: opts.staged, files: opts.files });
    const out = results.map(({ rel, v }) => `${rel}:${v.line ?? 1} ${formatViolation(v)}`).join('\n');
    const files = new Set(results.map((r) => r.rel)).size;
    const summary = results.length
      ? `guard --audit: ${results.length} violación(es) en ${files} archivo(s) de ${scanned} revisados.\n`
      : `guard --audit: sin violaciones (${scanned} archivos revisados).\n`;
    finish(results.length ? 1 : 0, out ? out + '\n' : '', summary);
  } catch (err) {
    const detail = err && err.stderr ? String(err.stderr).trim() : '';
    finish(2, '', `guard --audit: no se pudo auditar: ${err.message}${detail ? `\n${detail}` : ''}\n`);
  }
}

const argv = process.argv.slice(2);
const agentIdx = argv.indexOf('--agent');
const agentArg = agentIdx !== -1 ? argv[agentIdx + 1] : (argv.find((a) => a.startsWith('--agent=')) || '').slice(8) || null;
if (argv.includes('--audit')) await runAuditMode(argv);
else if (agentArg === 'gemini' || agentArg === 'claude') runHook(agentArg, argv);
else finish(2, '', 'uso: guard-vektor-rules.mjs --agent claude | --agent gemini | --audit [--staged | --files a b ...] [--root <ruta>] [--config <ruta>]\n');
