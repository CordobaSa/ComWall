#!/usr/bin/env node
// git-hook.mjs — lógica de los hooks de Git del repo (PLAN_MAESTRO 2.8 y 3.6, ticket F0-010).
//
// Los archivos de .githooks/ son shims sh de una línea que delegan aquí:
//   exec node .orchestrator/scripts/git-hook.mjs <hook> "$@"
// Git ejecuta los hooks con el directorio de trabajo en la raíz del árbol
// (checkout o worktree), así que la ruta relativa del shim siempre resuelve.
//
//   pre-commit  guard-vektor-rules --audit --staged (contenido realmente
//               preparado) y, si el commit toca .agents/skills o
//               .claude/skills, sync-skills --check sobre lo preparado (el
//               índice, no el disco). Bloquea si algo falla.
//   pre-push    lee las líneas "<ref local> <oid local> <ref remota> <oid remota>"
//               de stdin y rechaza solo: pushes a refs/heads/main (main solo
//               por PR) y borrados de ramas protegidas (main, develop), sin
//               distinguir mayúsculas. Si stdin no se puede leer, bloquea. El
//               resto (ops/state, feat/*, arch/*, develop...) pasa sin coste.
//   post-merge  sync-skills (nunca falla: post-merge no puede deshacer el merge).
//
// Node puro, sin node_modules. El arranque no importa nada pesado: pre-push
// (que el bus dispara en cada escritura de ops/state) solo lee stdin.
// Los mensajes van a stderr. Las variables de Git del hook (GIT_INDEX_FILE...)
// se heredan a propósito: el guard debe auditar el índice que Git va a usar.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPTS, '..', '..');

export const PROTECTED_FROM_PUSH = ['refs/heads/main'];
export const PROTECTED_FROM_DELETE = ['refs/heads/main', 'refs/heads/develop'];
const SKILL_PATHS = ['.agents/skills/', '.claude/skills/'];

let err = (s) => process.stderr.write(s.endsWith('\n') ? s : s + '\n');

// ---------------------------------------------------------------------------
// pre-push

// Las ramas protegidas se comparan sin distinguir mayúsculas: en un remoto
// sobre un sistema de archivos que no las distingue (Windows, macOS) "MAIN" y
// "main" son el mismo archivo de ref, y en cualquier remoto una rama "MAIN"
// solo sirve para confundir. Ninguna rama legítima se llama así.
const isProtected = (list, ref) => list.some((p) => p.toLowerCase() === String(ref).toLowerCase());

/**
 * Evalúa las líneas de stdin de pre-push. Devuelve la lista de rechazos
 * (vacía = se permite). Un oid de ceros (40 o 64) o "(delete)" es un borrado.
 */
export function checkPushLines(text) {
  const problems = [];
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [localRef, localOid, remoteRef] = line.trim().split(/\s+/);
    if (!remoteRef) continue;
    const deletion = localRef === '(delete)' || /^0+$/.test(localOid ?? '');
    if (deletion && isProtected(PROTECTED_FROM_DELETE, remoteRef)) {
      problems.push(`Borrar ${remoteRef.replace(/^refs\/heads\//, '')} está prohibido: es una rama protegida.`);
    } else if (isProtected(PROTECTED_FROM_PUSH, remoteRef)) {
      problems.push('Push directo a main rechazado: main solo recibe cambios por PR de release desde develop.');
    }
  }
  return problems;
}

function readStdin() {
  return readFileSync(0, 'utf8');
}

function prePush(args, readInput = readStdin) {
  let text;
  try {
    text = readInput();
  } catch (e) {
    // Sin la lista de refs no se puede saber si el push va a main: se bloquea.
    err(`[pre-push] Rechazado: no se pudo leer la lista de refs que Git pasa al hook (${e?.code ?? e?.message ?? e}).`);
    return 1;
  }
  const problems = checkPushLines(text);
  if (!problems.length) return 0;
  err(`[pre-push] Rechazado (remoto ${args[0] ?? '?'}):`);
  for (const p of problems) err(`  - ${p}`);
  return 1;
}

// ---------------------------------------------------------------------------
// pre-commit

// --no-renames: con la detección de renombrados (activa por defecto en git
// diff) un "git mv" de .agents/skills/x a otra carpeta solo mostraría la ruta
// nueva y el commit se saltaría la comprobación del espejo. Sin filtro de
// tipo, para ver también cambios de tipo (archivo <-> enlace).
function stagedNames(root) {
  const r = spawnSync('git', ['diff', '--cached', '--name-only', '--no-renames', '-z'], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error || r.status !== 0) throw new Error(`git diff --cached falló: ${(r.stderr || r.error?.message || '').trim()}`);
  return r.stdout.split('\0').filter(Boolean);
}

function forward(r) {
  for (const s of [r.stdout, r.stderr]) if (s && s.trim()) err(s.trimEnd());
}

