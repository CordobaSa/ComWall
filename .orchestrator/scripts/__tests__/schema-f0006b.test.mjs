// F0-006b, punto 3 (y clave del punto 2): esquema de config.json con
// antigravity.mcp_scope y definitions_ref, y los valores pactados en el repo.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { DEFAULT_CONFIG } from '../lib/git-state.mjs';
import { validate } from '../lib/schema.mjs';
import { SCRIPTS } from './git-state-fixture.test.mjs';

describe('config.schema.json: antigravity y definitions_ref', () => {
  test('mcp_scope solo admite workspace o global; antigravity no admite claves extra', () => {
    assert.deepEqual(validate('config', { schema_version: 1, antigravity: { mcp_scope: 'workspace' } }), []);
    assert.deepEqual(validate('config', { schema_version: 1, antigravity: { mcp_scope: 'global' } }), []);
    assert.deepEqual(validate('config', { schema_version: 1, antigravity: {} }), []);
    assert.ok(validate('config', { schema_version: 1, antigravity: { mcp_scope: 'todo' } }).some((e) => e.path === '$.antigravity.mcp_scope'));
    assert.ok(validate('config', { schema_version: 1, antigravity: { otra: 1 } }).length > 0);
    assert.ok(validate('config', { schema_version: 1, antigravity: 'workspace' }).length > 0);
  });

  test('definitions_ref: nombre de ref sin "..", espacios ni opciones', () => {
    for (const ok of ['origin/develop', 'develop', 'refs/remotes/origin/develop', 'upstream/release-1.2']) {
      assert.deepEqual(validate('config', { schema_version: 1, definitions_ref: ok }), [], ok);
    }
    for (const bad of ['', '-upload-pack=x', 'origin/../main', 'origin develop', 'origin//develop', 'a;b', 1]) {
      assert.ok(validate('config', { schema_version: 1, definitions_ref: bad }).length > 0, JSON.stringify(bad));
    }
  });

  test('config.json del repo: definiciones desde origin/develop y Antigravity por workspace', () => {
    const cfg = JSON.parse(readFileSync(join(SCRIPTS, '..', 'config.json'), 'utf8'));
    assert.deepEqual(validate('config', cfg), []);
    assert.equal(cfg.definitions_ref, 'origin/develop');
    assert.deepEqual(cfg.antigravity, { mcp_scope: 'workspace' });
    assert.deepEqual(DEFAULT_CONFIG.antigravity, { mcp_scope: 'workspace' });
    assert.equal(DEFAULT_CONFIG.definitions_ref, undefined, 'sin la clave, el bus lee el árbol de trabajo');
  });
});
