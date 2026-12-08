#!/usr/bin/env node
// Simulador portable de `claude -p` para las pruebas de despacho (F0-007).
// Se lanza como [node, este archivo, ...args de claude]: en Windows, con
// shell:false, un .mjs no se puede ejecutar directamente.
//
// Registra cada invocación (argumentos, cwd, variables CLAUDE* recibidas,
// stdin) en FAKE_CLAUDE_LOG (una línea JSON por evento) y se comporta según
// FAKE_CLAUDE_MODE:
//   publish (por defecto)  reclama el ticket, hace un commit en feat/<ID> dentro
//                          de un worktree y publica el handoff con el bus. La
//                          compuerta se simula: publish recibe gate {passed:true}
//                          (equivale a un quality-gate inyectado que aprueba).
//   noop                   termina bien sin publicar nada.
//   fail                   termina con error (exit 1, is_error: true).
//   hang                   no termina nunca (para probar el tiempo límite).
// FAKE_CLAUDE_SLEEP_MS añade una espera antes de actuar.

import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPTS = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const { loadTicketDefinitions, runOp } = await import(pathToFileURL(join(SCRIPTS, 'bus.mjs')).href);

const argv = process.argv.slice(2);
const opt = (name) => {
  const i = argv.indexOf(name);
  return i === -1 ? null : argv[i + 1];
};
const mode = process.env.FAKE_CLAUDE_MODE || 'publish';
const stdin = readFileSync(0, 'utf8');
const startedAt = Date.now();

function record(event, extra = {}) {
  const file = process.env.FAKE_CLAUDE_LOG;
  if (!file) return;
  appendFileSync(
    file,
    JSON.stringify({
      event,
      pid: process.pid,
      at: Date.now(),
      started_at: startedAt,
      argv,
      cwd: process.cwd(),
      claude_env: Object.keys(process.env).filter((k) => /^CLAUDE/i.test(k)),
      vektor_ticket: process.env.VEKTOR_TICKET ?? null,
      vektor_envelope: process.env.VEKTOR_ENVELOPE_ID ?? null,
      vektor_orchestrator: process.env.VEKTOR_ORCHESTRATOR ?? null,
      stdin_len: stdin.length,
      stdin_head: stdin.slice(0, 3000),
      ...extra,
    }) + '\n',
  );
}

function finish(result, code) {
  record('end', { code, result: result.subtype });
  process.stdout.write(JSON.stringify({ type: 'result', session_id: `fake-${process.pid}`, total_cost_usd: 0, num_turns: 1, ...result }));
  process.exitCode = code;
}

const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

async function publish(root, id) {
  let r = await runOp(root, 'claim', { ticket_id: id }, { orchestrator: 'claude' });
  if (r.state.board.tickets[id].status === 'claimed') await runOp(root, 'start', { ticket_id: id }, { orchestrator: 'claude' });
  const wt = join(root, '.claude', 'worktrees', id);
  if (!existsSync(wt)) {
    git(root, 'fetch', '-q', 'origin');
    git(root, 'worktree', 'add', '-q', '-B', `feat/${id}`, wt, 'origin/develop');
  }
  const def = loadTicketDefinitions(wt).defs[id];
  const dir = def.allowed_files[0].replace(/\/\*\*$/, '').replace(/\*.*$/, '');
  const file = join(wt, ...dir.split('/').filter(Boolean), `cambio-${Date.now()}.txt`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `cambio simulado de ${id}\n`);
  git(wt, 'add', '-A');
  git(wt, '-c', 'user.name=simulador', '-c', 'user.email=simulador@example.invalid', 'commit', '-q', '-m', `simulado ${id}`);
  const commit = git(wt, 'rev-parse', 'HEAD');
  r = await runOp(
    wt,
    'publish',
    {
      ticket_id: id,
      summary: `Cambio simulado de ${id}.`,
      evidence: def.acceptance_criteria.map((ac) => ({ ac_id: ac.id, evidence: 'node --test (simulado): 1 ok, 0 fallos' })),
      gate: { passed: true, report: 'Compuerta simulada por la prueba: guard, tsc, lint y pruebas en verde.' },
      branch: `feat/${id}`,
      commit,
    },
    { orchestrator: 'claude', push: { commit, ref: `feat/${id}` } },
  );
  return commit;
}

record('start');
const wait = Number(process.env.FAKE_CLAUDE_SLEEP_MS || 0);
if (wait > 0) await sleep(wait);

if (mode === 'hang') {
  // Latido: mientras el proceso viva, actualiza su archivo (la prueba comprueba
  // que deja de latir; en Windows los pid se reutilizan y no sirven).
  const beat = process.env.FAKE_CLAUDE_HEARTBEAT ? `${process.env.FAKE_CLAUDE_HEARTBEAT}-${process.pid}` : null;
  if (beat) setInterval(() => writeFileSync(beat, String(Date.now())), 100);
  await sleep(10 * 60_000);
} else if (mode === 'fail') {
  finish({ subtype: 'error_during_execution', is_error: true, result: 'fallo simulado' }, 1);
} else if (mode === 'noop') {
  finish({ subtype: 'success', is_error: false, result: 'terminé sin publicar' }, 0);
} else {
  const id = opt('--worktree');
  try {
    const commit = await publish(process.cwd(), id);
    finish({ subtype: 'success', is_error: false, result: `handoff publicado (${commit.slice(0, 12)})` }, 0);
  } catch (err) {
    record('publish_error', { code: err.code ?? null, message: String(err.message).slice(0, 500) });
    finish({ subtype: 'error_during_execution', is_error: true, result: `${err.code ?? 'ERROR'}: ${err.message}` }, 1);
  }
}
