// Utilidades compartidas por dispatch-handoff, dispatch-runner y gemini-review.
//
// Node puro, sin dependencias. Nada de aquí escribe en stdout: los hooks
// (Stop de Antigravity, TaskCompleted de Claude Code) reservan stdout para su
// protocolo, así que todo mensaje va al registro de .orchestrator/.local/logs/.

import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  accessSync, constants, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { logsDir } from '../log.mjs';
import { localRoot } from '../machine.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
/** Carpeta de scripts del checkout que contiene este módulo. */
export const SCRIPTS_DIR = resolve(HERE, '..', '..');
/** Plantillas de prompts (.orchestrator/templates del checkout de estos scripts). */
export const TEMPLATES_DIR = resolve(SCRIPTS_DIR, '..', 'templates');

/**
 * Escritura atómica (temporal + rename). Copia mínima de la de git-state.mjs
 * para que el hook Stop no cargue el bus entero.
 */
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
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (i + 1));
    }
  }
}

// ---------------------------------------------------------------------------
// Candados locales con caducidad (.orchestrator/.local/locks)

export function locksDir(root) {
  return join(localRoot(root), 'locks');
}

/** true si el proceso existe (EPERM también indica que existe). */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function readLock(file) {
  try {
    const st = statSync(file);
    let data = null;
    try {
      data = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      data = null;
    }
    return { mtimeMs: st.mtimeMs, data };
  } catch {
    return null;
  }
}

/**
 * Candado huérfano: su dueño ya no existe (si se comprueba el pid), su última
 * señal de vida es más vieja que ttlMs, o el archivo está ilegible desde hace
 * más de 5 s (escritura a medias de un proceso que murió).
 */
function lockIsStale(info, { ttlMs, checkPid }) {
  if (!info) return true;
  const age = Date.now() - info.mtimeMs;
  if (!info.data) return age > 5000;
  if (age > ttlMs) return true;
  if (checkPid && !pidAlive(info.data.pid)) return true;
  return false;
}

/**
 * Toma el candado `name` (creación exclusiva). Si existe y está huérfano, lo
 * sustituye. Devuelve { file, refresh(), release() } o null si otro lo tiene.
 *
 * Es un candado de una sola máquina y "de buena fe": entre leer un candado
 * huérfano y borrarlo hay una ventana mínima. La garantía de que un sobre no
 * se despacha dos veces NO depende de él, sino del CAS de mark_dispatched.
 */
export function acquireLock(root, name, { ttlMs = 10 * 60_000, checkPid = true, data = {} } = {}) {
  const dir = locksDir(root);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  const body = JSON.stringify({ pid: process.pid, at: new Date().toISOString(), ...data });
  for (let i = 0; i < 3; i++) {
    try {
      writeFileSync(file, body, { flag: 'wx' });
      return {
        file,
        refresh() {
          try {
            const now = new Date();
            utimesSync(file, now, now);
          } catch {
            /* sin efecto */
          }
        },
        release() {
          // Solo se borra si sigue siendo nuestro.
          const cur = readLock(file);
          if (cur?.data?.pid === process.pid) rmSync(file, { force: true });
        },
      };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      const info = readLock(file);
      if (!lockIsStale(info, { ttlMs, checkPid })) return null;
      // Se vuelve a leer justo antes de borrar: si cambió, otro lo renovó.
      const again = readLock(file);
      if (again && info && (again.mtimeMs !== info.mtimeMs || again.data?.pid !== info.data?.pid)) return null;
      rmSync(file, { force: true });
    }
  }
  return null;
}

/** Estado de un candado sin tomarlo: { held, stale, data }. */
export function lockStatus(root, name, { ttlMs = 10 * 60_000, checkPid = true } = {}) {
  const info = readLock(join(locksDir(root), name));
  if (!info) return { held: false, stale: false, data: null };
  const stale = lockIsStale(info, { ttlMs, checkPid });
  return { held: !stale, stale, data: info.data };
}

export function removeLock(root, name) {
  rmSync(join(locksDir(root), name), { force: true });
}

// Señal "hay trabajo nuevo": la deja quien no consigue el candado del runner,
// para que el runner en marcha vuelva a mirar las colas antes de terminar.
export const PENDING_FLAG = 'dispatch-runner.pending';

export function setPending(root) {
  try {
    mkdirSync(locksDir(root), { recursive: true });
    writeFileSync(join(locksDir(root), PENDING_FLAG), new Date().toISOString());
  } catch {
    /* sin efecto */
  }
}

