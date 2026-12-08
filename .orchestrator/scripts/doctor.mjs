#!/usr/bin/env node
// doctor.mjs — estado del entorno de esta máquina (PLAN_MAESTRO 2.6 paso 8, ticket F0-010).
//
//   npm run doctor [-- --root <dir>] [--home <dir>]
//
// Imprime una tabla de comprobaciones:
//   [ OK  ]  verde     correcto
//   [AVISO]  amarillo  falta algo opcional o que setup:machine arregla
//   [FALLO]  rojo      bloqueante (Node, Git, repo): exit 1
//   [ --  ]            no se pudo comprobar porque falla algo anterior
// El texto es legible sin color (NO_COLOR o salida que no es una terminal).
//
// Solo lee: no cambia configuración, refs ni archivos. Las herramientas se
// buscan en el PATH del entorno (inyectable en las pruebas) y la carpeta
// personal se puede redirigir con --home o VEKTOR_HOME.

import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { isMainModule, resolveRoot } from './bus.mjs';
import { loadConfig } from './lib/git-state.mjs';
import { MACHINE_ID_PATTERN, machineFile, mainCheckoutRoot } from './lib/machine.mjs';
import { firstLine, makeGit, paint, resolveHome, useColor } from './lib/setup/common.mjs';
import { TOOLS, checkGit, checkNode, detectTool } from './lib/setup/tools.mjs';
import { run as runSyncSkills } from './sync-skills.mjs';

const LS_REMOTE_TIMEOUT_MS = 20_000;

export const HOOK_SHIMS = ['pre-commit', 'pre-push', 'post-merge'];

/**
 * Los shims de .githooks deben existir y ser ejecutables. En macOS y Linux Git
 * ignora un hook sin permiso de ejecución (solo deja un "hint"), y un archivo
 * añadido desde Windows entra en el índice como 100644: en esas máquinas no
 * correrían ni el guardrail del pre-commit ni la protección de main del
 * pre-push. Se mira el modo en el índice (lo que reciben los demás clones) y,
 * fuera de Windows, el permiso en esta copia. Solo lee.
 */
function checkHookShims(git, root, platform) {
  const rel = HOOK_SHIMS.map((h) => `.githooks/${h}`);
  const missing = rel.filter((p) => !existsSync(join(root, ...p.split('/'))));
  if (missing.length) {
    return {
      status: 'warn',
      detail: `faltan ${missing.join(', ')}: esos hooks no se ejecutan`,
      hint: 'Restaura la carpeta desde develop: git checkout origin/develop -- .githooks',
    };
  }
  const notExecIndex = [];
  const ls = git(root, ['ls-files', '--stage', '-z', '--', ...rel]);
  if (ls.status === 0) {
    for (const rec of ls.stdout.split('\0').filter(Boolean)) {
      const m = /^(\d{6}) \S+ \d+\t(.+)$/s.exec(rec);
      if (m && m[1] !== '100755') notExecIndex.push(`${m[2]} (modo ${m[1]})`);
    }
  }
  if (notExecIndex.length) {
    return {
      status: 'warn',
      detail: `${notExecIndex.join(', ')}: en el repo sin permiso de ejecución (debe ser 100755); en macOS y Linux Git ignora esos hooks y el commit o el push no se revisan`,
      hint: `Corrígelo en develop: git add --chmod=+x ${rel.join(' ')} y confirma el cambio.`,
    };
  }
  if (platform !== 'win32') {
    const notExecDisk = rel.filter((p) => {
      try {
        accessSync(join(root, ...p.split('/')), constants.X_OK);
        return false;
      } catch {
        return true;
      }
    });
    if (notExecDisk.length) {
      return {
        status: 'warn',
        detail: `${notExecDisk.join(', ')} sin permiso de ejecución en esta copia: Git ignora esos hooks`,
        hint: `chmod +x ${notExecDisk.join(' ')}`,
      };
    }
  }
  return { status: 'ok', detail: `${HOOK_SHIMS.join(', ')} presentes y ejecutables` };
}

function capture() {
  const lines = [];
  const push = (...a) => lines.push(a.join(' '));
  return { out: { log: push, warn: push, error: push }, lines };
}

/**
 * Ejecuta todas las comprobaciones. Devuelve { checks, blocking } donde
 * gitBin: ruta explícita de git (pruebas); si no, se busca en el PATH de env.
 * checks = [{ id, label, status: 'ok'|'warn'|'fail'|'skip', detail, hint? }].
 */
