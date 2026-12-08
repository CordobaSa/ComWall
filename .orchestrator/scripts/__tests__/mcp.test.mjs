// Pruebas del servidor MCP agent-bus-mcp.mjs lanzado como proceso hijo que
// habla JSON-RPC 2.0 por líneas, sobre repos SHA-256 temporales.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

import { readState } from '../lib/git-state.mjs';
import {
  MACHINE_A, MCP, TIME_FACTOR, cleanEnv, cleanupTemps, copyBusTo, git, makeRepos, repoSnapshot, tempDir, write,
} from './git-state-fixture.test.mjs';

const servers = [];
after(() => {
  for (const s of servers) s.close();
  cleanupTemps();
});

/**
 * Copia del bus SIN quality-gate.mjs: estas pruebas fijan el comportamiento
 * sin compuerta aunque el repo ya tenga la de F0-008.
 */
let gatelessMcp;
const noGate = () => (gatelessMcp ??= copyBusTo(tempDir('vektor-bus-sin-compuerta-')).mcp);

/** Cliente mínimo: envía líneas JSON y empareja respuestas por id. */
function startServer(env, script = MCP) {
  const child = spawn(process.execPath, [script], { env: cleanEnv(env), stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = [];
  const waiting = new Map();
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  createInterface({ input: child.stdout }).on('line', (line) => {
    lines.push(line);
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return; // la prueba de "solo JSON" lo detecta
    }
    for (const m of Array.isArray(msg) ? msg : [msg]) {
      const w = waiting.get(m.id);
      if (w) {
        waiting.delete(m.id);
        w(m);
      }
    }
  });
  let nextId = 1;
  const srv = {
    child,
    lines,
    get stderr() {
      return stderr;
    },
    sendRaw(text) {
      child.stdin.write(text + '\n');
    },
    request(method, params, id = nextId++) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`sin respuesta a ${method} (stderr: ${stderr})`)), 60_000 * TIME_FACTOR);
        waiting.set(id, (m) => {
          clearTimeout(timer);
          resolve(m);
        });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }) + '\n');
      });
    },
    notify(method, params) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }) + '\n');
    },
    async call(name, args) {
      const res = await srv.request('tools/call', { name, arguments: args });
      assert.ok(res.result, JSON.stringify(res));
      assert.equal(res.result.content[0].type, 'text');
      return { isError: !!res.result.isError, data: JSON.parse(res.result.content[0].text) };
    },
    close() {
      if (child.exitCode === null) child.stdin.end();
    },
    closed() {
      return new Promise((resolve) => (child.exitCode !== null ? resolve(child.exitCode) : child.on('exit', resolve)));
    },
  };
  servers.push(srv);
  return srv;
}

function assertOnlyJson(srv) {
  for (const line of srv.lines) {
    assert.doesNotThrow(() => JSON.parse(line), `línea no JSON en stdout: ${line}`);
    const m = JSON.parse(line);
    for (const x of Array.isArray(m) ? m : [m]) assert.equal(x.jsonrpc, '2.0');
  }
}

