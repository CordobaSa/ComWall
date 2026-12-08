// Red team F0-010r (setup-machine, doctor, ticket-resume, worktrees-prune,
// git-hook y shims). Cada prueba reproduce un fallo encontrado en la revisión
// o fija una garantía que se comprobó a mano. Todo ocurre en repos, carpetas
// personales y PATH temporales: nunca la configuración real ni el remoto real.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

import { runOp } from '../bus.mjs';
import { checkPushLines, main as gitHookMain } from '../git-hook.mjs';
import { readState } from '../lib/git-state.mjs';
import { findExecutable } from '../lib/setup/common.mjs';
import { envTempName, importEnv } from '../lib/setup/envfiles.mjs';
import { globalMcpFile, mergeGlobalMcp } from '../lib/setup/mcp-global.mjs';
import { detectTool } from '../lib/setup/tools.mjs';
import { MACHINE_B, SCRIPTS, TICKETS, cleanEnv, cleanupTemps, copyBusTo, git, makeRepos, tempDir, validStateFiles, write, writeRawState } from './git-state-fixture.test.mjs';
import { DOCTOR, PRUNE, RESUME, SETUP, fakeHome, homeEnv, machineSnapshot, put, runScript } from './setup-fixture.test.mjs';

after(cleanupTemps);

// Factor de tiempo para los límites de las pruebas (no del código de producción).
const F = Number(process.env.VEKTOR_TEST_TIME_FACTOR) || (process.env.CI ? 3 : 1);
const SLOW = { timeout: 180_000 * F };

const REPO = resolve(SCRIPTS, '..', '..');
const isWin = process.platform === 'win32';
const A64 = 'a'.repeat(64);
const Z64 = '0'.repeat(64);
const ODD = 'ruta con espacios y acentos ñandú';

function gitTry(cwd, args, env = cleanEnv()) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** Copia shims, scripts (sin pruebas) y la configuración del guard; activa core.hooksPath. */
function installHooks(root) {
  for (const h of ['pre-commit', 'pre-push', 'post-merge']) {
    const dest = join(root, '.githooks', h);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(join(REPO, '.githooks', h), dest);
    if (!isWin) chmodSync(dest, 0o755);
  }
  cpSync(SCRIPTS, join(root, '.orchestrator', 'scripts'), {
    recursive: true,
    filter: (src) => !src.split(sep).includes('__tests__'),
  });
  cpSync(join(REPO, '.orchestrator', 'guard.config.json'), join(root, '.orchestrator', 'guard.config.json'));
  git(root, 'config', 'core.hooksPath', '.githooks');
}

const SKILL = '---\nname: demo-skill\ndescription: Skill de prueba.\n---\n# Demo\n';

// ---------------------------------------------------------------------------
// pre-push

