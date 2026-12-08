// Pruebas de F0-007b sobre gemini-review.mjs:
//   1. Invocación real de agy headless (agy 1.5.25, docs/adr/0001, fila "agy
//      headless, corrección de la ola 2"): sin -p, entrada y salida
//      stream-json, --print-timeout con unidad, --json-schema con el esquema
//      del veredicto sin $ref, stdin sin BOM y veredicto leído de
//      result.structured_output (o de response si falta).
//   2. El simulador de agy rechaza las invocaciones que el agy real rechaza:
//      una regresión en runAgy se nota en las pruebas.
//   3. Las definiciones de tickets se leen con loadTicketDefinitions (respeta
//      config.definitions_ref), no del árbol de trabajo.
// Nunca se lanzan agy, gh ni la API reales.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { agyArgs, agyVerdictSchema, parseVerdict, reviewConfig, reviewEnvelope, runAgy } from '../gemini-review.mjs';
import { validate } from '../lib/schema.mjs';
import { TICKETS, cleanEnv, cleanupTemps, tempDir, write } from './git-state-fixture.test.mjs';
import { ALPHA, FAKE_AGY, board, copySetup, dispatchBuild, envelopes, lines, publishWithFake, setup, testEnv } from './fixtures/dispatch/helpers.mjs';

after(cleanupTemps);

const BIN = { cmd: process.execPath, args: [FAKE_AGY] };
const NDJSON_PROMPT = JSON.stringify({ event: 'user', message: { content: 'hola' } }) + '\n';

/** Lanza el simulador de agy con `args` y `input`; devuelve { code, stdout, stderr }. */
function fake(args, input = NDJSON_PROMPT, extraEnv = {}) {
  const r = spawnSync(process.execPath, [FAKE_AGY, ...args], { input, encoding: 'utf8', env: cleanEnv(extraEnv), windowsHide: true });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** Eventos NDJSON de una salida. */
const events = (stdout) => stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l));

/** Llama a runAgy con el simulador en un directorio temporal. */
async function callAgy({ mode = 'approve', prompt = 'Revisa F0-ALPHA-001.', envelopeId = 'env_PRUEBA00001' } = {}) {
  const root = tempDir('vektor-agy-');
  const log = join(root, 'agy.ndjson');
  const r = await runAgy({
    root,
    bin: BIN,
    prompt,
    envelope: { envelope_id: envelopeId, ticket_id: ALPHA },
    cfg: reviewConfig({}),
    env: cleanEnv({ FAKE_AGY_LOG: log, FAKE_AGY_MODE: mode }),
  });
  return { r, calls: lines(log), root };
}

describe('simulador de agy: rechaza lo que rechaza el agy real', () => {
  const base = ['--agent', 'vektor-architect', '--input-format', 'stream-json', '--output-format', 'stream-json', '--print-timeout', '120s'];

  test('la invocación correcta responde NDJSON con init, step_update y result con structured_output', () => {
    const r = fake([...base, '--json-schema', JSON.stringify(agyVerdictSchema())]);
    assert.equal(r.code, 0, r.stderr);
    const ev = events(r.stdout);
    assert.deepEqual(ev.map((e) => e.event), ['init', 'step_update', 'result']);
    const res = ev.at(-1).result;
    assert.equal(res.status, 'SUCCESS');
    assert.equal(res.structured_output.verdict, 'approve');
    assert.equal(JSON.parse(res.response).verdict, 'approve');
  });

  test('"-p" sin valor (toma la opción siguiente como prompt): exit 2 y stdout vacío', () => {
    const r = fake(['-p', ...base]);
    assert.equal(r.code, 2);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /-p took --agent as its prompt/);
    assert.equal(fake(['--agent', 'x', '-p']).code, 2, '-p al final, sin valor');
  });

  test('--input-format stream-json sin --output-format stream-json: exit 2', () => {
    const json = base.map((a, i) => (base[i - 1] === '--output-format' ? 'json' : a));
    const r = fake(json);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /requires --output-format stream-json/);
    assert.equal(fake(base.filter((_, i) => i < 4 || i > 5)).code, 2, 'sin --output-format');
  });

  test('--print-timeout sin unidad: exit 2', () => {
    const r = fake(base.map((a, i) => (base[i - 1] === '--print-timeout' ? '900' : a)));
    assert.equal(r.code, 2);
    assert.match(r.stderr, /missing unit/);
  });

  test('entrada con BOM: exit 1 y result ERROR "invalid character U+FEFF"', () => {
    const r = fake(base, '\uFEFF' + NDJSON_PROMPT);
    assert.equal(r.code, 1);
    const res = events(r.stdout).at(-1).result;
    assert.equal(res.status, 'ERROR');
    assert.match(res.error, /U\+FEFF/);
  });

  test('error del agente: exit 1 y result con status ERROR, error y finished_reason', () => {
    const r = fake(base, NDJSON_PROMPT, { FAKE_AGY_MODE: 'error' });
    assert.equal(r.code, 1);
    assert.deepEqual(events(r.stdout).at(-1).result, {
      conversation_id: events(r.stdout)[0].conversation_id,
      duration_seconds: 0.1,
      num_turns: 1,
      status: 'ERROR',
      response: '',
      error: 'fallo simulado del agente',
      finished_reason: 'error',
    });
  });
});

