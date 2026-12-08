// Red team del guardrail F0-004: cada prueba reproduce una forma de saltarse
// una regla (o de colgar el hook) que el guardrail original dejaba pasar, y
// fija la corrección. También comprueba que las correcciones no bloquean de más.
// Todo ocurre en repos SHA-256 temporales; las cadenas con forma de secreto o
// de permiso de Gmail se construyen en tiempo de ejecución (repo público).

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';

import { loadConfig } from '../lib/guard/config.mjs';
import { contentViolations, commandViolations, jargonIn, r3NameViolations, r3PatternViolations, r7Violations, readOnlyCommandViolations } from '../lib/guard/rules.mjs';
import { destructiveFindings, looksLikeWrite, strictParts } from '../lib/guard/shell.mjs';
import { literalChains, scanJs } from '../lib/guard/js-scan.mjs';
import { normalizeForScan } from '../lib/guard/normalize.mjs';
import {
  IS_WIN, SCRIPT, abs, claudeInput, cleanupTemps, fake, geminiInput, makeRepo, runGuard, tempDir, write,
} from './fixtures/guard/helpers.mjs';

after(cleanupTemps);

const cfg = loadConfig();
const cands = (rel) => [{ rel, foreign: false, kind: 'test' }];
const rules = (vs) => [...new Set(vs.map((v) => v.rule))].sort();

// Factor F de los límites de tiempo de estas pruebas (no del guard):
// VEKTOR_TEST_TIME_FACTOR, o 3 en CI, o 1.
const F = Number(process.env.VEKTOR_TEST_TIME_FACTOR) || (process.env.CI ? 3 : 1);

// Estas pruebas comprueban qué regla salta, no el presupuesto del guard
// (1500 ms para Gemini): con la máquina cargada, una evaluación lenta (p. ej.
// la ruta UNC, que con carga llegó a tardar ~10 s) acababa en "tiempo agotado"
// en vez de en la regla esperada. Se lanzan con una copia de guard.config.json
// idéntica salvo por un presupuesto mayor, multiplicado por F. El código del
// guard no cambia; las pruebas del presupuesto usan la configuración real o la
// suya propia.
const RELAXED_BUDGET_MS = 20_000 * F;
const RELAXED_CONFIG = (() => {
  const raw = JSON.parse(readFileSync(join(SCRIPT, '..', '..', 'guard.config.json'), 'utf8'));
  raw.budget_ms = { gemini: RELAXED_BUDGET_MS, claude: RELAXED_BUDGET_MS };
  const p = join(tempDir(), 'guard.config.relaxed.json');
  writeFileSync(p, JSON.stringify(raw));
  return p;
})();
const claude = (input, env) => runGuard(['--agent', 'claude', '--config', RELAXED_CONFIG], input, env);
const gemini = (input, env) => runGuard(['--agent', 'gemini', '--config', RELAXED_CONFIG], input, env);
/** Con la configuración real (presupuesto de producción). */
const geminiDefaultBudget = (input, env) => runGuard(['--agent', 'gemini'], input, env);

