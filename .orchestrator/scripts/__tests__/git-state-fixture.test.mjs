// Utilidades de prueba compartidas por las pruebas del bus: repos Git SHA-256
// temporales con un remoto bare local y varios clones ("máquinas").
// Nunca toca el repo real ni su remoto. Si se ejecuta como archivo de prueba,
// comprueba el propio montaje.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SCRIPTS = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const BUS = join(SCRIPTS, 'bus.mjs');
export const MCP = join(SCRIPTS, 'agent-bus-mcp.mjs');
/**
 * Factor F de las pruebas con límites de tiempo (convención común): todo
 * límite de tiempo de una prueba, nunca del código de producción, se
 * multiplica por F. VEKTOR_TEST_TIME_FACTOR lo fija; en CI vale 3 por defecto.
 */
export const TIME_FACTOR = Number(process.env.VEKTOR_TEST_TIME_FACTOR) || (process.env.CI ? 3 : 1);
export const MACHINE_A = 'm_aaaaaaaa';
export const MACHINE_B = 'm_bbbbbbbb';

const temps = [];
export function cleanupTemps() {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 3 });
}

export function tempDir(prefix = 'vektor-bus-') {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
}

/** Entorno sin rastros de una sesión de agente ni variables del bus. */
export function cleanEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(CLAUDE|VEKTOR_|GIT_)/i.test(k)) continue;
    env[k] = v;
  }
  return { ...env, GIT_TERMINAL_PROMPT: '0', ...extra };
}

export function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], env: cleanEnv() }).trim();
}

export function write(root, rel, content) {
  const full = join(root, ...rel.split('/'));
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, typeof content === 'string' ? content : JSON.stringify(content, null, 2) + '\n');
}

export const TICKETS = [
  {
    id: 'F0-ALPHA-001',
    title: 'Alpha',
    orchestrator: 'claude',
    assigned_subagent: 'hud-frontend-builder',
    allowed_files: ['src/alpha/**'],
    read_context: ['PROJECT_CONSTITUTION.md'],
    acceptance_criteria: [
      { id: 'AC1', text: 'Primer criterio', verify: 'node -e 0' },
      { id: 'AC2', text: 'Segundo criterio' },
    ],
  },
  {
    id: 'F0-BETA-001',
    title: 'Beta (solapa con Alpha)',
    orchestrator: 'claude',
    assigned_subagent: 'hud-frontend-builder',
    allowed_files: ['src/alpha/beta/**'],
    acceptance_criteria: [{ id: 'AC1', text: 'x' }],
  },
  {
    id: 'F0-GAMMA-001',
    title: 'Gamma (depende de Alpha)',
    orchestrator: 'gemini',
    assigned_subagent: 'vektor-architect',
    allowed_files: ['docs/gamma/**'],
    depends_on: ['F0-ALPHA-001'],
    acceptance_criteria: [{ id: 'AC1', text: 'y' }],
  },
  {
    id: 'F0-DELTA-001',
    title: 'Delta',
    orchestrator: 'claude',
    assigned_subagent: 'workers-backend-builder',
    allowed_files: ['src/delta/**', 'supabase/migrations/**'],
    acceptance_criteria: [{ id: 'AC1', text: 'z' }],
  },
];

/** Diccionario de definiciones como el que devuelve loadDefinitions. */
export function defsOf(tickets = TICKETS) {
  return Object.fromEntries(
    tickets.map((t) => [t.id, { ...t, depends_on: t.depends_on ?? [], read_context: t.read_context ?? [] }]),
  );
}

export const BUS_GITIGNORE = [
  '.orchestrator/board.json',
  '.orchestrator/queue/',
  '.orchestrator/handoffs/',
  '.orchestrator/.local/',
  '',
].join('\n');

export function writeMachine(root, machineId, label = machineId) {
  write(root, '.orchestrator/.local/machine.json', { machine_id: machineId, label });
}

/**
 * Remoto bare SHA-256 con develop (definiciones de tickets, config y
 * .gitignore del bus) y `clones` clones con identidades de máquina distintas.
 * Con state (por defecto) el remoto ya tiene ops/state vacío, como tras
 * `npm run bus:init`: solo init crea la rama (F0-006b). state: false deja el
 * remoto sin ella.
 */