export function runDoctor({ root, env = process.env, platform = process.platform, home, nodeVersion, gitBin } = {}) {
  root = mainCheckoutRoot(root ?? resolveRoot());
  home = resolveHome({ home, env });
  const checks = [];
  const add = (id, label, status, detail, hint) => checks.push({ id, label, status, detail, ...(hint ? { hint } : {}) });

  // Node
  const node = checkNode(root, { nodeVersion });
  add('node', 'Node', node.ok ? 'ok' : 'fail', node.detail, node.hint);

  // Git
  const gitCheck = checkGit({ env, platform, gitBin });
  add('git', 'Git', gitCheck.ok ? 'ok' : 'fail', gitCheck.detail, gitCheck.hint);

  const git = gitCheck.bin ? makeGit(gitCheck.bin, env) : null;
  let isRepo = false;
  if (git) {
    const r = git(root, ['rev-parse', '--show-object-format']);
    if (r.status !== 0) {
      add('object-format', 'Repo SHA-256', 'fail', `${root} no es un repositorio Git utilizable: ${firstLine(r.stderr) || r.error?.message || 'error desconocido'}`, 'Ejecuta los scripts desde un clon del repo.');
    } else {
      isRepo = true;
      const fmt = r.stdout.trim();
      if (fmt === 'sha256') add('object-format', 'Repo SHA-256', 'ok', 'objetos sha256');
      else add('object-format', 'Repo SHA-256', 'fail', `el repo usa objetos ${fmt}, no sha256`, 'Este proyecto es un repo SHA-256: vuelve a clonarlo desde el remoto oficial.');
    }
  } else {
    add('object-format', 'Repo SHA-256', 'skip', 'requiere Git');
  }

  let config = null;
  try {
    config = loadConfig(root);
  } catch (err) {
    add('config', 'config.json', 'fail', firstLine(err.message), 'Corrige .orchestrator/config.json.');
  }
  const remote = config?.remote ?? 'origin';

  if (isRepo) {
    // core.hooksPath
    const hp = git(root, ['config', '--local', '--get', 'core.hooksPath']).stdout.trim();
    if (hp === '.githooks') add('hooks-path', 'core.hooksPath', 'ok', '.githooks');
    else add('hooks-path', 'core.hooksPath', 'warn', hp ? `apunta a "${hp}", no a .githooks` : 'sin definir: los hooks de Git del repo no se ejecutan', 'npm run setup:machine');

    // Shims de .githooks
    const shims = checkHookShims(git, root, platform);
    add('hooks-exec', 'Shims de .githooks', shims.status, shims.detail, shims.hint);

    // origin/HEAD -> develop
    const head = git(root, ['symbolic-ref', '--quiet', `refs/remotes/${remote}/HEAD`]).stdout.trim();
    if (head === `refs/remotes/${remote}/develop`) add('origin-head', `${remote}/HEAD`, 'ok', `-> ${remote}/develop`);
    else add('origin-head', `${remote}/HEAD`, 'warn', head ? `apunta a ${head.replace('refs/remotes/', '')}, no a ${remote}/develop` : 'sin definir: los worktrees nuevos partirían de main', 'npm run setup:machine');
  } else {
    add('hooks-path', 'core.hooksPath', 'skip', 'requiere un repo Git');
    add('hooks-exec', 'Shims de .githooks', 'skip', 'requiere un repo Git');
    add('origin-head', `${remote}/HEAD`, 'skip', 'requiere un repo Git');
  }

  // machine.json
  const mf = machineFile(root);
  if (!existsSync(mf) || statSync(mf).size === 0) {
    add('machine', 'machine.json', 'warn', 'no existe: esta máquina aún no tiene identidad para el bus', 'npm run setup:machine');
  } else {
    let data = null;
    try {
      data = JSON.parse(readFileSync(mf, 'utf8'));
    } catch {
      data = null;
    }
    if (data && MACHINE_ID_PATTERN.test(String(data.machine_id))) add('machine', 'machine.json', 'ok', String(data.machine_id));
    else add('machine', 'machine.json', 'fail', 'existe pero no tiene un machine_id válido; el bus no puede operar', 'Bórralo (.orchestrator/.local/machine.json) y ejecuta npm run setup:machine; perderás los arriendos de esta máquina.');
  }

  // ops/state alcanzable (solo lectura: ls-remote, sin tocar refs locales)
  if (isRepo && config) {
    const r = git(root, ['ls-remote', '--heads', remote, `refs/heads/${config.state_branch}`], { timeout: LS_REMOTE_TIMEOUT_MS });
    if (r.status === 0 && r.stdout.includes(`refs/heads/${config.state_branch}`)) add('ops-state', config.state_branch, 'ok', `alcanzable en ${remote}`);
    else if (r.status === 0) add('ops-state', config.state_branch, 'warn', `${remote} responde, pero la rama ${config.state_branch} no existe`, 'npm run bus:init (una sola vez por repo)');
    else add('ops-state', config.state_branch, 'warn', `no se pudo consultar ${remote}: ${firstLine(r.stderr) || r.error?.message || 'sin respuesta'}`, 'Comprueba la conexión y el acceso al remoto; sin red el bus usa el último estado conocido.');
  } else {
    add('ops-state', 'ops/state', 'skip', 'requiere un repo Git');
  }

  // Espejo de skills
  {
    const cap = capture();
    let code;
    try {
      code = runSyncSkills(['--check', '--root', root], cap.out);
    } catch (err) {
      code = 1;
      cap.lines.push(err.message);
    }
    if (code === 0) add('skills', 'Espejo de skills', 'ok', '.claude/skills coincide con .agents/skills');
    else add('skills', 'Espejo de skills', 'warn', firstLine(cap.lines.join('\n')).replace(/^\[sync-skills\]\s*/, '') || 'difiere de la fuente', 'npm run skills:sync');
  }

  // Archivos de entorno
  for (const name of ['.env.local', '.dev.vars']) {
    if (existsSync(join(root, name))) add(`env:${name}`, name, 'ok', 'presente');
    else add(`env:${name}`, name, 'warn', 'no existe', 'npm run setup:machine (lo crea desde .env.example; rellénalo con --import-env <archivo>)');
  }

  // Herramientas opcionales
  for (const t of TOOLS) {
    const d = detectTool(t.id, { env, platform, home, root });
    if (d.found) add(`tool:${t.id}`, t.label, 'ok', `${d.where}: ${d.path}`);
    else add(`tool:${t.id}`, t.label, 'warn', d.detail ?? 'no encontrado', d.hint);
  }

  return { checks, blocking: checks.some((c) => c.status === 'fail') };
}

