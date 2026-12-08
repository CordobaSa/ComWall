#!/usr/bin/env node
// Servidor MCP del bus (stdio, JSON-RPC 2.0, un mensaje JSON por línea).
//
// stdout SOLO lleva mensajes del protocolo; los registros van a
// .orchestrator/.local/logs/. Quién llama sale de VEKTOR_ORCHESTRATOR
// (claude|gemini) en el entorno del servidor; la máquina, de lib/machine.
// Raíz del repo: VEKTOR_REPO_ROOT o, si no, la del checkout que contiene este
// script (import.meta.url), nunca la del directorio de trabajo (plan 3.2, ADR 0001).
//
// Herramientas: read_board, claim_ticket, publish_handoff, dispatch_to_claude,
// dispatch_to_gemini. reset-circuit NO existe aquí: solo una persona, por CLI.

import { existsSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { resolve } from 'node:path';

import {
  activeTicket, assertWorktreePathArg, checkBranchPushable, isMainModule, loadGate, loadTicketDefinitions, resolvePublishTree, runOp,
} from './bus.mjs';
import {
  DefinitionsError, INTENTS, PreconditionError, SUBAGENTS, defaultIds, missingDependencies, prepareState, publishHandoff, resolveDispatchFields,
} from './lib/board.mjs';
import { GitError, listOutbox, loadConfig, materializeView, readState, runGit } from './lib/git-state.mjs';
import { createLogger } from './lib/log.mjs';
import { loadMachine } from './lib/machine.mjs';
import { SCRIPT_REPO_ROOT } from './lib/paths.mjs';
import { formatErrors, validate } from './lib/schema.mjs';

export const SUPPORTED_PROTOCOLS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
export const DEFAULT_PROTOCOL = '2025-06-18';
const SERVER_INFO = { name: 'agent-bus', title: 'Bus VEKTOR', version: '0.2.0' };

const root = process.env.VEKTOR_REPO_ROOT ? resolve(process.env.VEKTOR_REPO_ROOT) : SCRIPT_REPO_ROOT;
const caller = ['claude', 'gemini'].includes(process.env.VEKTOR_ORCHESTRATOR) ? process.env.VEKTOR_ORCHESTRATOR : null;
const log = createLogger(root, 'mcp');

// Nada que no sea protocolo puede llegar a stdout: cualquier console.* va al registro.
for (const m of ['log', 'info', 'warn', 'error', 'debug', 'trace']) {
  console[m] = (...a) => log.warn(`console.${m}: ${a.map(String).join(' ')}`);
}

// ---------------------------------------------------------------------------
// Herramientas

const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const TICKET_ID = str('ID del ticket, p. ej. WK1-HUD-001.', { pattern: '^[A-Z0-9]+(-[A-Z0-9]+)+$' });
const AC_ITEMS = {
  type: 'array',
  items: {
    type: 'object',
    required: ['id', 'text'],
    additionalProperties: false,
    properties: { id: str('ID del criterio (AC1...)'), text: str('Texto del criterio'), verify: str('Comando de verificación opcional') },
  },
};
const dispatchSchema = (to) => ({
  type: 'object',
  required: ['ticket_id', 'intent'],
  additionalProperties: false,
  properties: {
    ticket_id: TICKET_ID,
    intent: str('Qué se pide.', { enum: INTENTS }),
    assigned_subagent: str(
      to === 'gemini'
        ? 'Subagente de gemini que hará el trabajo. Con intent review lo fija el bus (vektor-architect): omítelo o pon ese valor.'
        : 'Opcional: lo fija el bus con la definición del ticket (su assigned_subagent, o db-qa-gatekeeper si el ticket es de Gemini). Si lo pones, debe coincidir.',
      { enum: SUBAGENTS[to] },
    ),
    acceptance_criteria: { ...AC_ITEMS, description: 'Opcional: por defecto, los criterios de la definición del ticket.' },
    findings: {
      type: 'array',
      description: 'Hallazgos del revisor; cada uno referencia un criterio (ac_id) o un archivo (file).',
      items: {
        type: 'object',
        required: ['text'],
        additionalProperties: false,
        properties: {
          ac_id: str('Criterio afectado'),
          file: str('Archivo afectado, relativo al repo con /'),
          line: { type: 'integer', minimum: 1 },
          severity: str('Gravedad', { enum: ['blocker', 'major', 'minor', 'info'] }),
          text: str('Qué hay que corregir'),
        },
      },
    },
    read_context: {
      type: 'array',
      items: str('Ruta relativa al repo'),
      description: 'Opcional: subconjunto del read_context de la definición del ticket que debe leer el receptor. Vacío u omitido: el de la definición.',
    },
    parent_envelope_id: str('Sobre al que responde este (si responde a uno).'),
  },
});

export const TOOLS = [
  {
    name: 'read_board',
    title: 'Leer el tablero',
    description:
      'Sincroniza el tablero del bus y devuelve los tickets, los sobres pendientes para quien llama y el último evento de cada ticket. Solo lectura.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'claim_ticket',
    title: 'Reclamar un ticket',
    description:
      'Reclama un ticket (dependencias en merged, sin arriendo vigente de otra máquina, circuito cerrado y sin solape de allowed_files con otro ticket en curso). Atómico entre máquinas. Requiere conexión.',
    inputSchema: { type: 'object', required: ['ticket_id'], additionalProperties: false, properties: { ticket_id: TICKET_ID } },
  },
  {
    name: 'publish_handoff',
    title: 'Publicar handoff',
    description:
      'Ejecuta la compuerta de calidad del ticket; si pasa, sube la rama, registra el handoff con la evidencia de cada criterio y encola la revisión para el otro orquestador. Si falla, devuelve los errores para corregirlos. ' +
      'Si trabajas en un worktree propio (p. ej. un subagente con isolation: worktree), pasa worktree_path con la ruta absoluta de tu directorio de trabajo actual: la compuerta evalúa ese árbol y su HEAD se sube a feat/<ID> sin forzar. Confirma antes todos tus cambios.',
    inputSchema: {
      type: 'object',
      required: ['ticket_id', 'summary', 'evidence'],
      additionalProperties: false,
      properties: {
        ticket_id: TICKET_ID,
        worktree_path: str(
          'Opcional. Ruta absoluta de tu árbol de trabajo (tu directorio actual, el resultado de pwd) si no es el checkout principal: un worktree de este repo en la rama feat/<ID> del ticket o wt/<algo>.',
          { minLength: 1, maxLength: 4096 },
        ),
        summary: str('Qué cambiaste, en una o dos frases.'),
        evidence: {
          type: 'array',
          description: 'Una entrada por criterio de aceptación: comando ejecutado y resultado observado.',
          items: {
            type: 'object',
            required: ['ac_id', 'evidence'],
            additionalProperties: false,
            properties: { ac_id: str('ID del criterio (AC1...)'), evidence: str('Evidencia verificable') },
          },
        },
      },
    },
  },
  {
    name: 'dispatch_to_claude',
    title: 'Enviar sobre a Claude',
    description:
      'Valida y encola un sobre para el orquestador Claude. allowed_files y el subagente salen siempre de la definición del ticket; read_context solo puede ser un subconjunto del de la definición. Se rechaza si el circuito está abierto o hay solape de archivos.',
    inputSchema: dispatchSchema('claude'),
  },
  {
    name: 'dispatch_to_gemini',
    title: 'Enviar sobre a Gemini',
    description:
      'Valida y encola un sobre para el orquestador Gemini. allowed_files sale siempre de la definición del ticket; read_context solo puede ser un subconjunto del de la definición; una revisión (intent review) la recibe siempre vektor-architect. Se rechaza si el circuito está abierto.',
    inputSchema: dispatchSchema('gemini'),
  },
];

class ToolError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

function requireCaller(action) {
  if (!caller) {
    throw new ToolError(
      'UNKNOWN_CALLER',
      `No se puede ${action}: el servidor no sabe qué orquestador lo usa. La configuración MCP debe definir VEKTOR_ORCHESTRATOR=claude o gemini en el entorno del servidor.`,
    );
  }
}

/**
 * La sesión (por la rama de la raíz del servidor o VEKTOR_TICKET) y, si se
 * indica, el árbol de trabajo desde el que se publica deben ser del ticket.
 */
function checkActiveTicket(ticketId, worktreePath) {
  // Solo cuentan las ramas del propio orquestador: el checkout principal es de
  // Gemini y su arch/<ID> no limita a los subagentes de Claude (ni al revés).
  const actives = [activeTicket(root, process.env, { orchestrator: caller })];
  if (worktreePath !== undefined && worktreePath !== null) {
    assertWorktreePathArg(worktreePath); // antes de tocar el disco: nunca rutas UNC
    if (existsSync(worktreePath)) actives.push(activeTicket(root, process.env, { worktree: worktreePath, orchestrator: caller }));
  }
  for (const active of actives) {
    if (active && active !== ticketId) {
      throw new ToolError(
        'ACTIVE_TICKET_MISMATCH',
        `Esta sesión trabaja en ${active} (por su rama, la de su worktree o VEKTOR_TICKET) y no puede operar sobre ${ticketId}.`,
      );
    }
  }
}

function requireArgs(args, keys) {
  for (const k of keys) {
    if (args?.[k] === undefined || args[k] === null || args[k] === '') {
      throw new ToolError('BAD_ARGUMENT', `Falta el argumento obligatorio "${k}".`);
    }
  }
}

function ticketSummary(state, defs, id) {
  const t = state.board.tickets[id];
  const def = defs[id];
  const last = state.handoffs[id]?.at(-1);
  return {
    id,
    title: def?.title ?? null,
    orchestrator: def?.orchestrator ?? null,
    assigned_subagent: def?.assigned_subagent ?? null,
    status: t?.status ?? 'backlog',
    registered: !!t,
    lease: t?.lease ?? null,
    circuit_open: t?.circuit_open ?? false,
    blocked_reason: t?.blocked_reason ?? null,
    hops: t?.hops ?? 0,
    missing_dependencies: def ? missingDependencies(state, def) : [],
    last_event: last ? { by: last.by, from: last.from, to: last.to, reason: last.reason, at: last.at } : null,
  };
}

async function toolReadBoard() {
  const known = readState(root);
  materializeView(root, known.state, { ref: known.ref, stale: known.stale });
  let defs = {};
  let definitionsError;
  let definitionsInfo = null;
  try {
    definitionsInfo = loadTicketDefinitions(root);
    defs = definitionsInfo.defs;
  } catch (err) {
    definitionsError = err.message;
  }
  const warnings = [];
  if (known.stale) warnings.push('Sin conexión: este es el último estado conocido.');
  if (!known.exists && !known.stale) warnings.push('ops/state no existe en el remoto: ninguna operación funcionará hasta que una persona ejecute npm run bus:init.');
  if (definitionsInfo?.warning) warnings.push(definitionsInfo.warning);
  const ids = [...new Set([...Object.keys(known.state.board.tickets), ...Object.keys(defs)])].sort();
  const mine = caller ? known.state.queues[`to-${caller}`].envelopes.filter((e) => ['queued', 'dispatched'].includes(e.status)) : [];
  return {
    ok: true,
    stale: known.stale,
    state_exists: known.exists,
    ref: known.ref,
    caller,
    machine_id: loadMachine(root).machine_id,
    active_ticket: activeTicket(root, process.env, { orchestrator: caller }),
    tickets: ids.map((id) => ticketSummary(known.state, defs, id)),
    pending_for_caller: mine,
    outbox_pending: listOutbox(root).length,
    definitions_source: definitionsInfo?.source ?? null,
    definitions_ref: definitionsInfo?.ref ?? null,
    ...(definitionsError ? { definitions_error: definitionsError } : {}),
    ...(warnings.length ? { warning: warnings.join(' ') } : {}),
  };
}

async function toolClaim(args) {
  requireCaller('reclamar un ticket');
  requireArgs(args, ['ticket_id']);
  checkActiveTicket(args.ticket_id);
  const res = await runOp(root, 'claim', { ticket_id: args.ticket_id }, { orchestrator: caller });
  const t = res.state.board.tickets[args.ticket_id];
  const def = loadTicketDefinitions(root).defs[args.ticket_id];
  return {
    ok: true,
    ticket_id: args.ticket_id,
    status: t.status,
    lease: t.lease,
    branch: t.branch,
    allowed_files: def.allowed_files,
    acceptance_criteria: def.acceptance_criteria,
    attempts: res.attempts,
    next: 'Trabaja solo dentro de allowed_files y termina con publish_handoff aportando evidencia de cada criterio.',
  };
}

async function toolPublish(args) {
  requireCaller('publicar un handoff');
  requireArgs(args, ['ticket_id', 'summary', 'evidence']);
  const worktreePath = args.worktree_path;
  checkActiveTicket(args.ticket_id, worktreePath);
  // Configuración y definiciones salen SIEMPRE de la raíz del servidor (y, con
  // definitions_ref, del ref confirmado), nunca del worktree de quien publica.
  const config = loadConfig(root);
  const defs = loadTicketDefinitions(root, { config }).defs;
  const def = defs[args.ticket_id];
  if (!def) throw new ToolError('TICKET_NOT_DEFINED', `El ticket ${args.ticket_id} no está definido en las definiciones de tickets del bus.`);
  const machine = loadMachine(root);

  // Comprobación previa barata (arriendo, estado, evidencia) antes de la compuerta, que es cara.
  const known = readState(root);
  if (known.missing_remote) {
    // Sin ops/state no hay tablero contra el que comprobar nada: el error útil
    // es este, no el de arriendo que daría el estado vacío (y no se gasta la compuerta).
    throw new GitError(
      `La rama ${config.state_branch} no existe en el remoto "${config.remote}". Ninguna operación la crea salvo init: ` +
        'una persona debe ejecutar npm run bus:init y después repetir la operación.',
      { code: 'STATE_MISSING' },
    );
  }
  const ctx = { machine_id: machine.machine_id, orchestrator: caller, config };
  try {
    publishHandoff(prepareState(known.state, defs, ctx), defs, { ...args, gate: { passed: true, report: '' } }, ctx);
  } catch (err) {
    // Los rechazos que deben quedar registrados (p. ej. el circuito) los guarda la operación real.
    if (!(err instanceof PreconditionError) || !err.state) throw err;
  }

  // Compuerta: no existe handoff sin compuerta.
  const runGate = await loadGate();
  if (!runGate && !config.allow_publish_without_gate) {
    throw new ToolError(
      'GATE_UNAVAILABLE',
      'No se puede publicar: la compuerta de calidad (.orchestrator/scripts/quality-gate.mjs, ticket F0-008) no está instalada en este checkout y config.allow_publish_without_gate es false. No existe handoff sin compuerta: espera a F0-008 o pide a una persona que cambie la configuración.',
    );
  }

  // Árbol que se publica (raíz del servidor o worktree_path) y commit que se
  // sube a la rama que dicta la definición, nunca un valor leído del tablero.
  // Antes de gastar la compuerta: si la rama remota tiene commits que este
  // HEAD no contiene, el push sin forzar fallaría.
  const tree = resolvePublishTree(root, { ticketId: args.ticket_id, def, worktreePath });
  checkBranchPushable(tree.workRoot, config, { commit: tree.commit, ref: tree.branch });

  let gate;
  if (runGate) {
    const r = await runGate({ root: tree.workRoot, ticketId: args.ticket_id, def });
    gate = { passed: !!r?.passed, report: String(r?.report ?? '') };
    // La compuerta evalúa el árbol de trabajo y se sube tree.commit: si el HEAD
    // cambió mientras corría (un commit concurrente), lo evaluado no es lo que
    // se subiría. No se registra nada: se vuelve a publicar con el árbol quieto.
    const after = runGit(tree.workRoot, ['rev-parse', 'HEAD']);
    const headNow = after.status === 0 ? after.stdout.toString('utf8').trim() : null;
    if (headNow !== tree.commit) {
      throw new ToolError(
        'TREE_CHANGED',
        `El HEAD de ${tree.workRoot} cambió mientras corría la compuerta (${tree.commit.slice(0, 12)} -> ${String(headNow).slice(0, 12)}): ` +
          'no se sube nada ni se registra el intento. No confirmes cambios durante publish_handoff y vuelve a publicar.',
      );
    }
  } else {
    gate = { passed: true, report: 'Compuerta no instalada (quality-gate.mjs, F0-008): publicado sin compuerta porque config.allow_publish_without_gate = true.' };
  }
  const push = gate.passed ? { commit: tree.commit, ref: tree.branch } : undefined;

  const opArgs = {
    ticket_id: args.ticket_id,
    summary: args.summary,
    evidence: args.evidence,
    gate,
    branch: tree.branch,
    ...(push ? { commit: push.commit } : {}),
    envelope_id: defaultIds().envelope(),
  };
  const res = await runOp(root, 'publish', opArgs, { orchestrator: caller, push });
  return {
    ok: true,
    ticket_id: args.ticket_id,
    status: res.queued_offline ? 'pendiente (sin conexión)' : res.state.board.tickets[args.ticket_id].status,
    envelope_id: opArgs.envelope_id,
    to: caller === 'claude' ? 'gemini' : 'claude',
    branch: tree.branch,
    commit: push?.commit ?? null,
    worktree: tree.workRoot,
    ...(res.queued_offline
      ? { queued_offline: true, message: 'Sin conexión: el handoff se guardó en el outbox y se enviará en la próxima sincronización (la compuerta se repetirá entonces).' }
      : { message: 'Handoff publicado: la revisión queda en cola para el otro orquestador.' }),
  };
}

async function toolDispatch(to, args) {
  requireCaller('despachar un sobre');
  requireArgs(args, ['ticket_id', 'intent']);
  // Una sesión de Claude trabaja en un solo ticket (rama feat/<ID> o
  // VEKTOR_TICKET): no puede mover sobres ni estados de otros. Gemini coordina
  // varios tickets desde el checkout principal y no tiene esa restricción.
  if (caller === 'claude') checkActiveTicket(args.ticket_id);
  // Quién recibe el sobre y qué contexto lee no lo decide quien llama: salen
  // de la definición del ticket (read_context, solo un subconjunto).
  const def = loadTicketDefinitions(root).defs[args.ticket_id];
  if (!def) throw new ToolError('TICKET_NOT_DEFINED', `El ticket ${args.ticket_id} no está definido en las definiciones de tickets del bus.`);
  const fixed = resolveDispatchFields(def, { to, intent: args.intent, assigned_subagent: args.assigned_subagent, read_context: args.read_context });
  const envelope = {
    envelope_id: defaultIds().envelope(),
    ticket_id: args.ticket_id,
    to,
    intent: args.intent,
    assigned_subagent: fixed.assigned_subagent,
    parent_envelope_id: args.parent_envelope_id ?? null,
    read_context: fixed.read_context,
  };
  // allowed_files NO se acepta del llamante: sale de la definición del ticket.
  for (const k of ['acceptance_criteria', 'findings']) if (args[k] !== undefined) envelope[k] = args[k];
  const res = await runOp(root, 'dispatch', { envelope }, { orchestrator: caller });
  const env = res.queued_offline ? null : res.state.queues[`to-${to}`].envelopes.find((e) => e.envelope_id === envelope.envelope_id);
  return {
    ok: true,
    envelope_id: envelope.envelope_id,
    ticket_id: args.ticket_id,
    to,
    status: env?.status ?? 'pendiente (sin conexión)',
    hop_count: env?.hop_count ?? null,
    max_hops: env?.max_hops ?? null,
    allowed_files: env?.allowed_files ?? null,
    ...(res.queued_offline ? { queued_offline: true, message: 'Sin conexión: el sobre se guardó en el outbox y se enviará en la próxima sincronización.' } : {}),
  };
}

const HANDLERS = {
  read_board: () => toolReadBoard(),
  claim_ticket: (a) => toolClaim(a),
  publish_handoff: (a) => toolPublish(a),
  dispatch_to_claude: (a) => toolDispatch('claude', a),
  dispatch_to_gemini: (a) => toolDispatch('gemini', a),
};

const textResult = (obj, isError = false) => ({
  content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }],
  ...(isError ? { isError: true } : {}),
});

