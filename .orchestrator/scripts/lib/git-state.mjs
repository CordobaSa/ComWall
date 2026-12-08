// Estado del bus en la rama ops/state del remoto, con plumbing de Git.
//
// Nunca toca el árbol de trabajo, el índice ni HEAD: lee con ls-tree/cat-file
// sobre refs/remotes/<remote>/ops/state y escribe con hash-object, mktree,
// commit-tree y push <commit>:refs/heads/ops/state. El push fast-forward hace
// de candado distribuido (CAS): si otra máquina escribió antes, el push se
// rechaza y se repite la operación sobre el estado nuevo.
//
// Archivos en la rama: board.json, queue/to-claude.json, queue/to-gemini.json,
// handoffs/<TICKET>/<NNNN>.json. Cualquier otro archivo se conserva tal cual.
//
// Solo `npm run bus:init` crea (o restaura) la rama: cualquier otra escritura
// sobre un remoto sin ops/state falla con STATE_MISSING.
//
// Sin red: las lecturas usan el último ref conocido (stale: true); las
// publicaciones y despachos se guardan en .orchestrator/.local/outbox/ y se
// reenvían en el siguiente commit o sync con éxito (ver writeOutbox y
// commitState({replay})). Reclamar sin red se rechaza (lo decide quien llama).

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { DEFINITIONS_DIR, PreconditionError, emptyState, parseDefinitions } from './board.mjs';
import { createLogger } from './log.mjs';
import { localRoot } from './machine.mjs';
import { SCRIPT_REPO_ROOT, toPosix } from './paths.mjs';
import { formatErrors, validate } from './schema.mjs';

export const DEFAULT_CONFIG = Object.freeze({
  schema_version: 1,
  state_branch: 'ops/state',
  remote: 'origin',
  max_hops: 3,
  max_gate_attempts: 3,
  lease_hours: 4,
  cas_max_retries: 5,
  dispatch: { max_per_machine_per_day: 20, max_parallel: 2, claude_max_turns: 80, claude_timeout_minutes: 30 },
  gemini_transport: 'agy',
  allow_publish_without_gate: false,
  bot_identity: { name: 'vektor-bus', email: 'vektor-bus@invalid' },
  // Cómo registra setup-machine el servidor agent-bus en Antigravity (plan 2.6, paso 7).
  antigravity: { mcp_scope: 'workspace' },
  // definitions_ref (p. ej. "origin/develop") no tiene valor por defecto: sin la
  // clave, las definiciones de tickets se leen del árbol de trabajo.
});

const LOCAL_TIMEOUT_MS = 30_000;
const NETWORK_TIMEOUT_MS = 90_000;

/**
 * Variables que redirigen Git a otro repositorio, índice o árbol. Git las fija
 * al ejecutar hooks (pre-commit, post-merge, pre-push...): si el bus se lanza
 * desde uno, heredarlas haría que operase sobre otro repo. El bus siempre
 * trabaja con cwd = raíz pedida, así que se quitan.
 */
const REPO_ENV_VARS = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_PREFIX', 'GIT_QUARANTINE_PATH', 'GIT_SHALLOW_FILE',
];

function gitEnv(extra) {
  const env = {};
  const drop = new Set(REPO_ENV_VARS);
  for (const [k, v] of Object.entries(process.env)) {
    if (!drop.has(k.toUpperCase())) env[k] = v;
  }
  return {
    ...env,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never', // Git Credential Manager: nunca una ventana que bloquee al bus
    LC_ALL: 'C', // mensajes de git en inglés: se analizan para distinguir rechazo y falta de red
    ...extra,
  };
}

export class GitError extends Error {
  constructor(message, { code = 'GIT_ERROR', offline = false, stderr = '' } = {}) {
    super(message);
    this.name = 'GitError';
    this.code = code;
    this.offline = offline;
    this.stderr = stderr;
  }
}

// ---------------------------------------------------------------------------
// Configuración

/**
 * Lee .orchestrator/config.json de `root` (o, si no existe, el del checkout de
 * este script) sobre los valores por defecto. Lanza si no cumple el esquema.
 */
export function loadConfig(root) {
  let file = join(root, '.orchestrator', 'config.json');
  if (!existsSync(file)) file = join(SCRIPT_REPO_ROOT, '.orchestrator', 'config.json');
  let data = {};
  if (existsSync(file)) {
    try {
      data = JSON.parse(readFileSync(file, 'utf8'));
    } catch (err) {
      throw new Error(`${file} no es JSON válido: ${err.message}`);
    }
    const errors = validate('config', data);
    if (errors.length) throw new Error(`${file} no cumple config.schema.json:\n${formatErrors(errors)}`);
  }
  return {
    ...DEFAULT_CONFIG,
    ...data,
    dispatch: { ...DEFAULT_CONFIG.dispatch, ...(data.dispatch || {}) },
    bot_identity: { ...DEFAULT_CONFIG.bot_identity, ...(data.bot_identity || {}) },
    antigravity: { ...DEFAULT_CONFIG.antigravity, ...(data.antigravity || {}) },
  };
}

const trackingRef = (cfg) => `refs/remotes/${cfg.remote}/${cfg.state_branch}`;

// ---------------------------------------------------------------------------
// Git sin shell

/**
 * Ejecuta git con spawnSync (sin shell), cwd = root, salida capturada.
 * Devuelve { status, stdout: Buffer, stderr: string }. Nunca escribe en la
 * consola del proceso padre.
 */