const TAGS = { ok: '[ OK  ]', warn: '[AVISO]', fail: '[FALLO]', skip: '[ --  ]' };
const COLORS = { ok: 'green', warn: 'yellow', fail: 'red', skip: 'dim' };

/** Tabla en texto plano; con color = true añade colores ANSI a la etiqueta de estado. */
export function formatDoctor({ checks, blocking }, { color = false } = {}) {
  const width = Math.max(...checks.map((c) => c.label.length)) + 2;
  const lines = ['Command Wall · doctor', ''];
  for (const c of checks) {
    lines.push(`${paint(TAGS[c.status], COLORS[c.status], color)} ${c.label.padEnd(width)}${c.detail}`);
    if (c.hint && c.status !== 'ok') lines.push(`${' '.repeat(8)}${' '.repeat(width)}-> ${c.hint}`);
  }
  const count = (s) => checks.filter((c) => c.status === s).length;
  lines.push('');
  lines.push(`Resumen: ${count('ok')} OK, ${count('warn')} avisos, ${count('fail')} fallos bloqueantes.`);
  lines.push(blocking ? 'Resultado: FALLO (hay comprobaciones bloqueantes en rojo).' : 'Resultado: OK (los avisos no bloquean).');
  return lines.join('\n');
}

function parseArgs(argv) {
  const o = { root: null, home: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--root' || a === '--home') {
      if (i + 1 >= argv.length) throw new Error(`${a} necesita un valor.`);
      o[a.slice(2)] = argv[++i];
    } else throw new Error(`Opción desconocida: ${a}`);
  }
  return o;
}

export async function main(argv, { stdout = process.stdout, stderr = process.stderr, env = process.env } = {}) {
  let o;
  try {
    o = parseArgs(argv);
  } catch (err) {
    stderr.write(`Error de uso: ${err.message}\nUso: npm run doctor [-- --root <dir>] [--home <dir>]\n`);
    return 2;
  }
  if (o.help) {
    stdout.write('Uso: npm run doctor [-- --root <dir>] [--home <dir>]\nComprueba Node, Git, el repo, el bus, el espejo de skills, los archivos de entorno y las herramientas.\n');
    return 0;
  }
  try {
    const res = runDoctor({ root: o.root ? resolveRoot(o.root) : undefined, home: o.home ?? undefined, env });
    stdout.write(formatDoctor(res, { color: useColor(stdout, env) }) + '\n');
    return res.blocking ? 1 : 0;
  } catch (err) {
    stderr.write(`doctor: error inesperado: ${err?.message ?? err}\n`);
    return 1;
  }
}

if (isMainModule(import.meta)) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}

