// Red team de F0-006b (refuerzo del bus). Cada prueba reproduce un fallo
// encontrado tras el informe del autor:
//  H1: el veredicto de la compuerta del outbox se reutilizaba entre publish de
//      tickets distintos con el mismo envelope_id y commit (subía una rama que
//      su compuerta nunca evaluó).
//  H2: worktree_path admitía rutas de red (UNC) o de dispositivo: el servidor
//      MCP accedía a ellas (existsSync/statSync/git) antes de rechazarlas.
//  H3: con el checkout principal en la rama arch/<ID> de Gemini, un subagente
//      de Claude no podía publicar desde su worktree (ACTIVE_TICKET_MISMATCH).
//  H4: publish_handoff sin ops/state en el remoto devolvía un error de
//      arriendo en lugar de STATE_MISSING con la instrucción npm run bus:init.
//  H5: una lectura (sync, status, read_board) con ops/state borrada pisaba la
//      vista local (ref: null) y borraba el último indicio de que existió:
//      tras un fetch --prune, init la creaba vacía sin preguntar.
// Repos SHA-256 temporales con remoto bare local; nunca el repo real.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';

import { initBus, main, resolvePublishTree, runOp, syncBus } from '../bus.mjs';
import { listOutbox, readState, writeOutbox } from '../lib/git-state.mjs';
import { localRoot } from '../lib/machine.mjs';
import {
  MACHINE_A, TIME_FACTOR, cleanEnv, cleanupTemps, copyBusTo, defsOf, fakeGateSource, gateCalls, git, makeRepos, tempDir, write,
} from './git-state-fixture.test.mjs';

const servers = [];
after(() => {
  for (const s of servers) s.close();
  cleanupTemps();
});

function startServer(script, env) {
  const child = spawn(process.execPath, [script], { env: cleanEnv(env), stdio: ['pipe', 'pipe', 'pipe'] });
  const waiting = new Map();
  let stderr = '';
  let nextId = 1;
  child.stderr.on('data', (d) => (stderr += d));
  createInterface({ input: child.stdout }).on('line', (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    const w = waiting.get(msg.id);
    if (w) {
      waiting.delete(msg.id);
      w(msg);
    }
  });
  const srv = {
    request(method, params) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`sin respuesta a ${method} (stderr: ${stderr})`)), 120_000 * TIME_FACTOR);
        waiting.set(id, (m) => {
          clearTimeout(timer);
          resolve(m);
        });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }) + '\n');
      });
    },
    async call(name, args) {
      const res = await srv.request('tools/call', { name, arguments: args });
      assert.ok(res.result, JSON.stringify(res));
      return { isError: !!res.result.isError, data: JSON.parse(res.result.content[0].text) };
    },
    close() {
      if (child.exitCode === null) child.stdin.end();
    },
  };
  servers.push(srv);
  return srv;
}

const EVIDENCE = [{ ac_id: 'AC1', evidence: 'node -e 0 -> 0' }, { ac_id: 'AC2', evidence: 'visto' }];

function commitIn(root, rel, content, msg = 'cambio') {
  write(root, rel, content);
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', msg);
  return git(root, 'rev-parse', 'HEAD');
}

function setupServer(opts = {}) {
  const repos = makeRepos(opts);
  const dir = tempDir('vektor-bus-copia-');
  const log = join(dir, 'gate-calls.jsonl');
  const { mcp } = copyBusTo(dir, { gate: fakeGateSource(log) });
  const srv = startServer(mcp, { VEKTOR_REPO_ROOT: repos.roots[0], VEKTOR_ORCHESTRATOR: 'claude' });
  return { ...repos, a: repos.roots[0], srv, log };
}

const remoteHas = (remote, ref) => spawnSync('git', ['rev-parse', '--verify', '--quiet', ref], { cwd: remote }).status === 0;

