// Utilidades compartidas por setup-machine, doctor, ticket-resume y
// worktrees-prune (ticket F0-010). Node puro, sin dependencias.
//
// - Búsqueda de ejecutables en un PATH dado (inyectable en las pruebas) sin
//   lanzar procesos.
// - Ejecución de git sin shell, con un binario concreto y sin heredar las
//   variables que redirigen Git a otro repositorio.
// - Carpeta personal inyectable (opción o VEKTOR_HOME) para no tocar la real
//   en las pruebas.
// - Presentación: colores ANSI solo en terminal y texto legible sin ellos.

import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/** Variables con las que Git redirige a otro repo, índice o árbol (las fija al ejecutar hooks). */
export const REPO_ENV_VARS = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_PREFIX', 'GIT_QUARANTINE_PATH', 'GIT_SHALLOW_FILE',
];

/** Valor de una variable de entorno sin distinguir mayúsculas (en Windows es "Path"). */
export function envGet(env, name) {
  if (!env) return undefined;
  if (env[name] !== undefined) return env[name];
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : env[key];
}

/** Carpeta personal: opción explícita, VEKTOR_HOME o la del sistema. */
export function resolveHome({ home, env = process.env } = {}) {
  if (home) return resolve(home);
  const v = envGet(env, 'VEKTOR_HOME');
  if (v) return resolve(v);
  return homedir();
}

function isExecutableFile(p, platform) {
  try {
    if (!statSync(p).isFile()) return false;
    if (platform !== 'win32') accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Ruta absoluta del primer ejecutable `name` en el PATH de `env`, o null.
 * En Windows prueba las extensiones de PATHEXT; en el resto exige permiso de
 * ejecución. No lanza procesos.
 */
export function findExecutable(name, { env = process.env, platform = process.platform } = {}) {
  const pathVar = envGet(env, 'PATH') ?? '';
  const sepChar = platform === 'win32' ? ';' : ':';
  const dirs = pathVar.split(sepChar).map((d) => d.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);
  const exts = platform === 'win32'
    ? (envGet(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';').map((e) => e.trim().toLowerCase()).filter(Boolean)
    : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, name + ext);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }
  return null;
}

/** Comprueba si una ruta concreta es un ejecutable (o, en Windows, existe con una extensión de PATHEXT). */
export function executableAt(path, { env = process.env, platform = process.platform } = {}) {
  if (platform !== 'win32') return isExecutableFile(path, platform) ? path : null;
  if (/\.[a-z0-9]+$/i.test(path) && isExecutableFile(path, platform)) return path;
  const exts = (envGet(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';').map((e) => e.trim().toLowerCase()).filter(Boolean);
  for (const ext of exts) if (isExecutableFile(path + ext, platform)) return path + ext;
  return null;
}

/** Entorno para git: sin variables de redirección de repo y sin preguntas interactivas. */
export function gitEnv(base = process.env, extra = {}) {
  const drop = new Set(REPO_ENV_VARS);
  const env = {};
  for (const [k, v] of Object.entries(base)) if (!drop.has(k.toUpperCase())) env[k] = v;
  return { ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', LC_ALL: 'C', ...extra };
}

/**
 * Crea un ejecutor de git: git(cwd, args, opts) -> { status, stdout, stderr, error }.
 * Sin shell, salida capturada (nunca hereda la consola), nunca lanza.
 */
export function makeGit(gitBin = 'git', baseEnv = process.env) {
  return function git(cwd, args, { input, timeout = 60_000, env } = {}) {
    const r = spawnSync(gitBin, args, {
      cwd,
      input,
      env: gitEnv(baseEnv, env),
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout,
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
    });
    return {
      status: r.error ? null : r.status,
      stdout: r.stdout ?? '',
      stderr: r.stderr ?? '',
      error: r.error ?? null,
    };
  };
}

/** Compara versiones "a.b.c" numéricamente: -1, 0 o 1. */
export function compareVersions(a, b) {
  const pa = String(a).replace(/^v/, '').split('.').map((x) => Number.parseInt(x, 10) || 0);
  const pb = String(b).replace(/^v/, '').split('.').map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * Lee .nvmrc y devuelve { raw, major, min } o null si no existe o no es una
 * versión numérica ("24", "v24", "24.3.0"). Alias como "lts/*" -> null.
 */
export function readNvmrc(root) {
  const file = join(root, '.nvmrc');
  if (!existsSync(file)) return null;
  const raw = readFileSync(file, 'utf8').trim();
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(raw);
  if (!m) return { raw, major: null, min: null };
  return { raw, major: Number(m[1]), min: [m[1], m[2] ?? '0', m[3] ?? '0'].join('.') };
}

/** Igualdad de rutas tolerante a mayúsculas en Windows y a enlaces (/var -> /private/var). */
export function samePath(a, b, platform = process.platform) {
  const norm = (p) => {
    let r = resolve(p);
    try {
      r = realpathSync.native(r);
    } catch {
      /* no existe: se compara tal cual */
    }
    return platform === 'win32' ? r.toLowerCase() : r;
  };
  return norm(a) === norm(b);
}

/** true si `child` está dentro de `parent` (o es la misma ruta). */
export function isInside(child, parent, platform = process.platform) {
  const norm = (p) => {
    let r = resolve(p);
    try {
      r = realpathSync.native(r);
    } catch {
      /* no existe */
    }
    r = r.replace(/[\\/]+$/, '');
    return platform === 'win32' ? r.toLowerCase().replace(/\\/g, '/') : r;
  };
  const c = norm(child);
  const p = norm(parent);
  return c === p || c.startsWith(p + '/');
}

// ---------------------------------------------------------------------------
// Presentación

const ANSI = { green: '\x1b[32m', red: '\x1b[31m', yellow: '\x1b[33m', dim: '\x1b[2m', bold: '\x1b[1m', reset: '\x1b[0m' };

/** ¿Usar color? Solo en terminal, salvo NO_COLOR o FORCE_COLOR. */
export function useColor(stream, env = process.env) {
  if (envGet(env, 'NO_COLOR')) return false;
  const force = envGet(env, 'FORCE_COLOR');
  if (force !== undefined && force !== '' && force !== '0') return true;
  return !!stream?.isTTY && envGet(env, 'TERM') !== 'dumb';
}

export function paint(text, color, enabled) {
  return enabled && ANSI[color] ? `${ANSI[color]}${text}${ANSI.reset}` : text;
}

/** Lector de líneas de error de git: primera línea útil del stderr. */
export function firstLine(text) {
  return String(text ?? '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? '';
}