describe('pre-push: refspecs raras', () => {
  test('main en cualquier capitalización se rechaza; develop/ops/state/feat pasan', () => {
    for (const ref of ['refs/heads/main', 'refs/heads/MAIN', 'refs/heads/Main']) {
      assert.equal(checkPushLines(`refs/heads/x ${A64} ${ref} ${Z64}\n`).length, 1, ref);
    }
    for (const ref of ['refs/heads/Develop', 'refs/heads/DEVELOP', 'refs/heads/MAIN']) {
      assert.match(checkPushLines(`(delete) ${Z64} ${ref} ${A64}\n`)[0] ?? '', /Borrar .* prohibido/i, ref);
    }
    // Lo que se parece a main pero no lo es pasa.
    for (const ref of ['refs/heads/maintenance', 'refs/heads/feat/main', 'refs/tags/main', 'refs/heads/ops/state', 'refs/heads/develop']) {
      assert.deepEqual(checkPushLines(`refs/heads/x ${A64} ${ref} ${A64}\n`), [], ref);
    }
    // El bus puede borrar y recrear su rama de estado.
    assert.deepEqual(checkPushLines(`(delete) ${Z64} refs/heads/ops/state ${A64}\n`), []);
  });

  test('si stdin no se puede leer, se bloquea (nunca se deja pasar a ciegas)', async () => {
    const errs = [];
    const code = await gitHookMain(['pre-push', 'origin'], {
      readInput: () => {
        throw Object.assign(new Error('fallo de lectura simulado'), { code: 'EIO' });
      },
      stderr: (s) => errs.push(s),
    });
    assert.equal(code, 1);
    assert.match(errs.join(''), /no se pudo leer/i);
  });

  test('con git real: +HEAD:main, develop:main y HEAD:refs/heads/main se rechazan; nada llega al remoto', SLOW, () => {
    const { roots, remote } = makeRepos({ clones: 1, baseName: ODD });
    const a = roots[0];
    installHooks(a);
    for (const spec of ['+HEAD:main', 'develop:main', 'HEAD:refs/heads/main', 'HEAD:MAIN']) {
      const r = gitTry(a, ['push', 'origin', spec]);
      assert.notEqual(r.code, 0, `${spec}: ${r.err}`);
      assert.match(r.err, /main solo recibe cambios por PR/, spec);
    }
    assert.equal(gitTry(remote, ['for-each-ref', '--format=%(refname)', 'refs/heads/']).out.trim().split('\n').filter((l) => /main/i.test(l)).length, 0);
    // Un push legítimo del bus (ops/state) desde una ruta con espacios y acentos pasa.
    const r = gitTry(a, ['push', 'origin', 'origin/ops/state:refs/heads/ops/state']);
    assert.equal(r.code, 0, r.err);
  });

  test('sin node en el PATH los hooks bloquean (nunca dejan pasar sin auditar)', SLOW, (t) => {
    const { roots } = makeRepos({ clones: 1 });
    const a = roots[0];
    installHooks(a);
    const gitDir = dirname(findExecutable('git'));
    // PATH con git y sh (en Git para Windows, <Git>/usr/bin) pero sin node.
    const dirs = [gitDir, join(gitDir, '..', 'usr', 'bin'), join(gitDir, '..', '..', 'usr', 'bin'), '/bin', '/usr/bin'].filter((d) => existsSync(d));
    const env = cleanEnv({ PATH: dirs.join(isWin ? ';' : ':') });
    for (const k of Object.keys(env)) if (k !== 'PATH' && k.toUpperCase() === 'PATH') delete env[k];
    if (findExecutable('node', { env })) {
      t.skip('node está en la misma carpeta que git: no se puede simular su ausencia');
      return;
    }
    put(a, 'src/x.txt', 'x\n');
    git(a, 'add', 'src/x.txt');
    const c = gitTry(a, ['commit', '-m', 'sin node'], env);
    assert.notEqual(c.code, 0, 'pre-commit sin node: commit bloqueado');
    assert.match(c.err, /node/, c.err);
    const p = gitTry(a, ['push', 'origin', 'HEAD:refs/heads/main'], env);
    assert.notEqual(p.code, 0, 'pre-push sin node: push bloqueado');
  });
});

describe('shims', () => {
  test('un shim con CRLF sigue funcionando en sh de Git para Windows', { ...SLOW, skip: !isWin && 'solo Windows (en el resto .gitattributes fuerza LF)' }, () => {
    const { roots } = makeRepos({ clones: 1 });
    const a = roots[0];
    installHooks(a);
    const shim = join(a, '.githooks', 'pre-push');
    writeFileSync(shim, readFileSync(shim, 'utf8').replace(/\n/g, '\r\n'));
    const r = gitTry(a, ['push', 'origin', 'HEAD:refs/heads/main']);
    assert.notEqual(r.code, 0);
    assert.match(r.err, /main solo recibe cambios por PR/);
  });
});

// ---------------------------------------------------------------------------
// pre-commit

