// Operaciones del tablero como funciones PURAS sobre el estado del bus.
//
// Estado en memoria (lo que vive en la rama ops/state):
//   {
//     board:    { schema_version: 1, tickets: { <ID>: <estado del ticket> } },
//     queues:   { 'to-claude': { schema_version: 1, envelopes: [...] },
//                 'to-gemini': { schema_version: 1, envelopes: [...] } },
//     handoffs: { <ID>: [ <entrada 1>, <entrada 2>, ... ] }   // handoffs/<ID>/<NNNN>.json
//   }
//
// Cada operación recibe (estado, definiciones, argumentos, ctx) y devuelve un
// estado NUEVO (nunca modifica el recibido) o lanza PreconditionError con un
// código estable. ctx = { now, machine_id, orchestrator, actor, ids, config }.
// Si una operación rechaza la petición pero el rechazo debe quedar registrado
// (circuito abierto, compuerta fallida), el error lleva `state`: el estado que
// hay que guardar igualmente. commitState lo guarda y después relanza el error.
//
// Al final del archivo, separado, está loadDefinitions(): la única función
// con E/S (lee las definiciones de tickets del árbol de trabajo).

import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { matchesAny, patternsMayOverlap } from './glob.mjs';
import { formatErrors, validate } from './schema.mjs';

export class PreconditionError extends Error {
  /**
   * @param {string} code  código estable (p. ej. LEASE_HELD)
   * @param {string} message mensaje accionable en español
   * @param {{state?: object, details?: object}} [extra]
   */
  constructor(code, message, { state, details } = {}) {
    super(message);
    this.name = 'PreconditionError';
    this.code = code;
    if (details !== undefined) this.details = details;
    if (state !== undefined) this.state = state;
  }
}

export const TICKET_ID_RE = /^[A-Z0-9]+(-[A-Z0-9]+)+$/;
export const ORCHESTRATORS = ['claude', 'gemini'];
export const STATUSES = [
  'backlog', 'ready', 'claimed', 'in_progress', 'review', 'awaiting_browser_qa', 'approved', 'merged', 'gate_failed', 'blocked',
];
/** Estados que "ocupan" sus allowed_files: otro ticket con solape no puede reclamarse. */
export const ACTIVE_STATUSES = ['claimed', 'in_progress', 'review', 'gate_failed'];
/** Estados desde los que se puede reclamar (los dos últimos, solo sin arriendo vigente ajeno). */
export const CLAIMABLE_STATUSES = ['backlog', 'ready', 'claimed', 'in_progress'];
export const INTENTS = ['build', 'fix', 'review', 'browser_qa', 'security_audit'];

/**
 * Máquina de estados del ticket (sección 3.3). `claimed` solo se alcanza con
 * claimTicket y `review` solo con publishHandoff (que exige la compuerta).
 * Salir de `blocked` con el circuito abierto solo es posible con resetCircuit.
 */
export const TRANSITIONS = {
  backlog: ['ready', 'blocked'],
  ready: ['backlog', 'claimed', 'blocked'],
  claimed: ['ready', 'in_progress', 'blocked'],
  in_progress: ['review', 'gate_failed', 'ready', 'blocked'],
  review: ['in_progress', 'awaiting_browser_qa', 'approved', 'blocked'],
  awaiting_browser_qa: ['in_progress', 'approved', 'blocked'],
  approved: ['merged', 'in_progress', 'blocked'],
  merged: [],
  gate_failed: ['in_progress', 'ready', 'blocked'],
  blocked: ['backlog', 'ready', 'claimed', 'in_progress', 'review', 'awaiting_browser_qa', 'approved', 'gate_failed'],
};

/** Subagentes que puede recibir cada orquestador. */
export const SUBAGENTS = {
  claude: ['hud-frontend-builder', 'workers-backend-builder', 'db-qa-gatekeeper'],
  gemini: ['vektor-architect', 'hud-browser-qa', 'oauth-security-auditor'],
};
/** Revisor por defecto del handoff que llega a cada orquestador. */
export const REVIEWER = { gemini: 'vektor-architect', claude: 'db-qa-gatekeeper' };

export const DEFAULT_BOARD_CONFIG = { max_hops: 3, max_gate_attempts: 3, lease_hours: 4 };
export const MAX_REPORT_CHARS = 8000;
export const MAX_TERMINAL_ENVELOPES = 200;

export const queueName = (orch) => `to-${orch}`;
export const otherOrchestrator = (orch) => (orch === 'claude' ? 'gemini' : 'claude');
export const branchFor = (def) => `${def.orchestrator === 'gemini' ? 'arch' : 'feat'}/${def.id}`;

export function emptyState() {
  return {
    board: { schema_version: 1, tickets: {} },
    queues: {
      'to-claude': { schema_version: 1, envelopes: [] },
      'to-gemini': { schema_version: 1, envelopes: [] },
    },
    handoffs: {},
  };
}

/** Generador de identificadores por defecto (inyectable en ctx.ids para pruebas). */
export function defaultIds() {
  return {
    envelope: () => 'env_' + Date.now().toString(36).toUpperCase() + randomBytes(5).toString('hex').toUpperCase(),
  };
}

/** Recorta un informe largo dejando el principio y el final. */
export function trimReport(report, max = MAX_REPORT_CHARS) {
  const s = String(report ?? '');
  if (s.length <= max) return s;
  const half = Math.floor((max - 60) / 2);
  return `${s.slice(0, half)}\n…[recortados ${s.length - 2 * half} caracteres]…\n${s.slice(-half)}`;
}

// ---------------------------------------------------------------------------
// Utilidades internas