describe('protocolo', () => {
  test('initialize, notificaciones, ping, tools/list y métodos desconocidos', async () => {
    const { roots } = makeRepos({ clones: 1 });
    const srv = startServer({ VEKTOR_REPO_ROOT: roots[0], VEKTOR_ORCHESTRATOR: 'claude' });

    for (const v of ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']) {
      const r = await srv.request('initialize', { protocolVersion: v, capabilities: {}, clientInfo: { name: 'prueba', version: '1' } });
      assert.equal(r.result.protocolVersion, v);
    }
    const init = await srv.request('initialize', { protocolVersion: '2099-01-01', capabilities: {} });
    assert.equal(init.result.protocolVersion, '2025-06-18');
    assert.ok(init.result.capabilities.tools);
    assert.equal(init.result.serverInfo.name, 'agent-bus');

    const before = srv.lines.length;
    srv.notify('notifications/initialized');
    const ping = await srv.request('ping');
    assert.deepEqual(ping.result, {});
    assert.equal(srv.lines.length, before + 1, 'las notificaciones no tienen respuesta');

    const list = await srv.request('tools/list', {});
    const tools = list.result.tools;
    assert.deepEqual(tools.map((t) => t.name).sort(), ['claim_ticket', 'dispatch_to_claude', 'dispatch_to_gemini', 'publish_handoff', 'read_board']);
    for (const t of tools) {
      assert.equal(t.inputSchema.type, 'object', t.name);
      assert.ok(t.description.length > 20, t.name);
    }
    const dispatch = tools.find((t) => t.name === 'dispatch_to_claude');
    assert.ok(!('allowed_files' in dispatch.inputSchema.properties), 'el llamante no puede fijar allowed_files');
    assert.deepEqual(tools.find((t) => t.name === 'publish_handoff').inputSchema.required, ['ticket_id', 'summary', 'evidence']);

    // Antigravity envía server/discover: debe recibir -32601.
    const disc = await srv.request('server/discover', {});
    assert.equal(disc.error.code, -32601);
    const unknownTool = await srv.request('tools/call', { name: 'reset_circuit', arguments: {} });
    assert.equal(unknownTool.error.code, -32602);
    srv.sendRaw('esto no es json');
    srv.sendRaw('');
    const after = await srv.request('ping', undefined, 'id-texto');
    assert.equal(after.id, 'id-texto');
    assert.ok(srv.lines.some((l) => JSON.parse(l).error?.code === -32700));
    const batch = new Promise((resolve) => {
      const n = srv.lines.length;
      const check = setInterval(() => {
        if (srv.lines.length > n) {
          clearInterval(check);
          resolve(JSON.parse(srv.lines[n]));
        }
      }, 20);
    });
    srv.sendRaw(JSON.stringify([{ jsonrpc: '2.0', id: 900, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/x' }]));
    assert.deepEqual(await batch, [{ jsonrpc: '2.0', id: 900, result: {} }]);

    srv.close();
    assert.equal(await srv.closed(), 0, 'termina limpio al cerrar stdin');
    assertOnlyJson(srv);
  });
});

describe('herramientas sobre un repo real', () => {
  test('claim_ticket, read_board y dispatch_to_gemini sin tocar el árbol de trabajo', async () => {
    const { roots, remote } = makeRepos();
    const [a] = roots;
    const before = repoSnapshot(a);
    const srv = startServer({ VEKTOR_REPO_ROOT: a, VEKTOR_ORCHESTRATOR: 'claude' }, noGate());
    await srv.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    srv.notify('notifications/initialized');

    const claim = await srv.call('claim_ticket', { ticket_id: 'F0-ALPHA-001' });
    assert.equal(claim.isError, false, JSON.stringify(claim.data));
    assert.equal(claim.data.status, 'claimed');
    assert.equal(claim.data.lease.machine_id, MACHINE_A);
    assert.equal(claim.data.lease.orchestrator, 'claude');
    assert.deepEqual(claim.data.allowed_files, ['src/alpha/**']);
    const board = JSON.parse(git(remote, 'show', 'ops/state:board.json'));
    assert.equal(board.tickets['F0-ALPHA-001'].status, 'claimed');

    const again = await srv.call('claim_ticket', { ticket_id: 'F0-BETA-001' });
    assert.equal(again.isError, true);
    assert.equal(again.data.error, 'OVERLAP');
    assert.match(again.data.message, /solaparse/);

    const bad = await srv.call('claim_ticket', {});
    assert.equal(bad.isError, true);
    assert.equal(bad.data.error, 'BAD_ARGUMENT');

    // Claude devuelve trabajo a Gemini.
    const d = await srv.call('dispatch_to_gemini', {
      ticket_id: 'F0-ALPHA-001',
      intent: 'review',
      assigned_subagent: 'vektor-architect',
      findings: [{ file: 'src/alpha/a.ts', text: 'revisar' }],
      allowed_files: ['**'],
    });
    assert.equal(d.isError, true, 'allowed_files no es un argumento aceptado');
    assert.match(d.data.message, /allowed_files no se acepta/);
    const d2 = await srv.call('dispatch_to_gemini', {
      ticket_id: 'F0-ALPHA-001',
      intent: 'review',
      assigned_subagent: 'vektor-architect',
      findings: [{ file: 'src/alpha/a.ts', text: 'revisar' }],
    });
    assert.equal(d2.isError, false, JSON.stringify(d2.data));
    assert.match(d2.data.envelope_id, /^env_/);
    assert.equal(d2.data.hop_count, 0);
    assert.deepEqual(d2.data.allowed_files, ['src/alpha/**']);
    const bad2 = await srv.call('dispatch_to_gemini', { ticket_id: 'F0-ALPHA-001', intent: 'review', assigned_subagent: 'hud-frontend-builder' });
    assert.equal(bad2.isError, true);
    assert.equal(bad2.data.error, 'BAD_ARGUMENT');
    assert.match(bad2.data.message, /assigned_subagent: debe ser uno de/);

    const rb = await srv.call('read_board', {});
    assert.equal(rb.isError, false);
    assert.equal(rb.data.caller, 'claude');
    assert.equal(rb.data.stale, false);
    assert.equal(rb.data.tickets.find((t) => t.id === 'F0-ALPHA-001').status, 'claimed');
    assert.deepEqual(rb.data.tickets.find((t) => t.id === 'F0-GAMMA-001').missing_dependencies, ['F0-ALPHA-001']);
    assert.deepEqual(rb.data.pending_for_caller, [], 'el sobre era para gemini');

    // Sin compuerta (F0-008 aún no existe) y sin permiso de config: rechazo claro.
    const pub = await srv.call('publish_handoff', {
      ticket_id: 'F0-ALPHA-001',
      summary: 'hecho',
      evidence: [{ ac_id: 'AC1', evidence: 'a' }, { ac_id: 'AC2', evidence: 'b' }],
    });
    assert.equal(pub.isError, true);
    assert.equal(pub.data.error, 'GATE_UNAVAILABLE');
    assert.match(pub.data.message, /quality-gate\.mjs/);
    assert.equal(readState(a).state.board.tickets['F0-ALPHA-001'].status, 'claimed', 'no se publicó nada');

    srv.close();
    await srv.closed();
    assertOnlyJson(srv);
    assert.deepEqual(repoSnapshot(a), before);
  });

  test('Gemini ve sus sobres en read_board; sin VEKTOR_ORCHESTRATOR no se escribe', async () => {
    const { roots } = makeRepos({ clones: 1 });
    const [a] = roots;
    const g = startServer({ VEKTOR_REPO_ROOT: a, VEKTOR_ORCHESTRATOR: 'gemini' });
    const d = await g.call('dispatch_to_claude', { ticket_id: 'F0-DELTA-001', intent: 'build', assigned_subagent: 'workers-backend-builder' });
    assert.equal(d.isError, false, JSON.stringify(d.data));
    const anon = startServer({ VEKTOR_REPO_ROOT: a });
    const rb = await anon.call('read_board', {});
    assert.equal(rb.isError, false);
    assert.equal(rb.data.caller, null);
    const c = await anon.call('claim_ticket', { ticket_id: 'F0-ALPHA-001' });
    assert.equal(c.isError, true);
    assert.equal(c.data.error, 'UNKNOWN_CALLER');
    const cl = startServer({ VEKTOR_REPO_ROOT: a, VEKTOR_ORCHESTRATOR: 'claude' });
    const mine = await cl.call('read_board', {});
    assert.equal(mine.data.pending_for_caller.length, 1);
    assert.equal(mine.data.pending_for_caller[0].ticket_id, 'F0-DELTA-001');
    for (const s of [g, anon, cl]) {
      s.close();
      await s.closed();
      assertOnlyJson(s);
    }
  });

  test('publish_handoff con allow_publish_without_gate: sube la rama y encola la revisión', async () => {
    const { roots, remote } = makeRepos({ clones: 1, config: { allow_publish_without_gate: true } });
    const [a] = roots;
    git(a, 'checkout', '-q', '-b', 'feat/F0-ALPHA-001');
    write(a, 'src/alpha/a.ts', 'export const a = 1;\n');
    git(a, 'add', '-A');
    git(a, 'commit', '-q', '-m', 'alpha');
    const head = git(a, 'rev-parse', 'HEAD');
    const srv = startServer({ VEKTOR_REPO_ROOT: a, VEKTOR_ORCHESTRATOR: 'claude' }, noGate());

    // Desde la rama feat/F0-ALPHA-001 no se puede operar sobre otro ticket.
    const other = await srv.call('claim_ticket', { ticket_id: 'F0-DELTA-001' });
    assert.equal(other.data.error, 'ACTIVE_TICKET_MISMATCH');

    assert.equal((await srv.call('claim_ticket', { ticket_id: 'F0-ALPHA-001' })).isError, false);
    const missing = await srv.call('publish_handoff', { ticket_id: 'F0-ALPHA-001', summary: 'hecho', evidence: [{ ac_id: 'AC1', evidence: 'a' }] });
    assert.equal(missing.data.error, 'EVIDENCE_MISSING');
    const pub = await srv.call('publish_handoff', {
      ticket_id: 'F0-ALPHA-001',
      summary: 'hecho',
      evidence: [{ ac_id: 'AC1', evidence: 'node -e 0 -> 0' }, { ac_id: 'AC2', evidence: 'visto' }],
    });
    assert.equal(pub.isError, false, JSON.stringify(pub.data));
    assert.equal(pub.data.status, 'review');
    assert.equal(pub.data.to, 'gemini');
    assert.equal(pub.data.commit, head);
    assert.equal(git(remote, 'rev-parse', 'refs/heads/feat/F0-ALPHA-001'), head, 'rama subida');
    const s = readState(a).state;
    const env = s.queues['to-gemini'].envelopes[0];
    assert.equal(env.envelope_id, pub.data.envelope_id);
    assert.equal(env.intent, 'review');
    assert.equal(env.assigned_subagent, 'vektor-architect');
    const entry = s.handoffs['F0-ALPHA-001'].find((e) => e.to === 'review');
    assert.equal(entry.commit, head);
    assert.match(entry.gate.report, /sin compuerta/);
    srv.close();
    await srv.closed();
    assertOnlyJson(srv);
  });
});