async function preCommit(root) {
  let failed = false;
  // 1) Guardrail sobre el contenido preparado.
  const guard = join(root, '.orchestrator', 'scripts', 'guard-vektor-rules.mjs');
  if (!existsSync(guard)) {
    err(`[pre-commit] Falta ${guard}: no se puede auditar el commit.`);
    return 1;
  }
  const g = spawnSync(process.execPath, [guard, '--audit', '--staged', '--root', root], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (g.error || g.status !== 0) {
    forward(g);
    err(g.status === 1
      ? '[pre-commit] El guardrail encontró violaciones en lo que vas a confirmar (arriba). Corrígelas y vuelve a hacer git add.'
      : `[pre-commit] El guardrail no pudo auditar el commit (código ${g.status ?? g.error?.message}).`);
    failed = true;
  }

  // 2) Espejo de skills, solo si el commit lo toca. Se comprueba lo que va en
  // el commit (el índice), no el disco: con el espejo regenerado en disco
  // pero sin añadir, o editado a mano en el índice y restaurado en disco, el
  // disco cuadra y el commit no.
  const names = stagedNames(root);
  if (names.some((n) => SKILL_PATHS.some((p) => n.startsWith(p)))) {
    const { run } = await import('./sync-skills.mjs');
    const lines = [];
    const out = { log: (...a) => lines.push(a.join(' ')), warn: (...a) => lines.push(a.join(' ')), error: (...a) => lines.push(a.join(' ')) };
    const code = withStagedSkills(root, (dir) => {
      const c = run(['--check', '--root', dir], out);
      for (let i = 0; i < lines.length; i++) lines[i] = lines[i].split(dir).join('<preparado>');
      return c;
    });
    if (code !== 0) {
      for (const l of lines) err(l);
      err('[pre-commit] El commit toca skills y .claude/skills no coincide con .agents/skills en lo preparado para el commit. Edita .agents/skills/, ejecuta npm run skills:sync y añade el espejo al commit (git add .agents/skills .claude/skills).');
      failed = true;
    }
  }
  return failed ? 1 : 0;
}

function gitRun(root, args, input) {
  const r = spawnSync('git', args, {
    cwd: root,
    input,
    encoding: 'utf8',
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error || r.status !== 0) throw new Error(`git ${args[0]} falló: ${(r.stderr || r.error?.message || '').trim()}`);
  return r.stdout;
}

/**
 * Extrae del índice (el de GIT_INDEX_FILE si Git lo fija, como en commit -a)
 * las carpetas de skills a una carpeta temporal y llama a fn(carpeta).
 * La carpeta temporal es propia y se borra al terminar.
 */
function withStagedSkills(root, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'vektor-precommit-'));
  try {
    const list = gitRun(root, ['ls-files', '--cached', '-z', '--', ...SKILL_PATHS.map((p) => p.replace(/\/$/, ''))]);
    if (list) gitRun(root, ['checkout-index', '-z', '--stdin', `--prefix=${dir.replace(/\\/g, '/')}/`], list);
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

// ---------------------------------------------------------------------------
// post-merge

async function postMerge(root) {
  try {
    const { run } = await import('./sync-skills.mjs');
    const lines = [];
    const out = { log: (...a) => lines.push(a.join(' ')), warn: (...a) => lines.push(a.join(' ')), error: (...a) => lines.push(a.join(' ')) };
    const code = run(['--root', root], out);
    for (const l of lines) err(l);
    if (code !== 0) err('[post-merge] No se pudo sincronizar el espejo de skills; ejecuta npm run skills:sync.');
  } catch (e) {
    err(`[post-merge] Aviso: sync-skills falló (${e?.message ?? e}); ejecuta npm run skills:sync.`);
  }
  return 0;
}

// ---------------------------------------------------------------------------

export async function main(argv, { root = REPO_ROOT, readInput, stderr } = {}) {
  const prevErr = err;
  if (stderr) err = (s) => stderr(s.endsWith('\n') ? s : s + '\n');
  try {
    return await dispatch(argv, { root, readInput });
  } finally {
    err = prevErr;
  }
}

async function dispatch(argv, { root, readInput }) {
  const [hook, ...args] = argv;
  try {
    switch (hook) {
      case 'pre-push':
        return prePush(args, readInput);
      case 'pre-commit':
        return await preCommit(root);
      case 'post-merge':
        return await postMerge(root);
      default:
        err(`[git-hook] Hook desconocido: ${JSON.stringify(hook)} (admitidos: pre-commit, pre-push, post-merge).`);
        return 1;
    }
  } catch (e) {
    if (hook === 'post-merge') return 0;
    err(`[${hook}] Error interno: ${e?.message ?? e}. Se bloquea por seguridad; si es un fallo del script, avisa a una persona.`);
    return 1;
  }
}

const isMain = (() => {
  if (typeof import.meta.main === 'boolean') return import.meta.main;
  try {
    return !!process.argv[1] && resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();
  } catch {
    return false;
  }
})();

if (isMain) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
