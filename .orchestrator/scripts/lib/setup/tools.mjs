// Detección de Node, Git y herramientas opcionales (claude, agy, gh, wrangler).
// Solo Node y Git son bloqueantes. Las herramientas se buscan en el PATH del
// entorno recibido (inyectable en las pruebas) sin ejecutarlas: así una
// herramienta ausente se detecta igual en Windows, macOS y Linux.

import { dirname, join } from 'node:path';

import { compareVersions, envGet, executableAt, findExecutable, makeGit, readNvmrc } from './common.mjs';

export const MIN_GIT = '2.42.0';

/** Instrucciones de instalación de las herramientas opcionales. */
export const TOOLS = [
  {
    id: 'claude',
    label: 'claude (Claude Code)',
    hint: 'Instala Claude Code (npm install -g @anthropic-ai/claude-code o su instalador nativo) y comprueba que "claude" está en el PATH. Sin él, el despacho automático hacia Claude no funciona en esta máquina.',
  },
  {
    id: 'agy',
    label: 'agy (Antigravity)',
    hint: 'Instala Google Antigravity: su CLI queda en ~/.gemini/bin/agy (no hace falta añadirlo al PATH). Sin él, la revisión de Gemini usa la clave ORCH_GEMINI_API_KEY si existe.',
  },
  {
    id: 'gh',
    label: 'gh (GitHub CLI)',
    hint: 'Instala GitHub CLI (https://cli.github.com: winget install GitHub.cli, brew install gh o el paquete de tu distribución) y ejecuta "gh auth login".',
  },
  {
    id: 'wrangler',
    label: 'wrangler (Cloudflare)',
    hint: 'Es una dependencia local del proyecto: ejecuta "npm install" y úsalo con "npx wrangler". Hasta la Semana 1 puede no estar en package.json.',
  },
];

/**
 * Busca una herramienta opcional. Devuelve { id, label, found, path, where, hint }.
 * - claude: CLAUDE_BIN, luego PATH (en Windows solo claude.exe, o el
 *   claude.exe del paquete npm junto a su shim .cmd).
 * - agy: AGY_BIN, PATH, luego <home>/.gemini/bin/agy(.exe) (en Windows solo .exe).
 * Si no se encuentra, puede traer `detail` y `hint` propios.
 * - wrangler: <root>/node_modules/.bin, luego PATH.
 * - gh: PATH y, en Windows, sus carpetas de instalación por defecto (ver
 *   ghDefaultDirs): el instalador de GitHub CLI no siempre lo añade al PATH
 *   de una sesión ya abierta.
 */