function norm(ctx = {}) {
  const now = ctx.now === undefined ? new Date() : new Date(ctx.now);
  if (Number.isNaN(now.getTime())) throw new PreconditionError('BAD_ARGUMENT', 'ctx.now no es una fecha válida.');
  if (!/^m_[0-9a-f]{4,32}$/.test(String(ctx.machine_id))) {
    throw new PreconditionError('BAD_ARGUMENT', 'Falta machine_id válido (m_ + 8 hex) en el contexto de la operación.');
  }
  return {
    now,
    nowIso: now.toISOString(),
    machine_id: ctx.machine_id,
    orchestrator: ctx.orchestrator ?? null,
    actor: ctx.actor ?? ctx.orchestrator ?? 'human',
    ids: ctx.ids ?? defaultIds(),
    config: { ...DEFAULT_BOARD_CONFIG, ...(ctx.config || {}) },
  };
}

function clone(state) {
  const s = structuredClone(state ?? emptyState());
  s.board ??= { schema_version: 1, tickets: {} };
  s.board.tickets ??= {};
  s.queues ??= {};
  for (const o of ORCHESTRATORS) s.queues[queueName(o)] ??= { schema_version: 1, envelopes: [] };
  s.handoffs ??= {};
  return s;
}

function checkId(id) {
  if (typeof id !== 'string' || !TICKET_ID_RE.test(id)) {
    throw new PreconditionError('BAD_ARGUMENT', `ID de ticket no válido: ${JSON.stringify(id)}. Formato esperado: WK1-HUD-001.`);
  }
}

function requireDef(defs, id) {
  checkId(id);
  const def = defs?.[id];
  if (!def) {
    throw new PreconditionError(
      'TICKET_NOT_DEFINED',
      `El ticket ${id} no está definido en .orchestrator/contracts/tickets/*.json de esta rama. Revisa el ID o sincroniza la rama con develop.`,
    );
  }
  return def;
}

function requireOrchestrator(c, what) {
  if (!ORCHESTRATORS.includes(c.orchestrator)) {
    throw new PreconditionError(
      'BAD_ARGUMENT',
      `${what} necesita saber qué orquestador llama (claude o gemini). Define VEKTOR_ORCHESTRATOR o usa --as.`,
    );
  }
}

function newTicket(nowIso) {
  return {
    status: 'backlog',
    lease: null,
    hops: 0,
    circuit_open: false,
    blocked_reason: null,
    blocked_from: null,
    gate_attempts: 0,
    last_gate: null,
    updated_at: nowIso,
  };
}

function addEntry(s, id, c, fields) {
  const list = (s.handoffs[id] ??= []);
  const entry = {
    schema_version: 1,
    ticket_id: id,
    seq: list.length + 1,
    subject: fields.subject ?? 'ticket',
    by: c.actor,
    machine_id: c.machine_id,
    from: fields.from ?? null,
    to: fields.to,
    reason: fields.reason,
    at: c.nowIso,
  };
  for (const k of ['envelope_id', 'previous_lease', 'summary', 'evidence', 'gate', 'branch', 'commit']) {
    if (fields[k] !== undefined) entry[k] = fields[k];
  }
  list.push(entry);
  return entry;
}

function ensureOnBoard(s, id, c) {
  if (!s.board.tickets[id]) {
    s.board.tickets[id] = newTicket(c.nowIso);
    addEntry(s, id, c, { from: null, to: 'backlog', reason: 'Alta en el tablero desde las definiciones de tickets.' });
  }
  return s.board.tickets[id];
}

function requireOnBoard(s, id) {
  checkId(id);
  const t = s.board.tickets[id];
  if (!t) throw new PreconditionError('TICKET_NOT_ON_BOARD', `El ticket ${id} no está en el tablero. Ejecuta "npm run bus -- sync" o reclámalo primero.`);
  return t;
}

function transition(s, id, to, c, reason, extra = {}) {
  const t = s.board.tickets[id];
  const from = t.status;
  t.status = to;
  t.updated_at = c.nowIso;
  addEntry(s, id, c, { subject: 'ticket', from, to, reason, ...extra });
}

const leaseActive = (lease, now) => !!lease && Date.parse(lease.lease_until) > now.getTime();
const newLease = (c) => ({
  orchestrator: c.orchestrator,
  machine_id: c.machine_id,
  lease_until: new Date(c.now.getTime() + c.config.lease_hours * 3600e3).toISOString(),
});
const describeLease = (l) => `${l.orchestrator} en la máquina ${l.machine_id} hasta ${l.lease_until}`;

function filesOf(s, defs, id) {
  return s.board.tickets[id]?.allowed_files ?? defs?.[id]?.allowed_files ?? [];
}

/** IDs de otros tickets activos cuyos allowed_files pueden solaparse con `files`. */
export function overlappingTickets(state, defs, id, files) {
  const out = [];
  for (const [other, t] of Object.entries(state.board?.tickets ?? {})) {
    if (other === id || !ACTIVE_STATUSES.includes(t.status)) continue;
    if (patternsMayOverlap(files, filesOf(state, defs, other))) out.push(other);
  }
  return out.sort();
}

/** Dependencias del ticket que aún no están en merged. */
export function missingDependencies(state, def) {
  return (def.depends_on ?? []).filter((d) => state.board?.tickets?.[d]?.status !== 'merged');
}

function requireOwnLease(t, id, c) {
  if (!t.lease) {
    throw new PreconditionError('NOT_CLAIMED', `El ticket ${id} no está reclamado. Reclámalo con claim_ticket antes de continuar.`);
  }
  if (t.lease.machine_id !== c.machine_id) {
    throw new PreconditionError(
      'NOT_LEASE_OWNER',
      `El arriendo de ${id} pertenece a ${describeLease(t.lease)}, no a esta máquina (${c.machine_id}). ` +
        'Trabaja desde esa máquina o transfiere el ticket con "npm run bus -- claim <ID> --takeover".',
      { details: { lease: t.lease } },
    );
  }
}