async function callTool(name, args) {
  try {
    const tool = TOOLS.find((t) => t.name === name);
    const errors = validate(tool.inputSchema, args ?? {});
    if (errors.length) {
      const hint = errors.some((e) => e.path === '$.allowed_files')
        ? ' allowed_files no se acepta: el bus lo toma siempre de la definición del ticket.'
        : '';
      throw new ToolError('BAD_ARGUMENT', `Argumentos no válidos para ${name}:\n${formatErrors(errors)}${hint}`, { errors });
    }
    return textResult(await HANDLERS[name](args ?? {}));
  } catch (err) {
    let code = err.code ?? 'INTERNAL';
    let message = err.message;
    if (err instanceof PreconditionError || err instanceof ToolError) {
      // mensaje ya accionable
    } else if (err instanceof DefinitionsError) {
      code = 'DEFINITIONS_INVALID';
    } else if (err instanceof GitError) {
      if (err.offline) message += ' (sin conexión)';
    } else {
      code = 'INTERNAL';
      message = `Error interno del bus: ${err.message}. Revisa .orchestrator/.local/logs/.`;
      log.error(`excepción en ${name}`, { stack: err.stack });
    }
    log.warn(`${name} rechazado`, { code, message });
    return textResult({ ok: false, error: code, message, ...(err.details ? { details: err.details } : {}) }, true);
  }
}