function blockedClaude(r, rule, what) {
  assert.equal(r.code, 2, `${what} debería bloquearse\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
  assert.match(r.stderr, new RegExp(`\\b${rule}\\b`), `${what}: se esperaba ${rule}\n${r.stderr}`);
}
function allowedClaude(r, what) {
  assert.equal(r.code, 0, `${what}\nstderr: ${r.stderr}`);
  assert.equal(r.stdout + r.stderr, '');
}
function deniedGemini(r, rule, what) {
  assert.equal(r.code, 0, `${what}: exit ${r.code}\n${r.stderr}`);
  assert.ok(r.stdout.trim(), `${what} debería denegarse (stdout vacío)`);
  const j = JSON.parse(r.stdout);
  assert.equal(j.decision, 'deny');
  if (rule) assert.match(j.reason, new RegExp(rule), `${what}\n${j.reason}`);
  return j.reason;
}

// Piezas de palabras prohibidas y de rutas, para que este archivo no las contenga enteras.
const gmailScope = (suffix = 'send') => ['https://www.', 'googleapis', '.com/auth/', 'gmail.', suffix].join('');
const PUB = ['NEXT', 'PUBLIC', ''].join('_');

// ---------------------------------------------------------------------------
// R1 jerga
// ---------------------------------------------------------------------------

describe('red team R1: ofuscación de la jerga', () => {
  const msg = (src, file = 'src/messages/es/a.ts') => rules(contentViolations(src, cands(file), cfg));
  test('literales concatenados con +', () => {
    assert.deepEqual(msg("export default { a: 'Tu To' + 'ken' };"), ['R1']);
    assert.deepEqual(msg("export default { a: 'Web' +\n  'hook' };"), ['R1']);
  });
  test('plantillas: ${\'literal\'} y partes pegadas', () => {
    assert.deepEqual(msg("export default { a: `Tu ${'To'}ken` };"), ['R1']);
    assert.deepEqual(msg('export default { a: `Pro${""}mpt` };'), ['R1']);
  });
  test('guiones, guion bajo y palabras compuestas separadas', () => {
    for (const v of ['Web-hook', 'Web hook', 'End-point', 'APIKey', 'api_key', 'ApiKeys', 'To‑ken']) {
      assert.deepEqual(msg(`export default { a: '${v}' };`), ['R1'], v);
    }
  });
  test('ancho completo, homoglifos cirílicos/griegos e invisibles', () => {
    for (const v of ['ＡＰＩ', 'АPI', 'Tοken', 'A​PI', 'To­ken', 'J⁠SON']) {
      assert.deepEqual(msg(`export default { a: '${v}' };`), ['R1'], JSON.stringify(v));
    }
  });
  test('plural en -es y mayúsculas mezcladas', () => {
    assert.deepEqual(jargonIn('Tus crones', cfg), ['crones']);
    assert.deepEqual(jargonIn('tU aPi', cfg), ['aPi']);
  });
  test('texto JSX en un .tsx de mensajes', () => {
    assert.deepEqual(msg('export const C = () => <p>Your API</p>;', 'src/messages/es/c.tsx'), ['R1']);
  });
  test('comentarios con comillas no desalinean el escaneo', () => {
    assert.deepEqual(msg("// it's fine\nexport default { a: 'Token' };"), ['R1']);
    assert.deepEqual(msg("/* don't */ export default { a: 'Prompt' };"), ['R1']);
  });
  test('sin falsos positivos', () => {
    for (const v of ['Orden cronológico', 'Endpointer', 'Tokenización', 'Web Push', 'Punto final', 'Webcam', 'El fin del punto']) {
      assert.deepEqual(jargonIn(v, cfg), [], v);
    }
    assert.deepEqual(msg("export default { apiKeyLabel: 'Panel', 'Token': 'Clave', webhookTitle: 'Aviso' };"), []);
    assert.deepEqual(msg("export default { politica: 'Google API Services User Data Policy' };"), []);
  });
  test('js-scan: joined de plantillas y cadenas de concatenación', () => {
    const { literals, code } = scanJs("const a = `x${'y'}z`; const b = 'p' + 'q' + `r`; const c = 'k': 1;");
    assert.equal(literals.find((l) => l.joined !== undefined && l.value === 'x z').joined, 'xyz');
    assert.deepEqual(literalChains(literals, code).map((c) => c.value), ['pqr']);
  });
});

// ---------------------------------------------------------------------------
// R2 Gmail
// ---------------------------------------------------------------------------

describe('red team R2: Gmail ofuscado', () => {
  const r2 = (src, file = 'src/server/google/scopes.ts') => rules(contentViolations(src, cands(file), cfg)).filter((r) => r === 'R2');
  const host = ['mail', 'google', 'com'];
  test('URL codificada, barras invertidas, escapes y concatenación', () => {
    const scope = gmailScope();
    const cases = [
      `x = '${scope.replace(/\//g, '%2F')}'`,
      `x = '${encodeURIComponent(scope)}'`,
      `x = '${scope.replace(/\//g, '\\\\')}'`,
      `x = '${scope.replace('googleapis.com', 'googleapis\\u002ecom')}'`,
      `x = '${scope.slice(0, 20)}' + '${scope.slice(20)}'`,
      `x = "${scope.slice(0, 33)}"\n  + '${scope.slice(33)}'`,
      `x = \`${scope.slice(0, 33)}\${'${scope.slice(33)}'}\``,
      `x = '${host[0]}.' + '${host[1]}.${host[2]}'`,
      `x = '${scope.toUpperCase()}'`,
    ];
    for (const c of cases) assert.deepEqual(r2(c), ['R2'], c);
  });
  test(`scope construido por partes: sufijo gmail.<permiso> y ${['auth', 'gmail'].join('/')}`, () => {
    assert.deepEqual(r2(`const S = BASE + '${['gmail', 'modify'].join('.')}';`), ['R2']);
    assert.deepEqual(r2(`const S = BASE + '/${['auth', 'gmail'].join('/')}.send';`), ['R2']);
  });
  test('en comandos de PowerShell y bash', () => {
    const s = gmailScope();
    const ps = `$s = '${s.slice(0, 30)}' + '${s.slice(30, 40)}' + '${s.slice(40)}'; Set-Content src/a.ts $s`;
    assert.deepEqual(rules(commandViolations(ps, { cfg })), ['R2']);
    const bashAdj = `echo "${s.slice(0, 35)}"'${s.slice(35)}' > src/a.ts`;
    assert.ok(rules(commandViolations(bashAdj, { cfg })).includes('R2'));
    const psTick = `curl https://${host[0]}.${host[1]}.c\`om/x`;
    assert.ok(rules(commandViolations(psTick, { cfg })).includes('R2'));
  });
  test('una sola violación por línea y sin falsos positivos', () => {
    assert.equal(contentViolations(`x = '${gmailScope('readonly')}'`, cands('src/a.ts'), cfg).filter((v) => v.rule === 'R2').length, 1);
    for (const ok of ["const label = 'Gmail';", "const mail = 'ana@gmail.com';", "const url = 'https://www.googleapis.com/auth/calendar.events';"]) {
      assert.deepEqual(r2(ok), [], ok);
    }
  });
  test('normalizeForScan conserva los números de línea', () => {
    const src = `a\nb = 'x' + 'y'\nc = '${host[0]}.' + '${host[1]}.${host[2]}'`;
    const vs = contentViolations(src, cands('src/a.ts'), cfg).filter((v) => v.rule === 'R2');
    assert.equal(vs[0].line, 3);
    assert.equal(normalizeForScan("'a' + 'b'").text, "'ab'");
  });
});