export function makeRepos({ clones = 2, tickets = TICKETS, config = {}, baseName, state = true } = {}) {
  let base = tempDir('vektor-bus-repo-');
  if (baseName) {
    // Carpeta con un nombre arbitrario (espacios, acentos) dentro de la temporal.
    base = join(base, baseName);
    mkdirSync(base, { recursive: true });
  }
  const remote = join(base, 'remote.git');
  git(base, 'init', '-q', '--bare', '--object-format=sha256', '--initial-branch=develop', remote);
  const seed = join(base, 'seed');
  git(base, 'init', '-q', '--object-format=sha256', '-b', 'develop', seed);
  git(seed, 'config', 'core.autocrlf', 'false');
  write(seed, '.gitignore', BUS_GITIGNORE);
  write(seed, '.orchestrator/contracts/tickets/F0.json', { schema_version: 1, tickets });
  write(seed, '.orchestrator/config.json', {
    schema_version: 1,
    state_branch: 'ops/state',
    remote: 'origin',
    max_hops: 3,
    max_gate_attempts: 3,
    lease_hours: 4,
    cas_max_retries: 5,
    allow_publish_without_gate: false,
    ...config,
  });
  write(seed, 'README.md', '# repo de prueba\n');
  git(seed, 'add', '-A');
  git(seed, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'init');
  git(seed, 'remote', 'add', 'origin', remote);
  git(seed, 'push', '-q', 'origin', 'develop');
  if (state) writeRawState(remote, validStateFiles(), { parent: null, message: 'bus: init ops/state' });
  const roots = [];
  const ids = [MACHINE_A, MACHINE_B, 'm_cccccccc', 'm_dddddddd'];
  for (let i = ids.length; i < clones; i++) ids.push(`m_${String(i).padStart(8, '0')}`);
  for (let i = 0; i < clones; i++) {
    const root = join(base, `clone${i}`);
    git(base, 'clone', '-q', '-c', 'core.autocrlf=false', remote, root);
    git(root, 'config', 'core.autocrlf', 'false');
    git(root, 'config', 'user.name', `persona${i}`);
    git(root, 'config', 'user.email', `persona${i}@example.invalid`);
    writeMachine(root, ids[i], `maquina-${i}`);
    roots.push(root);
  }
  return { base, remote, seed, roots };
}

/**
 * Copia los scripts del bus (sin pruebas ni compuerta real) y los esquemas a
 * `<dir>/.orchestrator/`. Con `gate` (código fuente de un módulo) instala esa
 * compuerta falsa como quality-gate.mjs. Devuelve las rutas de los scripts.
 * Así las pruebas no dependen de que quality-gate.mjs exista en el repo.
 */
export function copyBusTo(dir, { gate } = {}) {
  const scripts = join(dir, '.orchestrator', 'scripts');
  cpSync(SCRIPTS, scripts, {
    recursive: true,
    filter: (src) => !src.split(sep).includes('__tests__') && basename(src) !== 'quality-gate.mjs',
  });
  cpSync(join(SCRIPTS, '..', 'schemas'), join(dir, '.orchestrator', 'schemas'), { recursive: true });
  if (gate) writeFileSync(join(scripts, 'quality-gate.mjs'), gate);
  return { scripts, mcp: join(scripts, 'agent-bus-mcp.mjs'), bus: join(scripts, 'bus.mjs') };
}

/**
 * Código de una compuerta falsa: anota cada llamada (root, HEAD del árbol,
 * allowed_files de la definición) en `logFile` y falla si existe
 * <root>/GATE_FAIL.
 */
export function fakeGateSource(logFile) {
  return [
    "import { appendFileSync, existsSync } from 'node:fs';",
    "import { execFileSync } from 'node:child_process';",
    "import { join } from 'node:path';",
    'export async function runGate({ root, ticketId, def }) {',
    "  let head = null; try { head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); } catch {}",
    `  appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ root, head, ticketId, allowed_files: def?.allowed_files ?? null }) + '\\n');`,
    "  const fail = existsSync(join(root, 'GATE_FAIL'));",
    "  return { passed: !fail, report: fail ? 'compuerta falsa: GATE_FAIL presente' : 'compuerta falsa: ok' };",
    '}',
    '',
  ].join('\n');
}

