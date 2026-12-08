// Resumen corto del tablero para el arranque de sesión (session-sync.mjs).
// En español, menos de 2 KB, pensado para que lo lea un modelo o una persona.

export const SUMMARY_MAX_BYTES = 1900;
const LIST_MAX = 6;
const RESUMABLE = ['claimed', 'in_progress', 'gate_failed'];
const WATCH = ['review', 'awaiting_browser_qa', 'gate_failed', 'blocked'];

function capList(items, max = LIST_MAX) {
  if (items.length <= max) return items;
  return [...items.slice(0, max), `… y ${items.length - max} más`];
}

const leaseExpired = (lease, now) => !lease || Date.parse(lease.lease_until) <= now.getTime();

/** Recorta a `max` bytes UTF-8 sin partir caracteres. */
export function clampBytes(text, max = SUMMARY_MAX_BYTES) {
  if (Buffer.byteLength(text, 'utf8') <= max) return text;
  const tail = '\n…[resumen recortado: npm run bus -- status]';
  let s = text;
  while (Buffer.byteLength(s + tail, 'utf8') > max) s = s.slice(0, Math.max(0, s.length - 64));
  return s.replace(/\n[^\n]*$/, '') + tail;
}

/**
 * agent: 'claude' | 'gemini' | 'cli'. info: { state, defs, defsError, machine,
 * exists, stale, staleReason, pending, ref, activeTicket, now, errors }.
 */
export function buildSummary(agent, info) {
  const now = info.now ?? new Date();
  const lines = [];
  const who = agent === 'cli' ? 'esta máquina' : agent === 'claude' ? 'Claude' : 'Gemini';
  const tickets = info.state?.board?.tickets ?? {};
  const defs = info.defs ?? {};
  const me = info.machine?.machine_id ?? null;
  const ref = info.ref ? info.ref.slice(0, 12) : null;
  lines.push(`Bus VEKTOR · tablero ${ref ? `@ ${ref}` : '(sin estado)'} · máquina ${me ?? '?'} · resumen para ${who}`);

  const warnings = [];
  if (info.stale) warnings.push(`sin sincronizar (${info.staleReason || 'sin red'}): se muestra el último estado conocido`);
  if (!info.exists) warnings.push('ops/state no existe todavía en el remoto (npm run bus -- init)');
  if (info.defsError) warnings.push(`definiciones de tickets no válidas: ${info.defsError}`);
  for (const e of info.errors ?? []) warnings.push(e);
  if (info.activeTicket) lines.push(`Ticket activo de esta sesión: ${info.activeTicket}.`);

  // Tickets propios en curso o reanudables.
  const mine = [];
  for (const [id, t] of Object.entries(tickets).sort(([a], [b]) => a.localeCompare(b))) {
    if (!RESUMABLE.includes(t.status)) continue;
    const owner = defs[id]?.orchestrator ?? t.lease?.orchestrator ?? null;
    if (agent !== 'cli' && owner && owner !== agent) continue;
    const ours = t.lease?.machine_id === me;
    const expired = leaseExpired(t.lease, now);
    if (!ours && !expired) continue;
    let how;
    if (ours && !expired) how = `arriendo tuyo hasta ${t.lease.lease_until.slice(0, 16)}Z`;
    else if (ours) how = 'tu arriendo venció: renuévalo reclamándolo';
    else if (t.lease) how = `arriendo vencido de ${t.lease.machine_id}: reanudable`;
    else how = 'sin arriendo: reanudable';
    mine.push(`${id} [${t.status}] ${how}`);
  }
  lines.push(mine.length ? `Tus tickets en curso o reanudables:\n${capList(mine).map((l) => `  - ${l}`).join('\n')}` : 'Tus tickets en curso o reanudables: ninguno.');

  // Sobres en cola.
  const queues = agent === 'cli' ? ['claude', 'gemini'] : [agent];
  for (const q of queues) {
    const envs = info.state?.queues?.[`to-${q}`]?.envelopes ?? [];
    const queued = envs.filter((e) => e.status === 'queued');
    const dispatched = envs.filter((e) => e.status === 'dispatched').length;
    const label = agent === 'cli' ? `Sobres para ${q}` : 'Sobres en cola para ti';
    if (!queued.length) {
      lines.push(`${label}: ninguno en cola${dispatched ? ` (${dispatched} despachados en curso)` : ''}.`);
    } else {
      const items = queued.map((e) => `${e.ticket_id} ${e.intent} → ${e.assigned_subagent} (de ${e.from}, salto ${e.hop_count}/${e.max_hops})`);
      lines.push(`${label}: ${queued.length} en cola${dispatched ? `, ${dispatched} despachados` : ''}:\n${capList(items).map((l) => `  - ${l}`).join('\n')}`);
    }
  }

  // Tickets que esperan revisión, QA visual, o están bloqueados.
  const watch = [];
  for (const st of WATCH) {
    const ids = Object.entries(tickets)
      .filter(([, t]) => t.status === st)
      .map(([id]) => id)
      .sort();
    if (ids.length) watch.push(`${st}: ${capList(ids, 8).join(', ')}`);
  }
  lines.push(watch.length ? `Para vigilar:\n${watch.map((l) => `  - ${l}`).join('\n')}` : 'Para vigilar: nada en review, QA visual, bloqueado ni con compuerta fallida.');

  // Avisos.
  const circuits = Object.entries(tickets)
    .filter(([, t]) => t.circuit_open)
    .map(([id]) => id)
    .sort();
  if (circuits.length) warnings.push(`CIRCUITO ABIERTO en ${capList(circuits, 8).join(', ')}: solo una persona lo reabre (npm run bus -- reset-circuit <ID> --reason "...")`);
  if (info.pending) warnings.push(`outbox con ${info.pending} operación(es) pendientes de enviar (se reenvían al sincronizar con red: npm run bus -- sync)`);
  if (warnings.length) lines.push(`Avisos:\n${warnings.map((w) => `  - ${w}`).join('\n')}`);

  if (agent === 'claude') lines.push('Trabaja solo en los allowed_files del ticket y termina con mcp__agent-bus__publish_handoff (o libera el ticket).');
  else if (agent === 'gemini') lines.push('Usa read_board para el detalle; los sobres para Claude se envían con dispatch_to_claude.');
  else lines.push('Detalle: npm run bus -- status. Reanudar un ticket: npm run ticket:resume <ID>.');
  return clampBytes(lines.join('\n'));
}

/** Resumen mínimo cuando algo falló: nunca bloquea la sesión. */
export function minimalSummary(agent, message) {
  return clampBytes(
    `Bus VEKTOR · resumen para ${agent === 'cli' ? 'esta máquina' : agent === 'claude' ? 'Claude' : 'Gemini'}\n` +
      `Avisos:\n  - no se pudo preparar el resumen del tablero: ${message}\n` +
      'Revisa el estado con: npm run bus -- status',
  );
}