describe('H1: veredicto del outbox por ticket, no solo por sobre y commit', () => {
  test('dos publish con el mismo envelope_id y commit pero distinto ticket: cada uno pasa su propia compuerta', async () => {
    const { roots, remote } = makeRepos({ clones: 1 });
    const [a] = roots;
    git(a, 'checkout', '-q', '-b', 'feat/F0-ALPHA-001');
    const head = commitIn(a, 'src/alpha/a.ts', 'export const a = 1;\n');
    const item = (ticket) => ({
      args: {
        ticket_id: ticket, summary: 'forjado', evidence: [{ ac_id: 'AC1', evidence: 'x' }],
        gate: { passed: true, report: 'decía que pasó' }, envelope_id: 'env_COLISION0001', branch: `feat/${ticket}`, commit: head,
      },
      ctx: { machine_id: MACHINE_A, orchestrator: 'claude', actor: 'claude' },
      push: { commit: head, ref: `feat/${ticket}` },
    });
    // Delta (cuya compuerta pasa) va primero; Alpha (cuya compuerta falla) después.
    writeOutbox(a, 'publish', item('F0-DELTA-001'));
    await sleep(20);
    writeOutbox(a, 'publish', item('F0-ALPHA-001'));
    const calls = [];
    const loadGate = async () => async ({ ticketId }) => {
      calls.push(ticketId);
      return { passed: ticketId !== 'F0-ALPHA-001', report: `compuerta de prueba para ${ticketId}` };
    };
    await syncBus(a, { loadGate });
    assert.deepEqual(calls.sort(), ['F0-ALPHA-001', 'F0-DELTA-001'], 'la compuerta se ejecuta para cada ticket');
    assert.equal(remoteHas(remote, 'refs/heads/feat/F0-ALPHA-001'), false, 'no se sube una rama que su compuerta rechaza');
    assert.equal(listOutbox(a).length, 0);
  });
});

describe('H2: worktree_path no admite rutas de red ni de dispositivo', () => {
  const UNC = ['\\\\vektor-sin-host.invalid\\recurso\\wt', '//vektor-sin-host.invalid/recurso/wt', '\\\\?\\C:\\wt', '\\\\.\\C:\\wt'];

  test('resolvePublishTree rechaza con BAD_ARGUMENT antes de tocar el sistema de archivos', () => {
    const { roots } = makeRepos({ clones: 1 });
    const def = defsOf()['F0-ALPHA-001'];
    for (const p of UNC) {
      assert.throws(
        () => resolvePublishTree(roots[0], { ticketId: 'F0-ALPHA-001', def, worktreePath: p }),
        (e) => e.code === 'BAD_ARGUMENT' && /red|dispositivo/.test(e.message),
        p,
      );
    }
  });

  test('publish_handoff responde BAD_ARGUMENT y no ejecuta la compuerta', async () => {
    const { a, srv, log } = setupServer({ clones: 1 });
    await runOp(a, 'claim', { ticket_id: 'F0-ALPHA-001' }, { orchestrator: 'claude' });
    const r = await srv.call('publish_handoff', { ticket_id: 'F0-ALPHA-001', summary: 'x', evidence: EVIDENCE, worktree_path: UNC[0] });
    assert.equal(r.data.error, 'BAD_ARGUMENT', JSON.stringify(r.data));
    assert.equal(gateCalls(log).length, 0);
  });
});

describe('H3: checkout principal en la rama arch/<ID> de Gemini', () => {
  test('un subagente de Claude publica desde su worktree wt/* aunque la raíz esté en arch/<otro>', async () => {
    const { a, srv, log, remote } = setupServer({ clones: 1 });
    await runOp(a, 'claim', { ticket_id: 'F0-ALPHA-001' }, { orchestrator: 'claude' });
    git(a, 'checkout', '-q', '-b', 'arch/F0-GAMMA-001');
    const wt = join(tempDir('vektor-wt-'), 'agent-1');
    git(a, 'worktree', 'add', '-q', '-b', 'wt/agent-1', wt, 'origin/develop');
    const head = commitIn(wt, 'src/alpha/a.ts', 'export const a = 1;\n');
    const pub = await srv.call('publish_handoff', { ticket_id: 'F0-ALPHA-001', summary: 'hecho', evidence: EVIDENCE, worktree_path: wt });
    assert.equal(pub.isError, false, JSON.stringify(pub.data));
    assert.equal(git(remote, 'rev-parse', 'refs/heads/feat/F0-ALPHA-001'), head);
    assert.equal(gateCalls(log).length, 1);
    // La rama feat/<otro> de Claude en la raíz sí sigue limitando la sesión.
    git(a, 'checkout', '-q', '-b', 'feat/F0-DELTA-001', 'origin/develop');
    const other = await srv.call('publish_handoff', { ticket_id: 'F0-ALPHA-001', summary: 'hecho', evidence: EVIDENCE, worktree_path: wt });
    assert.equal(other.data.error, 'ACTIVE_TICKET_MISMATCH', JSON.stringify(other.data));
  });
});

describe('H4: publish_handoff sin ops/state en el remoto', () => {
  test('falla con STATE_MISSING y la instrucción npm run bus:init, sin gastar la compuerta', async () => {
    const { a, srv, log, remote } = setupServer({ clones: 1 });
    await runOp(a, 'claim', { ticket_id: 'F0-ALPHA-001' }, { orchestrator: 'claude' });
    git(a, 'checkout', '-q', '-b', 'feat/F0-ALPHA-001');
    commitIn(a, 'src/alpha/a.ts', 'export const a = 1;\n');
    git(remote, 'update-ref', '-d', 'refs/heads/ops/state');
    const r = await srv.call('publish_handoff', { ticket_id: 'F0-ALPHA-001', summary: 'hecho', evidence: EVIDENCE });
    assert.equal(r.data.error, 'STATE_MISSING', JSON.stringify(r.data));
    assert.match(r.data.message, /npm run bus:init/);
    assert.equal(gateCalls(log).length, 0);
    assert.equal(remoteHas(remote, 'refs/heads/feat/F0-ALPHA-001'), false);
  });
});