// ---------------------------------------------------------------------------
// JSON-RPC

const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
const validId = (id) => typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));

/** Procesa un mensaje ya parseado; devuelve la respuesta o null (notificaciones). */
export async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0') {
    return rpcError(validId(msg?.id) ? msg.id : null, -32600, 'Petición JSON-RPC no válida.');
  }
  if (msg.method === undefined && ('result' in msg || 'error' in msg)) return null; // respuesta del cliente
  // MCP: el id de una petición es string o entero, nunca null. Un id null o de
  // otro tipo no convierte la petición en notificación: se responde -32600.
  if ('id' in msg && !validId(msg.id)) {
    return rpcError(null, -32600, 'El "id" de una petición debe ser un texto o un número (MCP no admite null).');
  }
  const isRequest = 'id' in msg;
  if (typeof msg.method !== 'string') {
    return isRequest ? rpcError(msg.id, -32600, 'Falta "method".') : null;
  }
  if (!isRequest) {
    log.info(`notificación ${msg.method}`);
    return null;
  }
  const ok = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
  switch (msg.method) {
    case 'initialize': {
      const asked = msg.params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOLS.includes(asked) ? asked : DEFAULT_PROTOCOL;
      log.info('initialize', { asked, protocolVersion, client: msg.params?.clientInfo, caller, root });
      return ok({
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions:
          'Bus del Dual-Orquestador VEKTOR. Usa read_board para ver el tablero, claim_ticket antes de trabajar, publish_handoff al terminar (ejecuta la compuerta) y dispatch_to_* para enviar trabajo al otro orquestador.',
      });
    }
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools: TOOLS });
    case 'tools/call': {
      const name = msg.params?.name;
      if (!Object.hasOwn(HANDLERS, name)) return rpcError(msg.id, -32602, `Herramienta desconocida: ${name}`);
      const args = msg.params?.arguments;
      if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) {
        return ok(textResult({ ok: false, error: 'BAD_ARGUMENT', message: 'Los argumentos deben ser un objeto.' }, true));
      }
      return ok(await callTool(name, args));
    }
    default:
      return rpcError(msg.id, -32601, `Método no encontrado: ${msg.method}`);
  }
}