// ---------------------------------------------------------------------------
// R3 secretos
// ---------------------------------------------------------------------------

describe('red team R3: secretos', () => {
  test('nombres NEXT_PUBLIC_ en minúsculas o mezcla, y otras palabras de secreto', () => {
    for (const n of [`${PUB.toLowerCase()}secret_key`, ['Next', 'Public', 'Api', 'Key'].join('_'), `${PUB}DB_PASSWORD`, `${PUB}SERVICE_ROLE`, `${PUB}PRIVATE_CERT`]) {
      assert.equal(r3NameViolations(`process.env.${n}`, cfg).length, 1, n);
    }
    assert.equal(r3NameViolations(`process.env.${PUB}SUPABASE_PUBLISHABLE_KEY`, cfg).length, 0);
    assert.equal(r3NameViolations(`process.env.${PUB}SUPABASE_URL`, cfg).length, 0);
  });
  test('clave partida en literales concatenados', () => {
    const k = fake.google();
    assert.equal(r3PatternViolations(`const k = '${k.slice(0, 10)}' + '${k.slice(10)}';`, cfg).length, 1);
  });
  test('JWT: la búsqueda es lineal (antes era cuadrática) y sigue detectando service_role', () => {
    const t0 = performance.now();
    assert.equal(r3PatternViolations('eyJaaaaa'.repeat(60000), cfg).length, 0);
    assert.ok(performance.now() - t0 < 3000 * F, `tardó ${performance.now() - t0} ms (límite ${3000 * F} ms)`);
    assert.equal(r3PatternViolations(`x ${fake.jwt('service_role')}`, cfg).length, 1);
  });
  test('escritura de .env por comandos: mayúsculas, .NET, node y concatenación', () => {
    for (const c of [
      'Set-Content -Path .ENV.local -Value x',
      "[IO.File]::WriteAllText('.env','A=1')",
      `node -e "require('fs').writeFileSync('.env.local','A=1')"`,
      "$f = '.e' + 'nv'; 'A=1' | Out-File $f",
      'Out-File -FilePath:.dev.vars -InputObject x',
    ]) {
      assert.ok(rules(commandViolations(c, { cfg })).includes('R3'), c);
    }
    assert.ok(!rules(commandViolations('Get-Content .env.example', { cfg })).includes('R3'));
  });
});

