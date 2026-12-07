#!/usr/bin/env node
// CLI humana del bus (y capa de servicio que reutiliza agent-bus-mcp.mjs).
//
//   node .orchestrator/scripts/bus.mjs <orden> [opciones]
//
//   init                          crea ops/state vacío en el remoto si no existe (idempotente);
//                                 si se borró allí, la restaura desde el último estado conocido
//   sync                          fetch + vista local + reenvío del outbox
//   status                        resumen legible del tablero
//   board [--json]                tablero completo (JSON con --json)
//   claim <ID> [--takeover] [--as claude|gemini]
//   release <ID>
//   reset-circuit <ID> --reason "<motivo>"   (solo personas)
//   --root <dir>                  repo sobre el que operar (pruebas)
//
// Códigos de salida: 0 ok · 1 error de uso o precondición · 2 error de Git o de red.

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { realpathSync } from 'node:fs';

import {
  DefinitionsError, OPS, PreconditionError, applyOp, branchFor, defaultIds, loadDefinitions, missingDependencies, prepareState,
} from './lib/board.mjs';
import {
  GitError, commitState, listOutbox, loadConfig, materializeView, readState, restoreState, runGit,
  writeOutbox,
} from './lib/git-state.mjs';
import { createLogger } from './lib/log.mjs';
import { loadMachine } from './lib/machine.mjs';
import { SCRIPT_REPO_ROOT, currentBranch, findGitRoot, ticketFromBranch } from './lib/paths.mjs';

/** Operaciones que, sin red, se guardan en el outbox en lugar de fallar. */
export const OUTBOX_OPS = new Set(['publish', 'dispatch']);
/** Variables que delatan que el CLI lo ejecuta un agente y no una persona. */
export const AGENT_ENV_VARS = ['CLAUDECODE', 'VEKTOR_TICKET', 'VEKTOR_ORCHESTRATOR'];

/** Raíz del repo: explícita, la del directorio actual o, en último caso, la de este script. */
export function resolveRoot(explicit) {
  if (explicit) return resolve(explicit);
  return findGitRoot(process.cwd()) ?? SCRIPT_REPO_ROOT;
}

/** Ticket activo de una sesión: rama feat/<ID> o arch/<ID>, o VEKTOR_TICKET. */
export function activeTicket(root, env = process.env) {
  return ticketFromBranch(currentBranch(root)) ?? (env.VEKTOR_TICKET || null);
}

function boardConfig(config) {
  return { max_hops: config.max_hops, max_gate_attempts: config.max_gate_attempts, lease_hours: config.lease_hours };
}

/** Empuja un commit a una rama de ticket (sin forzar). Lanza GitError si falla. */
export function pushBranch(root, config, { commit, ref }) {
  if (!/^(feat|arch)\/[A-Z0-9]+(-[A-Z0-9]+)+$/.test(String(ref))) {
    throw new PreconditionError('BAD_ARGUMENT', `Solo se suben ramas de ticket (feat/<ID> o arch/<ID>), no ${JSON.stringify(ref)}.`);
  }
  const r = runGit(root, ['push', '--porcelain', config.remote, `${commit}:refs/heads/${ref}`], { timeout: 120_000 });
  if (r.status === 0) return;
  const text = `${r.stdout.toString('utf8')}\n${r.stderr}`.trim();
  const offline = /could not read from remote|unable to access|could not resolve host|connection|network|timed out|does not appear to be a git repository/i.test(text);
  throw new GitError(
    offline
      ? `Sin conexión: no se pudo subir la rama ${ref}.`
      : `No se pudo subir la rama ${ref} (¿alguien empujó otros commits?). Integra los cambios remotos y vuelve a publicar.\n${text}`,
    { code: offline ? 'OFFLINE' : 'BRANCH_PUSH_REJECTED', offline, stderr: text },
  );
}

/**
 * Contexto común de una operación: configuración, máquina, definiciones y la
 * función de reenvío del outbox.
 */
