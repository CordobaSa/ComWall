// Red team del CLI y de la capa de servicio (runOp/syncBus): carreras reales
// entre procesos (N = 5), publicar y despachar a la vez desde dos clones, y
// robustez del outbox. Repos SHA-256 temporales con remoto bare local.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { runOp, syncBus } from '../bus.mjs';
import { listOutbox, readState, writeOutbox } from '../lib/git-state.mjs';
import { localRoot } from '../lib/machine.mjs';
import { BUS, MACHINE_A, cleanEnv, cleanupTemps, git, makeRepos, repoSnapshot, tempDir, write } from './git-state-fixture.test.mjs';

after(cleanupTemps);

const FIVE = [1, 2, 3, 4, 5].map((i) => ({
  id: `F0-T${i}-001`,
  title: `T${i}`,
  orchestrator: 'claude',
  assigned_subagent: 'hud-frontend-builder',
  allowed_files: [`src/t${i}/**`],
  acceptance_criteria: [{ id: 'AC1', text: 'x' }],
}));

function busAsync(root, args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BUS, ...args, '--root', root], { env: cleanEnv(env) });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

let runner;
/** Ejecuta runOp en un proceso aparte (otra "sesión") y devuelve {ok, code, message}. */
function opAsync(root, op, args, opts, env = {}) {
  if (!runner) {
    runner = join(tempDir('vektor-runner-'), 'run-op.mjs');
    writeFileSync(
      runner,
      `import { runOp } from ${JSON.stringify(pathToFileURL(BUS).href)};\n` +
        'const [root, op, args, opts] = process.argv.slice(2);\n' +
        'try { const r = await runOp(root, op, JSON.parse(args), JSON.parse(opts)); process.stdout.write(JSON.stringify({ ok: true, attempts: r.attempts })); }\n' +
        'catch (e) { process.stdout.write(JSON.stringify({ ok: false, code: e.code, message: e.message })); }\n',
    );
  }
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [runner, root, op, JSON.stringify(args), JSON.stringify(opts)], { env: cleanEnv(env) });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('close', () => {
      try {
        resolve(JSON.parse(out));
      } catch {
        resolve({ ok: false, code: 'NO_JSON', message: out + err });
      }
    });
  });
}

describe('carreras con 5 procesos', () => {
  test('5 máquinas reclaman el mismo ticket a la vez: exactamente una gana', async () => {
    const { roots, remote } = makeRepos({ clones: 5 });
    assert.equal((await busAsync(roots[0], ['init'])).code, 0);
    const snaps = roots.map(repoSnapshot);
    const res = await Promise.all(roots.map((r) => busAsync(r, ['claim', 'F0-ALPHA-001'], { VEKTOR_BUS_TEST_DELAY_MS: '800' })));
    const winners = res.filter((r) => r.code === 0);
    assert.equal(winners.length, 1, JSON.stringify(res));
    for (const r of res.filter((x) => x.code !== 0)) assert.match(r.err, /Rechazado \[LEASE_HELD\]/);
    assert.equal(git(remote, 'rev-list', '--count', 'ops/state'), '2');
    roots.forEach((r, i) => assert.deepEqual(repoSnapshot(r), snaps[i]));
  });

  test('5 procesos de la misma máquina reclaman 5 tickets distintos: ninguna actualización se pierde', async () => {
    const { roots, remote } = makeRepos({ clones: 1, tickets: FIVE });
    const [a] = roots;
    assert.equal((await busAsync(a, ['init'])).code, 0);
    const res = await Promise.all([
      ...FIVE.map((t) => busAsync(a, ['claim', t.id], { VEKTOR_BUS_TEST_DELAY_MS: '300' })),
      busAsync(a, ['status']),
      busAsync(a, ['sync']),
    ]);
    for (const r of res) assert.equal(r.code, 0, r.err);
    const s = readState(a).state;
    for (const t of FIVE) assert.equal(s.board.tickets[t.id].status, 'claimed', t.id);
    assert.equal(git(remote, 'rev-list', '--count', 'ops/state'), String(1 + FIVE.length));
  });

  test('publicar y despachar a la vez desde dos clones; luego dos runners despachan el mismo sobre', async () => {
    const { roots } = makeRepos({ config: { allow_publish_without_gate: true } });
    const [a, b] = roots;
    assert.equal((await busAsync(a, ['claim', 'F0-ALPHA-001'])).code, 0);
    const delay = { VEKTOR_BUS_TEST_DELAY_MS: '800' };
    const [pub, disp] = await Promise.all([
      opAsync(a, 'publish', {
        ticket_id: 'F0-ALPHA-001', summary: 'hecho', evidence: [{ ac_id: 'AC1', evidence: 'a' }, { ac_id: 'AC2', evidence: 'b' }],
        gate: { passed: true, report: 'ok' }, envelope_id: 'env_PUBLISH0001',
      }, { orchestrator: 'claude' }, delay),
      opAsync(b, 'dispatch', {
        envelope: { envelope_id: 'env_DISPATCH001', ticket_id: 'F0-ALPHA-001', to: 'claude', intent: 'fix', assigned_subagent: 'hud-frontend-builder' },
      }, { orchestrator: 'gemini' }, delay),
    ]);
    assert.ok(pub.ok, JSON.stringify(pub));
    assert.ok(disp.ok, JSON.stringify(disp));
    const s = readState(a).state; // readState valida todo el historial
    assert.deepEqual(s.queues['to-gemini'].envelopes.map((e) => e.envelope_id), ['env_PUBLISH0001']);
    assert.deepEqual(s.queues['to-claude'].envelopes.map((e) => e.envelope_id), ['env_DISPATCH001']);
    assert.equal(s.board.tickets['F0-ALPHA-001'].hops, 2);
    assert.ok(['review', 'in_progress'].includes(s.board.tickets['F0-ALPHA-001'].status));

    const marks = await Promise.all([a, b].map((r) => opAsync(r, 'mark_dispatched', { envelope_id: 'env_DISPATCH001' }, {}, delay)));
    assert.equal(marks.filter((m) => m.ok).length, 1, JSON.stringify(marks));
    assert.equal(marks.find((m) => !m.ok).code, 'ENVELOPE_NOT_QUEUED');
  });
});

