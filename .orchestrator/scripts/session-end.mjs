#!/usr/bin/env node
// session-end.mjs — `npm run session:end` (PLAN_MAESTRO 2.3; ticket F0-008).
// Deja la máquina lista para seguir en otra:
//
//   1. Revisa los worktrees de .claude/worktrees/ y cualquier otro árbol (el
//      checkout principal incluido) en una rama feat/*, arch/* o wt/*. Si alguno tiene cambios sin
//      confirmar, los lista y se detiene (exit 1) sin tocar nada más. Con --wip
//      crea en cada uno un commit "wip: <ticket>" (con los hooks de Git normales),
//      pero solo si core.hooksPath apunta a .githooks: el pre-commit del
//      guardrail frena secretos antes de que el commit llegue al remoto
//      público. Si no, se niega y pide npm run setup:machine.
//   2. Sube (sin forzar) las ramas locales feat/* y arch/* que tengan commits
//      que el remoto no tiene.
//   3. Libera en el tablero los arriendos de esta máquina en tickets
//      in_progress: quedan reanudables desde otra máquina (npm run ticket:resume).
//      Un ticket cuya rama no se pudo subir NO se libera (la otra máquina
//      partiría de un estado viejo). Si el tablero no registra la rama, se
//      deduce de la definición del ticket (loadTicketDefinitions del bus).
//
//   node .orchestrator/scripts/session-end.mjs [--wip] [--root <dir>]
//
// Códigos de salida: 0 todo hecho · 1 se detuvo o algo quedó pendiente (el
// informe dice qué) · 2 error de uso.

