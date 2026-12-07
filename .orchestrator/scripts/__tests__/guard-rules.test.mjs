// Pruebas unitarias del motor del guardrail (sin lanzar procesos).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { scanJs } from '../lib/guard/js-scan.mjs';
import { destructiveFindings, looksLikeWrite, strictParts } from '../lib/guard/shell.mjs';
import { pathShapeProblems, pathMatches } from '../lib/guard/target.mjs';
import { loadConfig } from '../lib/guard/config.mjs';
import { jargonIn, r3PatternViolations, r3NameViolations, r3EnvExampleViolations, r7Violations, introducedViolations, readOnlyCommandViolations } from '../lib/guard/rules.mjs';
import { stripSqlComments } from '../lib/guard/audit.mjs';
import { applyEdits, collectStrings } from '../lib/guard/hooks.mjs';
import { fake } from './fixtures/guard/helpers.mjs';

const cfg = loadConfig();

describe('js-scan', () => {
  test('separa claves y valores, ignora comentarios y decodifica escapes', () => {
    const src = [
      '// API en un comentario',
      'export default {',
      "  apiKeyLabel: 'Tu API', /* Token */",
      "  'Webhook': \"Valor\",",
      '  cuenta: `Hola ${nombre} \\u0041PI`,',
      "  ternario: x ? 'Prompt' : 'b',",
      '};',
    ].join('\n');
    const { literals, code } = scanJs(src);
    const vals = literals.map((l) => [l.value, l.isKey, l.line]);
    assert.deepEqual(vals, [
      ['Tu API', false, 3],
      ['Webhook', true, 4],
      ['Valor', false, 4],
      ['Hola   API', false, 5],
      ['Prompt', false, 6],
      ['b', false, 6],
    ]);
    assert.ok(!code.includes('comentario'));
    assert.equal(code.split('\n').length, src.split('\n').length);
  });

  test('JSON: las claves no son valores', () => {
    const { literals } = scanJs('{\n  "apiKey": "Clave",\n  "x": ["Token", "ok"]\n}');
    assert.deepEqual(literals.filter((l) => !l.isKey).map((l) => l.value), ['Clave', 'Token', 'ok']);
  });

  test('expresiones regulares y plantillas anidadas no rompen el escaneo', () => {
    const { literals } = scanJs("const r = /'[a-z]'/g; const t = `a ${`b ${'c'}`} d`; const s = 'e';");
    assert.deepEqual(literals.map((l) => l.value), ['c', 'b  ', 'a   d', 'e']);
  });
});

describe('R1 jerga', () => {
  test('palabra completa con límites Unicode y plurales simples', () => {
    assert.deepEqual(jargonIn('Orden cronológico', cfg), []);
    assert.deepEqual(jargonIn('Orden cronologico', cfg), []);
    assert.deepEqual(jargonIn('Tokens y APIs', cfg), ['Tokens', 'APIs']);
    assert.deepEqual(jargonIn('tu api key', cfg), ['api key']);
    assert.deepEqual(jargonIn('Programación (cron)', cfg), ['cron']);
    assert.deepEqual(jargonIn('Endpointer', cfg), []);
    assert.deepEqual(jargonIn('MCP3', cfg), ['MCP']);
  });
  test('lista blanca de frases legales exactas', () => {
    assert.deepEqual(jargonIn('Lee la Google API Services User Data Policy.', cfg), []);
    assert.deepEqual(jargonIn('Lee la google api services user data policy.', cfg), ['api']);
  });
});

describe('R3 secretos', () => {
  test('detecta cada formato de clave y no revela el valor', () => {
    for (const [name, make] of Object.entries(fake)) {
      if (['publicSecretName', 'gmailScope', 'gmailHost', 'jwt'].includes(name)) continue;
      const value = make();
      const vs = r3PatternViolations(`const x = "${value}";`, cfg);
      assert.equal(vs.length, 1, `${name} debería detectarse`);
      assert.ok(!vs[0].reason.includes(value), `${name}: el motivo no debe contener el secreto`);
    }
  });
  test('JWT solo si lleva service_role', () => {
    assert.equal(r3PatternViolations(fake.jwt('service_role'), cfg).length, 1);
    assert.equal(r3PatternViolations(fake.jwt('anon'), cfg).length, 0);
  });
  test('sin falsos positivos habituales', () => {
    const benign = [
      'const cls = "task-list-item-with-a-very-long-class-name-here";',
      'sk-learn es una biblioteca',
      'timestamp 1712345678:00',
      'service_role en un SKILL',
      'AKIAIOSFODNN7EXAMPLE',
    ];
    for (const b of benign) assert.equal(r3PatternViolations(b, cfg).length, 0, b);
  });
  test('NEXT_PUBLIC_ con SECRET/KEY/TOKEN salvo lista blanca', () => {
    assert.equal(r3NameViolations(`process.env.${fake.publicSecretName()}`, cfg).length, 1);
    assert.equal(r3NameViolations('process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY', cfg).length, 0);
    assert.equal(r3NameViolations('NEXT_PUBLIC_SUPABASE_URL', cfg).length, 0);
    assert.equal(r3NameViolations(['NEXT', 'PUBLIC', 'BOT', 'TOKEN'].join('_'), cfg).length, 1);
  });
  test('.env.example: solo nombres, salvo FEATURE_*', () => {
    const vs = r3EnvExampleViolations('A=\nB= # comentario\nFEATURE_X=true\nC=""\nD=valor\n# E=x\n', cfg);
    assert.deepEqual(vs.map((v) => v.line), [5]);
  });
});

