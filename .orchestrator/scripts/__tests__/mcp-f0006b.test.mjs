// F0-006b (refuerzo del bus), servidor MCP:
//  - punto 1: publish_handoff desde un worktree (worktree_path), con la
//    compuerta sobre ese árbol y push de su HEAD a feat/<ID> sin forzar;
//  - punto 2: la definición que recibe la compuerta sale de definitions_ref,
//    no del árbol de trabajo del agente.
// El servidor se lanza desde una copia del bus con una compuerta falsa
// (no depende de que quality-gate.mjs exista en el repo).

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

import { readState } from '../lib/git-state.mjs';
import {
  TICKETS, TIME_FACTOR, cleanEnv, cleanupTemps, copyBusTo, fakeGateSource, gateCalls, git, makeRepos, repoSnapshot, tempDir, write,
} from './git-state-fixture.test.mjs';

const servers = [];
after(() => {
  for (const s of servers) s.close();
  cleanupTemps();
});

function startServer(script, env) {
  const child = spawn(process.execPath, [script], { env: cleanEnv(env), stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = [];
  const waiting = new Map();
  let stderr = '';
  let nextId = 1;
  child.stderr.on('data', (d) => (stderr += d));
  createInterface({ input: child.stdout }).on('line', (line) => {
    lines.push(line);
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
    lines,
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

const real = (p) => realpathSync.native(p).toLowerCase();
const EVIDENCE = [{ ac_id: 'AC1', evidence: 'node -e 0 -> 0' }, { ac_id: 'AC2', evidence: 'visto' }];

/** Clones, copia del bus con compuerta falsa y servidor de Claude sobre el clon A. */
function setup(opts = {}) {
  const repos = makeRepos(opts);
  const dir = tempDir('vektor-bus-copia-');
  const log = join(dir, 'gate-calls.jsonl');
  const { mcp } = copyBusTo(dir, { gate: fakeGateSource(log) });
  const srv = startServer(mcp, { VEKTOR_REPO_ROOT: repos.roots[0], VEKTOR_ORCHESTRATOR: 'claude' });
  return { ...repos, a: repos.roots[0], srv, log, mcp };
}

function commitIn(root, rel, content, msg = 'cambio') {
  write(root, rel, content);
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', msg);
  return git(root, 'rev-parse', 'HEAD');
}

function addWorktree(a, branch, name = 'agent-1') {
  const wt = join(tempDir('vektor-wt-'), name);
  git(a, 'worktree', 'add', '-q', '-b', branch, wt);
  return wt;
}

describe('punto 1: publish_handoff desde un worktree', () => {
  test('la herramienta documenta worktree_path (opcional)', async () => {
    const { srv } = setup({ clones: 1 });
    const list = await srv.request('tools/list', {});
    const pub = list.result.tools.find((t) => t.name === 'publish_handoff');
    assert.ok(pub.inputSchema.properties.worktree_path, 'worktree_path en el esquema');
    assert.deepEqual(pub.inputSchema.required, ['ticket_id', 'summary', 'evidence']);
    assert.match(pub.description, /worktree_path/);
    assert.match(pub.inputSchema.properties.worktree_path.description, /absoluta/);
  });

  test('subagente en wt/<algo>: compuerta sobre su árbol y push de su HEAD a feat/<ID>', async () => {
    const { a, srv, log, remote } = setup({ clones: 1 });
    const mainBefore = repoSnapshot(a);
    const wt = addWorktree(a, 'wt/agent-1');
    const head = commitIn(wt, 'src/alpha/a.ts', 'export const a = 1;\n');
    assert.equal((await srv.call('claim_ticket', { ticket_id: 'F0-ALPHA-001' })).isError, false);
    const pub = await srv.call('publish_handoff', { ticket_id: 'F0-ALPHA-001', summary: 'hecho', evidence: EVIDENCE, worktree_path: wt });
    assert.equal(pub.isError, false, JSON.stringify(pub.data));
    assert.equal(pub.data.status, 'review');
    assert.equal(pub.data.commit, head);
    assert.equal(pub.data.branch, 'feat/F0-ALPHA-001');
    assert.equal(git(remote, 'rev-parse', 'refs/heads/feat/F0-ALPHA-001'), head, 'HEAD del worktree publicado como feat/<ID>');
    const calls = gateCalls(log);
    assert.equal(calls.length, 1);
    assert.equal(real(calls[0].root), real(wt), 'la compuerta evalúa el worktree, no el checkout principal');
    assert.equal(calls[0].head, head);
    const entry = readState(a).state.handoffs['F0-ALPHA-001'].find((e) => e.to === 'review');
    assert.equal(entry.commit, head);
    assert.deepEqual(repoSnapshot(a), mainBefore, 'el checkout principal no se toca');
  });

  test('sin worktree_path y con la raíz del servidor en feat/<ID>: usa la raíz', async () => {
    const { a, srv, log, remote } = setup({ clones: 1 });
    git(a, 'checkout', '-q', '-b', 'feat/F0-ALPHA-001');
    const head = commitIn(a, 'src/alpha/a.ts', 'export const a = 2;\n');
    await srv.call('claim_ticket', { ticket_id: 'F0-ALPHA-001' });
    const pub = await srv.call('publish_handoff', { ticket_id: 'F0-ALPHA-001', summary: 'hecho', evidence: EVIDENCE });
    assert.equal(pub.isError, false, JSON.stringify(pub.data));
    assert.equal(real(gateCalls(log)[0].root), real(a));
    assert.equal(git(remote, 'rev-parse', 'refs/heads/feat/F0-ALPHA-001'), head);
  });

  test('rechazos: ruta relativa o inexistente, otro repo, checkout de otro ticket, cambios sin confirmar, rama remota divergente, compuerta en rojo', async () => {
    const { a, roots, srv, log, remote } = setup({ clones: 2 });
    const b = roots[1];
    await srv.call('claim_ticket', { ticket_id: 'F0-ALPHA-001' });
    const publish = (worktree_path) => srv.call('publish_handoff', { ticket_id: 'F0-ALPHA-001', summary: 'hecho', evidence: EVIDENCE, worktree_path });

    const rel = await publish('relativo/wt');
    assert.equal(rel.data.error, 'BAD_ARGUMENT');
    assert.match(rel.data.message, /absoluta/);
    const missing = await publish(join(tempDir('vektor-nada-'), 'no-existe'));
    assert.equal(missing.data.error, 'WORKTREE_INVALID');

    // Otro clon del mismo remoto = otro repositorio local.
    git(b, 'checkout', '-q', '-b', 'wt/agent-9');
    const foreign = await publish(b);
    assert.equal(foreign.data.error, 'WORKTREE_FOREIGN', JSON.stringify(foreign.data));

    // Worktree en la rama de otro ticket.
    const other = addWorktree(a, 'feat/F0-DELTA-001', 'delta');
    const mismatch = await publish(other);
    assert.equal(mismatch.data.error, 'ACTIVE_TICKET_MISMATCH', JSON.stringify(mismatch.data));
    // Carpeta con el nombre de otro ticket aunque la rama sea wt/*.
    const named = addWorktree(a, 'wt/x', 'F0-DELTA-001');
    assert.equal((await publish(named)).data.error, 'ACTIVE_TICKET_MISMATCH');

    // Cambios sin confirmar.
    const wt = addWorktree(a, 'wt/agent-1');
    commitIn(wt, 'src/alpha/a.ts', 'export const a = 1;\n');
    write(wt, 'src/alpha/sucio.ts', 'export {};\n');
    const dirty = await publish(wt);
    assert.equal(dirty.data.error, 'UNCOMMITTED_CHANGES', JSON.stringify(dirty.data));
    git(wt, 'add', '-A');
    git(wt, 'commit', '-q', '-m', 'limpio');

    // Otro empujó a feat/F0-ALPHA-001 algo que no es ancestro de este HEAD.
    git(b, 'checkout', '-q', '-b', 'feat/F0-ALPHA-001', 'origin/develop');
    const theirs = commitIn(b, 'src/alpha/b.ts', 'export const b = 1;\n');
    git(b, 'push', '-q', 'origin', 'feat/F0-ALPHA-001');
    const diverged = await publish(wt);
    assert.equal(diverged.data.error, 'BRANCH_DIVERGED', JSON.stringify(diverged.data));
    assert.match(diverged.data.message, /no es antecesor|no contiene/);
    assert.equal(git(remote, 'rev-parse', 'refs/heads/feat/F0-ALPHA-001'), theirs, 'no se forzó');
    assert.equal(gateCalls(log).length, 0, 'ningún rechazo llegó a gastar la compuerta');

    // Integra lo remoto y la compuerta falla: se registra el intento y no se sube nada.
    git(wt, 'fetch', '-q', 'origin', 'feat/F0-ALPHA-001');
    git(wt, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'merge', '-q', '--no-edit', 'FETCH_HEAD');
    commitIn(wt, 'GATE_FAIL', 'x\n');
    const red = await publish(wt);
    assert.equal(red.data.error, 'GATE_FAILED', JSON.stringify(red.data));
    assert.equal(gateCalls(log).length, 1);
    assert.equal(git(remote, 'rev-parse', 'refs/heads/feat/F0-ALPHA-001'), theirs);
    assert.equal(readState(a).state.board.tickets['F0-ALPHA-001'].gate_attempts, 1);
  });
});

describe('punto 2: la compuerta recibe la definición del ref confirmado', () => {
  test('un agente que amplía allowed_files en su rama no cambia la definición que ve el bus', async () => {
    const { a, srv, log } = setup({ clones: 1, config: { definitions_ref: 'origin/develop' } });
    const wt = addWorktree(a, 'wt/agent-2');
    const widened = TICKETS.map((t) => (t.id === 'F0-ALPHA-001' ? { ...t, allowed_files: ['**'] } : t));
    write(wt, '.orchestrator/contracts/tickets/F0.json', { schema_version: 1, tickets: widened });
    commitIn(wt, 'src/alpha/a.ts', 'export const a = 3;\n');
    // También el checkout principal (raíz del servidor) tiene las definiciones tocadas sin confirmar.
    write(a, '.orchestrator/contracts/tickets/F0.json', { schema_version: 1, tickets: widened });
    const claim = await srv.call('claim_ticket', { ticket_id: 'F0-ALPHA-001' });
    assert.deepEqual(claim.data.allowed_files, ['src/alpha/**']);
    const pub = await srv.call('publish_handoff', { ticket_id: 'F0-ALPHA-001', summary: 'hecho', evidence: EVIDENCE, worktree_path: wt });
    assert.equal(pub.isError, false, JSON.stringify(pub.data));
    assert.deepEqual(gateCalls(log)[0].allowed_files, ['src/alpha/**']);
    const rb = await srv.call('read_board', {});
    assert.equal(rb.data.definitions_source, 'ref');
  });
});