describe('pre-commit: el espejo de skills se comprueba sobre lo preparado', () => {
  test('fuente preparada con el espejo sincronizado solo en disco: se bloquea', SLOW, () => {
    const { roots } = makeRepos({ clones: 1, baseName: ODD });
    const a = roots[0];
    installHooks(a);
    put(a, '.agents/skills/demo-skill/SKILL.md', SKILL);
    assert.equal(runScript(join(a, '.orchestrator', 'scripts', 'sync-skills.mjs'), ['--root', a]).code, 0);
    git(a, 'add', '.agents/skills'); // el espejo NO se añade al commit
    const r = gitTry(a, ['commit', '-m', 'fuente sin espejo preparado']);
    assert.notEqual(r.code, 0, `el commit no lleva el espejo: debe bloquearse\n${r.err}`);
    assert.match(r.err, /\.claude\/skills no coincide/);
    // Con el espejo preparado, pasa.
    git(a, 'add', '.claude/skills');
    const ok = gitTry(a, ['commit', '-m', 'fuente y espejo']);
    assert.equal(ok.code, 0, ok.err);
  });

  test('espejo editado a mano en el índice y restaurado en disco: se bloquea', SLOW, () => {
    const { roots } = makeRepos({ clones: 1 });
    const a = roots[0];
    installHooks(a);
    put(a, '.agents/skills/demo-skill/SKILL.md', SKILL);
    assert.equal(runScript(join(a, '.orchestrator', 'scripts', 'sync-skills.mjs'), ['--root', a]).code, 0);
    git(a, 'add', '.agents/skills', '.claude/skills');
    assert.equal(gitTry(a, ['commit', '-q', '-m', 'skill']).code, 0);
    const mirror = join(a, '.claude', 'skills', 'demo-skill', 'SKILL.md');
    const good = readFileSync(mirror);
    writeFileSync(mirror, '---\nname: demo-skill\ndescription: Editado a mano.\n---\n');
    git(a, 'add', '.claude/skills');
    writeFileSync(mirror, good); // el disco vuelve a estar bien; el índice no
    const r = gitTry(a, ['commit', '-m', 'espejo editado']);
    assert.notEqual(r.code, 0, r.err);
    assert.match(r.err, /\.claude\/skills no coincide/);
  });
});

// ---------------------------------------------------------------------------
// ticket-resume

/** Hook de prueba que cumple el contrato de worktree-create (o falla si FAIL_HOOK existe). */
function fakeHook({ fail = false } = {}) {
  const dir = tempDir('vektor-hook-');
  const hook = put(dir, 'hook.mjs', `
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
const { name, cwd } = JSON.parse(readFileSync(0, 'utf8'));
if (${fail ? 'true' : 'false'}) { process.stderr.write('fallo simulado del hook\\n'); process.exit(3); }
const g = (...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const target = join(cwd, '.claude', 'worktrees', name);
if (!existsSync(target)) g('worktree', 'add', '-q', '-b', 'feat/' + name, target, 'origin/develop');
process.stdout.write(target + '\\n');
`);
  return hook;
}

function resume(root, args, hook) {
  return runScript(RESUME, [...args, '--root', root], { env: cleanEnv({ VEKTOR_WORKTREE_HOOK: hook }) });
}