// U+2028/U+2029 son JSON válido sin escapar, pero algunos lectores de líneas
// (readline de Node, splitlines de Python) los toman como saltos de línea y
// partirían el mensaje. Se escapan siempre a la salida.
const LINE_SEPARATORS = new RegExp('[\\u2028\\u2029]', 'g');
const escapeSeparators = (s) => s.replace(LINE_SEPARATORS, (c) => (c.charCodeAt(0) === 0x2028 ? '\\u2028' : '\\u2029'));

// Escritura real en stdout, reservada al protocolo. serve() desvía al registro
// cualquier otro process.stdout.write del proceso (una dependencia, la
// compuerta...), porque una sola línea que no sea JSON rompe al cliente MCP.
let protocolWrite = (s, cb) => process.stdout.write(s, cb);

function send(obj) {
  protocolWrite(escapeSeparators(JSON.stringify(obj)) + '\n');
}

function guardStdout() {
  const real = process.stdout.write.bind(process.stdout);
  protocolWrite = (s, cb) => real(s, cb);
  process.stdout.write = (chunk, encoding, cb) => {
    const done = typeof encoding === 'function' ? encoding : cb;
    log.warn('salida ajena al protocolo desviada de stdout', { text: String(chunk).slice(0, 2000) });
    if (typeof done === 'function') process.nextTick(done);
    return true;
  };
}