// ---------------------------------------------------------------------------
// R4 destructivos
// ---------------------------------------------------------------------------

describe('red team R4: comandos destructivos', () => {
  const blocked = [
    'Remove-Item x –Recurse –Force', 'Remove-Item x —Recurse —Force', 'cmd /c rd/s/q x', 'cmd /c "del/s/q x"',
    '$o=@{Recurse=$true;Force=$true}; Remove-Item x @o', 'rm -rf$IFS/x', 'rm --rec --forc x', 'rm --force -r x',
    'git push --mirror', 'git push --prune origin', 'git push origin --delete develop', 'git push origin :develop', 'git push -d origin x',
    'git config alias.p "push --force"', 'git reset --ha', 'robocopy vacio dist /MIR', 'robocopy a b /purge', 'find . -delete',
    'psql -c "DROP/**/TABLE users"', 'psql -c "drop schema public cascade"', 'psql -c "DROP DATABASE x"', 'psql --quiet -c "DROP TABLE x"',
    'supabase db reset --db-url postgresql://x', '[System.IO.Directory]::Delete("x", 1)', '(Get-Item x).Delete($true)',
    'gh repo delete org/repo --yes', 'gh api -X DELETE repos/o/r/git/refs/heads/develop',
  ];
  for (const c of blocked) test(`bloquea: ${c}`, () => assert.ok(destructiveFindings(c).length > 0, c));
  test('desde scripts (solo en hooks)', () => {
    for (const c of [`node -e "require('fs').rmSync('x',{recursive:true,force:true})"`, 'python -c "import shutil; shutil.rmtree(\'x\')"', 'npx rimraf dist']) {
      assert.ok(rules(commandViolations(c, { cfg })).includes('R4'), c);
    }
  });
  const allowed = [
    'git push -u origin feat/WK1-HUD-001', 'git push origin HEAD:feat/x', 'rm -r dist', 'Remove-Item dist -Recurse', 'git reset --soft HEAD~1',
    'git commit -m "fix"', 'truncate -s 0 log.txt', 'robocopy a b /E', 'find . -name "*.ts"', 'git log --oneline', 'gh pr view 1',
    'supabase db reset', 'Remove-Item a.txt -Force -ErrorAction SilentlyContinue', 'del /q a.txt',
  ];
  for (const c of allowed) test(`permite: ${c}`, () => assert.deepEqual(destructiveFindings(c, { scripting: true }), [], c));
  test('análisis lineal: 100 000 rm o 30 000 git no cuelgan', () => {
    const t0 = performance.now();
    destructiveFindings('rm '.repeat(100000));
    destructiveFindings('git '.repeat(30000));
    destructiveFindings('supabase '.repeat(30000));
    assert.ok(performance.now() - t0 < 3000 * F, `tardó ${performance.now() - t0} ms (límite ${3000 * F} ms)`);
  });
});

