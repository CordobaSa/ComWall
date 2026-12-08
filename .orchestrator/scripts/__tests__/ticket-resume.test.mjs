// Pruebas de ticket-resume.mjs (F0-010): transferencia del arriendo con claim
// o takeover (que deja constancia) y worktree creado por el hook
// worktree-create mediante su contrato CLI. El hook se sustituye por uno de
// prueba con VEKTOR_WORKTREE_HOOK (F0-008 se construye en paralelo).

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { runOp } from '../bus.mjs';
import { readState } from '../lib/git-state.mjs';
import { MACHINE_A, MACHINE_B, cleanEnv, cleanupTemps, git, makeRepos, tempDir } from './git-state-fixture.test.mjs';
import { RESUME, put, runScript } from './setup-fixture.test.mjs';

after(cleanupTemps);

const ID = 'F0-ALPHA-001';

/** Hook de prueba que cumple el contrato de worktree-create y guarda el stdin recibido. */
function fakeHook() {
  const dir = tempDir('vektor-hook-');
  const log = join(dir, 'stdin.jsonl');
  const hook = put(dir, 'hook.mjs', `
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
const raw = readFileSync(0, 'utf8');
appendFileSync(${JSON.stringify(log)}, raw + '\\n');
const { name, cwd } = JSON.parse(raw);
const g = (...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const target = join(cwd, '.claude', 'worktrees', name);
if (!existsSync(target)) {
  try { g('fetch', '-q', 'origin', '+refs/heads/feat/' + name + ':refs/remotes/origin/feat/' + name); } catch {}
  let base = 'origin/develop';
  try { g('rev-parse', '--verify', '--quiet', 'origin/feat/' + name); base = 'origin/feat/' + name; } catch {}
  g('worktree', 'add', '-q', '-b', 'feat/' + name, target, base);
  process.stderr.write('worktree creado desde ' + base + '\\n');
}
process.stdout.write(target + '\\n');
`);
  return { hook, log };
}

function resume(root, args, hook) {
  return runScript(RESUME, [...args, '--root', root], { env: cleanEnv({ VEKTOR_WORKTREE_HOOK: hook }) });
}

/** La máquina A reclama el ticket y publica commits en origin/feat/<ID>. */
async function startOnA(a) {
  await runOp(a, 'claim', { ticket_id: ID }, { orchestrator: 'claude', actor: 'human' });
  git(a, 'switch', '-q', '-c', `feat/${ID}`);
  put(a, 'src/alpha/a.txt', 'trabajo de A\n');
  git(a, 'add', 'src/alpha/a.txt');
  git(a, 'commit', '-q', '-m', 'wip A');
  git(a, 'push', '-q', 'origin', `feat/${ID}`);
  git(a, 'switch', '-q', 'develop');
  return git(a, 'rev-parse', `feat/${ID}`);
}

