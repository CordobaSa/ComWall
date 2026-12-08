// Pruebas de gemini-review.mjs (F0-007): veredicto, paquete de revisión,
// transporte agy simulado, respaldo por la API de Gemini (servidor HTTP local)
// y aplicación del veredicto con las operaciones del bus, sobre repos SHA-256
// temporales. Nunca se lanzan agy, gh ni la API reales.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

import { reviewEnvelope, parseVerdict, truncateDiff, buildReviewPackage, applyVerdict } from '../gemini-review.mjs';
import { TICKETS, cleanupTemps } from './git-state-fixture.test.mjs';
import { ALPHA, board, copySetup, dispatchBuild, envelopes, lines, publishWithFake, setup, testEnv } from './fixtures/dispatch/helpers.mjs';

after(cleanupTemps);

const real = (p) => realpathSync.native(p).toLowerCase();

const templates = new Map();

/**
 * Repo con un handoff de ALPHA publicado y su sobre de revisión en cola. El
 * montaje (despacho + publicación simulada) se hace una vez por variante y
 * cada prueba trabaja sobre una copia independiente.
 */
async function withPendingReview(opts = {}) {
  const key = JSON.stringify(opts);
  if (!templates.has(key)) {
    const t = setup(opts);
    await dispatchBuild(t.root);
    const r = await publishWithFake(t);
    assert.equal(r.code, 0, `el simulador de claude debía publicar: ${r.stdout} ${r.stderr}`);
    templates.set(key, t);
  }
  const ctx = copySetup(templates.get(key));
  const state = board(ctx.root);
  const review = envelopes(state, 'to-gemini').at(-1);
  assert.equal(review.status, 'queued');
  assert.equal(review.intent, 'review');
  return { ctx, review };
}

describe('parseVerdict', () => {
  test('acepta un veredicto válido dentro de un bloque ```json', () => {
    const v = parseVerdict('Aquí va:\n```json\n{"verdict":"approve","summary":"ok","findings":[]}\n```');
    assert.equal(v.ok, true);
    assert.equal(v.verdict.verdict, 'approve');
  });

  test('findings es opcional y vale [] por defecto', () => {
    const v = parseVerdict('{"verdict":"needs_browser_qa","summary":"verlo"}');
    assert.deepEqual(v.verdict.findings, []);
  });

  test('rechaza texto sin JSON, veredictos desconocidos, campos extra y hallazgos sin referencia', () => {
    assert.equal(parseVerdict('me parece bien').ok, false);
    assert.equal(parseVerdict('{"verdict":"maybe","summary":"x"}').ok, false);
    assert.equal(parseVerdict('{"verdict":"approve","summary":"x","extra":1}').ok, false);
    assert.equal(parseVerdict('{"verdict":"approve","summary":""}').ok, false);
    assert.equal(parseVerdict('{"verdict":"request_changes","summary":"x","findings":[{"severity":"major","text":"sin referencia"}]}').ok, false);
    assert.equal(parseVerdict('{"verdict":"request_changes","summary":"x","findings":[{"file":"../fuera.txt","severity":"major","text":"t"}]}').ok, false);
    assert.equal(parseVerdict('{"verdict":"request_changes","summary":"x","findings":[{"acceptance_id":"AC1","severity":"grave","text":"t"}]}').ok, false);
  });

  test('request_changes exige al menos un hallazgo', () => {
    const v = parseVerdict('{"verdict":"request_changes","summary":"x","findings":[]}');
    assert.equal(v.ok, false);
    assert.match(v.errors.join(' '), /sin hallazgos/);
  });
});

describe('truncateDiff', () => {
  const file = (name, kb) => `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n` + '+x\n'.repeat(kb * 341) ;

  test('corta por archivos completos y lista los omitidos', () => {
    const d = file('a.txt', 25) + file('b.txt', 25) + file('c.txt', 25);
    const t = truncateDiff(d, 60 * 1024);
    assert.equal(t.truncated, true);
    assert.ok(Buffer.byteLength(t.text) <= 60 * 1024);
    assert.deepEqual(t.omitted, ['c.txt']);
    assert.match(t.text, /a\/b\.txt/);
  });

  test('un solo archivo enorme se incluye recortado', () => {
    const t = truncateDiff(file('grande.txt', 200), 60 * 1024);
    assert.equal(t.truncated, true);
    assert.ok(Buffer.byteLength(t.text) <= 60 * 1024 + 100);
    assert.match(t.text, /recortado/);
  });

  test('un diff pequeño queda intacto', () => {
    const d = file('a.txt', 1);
    assert.deepEqual(truncateDiff(d), { text: d, truncated: false, omitted: [] });
  });
});