export function openBus(root, { orchestrator = null, actor } = {}) {
  const config = loadConfig(root);
  const machine = loadMachine(root);
  let defs = null;
  const getDefs = () => (defs ??= loadDefinitions(root));
  const baseCtx = {
    machine_id: machine.machine_id,
    orchestrator,
    actor: actor ?? orchestrator ?? 'human',
    config: boardConfig(config),
  };
  // El outbox es un archivo local que cualquier proceso de la máquina puede
  // escribir: no es una fuente de autoridad. Solo se reenvían publish y
  // dispatch, siempre como esta máquina, nunca como persona, y un push solo a
  // la rama del propio ticket.
  const replay = (state, data) => {
    if (!data || !OUTBOX_OPS.has(data.op)) {
      throw new PreconditionError('OUTBOX_OP_FORBIDDEN', `Operación no admitida en el outbox: ${JSON.stringify(data?.op)} (solo ${[...OUTBOX_OPS].join(', ')}).`);
    }
    const orch = data.ctx?.orchestrator;
    if (!['claude', 'gemini'].includes(orch)) {
      throw new PreconditionError('OUTBOX_FORGED', 'Elemento del outbox sin orquestador válido: se descarta.');
    }
    if (data.ctx?.machine_id !== machine.machine_id) {
      throw new PreconditionError('OUTBOX_FORGED', `Elemento del outbox de otra máquina (${JSON.stringify(data.ctx?.machine_id)}): se descarta.`);
    }
    const d = getDefs();
    const ticket = data.args?.ticket_id ?? data.args?.envelope?.ticket_id;
    if (data.push) {
      const def = d[ticket];
      if (data.op !== 'publish' || !def || data.push.ref !== branchFor(def) || !/^[0-9a-f]{40,64}$/.test(String(data.push.commit))) {
        throw new PreconditionError('OUTBOX_FORGED', `Push del outbox no admitido (${JSON.stringify(data.push.ref)}): solo a la rama del propio ticket.`);
      }
      pushBranch(root, config, data.push);
    }
    const ctx = { ...baseCtx, orchestrator: orch, actor: orch, now: new Date() };
    return applyOp(prepareState(state, d, ctx), d, data.op, data.args, ctx);
  };
  return { root, config, machine, getDefs, baseCtx, replay, log: createLogger(root, 'bus') };
}

/**
 * Ejecuta una operación del bus con CAS sobre ops/state.
 * Sin red: publish y dispatch van al outbox (tras comprobar las precondiciones
 * contra el último estado conocido); el resto falla con GitError OFFLINE.
 * Devuelve { state, commit, attempts, changed } o { queued_offline: true, outbox_file }.
 */
export async function runOp(root, op, args, { orchestrator = null, actor, push } = {}) {
  if (!OPS[op]) throw new PreconditionError('BAD_ARGUMENT', `Operación desconocida: ${op}`);
  // El ID del sobre se fija UNA vez, antes de cualquier intento o del outbox:
  // así repetir la operación (reintento, caída, reenvío) nunca duplica sobres.
  if (op === 'dispatch') {
    const env = args?.envelope ?? args ?? {};
    const withId = { ...env, envelope_id: env.envelope_id ?? defaultIds().envelope() };
    args = args?.envelope ? { ...args, envelope: withId } : withId;
  } else if (op === 'publish') {
    args = { ...args, envelope_id: args?.envelope_id ?? defaultIds().envelope() };
  }
  const bus = openBus(root, { orchestrator, actor });
  const defs = bus.getDefs();
  const ticket = args?.ticket_id ?? args?.envelope?.ticket_id ?? '';
  const mutate = (state) => {
    const ctx = { ...bus.baseCtx, now: new Date() };
    return applyOp(prepareState(state, defs, ctx), defs, op, args, ctx);
  };
  try {
    if (push) pushBranch(root, bus.config, push);
    const res = await commitState(root, mutate, {
      config: bus.config,
      replay: bus.replay,
      message: `bus: ${op} ${ticket}`.trim() + `\n\nmachine: ${bus.machine.machine_id}\nby: ${bus.baseCtx.actor}`,
    });
    bus.log.info(`${op} ${ticket} ok`, { attempts: res.attempts, commit: res.commit });
    return res;
  } catch (err) {
    if (err instanceof GitError && err.offline) {
      if (!OUTBOX_OPS.has(op)) {
        if (op === 'claim' || op === 'takeover') {
          throw new GitError('Sin conexión: reclamar un ticket sin red está prohibido (el reclamo debe ser atómico en el remoto). Vuelve a intentarlo con conexión.', {
            code: 'OFFLINE',
            offline: true,
          });
        }
        throw err;
      }
      // Comprobación previa contra el último estado conocido: lo imposible se rechaza ya.
      const known = readState(root, { fetch: false, config: bus.config });
      mutate(known.state);
      const file = writeOutbox(root, op, {
        args,
        ctx: { machine_id: bus.machine.machine_id, orchestrator, actor: bus.baseCtx.actor },
        ...(push ? { push } : {}),
      });
      bus.log.warn(`${op} ${ticket} guardado en el outbox (sin red)`, { file });
      return { queued_offline: true, outbox_file: file, state: known.state, attempts: 0 };
    }
    bus.log.warn(`${op} ${ticket} rechazado`, { code: err.code, message: err.message });
    throw err;
  }
}

