// Pruebas del modo --audit (pre-commit y CI) sobre repos SHA-256 temporales
// con violaciones conocidas. Nunca toca el repo real.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { cleanupTemps, commitAll, fake, git, makeRepo, runGuard, write } from './fixtures/guard/helpers.mjs';

after(cleanupTemps);

const audit = (root, ...extra) => runGuard(['--audit', '--root', root, ...extra], '');

/** Mapa "ruta:linea R<n>" de cada línea de salida. */
function keys(stdout) {
  return stdout.trim().split('\n').filter(Boolean).map((l) => {
    const m = /^(.+?):(\d+) (R\d) /.exec(l);
    assert.ok(m, `línea con formato inesperado: ${l}`);
    return `${m[1]}:${m[2]} ${m[3]}`;
  });
}

function seedViolations(root) {
  const groqKey = fake.groq();
  write(root, 'src/messages/es/hud.ts', "export default {\n  apiKeyLabel: 'Tu API',\n  orden: 'cronológico',\n};\n");
  write(root, 'src/server/google/scopes.ts', `export const SCOPES = [\n  '${fake.gmailScope()}',\n];\n`);
  write(root, 'src/lib/env.ts', `export const a = 1;\nexport const k = process.env.${fake.publicSecretName()};\n`);
  write(root, 'src/server/ai/keys.ts', `// nota\nconst k = '${groqKey}';\n`);
  write(root, '.env.example', 'APP_URL=\nFEATURE_BILLING=false\nGROQ_API_KEY=abc123\n');
  write(root, '.dev.vars', 'X=\n');
  write(root, 'supabase/migrations/0001.sql', '-- Nunca TRUNCATE ni DROP TABLE aquí\ncreate table a (id int);\nrevoke truncate on table a from anon;\ndrop table a;\n');
  write(root, 'package.json', JSON.stringify({ name: 'x', scripts: { test: 'node --test', clean: 'rm -rf .next' } }, null, 2) + '\n');
  write(root, '.github/workflows/ci.yml', 'on: push\njobs:\n  a:\n    steps:\n      # git push --force en un comentario no cuenta\n      - run: git push --force origin develop\n');
  write(root, '.githooks/pre-push', '#!/bin/sh\ngit reset --hard\n');
  write(root, 'src/server/protocols/morning.ts', "import { x } from '@/server/google/read';\nimport { insertEvent } from '../google/write/calendar';\n");
  // Exentos o fuera de alcance:
  write(root, 'docs/seguridad.md', `Prohibido ${fake.gmailHost()} y DROP TABLE; nunca rm -rf.\n`);
  write(root, 'README.md', `Sin ${fake.gmailHost()}.\n`);
  write(root, 'src/server/hitl/execute.ts', "import { insertEvent } from '@/server/google/write/calendar';\n");
  write(root, '.orchestrator/scripts/__tests__/guard-x.test.mjs', `const k = '${fake.google()}';\n`);
  writeFileSync(join(root, 'logo.png'), Buffer.concat([Buffer.from([0x89, 0x50, 0x00, 0x00]), Buffer.from(fake.google())]));
  return { groqKey };
}

describe('--audit', () => {
  test('detecta las violaciones conocidas con "ruta:linea R<n> mensaje" y exit 1', () => {
    const root = makeRepo();
    const { groqKey } = seedViolations(root);
    const r = audit(root);
    assert.equal(r.code, 1, r.stderr);
    const got = keys(r.stdout).sort();
    const expected = [
      '.dev.vars:1 R3',
      '.env.example:3 R3',
      '.github/workflows/ci.yml:6 R4',
      '.githooks/pre-push:2 R4',
      'package.json:5 R4',
      'src/lib/env.ts:2 R3',
      'src/messages/es/hud.ts:2 R1',
      'src/server/ai/keys.ts:2 R3',
      'src/server/google/scopes.ts:2 R2',
      'src/server/protocols/morning.ts:2 R7',
      'supabase/migrations/0001.sql:4 R4',
    ].sort();
    assert.deepEqual(got, expected, r.stdout);
    assert.match(r.stdout, /Cómo hacerlo bien:/);
    assert.match(r.stderr, /11 violación/);
    assert.ok(!r.stdout.includes(groqKey), 'no imprime secretos');
  });

  test('repo limpio: exit 0 sin salida', () => {
    const root = makeRepo();
    write(root, 'src/messages/es/hud.ts', "export default { titulo: 'Cola de Autorización' };\n");
    write(root, '.env.example', 'APP_URL=\nFEATURE_X=true\n');
    write(root, 'package.json', '{"scripts":{"clean":"node scripts/clean.mjs"}}\n');
    const r = audit(root);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.stdout, '');
  });

  test('respeta .gitignore (git ls-files -co --exclude-standard)', () => {
    const root = makeRepo();
    write(root, '.gitignore', '.env.local\nnode_modules/\n');
    write(root, '.env.local', 'GROQ_API_KEY=real\n');
    write(root, 'node_modules/x/index.js', `const k = '${fake.google()}';\n`);
    const r = audit(root);
    assert.equal(r.code, 0, r.stdout);
  });

  test('--staged audita el contenido del índice, no el del disco', () => {
    const root = makeRepo();
    write(root, 'src/a.ts', 'export const a = 1;\n');
    commitAll(root);
    write(root, 'src/a.ts', `export const a = '${fake.gmailHost()}';\n`);
    git(root, 'add', 'src/a.ts');
    write(root, 'src/a.ts', 'export const a = 2;\n'); // el disco está limpio
    write(root, 'src/b.ts', `export const b = '${fake.gmailHost()}';\n`); // sin preparar: no cuenta
    const r = audit(root, '--staged');
    assert.equal(r.code, 1, r.stderr);
    assert.deepEqual(keys(r.stdout), ['src/a.ts:1 R2']);
    git(root, 'add', 'src/a.ts');
    assert.equal(audit(root, '--staged').code, 0);
  });

  test('--staged ignora archivos borrados', () => {
    const root = makeRepo();
    write(root, 'src/a.ts', `export const a = '${fake.gmailHost()}';\n`);
    commitAll(root);
    git(root, 'rm', '-q', 'src/a.ts');
    assert.equal(audit(root, '--staged').code, 0);
  });

  test('--files audita solo los indicados', () => {
    const root = makeRepo();
    seedViolations(root);
    const r = runGuard(['--audit', '--root', root, '--files', join(root, 'src', 'lib', 'env.ts'), join(root, 'docs', 'seguridad.md')], '');
    assert.equal(r.code, 1);
    assert.deepEqual(keys(r.stdout), ['src/lib/env.ts:2 R3']);
  });

  test('argumentos inválidos: exit 2', () => {
    const r = runGuard(['--audit', '--staged', '--files', 'a'], '');
    assert.equal(r.code, 2);
  });
});