/** Devuelve true si había señal y la consume. */
export function consumePending(root) {
  const file = join(locksDir(root), PENDING_FLAG);
  if (!existsSync(file)) return false;
  try {
    rmSync(file, { force: true });
  } catch {
    /* sin efecto */
  }
  return true;
}

// ---------------------------------------------------------------------------
// Contador de despachos por máquina y día (.orchestrator/.local/dispatch-counter.json)

export function localDate(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function counterFile(root) {
  return join(localRoot(root), 'dispatch-counter.json');
}

export function dailyCount(root, now = new Date()) {
  try {
    const data = JSON.parse(readFileSync(counterFile(root), 'utf8'));
    return data?.date === localDate(now) && Number.isInteger(data.count) ? data.count : 0;
  } catch {
    return 0;
  }
}

export function incrementDaily(root, now = new Date()) {
  const count = dailyCount(root, now) + 1;
  writeAtomic(counterFile(root), JSON.stringify({ date: localDate(now), count }, null, 2) + '\n');
  return count;
}

// ---------------------------------------------------------------------------
// Entorno de los procesos hijos

/**
 * Variables que nunca se heredan: las que redirigen Git a otro repo y la clave
 * de la API de orquestación (solo la usa gemini-review, en este proceso).
 */
const NEVER_INHERIT = new Set([
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR', 'GIT_PREFIX', 'ORCH_GEMINI_API_KEY',
]);

/**
 * Copia de `base` sin las variables CLAUDE* heredadas (CLAUDECODE,
 * CLAUDE_CODE_ENABLE_TASKS=0, CLAUDE_PROJECT_DIR...) ni las de NEVER_INHERIT
 * (salvo las de `keep`), más `extra`. Una variable de `extra` sustituye también
 * a las heredadas con otras mayúsculas: en Windows son la misma variable y,
 * con las dos en el bloque de entorno, el hijo podría leer la heredada (p. ej.
 * un VEKTOR_TICKET de otro ticket). Las de `drop` no se heredan con ninguna
 * combinación de mayúsculas (p. ej. el VEKTOR_TICKET del claude cuyo hook
 * TaskCompleted lanzó el runner).
 */
export function childEnv(base = process.env, extra = {}, { keep = [], drop = [] } = {}) {
  const env = {};
  const kept = new Set(keep.map((k) => k.toUpperCase()));
  const dropped = new Set(drop.map((k) => k.toUpperCase()));
  const overridden = new Set(Object.keys(extra).map((k) => k.toUpperCase()));
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    if (/^CLAUDE/i.test(k)) continue;
    if (overridden.has(k.toUpperCase()) || dropped.has(k.toUpperCase())) continue;
    if (NEVER_INHERIT.has(k.toUpperCase()) && !kept.has(k.toUpperCase())) continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}

/** Valor de una variable sin distinguir mayúsculas (PATH/Path en Windows). */
export function envGet(env, name) {
  if (env[name] !== undefined) return env[name];
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
  return key ? env[key] : undefined;
}

// ---------------------------------------------------------------------------
// Resolución de binarios (sin shell: en Windows no se ejecutan .cmd ni .ps1)

const isWin = process.platform === 'win32';
const SCRIPT_EXT = new Set(['.mjs', '.js', '.cjs']);

function isExecutableFile(p) {
  try {
    if (!statSync(p).isFile()) return false;
    if (!isWin) accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Comando de un archivo: un script de Node se lanza con este mismo node. */
function commandForFile(file, source) {
  const abs = resolve(file);
  if (SCRIPT_EXT.has(extname(abs).toLowerCase())) {
    return existsSync(abs) ? { cmd: process.execPath, args: [abs], source } : null;
  }
  return isExecutableFile(abs) ? { cmd: abs, args: [], source } : null;
}

/**
 * Lee una variable de "comando inyectable": un array JSON [ejecutable, ...args]
 * (p. ej. [process.execPath, "simulador.mjs"]). "none" = no disponible.
 * Devuelve { cmd, args } | null (no disponible) | undefined (variable sin definir).
 */
export function commandFromEnv(env, name) {
  const raw = envGet(env, name);
  if (raw === undefined || raw === '') return undefined;
  if (String(raw).trim().toLowerCase() === 'none') return null;
  let arr;
  try {
    arr = JSON.parse(raw);
  } catch {
    throw new Error(`${name} debe ser un array JSON ["ejecutable", "arg", ...] o "none".`);
  }
  if (!Array.isArray(arr) || !arr.length || !arr.every((x) => typeof x === 'string' && x)) {
    throw new Error(`${name} debe ser un array JSON no vacío de textos.`);
  }
  return { cmd: arr[0], args: arr.slice(1), source: name };
}

function pathDirs(env) {
  return String(envGet(env, 'PATH') ?? '')
    .split(delimiter)
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
}

function searchPath(env, names) {
  for (const dir of pathDirs(env)) {
    for (const n of names) {
      const c = commandForFile(join(dir, n), 'PATH');
      if (c) return c;
    }
  }
  return null;
}

function homeOf(env) {
  return (isWin ? envGet(env, 'USERPROFILE') || envGet(env, 'HOME') : envGet(env, 'HOME')) || homedir();
}

/**
 * resolveClaude(): VEKTOR_CLAUDE_CMD (pruebas), CLAUDE_BIN, claude(.exe) en el
 * PATH y, por último, el ejecutable nativo que trae el paquete npm junto a su
 * shim (en Windows, `<npm>/node_modules/@anthropic-ai/claude-code/bin/claude.exe`).
 * Devuelve { cmd, args, source } o null.
 */
export function resolveClaude(env = process.env) {
  const inj = commandFromEnv(env, 'VEKTOR_CLAUDE_CMD');
  if (inj !== undefined) return inj;
  const bin = envGet(env, 'CLAUDE_BIN');
  if (bin) return commandForFile(bin, 'CLAUDE_BIN');
  const onPath = searchPath(env, isWin ? ['claude.exe'] : ['claude']);
  if (onPath) return onPath;
  const exe = isWin ? 'claude.exe' : 'claude';
  for (const dir of pathDirs(env)) {
    const shim = isWin ? ['claude.cmd', 'claude.ps1', 'claude'] : ['claude'];
    if (!shim.some((s) => existsSync(join(dir, s)))) continue;
    for (const cand of [
      join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', exe),
      join(dir, '..', 'lib', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', exe),
    ]) {
      const c = commandForFile(cand, 'npm');
      if (c) return c;
    }
  }
  return null;
}

/** resolveAgy(): VEKTOR_AGY_CMD, AGY_BIN, agy(.exe) en el PATH o ~/.gemini/bin/agy(.exe). */
export function resolveAgy(env = process.env) {
  const inj = commandFromEnv(env, 'VEKTOR_AGY_CMD');
  if (inj !== undefined) return inj;
  const bin = envGet(env, 'AGY_BIN');
  if (bin) return commandForFile(bin, 'AGY_BIN');
  const names = isWin ? ['agy.exe'] : ['agy'];
  return searchPath(env, names) ?? (() => {
    for (const n of names) {
      const c = commandForFile(join(homeOf(env), '.gemini', 'bin', n), 'home');
      if (c) return c;
    }
    return null;
  })();
}

/** resolveGh(): VEKTOR_GH_CMD, GH_BIN o gh(.exe) en el PATH. */
export function resolveGh(env = process.env) {
  const inj = commandFromEnv(env, 'VEKTOR_GH_CMD');
  if (inj !== undefined) return inj;
  const bin = envGet(env, 'GH_BIN');
  if (bin) return commandForFile(bin, 'GH_BIN');
  return searchPath(env, isWin ? ['gh.exe'] : ['gh']);
}

// ---------------------------------------------------------------------------
// Ejecución de procesos con tiempo límite, sin shell y con la salida capturada

const MAX_CAPTURE = 32 * 1024 * 1024;

/**
 * Captura acotada de un flujo: guarda el principio y el final (la mitad del
 * límite cada uno) y descarta lo de en medio. El final importa más que el
 * principio: ahí van el evento result de agy (stream-json) y el JSON de claude.
 */
function boundedCapture(max = MAX_CAPTURE) {
  const half = Math.floor(max / 2);
  const head = [];
  let headLen = 0;
  const tailChunks = [];
  let tailLen = 0;
  let dropped = 0;
  return {
    push(chunk) {
      let c = chunk;
      if (headLen < half) {
        const take = c.subarray(0, half - headLen);
        head.push(take);
        headLen += take.length;
        c = c.subarray(take.length);
        if (!c.length) return;
      }
      tailChunks.push(c);
      tailLen += c.length;
      while (tailLen > half) {
        const over = tailLen - half;
        if (tailChunks[0].length <= over) {
          dropped += tailChunks[0].length;
          tailLen -= tailChunks.shift().length;
        } else {
          tailChunks[0] = tailChunks[0].subarray(over);
          dropped += over;
          tailLen -= over;
        }
      }
    },
    text() {
      const h = Buffer.concat(head).toString('utf8');
      const t = Buffer.concat(tailChunks).toString('utf8');
      return dropped ? `${h}\n[… ${dropped} bytes omitidos …]\n${t}` : h + t;
    },
  };
}

/**
 * Termina un proceso y sus descendientes. En Windows, child.kill() solo mata
 * el proceso directo; claude y agy lanzan hijos (servidores MCP, hooks), así
 * que se usa taskkill /T /F sobre el pid que lanzamos nosotros (sin shell).
 * En POSIX el hijo se lanzó como líder de su grupo y se mata el grupo.
 */
export function killTree(child) {
  if (!child?.pid || child.exitCode !== null) return;
  try {
    if (isWin) {
      const r = spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 30_000 });
      if (r.status !== 0 && child.exitCode === null) child.kill('SIGKILL');
    } else {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      /* ya terminó */
    }
  }
}

/**
 * Lanza { cmd, args } sin shell, escribe `input` por stdin y espera.
 * Devuelve { code, signal, stdout, stderr, timedOut, error }. Nunca rechaza.
 */
export function runProcess({ cmd, args = [], cwd, env, input, timeoutMs = 0 }) {
  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn(cmd, args, {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: !isWin, // POSIX: grupo propio para poder matar el árbol
      });
    } catch (error) {
      resolvePromise({ code: null, signal: null, stdout: '', stderr: '', timedOut: false, error });
      return;
    }
    const out = boundedCapture();
    const err = boundedCapture();
    let timedOut = false;
    let spawnError = null;
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    child.stdin.on('error', () => {}); // EPIPE si el hijo no lee stdin
    child.on('error', (e) => {
      spawnError = e;
    });
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killTree(child);
          }, timeoutMs)
        : null;
    child.on('close', (code, signal) => {
      if (timer) clearTimeout(timer);
      resolvePromise({
        code,
        signal,
        stdout: out.text(),
        stderr: err.text(),
        timedOut,
        error: spawnError,
      });
    });
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

