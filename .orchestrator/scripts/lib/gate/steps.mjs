// Pasos de la compuerta de calidad. Cada paso devuelve
//   { key, title, status: 'ok' | 'fail' | 'skip', detail, fix?, output?, ms }
// y nunca lanza: un error inesperado se convierte en 'fail' con su motivo.
//
// Escrituras: solo node_modules/ de la raíz evaluada (npm ci y el hash del
// lockfile). Git, además, actualiza refs/remotes/<remoto>/develop al hacer
// fetch (en la carpeta git común), igual que haría cualquier `git fetch`.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { GitError, isNetworkError, runGit } from '../git-state.mjs';
import { matchesAny } from '../glob.mjs';
import { CommandError, resolveVerify } from './command.mjs';
import { childEnv, resolveNpm, runProcess } from './proc.mjs';

export const GUARD_SCRIPT = fileURLToPath(new URL('../../guard-vektor-rules.mjs', import.meta.url));
export const LOCK_HASH_FILE = '.vektor-lock-hash';

export const DEFAULT_TIMEOUTS = Object.freeze({
  git: 30_000,
  fetch: 60_000,
  guard: 120_000,
  deps: 15 * 60_000,
  typecheck: 10 * 60_000,
  lint: 10 * 60_000,
  test: 20 * 60_000,
  verify: 10 * 60_000,
});

const MAX_LISTED = 40;

function listLines(items, max = MAX_LISTED) {
  const shown = items.slice(0, max).map((x) => `  - ${x}`);
  if (items.length > max) shown.push(`  … y ${items.length - max} más`);
  return shown.join('\n');
}

function gitText(root, args, timeout) {
  const r = runGit(root, args, { timeout });
  return { ok: r.status === 0, out: r.stdout.toString('utf8'), err: r.stderr.trim() };
}

function readRef(root, ref, timeout) {
  const r = gitText(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], timeout);
  return r.ok ? r.out.trim() : null;
}

const short = (sha) => (sha ? sha.slice(0, 12) : '(ninguno)');

function failFrom(key, title, err, started) {
  return { key, title, status: 'fail', detail: `error inesperado: ${err?.message ?? err}`, ms: Date.now() - started };
}

// ---------------------------------------------------------------------------
// (a) Árbol limpio

export function stepCleanTree(ctx) {
  const key = 'a';
  const title = 'Árbol de trabajo limpio';
  const started = Date.now();
  try {
    const r = gitText(ctx.root, ['-c', 'core.quotepath=off', 'status', '--porcelain=v1', '--untracked-files=all'], ctx.timeouts.git);
    if (!r.ok) return { key, title, status: 'fail', detail: `git status falló: ${r.err}`, ms: Date.now() - started };
    const lines = r.out.split('\n').map((l) => l.replace(/\r$/, '')).filter(Boolean);
    // git status no compara los archivos marcados assume-unchanged o
    // skip-worktree: el disco podría no ser HEAD sin que nada lo muestre, y el
    // guard, las pruebas y los verify leen el disco. Se tratan como sucios.
    // ls-files -v: letra minúscula = assume-unchanged; "S" = skip-worktree.
    const hidden = [];
    const v = runGit(ctx.root, ['-c', 'core.quotepath=off', 'ls-files', '-v', '-z'], { timeout: ctx.timeouts.git });
    if (v.status !== 0) return { key, title, status: 'fail', detail: `git ls-files falló: ${v.stderr.trim()}`, ms: Date.now() - started };
    for (const entry of v.stdout.toString('utf8').split('\0')) {
      const tag = entry.slice(0, 1);
      if (entry.length < 3 || entry[1] !== ' ') continue;
      if (tag === 'S') hidden.push(`skip-worktree ${entry.slice(2)}`);
      else if (/[a-z]/.test(tag)) hidden.push(`assume-unchanged ${entry.slice(2)}`);
    }
    if (!lines.length && !hidden.length) {
      return { key, title, status: 'ok', detail: 'sin cambios sin confirmar ni archivos nuevos sin seguimiento', ms: Date.now() - started };
    }
    const all = [...lines, ...hidden];
    return {
      key,
      title,
      status: 'fail',
      detail:
        `${lines.length} cambio(s) sin confirmar o archivo(s) sin seguimiento` +
        (hidden.length ? ` y ${hidden.length} archivo(s) que git status no compara (assume-unchanged o skip-worktree)` : '') +
        '; publish sube HEAD, no el árbol de trabajo',
      inline: listLines(all),
      fix:
        'Confirma lo que forma parte del ticket (git add <archivos> y git commit) y deshaz o mueve fuera del repo el resto. Los archivos generados que no se versionan deben estar en .gitignore.' +
        (hidden.length ? ' Para los marcados: git update-index --no-assume-unchanged --no-skip-worktree -- <archivo>, y revisa después git status.' : ''),
      ms: Date.now() - started,
    };
  } catch (err) {
    return failFrom(key, title, err, started);
  }
}

