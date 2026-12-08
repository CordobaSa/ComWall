// Pruebas de lib/schema.mjs y de los esquemas de .orchestrator/schemas/.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { SCHEMAS_DIR, SchemaError, assertValid, formatErrors, getSchema, validate } from '../lib/schema.mjs';
import { TICKETS } from './git-state-fixture.test.mjs';

const paths = (errors) => errors.map((e) => e.path);

describe('validador', () => {
  test('type, integer y listas de tipos (null)', () => {
    assert.deepEqual(validate({ type: 'integer' }, 3), []);
    assert.equal(validate({ type: 'integer' }, 3.5).length, 1);
    assert.deepEqual(validate({ type: 'number' }, 3), []);
    assert.deepEqual(validate({ type: ['string', 'null'], minLength: 2 }, null), []);
    const e = validate({ type: 'string' }, 5);
    assert.match(e[0].message, /tipo string \(es integer\)/);
    assert.equal(validate({ type: 'array' }, {}).length, 1);
    assert.equal(validate({ type: 'object' }, []).length, 1);
  });

  test('required, properties y additionalProperties con rutas JSON', () => {
    const s = {
      type: 'object',
      required: ['a'],
      additionalProperties: false,
      properties: { a: { type: 'object', properties: { 'x-y': { type: 'string' } } } },
    };
    assert.deepEqual(paths(validate(s, {})), ['$.a']);
    const e = validate(s, { a: { 'x-y': 1 }, b: 2 });
    assert.deepEqual(paths(e).sort(), ['$.a["x-y"]', '$.b'].sort());
    assert.ok(e.some((x) => /no permitida/.test(x.message)));
    const s2 = { type: 'object', additionalProperties: { type: 'integer' } };
    assert.deepEqual(paths(validate(s2, { ok: 1, mal: 'x' })), ['$.mal']);
  });

  test('enum, const, pattern y longitudes', () => {
    assert.equal(validate({ enum: ['a', 'b'] }, 'c').length, 1);
    assert.deepEqual(validate({ enum: [{ x: 1 }] }, { x: 1 }), [], 'enum compara en profundidad');
    assert.equal(validate({ const: 1 }, 2).length, 1);
    assert.equal(validate({ type: 'string', pattern: '^A' }, 'B').length, 1);
    assert.equal(validate({ type: 'string', minLength: 2 }, 'a').length, 1);
    assert.equal(validate({ type: 'string', maxLength: 2 }, 'abc').length, 1);
    assert.deepEqual(validate({ type: 'string', maxLength: 2 }, 'ñá'), [], 'cuenta caracteres, no bytes');
  });

  test('minimum, maximum e items', () => {
    assert.equal(validate({ minimum: 1 }, 0).length, 1);
    assert.equal(validate({ maximum: 1 }, 2).length, 1);
    const s = { type: 'array', items: { type: 'integer' }, minItems: 1, maxItems: 2, uniqueItems: true };
    assert.deepEqual(paths(validate(s, [1, 'x'])), ['$[1]']);
    assert.equal(validate(s, []).length, 1);
    assert.equal(validate(s, [1, 2, 3]).length, 1);
    const dup = validate(s, [1, 1]);
    assert.match(dup[0].message, /repetido/);
  });

  test('oneOf, anyOf y propertyNames', () => {
    const one = { oneOf: [{ type: 'null' }, { type: 'string', pattern: '^x' }] };
    assert.deepEqual(validate(one, null), []);
    assert.deepEqual(validate(one, 'xa'), []);
    assert.ok(validate(one, 'ya').length >= 1);
    const both = { oneOf: [{ type: 'string' }, { minLength: 1 }] };
    assert.match(validate(both, 'a')[0].message, /una sola/);
    const any = { anyOf: [{ required: ['a'] }, { required: ['b'] }] };
    assert.deepEqual(validate(any, { b: 1 }), []);
    assert.ok(validate(any, {}).length >= 1);
    const names = { type: 'object', propertyNames: { pattern: '^[A-Z]+$' } };
    assert.match(validate(names, { abc: 1 })[0].message, /nombre de clave no válido/);
  });

  test('$ref local y a otro esquema de la carpeta', () => {
    const s = { $defs: { id: { type: 'string', pattern: '^E' } }, type: 'array', items: { $ref: '#/$defs/id' } };
    assert.deepEqual(validate(s, ['E1']), []);
    assert.deepEqual(paths(validate(s, ['E1', 'X'])), ['$[1]']);
    const cross = { $ref: 'common.schema.json#/$defs/ticket_id' };
    assert.deepEqual(validate(cross, 'WK1-HUD-001'), []);
    assert.equal(validate(cross, 'wk1').length, 1);
    assert.throws(() => validate({ $ref: '#/$defs/nada' }, 1), /sin resolver/);
  });

  test('assertValid lanza SchemaError con mensaje legible', () => {
    try {
      const e = { ...env(), schema_version: 2 };
      delete e.envelope_id;
      assertValid('envelope', e, 'El sobre');
      assert.fail('debería lanzar');
    } catch (err) {
      assert.ok(err instanceof SchemaError);
      assert.match(err.message, /^El sobre no cumple el esquema:/);
      assert.match(err.message, /\$\.schema_version: debe ser exactamente 1/);
      assert.match(err.message, /\$\.envelope_id: falta/);
    }
    assert.match(formatErrors(Array.from({ length: 25 }, (_, i) => ({ path: `$[${i}]`, message: 'x' }))), /y 5 errores más/);
  });
});