/** true si el patrón `p` queda dentro de alguno de los patrones de la definición. */
export function patternWithin(p, defPatterns) {
  if (defPatterns.includes(p)) return true;
  if (!/[*?{]/.test(p)) return matchesAny(p, defPatterns);
  return defPatterns.some((d) => d.endsWith('/**') && p.startsWith(d.slice(0, -2)));
}

function findEnvelope(s, envelopeId) {
  for (const o of ORCHESTRATORS) {
    const q = s.queues[queueName(o)].envelopes;
    const idx = q.findIndex((e) => e.envelope_id === envelopeId);
    if (idx !== -1) return { env: q[idx], queue: queueName(o) };
  }
  return null;
}

function requireEnvelope(s, envelopeId) {
  const found = typeof envelopeId === 'string' ? findEnvelope(s, envelopeId) : null;
  if (!found) throw new PreconditionError('ENVELOPE_NOT_FOUND', `No existe el sobre ${JSON.stringify(envelopeId)} en ninguna cola.`);
  return found.env;
}

function envelopeTransition(s, env, to, c, reason) {
  const from = env.status;
  env.status = to;
  addEntry(s, env.ticket_id, c, { subject: 'envelope', from, to, reason, envelope_id: env.envelope_id });
}

function pruneQueue(q) {
  const terminal = q.envelopes.filter((e) => !['queued', 'dispatched'].includes(e.status));
  const excess = terminal.length - MAX_TERMINAL_ENVELOPES;
  if (excess <= 0) return;
  const drop = new Set(terminal.slice(0, excess).map((e) => e.envelope_id));
  q.envelopes = q.envelopes.filter((e) => !drop.has(e.envelope_id));
}

function openCircuit(s, id, c, reason) {
  const t = s.board.tickets[id];
  t.circuit_open = true;
  if (t.status !== 'blocked') t.blocked_from = t.status;
  t.blocked_reason = 'circuit_open';
  if (t.status !== 'blocked') transition(s, id, 'blocked', c, reason);
  for (const o of ORCHESTRATORS) {
    for (const env of s.queues[queueName(o)].envelopes) {
      if (env.ticket_id === id && env.status === 'queued') {
        envelopeTransition(s, env, 'circuit_open', c, 'Circuito abierto: el sobre pendiente no se despachará.');
      }
    }
  }
}

function circuitError(id, t, state) {
  return new PreconditionError(
    'CIRCUIT_OPEN',
    `Circuito abierto en ${id}: el ticket cruzó ${t.hops} veces entre orquestadores y está bloqueado. ` +
      `Solo una persona puede reabrirlo con: npm run bus -- reset-circuit ${id} --reason "<motivo>".`,
    state ? { state } : {},
  );
}

/**
 * Valida y encola un sobre ya construido salvo hop_count/max_hops/estado.
 * Abre el circuito (y lanza CIRCUIT_OPEN con el estado a guardar) si se alcanza max_hops.
 */
/** Un sobre con ese ID ya existe: idempotente si es del mismo ticket; si no, error. */
function existingEnvelope(s, envelopeId, ticketId) {
  const found = envelopeId ? findEnvelope(s, envelopeId) : null;
  if (found && found.env.ticket_id !== ticketId) {
    throw new PreconditionError('ENVELOPE_ID_TAKEN', `El envelope_id ${envelopeId} ya pertenece a un sobre de ${found.env.ticket_id}.`);
  }
  return found;
}

/**
 * Los criterios de un sobre salen de la definición del ticket: se admite un
 * subconjunto (con el texto aclarado), pero no criterios nuevos ni comandos
 * `verify` distintos, que la compuerta del otro lado podría ejecutar.
 */
function checkCriteria(def, criteria) {
  const bad = [];
  for (const ac of criteria ?? []) {
    const own = def.acceptance_criteria.find((d) => d.id === ac?.id);
    if (!own) bad.push(`${ac?.id} no existe en la definición`);
    else if ((ac.verify ?? null) !== (own.verify ?? null)) bad.push(`${ac.id} cambia el comando verify`);
  }
  if (bad.length) {
    throw new PreconditionError(
      'AC_NOT_IN_TICKET',
      `Sobre rechazado: los criterios deben salir de la definición de ${def.id} (${bad.join('; ')}). ` +
        'Para cambiarlos, edita el contrato del ticket.',
      { details: { problems: bad } },
    );
  }
}

function enqueue(s, def, partial, c) {
  const id = def.id;
  const t = s.board.tickets[id];
  if (existingEnvelope(s, partial.envelope_id, id)) return null; // idempotente (reenvío desde outbox)
  const hop = Math.max(Number.isInteger(partial.hop_count) ? partial.hop_count : 0, t.hops);
  const max = c.config.max_hops;
  const env = {
    schema_version: 1,
    envelope_id: partial.envelope_id,
    parent_envelope_id: partial.parent_envelope_id ?? null,
    ticket_id: id,
    from: partial.from,
    to: partial.to,
    intent: partial.intent,
    assigned_subagent: partial.assigned_subagent,
    branch: partial.branch ?? branchFor(def),
    base_ref: partial.base_ref ?? 'develop',
    allowed_files: partial.allowed_files ?? [...def.allowed_files],
    read_context: partial.read_context ?? [...(def.read_context ?? [])],
    acceptance_criteria: partial.acceptance_criteria ?? structuredClone(def.acceptance_criteria),
    findings: partial.findings ?? [],
    hop_count: hop,
    max_hops: max,
    attempt: partial.attempt ?? 0,
    status: 'queued',
    created_at: c.nowIso,
    created_by: { orchestrator: partial.from, machine_id: c.machine_id },
    dispatched_by: null,
  };
  const errors = validate('envelope', env);
  if (errors.length) {
    throw new PreconditionError('ENVELOPE_INVALID', `Sobre rechazado, no cumple el esquema:\n${formatErrors(errors)}`, {
      details: { errors },
    });
  }
  if (env.from === env.to) {
    throw new PreconditionError('SAME_ORCHESTRATOR', `Un sobre debe cruzar entre orquestadores: from y to son ambos "${env.from}".`);
  }
  if (!SUBAGENTS[env.to].includes(env.assigned_subagent)) {
    throw new PreconditionError(
      'UNKNOWN_SUBAGENT',
      `El subagente "${env.assigned_subagent}" no existe en el lado ${env.to}. Válidos: ${SUBAGENTS[env.to].join(', ')}.`,
    );
  }
  const outside = env.allowed_files.filter((p) => !patternWithin(p, def.allowed_files));
  if (outside.length) {
    throw new PreconditionError(
      'FILES_OUTSIDE_TICKET',
      `Sobre rechazado: allowed_files se sale de la definición de ${id}: ${outside.join(', ')}. ` +
        `Permitidos por la definición: ${def.allowed_files.join(', ')}.`,
      { details: { outside } },
    );
  }
  if (env.branch !== branchFor(def)) {
    throw new PreconditionError('BAD_ARGUMENT', `Sobre rechazado: la rama de ${id} es ${branchFor(def)}, no ${env.branch}.`);
  }
  checkCriteria(def, partial.acceptance_criteria);
  // El circuito se comprueba con el sobre ya validado: un sobre inválido se
  // rechaza sin efectos y nunca puede abrir (ni gastar) el circuito.
  if (hop >= max) {
    t.hops = hop;
    openCircuit(
      s,
      id,
      c,
      `Circuito abierto: el sobre ${env.envelope_id} (${env.from} → ${env.to}, ${env.intent}) tendría hop_count ${hop} y el máximo es ${max}.`,
    );
    throw new PreconditionError(
      'CIRCUIT_OPEN',
      `Despacho rechazado: ${id} ya cruzó ${hop} veces entre orquestadores (max_hops = ${max}). ` +
        `El circuito queda abierto y el ticket bloqueado. Solo una persona puede reabrirlo con: npm run bus -- reset-circuit ${id} --reason "<motivo>".`,
      { state: s },
    );
  }
  const q = s.queues[queueName(env.to)];
  q.envelopes.push(env);
  pruneQueue(q);
  t.hops = hop + 1;
  t.updated_at = c.nowIso;
  addEntry(s, id, c, {
    subject: 'envelope',
    from: null,
    to: 'queued',
    envelope_id: env.envelope_id,
    reason: `Sobre ${env.intent} de ${env.from} a ${env.to} (${env.assigned_subagent}), hop_count ${hop}/${max}.`,
  });
  return env;
}

// ---------------------------------------------------------------------------
// Operaciones públicas

/** Añade como backlog los tickets definidos que aún no están en el tablero. */
export function ensureTickets(state, defs, ctx) {
  const c = norm(ctx);
  const s = clone(state);
  for (const id of Object.keys(defs ?? {}).sort()) ensureOnBoard(s, id, c);
  return s;
}

/** Pasa a ready los tickets en backlog con todas sus dependencias en merged. */
export function promoteReady(state, defs, ctx) {
  const c = norm(ctx);
  const s = clone(state);
  for (const id of Object.keys(defs ?? {}).sort()) {
    const t = s.board.tickets[id];
    if (t?.status === 'backlog' && !t.circuit_open && missingDependencies(s, defs[id]).length === 0) {
      transition(s, id, 'ready', c, 'Dependencias cumplidas: listo para reclamar.');
    }
  }
  return s;
}

/** ensureTickets + promoteReady: lo que se aplica antes de cada operación de escritura. */
export function prepareState(state, defs, ctx) {
  return promoteReady(ensureTickets(state, defs, ctx), defs, ctx);
}

/**
 * Reclama un ticket para (ctx.orchestrator, ctx.machine_id).
 * args: { ticket_id, takeover?: boolean, reason?: string }
 */
export function claimTicket(state, defs, args, ctx) {
  const c = norm(ctx);
  const id = args?.ticket_id;
  const def = requireDef(defs, id);
  requireOrchestrator(c, 'Reclamar un ticket');
  const s = clone(state);
  const t = ensureOnBoard(s, id, c);

  if (t.circuit_open) throw circuitError(id, t);
  if (!CLAIMABLE_STATUSES.includes(t.status)) {
    throw new PreconditionError(
      'BAD_STATUS',
      `No se puede reclamar ${id}: está en "${t.status}". Solo se reclaman tickets en ${CLAIMABLE_STATUSES.join(', ')}.`,
    );
  }
  const missing = missingDependencies(s, def);
  if (missing.length) {
    throw new PreconditionError(
      'DEPS_NOT_MERGED',
      `No se puede reclamar ${id}: sus dependencias no están en merged: ${missing.map((d) => `${d} (${s.board.tickets[d]?.status ?? 'sin alta'})`).join(', ')}.`,
      { details: { missing } },
    );
  }

  const prev = t.lease;
  const mine = prev && prev.machine_id === c.machine_id;
  const foreignActive = prev && !mine && leaseActive(prev, c.now);
  if (foreignActive && !args.takeover) {
    throw new PreconditionError(
      'LEASE_HELD',
      `${id} ya está reclamado por ${describeLease(prev)}. Si de verdad debes quitárselo, usa "npm run bus -- claim ${id} --takeover" (queda registrado).`,
      { details: { lease: prev } },
    );
  }
  if (!mine) {
    const overlap = overlappingTickets(s, defs, id, def.allowed_files);
    if (overlap.length) {
      throw new PreconditionError(
        'OVERLAP',
        `No se puede reclamar ${id}: sus allowed_files pueden solaparse con tickets en curso: ${overlap.join(', ')}. Espera a que terminen.`,
        { details: { overlap } },
      );
    }
  }

  t.lease = newLease(c);
  t.allowed_files = [...def.allowed_files];
  t.branch ??= branchFor(def);
  t.updated_at = c.nowIso;
  let reason;
  if (foreignActive) reason = `Toma forzada (--takeover) del arriendo de ${describeLease(prev)}.`;
  else if (prev && !mine) reason = `Arriendo vencido de ${describeLease(prev)} tomado por esta máquina.`;
  else if (mine) reason = 'Arriendo renovado por la misma máquina.';
  else reason = `Reclamado por ${c.orchestrator}.`;
  if (args.reason) reason += ` Motivo: ${args.reason}`;
  const extra = prev ? { previous_lease: prev } : {};

  if (t.status === 'backlog' || t.status === 'ready') {
    transition(s, id, 'claimed', c, reason, extra);
  } else {
    addEntry(s, id, c, { subject: 'lease', from: t.status, to: t.status, reason, ...extra });
  }
  return s;
}

/** --takeover explícito: reclama aunque otra máquina tenga un arriendo vigente. */
export function takeover(state, defs, args, ctx) {
  return claimTicket(state, defs, { ...args, takeover: true }, ctx);
}

/** Libera el arriendo. claimed -> ready; en otros estados solo se quita el arriendo (reanudable). */
export function releaseTicket(state, defs, args, ctx) {
  const c = norm(ctx);
  const id = args?.ticket_id;
  const s = clone(state);
  const t = requireOnBoard(s, id);
  if (!t.lease) throw new PreconditionError('NOT_CLAIMED', `${id} no tiene arriendo que liberar.`);
  if (t.lease.machine_id !== c.machine_id && leaseActive(t.lease, c.now)) {
    throw new PreconditionError(
      'LEASE_HELD',
      `No puedes liberar ${id}: el arriendo vigente es de ${describeLease(t.lease)}. Libéralo desde esa máquina o usa claim --takeover.`,
      { details: { lease: t.lease } },
    );
  }
  const prev = t.lease;
  t.lease = null;
  const reason = `Arriendo liberado.${args.reason ? ` Motivo: ${args.reason}` : ''}`;
  if (t.status === 'claimed') transition(s, id, 'ready', c, reason, { previous_lease: prev });
  else {
    t.updated_at = c.nowIso;
    addEntry(s, id, c, { subject: 'lease', from: t.status, to: t.status, reason, previous_lease: prev });
  }
  return s;
}

/** claimed -> in_progress (exige el arriendo de esta máquina). */
export function startTicket(state, defs, args, ctx) {
  const c = norm(ctx);
  const id = args?.ticket_id;
  const s = clone(state);
  const t = requireOnBoard(s, id);
  if (t.circuit_open) throw circuitError(id, t);
  requireOwnLease(t, id, c);
  if (t.status !== 'claimed') {
    throw new PreconditionError('BAD_STATUS', `Solo se inicia un ticket en "claimed"; ${id} está en "${t.status}".`);
  }
  t.lease = { ...t.lease, lease_until: newLease({ ...c, orchestrator: t.lease.orchestrator }).lease_until };
  transition(s, id, 'in_progress', c, args.reason || 'Trabajo iniciado.');
  return s;
}

/**
 * Publica el handoff de un ticket tras la compuerta.
 * args: { ticket_id, summary, evidence: [{ac_id, evidence}], gate: {passed, report},
 *         envelope_id (para el sobre de vuelta), branch?, commit?, parent_envelope_id? }
 */
export function publishHandoff(state, defs, args, ctx) {
  const c = norm(ctx);
  const id = args?.ticket_id;
  const def = requireDef(defs, id);
  requireOrchestrator(c, 'Publicar un handoff');
  const s = clone(state);
  const t = requireOnBoard(s, id);
  if (t.circuit_open) throw circuitError(id, t);
  // Idempotencia: si el sobre de vuelta ya existe, el handoff ya se publicó (reenvío desde outbox).
  if (existingEnvelope(s, args.envelope_id, id)) return s;
  requireOwnLease(t, id, c);
  if (args.branch !== undefined && args.branch !== branchFor(def)) {
    throw new PreconditionError(
      'BAD_ARGUMENT',
      `La rama de ${id} es ${branchFor(def)}; no se publica un handoff desde ${JSON.stringify(args.branch)}.`,
    );
  }
  if (!['claimed', 'in_progress'].includes(t.status)) {
    throw new PreconditionError('BAD_STATUS', `Solo se publica un handoff desde claimed o in_progress; ${id} está en "${t.status}".`);
  }
  if (typeof args.summary !== 'string' || !args.summary.trim()) {
    throw new PreconditionError('BAD_ARGUMENT', 'Falta "summary": resume en una o dos frases qué cambiaste.');
  }
  const evidence = Array.isArray(args.evidence) ? args.evidence : [];
  const bad = evidence.filter((e) => !e || typeof e.ac_id !== 'string' || typeof e.evidence !== 'string' || !e.evidence.trim());
  if (bad.length) {
    throw new PreconditionError('BAD_ARGUMENT', 'Cada elemento de "evidence" debe ser {ac_id, evidence} con texto no vacío.');
  }
  const acIds = def.acceptance_criteria.map((a) => a.id);
  const unknown = evidence.map((e) => e.ac_id).filter((a) => !acIds.includes(a));
  if (unknown.length) {
    throw new PreconditionError('EVIDENCE_UNKNOWN_AC', `Criterios inexistentes en ${id}: ${unknown.join(', ')}. Válidos: ${acIds.join(', ')}.`);
  }
  const missing = acIds.filter((a) => !evidence.some((e) => e.ac_id === a));
  if (missing.length) {
    throw new PreconditionError(
      'EVIDENCE_MISSING',
      `Falta evidencia para los criterios de ${id}: ${missing.join(', ')}. Cada criterio necesita su evidencia (comando ejecutado y resultado).`,
      { details: { missing } },
    );
  }
  const gate = args.gate;
  if (!gate || typeof gate.passed !== 'boolean') {
    throw new PreconditionError('GATE_MISSING', 'No hay resultado de la compuerta de calidad: no existe handoff sin compuerta.');
  }

  const attempt = t.gate_attempts + 1;
  const report = trimReport(gate.report);
  t.last_gate = { passed: gate.passed, at: c.nowIso, machine_id: c.machine_id };
  if (!gate.passed) {
    t.gate_attempts = attempt;
    const max = c.config.max_gate_attempts;
    const gateEntry = { passed: false, attempt, report };
    if (attempt >= max) {
      transition(s, id, 'gate_failed', c, `Compuerta fallida por ${attempt}ª vez (máximo ${max}): el ticket pasa a gate_failed.`, {
        gate: gateEntry,
      });
    } else {
      t.updated_at = c.nowIso;
      addEntry(s, id, c, {
        subject: 'ticket',
        from: t.status,
        to: t.status,
        reason: `Compuerta fallida (intento ${attempt} de ${max}).`,
        gate: gateEntry,
      });
    }
    throw new PreconditionError(
      'GATE_FAILED',
      `La compuerta de calidad falló (intento ${attempt} de ${max}).` +
        (attempt >= max ? ` El ticket pasa a gate_failed y necesita intervención.` : ' Corrige los errores y vuelve a publicar.') +
        `\n\n${report}`,
      { state: s, details: { attempt, max } },
    );
  }

  t.gate_attempts = 0;
  t.lease = { ...t.lease, lease_until: newLease({ ...c, orchestrator: t.lease.orchestrator }).lease_until };
  if (args.branch) t.branch = args.branch;
  const extra = {
    summary: args.summary.slice(0, 8000),
    evidence: evidence.map((e) => ({ ac_id: e.ac_id, evidence: e.evidence.slice(0, 4000) })),
    gate: { passed: true, attempt, report },
  };
  if (args.branch) extra.branch = args.branch;
  if (args.commit) extra.commit = args.commit;
  transition(s, id, 'review', c, `Handoff publicado por ${c.orchestrator} con la compuerta en verde.`, extra);

  const to = otherOrchestrator(c.orchestrator);
  let parent = args.parent_envelope_id ?? null;
  if (!parent) {
    const mine = s.queues[queueName(c.orchestrator)].envelopes.filter((e) => e.ticket_id === id);
    parent = mine.length ? mine[mine.length - 1].envelope_id : null;
  }
  const parentEnv = parent ? findEnvelope(s, parent)?.env : null;
  if (args.parent_envelope_id != null && parentEnv?.ticket_id !== id) {
    throw new PreconditionError('PARENT_UNKNOWN', `parent_envelope_id ${args.parent_envelope_id} no existe o es de otro ticket.`);
  }
  enqueue(
    s,
    def,
    {
      envelope_id: args.envelope_id ?? c.ids.envelope(),
      parent_envelope_id: parentEnv ? parent : null,
      from: c.orchestrator,
      to,
      intent: 'review',
      assigned_subagent: args.assigned_subagent ?? REVIEWER[to],
      branch: args.branch && /^(feat|arch)\//.test(args.branch) ? args.branch : undefined,
      hop_count: parentEnv ? parentEnv.hop_count + 1 : 0,
    },
    c,
  );
  return s;
}

/**
 * Subagente que debe recibir un sobre hacia `to` con `intent`, según la
 * definición del ticket, o null si la definición no lo fija:
 *  - a Gemini con intent review: siempre su revisor (vektor-architect);
 *  - a Claude: el assigned_subagent del ticket si es de Claude; si el ticket
 *    es de Gemini, el revisor de Claude (db-qa-gatekeeper).
 */
export function expectedSubagent(def, to, intent) {
  if (to === 'gemini') return intent === 'review' ? REVIEWER.gemini : null;
  if (to === 'claude') return SUBAGENTS.claude.includes(def?.assigned_subagent) ? def.assigned_subagent : REVIEWER.claude;
  return null;
}

/**
 * Campos de un sobre que NO decide quien llama (dispatch_to_* del servidor
 * MCP): assigned_subagent se fija con expectedSubagent (si quien llama envía
 * otro, BAD_ARGUMENT) y read_context debe ser un subconjunto exacto del
 * read_context de la definición (vacío u omitido: el de la definición).
 * Devuelve { assigned_subagent, read_context }.
 */
export function resolveDispatchFields(def, { to, intent, assigned_subagent, read_context } = {}) {
  const id = def?.id ?? '(sin definición)';
  const expected = expectedSubagent(def, to, intent);
  let subagent = assigned_subagent ?? null;
  if (expected) {
    if (subagent !== null && subagent !== expected) {
      throw new PreconditionError(
        'BAD_ARGUMENT',
        `assigned_subagent no válido: un sobre ${intent} de ${id} hacia ${to} lo recibe siempre ${expected} (según la definición del ticket), no ${JSON.stringify(subagent)}. ` +
          'Omite assigned_subagent o pon ese valor.',
        { details: { expected, received: subagent } },
      );
    }
    subagent = expected;
  } else if (!subagent) {
    throw new PreconditionError('BAD_ARGUMENT', `Falta assigned_subagent: indica qué subagente de ${to} hará el trabajo (${(SUBAGENTS[to] ?? []).join(', ')}).`);
  }
  const allowed = [...(def?.read_context ?? [])];
  let context = allowed;
  if (read_context !== undefined && read_context !== null) {
    if (!Array.isArray(read_context)) throw new PreconditionError('BAD_ARGUMENT', 'read_context debe ser una lista de rutas.');
    if (read_context.length) {
      const outside = read_context.filter((p) => !allowed.includes(p));
      if (outside.length) {
        throw new PreconditionError(
          'BAD_ARGUMENT',
          `read_context no válido: ${outside.map((p) => JSON.stringify(p)).join(', ')} no está en el read_context de la definición de ${id} ` +
            `(${allowed.length ? allowed.join(', ') : 'vacío'}). Solo se admite un subconjunto; para ampliarlo, edita el contrato del ticket.`,
          { details: { outside, allowed } },
        );
      }
      context = [...new Set(read_context)];
    }
  }
  return { assigned_subagent: subagent, read_context: context };
}

/**
 * Valida y encola un sobre. args: { envelope: { envelope_id?, ticket_id, to, intent,
 * assigned_subagent, parent_envelope_id?, allowed_files?, read_context?,
 * acceptance_criteria?, findings?, hop_count?, attempt?, branch?, base_ref? } }.
 * `from` es ctx.orchestrator. hop_count nunca baja de lo que ya registra el tablero.
 */
export function dispatchEnvelope(state, defs, args, ctx) {
  const c = norm(ctx);
  const input = args?.envelope ?? args ?? {};
  const id = input.ticket_id;
  const def = requireDef(defs, id);
  requireOrchestrator(c, 'Despachar un sobre');
  if (!ORCHESTRATORS.includes(input.to)) {
    throw new PreconditionError('BAD_ARGUMENT', `Destino de sobre no válido: ${JSON.stringify(input.to)} (claude o gemini).`);
  }
  if (!INTENTS.includes(input.intent)) {
    throw new PreconditionError('BAD_ARGUMENT', `intent no válido: ${JSON.stringify(input.intent)}. Válidos: ${INTENTS.join(', ')}.`);
  }
  const s = clone(state);
  const t = ensureOnBoard(s, id, c);
  if (existingEnvelope(s, input.envelope_id, id)) return s; // idempotente
  if (t.circuit_open) throw circuitError(id, t);
  if (t.status === 'merged') throw new PreconditionError('BAD_STATUS', `${id} ya está en merged: no admite más sobres.`);

  if (input.intent === 'build' || input.intent === 'fix') {
    const overlap = overlappingTickets(s, defs, id, input.allowed_files ?? def.allowed_files);
    if (overlap.length) {
      throw new PreconditionError(
        'OVERLAP',
        `Sobre rechazado: los allowed_files de ${id} pueden solaparse con tickets en curso: ${overlap.join(', ')}.`,
        { details: { overlap } },
      );
    }
  }
  let parentHop = -1;
  if (input.parent_envelope_id != null) {
    const p = findEnvelope(s, input.parent_envelope_id)?.env;
    if (!p || p.ticket_id !== id) {
      throw new PreconditionError('PARENT_UNKNOWN', `parent_envelope_id ${input.parent_envelope_id} no existe o es de otro ticket.`);
    }
    parentHop = p.hop_count;
  }

  if (input.intent === 'fix' && ['review', 'awaiting_browser_qa', 'approved', 'gate_failed'].includes(t.status)) {
    if (t.status === 'gate_failed') t.gate_attempts = 0;
    transition(s, id, 'in_progress', c, `Cambios solicitados por ${c.orchestrator} (sobre fix).`);
  }

  enqueue(
    s,
    def,
    {
      ...input,
      envelope_id: input.envelope_id ?? c.ids.envelope(),
      from: c.orchestrator,
      hop_count: Math.max(Number.isInteger(input.hop_count) ? input.hop_count : 0, parentHop + 1),
    },
    c,
  );
  return s;
}

/** queued -> dispatched. Solo si estaba queued: dos máquinas no despachan el mismo sobre. */
export function markDispatched(state, defs, args, ctx) {
  const c = norm(ctx);
  const s = clone(state);
  const env = requireEnvelope(s, args?.envelope_id);
  if (env.status !== 'queued') {
    const by = env.dispatched_by ? ` por la máquina ${env.dispatched_by.machine_id} (${env.dispatched_by.at})` : '';
    throw new PreconditionError(
      'ENVELOPE_NOT_QUEUED',
      `El sobre ${env.envelope_id} no está en cola: su estado es "${env.status}"${by}.`,
      { details: { status: env.status, dispatched_by: env.dispatched_by } },
    );
  }
  const t = s.board.tickets[env.ticket_id];
  if (t?.circuit_open) throw circuitError(env.ticket_id, t);
  env.dispatched_by = { machine_id: c.machine_id, at: c.nowIso };
  envelopeTransition(s, env, 'dispatched', c, args.reason || `Despachado desde la máquina ${c.machine_id}.`);
  return s;
}

/** queued|dispatched -> consumed. */
export function consumeEnvelope(state, defs, args, ctx) {
  const c = norm(ctx);
  const s = clone(state);
  const env = requireEnvelope(s, args?.envelope_id);
  if (!['queued', 'dispatched'].includes(env.status)) {
    throw new PreconditionError('ENVELOPE_NOT_PENDING', `El sobre ${env.envelope_id} ya está en "${env.status}".`);
  }
  envelopeTransition(s, env, 'consumed', c, args.reason || 'Sobre consumido.');
  return s;
}

/** queued|dispatched -> failed (args.reason obligatorio). */
export function failEnvelope(state, defs, args, ctx) {
  const c = norm(ctx);
  if (!args?.reason) throw new PreconditionError('BAD_ARGUMENT', 'Indica el motivo del fallo del sobre (reason).');
  const s = clone(state);
  const env = requireEnvelope(s, args.envelope_id);
  if (!['queued', 'dispatched'].includes(env.status)) {
    throw new PreconditionError('ENVELOPE_NOT_PENDING', `El sobre ${env.envelope_id} ya está en "${env.status}".`);
  }
  envelopeTransition(s, env, 'failed', c, args.reason);
  return s;
}

/** Reabre un circuito. Solo una persona (ctx.actor === 'human'), con motivo. */
export function resetCircuit(state, defs, args, ctx) {
  const c = norm(ctx);
  const id = args?.ticket_id;
  if (c.actor !== 'human') {
    throw new PreconditionError('HUMAN_ONLY', 'Solo una persona puede reabrir un circuito, con "npm run bus -- reset-circuit <ID> --reason ...".');
  }
  if (!args.reason || !String(args.reason).trim()) {
    throw new PreconditionError('BAD_ARGUMENT', 'reset-circuit exige --reason "<motivo>".');
  }
  const s = clone(state);
  const t = requireOnBoard(s, id);
  if (!t.circuit_open) throw new PreconditionError('CIRCUIT_NOT_OPEN', `El circuito de ${id} no está abierto.`);
  const to = t.blocked_from && t.blocked_from !== 'blocked' ? t.blocked_from : 'ready';
  t.circuit_open = false;
  t.hops = 0;
  t.blocked_reason = null;
  t.blocked_from = null;
  transition(s, id, to, c, `Circuito reabierto por una persona. Motivo: ${args.reason}`);
  return s;
}

/**
 * Transición manual según TRANSITIONS. args: { ticket_id, to, reason }.
 * claimed y review tienen su propia operación (claim, publish).
 */
export function setStatus(state, defs, args, ctx) {
  const c = norm(ctx);
  const id = args?.ticket_id;
  const to = args?.to;
  const s = clone(state);
  const t = requireOnBoard(s, id);
  if (!STATUSES.includes(to)) throw new PreconditionError('BAD_ARGUMENT', `Estado desconocido: ${JSON.stringify(to)}.`);
  if (!args.reason || !String(args.reason).trim()) throw new PreconditionError('BAD_ARGUMENT', 'Indica el motivo del cambio de estado.');
  if (t.status === 'blocked' && t.circuit_open) throw circuitError(id, t);
  if (to === 'claimed') throw new PreconditionError('BAD_TRANSITION', 'Para pasar a claimed usa claim (comprueba dependencias, arriendo y solapes).');
  if (to === 'review') throw new PreconditionError('BAD_TRANSITION', 'Para pasar a review usa publish_handoff (ejecuta la compuerta).');
  if (!TRANSITIONS[t.status].includes(to)) {
    throw new PreconditionError(
      'BAD_TRANSITION',
      `Transición no válida para ${id}: ${t.status} -> ${to}. Desde ${t.status} se puede ir a: ${TRANSITIONS[t.status].join(', ') || '(ninguno)'}.`,
    );
  }
  if (to === 'blocked') {
    t.blocked_from = t.status;
    t.blocked_reason = String(args.reason).slice(0, 500);
  } else if (t.status === 'blocked') {
    t.blocked_from = null;
    t.blocked_reason = null;
  }
  if (['backlog', 'ready', 'merged'].includes(to)) t.lease = null;
  if (to === 'in_progress' && t.status === 'gate_failed') t.gate_attempts = 0;
  transition(s, id, to, c, args.reason);
  return s;
}

/** Nombre de operación -> función. Lo usan el CLI, el servidor MCP y el reenvío del outbox. */
export const OPS = {
  claim: claimTicket,
  takeover,
  release: releaseTicket,
  start: startTicket,
  publish: publishHandoff,
  dispatch: dispatchEnvelope,
  mark_dispatched: markDispatched,
  consume: consumeEnvelope,
  fail: failEnvelope,
  reset_circuit: resetCircuit,
  set_status: setStatus,
};

/** Aplica una operación por nombre. */
export function applyOp(state, defs, op, args, ctx) {
  const fn = OPS[op];
  if (!fn) throw new PreconditionError('BAD_ARGUMENT', `Operación desconocida del bus: ${op}.`);
  return fn(state, defs, args, ctx);
}

// ---------------------------------------------------------------------------
// E/S: definiciones de tickets del árbol de trabajo

export class DefinitionsError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DefinitionsError';
  }
}

