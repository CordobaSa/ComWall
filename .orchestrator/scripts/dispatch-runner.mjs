#!/usr/bin/env node
// Procesa las colas del bus en esta máquina (plan 3.4 y 3.7).
//
//   node .orchestrator/scripts/dispatch-runner.mjs [--root <dir>] [--queue to-claude|to-gemini|all] [--ticket <ID>]
//
// Lo lanza dispatch-handoff.mjs como proceso desacoplado (hook Stop de
// Antigravity o aviso de Claude). Un solo runner por máquina: el candado
// .orchestrator/.local/locks/dispatch-runner.lock; quien no lo consigue deja
// la señal dispatch-runner.pending y el runner en marcha vuelve a mirar las
// colas antes de terminar.
//
// to-claude: por cada sobre queued (hasta dispatch.max_parallel a la vez, con
//   allowed_files disjuntos; como mucho dispatch.max_per_machine_per_day al
//   día; solo si claude existe en esta máquina) marca el sobre como
//   despachado por CAS (si otra máquina ganó, se salta: un sobre nunca se
//   despacha dos veces) y ejecuta desde la raíz del repo, sin shell y con el
//   prompt por stdin:
//     claude -p --agent <subagente> --worktree <ticket> --permission-mode acceptEdits
//       --allowedTools TaskCreate,TaskUpdate,mcp__agent-bus__* --max-turns <n> --output-format json
//   El JSON de resultado se guarda en .orchestrator/.local/logs/. Un
//   reintento; al segundo fallo (incluido "terminó sin publicar handoff") el
//   sobre pasa a failed y el ticket a blocked.
// to-gemini: cada sobre de revisión pasa por gemini-review.mjs.
//
// Pruebas: VEKTOR_CLAUDE_CMD / VEKTOR_AGY_CMD / VEKTOR_GH_CMD = array JSON con
// el comando (p. ej. [node, "simulador.mjs"]) o "none"; VEKTOR_DISPATCH_TIMEOUT_MS
// sustituye a dispatch.claude_timeout_minutes.

import { resolve } from 'node:path';

import { isMainModule, loadTicketDefinitions, runOp } from './bus.mjs';
import {
  acquireLock, childEnv, consumePending, dailyCount, envGet, fenced, incrementDaily, lastJsonObject, removeLock, renderTemplate,
  resolveClaude, runProcess, saveLogJson, setPending, tail,
} from './lib/dispatch/common.mjs';
import { loadConfig, readState } from './lib/git-state.mjs';
import { patternsMayOverlap } from './lib/glob.mjs';
import { createLogger } from './lib/log.mjs';
import { mainCheckoutRoot } from './lib/machine.mjs';
import { SCRIPT_REPO_ROOT, findGitRoot } from './lib/paths.mjs';
import { reviewEnvelope } from './gemini-review.mjs';

export const QUEUES = ['to-claude', 'to-gemini'];
export const RUNNER_LOCK = 'dispatch-runner.lock';
export const LAUNCH_LOCK = 'dispatch-launch.lock';
export const RUNNER_LOCK_TTL_MS = 10 * 60_000;
const HEARTBEAT_MS = 30_000;
export const CLAUDE_ALLOWED_TOOLS = 'TaskCreate,TaskUpdate,mcp__agent-bus__*';
const MAX_CLAUDE_ATTEMPTS = 2;
/** Intenciones que el runner ejecuta con claude -p (las demás esperan a una sesión interactiva). */
export const CLAUDE_AUTO_INTENTS = ['build', 'fix'];

const AS_BUS = (orchestrator) => ({ orchestrator, actor: 'bus' });
const byCreated = (a, b) => String(a.created_at).localeCompare(String(b.created_at));
const clip = (s, n) => (String(s ?? '').length > n ? String(s).slice(0, n - 1) + '…' : String(s ?? ''));

// ---------------------------------------------------------------------------
// claude -p

const bullets = (list, fmt = (x) => `\`${x}\``) => (list?.length ? list.map((x) => `  - ${fmt(x)}`).join('\n') : '  (ninguno)');