// ---------------------------------------------------------------------------
// R7 HITL
// ---------------------------------------------------------------------------

describe('red team R7: imports del adaptador de escritura', () => {
  const r7 = (src, rel = 'src/server/protocols/a.ts') => r7Violations(src, rel, cfg).length > 0;
  test('plantillas, concatenación, mayúsculas, barras y rutas no normalizadas', () => {
    for (const c of [
      "const m = require(`@/server/google/${'write'}`);",
      "const m = await import('@/server/google/' + 'write');",
      "import x from '../google/Write';",
      "import x from '..\\\\google\\\\write';",
      "import x from '@/server//google/write';",
      "import x from '@/server/./google/write';",
      "const u = new URL('../google/write/x.ts', import.meta.url);",
    ]) {
      assert.ok(r7(c), c);
    }
  });
  test('sin falsos positivos', () => {
    assert.ok(!r7("import { list } from '@/server/google/read';"));
    assert.ok(!r7("const s = 'write'; import x from '..';"));
  });
});

// ---------------------------------------------------------------------------
// R8 solo lectura
// ---------------------------------------------------------------------------

describe('red team R8: db-qa-gatekeeper', () => {
  const ctx = { cfg, agentType: 'db-qa-gatekeeper' };
  const bad = [
    'npm test >&out.txt', 'Get-Content (Copy-Item a b)', 'ls @(Remove-Item x)', '(echo x > a)', 'npm run test -- -u',
    'node --test --import=data:text/javascript,1', 'node --test -r ./x.cjs', 'node --test --test-reporter-destination=src/a.ts',
    'npx eslint --cache-location src/a.ts src', 'npx eslint --cache src', 'npx tsc --noEmit --incremental --tsBuildInfoFile src/a.ts',
    'npx vitest run --coverage.reportsDirectory=src', 'npm test && echo x > a', 'npm test; Out-File a', 'npm test | Out-File a',
  ];
  for (const c of bad) test(`bloquea: ${c}`, () => assert.ok(readOnlyCommandViolations(c, ctx).length > 0, c));
  test('anidamiento profundo de ( ) y $( ): rápido y bloqueado', () => {
    const t0 = performance.now();
    assert.ok(readOnlyCommandViolations('ls ' + '('.repeat(100000) + ')'.repeat(100000), ctx).length > 0);
    assert.ok(readOnlyCommandViolations('ls ' + '$('.repeat(50000) + ')'.repeat(50000), ctx).length > 0);
    assert.ok(performance.now() - t0 < 3000 * F, `tardó ${performance.now() - t0} ms (límite ${3000 * F} ms)`);
  });
  test('sigue permitiendo la lista blanca', () => {
    for (const c of ['npm test 2>&1', 'npm test >&2', 'npm test 2>&-', 'node --test x.test.mjs', 'npx tsc --noEmit -p tsconfig.json', 'git log --oneline -5', 'rg -n "a(b)" src']) {
      assert.deepEqual(readOnlyCommandViolations(c, ctx), [], c);
    }
    assert.deepEqual(strictParts('npm test >&2').problems, []);
  });
});

// ---------------------------------------------------------------------------
// Hooks: rutas, configuración y herramientas
// ---------------------------------------------------------------------------

