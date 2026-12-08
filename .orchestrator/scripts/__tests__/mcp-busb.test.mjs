// Correcciones BUS-b del servidor MCP (punto 2): dispatch_to_gemini con
// intent review aceptaba read_context y assigned_subagent arbitrarios del
// llamante (p. ej. read_context [".env.local"] y otro revisor), y
// dispatch_to_claude, cualquier subagente de Claude aunque el ticket fuese de
// otro. Servidor como proceso hijo sobre repos SHA-256 temporales.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

import { readState } from '../lib/git-state.mjs';
import { MCP, TIME_FACTOR, cleanEnv, cleanupTemps, makeRepos } from './git-state-fixture.test.mjs';

const servers = [];
after(() => {
  for (const s of servers) s.close();
  cleanupTemps();
});

function startServer(env) {
  const child = spawn(process.execPath, [MCP], { env: cleanEnv(env), stdio: ['pipe', 'pipe', 'pipe'] });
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
        const timer = setTimeout(() => reject(new Error(`sin respuesta a ${method} (stderr: ${stderr})`)), 60_000 * TIME_FACTOR);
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

const ALPHA = 'F0-ALPHA-001'; // de Claude, hud-frontend-builder, read_context ['PROJECT_CONSTITUTION.md']
const GAMMA = 'F0-GAMMA-001'; // de Gemini, vektor-architect
const envelopeOf = (root, to, id) => readState(root).state.queues[`to-${to}`].envelopes.find((e) => e.envelope_id === id);

describe('punto 2: dispatch_to_gemini (review) no admite read_context ni revisor arbitrarios', () => {
  test('otro revisor o read_context fuera de la definición: BAD_ARGUMENT con el motivo, sin encolar nada', async () => {
    const { roots } = makeRepos({ clones: 1 });
    const [a] = roots;
    const srv = startServer({ VEKTOR_REPO_ROOT: a, VEKTOR_ORCHESTRATOR: 'claude' });

    const other = await srv.call('dispatch_to_gemini', { ticket_id: ALPHA, intent: 'review', assigned_subagent: 'oauth-security-auditor' });
    assert.equal(other.isError, true);
    assert.equal(other.data.error, 'BAD_ARGUMENT');
    assert.match(other.data.message, /vektor-architect/);

    const leak = await srv.call('dispatch_to_gemini', {
      ticket_id: ALPHA, intent: 'review', assigned_subagent: 'vektor-architect', read_context: ['PROJECT_CONSTITUTION.md', '.ENV.local'],
    });
    assert.equal(leak.isError, true);
    assert.equal(leak.data.error, 'BAD_ARGUMENT');
    assert.match(leak.data.message, /read_context/);
    assert.match(leak.data.message, /\.ENV\.local/);
    assert.deepEqual(readState(a).state.queues['to-gemini'].envelopes, [], 'nada se encola');
  });

  test('read_context vacío u omitido toma el de la definición; un subconjunto se respeta; el revisor se fija', async () => {
    const { roots } = makeRepos({ clones: 1 });
    const [a] = roots;
    const srv = startServer({ VEKTOR_REPO_ROOT: a, VEKTOR_ORCHESTRATOR: 'claude' });

    const omitted = await srv.call('dispatch_to_gemini', { ticket_id: ALPHA, intent: 'review' });
    assert.equal(omitted.isError, false, JSON.stringify(omitted.data));
    let env = envelopeOf(a, 'gemini', omitted.data.envelope_id);
    assert.equal(env.assigned_subagent, 'vektor-architect', 'sin assigned_subagent, el bus fija el revisor');
    assert.deepEqual(env.read_context, ['PROJECT_CONSTITUTION.md']);

    const empty = await srv.call('dispatch_to_gemini', { ticket_id: ALPHA, intent: 'review', assigned_subagent: 'vektor-architect', read_context: [] });
    assert.equal(empty.isError, false, JSON.stringify(empty.data));
    env = envelopeOf(a, 'gemini', empty.data.envelope_id);
    assert.deepEqual(env.read_context, ['PROJECT_CONSTITUTION.md'], 'vacío = el de la definición');

    const subset = await srv.call('dispatch_to_gemini', {
      ticket_id: ALPHA, intent: 'review', assigned_subagent: 'vektor-architect', read_context: ['PROJECT_CONSTITUTION.md'],
    });
    assert.equal(subset.isError, false, JSON.stringify(subset.data));
    assert.deepEqual(envelopeOf(a, 'gemini', subset.data.envelope_id).read_context, ['PROJECT_CONSTITUTION.md']);
  });
});

describe('punto 2: dispatch_to_claude exige el subagente de la definición del ticket', () => {
  test('ticket de Claude: solo su assigned_subagent; read_context, subconjunto de la definición', async () => {
    const { roots } = makeRepos({ clones: 1 });
    const [a] = roots;
    const srv = startServer({ VEKTOR_REPO_ROOT: a, VEKTOR_ORCHESTRATOR: 'gemini' });

    const wrong = await srv.call('dispatch_to_claude', { ticket_id: ALPHA, intent: 'build', assigned_subagent: 'workers-backend-builder' });
    assert.equal(wrong.isError, true);
    assert.equal(wrong.data.error, 'BAD_ARGUMENT');
    assert.match(wrong.data.message, /hud-frontend-builder/);

    const ctx = await srv.call('dispatch_to_claude', {
      ticket_id: ALPHA, intent: 'build', assigned_subagent: 'hud-frontend-builder', read_context: ['docs/otro.md'],
    });
    assert.equal(ctx.data.error, 'BAD_ARGUMENT');
    assert.match(ctx.data.message, /docs\/otro\.md/);
    assert.deepEqual(readState(a).state.queues['to-claude'].envelopes, []);

    const ok = await srv.call('dispatch_to_claude', { ticket_id: ALPHA, intent: 'build' });
    assert.equal(ok.isError, false, JSON.stringify(ok.data));
    const env = envelopeOf(a, 'claude', ok.data.envelope_id);
    assert.equal(env.assigned_subagent, 'hud-frontend-builder');
    assert.deepEqual(env.read_context, ['PROJECT_CONSTITUTION.md']);
  });

  test('ticket de Gemini revisado por Claude: el revisor de Claude (db-qa-gatekeeper)', async () => {
    const { roots } = makeRepos({ clones: 1 });
    const [a] = roots;
    const srv = startServer({ VEKTOR_REPO_ROOT: a, VEKTOR_ORCHESTRATOR: 'gemini' });
    const wrong = await srv.call('dispatch_to_claude', { ticket_id: GAMMA, intent: 'review', assigned_subagent: 'hud-frontend-builder' });
    assert.equal(wrong.data.error, 'BAD_ARGUMENT');
    assert.match(wrong.data.message, /db-qa-gatekeeper/);
    const ok = await srv.call('dispatch_to_claude', { ticket_id: GAMMA, intent: 'review', assigned_subagent: 'db-qa-gatekeeper' });
    assert.equal(ok.isError, false, JSON.stringify(ok.data));
    assert.deepEqual(envelopeOf(a, 'claude', ok.data.envelope_id).read_context, []);
  });
});