export function runGit(root, args, { input, env, timeout = LOCAL_TIMEOUT_MS } = {}) {
  const res = spawnSync('git', args, {
    cwd: root,
    input,
    env: gitEnv(env),
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout,
    windowsHide: true,
    maxBuffer: 256 * 1024 * 1024,
  });
  if (res.error) {
    const timedOut = res.error.code === 'ETIMEDOUT';
    throw new GitError(
      timedOut ? `git ${args[0]} superó el tiempo límite (${timeout} ms).` : `No se pudo ejecutar git: ${res.error.message}`,
      { code: timedOut ? 'GIT_TIMEOUT' : 'GIT_MISSING', offline: timedOut && ['fetch', 'push'].includes(args[0]) },
    );
  }
  return { status: res.status, stdout: res.stdout ?? Buffer.alloc(0), stderr: (res.stderr ?? Buffer.alloc(0)).toString('utf8') };
}

function gitOk(root, args, opts) {
  const r = runGit(root, args, opts);
  if (r.status !== 0) {
    throw new GitError(`git ${args.join(' ')} falló (código ${r.status}): ${r.stderr.trim()}`, { stderr: r.stderr });
  }
  return r.stdout.toString('utf8');
}

const NETWORK_RE =
  /could not read from remote repository|unable to access|could not resolve host|connection (refused|timed out|reset)|network is unreachable|operation timed out|failed to connect|does not appear to be a git repository|no such remote|repository .* not found|ssh: connect to host|early eof|the remote end hung up/i;
const CONFLICT_RE = /\[rejected\]|non-fast-forward|fetch first|\(stale info\)|failed to update ref|failed to lock|cannot lock ref|incorrect old value/i;
/** Candado de un ref local ocupado por otro proceso git de la misma máquina. */
const LOCAL_LOCK_RE = /cannot lock ref|unable to create '.*\.lock'|is at [0-9a-f]+ but expected|unable to update local ref|another git process seems to be running/i;
const LOCK_RETRIES = 8;

