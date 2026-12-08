#!/usr/bin/env node
// setup-machine.mjs — preparación idempotente de una máquina (PLAN_MAESTRO 2.6, ticket F0-010).
//
//   npm run setup:machine [-- --ci] [--import-env <archivo>] [--root <dir>] [--home <dir>]
//
// Pasos (cada uno informa "sin cambios" o qué cambió):
//   1. Requisitos: Node contra .nvmrc y Git >= 2.42 (bloqueantes: si fallan no
//      se toca nada); claude, agy, gh y wrangler (opcionales, con instrucción).
//   2. git config local: core.hooksPath .githooks y core.autocrlf false.
//   3. git remote set-head origin develop.
//   4. Identidad de la máquina (.orchestrator/.local/machine.json, vía lib/machine.mjs).
//   5. Tablero: fetch de ops/state y vista local (capa de servicio del bus).
//   6. Espejo de skills (sync-skills.mjs).
//   7. .env.local y .dev.vars desde .env.example si no existen (nunca se sobrescriben).
//   8. --import-env: rellena claves de .env.example con valor local vacío. Nunca imprime valores.
//   9. agent-bus para Antigravity según config.antigravity.mcp_scope
//      ("workspace" por defecto: nada; "global": fusión en ~/.gemini/config/mcp_config.json).
//  10. doctor.
//
// Interactivo solo con terminal (pregunta antes de tocar la configuración
// global de Antigravity); --ci nunca pregunta y aplica lo configurado.
// La carpeta personal se puede redirigir con --home o VEKTOR_HOME (pruebas).
//
// Códigos de salida: 0 ok · 1 requisito bloqueante, paso fallido o doctor en rojo · 2 uso.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';

import { isMainModule, resolveRoot, syncBus } from './bus.mjs';
import { formatDoctor, runDoctor } from './doctor.mjs';
import { listOutbox, loadConfig, readState, stateToFiles } from './lib/git-state.mjs';
import { loadMachine, machineFile, mainCheckoutRoot } from './lib/machine.mjs';
import { firstLine, isInside, makeGit, paint, resolveHome, useColor } from './lib/setup/common.mjs';
import { ensureEnvFiles, importEnv } from './lib/setup/envfiles.mjs';
import { McpConfigError, globalMcpFile, mcpScope, mergeGlobalMcp } from './lib/setup/mcp-global.mjs';
import { TOOLS, checkGit, checkNode, detectTool } from './lib/setup/tools.mjs';
import { run as runSyncSkills } from './sync-skills.mjs';

const USAGE = `Uso: npm run setup:machine [-- --ci] [--import-env <archivo>] [--root <dir>] [--home <dir>]

  --ci                  sin preguntas (Codespaces, CI)
  --import-env <arch>   rellena .env.local y .dev.vars con las claves de .env.example
                        que estén vacías, desde un archivo exportado del gestor de contraseñas
  --root <dir>          repo sobre el que operar (por defecto, el actual)
  --home <dir>          carpeta personal a usar (también VEKTOR_HOME; para pruebas)`;

class UsageError extends Error {}

export function parseArgs(argv) {
  const o = { ci: false, importEnv: null, root: null, home: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--ci') o.ci = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else if (['--import-env', '--root', '--home'].includes(a)) {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) throw new UsageError(`${a} necesita un valor.`);
      const v = argv[++i];
      if (a === '--import-env') o.importEnv = v;
      else o[a.slice(2)] = v;
    } else if (a.startsWith('--import-env=')) o.importEnv = a.slice('--import-env='.length);
    else throw new UsageError(`Opción desconocida: ${a}`);
  }
  return o;
}

// ---------------------------------------------------------------------------
// Pasos. Cada uno devuelve { status: 'unchanged'|'changed'|'warn'|'error'|'skipped', message, notes? }.

const unchanged = (message, notes) => ({ status: 'unchanged', message, notes });
const changed = (message, notes) => ({ status: 'changed', message, notes });
const warn = (message, notes) => ({ status: 'warn', message, notes });
const error = (message, notes) => ({ status: 'error', message, notes });

function stepGitConfig(git, root) {
  const wanted = [
    ['core.hooksPath', '.githooks'],
    ['core.autocrlf', 'false'],
  ];
  const done = [];
  for (const [key, value] of wanted) {
    const cur = git(root, ['config', '--local', '--get', key]);
    if (cur.status === 0 && cur.stdout.trim() === value) continue;
    const set = git(root, ['config', '--local', key, value]);
    if (set.status !== 0) return error(`no se pudo fijar ${key}: ${firstLine(set.stderr)}`);
    done.push(`${key} = ${value}${cur.stdout.trim() ? ` (antes: ${cur.stdout.trim()})` : ''}`);
  }
  return done.length ? changed(done.join('; ')) : unchanged('core.hooksPath = .githooks, core.autocrlf = false');
}