/** fetch + vista + reenvío del outbox. */
export async function syncBus(root) {
  const bus = openBus(root, {});
  const pending = listOutbox(root).length;
  const known = readState(root, { config: bus.config });
  if (known.offline) {
    materializeView(root, known.state, { ref: known.ref, stale: true });
    return { ...known, pending, replayed: 0 };
  }
  if (pending && known.exists) {
    const res = await commitState(root, (s) => s, { config: bus.config, replay: bus.replay, message: 'bus: reenvío del outbox' });
    return { state: res.state, ref: res.ref, exists: true, stale: false, offline: false, pending: listOutbox(root).length, replayed: res.replayed };
  }
  materializeView(root, known.state, { ref: known.ref, stale: false });
  return { ...known, pending, replayed: 0 };
}

/** Crea ops/state vacío si no existe en el remoto. Idempotente. */
export async function initBus(root) {
  const config = loadConfig(root);
  const known = readState(root, { config });
  if (known.offline) throw new GitError(`Sin conexión con el remoto "${config.remote}".`, { code: 'OFFLINE', offline: true });
  if (known.exists) {
    materializeView(root, known.state, { ref: known.ref, stale: false });
    return { created: false, ref: known.ref };
  }
  if (known.last_known_ref) {
    // La rama se borró en el remoto: se restaura el último estado conocido aquí.
    const r = restoreState(root, { config });
    if (r.restored) return { created: false, restored: true, ref: r.ref };
  }
  const res = await commitState(root, (s) => s, { config, message: 'bus: init ops/state' });
  return { created: res.changed, ref: res.ref };
}

// ---------------------------------------------------------------------------
// Presentación

function pad(s, n) {
  s = String(s ?? '');
  return s.length >= n ? s + ' ' : s + ' '.repeat(n - s.length);
}