describe('ticket:resume', () => {
  test('lee las definiciones de config.definitions_ref (origin/develop), no del árbol de trabajo', SLOW, () => {
    const { roots } = makeRepos({ clones: 2, config: { definitions_ref: 'origin/develop' } });
    const [a, b] = roots;
    // B publica un ticket nuevo en develop; A no ha hecho pull.
    const NEW = { id: 'F0-NUEVO-001', title: 'Nuevo', orchestrator: 'claude', assigned_subagent: 'hud-frontend-builder', allowed_files: ['src/nuevo/**'], acceptance_criteria: [{ id: 'AC1', text: 'x' }] };
    write(b, '.orchestrator/contracts/tickets/F0.json', { schema_version: 1, tickets: [...TICKETS, NEW] });
    git(b, 'add', '-A');
    git(b, 'commit', '-q', '--no-verify', '-m', 'nuevo ticket');
    git(b, 'push', '-q', 'origin', 'develop');
    const r = resume(a, [NEW.id], fakeHook());
    assert.equal(r.code, 0, r.out + r.err);
    assert.ok(existsSync(join(a, '.claude', 'worktrees', NEW.id)));
    assert.equal(readState(a).state.board.tickets[NEW.id].status, 'claimed');
  });

  test('definitions_ref manda también para el orquestador del ticket (un cambio local no cuenta)', SLOW, () => {
    const { roots } = makeRepos({ clones: 1, config: { definitions_ref: 'origin/develop' } });
    const [a] = roots;
    // Cambio local sin publicar que convierte un ticket de Gemini en uno de Claude.
    write(a, '.orchestrator/contracts/tickets/F0.json', { schema_version: 1, tickets: TICKETS.map((t) => (t.id === 'F0-GAMMA-001' ? { ...t, orchestrator: 'claude', depends_on: [] } : t)) });
    const r = resume(a, ['F0-GAMMA-001'], fakeHook());
    assert.equal(r.code, 1, r.out + r.err);
    assert.match(r.err, /NOT_A_WORKTREE_TICKET/);
  });

  test('si el hook falla tras reclamar, el arriendo recién tomado se devuelve', SLOW, () => {
    const { roots } = makeRepos({ clones: 1 });
    const [a] = roots;
    const r = resume(a, ['F0-DELTA-001'], fakeHook({ fail: true }));
    assert.equal(r.code, 2, r.out + r.err);
    assert.match(r.err, /fallo simulado del hook/);
    assert.match(r.err, /se ha liberado el arriendo/i);
    const t = readState(a).state.board.tickets['F0-DELTA-001'];
    assert.equal(t.lease, null, 'sin arriendo colgado');
    assert.equal(t.status, 'ready');
  });

  test('si el hook falla y el arriendo ya era de esta máquina, se conserva', SLOW, async () => {
    const { roots } = makeRepos({ clones: 1 });
    const [a] = roots;
    await runOp(a, 'claim', { ticket_id: 'F0-DELTA-001' }, { orchestrator: 'claude', actor: 'human' });
    const r = resume(a, ['F0-DELTA-001'], fakeHook({ fail: true }));
    assert.equal(r.code, 2, r.out + r.err);
    assert.match(r.err, /sigue siendo de esta máquina/);
    const t = readState(a).state.board.tickets['F0-DELTA-001'];
    assert.ok(t.lease, 'el arriendo propio no se pierde');
  });

  test('si el hook falla tras --takeover, el arriendo no queda en esta máquina', SLOW, async () => {
    const { roots } = makeRepos({ clones: 2 });
    const [a, b] = roots;
    await runOp(a, 'claim', { ticket_id: 'F0-DELTA-001' }, { orchestrator: 'claude', actor: 'human' });
    const r = resume(b, ['F0-DELTA-001', '--takeover'], fakeHook({ fail: true }));
    assert.equal(r.code, 2, r.out + r.err);
    const t = readState(b).state.board.tickets['F0-DELTA-001'];
    assert.notEqual(t.lease?.machine_id, MACHINE_B);
  });

  test('ruta del repo con espacios y acentos', SLOW, () => {
    const { roots } = makeRepos({ clones: 1, baseName: ODD });
    const [a] = roots;
    const r = resume(a, ['F0-DELTA-001'], fakeHook());
    assert.equal(r.code, 0, r.out + r.err);
    assert.ok(existsSync(join(a, '.claude', 'worktrees', 'F0-DELTA-001')));
    assert.ok(!/AVISO: el hook usó una ruta distinta/.test(r.out), r.out);
  });
});

// ---------------------------------------------------------------------------
// worktrees-prune

const now = () => new Date().toISOString();
const ticket = (status, lease = null) => ({
  status, lease, hops: 0, circuit_open: false, blocked_reason: null, blocked_from: null, gate_attempts: 0, last_gate: null, updated_at: now(),
});

function mergedWorktree(a, id) {
  const wt = join(a, '.claude', 'worktrees', id);
  git(a, 'worktree', 'add', '-q', '-b', `feat/${id}`, wt, 'origin/develop');
  put(wt, `src/${id}.txt`, 'x\n');
  git(wt, 'add', `src/${id}.txt`);
  git(wt, 'commit', '-q', '--no-verify', '-m', id);
  git(a, 'push', '-q', 'origin', `feat/${id}`);
  return wt;
}

describe('worktrees:prune', () => {
  test('un worktree bloqueado a mano (sin pid de una sesión) se respeta: ni se desbloquea ni se retira', SLOW, () => {
    const { roots, remote } = makeRepos({ clones: 1 });
    const a = roots[0];
    const wt = mergedWorktree(a, 'F0-LOCK-001');
    writeRawState(remote, validStateFiles({ schema_version: 1, tickets: { 'F0-LOCK-001': ticket('merged') } }));
    git(a, 'worktree', 'lock', '--reason', 'disco externo, no tocar', wt);
    const r = runScript(PRUNE, ['--root', a]);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /SE CONSERVA/);
    assert.match(r.out, /bloqueado/);
    assert.ok(existsSync(wt));
    assert.match(git(a, 'worktree', 'list', '--porcelain'), /locked disco externo, no tocar/, 'el candado sigue');
  });

  test('ruta con espacios y acentos: retira el fusionado y limpio, conserva el que tiene un .env.local', SLOW, () => {
    const { roots, remote } = makeRepos({ clones: 1, baseName: ODD });
    const a = roots[0];
    const done = mergedWorktree(a, 'F0-HECHO-001');
    const keep = mergedWorktree(a, 'F0-GUARDA-001');
    writeFileSync(join(a, '.git', 'info', 'exclude'), '.env.local\n');
    put(keep, '.env.local', 'APP_URL=\n');
    writeRawState(remote, validStateFiles({ schema_version: 1, tickets: { 'F0-HECHO-001': ticket('merged'), 'F0-GUARDA-001': ticket('merged') } }));
    const r = runScript(PRUNE, ['--root', a]);
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(existsSync(done), false, r.out);
    assert.ok(existsSync(join(keep, '.env.local')), r.out);
    assert.match(r.out, /1 retirados, 1 conservados, 0 errores/);
  });
});