describe('red team hooks claude: rutas y configuración', () => {
  const root = makeRepo();
  write(root, '.orchestrator/board.json', '{}');
  write(root, 'src/components/hud/.keep', '');
  const sub = { agent_type: 'workers-backend-builder' };
  test('ruta relativa sin cwd: R0 (antes pasaba sin revisar)', () => {
    blockedClaude(claude({ tool_name: 'Write', tool_input: { file_path: '.orchestrator/board.json', content: '{}' } }), 'R0', 'relativa sin cwd');
  });
  test('ruta relativa con cwd en una subcarpeta: también se resuelve contra la raíz', () => {
    const cwd = join(root, 'src');
    blockedClaude(claude(claudeInput(cwd, 'Write', { file_path: '.orchestrator/board.json', content: '{}' })), 'R6', 'relativa desde src/');
  });
  test('unidad en minúsculas con barras /', { skip: !IS_WIN && 'solo Windows' }, () => {
    const p = abs(root, '.orchestrator/board.json').replace(/\\/g, '/').replace(/^([A-Z]):/, (m) => m.toLowerCase());
    blockedClaude(claude(claudeInput(root, 'Write', { file_path: p, content: '{}' })), 'R6', p);
  });
  test('enlace o unión dentro de una carpeta permitida que apunta a .orchestrator', () => {
    const link = join(root, 'src', 'components', 'hud', 'j');
    symlinkSync(join(root, '.orchestrator'), link, IS_WIN ? 'junction' : 'dir');
    blockedClaude(claude(claudeInput(root, 'Write', { file_path: join(link, 'board.json'), content: '{}' })), 'R6', 'enlace');
  });
  test('subagente: .claude/settings.local.json y .githooks/** protegidos', () => {
    blockedClaude(claude(claudeInput(root, 'Write', { file_path: abs(root, '.claude/settings.local.json'), content: '{}' }, sub)), 'R6', 'settings.local');
    blockedClaude(claude(claudeInput(root, 'Write', { file_path: abs(root, '.githooks/pre-commit'), content: 'exit 0' }, sub)), 'R6', 'githooks');
    blockedClaude(claude(claudeInput(root, 'Edit', { file_path: abs(root, '.claude/settings.json'), old_string: '', new_string: '{}' }, sub)), 'R6', 'Edit settings');
    blockedClaude(claude(claudeInput(root, 'NotebookEdit', { notebook_path: abs(root, '.claude/skills/x/n.ipynb'), new_source: 'x' })), 'R6', 'NotebookEdit');
    allowedClaude(claude(claudeInput(root, 'Write', { file_path: abs(root, '.claude/settings.local.json'), content: '{}' })), 'persona');
  });
  test('shell: cd + ruta corta, concatenación y enlaces duros', () => {
    const sh = (command, extra) => claude(claudeInput(root, 'PowerShell', { command }, extra));
    blockedClaude(sh('cd .orchestrator; echo {} > board.json'), 'R6', 'cd');
    blockedClaude(sh("$p = '.orchestrator/bo' + 'ard.json'; Set-Content $p x"), 'R6', 'concat');
    blockedClaude(sh('cd .claude; Set-Content settings.json "{}"', sub), 'R6', 'settings cd');
    blockedClaude(sh('cmd /c mklink /H src\\x .orchestrator\\board.json'), 'R6', 'mklink');
    allowedClaude(sh('Get-Content .orchestrator/board.json'), 'lectura');
  });
  test('Edit con replace_all y MultiEdit que crean jerga', () => {
    write(root, 'src/messages/es/m.ts', "export default { a: 'Hola', b: 'Hola' };\n");
    const p = abs(root, 'src/messages/es/m.ts');
    blockedClaude(claude(claudeInput(root, 'Edit', { file_path: p, old_string: 'Hola', new_string: 'Web-hook', replace_all: true })), 'R1', 'replace_all');
    blockedClaude(claude(claudeInput(root, 'MultiEdit', { file_path: p, edits: [{ old_string: "'Hola'", new_string: "'To' + 'ken'" }] })), 'R1', 'MultiEdit');
  });
  test('Write de una migración con DROP TABLE (antes solo lo veía --audit)', () => {
    blockedClaude(claude(claudeInput(root, 'Write', { file_path: abs(root, 'supabase/migrations/0002_x.sql'), content: 'drop table users;\n' })), 'R4', 'migración');
    allowedClaude(claude(claudeInput(root, 'Write', { file_path: abs(root, 'supabase/migrations/0002_x.sql'), content: 'create table a (id int);\n' })), 'migración limpia');
  });
});