describe('R4 comandos destructivos', () => {
  const blocked = [
    'rm -rf dist', 'rm -fr dist', 'rm -r -f dist', 'rm -Rf dist', 'rm --recursive --force dist', 'sudo rm -rfv /tmp/x',
    'bash -c "rm -rf x"', 'find . -name x -exec rm -rf {} +',
    'Remove-Item -Recurse -Force dist', 'Remove-Item dist -Force -Recurse', 'ri dist -r -fo', 'rm -r -fo dist', 'Remove-Item -Recurse:$true -Force x',
    'del /s /q dist', 'rd /s /q dist', 'cmd /c "rd /S /Q dist"', 'rmdir /s/q dist',
    'git push --force', 'git push -f origin feat/x', 'git push --force-with-lease', 'git push origin +main', 'git -C x push -uf origin y',
    'git reset --hard HEAD~1', 'git clean -fdx', 'git clean --force', 'supabase db reset --linked', 'npx supabase db reset --linked',
    'psql -c "DROP TABLE users"', 'echo "TRUNCATE users;" | psql', 'git -c alias.p=push p --force',
    '[System.IO.Directory]::Delete("x", $true)',
  ];
  const allowed = [
    'rm -r dist', 'rm -f a.txt', 'Remove-Item dist -Recurse', 'Remove-Item a.txt -Force', 'del /q a.txt', 'git push origin feat/WK1-HUD-001',
    'git push -u origin feat/x', 'git reset --soft HEAD~1', 'git clean -n', 'supabase db reset', 'npm test', 'git status',
    'revoke truncate on table t from anon', 'Remove-Item -Filter *.log -Recurse x',
  ];
  for (const c of blocked) test(`bloquea: ${c}`, () => assert.ok(destructiveFindings(c).length > 0, c));
  for (const c of allowed) test(`permite: ${c}`, () => assert.deepEqual(destructiveFindings(c), [], c));
});

describe('R8 lectura estricta de comandos', () => {
  test('separa partes respetando comillas', () => {
    assert.deepEqual(strictParts('grep "a|b;c" f && git status').parts, ['grep "a|b;c" f', 'git status']);
    assert.deepEqual(strictParts("echo 'x > y'").problems, []);
  });
  test('redirecciones y sustituciones', () => {
    assert.ok(strictParts('echo x > f').problems.length > 0);
    assert.ok(strictParts('echo x >> f').problems.length > 0);
    assert.ok(strictParts('npm test 2> err.txt').problems.length > 0);
    assert.deepEqual(strictParts('npm test 2>&1').problems, []);
    assert.deepEqual(strictParts('npm test 2>/dev/null').problems, []);
    assert.deepEqual(strictParts('npm test > $null').problems, []);
    const sub = strictParts('ls $(rm x)');
    assert.ok(sub.parts.includes('rm x'));
    assert.ok(strictParts('ls `id`').parts.includes('id'));
  });
  test('lista blanca y argumentos de escritura', () => {
    const ctx = { cfg, agentType: 'db-qa-gatekeeper' };
    const ok = ['npm test', 'npm run lint', 'npm run test:db', 'npx vitest run src/x', 'npx tsc --noEmit', 'npx eslint src',
      'node --test x', 'supabase test db', 'supabase db lint', 'git status', 'git diff --stat', 'git log -5', 'git show HEAD',
      'ls -la', 'dir', 'cat a.txt', 'type a.txt', 'Get-Content a.txt', 'Get-ChildItem src', 'rg foo', 'grep -rn foo src', 'findstr foo a.txt',
      'cat a | grep b', 'npm test && git status', 'npm test 2>&1'];
    for (const c of ok) assert.deepEqual(readOnlyCommandViolations(c, ctx), [], c);
    const bad = ['echo x > f', 'npm test; rm x', 'npx eslint --fix src', 'git diff --output=x', 'Get-Content a | Out-File b',
      'Set-Content a b', 'npm install', 'node script.mjs', 'ls $(whoami)', 'cat a | tee b', 'npx vitest run -u', 'rg --pre cat x',
      'cd src', 'git commit -m x', 'npm test &> out.txt'];
    for (const c of bad) assert.ok(readOnlyCommandViolations(c, ctx).length > 0, c);
  });
  test('heurística de escritura', () => {
    assert.ok(looksLikeWrite('echo x > .orchestrator/board.json'));
    assert.ok(looksLikeWrite('Set-Content -Path x -Value y'));
    assert.ok(looksLikeWrite('cp a b'));
    assert.ok(!looksLikeWrite('cat .orchestrator/board.json'));
    assert.ok(!looksLikeWrite('npm test 2>&1'));
    assert.ok(!looksLikeWrite('node -e "a => a"'));
  });
});