function stepRemoteHead(git, root, remote) {
  const want = `refs/remotes/${remote}/develop`;
  const cur = git(root, ['symbolic-ref', '--quiet', `refs/remotes/${remote}/HEAD`]).stdout.trim();
  if (cur === want) return unchanged(`${remote}/HEAD -> ${remote}/develop`);
  if (git(root, ['remote', 'get-url', remote]).status !== 0) return warn(`no hay remoto "${remote}"; no se puede fijar ${remote}/HEAD`);
  if (git(root, ['rev-parse', '--verify', '--quiet', want]).status !== 0) {
    const f = git(root, ['fetch', '--no-tags', '--quiet', remote, `+refs/heads/develop:${want}`], { timeout: 90_000 });
    if (f.status !== 0) return warn(`falta ${remote}/develop y no se pudo traer: ${firstLine(f.stderr) || f.error?.message}`);
  }
  const r = git(root, ['remote', 'set-head', remote, 'develop']);
  if (r.status !== 0) return error(`git remote set-head falló: ${firstLine(r.stderr)}`);
  return changed(`${remote}/HEAD -> ${remote}/develop${cur ? ` (antes: ${cur.replace('refs/remotes/', '')})` : ''}`);
}

function stepMachine(root) {
  const file = machineFile(root);
  const existed = existsSync(file) && statSync(file).size > 0;
  try {
    const m = loadMachine(root);
    return existed ? unchanged(`identidad ${m.machine_id}`) : changed(`identidad nueva ${m.machine_id} en .orchestrator/.local/machine.json`);
  } catch (err) {
    return error(err.message);
  }
}

