#!/usr/bin/env node
// CLI humana del bus (y capa de servicio que reutiliza agent-bus-mcp.mjs).
//
//   node .orchestrator/scripts/bus.mjs <orden> [opciones]
//
//   init                          crea ops/state vacío en el remoto si nunca existió (idempotente);
//                                 si se borró allí, la restaura desde el último estado local; si
//                                 hay indicios de que existió y no se puede restaurar, pide
//                                 confirmación en la terminal antes de crearla vacía.
//                                 Ninguna otra operación crea ops/state (STATE_MISSING).
//   sync                          fetch + vista local + reenvío del outbox
//   status                        resumen legible del tablero
//   board [--json]                tablero completo (JSON con --json)
//   claim <ID> [--takeover] [--as claude|gemini]
//   release <ID>
//   reset-circuit <ID> --reason "<motivo>"   (solo personas: terminal interactiva y teclear el ID)
//   --root <dir>                  repo sobre el que operar (pruebas)
//
// Códigos de salida: 0 ok · 1 error de uso o precondición · 2 error de Git o de red.

import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  DefinitionsError, OPS, PreconditionError, TICKET_ID_RE, applyOp, branchFor, defaultIds, loadDefinitions, missingDependencies,
  prepareState, trimReport,
} from './lib/board.mjs';
import {
  GitError, commitState, isNetworkError, listOutbox, loadConfig, loadDefinitionsFromRef, localStateCandidates, materializeView,
  readState, restoreState, runGit, stateHistoryHints, writeAtomic, writeOutbox,
} from './lib/git-state.mjs';
import { createLogger } from './lib/log.mjs';
import { loadMachine, localRoot } from './lib/machine.mjs';
import { SCRIPT_REPO_ROOT, currentBranch, findGitRoot, ticketFromBranch } from './lib/paths.mjs';

/** Carpeta de este script: aquí se busca la compuerta (quality-gate.mjs). */
const HERE = dirname(fileURLToPath(import.meta.url));
const COMMIT_RE = /^[0-9a-f]{40,64}$/;

/** Operaciones que, sin red, se guardan en el outbox en lugar de fallar. */
export const OUTBOX_OPS = new Set(['publish', 'dispatch']);
/** Variables que delatan que el CLI lo ejecuta un agente y no una persona. */
export const AGENT_ENV_VARS = ['CLAUDECODE', 'VEKTOR_TICKET', 'VEKTOR_ORCHESTRATOR'];

/** Raíz del repo: explícita, la del directorio actual o, en último caso, la de este script. */
export function resolveRoot(explicit) {
  if (explicit) return resolve(explicit);
  return findGitRoot(process.cwd()) ?? SCRIPT_REPO_ROOT;
}

/**
 * Ticket activo de una sesión: rama feat/<ID> o arch/<ID>, o VEKTOR_TICKET.
 * Con { worktree } (ruta de un árbol de trabajo), manda la rama de ese árbol;
 * si no es de ticket (p. ej. wt/<algo>), se usa el de `root`.
 */
export function activeTicket(root, env = process.env, { worktree, orchestrator } = {}) {
  // Con { orchestrator }, solo cuentan las ramas de ese orquestador (feat/ para
  // Claude, arch/ para Gemini): el checkout principal es de Gemini (plan 2.4) y
  // su rama arch/<ID> no dice nada del ticket de una sesión de Claude.
  const prefix = orchestrator === 'claude' ? 'feat/' : orchestrator === 'gemini' ? 'arch/' : null;
  const fromBranch = (b) => (prefix && !String(b ?? '').startsWith(prefix) ? null : ticketFromBranch(b));
  if (worktree) {
    const top = findGitRoot(worktree);
    const own = top ? fromBranch(currentBranch(top)) : null;
    if (own) return own;
  }
  return fromBranch(currentBranch(root)) ?? (env.VEKTOR_TICKET || null);
}

/**
 * Valida el formato de worktree_path SIN tocar el sistema de archivos: ruta
 * absoluta y local. Rechaza rutas de red (UNC, \\host\recurso o //host/recurso)
 * y de dispositivo (\\?\, \\.\): en Windows, un simple stat sobre una ruta UNC
 * abre una conexión SMB a ese host (y entrega las credenciales de la sesión).
 */
export function assertWorktreePathArg(worktreePath) {
  // Primero las rutas de red y de dispositivo, para que el rechazo sea el mismo
  // en Windows y en POSIX (allí "\\host\recurso" ni siquiera es absoluta).
  if (typeof worktreePath === 'string' && (/^[\\/]{2}/.test(worktreePath) || /[\0\r\n]/.test(worktreePath))) {
    throw new PreconditionError(
      'BAD_ARGUMENT',
      `worktree_path no puede ser una ruta de red (UNC) ni de dispositivo: ${JSON.stringify(worktreePath)}. Usa la ruta local de tu worktree (p. ej. C:/... o /home/...).`,
    );
  }
  if (typeof worktreePath !== 'string' || !isAbsolute(worktreePath)) {
    throw new PreconditionError(
      'BAD_ARGUMENT',
      `worktree_path debe ser la ruta absoluta de tu árbol de trabajo (tu directorio actual), no ${JSON.stringify(worktreePath)}.`,
    );
  }
}