/** Carpeta de las definiciones de tickets, relativa a la raíz del repo y con '/'. */
export const DEFINITIONS_DIR = '.orchestrator/contracts/tickets';

/**
 * Lee y valida .orchestrator/contracts/tickets/*.json del ÁRBOL DE TRABAJO de
 * `root`. Devuelve { <ID>: definición } con depends_on y read_context
 * normalizados a []. Para leerlas de un ref confirmado (config.definitions_ref)
 * usa loadDefinitionsFromRef de git-state.mjs.
 */
export function loadDefinitions(root) {
  const dir = join(root, ...DEFINITIONS_DIR.split('/'));
  if (!existsSync(dir)) return {};
  const files = readdirSync(dir)
    .filter((x) => x.endsWith('.json'))
    .map((f) => ({ name: f, content: readFileSync(join(dir, f), 'utf8') }));
  return parseDefinitions(files);
}

/**
 * Valida y combina archivos de definiciones ya leídos: [{ name, content }]
 * (name = nombre del archivo dentro de DEFINITIONS_DIR). Función pura.
 * Lanza DefinitionsError con todos los problemas encontrados.
 */
export function parseDefinitions(files) {
  const defs = {};
  const problems = [];
  const origin = {};
  for (const { name: f, content } of [...files].sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0))) {
    const rel = `${DEFINITIONS_DIR}/${f}`;
    let data;
    try {
      data = JSON.parse(content);
    } catch (err) {
      problems.push(`${rel}: JSON no válido (${err.message})`);
      continue;
    }
    const errors = validate('ticket-defs', data);
    if (errors.length) {
      problems.push(`${rel} no cumple el esquema ticket-defs:\n${formatErrors(errors)}`);
      continue;
    }
    for (const t of data.tickets) {
      if (defs[t.id]) {
        problems.push(`${rel}: el ticket ${t.id} ya está definido en ${origin[t.id]}`);
        continue;
      }
      origin[t.id] = rel;
      defs[t.id] = { ...t, depends_on: t.depends_on ?? [], read_context: t.read_context ?? [] };
    }
  }
  for (const def of Object.values(defs)) {
    for (const d of def.depends_on) {
      if (d === def.id) problems.push(`${origin[def.id]}: ${def.id} depende de sí mismo`);
      else if (!defs[d]) problems.push(`${origin[def.id]}: ${def.id} depende de ${d}, que no está definido`);
    }
  }
  if (problems.length) throw new DefinitionsError(`Definiciones de tickets no válidas:\n${problems.join('\n')}`);
  return defs;
}
