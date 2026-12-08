#!/usr/bin/env node
// quality-gate.mjs — compuerta de calidad del Dual-Orquestador (PLAN_MAESTRO
// 2.4, 3.4 y 3.5; ticket F0-008).
//
// Contrato con el bus (agent-bus-mcp.mjs, publish_handoff):
//   import { runGate } from './quality-gate.mjs'
//   await runGate({ root, ticketId, def }) -> { passed: boolean, report: string }
//   root = árbol de trabajo (checkout o worktree) a evaluar; def = definición
//   del ticket (.orchestrator/contracts/tickets/*.json).
//
// Pasos, en orden:
//   (a) árbol limpio (publish sube HEAD, no el árbol de trabajo);
//   (b) archivos cambiados = diff merge-base(origin/develop, HEAD)..HEAD,
//       tras un fetch de develop (sin red: último conocido, y se dice);
//   (c) todos dentro de def.allowed_files;
//   (d) guard-vektor-rules.mjs --audit --files <cambiados>;
//   (e) npm ci --prefer-offline si hay package-lock.json y falta node_modules
//       o cambió el hash del lockfile (guardado en node_modules/.vektor-lock-hash);
//   (f) npm run typecheck / lint / test si existen en package.json;
//   (g) el verify de cada criterio de aceptación (ver lib/gate/command.mjs).
// Si (a) falla, (e)-(g) se omiten: lo que se ejecutara no sería lo que se
// publica. Si (b) falla, (c) y (d) se omiten. Si (e) falla, (f) y (g) también.
//
// Tiempos límite por paso: DEFAULT_TIMEOUTS (lib/gate/steps.mjs), que se
// pueden cambiar en .orchestrator/config.json -> "gate": {"timeouts_ms": {...}}
// o en runGate({..., options: {timeouts}}). Claves: git, fetch, guard, deps,
// typecheck, lint, test, verify.
//
// Modos CLI:
//   node quality-gate.mjs --ticket <ID> [--root <dir>]   informe; exit 0 pasa, 1 falla, 2 error de uso
//       (la definición sale de loadTicketDefinitions del bus: definitions_ref si está configurado)
//   node quality-gate.mjs --on stop | --on subagent-stop  hook Stop/SubagentStop de Claude Code
//   node quality-gate.mjs --notify-gemini                 hook TaskCompleted de Claude Code
//
// Node puro, sin dependencias. Los procesos hijo nunca heredan stdout.

import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isMainModule, loadTicketDefinitions } from './bus.mjs';
import { DefinitionsError } from './lib/board.mjs';
import { GitError, loadConfig } from './lib/git-state.mjs';
import { notifyGemini, stopDecision } from './lib/gate/hooks.mjs';
import { childEnv } from './lib/gate/proc.mjs';
import { buildReport } from './lib/gate/report.mjs';
import {
  DEFAULT_TIMEOUTS, GUARD_SCRIPT, NPM_SCRIPTS, stepAllowedFiles, stepChangedFiles, stepCleanTree, stepDependencies, stepGuard,
  stepNpmScript, stepVerify,
} from './lib/gate/steps.mjs';
import { findGitRoot } from './lib/paths.mjs';
import { readStdinJson } from './lib/session/stdin.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

/** Tiempos límite: por defecto, luego config.gate.timeouts_ms, luego options.timeouts. */
export function resolveTimeouts(config, overrides) {
  const out = { ...DEFAULT_TIMEOUTS };
  for (const src of [config?.gate?.timeouts_ms, overrides]) {
    if (!src || typeof src !== 'object') continue;
    for (const [k, v] of Object.entries(src)) {
      if (Number.isFinite(v) && v > 0) out[k] = Math.floor(v);
    }
  }
  return out;
}

const skipped = (key, title, detail) => ({ key, title, status: 'skip', detail, ms: 0 });