export function formatStatus({ state, ref, stale, exists }, { machine, defs, defsError, pending }) {
  const lines = [];
  const short = ref ? ref.slice(0, 12) : '(sin commits)';
  lines.push(`Bus VEKTOR · ops/state @ ${exists ? short : 'no existe (ejecuta: npm run bus -- init)'}`);
  if (stale) lines.push('AVISO: sin conexión; se muestra el último estado conocido.');
  lines.push(`Máquina: ${machine.machine_id} (${machine.label})`);
  if (defsError) lines.push(`AVISO: ${defsError}`);
  const ids = new Set([...Object.keys(state.board.tickets), ...Object.keys(defs || {})]);
  if (!ids.size) lines.push('Tablero vacío.');
  else {
    lines.push('');
    lines.push(pad('TICKET', 18) + pad('ESTADO', 20) + 'ARRIENDO / NOTAS');
    for (const id of [...ids].sort()) {
      const t = state.board.tickets[id];
      if (!t) {
        lines.push(pad(id, 18) + pad('(sin alta)', 20) + 'definido; se dará de alta en la próxima operación');
        continue;
      }
      const notes = [];
      if (t.lease) notes.push(`${t.lease.orchestrator}@${t.lease.machine_id} hasta ${t.lease.lease_until}`);
      if (t.circuit_open) notes.push('CIRCUITO ABIERTO');
      else if (t.blocked_reason) notes.push(`bloqueado: ${t.blocked_reason}`);
      if (defs?.[id] && ['backlog', 'ready'].includes(t.status)) {
        const miss = missingDependencies(state, defs[id]);
        if (miss.length) notes.push(`espera: ${miss.join(', ')}`);
      }
      notes.push(`saltos ${t.hops}`);
      lines.push(pad(id, 18) + pad(t.status, 20) + notes.join(' · '));
    }
  }
  lines.push('');
  for (const q of ['to-claude', 'to-gemini']) {
    const envs = state.queues[q].envelopes;
    const count = (st) => envs.filter((e) => e.status === st).length;
    lines.push(`Cola ${q}: ${count('queued')} en cola, ${count('dispatched')} despachados, ${count('failed')} fallidos`);
  }
  if (pending) lines.push(`Outbox: ${pending} operaciones pendientes de enviar (npm run bus -- sync).`);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// CLI

const USAGE = `Uso: npm run bus -- <orden> [opciones]

  init                                 crea ops/state en el remoto si no existe (o la restaura si se borró)
  sync                                 sincroniza el tablero y reenvía el outbox
  status                               resumen del tablero
  board [--json]                       tablero completo
  claim <ID> [--takeover] [--as claude|gemini] [--reason "..."]
  release <ID> [--reason "..."]
  reset-circuit <ID> --reason "..."    reabre un circuito (solo personas)

Opción común: --root <dir> (repo sobre el que operar).`;

class UsageError extends Error {}

export function parseArgs(argv) {
  const out = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json' || a === '--takeover' || a === '--help' || a === '-h') out.flags[a.replace(/^-+/, '')] = true;
    else if (['--root', '--reason', '--as'].includes(a)) {
      if (i + 1 >= argv.length) throw new UsageError(`${a} necesita un valor.`);
      out.flags[a.slice(2)] = argv[++i];
    } else if (a.startsWith('--')) throw new UsageError(`Opción desconocida: ${a}`);
    else out._.push(a);
  }
  return out;
}

function needId(args) {
  const id = args._[1];
  if (!id) throw new UsageError(`Falta el ID del ticket: npm run bus -- ${args._[0]} <ID>`);
  return id;
}