describe('red team hooks gemini: argumentos raros', () => {
  const root = makeRepo('arch/WK1-ARC-001');
  test('herramientas de escritura sin args o sin ruta: deny', () => {
    deniedGemini(gemini(geminiInput(root, 'write_file', undefined)), 'R0', 'sin args');
    deniedGemini(gemini(geminiInput(root, 'edit_file', {})), 'R0', 'args vacíos');
    deniedGemini(gemini(geminiInput(root, 'run_command', {})), 'error interno', 'run_command sin CommandLine');
    deniedGemini(gemini(geminiInput(root, 'write_file', { Path: 'docs/a.md', Content: 'x' }, { cwd: undefined, workspacePaths: undefined })), 'R0', 'relativa sin cwd');
  });
  test('claves de ruta alternativas (DestinationPath) y write_to_file', () => {
    deniedGemini(gemini(geminiInput(root, 'move_file', { Path: abs(root, 'docs/a.md'), DestinationPath: abs(root, '.orchestrator/board.json') })), 'R6', 'DestinationPath');
    deniedGemini(gemini(geminiInput(root, 'write_to_file', { TargetFile: abs(root, '.claude/settings.json'), CodeContent: '{}' })), 'R6', 'TargetFile');
  });
  test('un contenido de una línea con forma de ruta no se toma como destino', () => {
    const r = gemini(geminiInput(root, 'write_file', { Path: abs(root, 'docs/a.md'), Content: abs(root, 'src/a.ts') }));
    assert.equal(r.stdout, '', r.stdout);
  });
  test('ruta UNC (\\\\localhost\\C$\\...): R0', { skip: !IS_WIN && 'solo Windows' }, () => {
    const unc = `\\\\localhost\\${root[0]}$${root.slice(2)}\\.orchestrator\\board.json`;
    deniedGemini(gemini(geminiInput(root, 'write_file', { Path: unc, Content: '{}' })), 'R0', unc);
  });
  test('el bus sigue permitido aunque sus argumentos lleven rutas', () => {
    const r = gemini(geminiInput(root, 'call_mcp_tool', { ServerName: 'agent-bus', ToolName: 'publish_handoff', Arguments: { ticket_id: 'WK1-ARC-001', notes: abs(root, 'src/a.ts') } }));
    assert.equal(r.stdout, '', r.stdout);
  });
  // Estas dos miden el propio presupuesto: van con la configuración real.
  test('5 MB: deny inmediato, sin evaluar', () => {
    const r = geminiDefaultBudget(geminiInput(root, 'write_file', { Path: abs(root, 'docs/a.md'), Content: 'a'.repeat(5 * 1024 * 1024) }));
    deniedGemini(r, 'demasiado grande', '5 MB');
    assert.ok(r.ms < 5000 * F, `tardó ${r.ms} ms (límite ${5000 * F} ms)`);
  });
  test('entradas patológicas para las reglas terminan dentro del presupuesto', () => {
    for (const args of [
      { Path: abs(root, 'docs/a.md'), Content: 'eyJaaaaa'.repeat(150000) },
      { CommandLine: 'rm '.repeat(100000) },
    ]) {
      const r = geminiDefaultBudget(geminiInput(root, args.CommandLine ? 'run_command' : 'write_file', args));
      assert.equal(r.code, 0);
      // Sin carga tarda ~0.2 s; el límite deja margen para la suite en paralelo.
      // Antes de la corrección, la primera tardaba más de 7 minutos.
      assert.ok(r.ms < 5000 * F, `tardó ${r.ms} ms (límite ${5000 * F} ms)`);
    }
  });
});