export function isNetworkError(text) {
  return NETWORK_RE.test(text);
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function readRef(root, ref) {
  const r = runGit(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  return r.status === 0 ? r.stdout.toString('utf8').trim() : null;
}

function assertRepo(root) {
  const r = runGit(root, ['rev-parse', '--git-dir']);
  if (r.status !== 0) throw new GitError(`${root} no es un repositorio Git.`, { code: 'NOT_A_REPO', stderr: r.stderr });
}

/**
 * git fetch <remote> +refs/heads/<rama>:refs/remotes/<remote>/<rama>.
 * Devuelve { ok, missing, offline, message, last_known }.
 * Si la rama no existe en el remoto: missing: true y el ref local se CONSERVA
 * como último estado conocido (last_known), para poder detectar un borrado y
 * restaurarlo. Sin red: { ok: false, offline: true }. Si otro proceso git de la
 * misma máquina tiene el candado del ref, espera y reintenta.
 */
export function fetchState(root, cfg = loadConfig(root)) {
  return fetchBranch(root, cfg.remote, cfg.state_branch, trackingRef(cfg));
}

/**
 * git fetch <remote> +refs/heads/<branch>:<ref> con la misma política que
 * fetchState: { ok, missing, offline, message, last_known }.
 */
function fetchBranch(root, remote, branch, ref) {
  for (let i = 0; ; i++) {
    const r = runGit(
      root,
      ['fetch', '--no-tags', '--no-write-fetch-head', '--quiet', remote, `+refs/heads/${branch}:${ref}`],
      { timeout: NETWORK_TIMEOUT_MS },
    );
    if (r.status === 0) return { ok: true, missing: false, offline: false };
    if (/couldn't find remote ref|could not find remote ref/i.test(r.stderr)) {
      return { ok: true, missing: true, offline: false, last_known: readRef(root, ref) };
    }
    if (isNetworkError(r.stderr)) return { ok: false, missing: false, offline: true, message: r.stderr.trim() };
    if (LOCAL_LOCK_RE.test(r.stderr) && i < LOCK_RETRIES) {
      sleepSync(Math.min(1000, 50 * 2 ** i) + Math.floor(Math.random() * 50));
      continue;
    }
    const hint = LOCAL_LOCK_RE.test(r.stderr)
      ? ' Otro proceso git de esta máquina mantiene el candado del ref; si no hay ninguno en marcha, borra el archivo .lock que indica el mensaje.'
      : '';
    throw new GitError(`git fetch de ${branch} falló: ${r.stderr.trim()}${hint}`, { stderr: r.stderr });
  }
}

// ---------------------------------------------------------------------------
// Definiciones de tickets desde un ref confirmado (config.definitions_ref)

/** Formato admitido para definitions_ref: nombre de ref sin "..", espacios ni opciones. */
export const DEFINITIONS_REF_RE = /^(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

/**
 * Lee y valida las definiciones de tickets de `ref` (p. ej. "origin/develop"),
 * nunca del árbol de trabajo: así un agente no puede ampliar los allowed_files
 * de su propio ticket editando el contrato en su rama antes de publicar.
 *
 * Si `ref` empieza por el nombre de un remoto ("<remoto>/<rama>"), primero hace
 * fetch de esa rama. Sin red usa el último ref conocido y lo avisa (stale y
 * warning). Devuelve { defs, ref, sha, stale, warning }. Lanza GitError
 * DEFINITIONS_REF_MISSING si el ref no existe y DefinitionsError si el
 * contenido no es válido.
 */
export function loadDefinitionsFromRef(root, { config, ref, fetch = true } = {}) {
  assertRepo(root);
  const cfg = config ?? loadConfig(root);
  const name = ref ?? cfg.definitions_ref;
  if (typeof name !== 'string' || !DEFINITIONS_REF_RE.test(name)) {
    throw new GitError(`definitions_ref no válido: ${JSON.stringify(name)}.`, { code: 'DEFINITIONS_REF_INVALID' });
  }
  const remotes = gitOk(root, ['remote']).split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  const remote = remotes.find((r) => name.startsWith(`${r}/`));
  const fullRef = remote ? `refs/remotes/${name}` : name;
  let stale = !fetch;
  let warning;
  if (remote && fetch) {
    const branch = name.slice(remote.length + 1);
    const f = fetchBranch(root, remote, branch, fullRef);
    if (f.missing) {
      throw new GitError(
        `El ref de definiciones ${name} no existe en el remoto "${remote}" (rama ${branch}). Revisa definitions_ref en .orchestrator/config.json.`,
        { code: 'DEFINITIONS_REF_MISSING' },
      );
    }
    if (f.offline) {
      stale = true;
      warning = `Sin conexión con "${remote}": las definiciones de tickets salen del último ${name} conocido en esta máquina.`;
    }
  }
  const sha = readRef(root, fullRef);
  if (!sha) {
    throw new GitError(
      `El ref de definiciones ${name} no existe en este repositorio${stale ? ' y no hay conexión para traerlo' : ''}. ` +
        (remote ? `Ejecuta git fetch ${remote} con conexión.` : 'Revisa definitions_ref en .orchestrator/config.json.'),
      { code: 'DEFINITIONS_REF_MISSING' },
    );
  }
  const raw = gitOk(root, ['ls-tree', '-z', '--full-tree', sha, '--', `${DEFINITIONS_DIR}/`]);
  const blobs = [];
  for (const rec of raw.split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    const [, type, objSha] = rec.slice(0, tab).split(' ');
    const path = rec.slice(tab + 1);
    const fileName = path.slice(DEFINITIONS_DIR.length + 1);
    if (type === 'blob' && path.startsWith(`${DEFINITIONS_DIR}/`) && !fileName.includes('/') && fileName.endsWith('.json')) {
      blobs.push({ name: fileName, sha: objSha });
    }
  }
  let files = [];
  if (blobs.length) {
    const out = runGit(root, ['cat-file', '--batch'], { input: blobs.map((b) => b.sha).join('\n') + '\n' });
    if (out.status !== 0) throw new GitError(`git cat-file falló: ${out.stderr.trim()}`, { stderr: out.stderr });
    const parsed = parseCatFileBatch(out.stdout, blobs.length);
    files = blobs.map((b, i) => ({ name: b.name, content: parsed[i].content }));
  }
  const defs = parseDefinitions(files);
  if (warning) createLogger(root, 'git-state').warn(warning);
  return { defs, ref: name, sha, stale, ...(warning ? { warning } : {}) };
}

// ---------------------------------------------------------------------------
// Lectura del estado desde un ref

function parseCatFileBatch(buf, count) {
  const out = [];
  let pos = 0;
  for (let i = 0; i < count; i++) {
    const nl = buf.indexOf(0x0a, pos);
    const header = buf.subarray(pos, nl).toString('utf8');
    const m = /^([0-9a-f]+) (\w+) (\d+)$/.exec(header);
    if (!m) throw new GitError(`Salida inesperada de git cat-file: ${header}`);
    const size = Number(m[3]);
    out.push({ sha: m[1], content: buf.subarray(nl + 1, nl + 1 + size).toString('utf8') });
    pos = nl + 1 + size + 1;
  }
  return out;
}

const MANAGED_FILES = ['board.json', 'queue/to-claude.json', 'queue/to-gemini.json'];
/** Archivo de historial gestionado por el bus (cualquier otro bajo handoffs/ es ajeno). */
const HANDOFF_PATH_RE = /^handoffs\/([^/]+)\/(\d+)\.json$/;
const TICKET_DIR_RE = /^[A-Z0-9]+(-[A-Z0-9]+)+$/;
const isManaged = (path) => MANAGED_FILES.includes(path) || HANDOFF_PATH_RE.test(path);

function corrupt(sha, problems) {
  const where = sha ? ` (commit ${sha.slice(0, 12)})` : '';
  return new GitError(
    `La rama de estado del bus${where} está dañada o no cumple los esquemas; el bus no escribe nada encima para no perder datos. ` +
      'Revisa el último commit de ops/state (git log origin/ops/state) y corrígelo con un commit nuevo, o pide ayuda a una persona.\n' +
      problems.join('\n'),
    { code: 'STATE_CORRUPT' },
  );
}

function parseJson(path, content, sha) {
  try {
    return JSON.parse(content);
  } catch (err) {
    throw corrupt(sha, [`${path} no es JSON válido: ${err.message}`]);
  }
}

/**
 * Comprueba un estado recién leído de la rama: archivos obligatorios, versión,
 * esquemas, nombres de carpeta de historial y numeración continua. Un estado
 * que no pasa no se usa nunca como base de un commit (no se sobrescribe).
 */
function checkSnapshot(sha, entries, state, handoffFiles) {
  const problems = [];
  for (const p of MANAGED_FILES) {
    if (entries.get(p)?.type !== 'blob') problems.push(`falta ${p}`);
  }
  if (problems.length) throw corrupt(sha, problems);
  const add = (label, errors) => {
    if (errors.length) problems.push(`${label}:\n${formatErrors(errors)}`);
  };
  const v = state.board?.schema_version;
  if (state.board && typeof state.board === 'object' && v !== undefined && v !== 1) {
    throw corrupt(sha, [
      `board.json tiene schema_version ${JSON.stringify(v)} y estos scripts solo entienden la 1: actualiza la rama de código (git pull) antes de operar.`,
    ]);
  }
  add('board.json', validate('board', state.board));
  add('queue/to-claude.json', validate('queue', state.queues['to-claude']));
  add('queue/to-gemini.json', validate('queue', state.queues['to-gemini']));
  for (const [id, list] of Object.entries(handoffFiles)) {
    if (!TICKET_DIR_RE.test(id)) {
      problems.push(`handoffs/${id}/: el nombre de carpeta no es un ID de ticket válido`);
      continue;
    }
    list.forEach(({ n, entry }, i) => {
      const path = `handoffs/${id}/${pad(n)}.json`;
      if (n !== i + 1) problems.push(`handoffs/${id}: falta la entrada ${pad(i + 1)} (la numeración debe ser continua)`);
      add(path, validate('handoff', entry));
      if (entry?.ticket_id !== id || entry?.seq !== n) problems.push(`${path}: ticket_id/seq no coinciden con la ruta`);
    });
  }
  if (problems.length) throw corrupt(sha, problems.slice(0, 20));
}

/**
 * Lee el estado de un commit. Devuelve { state, ref, exists, entries } donde
 * entries es Map(ruta -> {mode, type, sha, content?}) incluidas las carpetas.
 * Lanza GitError STATE_CORRUPT si el estado no es válido.
 */
export function readStateAt(root, ref) {
  const sha = ref ? readRef(root, ref) : null;
  if (!sha) return { state: emptyState(), ref: null, exists: false, entries: new Map(), rootTree: null };
  const rootTree = gitOk(root, ['rev-parse', `${sha}^{tree}`]).trim();
  const raw = gitOk(root, ['ls-tree', '-r', '-t', '-z', '--full-tree', sha]);
  const entries = new Map();
  for (const rec of raw.split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    const [mode, type, objSha] = rec.slice(0, tab).split(' ');
    entries.set(rec.slice(tab + 1), { mode, type, sha: objSha });
  }
  const blobs = [...entries.entries()].filter(([, e]) => e.type === 'blob');
  if (blobs.length) {
    const out = runGit(root, ['cat-file', '--batch'], { input: blobs.map(([, e]) => e.sha).join('\n') + '\n' });
    if (out.status !== 0) throw new GitError(`git cat-file falló: ${out.stderr.trim()}`, { stderr: out.stderr });
    const parsed = parseCatFileBatch(out.stdout, blobs.length);
    blobs.forEach(([, e], i) => {
      e.content = parsed[i].content;
    });
  }

  const state = emptyState();
  const handoffFiles = {};
  for (const [path, e] of entries) {
    if (e.type !== 'blob') continue;
    if (path === 'board.json') state.board = parseJson(path, e.content, sha);
    else if (path === 'queue/to-claude.json') state.queues['to-claude'] = parseJson(path, e.content, sha);
    else if (path === 'queue/to-gemini.json') state.queues['to-gemini'] = parseJson(path, e.content, sha);
    else {
      const m = HANDOFF_PATH_RE.exec(path);
      if (m) (handoffFiles[m[1]] ??= []).push({ n: Number(m[2]), entry: parseJson(path, e.content, sha) });
    }
  }
  for (const list of Object.values(handoffFiles)) list.sort((a, b) => a.n - b.n);
  checkSnapshot(sha, entries, state, handoffFiles);
  for (const [id, list] of Object.entries(handoffFiles)) state.handoffs[id] = list.map((x) => x.entry);
  return { state, ref: sha, exists: true, entries, rootTree };
}

/**
 * Lee el estado del bus. Con fetch (por defecto) actualiza antes el ref
 * remoto; sin red usa el último ref conocido y marca stale: true.
 * Devuelve { state, ref, exists, stale, offline }. Si la rama no existe en el
 * remoto: exists: false, estado vacío y last_known_ref con el último commit
 * conocido por este clon (o null), que `npm run bus -- init` puede restaurar.
 */
export function readState(root, { fetch = true, config } = {}) {
  assertRepo(root);
  const cfg = config ?? loadConfig(root);
  let offline = false;
  if (fetch) {
    const f = fetchState(root, cfg);
    if (f.missing) {
      return { state: emptyState(), ref: null, exists: false, stale: false, offline: false, missing_remote: true, last_known_ref: f.last_known ?? null };
    }
    offline = f.offline;
  }
  const snap = readStateAt(root, trackingRef(cfg));
  return { state: snap.state, ref: snap.ref, exists: snap.exists, stale: offline || !fetch, offline };
}

/**
 * Vuelve a publicar en el remoto el último estado conocido por este clon
 * cuando la rama de estado se borró allí. Solo crea la rama (nunca fuerza).
 * Devuelve { restored, ref }.
 */
export function restoreState(root, { config, from } = {}) {
  assertRepo(root);
  const cfg = config ?? loadConfig(root);
  const f = fetchState(root, cfg);
  if (f.offline) throw new GitError(`Sin conexión con el remoto "${cfg.remote}": ${f.message}`, { code: 'OFFLINE', offline: true });
  const source = from ?? f.last_known;
  if (!f.missing || !source) return { restored: false, ref: readRef(root, trackingRef(cfg)) };
  readStateAt(root, source); // no se restaura un estado dañado
  const pushed = pushCommit(root, cfg, source);
  if (!pushed.ok) {
    throw new GitError(`No se pudo restaurar ${cfg.state_branch}: ${pushed.message}`, { code: pushed.offline ? 'OFFLINE' : 'RESTORE_FAILED', offline: !!pushed.offline });
  }
  const r = runGit(root, ['update-ref', trackingRef(cfg), source]);
  if (r.status !== 0) createLogger(root, 'git-state').warn(`no se pudo actualizar ${trackingRef(cfg)} tras restaurar`, { stderr: r.stderr.trim() });
  return { restored: true, ref: source };
}

/**
 * Estados locales de los que init podría restaurar la rama de estado, en orden
 * de preferencia: el ref de seguimiento y una rama local con el mismo nombre.
 * Devuelve [{ ref, sha }].
 */
export function localStateCandidates(root, { config } = {}) {
  const cfg = config ?? loadConfig(root);
  const out = [];
  for (const ref of [trackingRef(cfg), `refs/heads/${cfg.state_branch}`]) {
    const sha = readRef(root, ref);
    if (sha && !out.some((c) => c.sha === sha)) out.push({ ref, sha });
  }
  // La vista local (view.json) NO es candidata: es un archivo que cualquier
  // proceso de la máquina puede escribir. Solo cuenta como indicio
  // (stateHistoryHints), y entonces crear la rama vacía exige a una persona.
  return out;
}

const VIEW_SHA_RE = /^[0-9a-f]{40,64}$/;

/**
 * Commits que la vista local recuerda (ref y last_known_ref), sin comprobar
 * que existan. Un `git fetch --prune` (o fetch.prune) borra el ref de
 * seguimiento cuando la rama desaparece del remoto: entonces la vista es el
 * único rastro de que existió.
 */
function viewRefs(root) {
  const out = [];
  for (const file of [join(root, '.orchestrator', '.local', 'view.json'), join(localRoot(root), 'view.json')]) {
    try {
      const view = JSON.parse(readFileSync(file, 'utf8'));
      for (const r of [view?.ref, view?.last_known_ref]) if (typeof r === 'string' && VIEW_SHA_RE.test(r) && !out.includes(r)) out.push(r);
    } catch {
      /* sin vista */
    }
  }
  return out;
}

/**
 * Indicios de que la rama de estado existió alguna vez en esta máquina aunque
 * ya no haya ref local: refs locales y la vista materializada con un ref.
 * Devuelve una lista de textos (vacía si no hay ninguno).
 */
export function stateHistoryHints(root, { config } = {}) {
  const hints = localStateCandidates(root, { config }).map((c) => `ref local ${c.ref} (${c.sha.slice(0, 12)})`);
  for (const ref of viewRefs(root)) {
    if (!hints.some((h) => h.includes(ref.slice(0, 12)))) hints.push(`vista local del tablero materializada desde el commit ${ref.slice(0, 12)}`);
  }
  return [...new Set(hints)];
}

// ---------------------------------------------------------------------------
// Escritura: blobs, árboles, commit y push

const pad = (n) => String(n).padStart(4, '0');

/** Serializa el estado a Map(ruta -> contenido) con el formato de la rama. */
export function stateToFiles(state) {
  const files = new Map();
  const json = (v) => JSON.stringify(v, null, 2) + '\n';
  files.set('board.json', json(state.board));
  files.set('queue/to-claude.json', json(state.queues['to-claude']));
  files.set('queue/to-gemini.json', json(state.queues['to-gemini']));
  for (const id of Object.keys(state.handoffs || {}).sort()) {
    state.handoffs[id].forEach((entry, i) => files.set(`handoffs/${id}/${pad(i + 1)}.json`, json(entry)));
  }
  return files;
}

/** Valida tablero, colas y entradas de historial nuevas o cambiadas. */
export function validateState(state, changedPaths = null) {
  const problems = [];
  const add = (label, errors) => {
    if (errors.length) problems.push(`${label}:\n${formatErrors(errors)}`);
  };
  add('board.json', validate('board', state.board));
  add('queue/to-claude.json', validate('queue', state.queues['to-claude']));
  add('queue/to-gemini.json', validate('queue', state.queues['to-gemini']));
  for (const [id, list] of Object.entries(state.handoffs || {})) {
    list.forEach((entry, i) => {
      const path = `handoffs/${id}/${pad(i + 1)}.json`;
      if (changedPaths && !changedPaths.has(path)) return;
      add(path, validate('handoff', entry));
      if (entry.ticket_id !== id || entry.seq !== i + 1) problems.push(`${path}: ticket_id/seq no coinciden con la ruta`);
    });
  }
  if (problems.length) {
    throw new GitError(`El estado resultante no cumple los esquemas (no se publica):\n${problems.join('\n')}`, {
      code: 'STATE_INVALID',
    });
  }
}

function hashBlobs(root, contents) {
  if (!contents.length) return [];
  const dir = mkdtempSync(join(tmpdir(), 'vektor-bus-blobs-'));
  try {
    const paths = contents.map((c, i) => {
      const p = join(dir, String(i));
      writeFileSync(p, c, 'utf8');
      return toPosix(p);
    });
    const out = gitOk(root, ['hash-object', '-w', '--no-filters', '--stdin-paths'], { input: paths.join('\n') + '\n' });
    const shas = out.trim().split(/\r?\n/);
    if (shas.length !== contents.length) throw new GitError('git hash-object devolvió un número inesperado de objetos.');
    return shas;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Construye los árboles (git mktree por carpeta), reutilizando los que no cambian.
 * leaves: Map(ruta -> {mode, type, sha}); conserva modo y tipo de los archivos ajenos.
 */
function buildTree(root, leaves, prev) {
  // Árbol en memoria: carpeta -> { files: Map(nombre -> hoja), dirs: Set(nombre) }
  const dirs = new Map([['', { files: new Map(), dirs: new Set() }]]);
  const ensureDir = (d) => {
    if (dirs.has(d)) return dirs.get(d);
    const node = { files: new Map(), dirs: new Set() };
    dirs.set(d, node);
    const parent = d.includes('/') ? d.slice(0, d.lastIndexOf('/')) : '';
    ensureDir(parent).dirs.add(d.slice(d.lastIndexOf('/') + 1));
    return node;
  };
  for (const [path, leaf] of leaves) {
    const d = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
    ensureDir(d).files.set(path.slice(path.lastIndexOf('/') + 1), leaf);
  }
  // Hijos del árbol anterior, para reutilizar carpetas idénticas.
  const prevChildren = new Map();
  for (const [path, e] of prev.entries) {
    const d = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
    const name = path.slice(path.lastIndexOf('/') + 1);
    if (!prevChildren.has(d)) prevChildren.set(d, []);
    prevChildren.get(d).push(`${e.mode} ${e.type} ${e.sha}\t${name}`);
  }
  const prevTreeSha = (d) => (d === '' ? prev.rootTree : prev.entries.get(d)?.type === 'tree' ? prev.entries.get(d).sha : null);

  const make = (d) => {
    const node = dirs.get(d);
    const lines = [];
    for (const name of node.dirs) lines.push(`040000 tree ${make(d ? `${d}/${name}` : name)}\t${name}`);
    for (const [name, f] of node.files) lines.push(`${f.mode} ${f.type} ${f.sha}\t${name}`);
    const sig = [...lines].sort().join('\n');
    const prevSig = (prevChildren.get(d) || []).map((l) => l.replace(/^40000 /, '040000 ')).sort().join('\n');
    const old = prevTreeSha(d);
    if (old && sig === prevSig) return old;
    return gitOk(root, ['mktree', '-z'], { input: lines.map((l) => l + '\0').join('') }).trim();
  };
  return make('');
}

/** Commit al que apunta la rama de estado en el remoto (ls-remote), o null si no se sabe. */
function remoteHead(root, cfg) {
  try {
    const r = runGit(root, ['ls-remote', cfg.remote, `refs/heads/${cfg.state_branch}`], { timeout: NETWORK_TIMEOUT_MS });
    if (r.status !== 0) return null;
    const line = r.stdout.toString('utf8').split('\n').find((l) => l.endsWith(`\trefs/heads/${cfg.state_branch}`));
    return line ? line.split('\t')[0].trim() : null;
  } catch {
    return null;
  }
}

/**
 * Push fast-forward del commit a la rama de estado. Si git sale con error pero
 * el remoto ya apunta a nuestro commit (p. ej. falló algo local después de
 * enviarlo, como actualizar el ref de seguimiento), cuenta como éxito: repetir
 * la operación duplicaría el cambio.
 */
function pushCommit(root, cfg, commit) {
  const r = runGit(root, ['push', '--porcelain', cfg.remote, `${commit}:refs/heads/${cfg.state_branch}`], {
    timeout: NETWORK_TIMEOUT_MS,
  });
  if (r.status === 0) return { ok: true };
  const text = `${r.stdout.toString('utf8')}\n${r.stderr}`;
  if (isNetworkError(text) && !CONFLICT_RE.test(text)) return { ok: false, offline: true, message: text.trim() };
  if (remoteHead(root, cfg) === commit) return { ok: true, warning: text.trim() };
  if (CONFLICT_RE.test(text)) return { ok: false, conflict: true, message: text.trim() };
  throw new GitError(`git push a ${cfg.state_branch} falló: ${text.trim()}`, { stderr: text });
}

/** Guarda en el ref de seguimiento el commit recién publicado; si no puede, solo avisa. */
function advanceTrackingRef(root, cfg, commit, previous, log) {
  const args = ['update-ref', trackingRef(cfg), commit];
  if (previous) args.push(previous);
  const r = runGit(root, args);
  if (r.status !== 0) {
    // El commit YA está en el remoto: el siguiente fetch pondrá el ref al día.
    log.warn(`commit ${commit} publicado, pero no se pudo actualizar el ref local ${trackingRef(cfg)}; se corregirá en el siguiente fetch`, {
      stderr: r.stderr.trim(),
    });
  }
}

/**
 * Ciclo CAS: fetch, leer, reenviar outbox (si se pasa `replay`), aplicar
 * `mutate`, validar, crear commit y push fast-forward; si el push se rechaza,
 * espera aleatoria y repetir (hasta config.cas_max_retries reintentos).
 *
 * mutate(state, {ref}) devuelve el estado nuevo. Si lanza PreconditionError se
 * propaga sin reintentar; si ese error trae `state`, ese estado se publica
 * primero (p. ej. el circuito abierto) y después se relanza el error.
 *
 * Devuelve { state, ref, commit, changed, attempts, replayed }.
 * Sin red lanza GitError con offline: true. Si la rama de estado no existe en
 * el remoto lanza GitError STATE_MISSING (con la instrucción npm run bus:init),
 * exista o no un ref local; solo con create: true (lo usa initBus) la crea.
 */
export async function commitState(
  root,
  mutate,
  { message = 'bus: actualización de estado', config, replay, materialize = true, create = false } = {},
) {
  assertRepo(root);
  const cfg = config ?? loadConfig(root);
  const log = createLogger(root, 'git-state');
  const maxRetries = cfg.cas_max_retries;
  const outbox = replay ? acquireOutbox(root) : null;
  try {
    for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
      const f = fetchState(root, cfg);
      if (f.offline) {
        throw new GitError(`Sin conexión con el remoto "${cfg.remote}": ${f.message}`, { code: 'OFFLINE', offline: true });
      }
      if (f.missing && !create) {
        // Solo `npm run bus:init` (create: true) crea o restaura la rama de
        // estado: si existió y se borró, recrearla vacía borraría el tablero
        // entero, y si nunca existió, crearla es decisión de una persona.
        if (f.last_known) {
          throw new GitError(
            `La rama ${cfg.state_branch} ya no existe en el remoto "${cfg.remote}" (su último estado conocido aquí es ${f.last_known.slice(0, 12)}). ` +
              'No se recrea vacía para no perder el tablero. Para restaurarla desde ese estado, una persona debe ejecutar: npm run bus:init',
            { code: 'STATE_MISSING' },
          );
        }
        throw new GitError(
          `La rama ${cfg.state_branch} no existe en el remoto "${cfg.remote}". Ninguna operación la crea salvo init: ` +
            'una persona debe ejecutar npm run bus:init y después repetir la operación.',
          { code: 'STATE_MISSING' },
        );
      }
      const prev = readStateAt(root, f.missing ? null : trackingRef(cfg));

      // 1) Reenvío del outbox sobre el estado recién leído. Un elemento que
      // falla nunca bloquea la operación pedida: o se descarta (rechazo o error
      // de Git definitivo) o se deja para la próxima vez (error inesperado).
      let state = prev.state;
      const replayed = [];
      for (const item of outbox?.items ?? []) {
        try {
          state = replay(structuredClone(state), item.data);
          replayed.push({ ...item, ok: true });
        } catch (err) {
          if (err instanceof GitError && err.offline) throw err;
          const final = err?.name === 'PreconditionError' || err instanceof GitError;
          if (err?.name === 'PreconditionError' && err.state) state = err.state;
          replayed.push({ ...item, ok: false, keep: !final, error: err });
        }
      }
      const applied = replayed.filter((it) => it.ok || (it.error?.state && !it.keep));

      // 2) La operación pedida.
      let pending = null;
      try {
        const next = mutate(structuredClone(state), { ref: prev.ref });
        if (next) state = next;
      } catch (err) {
        if (err?.name !== 'PreconditionError') throw err;
        err.attempts = attempt;
        if (err.state) state = err.state;
        else if (!applied.length) {
          finishOutbox(root, replayed, log);
          throw err;
        }
        pending = err;
      }

      // 3) ¿Hay cambios?
      const files = stateToFiles(state);
      const changed = new Set();
      for (const [path, content] of files) if (prev.entries.get(path)?.content !== content) changed.add(path);
      const removed = [...prev.entries.entries()].filter(([p, e]) => e.type === 'blob' && isManaged(p) && !files.has(p));
      if (prev.exists && changed.size === 0 && removed.length === 0) {
        if (materialize) materializeView(root, state, { ref: prev.ref, stale: false });
        finishOutbox(root, replayed, log);
        if (pending) throw pending;
        return { state, ref: prev.ref, commit: prev.ref, changed: false, attempts: attempt, replayed: replayed.length };
      }
      validateState(state, changed);

      // 4) Blobs (reutilizando los que no cambian), árboles y commit.
      const toHash = [...changed];
      const shas = hashBlobs(root, toHash.map((p) => files.get(p)));
      const leaves = new Map();
      for (const [path, e] of prev.entries) {
        // Archivos ajenos al formato conocido (incluidos su modo y los submódulos): se conservan tal cual.
        if (e.type !== 'tree' && !isManaged(path)) leaves.set(path, { mode: e.mode, type: e.type, sha: e.sha });
      }
      for (const path of files.keys()) {
        leaves.set(path, { mode: '100644', type: 'blob', sha: changed.has(path) ? shas[toHash.indexOf(path)] : prev.entries.get(path).sha });
      }
      const tree = buildTree(root, leaves, prev);
      const id = cfg.bot_identity;
      const commitArgs = ['commit-tree', tree];
      if (prev.ref) commitArgs.push('-p', prev.ref);
      const commit = gitOk(root, commitArgs, {
        input: message.endsWith('\n') ? message : message + '\n',
        env: {
          GIT_AUTHOR_NAME: id.name,
          GIT_AUTHOR_EMAIL: id.email,
          GIT_COMMITTER_NAME: id.name,
          GIT_COMMITTER_EMAIL: id.email,
        },
      }).trim();

      // Solo para pruebas: ensancha la ventana entre lectura y push para forzar carreras reales.
      const delay = Number(process.env.VEKTOR_BUS_TEST_DELAY_MS || 0);
      if (delay > 0) await sleep(delay);

      // 5) Push fast-forward = CAS.
      const pushed = pushCommit(root, cfg, commit);
      if (pushed.ok) {
        if (pushed.warning) log.warn(`git informó de un error, pero el remoto ya tiene el commit ${commit}`, { message: pushed.warning });
        advanceTrackingRef(root, cfg, commit, prev.ref, log);
        if (materialize) materializeView(root, state, { ref: commit, stale: false });
        finishOutbox(root, replayed, log);
        log.info(`commit ${commit} en ${cfg.state_branch}: ${message.split('\n')[0]}`, { attempts: attempt });
        if (pending) throw pending;
        return { state, ref: commit, commit, changed: true, attempts: attempt, replayed: replayed.length };
      }
      if (pushed.offline) {
        throw new GitError(`Sin conexión con el remoto "${cfg.remote}" al publicar: ${pushed.message}`, { code: 'OFFLINE', offline: true });
      }
      log.warn(`push rechazado (intento ${attempt}); se reintenta sobre el estado nuevo`, { message: pushed.message });
      if (attempt <= maxRetries) {
        const base = 100 * 2 ** (attempt - 1);
        await sleep(Math.min(3000, base + Math.floor(Math.random() * base * 2)));
      }
    }
    throw new GitError(
      `No se pudo publicar en ${cfg.state_branch} tras ${maxRetries + 1} intentos: otras máquinas escriben a la vez. Vuelve a intentarlo.`,
      { code: 'CAS_EXHAUSTED' },
    );
  } finally {
    outbox?.release();
  }
}

// ---------------------------------------------------------------------------
// Outbox (operaciones pendientes sin red)

export function outboxDir(root) {
  return join(localRoot(root), 'outbox');
}

/**
 * Guarda una operación para reenviarla cuando haya red.
 * data = { op, args, ctx } (ctx sin `now`). Devuelve la ruta del archivo.
 */
export function writeOutbox(root, op, data) {
  if (!/^[a-z_]+$/.test(op)) throw new Error(`Nombre de operación no válido para el outbox: ${op}`);
  const dir = outboxDir(root);
  mkdirSync(dir, { recursive: true });
  const name = `${String(Date.now()).padStart(14, '0')}-${randomBytes(3).toString('hex')}-${op}.json`;
  const body = JSON.stringify({ schema_version: 1, op, ...data, queued_at: new Date().toISOString() }, null, 2) + '\n';
  writeAtomic(join(dir, name), body);
  return join(dir, name);
}

/** Lista las operaciones pendientes en orden. */
export function listOutbox(root) {
  const dir = outboxDir(root);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /^\d{14}-[0-9a-f]{6}-[a-z_]+\.json$/.test(f))
    .sort()
    .map((f) => {
      const file = join(dir, f);
      try {
        return { file, name: f, data: JSON.parse(readFileSync(file, 'utf8')) };
      } catch {
        return { file, name: f, data: null };
      }
    });
}

const OUTBOX_LOCK_STALE_MS = 120_000;

/** Toma el candado local del outbox; si otro proceso lo tiene, no se reenvía nada esta vez. */
function acquireOutbox(root) {
  const items = listOutbox(root);
  const none = { items: [], release() {} };
  if (!items.length) return none;
  const lockDir = join(localRoot(root), 'locks');
  mkdirSync(lockDir, { recursive: true });
  const lock = join(lockDir, 'outbox.lock');
  try {
    if (existsSync(lock) && Date.now() - statSync(lock).mtimeMs > OUTBOX_LOCK_STALE_MS) rmSync(lock, { force: true });
    writeFileSync(lock, String(process.pid), { flag: 'wx' });
  } catch {
    return none;
  }
  const valid = [];
  for (const it of items) {
    if (it.data && typeof it.data.op === 'string') valid.push(it);
    else moveRejected(root, it, 'archivo ilegible');
  }
  return { items: valid, release: () => rmSync(lock, { force: true }) };
}

function moveRejected(root, item, why) {
  try {
    const dir = join(outboxDir(root), 'rejected');
    mkdirSync(dir, { recursive: true });
    renameSync(item.file, join(dir, item.name));
    createLogger(root, 'outbox').warn(`operación ${item.name} descartada: ${why}`);
  } catch {
    /* sin efecto: se reintentará */
  }
}

function finishOutbox(root, replayed, log) {
  for (const it of replayed) {
    if (it.ok) {
      rmSync(it.file, { force: true });
      log.info(`outbox reenviado: ${it.name}`);
    } else if (it.keep) {
      log.warn(`outbox: ${it.name} no se pudo reenviar ahora; se reintentará`, { error: it.error?.message });
    } else {
      moveRejected(root, it, `${it.error.code}: ${it.error.message}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Vista local de solo lectura

/** Escribe un archivo de forma atómica (temporal + rename), con reintentos en Windows. */
export function writeAtomic(file, content) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = join(dirname(file), `.${randomBytes(4).toString('hex')}.${process.pid}.tmp`);
  writeFileSync(tmp, content, 'utf8');
  for (let i = 0; ; i++) {
    try {
      renameSync(tmp, file);
      return;
    } catch (err) {
      if (i >= 8 || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) {
        rmSync(tmp, { force: true });
        throw err;
      }
      sleepSync(25 * (i + 1));
    }
  }
}

function writeIfChanged(file, content) {
  try {
    if (readFileSync(file, 'utf8') === content) return;
  } catch {
    /* no existe */
  }
  writeAtomic(file, content);
}

/**
 * Materializa la vista de solo lectura en ESTE árbol de trabajo:
 * .orchestrator/board.json, .orchestrator/queue/*.json y
 * .orchestrator/handoffs/** (rutas ignoradas por Git), más
 * .orchestrator/.local/view.json con el ref y la fecha de la vista.
 */
export function materializeView(root, state, meta = {}) {
  const base = join(root, '.orchestrator');
  const files = stateToFiles(state);
  for (const [path, content] of files) writeIfChanged(join(base, ...path.split('/')), content);
  // Quitar de la vista lo que ya no está en el estado.
  const hdir = join(base, 'handoffs');
  if (existsSync(hdir)) {
    for (const id of readdirSync(hdir)) {
      const d = join(hdir, id);
      if (!statSync(d).isDirectory()) continue;
      for (const f of readdirSync(d)) {
        if (/^\d+\.json$/.test(f) && !files.has(`handoffs/${id}/${f}`)) rmSync(join(d, f), { force: true });
      }
      if (!readdirSync(d).length) rmSync(d, { recursive: true, force: true });
    }
  }
  // last_known_ref: último commit de la rama de estado que vio esta vista. Una
  // lectura con la rama borrada en el remoto (ref null) NO lo pisa: es el
  // rastro que init usa para restaurarla o, al menos, para pedir confirmación
  // antes de crearla vacía (F0-006b, red team H5).
  const viewFile = join(base, '.local', 'view.json');
  let previous = null;
  try {
    previous = JSON.parse(readFileSync(viewFile, 'utf8'));
  } catch {
    previous = null;
  }
  const pick = (r) => (typeof r === 'string' && VIEW_SHA_RE.test(r) ? r : null);
  const lastKnown = pick(meta.ref) ?? pick(previous?.last_known_ref) ?? pick(previous?.ref);
  writeAtomic(
    viewFile,
    JSON.stringify(
      { ref: meta.ref ?? null, last_known_ref: lastKnown, stale: !!meta.stale, materialized_at: new Date().toISOString() },
      null,
      2,
    ) + '\n',
  );
}