/**
 * Definiciones de tickets que usa el bus. Con config.definitions_ref (p. ej.
 * "origin/develop") se leen de ese ref confirmado, tras fetch, y nunca del
 * árbol de trabajo de quien llama; sin la clave, del árbol de trabajo (como
 * antes de F0-006b). Devuelve { defs, source: 'ref'|'worktree', ref, sha,
 * stale, warning? }.
 */
export function loadTicketDefinitions(root, { config, fetch = true } = {}) {
  const cfg = config ?? loadConfig(root);
  if (!cfg.definitions_ref) return { defs: loadDefinitions(root), source: 'worktree', ref: null, sha: null, stale: false };
  return { ...loadDefinitionsFromRef(root, { config: cfg, ref: cfg.definitions_ref, fetch }), source: 'ref' };
}

/**
 * Compuerta de calidad: runGate({root, ticketId, def}) de quality-gate.mjs en
 * `dir` (por defecto, junto a este script), o null si no está instalada.
 */
export async function loadGate(dir = HERE) {
  const file = join(dir, 'quality-gate.mjs');
  if (!existsSync(file)) return null;
  const mod = await import(pathToFileURL(file).href);
  if (typeof mod.runGate !== 'function') {
    throw new PreconditionError('GATE_UNAVAILABLE', 'quality-gate.mjs no exporta runGate({root, ticketId, def}); no se puede publicar.');
  }
  return mod.runGate;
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

// ---------------------------------------------------------------------------
// Árboles de trabajo: el que se publica y el que se evalúa

function gitText(root, args, opts) {
  const r = runGit(root, args, opts);
  return r.status === 0 ? r.stdout.toString('utf8').trim() : null;
}

/** Ruta comparable: real (sin enlaces ni nombres cortos) y, en Windows, sin mayúsculas. */
function samePath(a, b) {
  const norm = (p) => {
    let x = resolve(p);
    try {
      x = realpathSync.native(x);
    } catch {
      /* se compara tal cual */
    }
    return process.platform === 'win32' ? x.toLowerCase() : x;
  };
  return norm(a) === norm(b);
}

/** Carpeta git común (la de los objetos y refs) de un árbol de trabajo, o null. */
function commonGitDir(root) {
  const out = gitText(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  return out ? resolve(out) : null;
}

/** true si el árbol no tiene cambios sin confirmar ni archivos nuevos sin ignorar. */
export function isCleanTree(root) {
  const r = runGit(root, ['status', '--porcelain', '--untracked-files=normal']);
  return r.status === 0 && r.stdout.toString('utf8').trim() === '';
}

/**
 * Árbol de trabajo desde el que se publica un handoff y commit que se sube.
 *
 * Con `worktreePath` (ruta absoluta; la de un subagente con isolation:
 * worktree, cuyo servidor MCP tiene por raíz el checkout principal) se exige
 * que sea un árbol del MISMO repositorio (misma carpeta git común), que no sea
 * el checkout de otro ticket (rama ni carpeta con otro ID) y que su rama sea
 * la del ticket o wt/<algo>. Sin él se usa `root`. En ambos casos el árbol no
 * puede tener cambios sin confirmar: la compuerta evalúa el árbol y se sube su
 * HEAD, y deben ser lo mismo.
 * Devuelve { workRoot, branch (destino), sourceBranch, commit }.
 */
export function resolvePublishTree(root, { ticketId, def, worktreePath } = {}) {
  const branch = branchFor(def);
  let workRoot = root;
  if (worktreePath !== undefined && worktreePath !== null) {
    assertWorktreePathArg(worktreePath);
    let isDir = false;
    try {
      isDir = statSync(worktreePath).isDirectory();
    } catch {
      isDir = false;
    }
    const top = isDir ? gitText(worktreePath, ['rev-parse', '--show-toplevel']) : null;
    if (!top) {
      throw new PreconditionError('WORKTREE_INVALID', `worktree_path no es un árbol de trabajo de Git: ${worktreePath}.`);
    }
    workRoot = resolve(top);
    const mine = commonGitDir(root);
    const theirs = commonGitDir(workRoot);
    if (!mine || !theirs || !samePath(mine, theirs)) {
      throw new PreconditionError(
        'WORKTREE_FOREIGN',
        `worktree_path (${workRoot}) no es un árbol de trabajo de este repositorio: solo se publica desde un worktree del mismo repo que el bus.`,
      );
    }
    const folder = basename(workRoot);
    if (TICKET_ID_RE.test(folder) && folder !== ticketId) {
      throw new PreconditionError(
        'ACTIVE_TICKET_MISMATCH',
        `worktree_path es el checkout del ticket ${folder} y no puede publicar ${ticketId}.`,
      );
    }
  }
  const sourceBranch = currentBranch(workRoot);
  const other = ticketFromBranch(sourceBranch);
  if (other && other !== ticketId) {
    throw new PreconditionError('ACTIVE_TICKET_MISMATCH', `${workRoot} está en la rama ${sourceBranch}, de otro ticket; no puede publicar ${ticketId}.`);
  }
  const inWorktree = workRoot !== root;
  if ((sourceBranch && sourceBranch !== branch && !sourceBranch.startsWith('wt/')) || (inWorktree && !sourceBranch)) {
    throw new PreconditionError(
      'WRONG_BRANCH',
      `Estás en ${sourceBranch ? `la rama ${sourceBranch}` : 'un HEAD desacoplado'}; el handoff de ${ticketId} se publica desde ${branch} o desde un worktree wt/*.`,
    );
  }
  const commit = gitText(workRoot, ['rev-parse', 'HEAD']);
  if (!commit) throw new PreconditionError('NO_COMMIT', 'No hay ningún commit en HEAD: confirma tus cambios antes de publicar.');
  if (!isCleanTree(workRoot)) {
    throw new PreconditionError(
      'UNCOMMITTED_CHANGES',
      `${workRoot} tiene cambios sin confirmar o archivos nuevos: confírmalos (git add + git commit) o descártalos antes de publicar. La compuerta evalúa el árbol y se sube su HEAD; deben coincidir.`,
    );
  }
  return { workRoot, branch, sourceBranch, commit };
}

/**
 * Comprueba, sin subir nada, que `commit` puede llegar a refs/heads/<ref> sin
 * forzar: la rama no existe en el remoto, ya apunta a ese commit o es su
 * antecesora. Si no, PreconditionError BRANCH_DIVERGED con el motivo. Sin red
 * devuelve { offline: true } (lo resolverá el push o el outbox).
 */
export function checkBranchPushable(root, config, { commit, ref }) {
  const r = runGit(root, ['ls-remote', config.remote, `refs/heads/${ref}`], { timeout: 90_000 });
  if (r.status !== 0) {
    if (isNetworkError(r.stderr)) return { offline: true };
    throw new GitError(`No se pudo consultar la rama ${ref} en el remoto: ${r.stderr.trim()}`, { stderr: r.stderr });
  }
  const line = r.stdout.toString('utf8').split('\n').find((l) => l.endsWith(`\trefs/heads/${ref}`));
  const remoteSha = line ? line.split('\t')[0].trim() : null;
  if (!remoteSha) return { exists: false };
  if (remoteSha === commit) return { exists: true, same: true };
  if (runGit(root, ['cat-file', '-e', `${remoteSha}^{commit}`]).status !== 0) {
    runGit(root, ['fetch', '--no-tags', '--no-write-fetch-head', '--quiet', config.remote, `+refs/heads/${ref}:refs/remotes/${config.remote}/${ref}`], {
      timeout: 90_000,
    });
  }
  const anc = runGit(root, ['merge-base', '--is-ancestor', remoteSha, commit]);
  if (anc.status === 0) return { exists: true, ancestor: true };
  throw new PreconditionError(
    'BRANCH_DIVERGED',
    `La rama ${ref} del remoto (${remoteSha.slice(0, 12)}) no es antecesora de tu commit ${commit.slice(0, 12)}: tiene commits que tú no tienes. ` +
      `Intégralos (git fetch ${config.remote} ${ref} y merge o rebase sobre FETCH_HEAD), confirma y vuelve a publicar. El bus nunca fuerza una rama.`,
    { details: { remote: remoteSha, commit } },
  );
}

/** Prefijo de las carpetas temporales de la compuerta del outbox (en tmpdir). */
const GATE_TREE_PREFIX = 'vektor-gate-';
/** Marca de dueño dentro de cada carpeta temporal: { pid, started_at }. */
const GATE_OWNER_FILE = 'owner.json';

/** true si existe un proceso con ese pid en esta máquina (EPERM: existe, pero es de otro usuario). */
function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/** Carpeta temporal de la compuerta (tmpdir/vektor-gate-*), si `tree` es su árbol "arbol"; si no, null. */
function gateTreeDir(tree) {
  const dir = dirname(tree);
  if (basename(tree) !== 'arbol' || !basename(dir).startsWith(GATE_TREE_PREFIX)) return null;
  return samePath(dirname(dir), tmpdir()) ? dir : null;
}

/**
 * Retira los árboles temporales vektor-gate-* que quedaron registrados en el
 * repo porque el proceso que los creó murió antes de retirarlos. Primero
 * `git worktree prune` (registros cuya carpeta ya no existe); después, para
 * cada árbol vektor-gate-* cuya marca de dueño apunta a un proceso que ya no
 * existe, `git worktree remove` SIN --force. Si git lo rechaza (quedó sucio),
 * se retira la carpeta temporal propia (prefijo, tmpdir y marca de un proceso
 * muerto) y se poda el registro, igual que al terminar withCommitTree. Sin
 * marca de dueño, bloqueados o de un proceso vivo: no se tocan.
 * Devuelve las carpetas retiradas.
 */
export function pruneStaleGateTrees(root) {
  runGit(root, ['worktree', 'prune']);
  const list = gitText(root, ['worktree', 'list', '--porcelain']) ?? '';
  const removed = [];
  for (const block of list.split(/\r?\n\r?\n/)) {
    const path = /^worktree (.+)$/m.exec(block)?.[1];
    if (!path || /^locked/m.test(block)) continue;
    const tree = resolve(path);
    const dir = gateTreeDir(tree);
    if (!dir) continue;
    let owner = null;
    try {
      owner = JSON.parse(readFileSync(join(dir, GATE_OWNER_FILE), 'utf8'));
    } catch {
      owner = null;
    }
    if (!owner || processAlive(owner.pid)) continue;
    const r = runGit(root, ['worktree', 'remove', tree]);
    rmSync(dir, { recursive: true, force: true }); // carpeta temporal de la compuerta, nunca del usuario
    if (r.status !== 0) runGit(root, ['worktree', 'prune']);
    removed.push(dir);
  }
  return removed;
}

/**
 * Ejecuta fn(árbol) con un árbol de trabajo cuyo HEAD es `commit`: un worktree
 * existente y limpio en ese commit o, si no hay, uno temporal desacoplado que
 * se retira al terminar (sin forzar; si quedó sucio, se borra la carpeta
 * temporal propia y se poda el registro de worktrees). Antes retira los
 * árboles temporales que dejó un proceso muerto (pruneStaleGateTrees).
 */
export async function withCommitTree(root, commit, fn) {
  try {
    const gone = pruneStaleGateTrees(root);
    if (gone.length) createLogger(root, 'bus').warn(`árboles temporales de la compuerta de un proceso muerto retirados: ${gone.length}`, { dirs: gone });
  } catch (err) {
    createLogger(root, 'bus').warn(`no se pudieron revisar los árboles temporales de la compuerta: ${err.message}`);
  }
  const list = gitText(root, ['worktree', 'list', '--porcelain']) ?? '';
  for (const block of list.split(/\r?\n\r?\n/)) {
    const path = /^worktree (.+)$/m.exec(block)?.[1];
    const head = /^HEAD ([0-9a-f]+)$/m.exec(block)?.[1];
    // El árbol temporal de otra compuerta en marcha no se comparte.
    if (path && gateTreeDir(resolve(path))) continue;
    if (path && head === commit && !/^bare$/m.test(block) && existsSync(path) && isCleanTree(path)) return fn(resolve(path));
  }
  const dir = mkdtempSync(join(tmpdir(), GATE_TREE_PREFIX));
  writeFileSync(join(dir, GATE_OWNER_FILE), JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() }) + '\n');
  const tree = join(dir, 'arbol');
  const add = runGit(root, ['worktree', 'add', '--detach', '--quiet', tree, commit], { timeout: 120_000 });
  if (add.status !== 0) {
    rmSync(dir, { recursive: true, force: true });
    throw new GitError(`No se pudo preparar un árbol temporal en ${commit.slice(0, 12)}: ${add.stderr.trim()}`, { stderr: add.stderr });
  }
  try {
    return await fn(tree);
  } finally {
    const removed = runGit(root, ['worktree', 'remove', tree]);
    rmSync(dir, { recursive: true, force: true }); // carpeta temporal creada aquí, nunca del usuario
    if (removed.status !== 0) runGit(root, ['worktree', 'prune']);
  }
}