// ---------------------------------------------------------------------------
// mcp_config.json global

describe('mcp_config.json global', () => {
  test('la copia .bak del original nunca se pisa en actualizaciones posteriores', () => {
    const home = fakeHome();
    const file = globalMcpFile(home);
    const original = JSON.stringify({ mcpServers: { otro: { command: 'otro' } } }, null, 4);
    put(home, '.gemini/config/mcp_config.json', original);
    const r1 = mergeGlobalMcp({ home, mainRoot: join(tempDir('vektor-root-'), 'uno') });
    assert.equal(r1.status, 'updated');
    assert.equal(readFileSync(`${file}.bak`, 'utf8'), original);
    // El repo cambia de carpeta: segunda actualización.
    const r2 = mergeGlobalMcp({ home, mainRoot: join(tempDir('vektor-root-'), 'dos') });
    assert.equal(r2.status, 'updated');
    assert.equal(readFileSync(`${file}.bak`, 'utf8'), original, 'el original sigue en .bak');
    assert.ok(r2.backup && r2.backup !== `${file}.bak` && existsSync(r2.backup), `copia nueva aparte: ${r2.backup}`);
    const backups = readdirSync(dirname(file)).filter((n) => n.includes('.bak'));
    assert.equal(backups.length, 2, backups.join(', '));
  });

  test('archivo vacío con BOM (lo que deja PowerShell 5.1) cuenta como vacío', () => {
    const home = fakeHome();
    const file = put(home, '.gemini/config/mcp_config.json', '﻿\r\n');
    const r = mergeGlobalMcp({ home, mainRoot: tempDir('vektor-root-') });
    assert.equal(r.status, 'updated');
    const text = readFileSync(file, 'utf8');
    assert.notEqual(text.charCodeAt(0), 0xfeff, 'se escribe sin BOM');
    assert.deepEqual(Object.keys(JSON.parse(text).mcpServers), ['agent-bus']);
  });

  test('si mcp_config.json es un enlace simbólico, se escribe en su destino y el enlace se conserva', (t) => {
    const home = fakeHome();
    const real = put(tempDir('vektor-dotfiles-'), 'mcp_config.json', JSON.stringify({ mcpServers: { otro: { command: 'otro' } } }));
    const link = globalMcpFile(home);
    mkdirSync(dirname(link), { recursive: true });
    try {
      symlinkSync(real, link, 'file');
    } catch (e) {
      t.skip(`no se pueden crear enlaces aquí (${e.code}; Windows sin modo desarrollador)`);
      return;
    }
    mergeGlobalMcp({ home, mainRoot: tempDir('vektor-root-') });
    assert.ok(lstatSync(link).isSymbolicLink(), 'el enlace sigue siendo un enlace');
    const data = JSON.parse(readFileSync(real, 'utf8'));
    assert.ok(data.mcpServers['agent-bus'] && data.mcpServers.otro);
  });

  test('conserva los permisos del archivo original', { skip: isWin && 'permisos POSIX' }, () => {
    const home = fakeHome();
    const file = put(home, '.gemini/config/mcp_config.json', '{}');
    chmodSync(file, 0o600);
    mergeGlobalMcp({ home, mainRoot: tempDir('vektor-root-') });
    assert.equal(statSync(file).mode & 0o777, 0o600);
  });
});

// ---------------------------------------------------------------------------
// --import-env y archivos de entorno