describe('esquema del veredicto para agy (--json-schema)', () => {
  test('sin $ref, $defs, $schema ni $id, y sin patrones con lookarounds', () => {
    const text = JSON.stringify(agyVerdictSchema());
    for (const k of ['$ref', '$defs', '$schema', '$id']) assert.ok(!text.includes(`"${k}"`), `el esquema para agy contiene ${k}`);
    assert.doesNotMatch(text, /\(\?<?[=!]/, 'ningún pattern con lookahead/lookbehind');
    assert.ok(agyVerdictSchema().properties.findings.items.properties.acceptance_id.pattern, 'los patrones compatibles se conservan');
  });

  test('una ruta con ".." pasa el esquema para agy pero la rechaza la validación final', () => {
    const v = { verdict: 'request_changes', summary: 'x', findings: [{ file: '../fuera.txt', severity: 'major', text: 't' }] };
    assert.equal(validate(agyVerdictSchema(), v).length, 0);
    assert.equal(parseVerdict(JSON.stringify(v)).ok, false);
  });

  test('equivalente a verdict.schema.json en los casos que decide el revisor', () => {
    const agy = agyVerdictSchema();
    const samples = [
      { verdict: 'approve', summary: 'ok' },
      { verdict: 'approve', summary: 'ok', findings: [] },
      { verdict: 'request_changes', summary: 'x', findings: [{ acceptance_id: 'AC1', severity: 'major', text: 't' }] },
      { verdict: 'request_changes', summary: 'x', findings: [{ file: 'src/a.ts', line: 3, severity: 'minor', text: 't' }] },
      { verdict: 'needs_browser_qa', summary: 'ver' },
      { verdict: 'maybe', summary: 'x' },
      { verdict: 'approve', summary: '' },
      { verdict: 'approve', summary: 'x', extra: 1 },
      { verdict: 'approve' },
      { verdict: 'request_changes', summary: 'x', findings: [{ severity: 'major', text: 'sin referencia' }] },
      { verdict: 'request_changes', summary: 'x', findings: [{ acceptance_id: 'AC1', severity: 'grave', text: 't' }] },
      { verdict: 'request_changes', summary: 'x', findings: [{ acceptance_id: 'AC1', severity: 'major', text: 't', otro: 1 }] },
      { verdict: 'request_changes', summary: 'x', findings: [{ acceptance_id: 'AC1', line: 0, severity: 'major', text: 't' }] },
      { verdict: 'request_changes', summary: 'x', findings: [{ acceptance_id: '-AC1', severity: 'major', text: 't' }] },
    ];
    for (const s of samples) {
      assert.equal(validate(agy, s).length === 0, validate('verdict', s).length === 0, JSON.stringify(s));
    }
  });
});

describe('runAgy con el formato real de agy headless', () => {
  test('argumentos: sin -p, stream-json de entrada y salida, --print-timeout con unidad, --json-schema, --log-file y --settings', async () => {
    const { r, calls } = await callAgy();
    assert.equal(r.ok, true, r.reason);
    assert.equal(calls.length, 1);
    const a = calls[0].argv;
    assert.ok(!a.includes('-p'), 'stream-json se usa sin -p');
    assert.deepEqual(a, agyArgs({ cfg: reviewConfig({}), logFile: a[a.indexOf('--log-file') + 1] }));
    assert.equal(a[a.indexOf('--agent') + 1], 'vektor-architect');
    assert.equal(a[a.indexOf('--input-format') + 1], 'stream-json');
    assert.equal(a[a.indexOf('--output-format') + 1], 'stream-json');
    assert.match(a[a.indexOf('--print-timeout') + 1], /^\d+s$/);
    assert.deepEqual(JSON.parse(a[a.indexOf('--json-schema') + 1]), agyVerdictSchema());
    assert.deepEqual(calls[0].json_schema, agyVerdictSchema());
    assert.deepEqual(JSON.parse(a[a.indexOf('--settings') + 1]), { permissions: { allow: ['mcp(agent-bus/*)'] } });
    assert.equal(calls[0].ndjson_user, true, 'prompt por stdin como una línea NDJSON {"event":"user"}');
  });

  test('el veredicto sale de result.structured_output y se valida contra verdict.schema.json', async () => {
    const { r, root } = await callAgy({ mode: 'request_changes' });
    assert.equal(r.ok, true, r.reason);
    const v = parseVerdict(r.text);
    assert.equal(v.ok, true);
    assert.equal(v.verdict.verdict, 'request_changes');
    assert.equal(v.verdict.findings[0].acceptance_id, 'AC1');
    const saved = JSON.parse(readFileSync(join(root, '.orchestrator', '.local', 'logs', 'agy-env_PRUEBA00001-1.json'), 'utf8'));
    assert.equal(saved.status, 'SUCCESS');
    assert.equal(saved.structured_output, true);
    assert.equal(saved.exit_code, 0);
  });

  test('sin structured_output pero con response en JSON válido: también vale', async () => {
    const { r } = await callAgy({ mode: 'no_structured' });
    assert.equal(r.ok, true, r.reason);
    assert.equal(parseVerdict(r.text).verdict.verdict, 'approve');
  });

  test('ni structured_output ni JSON en response: fallo del transporte', async () => {
    const { r } = await callAgy({ mode: 'invalid' });
    assert.equal(r.ok, false);
    assert.match(r.reason, /structured_output/);
  });

  test('structured_output que no cumple el esquema: el transporte responde, el veredicto se rechaza', async () => {
    const { r } = await callAgy({ mode: 'bad_schema' });
    assert.equal(r.ok, true, r.reason);
    assert.equal(parseVerdict(r.text).ok, false);
  });

  for (const mode of ['denied', 'denied_top']) {
    test(`denied_actions (${mode === 'denied' ? 'dentro de result' : 'en el nivel superior'}): fallo aunque status sea SUCCESS`, async () => {
      const { r } = await callAgy({ mode });
      assert.equal(r.ok, false);
      assert.match(r.reason, /denied_actions/);
    });
  }

  test('error del agente: fallo con el código de salida y el error de result', async () => {
    const { r } = await callAgy({ mode: 'error' });
    assert.equal(r.ok, false);
    assert.match(r.reason, /código 1/);
    assert.match(r.reason, /ERROR/);
    assert.match(r.reason, /fallo simulado del agente/);
  });

  test('nunca escribe BOM en stdin: un U+FEFF en el prompt llega escapado y el prompt se conserva', async () => {
    const prompt = '\uFEFFResumen copiado de un archivo con BOM \uFEFF y texto.';
    const { r, calls } = await callAgy({ prompt });
    assert.equal(r.ok, true, r.reason);
    assert.equal(calls[0].input_error, null);
    assert.equal(calls[0].prompt, prompt, 'el contenido llega intacto tras decodificar el JSON');
  });

  test('reviewConfig ya no ofrece agy_output_format', () => {
    const cfg = reviewConfig({ gemini_review: { agy_output_format: 'json', print_timeout_seconds: 120 } });
    assert.equal('agyOutputFormat' in cfg, false);
    assert.equal(cfg.printTimeoutSec, 120);
    assert.equal(agyArgs({ cfg, logFile: 'x.log' })[agyArgs({ cfg, logFile: 'x.log' }).indexOf('--print-timeout') + 1], '120s');
  });
});

describe('definiciones de tickets desde config.definitions_ref', () => {
  test('la revisión usa la definición del ref, no un cambio sin confirmar del checkout', async () => {
    const t = setup({ config: { definitions_ref: 'origin/develop' } });
    await dispatchBuild(t.root);
    const p = await publishWithFake(t);
    assert.equal(p.code, 0, `el simulador de claude debía publicar: ${p.stdout} ${p.stderr}`);
    const ctx = copySetup(t);
    // Cambio local sin confirmar: con él, approve dejaría el ticket en awaiting_browser_qa.
    const local = TICKETS.map((x) => (x.id === ALPHA ? { ...x, requires_browser_qa: true } : x));
    write(ctx.root, '.orchestrator/contracts/tickets/F0.json', { schema_version: 1, tickets: local });
    const review = envelopes(board(ctx.root), 'to-gemini').at(-1);
    const r = await reviewEnvelope({ root: ctx.root, envelope: review, env: testEnv(ctx) });
    assert.equal(r.status, 'applied', JSON.stringify(r));
    assert.equal(r.action, 'approved', 'la definición confirmada en origin/develop no pide QA de navegador');
  });
});