describe('revisión con agy simulado', () => {
  test('paquete: definición, contexto, compuerta y diff de feat/<ID> contra origin/develop', async () => {
    const { ctx, review } = await withPendingReview();
    const pkg = buildReviewPackage({ root: ctx.root, envelope: review, def: { ...TICKETS[0], depends_on: [], read_context: [] }, state: board(ctx.root) });
    assert.equal(pkg.meta.diff_ok, true);
    assert.match(pkg.prompt, /F0-ALPHA-001/);
    assert.match(pkg.prompt, /src\/alpha\/cambio-\d+\.txt/, 'el diff incluye el archivo cambiado');
    assert.match(pkg.prompt, /Compuerta simulada/);
    assert.match(pkg.prompt, /AC1: node --test \(simulado\)/);
    assert.match(pkg.prompt, /"verdict"/, 'incluye el esquema del veredicto');
    assert.doesNotMatch(pkg.prompt, /\{\{[A-Z_]+\}\}/, 'no quedan marcadores sin rellenar');
  });

  test('approve: consume el sobre, ticket a approved, PR hacia develop con gh y argumentos de agy correctos', async () => {
    const { ctx, review } = await withPendingReview();
    const env = testEnv(ctx, { CLAUDE_LEAK_CHECK: '1' });
    const r = await reviewEnvelope({ root: ctx.root, envelope: review, env });
    assert.equal(r.status, 'applied', JSON.stringify(r));
    assert.equal(r.verdict, 'approve');
    assert.equal(r.action, 'approved');
    assert.equal(r.pr.opened, true);

    const s = board(ctx.root);
    assert.equal(s.board.tickets[ALPHA].status, 'approved');
    const env0 = s.queues['to-gemini'].envelopes.find((e) => e.envelope_id === review.envelope_id);
    assert.equal(env0.status, 'consumed');
    assert.equal(env0.dispatched_by.machine_id, 'm_aaaaaaaa');

    const [agy] = lines(ctx.logs.agy);
    assert.equal(real(agy.cwd), real(ctx.root), 'agy se lanza desde la raíz del repo');
    assert.equal(agy.ndjson_user, true, 'prompt por stdin como NDJSON {"event":"user"}');
    const a = agy.argv;
    assert.ok(!a.includes('-p'), 'agy 1.5.25: -p toma un valor; con stream-json no se usa');
    assert.equal(a[a.indexOf('--agent') + 1], 'vektor-architect');
    assert.equal(a[a.indexOf('--input-format') + 1], 'stream-json');
    assert.equal(a[a.indexOf('--output-format') + 1], 'stream-json');
    assert.match(a[a.indexOf('--print-timeout') + 1], /^\d+s$/);
    assert.ok(!a[a.indexOf('--json-schema') + 1].includes('$ref'), '--json-schema con el veredicto sin $ref');
    assert.ok(a.includes('--log-file'));
    assert.deepEqual(JSON.parse(a[a.indexOf('--settings') + 1]), { permissions: { allow: ['mcp(agent-bus/*)'] } });

    const gh = lines(ctx.logs.gh);
    assert.deepEqual(gh[0].argv.slice(0, 2), ['pr', 'list']);
    const create = gh.find((g) => g.argv[1] === 'create').argv;
    assert.equal(create[create.indexOf('--base') + 1], 'develop');
    assert.equal(create[create.indexOf('--head') + 1], `feat/${ALPHA}`);
    assert.match(create[create.indexOf('--title') + 1], /^F0-ALPHA-001: Alpha$/);
    assert.ok(!create.includes('merge'), 'nunca fusiona');
  });

  test('approve con un PR ya abierto: no lo duplica', async () => {
    const { ctx, review } = await withPendingReview();
    const r = await reviewEnvelope({ root: ctx.root, envelope: review, env: testEnv(ctx, { FAKE_GH_EXISTING: '1' }) });
    assert.equal(r.action, 'approved');
    assert.equal(r.pr.opened, false);
    assert.ok(r.pr.existing);
    assert.equal(lines(ctx.logs.gh).filter((g) => g.argv[1] === 'create').length, 0);
  });

  test('approve sin gh: ticket aprobado, sin PR', async () => {
    const { ctx, review } = await withPendingReview();
    const r = await reviewEnvelope({ root: ctx.root, envelope: review, env: testEnv(ctx, { VEKTOR_GH_CMD: 'none' }) });
    assert.equal(r.action, 'approved');
    assert.equal(r.pr.opened, false);
    assert.equal(board(ctx.root).board.tickets[ALPHA].status, 'approved');
  });

  test('approve de un ticket con requires_browser_qa: awaiting_browser_qa y sin PR', async () => {
    const tickets = TICKETS.map((t) => (t.id === ALPHA ? { ...t, requires_browser_qa: true } : t));
    const { ctx, review } = await withPendingReview({ tickets });
    const r = await reviewEnvelope({ root: ctx.root, envelope: review, env: testEnv(ctx) });
    assert.equal(r.action, 'awaiting_browser_qa');
    assert.equal(board(ctx.root).board.tickets[ALPHA].status, 'awaiting_browser_qa');
    assert.equal(lines(ctx.logs.gh).length, 0);
  });

  test('needs_browser_qa: ticket a awaiting_browser_qa', async () => {
    const { ctx, review } = await withPendingReview();
    const r = await reviewEnvelope({ root: ctx.root, envelope: review, env: testEnv(ctx, { FAKE_AGY_MODE: 'needs_browser_qa' }) });
    assert.equal(r.action, 'awaiting_browser_qa');
    assert.equal(board(ctx.root).board.tickets[ALPHA].status, 'awaiting_browser_qa');
  });

  test('request_changes: sobre fix a Claude con los hallazgos, parent y hop_count calculado por el bus', async () => {
    const { ctx, review } = await withPendingReview();
    const r = await reviewEnvelope({ root: ctx.root, envelope: review, env: testEnv(ctx, { FAKE_AGY_MODE: 'request_changes' }) });
    assert.equal(r.action, 'fix_dispatched', JSON.stringify(r));
    const s = board(ctx.root);
    const fix = envelopes(s, 'to-claude').at(-1);
    assert.equal(fix.intent, 'fix');
    assert.equal(fix.status, 'queued');
    assert.equal(fix.from, 'gemini');
    assert.equal(fix.assigned_subagent, 'hud-frontend-builder');
    assert.equal(fix.parent_envelope_id, review.envelope_id);
    assert.equal(fix.hop_count, review.hop_count + 1);
    assert.deepEqual(fix.findings, [{ ac_id: 'AC1', severity: 'major', text: 'AC1 no tiene prueba que lo demuestre.' }]);
    assert.equal(s.board.tickets[ALPHA].status, 'in_progress');
  });

  test('request_changes con el circuito al límite: el bus lo rechaza y bloquea el ticket (no se reimplementa)', async () => {
    const { ctx, review } = await withPendingReview({ config: { max_hops: 2 } });
    const r = await reviewEnvelope({ root: ctx.root, envelope: review, env: testEnv(ctx, { FAKE_AGY_MODE: 'request_changes' }) });
    assert.equal(r.action, 'circuit_open');
    const s = board(ctx.root);
    assert.equal(s.board.tickets[ALPHA].circuit_open, true);
    assert.equal(s.board.tickets[ALPHA].status, 'blocked');
    assert.equal(envelopes(s, 'to-claude').filter((e) => e.intent === 'fix').length, 0);
    assert.equal(s.queues['to-gemini'].envelopes.find((e) => e.envelope_id === review.envelope_id).status, 'consumed');
  });

  test('dos revisiones a la vez del mismo sobre: solo una llega a Gemini', async () => {
    const { ctx, review } = await withPendingReview();
    const env = testEnv(ctx);
    const [a, b] = await Promise.all([reviewEnvelope({ root: ctx.root, envelope: review, env }), reviewEnvelope({ root: ctx.root, envelope: review, env })]);
    const statuses = [a.status, b.status].sort();
    assert.deepEqual(statuses, ['applied', 'skipped']);
    assert.equal(lines(ctx.logs.agy).length, 1);
  });
});