describe('--import-env', () => {
  test('el temporal de la escritura atómica queda ignorado por .gitignore (un corte no deja secretos sin ignorar)', () => {
    const dir = tempDir('vektor-ignore-');
    git(dir, 'init', '-q', '--object-format=sha256');
    cpSync(join(REPO, '.gitignore'), join(dir, '.gitignore'));
    for (const name of ['.env.local', '.dev.vars']) {
      const tmp = envTempName(join(dir, name));
      assert.equal(dirname(tmp), dir);
      const rel = tmp.slice(dir.length + 1);
      const r = gitTry(dir, ['check-ignore', '-q', '--', rel]);
      assert.equal(r.code, 0, `${rel} debe estar ignorado`);
    }
  });

  test('no pisa valores locales, ni con claves repetidas ni con "export"', () => {
    const root = tempDir('vektor-env-');
    writeFileSync(join(root, '.env.example'), 'APP_A=\nAPP_B=\nAPP_C=\n');
    const local = 'APP_A=local-a\nexport APP_B=local-b\nAPP_C=\nAPP_C=local-c\n';
    writeFileSync(join(root, '.env.local'), local);
    const src = put(tempDir('vektor-import-'), 'x.env', 'APP_A=import-a\nexport APP_B=import-b\nAPP_C=import-c\n');
    const r = importEnv(root, src, { targets: ['.env.local'] });
    assert.deepEqual(r.results[0].filled, []);
    assert.equal(readFileSync(join(root, '.env.local'), 'utf8'), local);
  });

  test('setup:machine --import-env: ningún valor llega a la salida ni a los registros', SLOW, () => {
    const { roots } = makeRepos({ clones: 1, baseName: ODD });
    const root = roots[0];
    put(root, '.env.example', 'APP_URL=\nDEMO_KEY=\n');
    const secret = `falso-${randomBytes(8).toString('hex')}`;
    const multi = `falso-multi-${randomBytes(8).toString('hex')}`;
    const src = put(tempDir('vektor-import-'), 'export.env', `APP_URL=${secret}\nDEMO_KEY="${multi}\nsegunda linea"\nNO_EN_EJEMPLO=${secret}x\nAPP_ROTA="${secret}y\n`);
    const home = fakeHome();
    const r = runScript(SETUP, ['--root', root, '--ci', '--import-env', src], { env: homeEnv(home) });
    const all = r.out + r.err;
    for (const v of [secret, multi, 'segunda linea']) assert.ok(!all.includes(v), `valor en la salida: ${v}`);
    const logs = join(root, '.orchestrator', '.local');
    const walk = (d) => (existsSync(d) ? readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)])) : []);
    for (const f of walk(logs)) assert.ok(!readFileSync(f, 'utf8').includes(secret), `valor en ${f}`);
    assert.match(readFileSync(join(root, '.env.local'), 'utf8'), new RegExp(`^APP_URL=${secret}$`, 'm'));
    assert.ok(!readFileSync(join(root, '.env.local'), 'utf8').includes('NO_EN_EJEMPLO'));
  });
});

describe('--import-env con el archivo exportado dentro del repo', () => {
  test('si Git no lo ignora, avisa de que se publicaría; si lo ignora, no', SLOW, () => {
    const { roots } = makeRepos({ clones: 1 });
    const root = roots[0];
    put(root, '.env.example', 'APP_URL=\n');
    writeFileSync(join(root, '.git', 'info', 'exclude'), 'ignorado.env\n');
    const home = fakeHome();
    const exposed = put(root, 'exportado.env', `APP_URL=falso-${randomBytes(4).toString('hex')}\n`);
    let r = runScript(SETUP, ['--root', root, '--ci', '--import-env', exposed], { env: homeEnv(home) });
    assert.match(r.out, /Importar variables: AVISO/, r.out);
    assert.match(r.out, /dentro del repo y Git no lo ignora/);
    const ignored = put(root, 'ignorado.env', 'APP_URL=otro\n');
    r = runScript(SETUP, ['--root', root, '--ci', '--import-env', ignored], { env: homeEnv(home) });
    assert.doesNotMatch(r.out, /Git no lo ignora/, r.out);
    const outside = put(tempDir('vektor-fuera-'), 'exportado.env', 'APP_URL=otro\n');
    r = runScript(SETUP, ['--root', root, '--ci', '--import-env', outside], { env: homeEnv(home) });
    assert.doesNotMatch(r.out, /Git no lo ignora/, r.out);
  });
});

// ---------------------------------------------------------------------------
// setup:machine: idempotencia en rutas difíciles

