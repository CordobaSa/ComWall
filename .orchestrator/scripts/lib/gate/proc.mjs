// Procesos hijo para la compuerta y los scripts de sesión: sin shell, con la
// salida capturada (nunca 'inherit': estos scripts corren dentro del servidor
// MCP o de un hook, donde stdout es del protocolo), con tiempo límite y
// matando el árbol de procesos completo al vencer.
//
// Node puro, sin dependencias.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

/**
 * Variables que redirigen Git a otro repositorio, índice o árbol. Git las fija
 * al ejecutar sus hooks; heredarlas haría que un `git` hijo (o las pruebas que
 * lanzan git) operase sobre otro repo. Las mismas que quita lib/git-state.mjs.
 */
const REPO_ENV_VARS = new Set([
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_PREFIX', 'GIT_QUARANTINE_PATH', 'GIT_SHALLOW_FILE',
]);

/** Entorno para un hijo: el del proceso sin las variables de repo de Git, más `extra`. */
export function childEnv(extra = {}, base = process.env) {
  const env = {};
  for (const [k, v] of Object.entries(base)) {
    if (!REPO_ENV_VARS.has(k.toUpperCase())) env[k] = v;
  }
  return { ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', ...extra };
}

/**
 * Mata el proceso y todos sus descendientes.
 * - Windows: `taskkill /T /F` (ejecutable del sistema, lanzado sin shell). Con
 *   child.kill() solo moriría el primer proceso (p. ej. npm) y sus hijos (el
 *   runner de pruebas) seguirían vivos con las tuberías abiertas.
 * - POSIX: el hijo se lanzó como líder de su grupo (detached), así que se
 *   señala al grupo entero con -pid.
 */
function killTree(child) {
  if (!child.pid) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 10_000 });
    } else {
      process.kill(-child.pid, 'SIGKILL');
    }
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      /* ya terminó */
    }
  }
}

/** Acumula la salida conservando como mucho `max` bytes del FINAL (donde suelen estar los errores). */
function tailBuffer(max) {
  const chunks = [];
  let size = 0;
  let dropped = 0;
  return {
    push(c) {
      chunks.push(c);
      size += c.length;
      while (size > max && chunks.length > 1) {
        const first = chunks.shift();
        size -= first.length;
        dropped += first.length;
      }
    },
    text() {
      let buf = Buffer.concat(chunks);
      if (buf.length > max) {
        dropped += buf.length - max;
        buf = buf.subarray(buf.length - max);
      }
      const s = buf.toString('utf8');
      return dropped ? `…[${dropped} bytes anteriores omitidos]…\n${s}` : s;
    },
  };
}

/**
 * Ejecuta `file args` sin shell y espera a que termine.
 * Devuelve { code, signal, timedOut, error, stdout, stderr, ms }.
 * Nunca lanza: un fallo al arrancar llega en `error` (p. ej. ENOENT).
 */
export function runProcess(file, args = [], { cwd, env, timeoutMs = 120_000, maxBytes = 512 * 1024, input } = {}) {
  const started = Date.now();
  return new Promise((resolvePromise) => {
    let child;
    const out = tailBuffer(maxBytes);
    const err = tailBuffer(maxBytes);
    let timedOut = false;
    let settled = false;
    let exitInfo = null;
    let graceTimer = null;
    const finish = (extra = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      resolvePromise({
        code: exitInfo?.code ?? null,
        signal: exitInfo?.signal ?? null,
        timedOut,
        error: null,
        stdout: out.text(),
        stderr: err.text(),
        ms: Date.now() - started,
        ...extra,
      });
    };
    try {
      child = spawn(file, args, {
        cwd,
        env: env ?? childEnv(),
        shell: false,
        windowsHide: true,
        // POSIX: grupo de procesos propio para poder matar el árbol al vencer.
        detached: process.platform !== 'win32',
        stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      });
    } catch (e) {
      resolvePromise({ code: null, signal: null, timedOut: false, error: e, stdout: '', stderr: '', ms: Date.now() - started });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      // Si un nieto huérfano mantiene las tuberías abiertas, no se espera más.
      graceTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish();
      }, 3000);
    }, timeoutMs);
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    child.on('error', (e) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolvePromise({ code: null, signal: null, timedOut, error: e, stdout: out.text(), stderr: err.text(), ms: Date.now() - started });
      }
    });
    child.on('exit', (code, signal) => {
      exitInfo = { code, signal };
      // 'close' llega cuando se cierran las tuberías; si un descendiente las
      // hereda y sigue vivo, no llegaría nunca: margen corto y se cierra.
      graceTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish();
      }, 1500);
    });
    child.on('close', (code, signal) => {
      exitInfo ??= { code, signal };
      finish();
    });
    if (input !== undefined) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

/**
 * Localiza el CLI JavaScript de npm o npx (`npm-cli.js` / `npx-cli.js`) para
 * lanzarlo con `process.execPath` y sin shell. En Windows `npm` es un .cmd y
 * spawn sin shell no puede ejecutarlo (EINVAL); con este método el mismo
 * código funciona en los tres sistemas.
 * Orden: junto al npm que lanzó este proceso (npm_execpath), junto a node
 * (diseño de Windows: <dir de node>/node_modules/npm) y en <prefijo>/lib
 * (diseño de macOS y Linux). Devuelve { file, args } o null.
 */
export function resolveNpm(tool = 'npm', env = process.env) {
  const cliName = `${tool}-cli.js`;
  const candidates = [];
  const ep = env.npm_execpath;
  if (ep && /^np[mx]-cli\.js$/.test(basename(ep))) candidates.push(join(dirname(ep), cliName));
  const nodeDir = dirname(process.execPath);
  candidates.push(join(nodeDir, 'node_modules', 'npm', 'bin', cliName));
  candidates.push(join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', cliName));
  for (const c of candidates) {
    if (existsSync(c)) return { file: process.execPath, args: [c] };
  }
  // macOS/Linux: `npm` del PATH es un script con shebang que spawn ejecuta sin shell.
  if (process.platform !== 'win32') return { file: tool, args: [] };
  return null;
}