async function handleLine(line) {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    send(rpcError(null, -32700, 'Error de análisis: la línea no es JSON válido.'));
    return;
  }
  if (Array.isArray(msg)) {
    if (!msg.length) return send(rpcError(null, -32600, 'Lote vacío.'));
    const out = (await Promise.all(msg.map((m) => handleMessage(m).catch((e) => rpcError(m?.id, -32603, e.message))))).filter(Boolean);
    if (out.length) send(out);
    return;
  }
  try {
    const res = await handleMessage(msg);
    if (res) send(res);
  } catch (err) {
    log.error('error procesando mensaje', { stack: err.stack });
    if (msg?.id !== undefined && msg?.id !== null) send(rpcError(msg.id, -32603, `Error interno: ${err.message}`));
  }
}

/**
 * Parte stdin en mensajes SOLO por '\n' (quitando un '\r' final). No se usa
 * readline: también corta en '\r' sueltos y en U+2028/U+2029, que pueden ir
 * sin escapar dentro de un JSON válido, y partiría la petición en dos.
 */
export function createLineSplitter(onLine) {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  const emit = (line) => onLine(line.endsWith('\r') ? line.slice(0, -1) : line);
  return {
    push(chunk) {
      buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      let nl;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        emit(line);
      }
    },
    end() {
      buffer += decoder.end();
      if (buffer) emit(buffer);
      buffer = '';
    },
  };
}

function serve() {
  log.info('servidor iniciado', { root, caller, pid: process.pid });
  guardStdout();
  let chain = Promise.resolve();
  const splitter = createLineSplitter((line) => {
    chain = chain.then(() => handleLine(line)).catch((err) => log.error('fallo en la cadena', { stack: err.stack }));
  });
  process.stdin.on('data', (chunk) => splitter.push(chunk));
  process.stdin.on('end', () => {
    splitter.end();
    chain.finally(() => {
      log.info('stdin cerrado; fin del servidor');
      // Salir solo cuando stdout haya vaciado lo pendiente (en tuberías
      // asíncronas, process.exit inmediato podría cortar la última respuesta).
      protocolWrite('', () => process.exit(0));
    });
  });
}

if (isMainModule(import.meta)) serve();