describe('veredicto inválido y transporte fallido: revisión manual', () => {
  test('agy responde bad_schema: ticket sigue en review y el sobre queda failed con el motivo', async () => {
    const { ctx, review } = await withPendingReview();
    const r = await reviewEnvelope({ root: ctx.root, envelope: review, env: testEnv(ctx, { FAKE_AGY_MODE: 'bad_schema' }) });
    assert.equal(r.status, 'manual');
    assert.match(r.reason, /veredicto inválido/);
    const s = board(ctx.root);
    assert.equal(s.board.tickets[ALPHA].status, 'review');
    const env0 = s.queues['to-gemini'].envelopes.find((e) => e.envelope_id === review.envelope_id);
    assert.equal(env0.status, 'failed');
    const entry = s.handoffs[ALPHA].findLast((h) => h.envelope_id === review.envelope_id && h.to === 'failed');
    assert.match(entry.reason, /Revisión manual necesaria/);
    const logs = readdirSync(join(ctx.root, '.orchestrator', '.local', 'logs'));
    assert.ok(logs.includes(`verdict-invalid-${review.envelope_id}.json`));
  });

  test('agy responde sin structured_output ni JSON (invalid): dos intentos, ticket en review y sobre failed', async () => {
    const { ctx, review } = await withPendingReview();
    const r = await reviewEnvelope({ root: ctx.root, envelope: review, env: testEnv(ctx, { FAKE_AGY_MODE: 'invalid' }) });
    assert.equal(r.status, 'manual');
    assert.match(r.reason, /structured_output/);
    assert.equal(lines(ctx.logs.agy).length, 2);
    const s = board(ctx.root);
    assert.equal(s.board.tickets[ALPHA].status, 'review');
    assert.equal(s.queues['to-gemini'].envelopes.find((e) => e.envelope_id === review.envelope_id).status, 'failed');
  });

  test('agy con denied_actions y sin clave de la API: dos intentos y revisión manual', async () => {
    const { ctx, review } = await withPendingReview();
    const r = await reviewEnvelope({ root: ctx.root, envelope: review, env: testEnv(ctx, { FAKE_AGY_MODE: 'denied' }) });
    assert.equal(r.status, 'manual');
    assert.match(r.reason, /denied_actions/);
    assert.equal(lines(ctx.logs.agy).length, 2);
    assert.equal(board(ctx.root).board.tickets[ALPHA].status, 'review');
  });

  test('sin agy y sin clave: no se lanza nada y el sobre sigue en cola para otra máquina', async () => {
    const { ctx, review } = await withPendingReview();
    const r = await reviewEnvelope({ root: ctx.root, envelope: review, env: testEnv(ctx, { VEKTOR_AGY_CMD: 'none' }) });
    assert.equal(r.status, 'skipped');
    assert.equal(r.code, 'NO_TRANSPORT');
    assert.equal(board(ctx.root).queues['to-gemini'].envelopes.find((e) => e.envelope_id === review.envelope_id).status, 'queued');
  });
});