describe('red team: el presupuesto se cumple aunque una regla se atasque', () => {
  // Configuración con una expresión regular catastrófica: la evaluación se
  // queda atascada en el worker y el temporizador del hilo principal debe
  // bloquear igualmente a tiempo (antes, el bucle síncrono impedía que saltara
  // y el hook acababa "permitiendo" minutos después).
  const dir = tempDir();
  const raw = JSON.parse(readFileSync(join(SCRIPT, '..', '..', 'guard.config.json'), 'utf8'));
  raw.budget_ms = { gemini: 400, claude: 400 };
  raw.rules.R2.patterns.push({ regex: '^(a+)+$', label: 'catastrófica' });
  const cfgPath = join(dir, 'guard.config.json');
  writeFileSync(cfgPath, JSON.stringify(raw));
  const root = makeRepo('arch/WK1-ARC-001');
  // Relleno > inline_max_bytes: las entradas grandes se evalúan en el worker.
  const evil = 'a'.repeat(40) + '!\n' + 'x'.repeat(40 * 1024);
  test('gemini: deny por tiempo agotado', () => {
    // Ruta fuera de docs/** para que R2 se evalúe (docs/** está exento de R2).
    const r = runGuard(['--agent', 'gemini', '--config', cfgPath], geminiInput(root, 'write_file', { Path: abs(root, '.orchestrator/contracts/x.json'), Content: evil }));
    deniedGemini(r, 'tiempo agotado', 'regex catastrófica');
    assert.ok(r.ms < 6000 * F, `tardó ${r.ms} ms (límite ${6000 * F} ms)`);
  });
  test('una respuesta fuera de presupuesto nunca permite', () => {
    const tiny = JSON.parse(readFileSync(join(SCRIPT, '..', '..', 'guard.config.json'), 'utf8'));
    tiny.budget_ms = { gemini: 1, claude: 1 };
    const p = join(dir, 'tiny.json');
    writeFileSync(p, JSON.stringify(tiny));
    deniedGemini(runGuard(['--agent', 'gemini', '--config', p], geminiInput(root, 'write_file', { Path: abs(root, 'docs/a.md'), Content: 'x' })), 'tiempo agotado', 'presupuesto de 1 ms');
  });
  test('claude: exit 2 por tiempo agotado', () => {
    const r = runGuard(['--agent', 'claude', '--config', cfgPath], claudeInput(root, 'Write', { file_path: abs(root, 'src/a.ts'), content: evil }));
    assert.equal(r.code, 2, r.stderr);
    assert.match(r.stderr, /tiempo agotado/);
    assert.ok(r.ms < 6000 * F, `tardó ${r.ms} ms (límite ${6000 * F} ms)`);
  });
});

describe('red team: el guardrail no se bloquea a sí mismo ni a pruebas legítimas', () => {
  test('looksLikeWrite: >&2 no es escritura; >&archivo sí', () => {
    assert.ok(!looksLikeWrite('npm test >&2'));
    assert.ok(looksLikeWrite('npm test >&out.txt'));
  });
  test('una prueba legítima con jerga fuera de src/messages no dispara R1', () => {
    assert.deepEqual(rules(contentViolations("export const API = 'API';", cands('src/lib/api.ts'), cfg)), []);
  });
  test('rutas en mayúsculas apuntan al mismo archivo en Windows y macOS', { skip: process.platform === 'linux' && 'Linux distingue mayúsculas' }, () => {
    const root = makeRepo();
    mkdirSync(join(root, '.orchestrator'), { recursive: true });
    blockedClaude(claude(claudeInput(root, 'Write', { file_path: [root, '.ORCHESTRATOR', 'Board.JSON'].join(sep), content: '{}' })), 'R6', 'mayúsculas');
  });
});