describe('outbox', () => {
  test('una operación del outbox que falla con un error de Git no bloquea las demás operaciones', async () => {
    const { roots, remote } = makeRepos();
    const [a, b] = roots;
    assert.equal((await busAsync(a, ['claim', 'F0-ALPHA-001'])).code, 0);
    // B sube un commit a feat/F0-ALPHA-001; A tiene otro, divergente, pendiente en el outbox.
    git(b, 'checkout', '-q', '-b', 'feat/F0-ALPHA-001');
    write(b, 'src/alpha/b.ts', 'export const b = 1;\n');
    git(b, 'add', '-A');
    git(b, 'commit', '-q', '-m', 'b');
    git(b, 'push', '-q', 'origin', 'feat/F0-ALPHA-001');
    git(a, 'checkout', '-q', '-b', 'feat/F0-ALPHA-001');
    write(a, 'src/alpha/a.ts', 'export const a = 1;\n');
    git(a, 'add', '-A');
    git(a, 'commit', '-q', '-m', 'a');
    const mine = git(a, 'rev-parse', 'HEAD');
    writeOutbox(a, 'publish', {
      args: {
        ticket_id: 'F0-ALPHA-001', summary: 'x', evidence: [{ ac_id: 'AC1', evidence: 'a' }, { ac_id: 'AC2', evidence: 'b' }],
        gate: { passed: true, report: '' }, envelope_id: 'env_POISON0001', branch: 'feat/F0-ALPHA-001', commit: mine,
      },
      ctx: { machine_id: MACHINE_A, orchestrator: 'claude', actor: 'claude' },
      push: { commit: mine, ref: 'feat/F0-ALPHA-001' },
    });
    // Compuerta de prueba en verde (F0-006b la repite antes de reenviar un publish).
    const passGate = async () => async () => ({ passed: true, report: 'ok' });
    const res = await runOp(a, 'claim', { ticket_id: 'F0-DELTA-001' }, { orchestrator: 'claude', loadGate: passGate });
    assert.equal(res.state.board.tickets['F0-DELTA-001'].status, 'claimed');
    assert.equal(listOutbox(a).length, 0);
    const rejected = readdirSync(join(localRoot(a), 'outbox', 'rejected'));
    assert.equal(rejected.length, 1);
    assert.notEqual(git(remote, 'rev-parse', 'refs/heads/feat/F0-ALPHA-001'), mine, 'no se forzó la rama');
  });

  test('reenvío repetido del outbox (caída tras publicar y antes de borrarlo): sin sobres duplicados', async () => {
    const { roots, base } = makeRepos({ clones: 1 });
    const [a] = roots;
    assert.equal((await busAsync(a, ['init'])).code, 0);
    const url = git(a, 'remote', 'get-url', 'origin');
    git(a, 'remote', 'set-url', 'origin', join(base, 'no-existe.git'));
    // Sin envelope_id: el bus debe fijarlo antes de guardar en el outbox.
    const off = await runOp(a, 'dispatch', { envelope: { ticket_id: 'F0-DELTA-001', to: 'claude', intent: 'build', assigned_subagent: 'workers-backend-builder' } }, { orchestrator: 'gemini' });
    assert.equal(off.queued_offline, true);
    const [item] = listOutbox(a);
    const saved = readFileSync(item.file, 'utf8');
    git(a, 'remote', 'set-url', 'origin', url);
    await syncBus(a);
    writeFileSync(item.file, saved); // la caída dejó el archivo
    await syncBus(a);
    const q = readState(a).state.queues['to-claude'].envelopes;
    assert.equal(q.length, 1, JSON.stringify(q.map((e) => e.envelope_id)));
    assert.equal(listOutbox(a).length, 0);
  });
});