export function detectTool(id, { env = process.env, platform = process.platform, home, root } = {}) {
  const tool = TOOLS.find((t) => t.id === id);
  if (!tool) throw new Error(`Herramienta desconocida: ${id}`);
  const found = (path, where) => ({ ...tool, found: true, path, where });
  const win = platform === 'win32';
  // claude y agy los lanza el despacho con spawn sin shell: en Windows un
  // .cmd/.bat da EINVAL y un .ps1 EFTYPE, así que solo cuenta el .exe (o, para
  // claude, el ejecutable nativo que el paquete npm deja junto a su shim).
  const exeOnly = { env: { ...env, PATHEXT: '.EXE' }, platform };
  if (id === 'claude' || id === 'agy') {
    const bin = envGet(env, id === 'claude' ? 'CLAUDE_BIN' : 'AGY_BIN');
    if (bin) {
      const p = executableAt(bin, { env, platform });
      if (p) return found(p, id === 'claude' ? 'CLAUDE_BIN' : 'AGY_BIN');
    }
  }
  if (id === 'wrangler' && root) {
    const p = executableAt(join(root, 'node_modules', '.bin', 'wrangler'), { env, platform });
    if (p) return found(p, 'node_modules/.bin');
  }
  const launchOnly = win && (id === 'claude' || id === 'agy');
  const inPath = findExecutable(id, launchOnly ? exeOnly : { env, platform });
  if (inPath) return found(inPath, 'PATH');
  if (id === 'claude' && win) {
    const shim = findExecutable('claude', { env, platform });
    if (shim) {
      const dir = dirname(shim);
      for (const cand of [
        join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'),
        join(dir, '..', 'lib', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'),
      ]) {
        const p = executableAt(cand, { env, platform });
        if (p) return found(p, 'npm');
      }
      return {
        ...tool,
        found: false,
        path: null,
        where: null,
        detail: `solo hay ${shim}, que no se puede lanzar sin shell`,
        hint: `Hay un ${shim} pero no el claude.exe del paquete junto a él: el despacho no puede lanzarlo. Reinstala Claude Code (versión con ejecutable nativo) o define CLAUDE_BIN con la ruta de claude.exe.`,
      };
    }
  }
  if (id === 'agy' && home) {
    const p = executableAt(join(home, '.gemini', 'bin', 'agy'), launchOnly ? exeOnly : { env, platform });
    if (p) return found(p, '~/.gemini/bin');
  }
  if (id === 'gh' && win) {
    for (const { dir, where } of ghDefaultDirs({ env, home })) {
      const p = executableAt(join(dir, 'gh.exe'), { env, platform });
      if (p) return found(p, where);
    }
  }
  return { ...tool, found: false, path: null, where: null };
}

/**
 * Carpetas de instalación por defecto de GitHub CLI en Windows, en orden:
 *   %ProgramFiles%\GitHub CLI y %ProgramW6432%\GitHub CLI (MSI/winget por máquina),
 *   %ProgramFiles(x86)%\GitHub CLI,
 *   %LOCALAPPDATA%\Programs\GitHub CLI (instalación por usuario).
 * Las rutas salen del entorno recibido, nunca de valores fijos.
 *
 * Con VEKTOR_HOME (carpeta personal simulada, la usan las pruebas para no
 * tocar la máquina real) solo se mira <home>\AppData\Local\Programs\GitHub CLI:
 * las carpetas del sistema pertenecen a la máquina real, no a la simulada.
 */
export function ghDefaultDirs({ env = process.env, home } = {}) {
  const sandbox = envGet(env, 'VEKTOR_HOME');
  if (sandbox) {
    const base = home || sandbox;
    return [{ dir: join(base, 'AppData', 'Local', 'Programs', 'GitHub CLI'), where: '%LOCALAPPDATA%\\Programs\\GitHub CLI' }];
  }
  const out = [];
  const seen = new Set();
  const add = (base, sub, where) => {
    if (!base || typeof base !== 'string' || !base.trim()) return;
    // Nunca una ruta de red: comprobarla podría tardar segundos.
    if (/^[\\/]{2}/.test(base)) return;
    const dir = join(base, ...sub);
    const key = dir.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ dir, where });
  };
  add(envGet(env, 'ProgramFiles'), ['GitHub CLI'], '%ProgramFiles%\\GitHub CLI');
  add(envGet(env, 'ProgramW6432'), ['GitHub CLI'], '%ProgramFiles%\\GitHub CLI');
  add(envGet(env, 'ProgramFiles(x86)'), ['GitHub CLI'], '%ProgramFiles(x86)%\\GitHub CLI');
  add(envGet(env, 'LOCALAPPDATA'), ['Programs', 'GitHub CLI'], '%LOCALAPPDATA%\\Programs\\GitHub CLI');
  return out;
}

/**
 * Node contra .nvmrc. Devuelve { ok, version, expected, detail, hint }.
 * .nvmrc "24" exige la versión mayor 24; "24.3.0" exige 24.x >= 24.3.0.
 */
export function checkNode(root, { nodeVersion = process.versions.node } = {}) {
  const nv = readNvmrc(root);
  const version = String(nodeVersion).replace(/^v/, '');
  if (!nv) return { ok: true, version, expected: null, detail: `Node ${version} (sin .nvmrc: no se comprueba)` };
  if (nv.major === null) return { ok: true, version, expected: nv.raw, detail: `Node ${version} (.nvmrc "${nv.raw}" no es una versión numérica: no se comprueba)` };
  const major = Number(version.split('.')[0]);
  const ok = major === nv.major && compareVersions(version, nv.min) >= 0;
  return {
    ok,
    version,
    expected: nv.raw,
    detail: ok ? `Node ${version} (.nvmrc: ${nv.raw})` : `Node ${version} no cumple .nvmrc (${nv.raw})`,
    hint: ok ? undefined : `Instala y activa Node ${nv.raw} (nvm install ${nv.raw} && nvm use ${nv.raw}, o https://nodejs.org).`,
  };
}

/**
 * Git: presencia y versión >= 2.42. Devuelve { ok, bin, version, detail, hint }.
 * `bin` es la ruta absoluta encontrada en el PATH de `env`, para que el resto
 * de comprobaciones usen exactamente ese git. `gitBin` lo fija (pruebas).
 */
export function checkGit({ env = process.env, platform = process.platform, gitBin } = {}) {
  const bin = gitBin ?? findExecutable('git', { env, platform });
  const hint = `Instala Git ${MIN_GIT.replace(/\.0$/, '')} o superior (https://git-scm.com/downloads); el repo usa objetos SHA-256.`;
  if (!bin) return { ok: false, bin: null, version: null, detail: 'Git no está en el PATH', hint };
  const r = makeGit(bin, env)(process.cwd(), ['--version'], { timeout: 15_000 });
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(r.stdout);
  if (r.status !== 0 || !m) return { ok: false, bin, version: null, detail: `No se pudo ejecutar ${bin} --version`, hint };
  const version = `${m[1]}.${m[2]}.${m[3] ?? 0}`;
  const ok = compareVersions(version, MIN_GIT) >= 0;
  return { ok, bin, version, detail: ok ? `Git ${version}` : `Git ${version} es anterior a ${MIN_GIT}`, hint: ok ? undefined : hint };
}
