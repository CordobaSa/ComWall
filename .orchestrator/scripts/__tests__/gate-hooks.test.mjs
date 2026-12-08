// Pruebas de los modos hook de quality-gate.mjs (F0-008): Stop y
// SubagentStop como red de seguridad, stop_hook_active y TaskCompleted.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { runOp } from '../bus.mjs';
import { writeOutbox } from '../lib/git-state.mjs';
import { notifyGemini, stopDecision } from '../lib/gate/hooks.mjs';
import { MACHINE_A, cleanupTemps, git, tempDir } from './git-state-fixture.test.mjs';
import { GATE, prepare, runNode, scaled } from './fixtures/gate/helpers.mjs';

after(cleanupTemps);

const ID = 'F0-ALPHA-001';

/** Clon A con F0-ALPHA-001 en in_progress (arriendo de A) y la rama del ticket activa. */
async function inProgress({ clones = 1 } = {}) {
  const repos = prepare({ clones });
  const [a] = repos.roots;
  await runOp(a, 'claim', { ticket_id: ID }, { orchestrator: 'claude' });
  await runOp(a, 'start', { ticket_id: ID }, { orchestrator: 'claude' });
  git(a, 'checkout', '-q', '-b', `feat/${ID}`);
  return repos;
}

const stopInput = (cwd, extra = {}) => ({ session_id: 's1', cwd, hook_event_name: 'Stop', stop_hook_active: false, ...extra });

describe('--on stop / --on subagent-stop', () => {
  test('bloquea un ticket in_progress de esta máquina sin handoff, rápido y con exit 0', async () => {
    const { roots } = await inProgress();
    const [a] = roots;
    for (const on of ['stop', 'subagent-stop']) {
      const input = stopInput(a, on === 'subagent-stop' ? { hook_event_name: 'SubagentStop', agent_id: 'x1', agent_type: 'hud-frontend-builder' } : {});
      const r = await runNode(GATE, ['--on', on], { input });
      assert.equal(r.code, 0, r.err);
      const out = JSON.parse(r.out);
      assert.equal(out.decision, 'block');
      assert.match(out.reason, /publica con mcp__agent-bus__publish_handoff o libera el ticket/);
      assert.match(out.reason, new RegExp(ID));
      assert.ok(r.ms < scaled(3000), `respondió en ${r.ms} ms (límite ${scaled(3000)} ms)`);
    }
  });

  test('stop_hook_active: deja pasar para no entrar en bucle', async () => {
    const { roots } = await inProgress();
    const r = await runNode(GATE, ['--on', 'stop'], { input: stopInput(roots[0], { stop_hook_active: true }) });
    assert.equal(r.code, 0);
    assert.equal(r.out, '');
  });

  test('deja pasar en el resto de casos: otra máquina, otro estado, publicado sin red, otra rama, entrada rota', async () => {
    const { roots } = await inProgress({ clones: 2 });
    const [a, b] = roots;
    // Otra máquina con la misma rama y el tablero sincronizado: el arriendo no es suyo.
    git(b, 'fetch', '-q', 'origin', '+refs/heads/ops/state:refs/remotes/origin/ops/state');
    git(b, 'checkout', '-q', '-b', `feat/${ID}`);
    assert.equal(stopDecision(stopInput(b)), null);
    assert.equal((await runNode(GATE, ['--on', 'stop'], { input: stopInput(b) })).out, '');

    // Publicado sin red: el handoff espera en el outbox de esta máquina.
    assert.notEqual(stopDecision(stopInput(a)), null);
    writeOutbox(a, 'publish', { args: { ticket_id: ID }, ctx: { machine_id: MACHINE_A, orchestrator: 'claude', actor: 'claude' } });
    assert.equal(stopDecision(stopInput(a)), null);

    // Rama sin ticket, cwd inexistente, stdin que no es JSON.
    git(b, 'checkout', '-q', 'develop');
    assert.equal(stopDecision(stopInput(b)), null);
    assert.equal(stopDecision(stopInput(join(a, 'no-existe'))), null);
    const junk = await runNode(GATE, ['--on', 'stop'], { input: 'no es json', cwd: tempDir('vektor-f0008-cwd-') });
    assert.equal(junk.code, 0);
    assert.equal(junk.out, '');
    const bad = await runNode(GATE, ['--on', 'otro'], { input: stopInput(a) });
    assert.equal(bad.code, 0, 'un hook mal configurado no bloquea');
    assert.equal(bad.out, '');
  });

  test('un ticket solo reclamado (claimed) o ya en review no bloquea', async () => {
    const { roots } = prepare();
    const [a] = roots;
    await runOp(a, 'claim', { ticket_id: ID }, { orchestrator: 'claude' });
    git(a, 'checkout', '-q', '-b', `feat/${ID}`);
    assert.equal(stopDecision(stopInput(a)), null);
    await runOp(a, 'start', { ticket_id: ID }, { orchestrator: 'claude' });
    assert.notEqual(stopDecision(stopInput(a)), null);
    await runOp(a, 'release', { ticket_id: ID }, { actor: 'human' });
    assert.equal(stopDecision(stopInput(a)), null, 'liberado: sin arriendo, no bloquea');
  });
});

describe('--notify-gemini (TaskCompleted)', () => {
  test('sin dispatch-handoff.mjs no hace nada y nunca bloquea', async () => {
    const { roots } = await inProgress();
    const r = await runNode(GATE, ['--notify-gemini'], { input: { cwd: roots[0], hook_event_name: 'TaskCompleted' } });
    assert.equal(r.code, 0);
    assert.equal(r.out, '');
    assert.equal(notifyGemini({ cwd: roots[0] }, { scriptsDir: tempDir('vektor-f0008-empty-') }).launched, false);
  });

  test('con dispatch-handoff.mjs lo lanza desacoplado con --from claude --detach y el ticket', async () => {
    const { roots } = await inProgress();
    const dir = tempDir('vektor-f0008-scripts-');
    const marker = join(dir, 'lanzado.json');
    writeFileSync(
      join(dir, 'dispatch-handoff.mjs'),
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));\n`,
    );
    const started = Date.now();
    const res = notifyGemini({ cwd: roots[0] }, { scriptsDir: dir });
    assert.ok(Date.now() - started < scaled(1000), 'no espera al hijo');
    assert.equal(res.launched, true);
    for (let i = 0; i < scaled(100) && !existsSync(marker); i++) await sleep(50);
    const got = JSON.parse(readFileSync(marker, 'utf8'));
    assert.deepEqual(got.argv, ['--from', 'claude', '--detach', '--ticket', ID]);
  });
});