// ---------------------------------------------------------------------------
// (b) Archivos cambiados respecto a develop

export function stepChangedFiles(ctx) {
  const key = 'b';
  const title = 'Archivos cambiados respecto a develop';
  const started = Date.now();
  const remote = ctx.config.remote;
  const baseRef = `refs/remotes/${remote}/develop`;
  try {
    const notes = [];
    if (ctx.fetch !== false) {
      let fr;
      try {
        fr = runGit(ctx.root, ['fetch', '--no-tags', '--no-write-fetch-head', '--quiet', remote, `+refs/heads/develop:${baseRef}`], {
          timeout: ctx.timeouts.fetch,
        });
      } catch (err) {
        fr = { status: 1, stderr: err instanceof GitError ? `${err.message} could not read from remote repository` : String(err) };
      }
      if (fr.status !== 0) {
        if (isNetworkError(fr.stderr) || /superó el tiempo/.test(fr.stderr)) notes.push(`sin red: se usa el último ${remote}/develop conocido`);
        else if (/couldn't find remote ref|could not find remote ref/i.test(fr.stderr)) notes.push(`la rama develop no existe en ${remote}; se usa el último ${remote}/develop conocido`);
        else notes.push(`git fetch de develop falló (${fr.stderr.trim().split('\n')[0]}); se usa el último ${remote}/develop conocido`);
      }
    } else {
      notes.push(`sin fetch (opción fetch: false): último ${remote}/develop conocido`);
    }
    const head = readRef(ctx.root, 'HEAD', ctx.timeouts.git);
    if (!head) {
      return { key, title, status: 'fail', detail: 'no hay ningún commit en HEAD', fix: 'Confirma tus cambios (git commit) antes de pasar la compuerta.', ms: Date.now() - started };
    }
    const base = readRef(ctx.root, baseRef, ctx.timeouts.git);
    if (!base) {
      return {
        key,
        title,
        status: 'fail',
        detail: `no se conoce ${remote}/develop en este repositorio${notes.length ? ` (${notes.join('; ')})` : ''}`,
        fix: `Conéctate y ejecuta git fetch ${remote} develop; la compuerta compara tu rama con develop.`,
        ms: Date.now() - started,
      };
    }
    const mb = gitText(ctx.root, ['merge-base', base, head], ctx.timeouts.git);
    if (!mb.ok || !mb.out.trim()) {
      return {
        key,
        title,
        status: 'fail',
        detail: `HEAD no comparte historia con ${remote}/develop`,
        fix: `Crea la rama del ticket desde ${remote}/develop (git switch -c feat/<ID> ${remote}/develop) y lleva allí tus commits.`,
        ms: Date.now() - started,
      };
    }
    const mergeBase = mb.out.trim();
    const d = runGit(ctx.root, ['-c', 'core.quotepath=off', 'diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', mergeBase, head], {
      timeout: ctx.timeouts.git,
    });
    if (d.status !== 0) return { key, title, status: 'fail', detail: `git diff falló: ${d.stderr.trim()}`, ms: Date.now() - started };
    const files = d.stdout.toString('utf8').split('\0').filter(Boolean);
    ctx.head = head;
    ctx.base = base;
    ctx.mergeBase = mergeBase;
    ctx.changed = files;
    const where = `${files.length} archivo(s) entre merge-base ${short(mergeBase)} y HEAD ${short(head)} (${remote}/develop ${short(base)})`;
    return {
      key,
      title,
      status: 'ok',
      detail: [where, ...notes].join('; ') + (files.length ? '' : '; AVISO: la rama no cambia nada respecto a develop'),
      ms: Date.now() - started,
    };
  } catch (err) {
    return failFrom(key, title, err, started);
  }
}

// ---------------------------------------------------------------------------
// (c) Dentro de allowed_files

export function stepAllowedFiles(ctx) {
  const key = 'c';
  const title = 'Todos los archivos dentro de allowed_files';
  const started = Date.now();
  const allowed = ctx.def?.allowed_files ?? [];
  if (!allowed.length) {
    return { key, title, status: 'fail', detail: 'la definición del ticket no tiene allowed_files', fix: 'Devuelve el ticket al arquitecto: sin allowed_files no se puede entregar nada.', ms: 0 };
  }
  const outside = ctx.changed.filter((f) => !matchesAny(f, allowed));
  if (!outside.length) {
    return { key, title, status: 'ok', detail: `${ctx.changed.length} archivo(s), todos dentro de: ${allowed.join(', ')}`, ms: Date.now() - started };
  }
  return {
    key,
    title,
    status: 'fail',
    detail: `${outside.length} archivo(s) fuera de los allowed_files del ticket`,
    inline: listLines(outside) + `\n  allowed_files del ticket: ${allowed.join(', ')}`,
    fix:
      `Devuelve cada archivo a su estado de develop y confirma: git restore --source=${short(ctx.mergeBase)} --staged --worktree -- <archivo> ` +
      '(si el archivo es nuevo, eso lo borra), y después git commit. Si de verdad el ticket necesita tocarlo, no lo improvises: devuelve el ticket al arquitecto con el motivo.',
    ms: Date.now() - started,
  };
}

// ---------------------------------------------------------------------------
// (d) Guardrail sobre los archivos cambiados

/** Reparte la lista en lotes para no superar el límite de línea de órdenes de Windows (~32 KB). */
function batches(files, maxChars = 24_000) {
  const out = [];
  let cur = [];
  let len = 0;
  for (const f of files) {
    if (cur.length && len + f.length + 5 > maxChars) {
      out.push(cur);
      cur = [];
      len = 0;
    }
    cur.push(f);
    len += f.length + 5; // "./", comillas y espacio
  }
  if (cur.length) out.push(cur);
  return out;
}

export async function stepGuard(ctx) {
  const key = 'd';
  const title = 'Guardrail (guard-vektor-rules --audit)';
  const started = Date.now();
  try {
    const present = ctx.changed.filter((f) => existsSync(join(ctx.root, ...f.split('/'))));
    if (!present.length) return { key, title, status: 'skip', detail: 'no hay archivos cambiados que existan en HEAD (solo borrados o ninguno)', ms: 0 };
    const outputs = [];
    let worst = 0;
    for (const group of batches(present)) {
      // El guard es el del checkout de esta compuerta (código de confianza), no el de la rama evaluada.
      // Cada ruta va con "./" delante: un archivo de la raíz llamado como una
      // opción del guard (--audit, --root, --config) se leería como opción y
      // dejaría archivos sin auditar. El guard resuelve "./x" contra su cwd (root).
      const r = await runProcess(process.execPath, [ctx.guardScript, '--audit', '--root', ctx.root, '--files', ...group.map((f) => `./${f}`)], {
        cwd: ctx.root,
        env: ctx.env,
        timeoutMs: ctx.timeouts.guard,
      });
      if (r.error || r.timedOut) {
        return {
          key,
          title,
          status: 'fail',
          detail: r.timedOut ? `el guardrail superó el tiempo límite (${ctx.timeouts.guard} ms)` : `no se pudo ejecutar el guardrail: ${r.error.message}`,
          ms: Date.now() - started,
        };
      }
      worst = Math.max(worst, r.code ?? 2);
      const text = `${r.stdout}${r.stderr}`.trim();
      if (text) outputs.push(text);
    }
    if (worst === 0) return { key, title, status: 'ok', detail: `${present.length} archivo(s) sin violaciones`, ms: Date.now() - started };
    return {
      key,
      title,
      status: 'fail',
      detail: worst === 1 ? 'el guardrail encontró violaciones de las reglas del proyecto' : `el guardrail no pudo auditar (código ${worst})`,
      output: outputs.join('\n'),
      fix: 'Corrige cada línea "ruta:línea Rn mensaje" siguiendo su indicación (las reglas están en PROJECT_CONSTITUTION.md y PLAN_MAESTRO 3.6) y confirma.',
      ms: Date.now() - started,
    };
  } catch (err) {
    return failFrom(key, title, err, started);
  }
}

// ---------------------------------------------------------------------------
// (e) Dependencias

export function lockHash(root) {
  return createHash('sha256').update(readFileSync(join(root, 'package-lock.json'))).digest('hex');
}

export async function stepDependencies(ctx) {
  const key = 'e';
  const title = 'Dependencias (npm ci)';
  const started = Date.now();
  try {
    const lock = join(ctx.root, 'package-lock.json');
    if (!existsSync(lock)) {
      return { key, title, status: 'skip', detail: existsSync(join(ctx.root, 'package.json')) ? 'no hay package-lock.json' : 'no hay package.json ni package-lock.json', ms: 0 };
    }
    const hash = lockHash(ctx.root);
    const nm = join(ctx.root, 'node_modules');
    const hashFile = join(nm, LOCK_HASH_FILE);
    let stored = null;
    try {
      stored = readFileSync(hashFile, 'utf8').trim();
    } catch {
      stored = null;
    }
    if (existsSync(nm) && stored === hash) {
      return { key, title, status: 'ok', detail: 'node_modules al día con package-lock.json (no hace falta npm ci)', ms: Date.now() - started };
    }
    const why = !existsSync(nm) ? 'falta node_modules' : stored ? 'cambió package-lock.json' : 'node_modules sin hash del lockfile';
    const npm = resolveNpm('npm', ctx.env ?? process.env);
    if (!npm) {
      return {
        key,
        title,
        status: 'fail',
        detail: `${why}, pero no se encontró npm-cli.js junto a node`,
        fix: 'Reinstala Node con npm incluido (npm-cli.js debe estar en node_modules/npm/bin junto al ejecutable de node).',
        ms: Date.now() - started,
      };
    }
    const r = await runProcess(npm.file, [...npm.args, 'ci', '--prefer-offline', '--no-audit', '--no-fund'], {
      cwd: ctx.root,
      env: ctx.env,
      timeoutMs: ctx.timeouts.deps,
    });
    if (r.error || r.timedOut || r.code !== 0) {
      return {
        key,
        title,
        status: 'fail',
        detail: r.timedOut
          ? `npm ci superó el tiempo límite (${ctx.timeouts.deps} ms)`
          : r.error
            ? `no se pudo ejecutar npm: ${r.error.message}`
            : `npm ci falló (código ${r.code}) — motivo: ${why}`,
        output: `${r.stdout}\n${r.stderr}`.trim(),
        fix: 'Comprueba que package-lock.json está al día con package.json (npm install en tu checkout y confirma el lockfile) y que hay conexión o caché de npm.',
        ms: Date.now() - started,
      };
    }
    mkdirSync(nm, { recursive: true }); // sin dependencias, npm ci no crea node_modules
    writeFileSync(hashFile, hash + '\n', 'utf8');
    return { key, title, status: 'ok', detail: `npm ci --prefer-offline ejecutado (${why})`, ms: Date.now() - started };
  } catch (err) {
    return failFrom(key, title, err, started);
  }
}

// ---------------------------------------------------------------------------
// (f) Scripts npm typecheck, lint y test

export const NPM_SCRIPTS = ['typecheck', 'lint', 'test'];

export async function stepNpmScript(ctx, name) {
  const key = `f:${name}`;
  const title = `npm run ${name}`;
  const started = Date.now();
  try {
    let pkg = null;
    try {
      pkg = JSON.parse(readFileSync(join(ctx.root, 'package.json'), 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return { key, title, status: 'skip', detail: 'omitido (no hay package.json)', ms: 0 };
      return { key, title, status: 'fail', detail: `package.json no es JSON válido: ${err.message}`, ms: 0 };
    }
    if (typeof pkg?.scripts?.[name] !== 'string') return { key, title, status: 'skip', detail: 'omitido (no definido todavía)', ms: 0 };
    const npm = resolveNpm('npm', ctx.env ?? process.env);
    if (!npm) return { key, title, status: 'fail', detail: 'no se encontró npm-cli.js junto a node', ms: 0 };
    const timeout = ctx.timeouts[name] ?? ctx.timeouts.test;
    const r = await runProcess(npm.file, [...npm.args, 'run', name, '--silent'], { cwd: ctx.root, env: ctx.env, timeoutMs: timeout });
    if (!r.error && !r.timedOut && r.code === 0) return { key, title, status: 'ok', detail: `pasa (${(r.ms / 1000).toFixed(1)} s)`, ms: Date.now() - started };
    return {
      key,
      title,
      status: 'fail',
      detail: r.timedOut ? `superó el tiempo límite (${timeout} ms)` : r.error ? `no se pudo ejecutar: ${r.error.message}` : `falla (código ${r.code})`,
      output: `${r.stdout}\n${r.stderr}`.trim(),
      fix: `Reprodúcelo con "npm run ${name}" en la raíz del worktree, corrige y confirma.`,
      ms: Date.now() - started,
    };
  } catch (err) {
    return failFrom(key, title, err, started);
  }
}

// ---------------------------------------------------------------------------
// (g) Comandos verify de los criterios

export async function stepVerify(ctx, ac) {
  const key = `g:${ac.id}`;
  const title = `${ac.id} verify`;
  const started = Date.now();
  if (!ac.verify) {
    return { key, title: `${ac.id}`, status: 'skip', detail: 'sin comando verify: aporta la evidencia en el handoff', ms: 0 };
  }
  let spec;
  try {
    spec = resolveVerify(ac.verify, { root: ctx.root, env: ctx.env ?? process.env });
  } catch (err) {
    if (!(err instanceof CommandError)) return failFrom(key, title, err, started);
    return {
      key,
      title,
      status: 'fail',
      detail: `el comando verify no es portable: ${err.message} (${ac.verify})`,
      fix: 'El verify debe ser un único comando sin sintaxis de shell. Si hace falta encadenar pasos, el arquitecto debe definir un script npm y usar "npm run <script>" como verify: devuelve el ticket al arquitecto.',
      ms: Date.now() - started,
    };
  }
  const r = await runProcess(spec.file, spec.args, {
    cwd: ctx.root,
    env: { ...(ctx.env ?? childEnv()), ...spec.env },
    timeoutMs: ctx.timeouts.verify,
  });
  if (!r.error && !r.timedOut && r.code === 0) {
    return { key, title, status: 'ok', detail: `pasa: ${ac.verify} (${(r.ms / 1000).toFixed(1)} s)`, ms: Date.now() - started };
  }
  return {
    key,
    title,
    status: 'fail',
    detail: r.timedOut
      ? `superó el tiempo límite (${ctx.timeouts.verify} ms): ${ac.verify}`
      : r.error
        ? `no se pudo ejecutar "${ac.verify}": ${r.error.message}`
        : `falla (código ${r.code}): ${ac.verify}`,
    output: `${r.stdout}\n${r.stderr}`.trim(),
    fix: `Criterio ${ac.id}: "${ac.text}". Ejecuta "${ac.verify}" en la raíz del worktree, corrige y confirma.`,
    ms: Date.now() - started,
  };
}