import { constants as fsConstants, accessSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

import { isMainModule, loadTicketDefinitions, pushBranch, runOp } from './bus.mjs';
import { PreconditionError, branchFor } from './lib/board.mjs';
import { GitError, isNetworkError, loadConfig, readState, runGit } from './lib/git-state.mjs';
import { loadMachine, mainCheckoutRoot } from './lib/machine.mjs';
import { findGitRoot, ticketFromBranch } from './lib/paths.mjs';
import { dirtyEntries, isInside, listWorktrees, worktreesBase } from './lib/session/worktree.mjs';

const NETWORK_TIMEOUT_MS = 90_000;
/**
 * git add y git commit de un commit wip. El commit ejecuta el pre-commit del
 * repo (guardrail sobre todo lo preparado, al que la compuerta da hasta 120 s):
 * con el límite local de 30 s de runGit, Git moría a mitad del hook (y en
 * Windows dejaba el hook huérfano) y session:end se detenía con un error.
 */
const WIP_COMMIT_TIMEOUT_MS = 10 * 60_000;

export function parseArgs(argv) {
  const out = { wip: false, root: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--wip') out.wip = true;
    else if (a === '--root') {
      if (i + 1 >= argv.length) throw new Error('--root necesita un valor');
      out.root = argv[++i];
    } else throw new Error(`opción desconocida: ${a}`);
  }
  return out;
}

function readRef(root, ref) {
  const r = runGit(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  return r.status === 0 ? r.stdout.toString('utf8').trim() : null;
}

function countAhead(root, from, to) {
  const r = runGit(root, ['rev-list', '--count', from ? `${from}..${to}` : to]);
  return r.status === 0 ? Number(r.stdout.toString('utf8').trim()) : NaN;
}

/** Valor efectivo de core.hooksPath en el árbol `dir` (o '' si no está definido). */
function hooksPathOf(dir) {
  const r = runGit(dir, ['config', '--get', 'core.hooksPath']);
  return r.status === 0 ? r.stdout.toString('utf8').trim() : '';
}

const samePath = (x, y) => (process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y);

/**
 * Por qué un commit en el árbol `dir` NO ejecutaría el pre-commit del repo, o
 * null si lo ejecutará: core.hooksPath debe apuntar a .githooks (relativo a la
 * raíz del árbol, como lo resuelve Git, o absoluto a la carpeta .githooks del
 * árbol o del checkout principal) y esa carpeta debe tener pre-commit (y, fuera
 * de Windows, ejecutable: Git ignora un hook sin permiso de ejecución). Sin el
 * archivo, Git no ejecuta nada y el commit no pasa el guardrail.
 */
export function repoHooksProblem(dir, main = dir) {
  const hp = hooksPathOf(dir);
  if (!hp) return 'core.hooksPath sin definir';
  const target = isAbsolute(hp) ? resolve(hp) : resolve(dir, hp);
  if (![resolve(dir, '.githooks'), resolve(main, '.githooks')].some((p) => samePath(target, p))) {
    return `core.hooksPath apunta a "${hp}"`;
  }
  const hook = join(target, 'pre-commit');
  try {
    if (!statSync(hook).isFile()) return `${hook} no es un archivo`;
    if (process.platform !== 'win32') accessSync(hook, fsConstants.X_OK);
  } catch (err) {
    return err?.code === 'EACCES' ? `${hook} no es ejecutable` : `falta ${hook} (la rama no tiene los hooks del repo: integra develop)`;
  }
  return null;
}

/** true si un commit en el árbol `dir` ejecutará el pre-commit del repo. */
export function repoHooksActive(dir, main = dir) {
  return repoHooksProblem(dir, main) === null;
}

/** Definiciones de tickets como las usa el bus (definitions_ref si está configurado); {} si no se pueden leer. */
function ticketDefs(root, config, say) {
  try {
    const info = loadTicketDefinitions(root, { config });
    if (info.warning) say(`  AVISO: ${info.warning}`);
    return info.defs;
  } catch (err) {
    say(`  AVISO: no se pudieron leer las definiciones de tickets (${String(err?.message ?? err).split('\n')[0]}); se supone la rama registrada en el tablero o feat/<ID>.`);
    return {};
  }
}

/**
 * Hace el trabajo y devuelve { code, lines }. No escribe en la consola.
 * opts: { root, wip }.
 */
export async function sessionEnd({ root: start, wip = false } = {}) {
  const lines = [];
  const say = (s) => lines.push(s);
  const gitRoot = findGitRoot(resolve(start ?? process.cwd()));
  if (!gitRoot) return { code: 2, lines: ['No estás dentro de un repositorio Git (usa --root).'] };
  const main = mainCheckoutRoot(gitRoot);
  const config = loadConfig(main);
  const remote = config.remote;
  const machine = loadMachine(main);
  let problems = 0;
  say(`Fin de sesión en la máquina ${machine.machine_id}.`);

  // 1) Worktrees con cambios sin confirmar.
  const base = worktreesBase(main);
  // Los de .claude/worktrees y cualquier otro árbol (también el checkout
  // principal) que esté en una rama de trabajo: su contenido sin confirmar no
  // viajaría con el push y el ticket quedaría liberado sin él. Un árbol en
  // develop o main no se toca (nunca recibe un commit wip).
  const workBranch = (b) => /^(feat|arch|wt)\//.test(b ?? '');
  const wts = listWorktrees(main).filter((w) => !w.bare && !w.prunable && (isInside(base, w.path) || workBranch(w.branch)));
  const dirty = [];
  for (const w of wts) {
    const entries = dirtyEntries(w.path);
    if (entries.length) dirty.push({ ...w, entries });
  }
  const blockedBranches = new Set();
  if (dirty.length && !wip) {
    say('');
    say(`DETENIDO: ${dirty.length} worktree(s) con cambios sin confirmar:`);
    for (const d of dirty) {
      say(`  - ${d.path} (${d.branch ?? 'HEAD desacoplado'}): ${d.entries.length} cambio(s)`);
      for (const e of d.entries.slice(0, 5)) say(`      ${e}`);
      if (d.entries.length > 5) say(`      … y ${d.entries.length - 5} más`);
    }
    say('Confirma o descarta esos cambios, o vuelve a ejecutar con --wip para crear un commit "wip: <ticket>" en cada uno.');
    say('No se ha subido ni liberado nada.');
    return { code: 1, lines };
  }
  if (dirty.length) {
    // Los commits wip se suben al remoto (público): solo se crean si el
    // pre-commit del repo (que pasa el guardrail y frena secretos) va a correr.
    const unhooked = dirty.filter((d) => d.branch).map((d) => ({ ...d, problem: repoHooksProblem(d.path, main) })).filter((d) => d.problem);
    if (unhooked.length) {
      say('');
      say('DETENIDO: --wip necesita los hooks de Git del repo (core.hooksPath = .githooks y su pre-commit); sin ellos el pre-commit del guardrail no revisa el commit wip antes de subirlo al remoto público.');
      for (const d of unhooked) say(`  - ${d.path} (${d.branch}): ${d.problem}`);
      say('Ejecuta npm run setup:machine (configura core.hooksPath); si falta .githooks/pre-commit, integra develop en la rama. Luego vuelve a lanzar npm run session:end -- --wip.');
      say('No se ha creado ningún commit ni se ha subido o liberado nada.');
      return { code: 1, lines };
    }
    say('');
    say('Commits wip:');
    for (const d of dirty) {
      if (!d.branch) {
        say(`  - ${d.path}: HEAD desacoplado; confírmalo a mano en una rama (no se crea un commit que se perdería).`);
        problems++;
        continue;
      }
      const ticket = ticketFromBranch(d.branch) ?? d.branch;
      let commit;
      try {
        const add = runGit(d.path, ['add', '-A'], { timeout: WIP_COMMIT_TIMEOUT_MS });
        commit = add.status === 0 ? runGit(d.path, ['commit', '-q', '-m', `wip: ${ticket}`], { timeout: WIP_COMMIT_TIMEOUT_MS }) : add;
      } catch (err) {
        // Tiempo agotado o git ausente: ese árbol queda sin commit (y su ticket sin liberar).
        commit = { status: -1, stderr: String(err?.message ?? err), stdout: Buffer.alloc(0) };
      }
      if (commit.status !== 0) {
        say(`  - ${d.branch}: no se pudo crear el commit wip: ${(commit.stderr || commit.stdout.toString('utf8')).trim().split('\n').slice(0, 4).join(' | ')}`);
        blockedBranches.add(d.branch);
        problems++;
      } else {
        say(`  - ${d.branch}: commit "wip: ${ticket}" creado.`);
      }
    }
  }

  // 2) Subir ramas feat/* y arch/* con commits sin publicar.
  say('');
  say('Ramas:');
  let offline = false;
  try {
    const f = runGit(
      main,
      [
        'fetch', '--no-tags', '--no-write-fetch-head', '--quiet', remote,
        `+refs/heads/develop:refs/remotes/${remote}/develop`,
        `+refs/heads/feat/*:refs/remotes/${remote}/feat/*`,
        `+refs/heads/arch/*:refs/remotes/${remote}/arch/*`,
      ],
      { timeout: NETWORK_TIMEOUT_MS },
    );
    if (f.status !== 0) {
      offline = isNetworkError(f.stderr);
      if (!offline) say(`  AVISO: git fetch falló: ${f.stderr.trim().split('\n')[0]}; se compara con los últimos refs conocidos.`);
    }
  } catch (err) {
    offline = err instanceof GitError && err.offline;
    if (!offline) throw err;
  }
  if (offline) {
    say(`  Sin conexión con "${remote}": no se puede subir nada ni liberar arriendos. Vuelve a ejecutar npm run session:end con red.`);
    return { code: 1, lines };
  }
  const refs = runGit(main, ['for-each-ref', '--format=%(refname:short)%09%(objectname)', 'refs/heads/feat', 'refs/heads/arch']);
  const branches = refs.stdout
    .toString('utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [name, sha] = l.split('\t');
      return { name, sha };
    });
  const failedPush = new Set(blockedBranches);
  const devRef = readRef(main, `refs/remotes/${remote}/develop`) ? `refs/remotes/${remote}/develop` : null;
  let pushed = 0;
  for (const b of branches) {
    const remoteRef = `refs/remotes/${remote}/${b.name}`;
    const known = readRef(main, remoteRef);
    const ahead = countAhead(main, known ? remoteRef : devRef, b.name);
    if (ahead === 0) continue;
    if (!ticketFromBranch(b.name)) {
      say(`  - ${b.name}: no es una rama de ticket (feat/<ID> o arch/<ID>); no se sube.`);
      continue;
    }
    try {
      pushBranch(main, config, { commit: b.sha, ref: b.name });
      pushed++;
      say(`  - ${b.name}: subida (${Number.isNaN(ahead) ? '?' : ahead} commit(s) nuevos).`);
    } catch (err) {
      failedPush.add(b.name);
      problems++;
      const msg = err instanceof GitError || err instanceof PreconditionError ? err.message.split('\n')[0] : String(err?.message ?? err);
      say(`  - ${b.name}: NO se pudo subir: ${msg}`);
    }
  }
  if (!pushed && failedPush.size === 0) say('  Nada que subir: todas las ramas de ticket están publicadas.');
  const wtLocal = listWorktrees(main).filter((w) => w.branch?.startsWith('wt/'));
  for (const w of wtLocal) {
    const ahead = devRef ? countAhead(main, devRef, w.branch) : NaN;
    if (ahead > 0) say(`  - AVISO: ${w.branch} (${w.path}) tiene ${ahead} commit(s) que solo existen en esta máquina (las ramas wt/* las sube publish_handoff).`);
  }

  // 3) Liberar arriendos de esta máquina en tickets in_progress.
  say('');
  say('Arriendos:');
  const known = readState(main, { config });
  const tickets = Object.entries(known.state.board.tickets).filter(([, t]) => t.lease?.machine_id === machine.machine_id);
  let released = 0;
  let defs = null;
  for (const [id, t] of tickets.sort(([a], [b]) => a.localeCompare(b))) {
    if (t.status !== 'in_progress') {
      say(`  - ${id} [${t.status}]: sigue con el arriendo de esta máquina (solo se liberan los in_progress).`);
      continue;
    }
    // Un estado sin rama registrada: la rama sale de la definición (arch/<ID>
    // para los tickets de Gemini), leída como la lee el bus.
    if (!t.branch && defs === null) defs = ticketDefs(main, config, say);
    const branch = t.branch ?? (defs?.[id] ? branchFor(defs[id]) : `feat/${id}`);
    if (failedPush.has(branch)) {
      say(`  - ${id}: NO se libera porque su rama ${branch} no está subida.`);
      problems++;
      continue;
    }
    try {
      await runOp(main, 'release', { ticket_id: id, reason: 'Fin de sesión en esta máquina (session:end): reanudable desde otra.' }, { actor: 'human' });
      released++;
      say(`  - ${id}: arriendo liberado; reanudable con npm run ticket:resume ${id}.`);
    } catch (err) {
      problems++;
      say(`  - ${id}: NO se pudo liberar: ${err.message.split('\n')[0]}`);
    }
  }
  if (!tickets.length) say('  Esta máquina no tiene arriendos en el tablero.');
  else if (!released && !problems) say('  Nada que liberar.');

  say('');
  say(problems ? `Terminado con ${problems} problema(s): revisa las líneas marcadas con NO.` : 'Listo: puedes seguir en otra máquina (npm run session:start allí).');
  return { code: problems ? 1 : 0, lines };
}

async function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`Error de uso: ${err.message}\nUso: npm run session:end [-- --wip] [--root <dir>]\n`);
    return 2;
  }
  try {
    const { code, lines } = await sessionEnd(opts);
    await new Promise((done) => process.stdout.write(lines.join('\n') + '\n', done));
    return code;
  } catch (err) {
    process.stderr.write(`session:end se detuvo por un error: ${err?.message ?? err}\n`);
    return 1;
  }
}

if (isMainModule(import.meta)) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