describe('ticket:resume', () => {
  test('arriendo vigente de otra máquina: sin --takeover se rechaza y no se crea nada', async () => {
    const { roots } = makeRepos();
    const [a, b] = roots;
    await startOnA(a);
    const { hook, log } = fakeHook();
    const r = resume(b, [ID], hook);
    assert.equal(r.code, 1, r.out + r.err);
    assert.match(r.err, /Rechazado \[LEASE_HELD\]/);
    assert.match(r.err, /--takeover/);
    assert.equal(existsSync(join(b, '.claude', 'worktrees', ID)), false);
    assert.equal(existsSync(log), false, 'el hook no llega a ejecutarse');
    const t = readState(b).state.board.tickets[ID];
    assert.equal(t.lease.machine_id, MACHINE_A);
  });

  test('con --takeover: arriendo a esta máquina, constancia en el historial y worktree desde origin/feat/<ID>', async () => {
    const { roots } = makeRepos();
    const [a, b] = roots;
    const tip = await startOnA(a);
    const { hook, log } = fakeHook();
    const r = resume(b, [ID, '--takeover', '--reason', 'cambio de PC'], hook);
    assert.equal(r.code, 0, r.out + r.err);
    const wt = join(b, '.claude', 'worktrees', ID);
    assert.match(r.out, new RegExp(`arriendo de claude en ${MACHINE_B}`));
    assert.match(r.out, /toma forzada registrada/);
    assert.match(r.out, /Worktree creado: /);
    assert.match(r.out, new RegExp(`claude --worktree ${ID}`));
    assert.match(r.err, /worktree creado desde origin\/feat\//, 'el stderr del hook se muestra');
    assert.equal(git(wt, 'rev-parse', 'HEAD'), tip, 'el worktree contiene el trabajo de A');
    assert.equal(git(wt, 'branch', '--show-current'), `feat/${ID}`);

    const sent = JSON.parse(readFileSync(log, 'utf8').trim());
    assert.equal(sent.name, ID);
    assert.equal(sent.cwd, b, 'cwd = checkout principal');

    const { state } = readState(b);
    const t = state.board.tickets[ID];
    assert.equal(t.lease.machine_id, MACHINE_B);
    const last = state.handoffs[ID].at(-1);
    assert.match(last.reason, /Toma forzada \(--takeover\)/);
    assert.match(last.reason, /cambio de PC/);
    assert.equal(last.previous_lease.machine_id, MACHINE_A);
    assert.equal(last.machine_id, MACHINE_B);
  });

  test('sin takeover cuando el arriendo es propio: renueva y reutiliza el worktree (idempotente)', async () => {
    const { roots } = makeRepos();
    const [a, b] = roots;
    await startOnA(a);
    const { hook, log } = fakeHook();
    assert.equal(resume(b, [ID, '--takeover'], hook).code, 0);
    const r = resume(b, [ID], hook);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /Worktree reutilizado: /);
    assert.equal(readFileSync(log, 'utf8').trim().split('\n').length, 2, 'el hook (idempotente) se llama también al reutilizar');
    const { state } = readState(b);
    assert.match(state.handoffs[ID].at(-1).reason, /Arriendo renovado por la misma máquina/);
  });

  test('ticket nuevo sin rama remota: el worktree parte de origin/develop', () => {
    const { roots } = makeRepos({ clones: 1 });
    const [a] = roots;
    const { hook } = fakeHook();
    const r = resume(a, ['F0-DELTA-001'], hook);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.err, /desde origin\/develop/);
    const wt = join(a, '.claude', 'worktrees', 'F0-DELTA-001');
    assert.equal(git(wt, 'rev-parse', 'HEAD'), git(a, 'rev-parse', 'origin/develop'));
    assert.equal(readState(a).state.board.tickets['F0-DELTA-001'].status, 'claimed');
  });

  test('sin hook disponible y sin worktree: error antes de reclamar', () => {
    const { roots } = makeRepos({ clones: 1 });
    const [a] = roots;
    const r = resume(a, ['F0-DELTA-001'], join(tempDir('vektor-hook-'), 'no-existe.mjs'));
    assert.equal(r.code, 2, r.out + r.err);
    assert.match(r.err, /No se ha reclamado nada/);
    assert.equal(readState(a).state.board.tickets['F0-DELTA-001'], undefined);
  });

  test('hook que incumple el contrato (stdout con ruido): error claro', () => {
    const { roots } = makeRepos({ clones: 1 });
    const [a] = roots;
    const hook = put(tempDir('vektor-hook-'), 'hook.mjs', "process.stdout.write('hola\\nmundo\\n');\n");
    const r = resume(a, ['F0-DELTA-001'], hook);
    assert.equal(r.code, 2);
    assert.match(r.err, /no cumplió su contrato/);
    assert.match(r.err, /repite ticket:resume/);
  });

  test('tickets de Gemini, IDs no válidos y desconocidos', () => {
    const { roots } = makeRepos({ clones: 1 });
    const [a] = roots;
    const { hook } = fakeHook();
    let r = resume(a, ['F0-GAMMA-001'], hook);
    assert.equal(r.code, 1);
    assert.match(r.err, /NOT_A_WORKTREE_TICKET/);
    assert.match(r.err, /npm run bus -- claim F0-GAMMA-001 --as gemini/);
    r = resume(a, ['nada'], hook);
    assert.equal(r.code, 1);
    assert.match(r.err, /ID de ticket no válido/);
    r = resume(a, ['F0-NOPE-001'], hook);
    assert.equal(r.code, 1);
    assert.match(r.err, /UNKNOWN_TICKET/);
    r = resume(a, [], hook);
    assert.equal(r.code, 1);
    assert.match(r.err, /Falta el ID/);
  });
});