/**
 * Contexto común de una operación: configuración, máquina, definiciones, la
 * verificación previa del outbox (verifyOutbox, asíncrona: vuelve a pasar la
 * compuerta a los publish pendientes) y la función de reenvío (replay).
 * opts.loadGate sustituye al cargador de quality-gate.mjs (pruebas).
 */
export function openBus(root, { orchestrator = null, actor, loadGate: gateLoader = loadGate } = {}) {
  const config = loadConfig(root);
  const machine = loadMachine(root);
  let defsInfo = null;
  const getDefsInfo = () => (defsInfo ??= loadTicketDefinitions(root, { config }));
  const getDefs = () => getDefsInfo().defs;
  const baseCtx = {
    machine_id: machine.machine_id,
    orchestrator,
    actor: actor ?? orchestrator ?? 'human',
    config: boardConfig(config),
  };
  const log = createLogger(root, 'bus');

  // Veredicto de la compuerta para cada publish del outbox, por sobre y commit:
  // { status: 'ok' | 'rejected' | 'pending', gate?, reason? }.
  const verdicts = new Map();
  // La clave incluye ticket y rama: dos elementos con el mismo sobre y commit
  // pero distinto ticket no comparten veredicto (cada uno pasa SU compuerta).
  const keyOf = (data) =>
    JSON.stringify([data?.args?.ticket_id ?? null, data?.args?.envelope_id ?? null, data?.push?.commit ?? null, data?.push?.ref ?? null]);
  const needsGate = (data) => data?.op === 'publish' && data?.args?.gate?.passed === true;
  let gateFn;

  async function verifyPublish(data) {
    const reject = (reason) => ({ status: 'rejected', reason });
    // Lo que replay rechazará de todos modos no gasta una ejecución de la compuerta.
    if (!['claude', 'gemini'].includes(data.ctx?.orchestrator)) return reject('sin orquestador válido');
    if (data.ctx?.machine_id !== machine.machine_id) return reject('elemento de otra máquina');
    let defs;
    try {
      defs = getDefs();
    } catch (err) {
      return { status: 'pending', reason: `no se pudieron leer las definiciones: ${err.message}` };
    }
    const ticket = data.args?.ticket_id;
    const def = defs[ticket];
    const push = data.push;
    if (!def) return reject(`el ticket ${JSON.stringify(ticket)} no está definido`);
    if (!push || typeof push !== 'object') return reject('handoff con la compuerta en verde pero sin commit que subir');
    if (push.ref !== branchFor(def)) return reject(`push a ${JSON.stringify(push.ref)}: solo a la rama del propio ticket (${branchFor(def)})`);
    if (!COMMIT_RE.test(String(push.commit))) return reject('commit con formato no válido');
    if (data.args.commit !== push.commit) return reject('el commit registrado en el handoff no coincide con el que se sube');
    if (data.args.branch !== undefined && data.args.branch !== push.ref) return reject('la rama registrada en el handoff no coincide con la que se sube');
    if (runGit(root, ['cat-file', '-e', `${push.commit}^{commit}`]).status !== 0) return reject(`el commit ${push.commit.slice(0, 12)} no existe en este repositorio`);
    try {
      if (gateFn === undefined) gateFn = (await gateLoader()) ?? null;
    } catch (err) {
      gateFn = undefined;
      return { status: 'pending', reason: `la compuerta no se pudo cargar: ${err.message}` };
    }
    if (!gateFn) {
      return config.allow_publish_without_gate
        ? { status: 'ok', gate: data.args.gate }
        : { status: 'pending', reason: 'la compuerta (quality-gate.mjs) no está instalada y config.allow_publish_without_gate es false' };
    }
    try {
      const r = await withCommitTree(root, push.commit, (tree) => gateFn({ root: tree, ticketId: ticket, def }));
      const report = String(r?.report ?? '');
      if (!r?.passed) return reject(`la compuerta falló al volver a ejecutarla sobre ${push.commit.slice(0, 12)}:\n${trimReport(report, 2000)}`);
      return { status: 'ok', gate: { passed: true, report: `Compuerta repetida al reenviar desde el outbox, sobre ${push.commit}.\n${report}` } };
    } catch (err) {
      return { status: 'pending', reason: `la compuerta no pudo ejecutarse: ${err.message}` };
    }
  }

  // Veredictos guardados en .orchestrator/.local/outbox-gate/<sha256 de la
  // clave>.json, para no repetir la compuerta en cada operación. Ese archivo lo
  // puede escribir cualquier proceso de la máquina: un veredicto guardado solo
  // sirve para SALTAR la compuerta si fue un fallo (descartar es seguro);
  // "ok" o cualquier otra cosa se ignora y la compuerta se vuelve a ejecutar.
  const verdictDir = join(localRoot(root), 'outbox-gate');
  const keyFields = (data) => ({
    ticket_id: data?.args?.ticket_id ?? null,
    envelope_id: data?.args?.envelope_id ?? null,
    commit: data?.push?.commit ?? null,
    ref: data?.push?.ref ?? null,
  });
  const verdictFile = (data) => join(verdictDir, `${createHash('sha256').update(keyOf(data)).digest('hex')}.json`);

  function loadSavedFailure(data) {
    try {
      const saved = JSON.parse(readFileSync(verdictFile(data), 'utf8'));
      const key = keyFields(data);
      const same = saved?.key && Object.keys(key).every((k) => saved.key[k] === key[k]);
      if (!same || saved.status !== 'rejected') return null;
      return { status: 'rejected', reason: `${String(saved.reason ?? 'la compuerta falló')} (veredicto guardado ${String(saved.at ?? '')})`.trim() };
    } catch {
      return null;
    }
  }

  function saveVerdict(data, v) {
    if (v.status !== 'ok' && v.status !== 'rejected') return; // "pendiente" no es un veredicto
    try {
      const body = { schema_version: 1, key: keyFields(data), status: v.status, reason: v.reason ?? null, at: new Date().toISOString() };
      writeAtomic(verdictFile(data), JSON.stringify(body, null, 2) + '\n');
    } catch (err) {
      log.warn(`outbox: no se pudo guardar el veredicto de la compuerta: ${err.message}`);
    }
  }

  /** Borra los veredictos guardados de elementos que ya no están en el outbox. */
  function pruneVerdicts(items) {
    let files;
    try {
      files = readdirSync(verdictDir).filter((f) => /^[0-9a-f]{64}\.json$/.test(f));
    } catch {
      return;
    }
    const live = new Set(items.filter((it) => needsGate(it.data)).map((it) => basename(verdictFile(it.data))));
    for (const f of files) if (!live.has(f)) rmSync(join(verdictDir, f), { force: true });
  }

  /**
   * Repite la compuerta de cada publish pendiente del outbox (antes de
   * commitState). Un fallo guardado de una operación anterior se aplica sin
   * repetirla. Con { skipGate: true } (hooks de sesión) no se ejecuta ninguna
   * compuerta: los publish sin fallo guardado quedan pendientes para una
   * sincronización normal. Devuelve cuántos publish se evaluaron ahora (0 si
   * no hubo que esperar a ninguna compuerta).
   */
  async function verifyOutbox({ skipGate = false } = {}) {
    const items = listOutbox(root);
    let evaluated = 0;
    for (const it of items) {
      if (!needsGate(it.data) || verdicts.has(keyOf(it.data))) continue;
      const saved = loadSavedFailure(it.data);
      if (saved) {
        verdicts.set(keyOf(it.data), saved);
        log.warn(`outbox: publish ${it.name} rechazado por un fallo guardado de la compuerta: ${saved.reason}`);
        continue;
      }
      if (skipGate) continue; // sin veredicto: replay lo deja en el outbox
      evaluated++;
      const v = await verifyPublish(it.data);
      verdicts.set(keyOf(it.data), v);
      saveVerdict(it.data, v);
      if (v.status !== 'ok') log.warn(`outbox: publish ${it.name} ${v.status === 'pending' ? 'pendiente' : 'rechazado'}: ${v.reason}`);
    }
    return evaluated;
  }

  /** Tras reenviar: quita los veredictos guardados de elementos que ya salieron del outbox. */
  const tidyVerdicts = () => {
    try {
      pruneVerdicts(listOutbox(root));
    } catch (err) {
      log.warn(`outbox: no se pudieron limpiar los veredictos guardados: ${err.message}`);
    }
  };

  // El outbox es un archivo local que cualquier proceso de la máquina puede
  // escribir: no es una fuente de autoridad. Solo se reenvían publish y
  // dispatch, siempre como esta máquina, nunca como persona, un push solo a la
  // rama del propio ticket y un publish solo si la compuerta vuelve a pasar
  // sobre el commit registrado (verifyOutbox). La operación se valida (applyOp
  // sobre el estado recién leído) ANTES de subir la rama: un publish que el
  // bus rechaza nunca mueve feat/<ID> en el remoto.
  // Ramas ya subidas por este reenvío (por clave del elemento): commitState
  // llama a replay en cada intento CAS y un reintento puede rechazar lo que el
  // primer intento ya subió.
  const pushedInReplay = new Map();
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
    let args = data.args;
    if (needsGate(data)) {
      const v = verdicts.get(keyOf(data));
      // Un Error simple deja el elemento en el outbox para la próxima vez.
      if (!v || v.status === 'pending') throw new Error(`publish pendiente: ${v?.reason ?? 'la compuerta aún no se ha repetido'}`);
      if (v.status === 'rejected') throw new PreconditionError('OUTBOX_GATE_REJECTED', `Publicación del outbox descartada: ${v.reason}.`);
      args = { ...data.args, gate: v.gate };
    } else if (data.push) {
      throw new PreconditionError('OUTBOX_FORGED', 'Push del outbox sin compuerta en verde: se descarta.');
    }
    if (data.push) {
      const def = d[ticket];
      if (data.op !== 'publish' || !def || data.push.ref !== branchFor(def) || !COMMIT_RE.test(String(data.push.commit))) {
        throw new PreconditionError('OUTBOX_FORGED', `Push del outbox no admitido (${JSON.stringify(data.push.ref)}): solo a la rama del propio ticket.`);
      }
    }
    const ctx = { ...baseCtx, orchestrator: orch, actor: orch, now: new Date() };
    // Primero la validación (lanza sin subir nada si el bus la rechaza)...
    let next;
    try {
      next = applyOp(prepareState(state, d, ctx), d, data.op, args, ctx);
    } catch (err) {
      // En un reintento CAS la rama puede haberse subido ya en un intento
      // anterior: el rechazo tiene que decirlo (y queda en el registro).
      const sent = data.push ? pushedInReplay.get(keyOf(data)) : null;
      if (sent) {
        err.branch_pushed = sent;
        if (typeof err.message === 'string') {
          err.message +=
            `\nAVISO: la rama ${sent.ref} ya se subió al remoto (${sent.commit.slice(0, 12)}) en un intento anterior de este reenvío; ` +
            'el tablero NO registra el handoff. Resuelve el motivo y vuelve a publicar (la rama no se fuerza nunca).';
        }
        log.error(`outbox: publish de ${ticket} rechazado en un reintento CAS después de subir la rama ${sent.ref}`, {
          code: err.code, commit: sent.commit, ref: sent.ref, message: err.message,
        });
      }
      throw err;
    }
    // ...y solo entonces la rama. Si el push falla, el estado no se usa.
    if (data.push) {
      pushBranch(root, config, data.push);
      pushedInReplay.set(keyOf(data), { commit: String(data.push.commit), ref: String(data.push.ref) });
    }
    return next;
  };
  return { root, config, machine, getDefs, getDefsInfo, baseCtx, replay, verifyOutbox, tidyVerdicts, log };
}