/**
 * Ejecuta la compuerta sobre `root` para el ticket `ticketId` con su
 * definición `def`. Nunca lanza: un error interno es una compuerta fallida.
 * options: { timeouts, env (variables extra para los hijos), fetch (false = sin fetch) }.
 */
export async function runGate({ root, ticketId, def, options = {} } = {}) {
  const steps = [];
  const notes = [];
  let absRoot = root ? resolve(root) : null;
  // Entorno de los hijos; el informe oculta los valores con nombre de secreto.
  const env = childEnv(options?.env ?? {});
  try {
    if (!absRoot || !existsSync(absRoot)) {
      steps.push({ key: '0', title: 'Raíz evaluada', status: 'fail', detail: 'la raíz indicada no existe', ms: 0 });
      return { passed: false, report: buildReport({ ticketId, steps, passed: false, root: absRoot, env }) };
    }
    if (!def || typeof def !== 'object' || def.id !== ticketId) {
      steps.push({
        key: '0',
        title: 'Definición del ticket',
        status: 'fail',
        detail: def ? `la definición recibida es de ${def.id}, no de ${ticketId}` : `no hay definición de ${ticketId}`,
        fix: 'Comprueba el ID y que la rama tiene las definiciones de develop (.orchestrator/contracts/tickets/).',
        ms: 0,
      });
      return { passed: false, report: buildReport({ ticketId, steps, passed: false, root: absRoot, env }) };
    }
    let config;
    try {
      config = loadConfig(absRoot);
    } catch (err) {
      notes.push(`config.json no válido (${err.message.split('\n')[0]}); se usan los valores por defecto`);
      config = { remote: 'origin', state_branch: 'ops/state' };
    }
    const ctx = {
      root: absRoot,
      def,
      config,
      timeouts: resolveTimeouts(config, options.timeouts),
      env,
      fetch: options.fetch,
      guardScript: options.guardScript ?? GUARD_SCRIPT,
      changed: [],
    };

    const a = stepCleanTree(ctx);
    steps.push(a);
    const b = stepChangedFiles(ctx);
    steps.push(b);
    if (b.status === 'ok') {
      steps.push(stepAllowedFiles(ctx));
      steps.push(await stepGuard(ctx));
    } else {
      steps.push(skipped('c', 'Todos los archivos dentro de allowed_files', 'omitido: no se pudieron calcular los archivos cambiados (paso b)'));
      steps.push(skipped('d', 'Guardrail (guard-vektor-rules --audit)', 'omitido: no se pudieron calcular los archivos cambiados (paso b)'));
    }

    const verifyTitle = (ac) => (ac.verify ? `${ac.id} verify` : ac.id);
    const criteria = Array.isArray(def.acceptance_criteria) ? def.acceptance_criteria : [];
    if (a.status === 'fail') {
      const why = 'omitido: el árbol no está limpio y el resultado no correspondería a lo que se publica (paso a)';
      steps.push(skipped('e', 'Dependencias (npm ci)', why));
      for (const s of NPM_SCRIPTS) steps.push(skipped(`f:${s}`, `npm run ${s}`, why));
      for (const ac of criteria) steps.push(skipped(`g:${ac.id}`, verifyTitle(ac), why));
    } else {
      const e = await stepDependencies(ctx);
      steps.push(e);
      if (e.status === 'fail') {
        const why = 'omitido: sin dependencias instaladas (paso e)';
        for (const s of NPM_SCRIPTS) steps.push(skipped(`f:${s}`, `npm run ${s}`, why));
        for (const ac of criteria) steps.push(skipped(`g:${ac.id}`, verifyTitle(ac), why));
      } else {
        for (const s of NPM_SCRIPTS) steps.push(await stepNpmScript(ctx, s));
        for (const ac of criteria) steps.push(await stepVerify(ctx, ac));
      }
    }
    const passed = steps.every((s) => s.status !== 'fail');
    return { passed, report: buildReport({ ticketId, steps, passed, root: absRoot, notes, env }) };
  } catch (err) {
    steps.push({ key: '!', title: 'Error interno de la compuerta', status: 'fail', detail: String(err?.message ?? err), ms: 0 });
    return { passed: false, report: buildReport({ ticketId, steps, passed: false, root: absRoot, notes, env }) };
  }
}