/** Sobre de ejemplo de la sección 3.3 del plan. */
function env() {
  return {
    schema_version: 1,
    envelope_id: 'env_01JF3Z8K2Q',
    parent_envelope_id: null,
    ticket_id: 'WK1-HUD-001',
    from: 'gemini',
    to: 'claude',
    intent: 'build',
    assigned_subagent: 'hud-frontend-builder',
    branch: 'feat/WK1-HUD-001',
    base_ref: 'develop',
    allowed_files: ['src/components/hud/**', 'src/app/(hud)/**'],
    read_context: ['PROJECT_CONSTITUTION.md', '.orchestrator/contracts/tickets/WK1.json'],
    acceptance_criteria: [{ id: 'AC1', text: 'Los 4 bloques se apilan', verify: 'npx vitest run hud-layout' }],
    findings: [],
    hop_count: 0,
    max_hops: 3,
    attempt: 0,
    status: 'queued',
    created_at: '2026-12-07T18:00:00Z',
    created_by: { orchestrator: 'gemini', machine_id: 'm_7f3a' },
    dispatched_by: null,
  };
}

describe('esquemas del bus', () => {
  test('todos los esquemas son JSON válido y se cargan', () => {
    const files = readdirSync(SCHEMAS_DIR).filter((f) => f.endsWith('.schema.json'));
    for (const n of ['envelope', 'ticket-defs', 'board', 'queue', 'handoff', 'common', 'config']) {
      assert.ok(files.includes(`${n}.schema.json`), `falta ${n}.schema.json`);
      assert.equal(typeof getSchema(n), 'object');
    }
  });

  test('el sobre de ejemplo de la sección 3.3 del plan es válido', () => {
    assert.deepEqual(validate('envelope', env()), []);
  });

  test('sobre inválido: errores con ruta y motivo', () => {
    const bad = { ...env(), intent: 'deploy', extra: 1, hop_count: -1, allowed_files: ['../fuera/**', 'C:\\x'] };
    delete bad.created_by;
    const e = validate('envelope', bad);
    const p = paths(e);
    assert.ok(p.includes('$.intent'));
    assert.ok(p.includes('$.extra'));
    assert.ok(p.includes('$.hop_count'));
    assert.ok(p.includes('$.created_by'));
    assert.ok(p.includes('$.allowed_files[0]'));
    assert.ok(p.includes('$.allowed_files[1]'));
  });

  test('hallazgos: deben referenciar un criterio o un archivo', () => {
    assert.deepEqual(validate('envelope', { ...env(), findings: [{ ac_id: 'AC1', text: 'falla' }] }), []);
    assert.deepEqual(validate('envelope', { ...env(), findings: [{ file: 'src/a.ts', line: 3, severity: 'major', text: 'x' }] }), []);
    assert.ok(validate('envelope', { ...env(), findings: [{ text: 'sin referencia' }] }).length > 0);
  });

  test('dispatched_by: null u objeto {machine_id, at}', () => {
    const ok = { ...env(), status: 'dispatched', dispatched_by: { machine_id: 'm_aaaaaaaa', at: '2026-12-07T18:00:01.123Z' } };
    assert.deepEqual(validate('envelope', ok), []);
    assert.ok(validate('envelope', { ...env(), dispatched_by: 'm_aaaaaaaa' }).length > 0);
  });

  test('definiciones de tickets (contrato común)', () => {
    assert.deepEqual(validate('ticket-defs', { schema_version: 1, tickets: TICKETS }), []);
    const bad = {
      schema_version: 1,
      tickets: [
        { ...TICKETS[0], id: 'wk1-hud', allowed_files: [] },
        { ...TICKETS[1], orchestrator: 'gpt', allowed_files: ['/abs/**'], extra: true },
      ],
    };
    const p = paths(validate('ticket-defs', bad));
    for (const x of ['$.tickets[0].id', '$.tickets[0].allowed_files', '$.tickets[1].orchestrator', '$.tickets[1].allowed_files[0]', '$.tickets[1].extra']) {
      assert.ok(p.includes(x), `falta error en ${x}: ${p.join(', ')}`);
    }
  });

  test('tablero, cola e historial', () => {
    const board = {
      schema_version: 1,
      tickets: {
        'F0-ALPHA-001': {
          status: 'claimed',
          lease: { orchestrator: 'claude', machine_id: 'm_aaaaaaaa', lease_until: '2026-12-07T22:00:00.000Z' },
          allowed_files: ['src/alpha/**'],
          hops: 0,
          circuit_open: false,
          blocked_reason: null,
          blocked_from: null,
          gate_attempts: 0,
          last_gate: null,
          updated_at: '2026-12-07T18:00:00.000Z',
        },
      },
    };
    assert.deepEqual(validate('board', board), []);
    assert.ok(paths(validate('board', { ...board, tickets: { malo: board.tickets['F0-ALPHA-001'] } })).includes('$.tickets.malo'));
    const badStatus = structuredClone(board);
    badStatus.tickets['F0-ALPHA-001'].status = 'done';
    assert.deepEqual(paths(validate('board', badStatus)), ['$.tickets["F0-ALPHA-001"].status']);
    assert.deepEqual(validate('queue', { schema_version: 1, envelopes: [env()] }), []);
    assert.deepEqual(paths(validate('queue', { schema_version: 1, envelopes: [{ ...env(), status: 'x' }] })), ['$.envelopes[0].status']);
    const entry = {
      schema_version: 1,
      ticket_id: 'F0-ALPHA-001',
      seq: 1,
      subject: 'ticket',
      by: 'claude',
      machine_id: 'm_aaaaaaaa',
      from: null,
      to: 'backlog',
      reason: 'alta',
      at: '2026-12-07T18:00:00.000Z',
    };
    assert.deepEqual(validate('handoff', entry), []);
    assert.ok(validate('handoff', { ...entry, by: 'otro', reason: '' }).length === 2);
  });

  test('config.json del repo cumple su esquema y trae los valores pactados', () => {
    const cfg = JSON.parse(readFileSync(join(SCHEMAS_DIR, '..', 'config.json'), 'utf8'));
    assert.deepEqual(validate('config', cfg), []);
    assert.equal(cfg.state_branch, 'ops/state');
    assert.equal(cfg.max_hops, 8); // 3 rondas de corrección (decisión del 2026-12-07)
    assert.equal(cfg.lease_hours, 4);
    assert.equal(cfg.cas_max_retries, 5);
    assert.equal(cfg.allow_publish_without_gate, false);
    assert.deepEqual(cfg.bot_identity, { name: 'vektor-bus', email: 'vektor-bus@invalid' });
    assert.deepEqual(cfg.dispatch, { max_per_machine_per_day: 20, max_parallel: 2, claude_max_turns: 80, claude_timeout_minutes: 30 });
    assert.equal(cfg.gemini_transport, 'agy');
  });
});