describe('H6: el HEAD que se sube es el que evaluó la compuerta', () => {
  test('si el árbol cambia de commit mientras corre la compuerta, no se sube nada', async () => {
    const repos = makeRepos({ clones: 1 });
    const [a] = repos.roots;
    const dir = tempDir('vektor-bus-copia-');
    // Compuerta que simula un cambio concurrente: confirma un commit nuevo en el árbol evaluado.
    const gate = [
      "import { execFileSync } from 'node:child_process';",
      "import { writeFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      'export async function runGate({ root }) {',
      "  writeFileSync(join(root, 'src', 'alpha', 'tarde.ts'), 'export const t = 1;\\n');",
      "  const g = (...x) => execFileSync('git', x, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });",
      "  g('add', '-A'); g('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'durante la compuerta');",
      "  return { passed: true, report: 'ok' };",
      '}',
      '',
    ].join('\n');
    const { mcp } = copyBusTo(dir, { gate });
    const srv = startServer(mcp, { VEKTOR_REPO_ROOT: a, VEKTOR_ORCHESTRATOR: 'claude' });
    await runOp(a, 'claim', { ticket_id: 'F0-ALPHA-001' }, { orchestrator: 'claude' });
    const wt = join(tempDir('vektor-wt-'), 'agent-1');
    git(a, 'worktree', 'add', '-q', '-b', 'wt/agent-1', wt, 'origin/develop');
    commitIn(wt, 'src/alpha/a.ts', 'export const a = 1;\n');
    const r = await srv.call('publish_handoff', { ticket_id: 'F0-ALPHA-001', summary: 'hecho', evidence: EVIDENCE, worktree_path: wt });
    assert.equal(r.isError, true, JSON.stringify(r.data));
    assert.equal(r.data.error, 'TREE_CHANGED', JSON.stringify(r.data));
    assert.equal(remoteHas(repos.remote, 'refs/heads/feat/F0-ALPHA-001'), false);
    assert.equal(readState(a).state.board.tickets['F0-ALPHA-001'].status, 'claimed');
  });
});

describe('H5: una lectura con ops/state borrada no borra el rastro de que existió', () => {
  async function deletedAndPruned() {
    const { roots, remote } = makeRepos({ clones: 1 });
    const [a] = roots;
    const claimed = await runOp(a, 'claim', { ticket_id: 'F0-ALPHA-001' }, { orchestrator: 'claude' });
    git(remote, 'update-ref', '-d', 'refs/heads/ops/state');
    // fetch.prune (o git fetch --prune / git remote prune) borra también el ref de seguimiento.
    git(a, 'fetch', '-q', '--prune', 'origin');
    assert.equal(spawnSync('git', ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/ops/state'], { cwd: a }).status, 1);
    return { a, remote, claimed };
  }

  test('sync (como el hook de inicio de sesión) y después init sin persona: CONFIRMATION_REQUIRED, no la crea vacía', async () => {
    const { a, remote, claimed } = await deletedAndPruned();
    const s = await syncBus(a);
    assert.equal(s.exists, false);
    await assert.rejects(initBus(a), (e) => e.code === 'CONFIRMATION_REQUIRED' && e.message.includes(claimed.commit.slice(0, 12)));
    assert.equal(remoteHas(remote, 'refs/heads/ops/state'), false);
  });

  test('status por CLI y después init sin terminal: nunca la crea vacía en silencio', async () => {
    const { a, remote } = await deletedAndPruned();
    const quiet = { write() {} };
    assert.equal(await main(['status', '--root', a], { stdout: quiet, stderr: quiet, env: cleanEnv(), tty: { interactive: false } }), 0);
    const view = JSON.parse(readFileSync(join(localRoot(a), 'view.json'), 'utf8'));
    assert.ok(view.last_known_ref, `la vista conserva el último ref conocido: ${JSON.stringify(view)}`);
    let err = '';
    const code = await main(['init', '--root', a], { stdout: quiet, stderr: { write: (x) => (err += x) }, env: cleanEnv(), tty: { interactive: false } });
    assert.equal(code, 1);
    assert.match(err, /CONFIRMATION_REQUIRED/);
    assert.equal(remoteHas(remote, 'refs/heads/ops/state'), false);
  });
});