/**
 * Ejecuta una operación del bus con CAS sobre ops/state.
 * Sin red: publish y dispatch van al outbox (tras comprobar las precondiciones
 * contra el último estado conocido); el resto falla con GitError OFFLINE.
 * Devuelve { state, commit, attempts, changed } o { queued_offline: true, outbox_file }.
 * Si ops/state no existe en el remoto, lanza GitError STATE_MISSING: solo
 * initBus la crea. opts.loadGate: cargador de la compuerta (pruebas).
 *
 * Con opts.push ({commit, ref}) la operación se valida ANTES de subir la rama:
 * se aplica en memoria sobre el último estado conocido (tras fetch) y, si el
 * bus la rechaza, no se sube nada (el rechazo que deba quedar registrado, como
 * el circuito abierto, se registra sin subir la rama). Después se aplica por
 * CAS; si el CAS la rechaza cuando la rama ya se subió, el error lleva
 * `branch_pushed` y lo dice en el mensaje y en el registro.
 * opts.skipOutboxGate: no ejecuta la compuerta de los publish del outbox
 * (quedan pendientes salvo un fallo guardado).
 */
export async function runOp(root, op, args, { orchestrator = null, actor, push, loadGate: gateLoader, skipOutboxGate = false } = {}) {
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
  const bus = openBus(root, { orchestrator, actor, ...(gateLoader ? { loadGate: gateLoader } : {}) });
  const defs = bus.getDefs();
  const ticket = args?.ticket_id ?? args?.envelope?.ticket_id ?? '';
  const mutate = (state) => {
    const ctx = { ...bus.baseCtx, now: new Date() };
    return applyOp(prepareState(state, defs, ctx), defs, op, args, ctx);
  };
  let pushed = null;
  try {
    // 1) Validación previa, en memoria, contra el último estado conocido: la
    // rama solo se sube si el bus aceptaría la operación.
    let pushNow = !!push;
    let refused = null;
    let stateMissing = false;
    const prevalidate = () => {
      pushNow = true;
      refused = null;
      stateMissing = false;
      const known = readState(root, { config: bus.config });
      if (known.missing_remote) {
        // commitState lanzará STATE_MISSING; sin tablero no se sube ninguna rama.
        pushNow = false;
        stateMissing = true;
      } else if (known.exists) {
        try {
          mutate(known.state);
        } catch (err) {
          if (err?.name !== 'PreconditionError') throw err;
          if (!err.state) throw err; // nada que registrar: ni rama ni commit
          // Rechazo que se registra (p. ej. el circuito): se registra sin subir la rama.
          pushNow = false;
          refused = err;
        }
      }
    };
    // Antes de la compuerta del outbox, para no gastarla en algo imposible...
    if (push) prevalidate();
    const evaluated = await bus.verifyOutbox({ skipGate: skipOutboxGate });
    // ...y otra vez justo antes del push si la compuerta corrió: puede tardar
    // minutos, y lo validado antes ya no es el último estado conocido.
    if (push && evaluated > 0) prevalidate();
    if (pushNow) {
      pushBranch(root, bus.config, push);
      pushed = push;
    }
    // Si la validación previa rechazó y la rama no se subió, nunca se registra
    // la operación como aceptada aunque el estado haya cambiado entretanto.
    let guarded = mutate;
    if (refused) {
      guarded = (state, meta) => {
        mutate(state, meta);
        throw new PreconditionError(refused.code, refused.message, refused.details !== undefined ? { details: refused.details } : {});
      };
    } else if (stateMissing) {
      guarded = () => {
        throw new GitError(
          `La rama ${bus.config.state_branch} no existía en el remoto "${bus.config.remote}" al validar la operación: no se subió ${push.ref}. ` +
            'Si una persona acaba de ejecutar npm run bus:init, repite la operación.',
          { code: 'STATE_MISSING' },
        );
      };
    }
    const res = await commitState(root, guarded, {
      config: bus.config,
      replay: bus.replay,
      message: `bus: ${op} ${ticket}`.trim() + `\n\nmachine: ${bus.machine.machine_id}\nby: ${bus.baseCtx.actor}`,
    });
    bus.log.info(`${op} ${ticket} ok`, { attempts: res.attempts, commit: res.commit });
    return res;
  } catch (err) {
    if (pushed && !(err instanceof GitError && err.offline)) {
      // La rama ya está en el remoto, pero el tablero no registra la operación.
      err.branch_pushed = { commit: pushed.commit, ref: pushed.ref };
      if (typeof err.message === 'string') {
        err.message +=
          `\nAVISO: la rama ${pushed.ref} ya se subió al remoto (${String(pushed.commit).slice(0, 12)}) antes de este rechazo; ` +
          'el tablero NO registra el handoff. Resuelve el motivo y vuelve a publicar (la rama no se fuerza nunca).';
      }
      bus.log.error(`${op} ${ticket}: rechazado por el CAS después de subir la rama ${pushed.ref}`, {
        code: err.code, commit: pushed.commit, ref: pushed.ref, message: err.message,
      });
    }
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
  } finally {
    bus.tidyVerdicts();
  }
}