describe('R7 HITL', () => {
  test('imports, require, import() y rutas relativas', () => {
    const cases = [
      "import { create } from '@/server/google/write/calendar';",
      "export * from '../google/write';",
      "const w = require('../google/write/tasks');",
      "const w = await import('@/server/google/write');",
      "import '@/server/google/write/side-effect';",
    ];
    for (const c of cases) assert.equal(r7Violations(c, 'src/server/protocols/a.ts', cfg).length, 1, c);
    assert.equal(r7Violations("// import x from '@/server/google/write'\nimport y from '@/server/google/read';", 'src/server/protocols/a.ts', cfg).length, 0);
    assert.equal(r7Violations("import y from '../google/read';", 'src/server/protocols/a.ts', cfg).length, 0);
  });
});

describe('rutas', () => {
  test('trucos de ruta', () => {
    assert.ok(pathShapeProblems('C:\\repo\\a\\..\\b', true).length > 0);
    assert.ok(pathShapeProblems('\\\\?\\C:\\repo\\a', true).length > 0);
    assert.ok(pathShapeProblems('C:\\repo/a', true).length > 0);
    assert.ok(pathShapeProblems('C:repo\\a', true).length > 0);
    assert.ok(pathShapeProblems('C:\\repo\\board.json::$DATA', true).length > 0);
    assert.ok(pathShapeProblems('C:\\repo\\board.json.', true).length > 0);
    assert.deepEqual(pathShapeProblems('C:\\repo\\src\\a.ts', true), []);
    assert.deepEqual(pathShapeProblems('/repo/src/a.ts', false), []);
    assert.ok(pathShapeProblems('/repo/src\\a.ts', false).length > 0);
    assert.ok(pathShapeProblems('/repo/../etc/x', false).length > 0);
  });
  test('mayúsculas: solo se ignoran en Windows', () => {
    assert.ok(pathMatches('.ORCHESTRATOR/Board.json', ['.orchestrator/board.json'], true));
    assert.ok(!pathMatches('.ORCHESTRATOR/Board.json', ['.orchestrator/board.json'], false));
  });
});

describe('utilidades', () => {
  test('applyEdits, introducedViolations, collectStrings y SQL sin comentarios', () => {
    assert.equal(applyEdits('a b a', [{ old: 'a', new: 'c', all: true }]), 'c b c');
    assert.equal(applyEdits('a b a', [{ old: 'a', new: 'c' }]), 'c b a');
    assert.equal(applyEdits('a', [{ old: 'z', new: 'c' }]), null);
    const v = (r) => ({ rule: 'R1', reason: r });
    assert.deepEqual(introducedViolations([v('x')], [v('x'), v('x'), v('y')]).map((x) => x.reason), ['x', 'y']);
    assert.deepEqual(collectStrings({ a: 'x', b: [{ c: 'y' }, 3] }).map((s) => `${s.key}=${s.value}`), ['a=x', 'c=y']);
    const sql = "select 1; -- DROP TABLE x\n/* TRUNCATE t */ select '--x';";
    const stripped = stripSqlComments(sql);
    assert.ok(!/DROP|TRUNCATE/.test(stripped));
    assert.ok(stripped.includes("select '--x';"));
    assert.equal(stripped.length, sql.length);
    assert.equal(stripped.split('\n').length, 2);
  });
});