export async function main(argv, { stdout = process.stdout, stderr = process.stderr, env = process.env } = {}) {
  const say = (s) => stdout.write(s + '\n');
  try {
    const args = parseArgs(argv);
    const cmd = args._[0];
    if (!cmd || args.flags.help || args.flags.h) {
      say(USAGE);
      return cmd || args.flags.help || args.flags.h ? 0 : 1;
    }
    const root = resolveRoot(args.flags.root);
    switch (cmd) {
      case 'init': {
        const r = await initBus(root);
        if (r.restored) say(`ops/state no existía en el remoto: restaurada desde el último estado conocido en esta máquina (${r.ref}).`);
        else say(r.created ? `ops/state creado en el remoto (${r.ref}).` : `ops/state ya existía (${r.ref}); no se cambió nada.`);
        return 0;
      }
      case 'sync': {
        const r = await syncBus(root);
        if (r.offline) say(`Sin conexión: vista materializada con el último estado conocido. Outbox pendiente: ${r.pending}.`);
        else if (!r.exists) say('ops/state no existe todavía en el remoto (npm run bus -- init).');
        else say(`Tablero sincronizado (${r.ref.slice(0, 12)}). Reenviadas: ${r.replayed}. Pendientes en outbox: ${r.pending}.`);
        return 0;
      }
      case 'status':
      case 'board': {
        const known = readState(root);
        materializeView(root, known.state, { ref: known.ref, stale: known.stale });
        if (cmd === 'board' && args.flags.json) {
          say(JSON.stringify({ ref: known.ref, stale: known.stale, exists: known.exists, ...known.state }, null, 2));
          return 0;
        }
        let defs = null;
        let defsError = null;
        try {
          defs = loadDefinitions(root);
        } catch (err) {
          defsError = err.message.split('\n')[0];
        }
        say(formatStatus(known, { machine: loadMachine(root), defs, defsError, pending: listOutbox(root).length }));
        return 0;
      }
      case 'claim': {
        const id = needId(args);
        let as = args.flags.as ?? env.VEKTOR_ORCHESTRATOR;
        if (!as) {
          try {
            as = loadDefinitions(root)[id]?.orchestrator;
          } catch {
            /* lo informará la operación */
          }
        }
        if (as && !['claude', 'gemini'].includes(as)) throw new UsageError('--as debe ser claude o gemini.');
        const op = args.flags.takeover ? 'takeover' : 'claim';
        const r = await runOp(root, op, { ticket_id: id, reason: args.flags.reason }, { orchestrator: as, actor: 'human' });
        const t = r.state.board.tickets[id];
        say(`${id} reclamado por ${t.lease.orchestrator} en ${t.lease.machine_id} hasta ${t.lease.lease_until} (estado ${t.status}, intentos ${r.attempts}).`);
        return 0;
      }
      case 'release': {
        const id = needId(args);
        const r = await runOp(root, 'release', { ticket_id: id, reason: args.flags.reason }, { actor: 'human' });
        say(`Arriendo de ${id} liberado (estado ${r.state.board.tickets[id].status}).`);
        return 0;
      }
      case 'reset-circuit': {
        const id = needId(args);
        if (!args.flags.reason) throw new UsageError('reset-circuit exige --reason "<motivo>".');
        const agentVar = AGENT_ENV_VARS.find((v) => env[v]);
        if (agentVar) {
          throw new PreconditionError(
            'HUMAN_ONLY',
            `reset-circuit solo lo ejecuta una persona desde su terminal (detectado ${agentVar} en el entorno, propio de una sesión de agente).`,
          );
        }
        const r = await runOp(root, 'reset_circuit', { ticket_id: id, reason: args.flags.reason }, { actor: 'human' });
        say(`Circuito de ${id} reabierto; estado ${r.state.board.tickets[id].status}.`);
        return 0;
      }
      default:
        throw new UsageError(`Orden desconocida: ${cmd}\n\n${USAGE}`);
    }
  } catch (err) {
    if (err instanceof UsageError) {
      stderr.write(`Error de uso: ${err.message}\n`);
      return 1;
    }
    if (err instanceof PreconditionError || err?.name === 'PreconditionError') {
      const tries = err.attempts > 1 ? ` (tras ${err.attempts} intento${err.attempts > 1 ? 's' : ''} CAS)` : '';
      stderr.write(`Rechazado [${err.code}]${tries}: ${err.message}\n`);
      return 1;
    }
    if (err instanceof DefinitionsError) {
      stderr.write(`${err.message}\n`);
      return 1;
    }
    if (err instanceof GitError) {
      stderr.write(`Error de Git [${err.code}]: ${err.message}\n`);
      return 2;
    }
    stderr.write(`Error: ${err?.message ?? err}\n`);
    return 1;
  }
}

/**
 * true si `metaUrl` es el módulo lanzado con `node <script>`. Usa
 * import.meta.main (Node >= 24.2) y, si no existe, compara rutas reales: a
 * través de un symlink/junction (o /var -> /private/var en macOS) process.argv[1]
 * no coincide con import.meta.url, y el script no haría nada en silencio.
 */
export function isMainModule(meta) {
  if (typeof meta.main === 'boolean') return meta.main;
  if (!process.argv[1]) return false;
  const real = (p) => {
    try {
      return realpathSync.native(p);
    } catch {
      return resolve(p);
    }
  };
  const a = real(resolve(process.argv[1]));
  const b = real(fileURLToPath(meta.url));
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

if (isMainModule(import.meta)) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}