/**
 * fetch + vista + reenvío del outbox. No crea ops/state: si falta en el remoto
 * devuelve exists: false (y la vista no cambia). opts.loadGate: pruebas.
 * opts.skipOutboxGate (hooks de sesión): no ejecuta la compuerta de los
 * publish del outbox; los deja pendientes para una sincronización normal
 * (salvo los que tengan un fallo guardado, que se descartan). El resto del
 * outbox (dispatch) se reenvía igual.
 */
export async function syncBus(root, { loadGate: gateLoader, skipOutboxGate = false } = {}) {
  const bus = openBus(root, gateLoader ? { loadGate: gateLoader } : {});
  const pending = listOutbox(root).length;
  const known = readState(root, { config: bus.config });
  if (known.offline) {
    materializeView(root, known.state, { ref: known.ref, stale: true });
    return { ...known, pending, replayed: 0 };
  }
  if (pending && known.exists) {
    let res;
    try {
      await bus.verifyOutbox({ skipGate: skipOutboxGate });
      res = await commitState(root, (s) => s, { config: bus.config, replay: bus.replay, message: 'bus: reenvío del outbox' });
    } finally {
      bus.tidyVerdicts();
    }
    return { state: res.state, ref: res.ref, exists: true, stale: false, offline: false, pending: listOutbox(root).length, replayed: res.replayed };
  }
  materializeView(root, known.state, { ref: known.ref, stale: false });
  return { ...known, pending, replayed: 0 };
}