/** Llamadas registradas por fakeGateSource. */
export function gateCalls(logFile) {
  try {
    return readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

/**
 * Escribe a mano un commit en refs/heads/<branch> del repo `repo` (normalmente el
 * remoto bare) con los archivos dados: { "ruta/con/barras": contenido | {content, mode} }.
 * Solo se parte por '/': un nombre con '\' o '..' llega tal cual al árbol.
 * Con parent: 'auto' usa la punta actual de la rama como padre.
 */
export function writeRawState(repo, files, { branch = 'ops/state', parent = 'auto', message = 'manual' } = {}) {
  const run = (args, input) => execFileSync('git', args, { cwd: repo, input, encoding: 'utf8', env: cleanEnv() }).trim();
  const root = { files: new Map(), dirs: new Map() };
  for (const [path, spec] of Object.entries(files)) {
    const parts = path.split('/');
    let node = root;
    for (const d of parts.slice(0, -1)) {
      if (!node.dirs.has(d)) node.dirs.set(d, { files: new Map(), dirs: new Map() });
      node = node.dirs.get(d);
    }
    const s = typeof spec === 'string' ? { content: spec } : spec;
    node.files.set(parts.at(-1), { mode: s.mode ?? '100644', sha: run(['hash-object', '-w', '--stdin'], s.content) });
  }
  const make = (node) => {
    const lines = [];
    for (const [name, sub] of node.dirs) lines.push(`040000 tree ${make(sub)}\t${name}`);
    for (const [name, f] of node.files) lines.push(`${f.mode} blob ${f.sha}\t${name}`);
    return run(['mktree', '-z'], lines.map((l) => l + '\0').join(''));
  };
  const tree = make(root);
  const args = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit-tree', tree, '-m', message];
  if (parent === 'auto') {
    try {
      args.push('-p', run(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]));
    } catch {
      /* rama nueva */
    }
  } else if (parent) args.push('-p', parent);
  const commit = run(args);
  run(['update-ref', `refs/heads/${branch}`, commit]);
  return commit;
}

/** Archivos de un estado válido mínimo (para combinarlos con writeRawState). */
export function validStateFiles(board = { schema_version: 1, tickets: {} }) {
  const j = (v) => JSON.stringify(v, null, 2) + '\n';
  return {
    'board.json': j(board),
    'queue/to-claude.json': j({ schema_version: 1, envelopes: [] }),
    'queue/to-gemini.json': j({ schema_version: 1, envelopes: [] }),
  };
}

/** HEAD, rama, índice y estado del árbol de trabajo: deben quedar intactos. */
export function repoSnapshot(root) {
  const gitDir = git(root, 'rev-parse', '--absolute-git-dir');
  let index = null;
  try {
    index = createHash('sha256').update(readFileSync(join(gitDir, 'index'))).digest('hex');
  } catch {
    index = null;
  }
  return {
    head: git(root, 'rev-parse', 'HEAD'),
    symbolic: git(root, 'symbolic-ref', '-q', 'HEAD'),
    status: git(root, 'status', '--porcelain'),
    index,
  };
}

if (import.meta.main) {
  after(cleanupTemps);
  test('fixture: remoto bare SHA-256 y dos clones con identidades distintas', () => {
    const { remote, roots } = makeRepos();
    assert.equal(git(remote, 'rev-parse', '--show-object-format'), 'sha256');
    for (const r of roots) {
      assert.equal(git(r, 'rev-parse', '--show-object-format'), 'sha256');
      assert.equal(git(r, 'rev-parse', 'HEAD').length, 64);
      assert.equal(repoSnapshot(r).status, '', 'la identidad de máquina está ignorada por git');
    }
    const ids = roots.map((r) => JSON.parse(readFileSync(join(r, '.orchestrator/.local/machine.json'), 'utf8')).machine_id);
    assert.notEqual(ids[0], ids[1]);
  });
}