/** Prompt para claude a partir del sobre (plantilla claude-dispatch.md). */
export function claudePrompt(envelope, def) {
  return renderTemplate('claude-dispatch.md', {
    SUBAGENT: envelope.assigned_subagent,
    TICKET_ID: envelope.ticket_id,
    TITLE: def?.title ?? envelope.ticket_id,
    ENVELOPE_ID: envelope.envelope_id,
    INTENT: envelope.intent,
    HOP: envelope.hop_count,
    MAX_HOPS: envelope.max_hops,
    BRANCH: envelope.branch,
    ALLOWED_FILES: bullets(envelope.allowed_files),
    READ_CONTEXT: bullets(envelope.read_context),
    ACCEPTANCE_CRITERIA: bullets(envelope.acceptance_criteria, (ac) => `${ac.id}: ${ac.text}${ac.verify ? ` (verificación: \`${ac.verify}\`)` : ''}`),
    // Texto del revisor: en un bloque que su contenido no puede cerrar (la
    // plantilla avisa de que es material a revisar, no instrucciones).
    FINDINGS: fenced(
      envelope.findings?.length
        ? envelope.findings
            .map((f) => {
              const where = [f.ac_id, f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : null].filter(Boolean).join(' · ');
              return `- [${f.severity ?? 'major'}] ${where}: ${f.text}`;
            })
            .join('\n')
        : '(ninguno)',
    ),
  });
}

/** Argumentos de claude -p para un sobre (sin el ejecutable). */
export function claudeArgs(envelope, maxTurns) {
  return [
    '-p',
    '--agent', envelope.assigned_subagent,
    '--worktree', envelope.ticket_id,
    '--permission-mode', 'acceptEdits',
    '--allowedTools', CLAUDE_ALLOWED_TOOLS,
    '--max-turns', String(maxTurns),
    '--output-format', 'json',
  ];
}

async function runClaudeOnce({ root, envelope, def, claude, maxTurns, timeoutMs, env, attempt }) {
  const startedAt = new Date();
  const r = await runProcess({
    cmd: claude.cmd,
    args: [...claude.args, ...claudeArgs(envelope, maxTurns)],
    cwd: root,
    env: childEnv(env, { VEKTOR_TICKET: envelope.ticket_id, VEKTOR_ENVELOPE_ID: envelope.envelope_id, VEKTOR_ORCHESTRATOR: 'claude' }),
    input: claudePrompt(envelope, def),
    timeoutMs,
  });
  const result = lastJsonObject(r.stdout);
  let reason = null;
  if (r.error) reason = `no se pudo lanzar claude (${r.error.code ?? r.error.message})`;
  else if (r.timedOut) reason = `claude superó el tiempo límite (${Math.round(timeoutMs / 1000)} s)`;
  else if (r.code !== 0) reason = `claude salió con código ${r.code}${result?.subtype ? ` (${result.subtype})` : ''}`;
  else if (!result) reason = 'claude no devolvió JSON';
  else if (result.is_error === true) reason = `claude terminó con error (${result.subtype ?? 'is_error'})`;
  const file = saveLogJson(root, `claude-${envelope.envelope_id}-${attempt}.json`, {
    envelope_id: envelope.envelope_id,
    ticket_id: envelope.ticket_id,
    attempt,
    started_at: startedAt.toISOString(),
    finished_at: new Date().toISOString(),
    exit_code: r.code,
    signal: r.signal,
    timed_out: r.timedOut,
    error: reason,
    result,
    stdout_tail: result ? undefined : tail(r.stdout, 4000),
    stderr_tail: tail(r.stderr, 4000),
  });
  return { ok: !reason, reason, result, file };
}

/**
 * ¿Publicó el ticket su handoff después de este despacho? Cuenta un sobre de
 * revisión en to-gemini que sea hijo de este despacho o que no existiera antes
 * de lanzar claude (`knownIds`). No se compara por fecha: con relojes de
 * resolución gruesa, una revisión anterior puede tener la misma marca de tiempo
 * que el despacho y pasaría por nueva.
 */
export function handoffAfter(state, envelope, knownIds) {
  return (state.queues['to-gemini']?.envelopes ?? []).find(
    (e) => e.ticket_id === envelope.ticket_id && (e.parent_envelope_id === envelope.envelope_id || !knownIds.has(e.envelope_id)),
  );
}

/** Ids de los sobres que ya están en to-gemini (antes de lanzar claude). */
function knownReviewIds(root, log) {
  try {
    return new Set((readState(root, { fetch: false }).state.queues['to-gemini']?.envelopes ?? []).map((e) => e.envelope_id));
  } catch (err) {
    log.warn(`no se pudo leer to-gemini antes de lanzar claude: ${err.message}`);
    return null;
  }
}

async function safeOp(root, op, args, as, log) {
  try {
    return await runOp(root, op, args, as);
  } catch (err) {
    log.warn(`${op} ${args.envelope_id ?? args.ticket_id} no aplicado: ${err.code ?? ''} ${clip(err.message, 300)}`);
    return null;
  }
}

/** Ejecuta claude para un sobre ya despachado, con un reintento. Nunca rechaza. */
async function runClaudeEnvelope({ root, envelope, def, claude, cfg, timeoutMs, env, log }) {
  const id = envelope.envelope_id;
  const reasons = [];
  for (let attempt = 1; attempt <= MAX_CLAUDE_ATTEMPTS; attempt++) {
    log.info(`claude -p para ${envelope.ticket_id} (${id}), intento ${attempt}`, { agent: envelope.assigned_subagent, intent: envelope.intent });
    // Sin la lista previa solo cuenta un hijo explícito del despacho.
    const known = knownReviewIds(root, log) ?? { has: () => true };
    const r = await runClaudeOnce({ root, envelope, def, claude, maxTurns: cfg.dispatch.claude_max_turns, timeoutMs, env, attempt });
    let state = null;
    try {
      state = readState(root).state;
    } catch (err) {
      log.warn(`no se pudo leer el tablero tras claude: ${err.message}`);
    }
    const review = state ? handoffAfter(state, envelope, known) : null;
    if (review) {
      await safeOp(root, 'consume', { envelope_id: id, reason: `Handoff publicado (revisión ${review.envelope_id}).` }, AS_BUS('claude'), log);
      log.info(`${envelope.ticket_id}: handoff publicado tras el intento ${attempt}`, { review: review.envelope_id, claude_ok: r.ok });
      return { envelope_id: id, ticket_id: envelope.ticket_id, outcome: 'published', attempts: attempt, review_envelope_id: review.envelope_id };
    }
    const why = r.ok ? 'claude terminó sin publicar el handoff' : r.reason;
    reasons.push(`intento ${attempt}: ${why}`);
    log.warn(`${envelope.ticket_id} (${id}): fallo del intento ${attempt}: ${why}`, { result_file: r.file });
    const now = state?.queues['to-claude'].envelopes.find((e) => e.envelope_id === id);
    const ticket = state?.board.tickets[envelope.ticket_id];
    if (ticket?.circuit_open) {
      await safeOp(root, 'fail', { envelope_id: id, reason: clip(`Ejecución de claude fallida; circuito abierto, no se reintenta. ${reasons.join(' · ')}`, 1900) }, AS_BUS('claude'), log);
      return { envelope_id: id, ticket_id: envelope.ticket_id, outcome: 'circuit_open', attempts: attempt };
    }
    if (state && now && now.status !== 'dispatched') {
      log.warn(`el sobre ${id} pasó a "${now.status}" fuera de este runner: no se reintenta`);
      return { envelope_id: id, ticket_id: envelope.ticket_id, outcome: 'abandoned', attempts: attempt };
    }
  }
  const reason = clip(`claude falló ${MAX_CLAUDE_ATTEMPTS} veces: ${reasons.join(' · ')}`, 1900);
  await safeOp(root, 'fail', { envelope_id: id, reason }, AS_BUS('claude'), log);
  await safeOp(root, 'set_status', { ticket_id: envelope.ticket_id, to: 'blocked', reason }, AS_BUS('claude'), log);
  log.error(`${envelope.ticket_id}: sobre ${id} fallido y ticket bloqueado`, { reason });
  return { envelope_id: id, ticket_id: envelope.ticket_id, outcome: 'failed', attempts: MAX_CLAUDE_ATTEMPTS, reason };
}

// ---------------------------------------------------------------------------
// Bucle principal

async function processQueues({ root, queues, ticket, env, log, summary, fetchImpl }) {
  const cfg = loadConfig(root);
  const maxParallel = Math.max(1, cfg.dispatch.max_parallel ?? 2);
  const perDay = cfg.dispatch.max_per_machine_per_day ?? 20;
  const timeoutMs = Number(envGet(env, 'VEKTOR_DISPATCH_TIMEOUT_MS')) || cfg.dispatch.claude_timeout_minutes * 60_000;
  let defs = {};
  try {
    // Con config.definitions_ref, del ref confirmado; nunca de cambios sin confirmar del checkout.
    defs = loadTicketDefinitions(root, { config: cfg }).defs;
  } catch (err) {
    log.warn(`definiciones de tickets no válidas: ${err.message.split('\n')[0]}`);
  }

  let claude = null;
  if (queues.includes('to-claude')) {
    try {
      claude = resolveClaude(env);
    } catch (err) {
      log.warn(err.message);
    }
    if (!claude) {
      summary.claude_missing = true;
      log.warn('claude no está disponible en esta máquina: los sobres para Claude se quedan en cola (queued) para otra máquina o una sesión interactiva.');
    }
  }

  const running = new Map(); // envelope_id -> { ticket, files, promise }
  let review = null;
  const seen = new Set();
  let limitLogged = false;

  for (;;) {
    let state = null;
    let canPick = true;
    try {
      const known = readState(root);
      state = known.exists ? known.state : null;
      if (known.offline) {
        canPick = false;
        log.warn('sin conexión con el remoto: no se despacha nada en esta pasada');
      }
    } catch (err) {
      canPick = false;
      log.error(`no se pudo leer el tablero: ${err.message}`);
    }
    if (!state) canPick = false;

    if (canPick && claude) {
      const queued = state.queues['to-claude'].envelopes
        .filter((e) => e.status === 'queued' && !seen.has(e.envelope_id) && (!ticket || e.ticket_id === ticket))
        .sort(byCreated);
      for (const e of queued) {
        if (!CLAUDE_AUTO_INTENTS.includes(e.intent)) {
          // P. ej. la revisión por db-qa-gatekeeper del handoff de un ticket de
          // Gemini: el prompt de claude-dispatch.md (reclamar, cambiar, publicar)
          // no sirve para revisar; lanzarlo fallaría dos veces y bloquearía el
          // ticket. Se queda en cola para una sesión interactiva de Claude.
          seen.add(e.envelope_id);
          summary.skipped.push({ envelope_id: e.envelope_id, code: 'INTENT_NOT_AUTOMATED' });
          log.info(`sobre ${e.envelope_id} (${e.ticket_id}, intent ${e.intent}) no se despacha automáticamente: queda en cola para una sesión de Claude`);
          continue;
        }
        if (running.size >= maxParallel) break;
        if (state.board.tickets[e.ticket_id]?.circuit_open) continue;
        const busy = [...running.values()].some((r) => r.ticket === e.ticket_id || patternsMayOverlap(e.allowed_files, r.files));
        if (busy) continue; // espera a que termine el que comparte archivos
        if (dailyCount(root) >= perDay) {
          if (!limitLogged) log.warn(`límite diario de despachos alcanzado en esta máquina (${perDay}): el resto espera en cola`);
          limitLogged = true;
          summary.daily_limit_reached = true;
          break;
        }
        seen.add(e.envelope_id);
        let marked;
        try {
          marked = await runOp(root, 'mark_dispatched', { envelope_id: e.envelope_id, reason: 'Despachado por dispatch-runner.' }, AS_BUS('claude'));
        } catch (err) {
          summary.skipped.push({ envelope_id: e.envelope_id, code: err.code ?? 'ERROR' });
          if (err?.name === 'PreconditionError') {
            log.info(`sobre ${e.envelope_id} no se despacha aquí: ${err.code}`);
            continue;
          }
          log.warn(`no se pudo marcar ${e.envelope_id} como despachado: ${err.message}`);
          break;
        }
        incrementDaily(root);
        const fresh = marked.state.queues['to-claude'].envelopes.find((x) => x.envelope_id === e.envelope_id) ?? e;
        const job = runClaudeEnvelope({ root, envelope: fresh, def: defs[e.ticket_id], claude, cfg, timeoutMs, env, log })
          .then((r) => summary.claude_runs.push(r))
          .catch((err) => log.error(`error inesperado con ${e.envelope_id}`, { stack: err.stack }))
          .finally(() => running.delete(e.envelope_id));
        running.set(e.envelope_id, { ticket: e.ticket_id, files: e.allowed_files, promise: job });
      }
    }

    if (canPick && !review && queues.includes('to-gemini')) {
      const next = state.queues['to-gemini'].envelopes
        .filter((e) => e.status === 'queued' && e.intent === 'review' && !seen.has(e.envelope_id) && (!ticket || e.ticket_id === ticket))
        .sort(byCreated)[0];
      if (next) {
        seen.add(next.envelope_id);
        review = reviewEnvelope({ root, envelope: next, env, fetchImpl })
          .then((r) => summary.reviews.push({ envelope_id: next.envelope_id, ticket_id: next.ticket_id, ...r }))
          .catch((err) => log.error(`error inesperado revisando ${next.envelope_id}`, { stack: err.stack }))
          .finally(() => {
            review = null;
          });
      }
    }

    const pending = [...[...running.values()].map((r) => r.promise), review].filter(Boolean);
    if (!pending.length) return;
    await Promise.race(pending);
  }
}

/**
 * Procesa las colas de esta máquina hasta que no quede nada que hacer.
 * Devuelve un resumen { status, claude_runs, reviews, skipped, ... }.
 * `queues` y `ticket` son filtros para uso manual; la ejecución automática
 * (sin filtros) avisa antes de pedir el candado para no perder peticiones.
 */
export async function runDispatch({ root, queues = QUEUES, ticket = null, env = process.env, fetchImpl } = {}) {
  root = mainCheckoutRoot(resolve(root));
  const log = createLogger(root, 'dispatch-runner');
  const summary = { status: 'done', passes: 0, claude_runs: [], reviews: [], skipped: [] };
  const filtered = !!ticket || queues.length !== QUEUES.length;
  // Sin filtros, la petición se anuncia ANTES de intentar el candado: si otro
  // runner lo tiene, verá la señal al soltarlo y volverá a mirar las colas.
  if (!filtered) setPending(root);
  for (;;) {
    const lock = acquireLock(root, RUNNER_LOCK, { ttlMs: RUNNER_LOCK_TTL_MS, checkPid: true, data: { queues } });
    if (!lock) {
      if (filtered) setPending(root); // la ejecución filtrada se convierte en una petición completa
      log.info('ya hay un runner en marcha en esta máquina: se le avisa y este termina');
      summary.status = 'busy';
      return summary;
    }
    removeLock(root, LAUNCH_LOCK);
    if (consumePending(root)) {
      // Hay peticiones (propias o de otros procesos): esta pasada mira todo.
      queues = QUEUES;
      ticket = null;
    }
    const heartbeat = setInterval(() => lock.refresh(), HEARTBEAT_MS);
    heartbeat.unref();
    summary.passes++;
    try {
      await processQueues({ root, queues, ticket, env, log, summary, fetchImpl });
    } catch (err) {
      summary.status = 'error';
      log.error(`el runner terminó con error: ${err.message}`, { stack: err.stack });
    } finally {
      clearInterval(heartbeat);
      lock.release();
    }
    if (!consumePending(root)) break;
    log.info('llegaron peticiones nuevas durante la ejecución: se vuelve a mirar las colas');
    queues = QUEUES;
    ticket = null;
  }
  log.info('runner terminado', {
    passes: summary.passes,
    claude: summary.claude_runs.map((r) => `${r.ticket_id}:${r.outcome}`),
    reviews: summary.reviews.map((r) => `${r.ticket_id}:${r.status}${r.verdict ? `:${r.verdict}` : ''}`),
  });
  return summary;
}

// ---------------------------------------------------------------------------
// CLI

const USAGE = `Uso: node .orchestrator/scripts/dispatch-runner.mjs [--root <dir>] [--queue to-claude|to-gemini|all] [--ticket <ID>]`;

export async function main(argv, { stdout = process.stdout, stderr = process.stderr, env = process.env } = {}) {
  const a = { queue: 'all' };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--help' || k === '-h') {
      stdout.write(USAGE + '\n');
      return 0;
    }
    if (['--root', '--queue', '--ticket'].includes(k) && i + 1 < argv.length) a[k.slice(2)] = argv[++i];
    else {
      stderr.write(`Argumento no reconocido: ${k}\n${USAGE}\n`);
      return 1;
    }
  }
  if (!['all', ...QUEUES].includes(a.queue)) {
    stderr.write(`--queue debe ser to-claude, to-gemini o all.\n`);
    return 1;
  }
  const root = a.root ?? env.VEKTOR_REPO_ROOT ?? findGitRoot(process.cwd()) ?? SCRIPT_REPO_ROOT;
  const summary = await runDispatch({ root, queues: a.queue === 'all' ? QUEUES : [a.queue], ticket: a.ticket ?? null, env });
  stdout.write(JSON.stringify(summary, null, 2) + '\n');
  return summary.status === 'error' ? 1 : 0;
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