describe('respaldo por la API de Gemini cuando falta agy', () => {
  /** Servidor local que imita generateContent: responde la lista `plan` en orden. */
  async function fakeApi(plan) {
    const requests = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        requests.push({ url: req.url, method: req.method, key: req.headers['x-goog-api-key'], body: JSON.parse(body || '{}') });
        const step = plan[Math.min(requests.length - 1, plan.length - 1)];
        res.writeHead(step.status, { 'content-type': 'application/json', ...(step.headers ?? {}) });
        res.end(JSON.stringify(step.body ?? {}));
      });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    after(() => server.close());
    return { base: `http://127.0.0.1:${server.address().port}/v1beta`, requests };
  }
  const ok = (verdict) => ({ status: 200, body: { candidates: [{ content: { parts: [{ text: JSON.stringify(verdict) }] }, finishReason: 'STOP' }] } });
  const approve = { verdict: 'approve', summary: 'Correcto.', findings: [] };

  test('429 y después 200: reintenta con espera, aplica el veredicto y la clave nunca llega a los registros', async () => {
    const api = await fakeApi([{ status: 429, body: { error: { code: 429 } } }, ok(approve)]);
    const { ctx, review } = await withPendingReview();
    const key = `prueba-${randomBytes(12).toString('hex')}`;
    const env = testEnv(ctx, { VEKTOR_AGY_CMD: 'none', ORCH_GEMINI_API_KEY: key, VEKTOR_GEMINI_API_BASE: api.base, VEKTOR_GEMINI_RETRY_BASE_MS: '20' });
    const r = await reviewEnvelope({ root: ctx.root, envelope: review, env });
    assert.equal(r.status, 'applied', JSON.stringify(r));
    assert.equal(r.transport, 'api');
    assert.equal(board(ctx.root).board.tickets[ALPHA].status, 'approved');
    assert.equal(api.requests.length, 2);
    for (const q of api.requests) {
      assert.equal(q.method, 'POST');
      assert.equal(q.key, key, 'la clave va en la cabecera x-goog-api-key');
      assert.ok(!q.url.includes(key), 'la clave nunca va en la URL');
      assert.match(q.url, /\/v1beta\/models\/gemini-[^/]+:generateContent$/);
      assert.equal(q.body.generationConfig.responseMimeType, 'application/json');
      assert.deepEqual(q.body.generationConfig.responseSchema.properties.verdict.enum, ['approve', 'request_changes', 'needs_browser_qa']);
      assert.match(q.body.contents[0].parts[0].text, /F0-ALPHA-001/);
    }
    const logDir = join(ctx.root, '.orchestrator', '.local', 'logs');
    for (const f of readdirSync(logDir)) assert.ok(!readFileSync(join(logDir, f), 'utf8').includes(key), `la clave aparece en ${f}`);
    for (const g of lines(ctx.logs.gh)) assert.ok(!JSON.stringify(g).includes(key));
  });

  test('modelo principal inexistente (404): usa el modelo alternativo', async () => {
    const api = await fakeApi([{ status: 404, body: { error: { code: 404 } } }, ok(approve)]);
    const { ctx, review } = await withPendingReview();
    const env = testEnv(ctx, {
      VEKTOR_AGY_CMD: 'none',
      ORCH_GEMINI_API_KEY: `prueba-${randomBytes(8).toString('hex')}`,
      VEKTOR_GEMINI_API_BASE: api.base,
      VEKTOR_GEMINI_RETRY_BASE_MS: '10',
      ORCH_GEMINI_MODEL: 'modelo-principal',
      ORCH_GEMINI_FALLBACK_MODEL: 'modelo-alternativo',
    });
    const r = await reviewEnvelope({ root: ctx.root, envelope: review, env });
    assert.equal(r.status, 'applied');
    assert.deepEqual(api.requests.map((q) => q.url.match(/models\/([^:]+):/)[1]), ['modelo-principal', 'modelo-alternativo']);
  });

  test('error persistente de la API: revisión manual tras los reintentos', async () => {
    const api = await fakeApi([{ status: 503, body: {} }]);
    const { ctx, review } = await withPendingReview();
    const env = testEnv(ctx, { VEKTOR_AGY_CMD: 'none', ORCH_GEMINI_API_KEY: `prueba-${randomBytes(8).toString('hex')}`, VEKTOR_GEMINI_API_BASE: api.base, VEKTOR_GEMINI_RETRY_BASE_MS: '5' });
    const r = await reviewEnvelope({ root: ctx.root, envelope: review, env });
    assert.equal(r.status, 'manual');
    assert.equal(api.requests.length, 6, '3 intentos por modelo, 2 modelos');
    assert.equal(board(ctx.root).board.tickets[ALPHA].status, 'review');
  });
});

describe('applyVerdict', () => {
  test('un sobre ya consumido no impide aplicar el veredicto', async () => {
    const { ctx, review } = await withPendingReview();
    const s = board(ctx.root);
    const def = { ...TICKETS[0], depends_on: [], read_context: [] };
    // Simula un reintento tras una caída: el sobre ya se consumió.
    const { runOp } = await import('../bus.mjs');
    await runOp(ctx.root, 'mark_dispatched', { envelope_id: review.envelope_id }, { orchestrator: 'gemini', actor: 'bus' });
    await runOp(ctx.root, 'consume', { envelope_id: review.envelope_id }, { orchestrator: 'gemini', actor: 'gemini' });
    const r = await applyVerdict({ root: ctx.root, envelope: review, def, verdict: { verdict: 'needs_browser_qa', summary: 'x', findings: [] }, state: s, env: testEnv(ctx) });
    assert.equal(r.action, 'awaiting_browser_qa');
  });
});