// ---------------------------------------------------------------------------
// CLI

const USAGE = `Uso:
  node .orchestrator/scripts/quality-gate.mjs --ticket <ID> [--root <dir>]
  node .orchestrator/scripts/quality-gate.mjs --on stop|subagent-stop    (hook de Claude Code)
  node .orchestrator/scripts/quality-gate.mjs --notify-gemini            (hook TaskCompleted)`;

export function parseArgs(argv) {
  const out = { ticket: null, root: null, on: null, notify: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} necesita un valor`);
      return argv[++i];
    };
    if (a === '--ticket') out.ticket = val();
    else if (a === '--root') out.root = val();
    else if (a === '--on') out.on = val();
    else if (a === '--notify-gemini') out.notify = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else throw new Error(`opción desconocida: ${a}`);
  }
  if (out.on && !['stop', 'subagent-stop'].includes(out.on)) throw new Error('--on admite stop o subagent-stop');
  return out;
}

/** Escribe y sale cuando la salida se haya vaciado (tuberías asíncronas). */
function exitWith(code, text = '') {
  if (!text) process.exit(code);
  process.stdout.write(text, () => process.exit(code));
}

async function hookStop() {
  // Presupuesto < 3 s: si algo se atasca, se deja pasar.
  const guard = setTimeout(() => process.exit(0), 2800);
  guard.unref();
  let decision = null;
  try {
    const input = await readStdinJson({ timeoutMs: 800 });
    decision = stopDecision(input);
  } catch {
    decision = null; // la red de seguridad nunca bloquea por un error propio
  }
  clearTimeout(guard);
  exitWith(0, decision ? JSON.stringify(decision) : '');
}

async function hookNotify() {
  try {
    const input = await readStdinJson({ timeoutMs: 800 });
    notifyGemini(input, { scriptsDir: HERE });
  } catch {
    /* nunca bloquea */
  }
  exitWith(0);
}

async function manual(opts) {
  if (!opts.ticket) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const root = opts.root ? resolve(opts.root) : findGitRoot(process.cwd());
  if (!root) {
    process.stderr.write('No estás dentro de un repositorio Git (usa --root).\n');
    return 2;
  }
  // Las mismas definiciones que usa el bus al publicar: con config.definitions_ref,
  // las del ref confirmado (una rama no puede ampliar sus propios allowed_files).
  let info;
  try {
    info = loadTicketDefinitions(root);
  } catch (err) {
    process.stderr.write(`${err instanceof DefinitionsError || err instanceof GitError ? err.message : `Error: ${err.message}`}\n`);
    return 2;
  }
  if (info.warning) process.stderr.write(`AVISO: ${info.warning}\n`);
  const def = info.defs[opts.ticket];
  if (!def) {
    const where = info.source === 'ref' ? `el ref ${info.ref} (definitions_ref)` : `${root}/.orchestrator/contracts/tickets/`;
    process.stderr.write(`El ticket ${opts.ticket} no está definido en ${where}.\n`);
    return 2;
  }
  const r = await runGate({ root, ticketId: opts.ticket, def });
  await new Promise((done) => process.stdout.write(r.report, done));
  return r.passed ? 0 : 1;
}

async function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    // En modo hook no se puede saber; un error de uso nunca bloquea la sesión.
    process.stderr.write(`quality-gate: ${err.message}\n${USAGE}\n`);
    return argv.includes('--on') || argv.includes('--notify-gemini') ? 0 : 2;
  }
  if (opts.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (opts.on) return hookStop();
  if (opts.notify) return hookNotify();
  return manual(opts);
}

if (isMainModule(import.meta)) {
  main(process.argv.slice(2)).then((code) => {
    if (typeof code === 'number') process.exitCode = code;
  });
}