/**
 * Única operación que crea ops/state. Idempotente:
 *  - si existe en el remoto, no cambia nada;
 *  - si falta y hay un estado local válido (ref de seguimiento o rama local),
 *    la restaura desde él;
 *  - si nunca existió, crea la rama huérfana vacía;
 *  - si hay indicios de que existió pero no se puede restaurar, pide
 *    confirmación con opts.confirm(pregunta) -> Promise<boolean> (el CLI la
 *    hace en la terminal); sin confirmación lanza CONFIRMATION_REQUIRED.
 * Devuelve { created, restored?, ref }.
 */
export async function initBus(root, { confirm } = {}) {
  const config = loadConfig(root);
  const known = readState(root, { config });
  if (known.offline) throw new GitError(`Sin conexión con el remoto "${config.remote}".`, { code: 'OFFLINE', offline: true });
  if (known.exists) {
    materializeView(root, known.state, { ref: known.ref, stale: false });
    return { created: false, ref: known.ref };
  }
  // La rama falta en el remoto: se restaura el último estado local válido.
  const damaged = [];
  for (const c of localStateCandidates(root, { config })) {
    try {
      const r = restoreState(root, { config, from: c.sha });
      if (r.restored) {
        const now = readState(root, { config });
        materializeView(root, now.state, { ref: now.ref, stale: false });
        return { created: false, restored: true, ref: r.ref };
      }
    } catch (err) {
      if (err?.code !== 'STATE_CORRUPT') throw err;
      damaged.push(`${c.ref} está dañado`);
    }
  }
  const hints = stateHistoryHints(root, { config });
  if (hints.length) {
    const b = config.state_branch;
    const question =
      `La rama ${b} no existe en el remoto "${config.remote}", pero hay indicios de que existió: ${[...hints, ...damaged].join('; ')}. ` +
      `Si la creas vacía se pierde el tablero anterior. ¿Crear ${b} vacía? Escribe "si" para confirmar: `;
    const ok = typeof confirm === 'function' ? await confirm(question) : false;
    if (!ok) {
      throw new PreconditionError(
        'CONFIRMATION_REQUIRED',
        `${b} no existe en el remoto, pero existió (${[...hints, ...damaged].join('; ')}) y no hay un estado local válido del que restaurarla. ` +
          'No se crea vacía sin la confirmación de una persona: ejecuta npm run bus:init en una terminal interactiva y confirma, o recupera la rama desde otra máquina que la conserve (npm run bus:init allí la restaura).',
      );
    }
  }
  const res = await commitState(root, (s) => s, { config, message: 'bus: init ops/state', create: true });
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
  lines.push(`Bus VEKTOR · ops/state @ ${exists ? short : 'no existe (una persona debe ejecutar: npm run bus:init)'}`);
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

  init                                 crea ops/state en el remoto si no existe (o la restaura si se borró);
                                       es la única orden que la crea
  sync                                 sincroniza el tablero y reenvía el outbox
  status                               resumen del tablero
  board [--json]                       tablero completo
  claim <ID> [--takeover] [--as claude|gemini] [--reason "..."]
  release <ID> [--reason "..."]
  reset-circuit <ID> --reason "..."    reabre un circuito (solo personas, en una terminal interactiva:
                                       pide teclear el ID del ticket para confirmar)

Opción común: --root <dir> (repo sobre el que operar).`;

class UsageError extends Error {}

/**
 * Terminal de la persona: interactiva solo si stdin y stdout son TTY.
 * main() acepta otra con la misma forma { interactive, ask(pregunta) } (pruebas).
 */
export function defaultTty() {
  return {
    interactive: !!(process.stdin.isTTY && process.stdout.isTTY),
    ask(question) {
      return new Promise((resolve) => {
        const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
        rl.question(question, (answer) => {
          rl.close();
          resolve(answer);
        });
      });
    },
  };
}

const YES_RE = /^(s|si|sí|y|yes)$/i;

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

export async function main(argv, { stdout = process.stdout, stderr = process.stderr, env = process.env, tty } = {}) {
  const say = (s) => stdout.write(s + '\n');
  const term = tty ?? defaultTty();
  const agentVar = AGENT_ENV_VARS.find((v) => env[v]);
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
        // Crear vacía una rama que existió es decisión de una persona en su terminal.
        const confirm = term.interactive && !agentVar ? async (q) => YES_RE.test(String((await term.ask(q)) ?? '').trim()) : undefined;
        const r = await initBus(root, { confirm });
        if (r.restored) say(`ops/state no existía en el remoto: restaurada desde el último estado conocido en esta máquina (${r.ref}).`);
        else say(r.created ? `ops/state creado en el remoto (${r.ref}).` : `ops/state ya existía (${r.ref}); no se cambió nada.`);
        return 0;
      }
      case 'sync': {
        const r = await syncBus(root);
        if (r.offline) say(`Sin conexión: vista materializada con el último estado conocido. Outbox pendiente: ${r.pending}.`);
        else if (!r.exists) say('ops/state no existe en el remoto: una persona debe crearla con npm run bus:init (ninguna otra orden la crea).');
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
          const info = loadTicketDefinitions(root);
          defs = info.defs;
          if (info.warning) defsError = info.warning;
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
            as = loadTicketDefinitions(root).defs[id]?.orchestrator;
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
        if (agentVar) {
          throw new PreconditionError(
            'HUMAN_ONLY',
            `reset-circuit solo lo ejecuta una persona desde su terminal (detectado ${agentVar} en el entorno, propio de una sesión de agente).`,
          );
        }
        if (!term.interactive) {
          throw new PreconditionError(
            'HUMAN_ONLY',
            'reset-circuit solo lo ejecuta una persona desde una terminal interactiva (stdin y stdout deben ser una terminal, no una tubería ni un proceso de agente).',
          );
        }
        const typed = await term.ask(`Vas a reabrir el circuito de ${id} (motivo: ${args.flags.reason}). Escribe el ID del ticket (${id}) para confirmar: `);
        if (String(typed ?? '').trim() !== id) {
          throw new PreconditionError('CONFIRMATION_MISMATCH', `Confirmación no válida: no tecleaste ${id}. El circuito sigue abierto.`);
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