/** ¿La vista local ya refleja exactamente `known`? (evita reescribir view.json sin motivo) */
function viewIsCurrent(root, known) {
  try {
    const view = JSON.parse(readFileSync(join(root, '.orchestrator', '.local', 'view.json'), 'utf8'));
    if (view.ref !== known.ref || view.stale) return false;
    for (const [path, content] of stateToFiles(known.state)) {
      if (readFileSync(join(root, '.orchestrator', ...path.split('/')), 'utf8') !== content) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function stepBus(root) {
  try {
    const config = loadConfig(root);
    const pending = listOutbox(root).length;
    const known = readState(root, { config }); // fetch de ops/state
    if (!known.offline && known.exists && !pending && viewIsCurrent(root, known)) {
      return unchanged(`vista del tablero al día (${config.state_branch} @ ${known.ref.slice(0, 12)})`);
    }
    if (!known.offline && !known.exists) {
      return warn(`${config.state_branch} no existe todavía en el remoto: créalo una vez con "npm run bus:init".`);
    }
    const r = await syncBus(root);
    if (r.offline) return warn(`sin conexión: vista materializada con el último estado conocido (outbox pendiente: ${r.pending}).`);
    const extra = r.replayed ? `; reenviadas ${r.replayed} operaciones del outbox` : '';
    return changed(`vista del tablero materializada (${config.state_branch} @ ${String(r.ref).slice(0, 12)})${extra}`);
  } catch (err) {
    return error(`no se pudo sincronizar el tablero: ${err.message}`);
  }
}

function stepSkills(root) {
  const lines = [];
  const out = { log: (...a) => lines.push(a.join(' ')), warn: (...a) => lines.push(a.join(' ')), error: (...a) => lines.push(a.join(' ')) };
  const silent = { log() {}, warn() {}, error() {} };
  if (runSyncSkills(['--check', '--root', root], silent) === 0) return unchanged('.claude/skills coincide con .agents/skills');
  const code = runSyncSkills(['--root', root], out);
  const summary = lines.map((l) => l.replace(/^\[sync-skills\]\s*/, '')).join(' · ');
  return code === 0 ? changed(summary || 'espejo actualizado') : error(summary || 'sync-skills falló');
}

function stepEnvFiles(root) {
  try {
    const r = ensureEnvFiles(root);
    if (!r.example) return warn('no hay .env.example: no se crean .env.local ni .dev.vars');
    if (r.created.length) return changed(`creados desde .env.example: ${r.created.join(', ')}${r.kept.length ? ` (ya existían: ${r.kept.join(', ')})` : ''}`);
    return unchanged(`ya existen ${r.kept.join(' y ')} (nunca se sobrescriben)`);
  } catch (err) {
    return error(`no se pudieron crear los archivos de entorno: ${err.message}`);
  }
}

/**
 * ¿El archivo exportado del gestor de contraseñas está dentro del repo sin que
 * Git lo ignore? Entonces un "git add -A" lo publicaría (el repo es público).
 */
function exposedInRepo(git, root, file) {
  const abs = resolve(file);
  if (!isInside(abs, root)) return false;
  // Se pregunta al árbol que de verdad contiene el archivo (Git lo descubre
  // desde su carpeta): dentro de un worktree de .claude/worktrees, ignorado
  // desde el checkout principal, un "git add -A" en ese worktree sí lo sube.
  const r = git(dirname(abs), ['check-ignore', '-q', '--no-index', '--', abs]);
  return r.status === 1; // 0 = ignorado; 1 = no ignorado; otro = no se sabe
}

function stepImportEnv(root, file, git) {
  try {
    const r = importEnv(root, file);
    const filled = r.results.filter((x) => x.filled.length);
    const ign = r.ignored ? ` ${r.ignored} claves del archivo no están en .env.example y se ignoran.` : '';
    // Solo nombres de clave: nunca valores.
    const notes = [];
    if (r.invalid?.length) notes.push(`Comillas sin cerrar en el archivo importado; no se importan: ${r.invalid.join(', ')}. Corrígelas y repite.`);
    const exposed = exposedInRepo(git, root, file);
    if (exposed) notes.push(`El archivo importado está dentro del repo y Git no lo ignora: bórralo o sácalo del repo ya, o un "git add" lo publicaría (el repo es público).`);
    const bad = notes.length ? notes : undefined;
    if (!filled.length) {
      const msg = `ninguna clave vacía que rellenar (${r.available} claves aplicables en el archivo).${ign}`;
      return bad ? warn(msg, bad) : unchanged(msg);
    }
    if (exposed) return warn(filled.map((x) => `${x.name}: ${x.filled.length} claves (${x.filled.join(', ')})`).join('; ') + '.' + ign, bad);
    return changed(filled.map((x) => `${x.name}: ${x.filled.length} claves (${x.filled.join(', ')})`).join('; ') + '.' + ign, bad);
  } catch (err) {
    return error(`--import-env: ${err.message}`);
  }
}

async function stepMcp(root, home, { ask }) {
  let scope;
  try {
    scope = mcpScope(loadConfig(root));
  } catch (err) {
    return error(err.message);
  }
  if (scope === 'workspace') return unchanged('ámbito "workspace": .agents/mcp_config.json viaja en el repo; no se toca la configuración global');
  const file = globalMcpFile(home);
  try {
    const preview = mergeGlobalMcp({ home, mainRoot: root, dryRun: true });
    if (preview.status === 'unchanged') return unchanged(`agent-bus ya registrado en ${file}`);
    if (ask) {
      const yes = await ask(`¿Registrar agent-bus en la configuración global de Antigravity (${file})? Se conservan los demás servidores y se deja copia .bak. [S/n] `);
      if (!yes) return warn('omitido por decisión del usuario; Antigravity no verá agent-bus fuera de este repo');
    }
    const r = mergeGlobalMcp({ home, mainRoot: root });
    return changed(`${r.status === 'created' ? 'creado' : 'actualizado'} ${file} con agent-bus${r.backup ? ` (copia: ${r.backup})` : ''}`);
  } catch (err) {
    if (err instanceof McpConfigError) return error(err.message);
    return error(`no se pudo actualizar ${file}: ${err.message}`);
  }
}

// ---------------------------------------------------------------------------

const LABELS = {
  unchanged: 'sin cambios',
  changed: 'CAMBIADO',
  warn: 'AVISO',
  error: 'ERROR',
  skipped: 'omitido',
};
const COLORS = { unchanged: 'dim', changed: 'green', warn: 'yellow', error: 'red', skipped: 'dim' };

/**
 * Ejecuta el bootstrap. Devuelve { code, steps }.
 * opts: { root, home, env, ci, importEnv, interactive, ask, stdout, nodeVersion, gitBin, runDoctorAtEnd }
 */
export async function setupMachine(opts = {}) {
  const env = opts.env ?? process.env;
  const stdout = opts.stdout ?? process.stdout;
  const color = useColor(stdout, env);
  const say = (s = '') => stdout.write(s + '\n');
  const root = mainCheckoutRoot(opts.root ?? resolveRoot());
  const home = resolveHome({ home: opts.home, env });
  const steps = [];
  const report = (name, res) => {
    steps.push({ name, ...res });
    say(`- ${name}: ${paint(LABELS[res.status], COLORS[res.status], color)}${res.message ? ` — ${res.message}` : ''}`);
    for (const n of res.notes ?? []) say(`    ${n}`);
  };

  say(`Command Wall · setup:machine${opts.ci ? ' (--ci)' : ''}`);
  say(`Repo: ${root}`);
  say('');

  // 1. Requisitos
  const node = checkNode(root, { nodeVersion: opts.nodeVersion });
  const gitCheck = checkGit({ env, gitBin: opts.gitBin });
  const notes = [];
  for (const t of TOOLS) {
    const d = detectTool(t.id, { env, home, root });
    notes.push(d.found ? `${t.label}: ${d.where}` : `${t.label}: ${d.detail ?? 'no encontrado'} (opcional) -> ${d.hint}`);
  }
  if (!node.ok || !gitCheck.ok) {
    const bad = [!node.ok && `${node.detail}. ${node.hint}`, !gitCheck.ok && `${gitCheck.detail}. ${gitCheck.hint}`].filter(Boolean);
    report('Requisitos', error(`bloqueante: ${bad.join(' ')} No se ha cambiado nada.`, notes));
    return { code: 1, steps };
  }
  report('Requisitos', unchanged(`${node.detail}; ${gitCheck.detail}`, notes));

  const git = makeGit(gitCheck.bin, env);
  if (git(root, ['rev-parse', '--git-dir']).status !== 0) {
    report('Repo', error(`${root} no es un repositorio Git.`));
    return { code: 1, steps };
  }
  let remote = 'origin';
  try {
    remote = loadConfig(root).remote;
  } catch (err) {
    report('config.json', error(err.message));
  }

  // 2-3. Git
  report('git config', stepGitConfig(git, root));
  report(`${remote}/HEAD`, stepRemoteHead(git, root, remote));

  // 4. Máquina
  report('Identidad de la máquina', stepMachine(root));

  // 5. Tablero
  report('Tablero (ops/state)', await stepBus(root));

  // 6. Skills
  report('Espejo de skills', stepSkills(root));

  // 7-8. Entorno
  report('.env.local y .dev.vars', stepEnvFiles(root));
  if (opts.importEnv) report('Importar variables', stepImportEnv(root, opts.importEnv, git));

  // 9. Antigravity
  const ask = opts.ask ?? (opts.interactive ? makeAsk() : null);
  report('agent-bus en Antigravity', await stepMcp(root, home, { ask }));

  const failed = steps.filter((s) => s.status === 'error').length;

  // 10. doctor
  let doctorCode = 0;
  if (opts.runDoctorAtEnd !== false) {
    say('');
    const res = runDoctor({ root, env, home, nodeVersion: opts.nodeVersion, gitBin: gitCheck.bin });
    say(formatDoctor(res, { color }));
    doctorCode = res.blocking ? 1 : 0;
  }
  say('');
  const changes = steps.filter((s) => s.status === 'changed').length;
  say(failed ? `setup:machine terminó con ${failed} pasos con error.` : changes ? `setup:machine completado: ${changes} pasos con cambios.` : 'setup:machine completado: sin cambios.');
  return { code: failed || doctorCode ? 1 : 0, steps };
}

function makeAsk() {
  return async (question) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = (await rl.question(question)).trim().toLowerCase();
      return answer === '' || ['s', 'si', 'sí', 'y', 'yes'].includes(answer);
    } finally {
      rl.close();
    }
  };
}

export async function main(argv, { stdout = process.stdout, stderr = process.stderr, env = process.env } = {}) {
  let o;
  try {
    o = parseArgs(argv);
  } catch (err) {
    stderr.write(`Error de uso: ${err.message}\n\n${USAGE}\n`);
    return 2;
  }
  if (o.help) {
    stdout.write(USAGE + '\n');
    return 0;
  }
  const interactive = !o.ci && !!process.stdin.isTTY && !!process.stdout.isTTY;
  try {
    const r = await setupMachine({
      root: o.root ? resolveRoot(o.root) : undefined,
      home: o.home ?? undefined,
      env,
      ci: o.ci,
      importEnv: o.importEnv,
      interactive,
      stdout,
    });
    return r.code;
  } catch (err) {
    stderr.write(`setup:machine: error inesperado: ${err?.stack ?? err}\n`);
    return 1;
  }
}

if (isMainModule(import.meta)) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