// ---------------------------------------------------------------------------
// Plantillas

/**
 * Bloque de código markdown que el texto no puede cerrar: la valla tiene más
 * acentos graves que la racha más larga del texto. Lo que escribe el otro
 * orquestador (diff, resumen, evidencia, hallazgos) no puede salirse del
 * bloque y hacerse pasar por instrucciones del prompt.
 */
export function fenced(text, info = '') {
  const s = String(text ?? '');
  const longest = Math.max(0, ...[...s.matchAll(/`+/g)].map((m) => m[0].length));
  const f = '`'.repeat(Math.max(3, longest + 1));
  return `${f}${info}\n${s}${s.endsWith('\n') ? '' : '\n'}${f}`;
}

/**
 * Rellena .orchestrator/templates/<name> sustituyendo {{CLAVE}} en una sola
 * pasada (un valor que contenga "{{X}}" no se vuelve a expandir). Una clave sin
 * valor es un error de programación: se lanza.
 */
export function renderTemplate(name, vars, { dir = TEMPLATES_DIR } = {}) {
  const text = readFileSync(join(dir, name), 'utf8');
  return text.replace(/\{\{([A-Z0-9_]+)\}\}/g, (_, key) => {
    if (!Object.hasOwn(vars, key)) throw new Error(`La plantilla ${name} usa {{${key}}} y no se le dio valor.`);
    return String(vars[key]);
  });
}

// ---------------------------------------------------------------------------
// Registro de resultados

/** Guarda un JSON en .orchestrator/.local/logs/<name>. Devuelve la ruta o null. */
export function saveLogJson(root, name, data) {
  try {
    const file = join(logsDir(root), name);
    writeAtomic(file, JSON.stringify(data, null, 2) + '\n');
    return file;
  } catch {
    return null;
  }
}

export function logPath(root, name) {
  const dir = logsDir(root);
  mkdirSync(dir, { recursive: true });
  return join(dir, name);
}

/** Último objeto JSON de una salida (JSON único o NDJSON). */
export function lastJsonObject(text) {
  const s = String(text ?? '').trim();
  if (!s) return null;
  try {
    const v = JSON.parse(s);
    if (v && typeof v === 'object') return Array.isArray(v) ? v.at(-1) ?? null : v;
  } catch {
    /* puede ser NDJSON o llevar ruido */
  }
  const lines = s.split(/\r?\n/).reverse();
  for (const line of lines) {
    const l = line.trim();
    if (!l.startsWith('{')) continue;
    try {
      return JSON.parse(l);
    } catch {
      /* siguiente */
    }
  }
  return null;
}

export const tail = (s, n = 4000) => {
  const t = String(s ?? '');
  return t.length > n ? '…' + t.slice(-n) : t;
};