describe('setup:machine', () => {
  test('ámbito global con repo y HOME en rutas con espacios y acentos: la segunda ejecución no cambia nada', SLOW, () => {
    const { roots } = makeRepos({ clones: 1, baseName: ODD, config: { antigravity: { mcp_scope: 'global' } } });
    const root = roots[0];
    put(root, '.env.example', 'APP_URL=\n');
    const home = join(fakeHome(), 'Usuario Ñandú');
    mkdirSync(home, { recursive: true });
    put(home, '.gemini/config/mcp_config.json', JSON.stringify({ mcpServers: { otro: { command: 'x' } } }));
    const env = homeEnv(home);
    const r1 = runScript(SETUP, ['--root', root, '--ci'], { env });
    assert.equal(r1.code, 0, r1.out + r1.err);
    const snap = machineSnapshot(root, home);
    const r2 = runScript(SETUP, ['--root', root, '--ci'], { env });
    assert.equal(r2.code, 0, r2.out + r2.err);
    assert.match(r2.out, /setup:machine completado: sin cambios/);
    assert.deepEqual(machineSnapshot(root, home), snap);
  });
});

// ---------------------------------------------------------------------------
// doctor

describe('doctor', () => {
  test('nunca ejecuta las herramientas que detecta', () => {
    const { roots } = makeRepos({ clones: 1 });
    const root = roots[0];
    const bin = tempDir('vektor-bin-');
    const marker = join(tempDir('vektor-marca-'), 'ejecutado.txt');
    const tools = isWin ? ['gh', 'wrangler'] : ['gh', 'wrangler', 'claude', 'agy'];
    for (const t of tools) {
      const p = join(bin, t + (isWin ? '.cmd' : ''));
      writeFileSync(p, isWin ? `@echo off\r\necho %0>>"${marker}"\r\n` : `#!/bin/sh\necho "$0" >> "${marker}"\n`);
      if (!isWin) chmodSync(p, 0o755);
    }
    const gitDir = dirname(findExecutable('git'));
    const env = homeEnv(fakeHome(), { PATH: [bin, gitDir].join(isWin ? ';' : ':'), PATHEXT: '.COM;.EXE;.BAT;.CMD' });
    delete env.Path;
    const r = runScript(DOCTOR, ['--root', root], { env });
    assert.ok([0, 1].includes(r.code), r.out + r.err);
    assert.match(r.out, /gh \(GitHub CLI\)\s+PATH:/);
    assert.equal(existsSync(marker), false, 'doctor ejecutó una herramienta');
  });

  test('fuera de un repo: informa en rojo sin romperse', () => {
    const dir = tempDir('vektor-norepo-');
    copyBusTo(dir); // scripts copiados a una carpeta que no es un repo
    const cwd = tempDir('vektor-cwd-');
    const env = homeEnv(fakeHome());
    for (const args of [[], ['--root', cwd], ['--root', join(cwd, 'no-existe')]]) {
      const r = runScript(join(dir, '.orchestrator', 'scripts', 'doctor.mjs'), args, { env, cwd });
      assert.equal(r.code, 1, `${args}: ${r.out}${r.err}`);
      assert.doesNotMatch(r.err, /error inesperado/);
      assert.match(r.out, /Resultado: FALLO/);
      assert.match(r.out, /gh \(GitHub CLI\)/);
    }
  });

  test('PATH con entradas raras (vacías, comillas, relativas, archivos, inexistentes)', () => {
    const base = tempDir('vektor-path-');
    const spaced = join(base, 'Program Files', 'GitHub CLI');
    const p = join(spaced, 'gh' + (isWin ? '.exe' : ''));
    mkdirSync(spaced, { recursive: true });
    writeFileSync(p, isWin ? 'falso' : '#!/bin/sh\nexit 0\n');
    if (!isWin) chmodSync(p, 0o755);
    const aFile = put(base, 'soy-un-archivo', 'x');
    const s = isWin ? ';' : ':';
    const PATH = ['', ' ', '.', '..', aFile, join(base, 'no-existe'), '%NOEXPANDIDA%', `"${spaced}"`, ''].join(s);
    const env = { PATH, PATHEXT: '.COM;;.EXE;' };
    const d = detectTool('gh', { env, home: base, root: base });
    assert.equal(d.found, true);
    assert.equal(d.path.toLowerCase(), p.toLowerCase());
    assert.equal(detectTool('wrangler', { env, home: base, root: base }).found, false);
  });
});
