// Pruebas de los modos hook del guardrail (--agent claude y --agent gemini),
// lanzando el script como proceso hijo con los stdin observados en F0-002.
// Todo ocurre en repos SHA-256 temporales; nunca se toca el repo real.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';

import {
  IS_WIN, SCRIPT, abs, claudeInput, cleanupTemps, commitAll, fake, fixture, geminiInput, git, makeRepo, runGuard,
  runGuardOpenStdin, tempDir, write,
} from './fixtures/guard/helpers.mjs';

after(cleanupTemps);

// Factor F de los límites de tiempo de estas pruebas (no del guard):
// VEKTOR_TEST_TIME_FACTOR, o 3 en CI, o 1.
const F = Number(process.env.VEKTOR_TEST_TIME_FACTOR) || (process.env.CI ? 3 : 1);

// Estas pruebas comprueban qué regla salta, no el presupuesto del guard (1500 ms
// para Gemini): con la suite completa en paralelo, "R3 en todos los valores de
// texto" acabó en "tiempo agotado (1500 ms)" en vez de R3. Como en
// guard-redteam, se lanzan con una copia de guard.config.json idéntica salvo por
// un presupuesto mayor, multiplicado por F. El código del guard no cambia; las
// pruebas de tiempo agotado usan la configuración real o la suya propia.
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

function assertAllowedClaude(r, what = '') {
  assert.equal(r.code, 0, `${what}\nstderr: ${r.stderr}`);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, '');
}
function assertBlockedClaude(r, rule, what = '') {
  assert.equal(r.code, 2, `${what} debería bloquearse\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, new RegExp(`\\b${rule}\\b`), `${what}: se esperaba ${rule}\n${r.stderr}`);
  assert.match(r.stderr, /Cómo hacerlo bien:/);
}
function denyOf(r) {
  assert.equal(r.code, 0, `exit ${r.code}\nstderr: ${r.stderr}`);
  if (r.stdout.trim() === '') return null;
  const j = JSON.parse(r.stdout);
  assert.equal(j.decision, 'deny');
  assert.equal(typeof j.reason, 'string');
  return j.reason;
}
function assertAllowedGemini(r, what = '') {
  assert.equal(denyOf(r), null, what);
  assert.equal(r.stdout, '', 'permitir = salida vacía');
}
function assertDeniedGemini(r, rule, what = '') {
  const reason = denyOf(r);
  assert.ok(reason, `${what} debería denegarse`);
  assert.match(reason, new RegExp(`\\b${rule}\\b`), `${what}: se esperaba ${rule}\n${reason}`);
}

const writeIn = (root, rel, content, extra) => claudeInput(root, 'Write', { file_path: abs(root, rel), content }, extra);
const bash = (root, command, extra) => claudeInput(root, 'Bash', { command, description: 'prueba' }, extra);
const pwsh = (root, command, extra) => claudeInput(root, 'PowerShell', { command, description: 'prueba' }, extra);

function ticketsFile(root, tickets) {
  write(root, '.orchestrator/contracts/tickets/WK1.json', JSON.stringify({ schema_version: 1, tickets }, null, 2));
}
const HUD_TICKET = {
  id: 'WK1-HUD-001',
  title: 'HUD',
  orchestrator: 'claude',
  assigned_subagent: 'hud-frontend-builder',
  allowed_files: ['src/components/hud/**', 'src/app/(hud)/**'],
  depends_on: [],
  read_context: [],
  acceptance_criteria: [{ id: 'AC1', text: 'x' }],
};

// ---------------------------------------------------------------------------
// Claude Code
// ---------------------------------------------------------------------------

describe('claude: R1 jerga en src/messages', () => {
  const root = makeRepo();
  test('"cronologico" y "cronológico" no disparan; claves con jerga tampoco', () => {
    const content = "export default {\n  apiKeyLabel: 'Panel',\n  orden: 'Orden cronologico',\n  orden2: 'Orden cronológico',\n  'tokenTitle': \"Energía Operativa\",\n};\n";
    assertAllowedClaude(claude(writeIn(root, 'src/messages/es/hud.ts', content)));
  });
  test('el valor "Tu API" de la clave apiKeyLabel sí dispara', () => {
    const r = claude(writeIn(root, 'src/messages/es/hud.ts', "export default {\n  apiKeyLabel: 'Tu API',\n};\n"));
    assertBlockedClaude(r, 'R1');
    assert.match(r.stderr, /"API"/);
  });
  test('lista blanca de nombres propios legales', () => {
    assertAllowedClaude(claude(writeIn(root, 'src/messages/es/legal.ts', "export default { politica: 'Cumplimos la Google API Services User Data Policy.' };\n")));
  });
  test('JSON de mensajes y comentarios', () => {
    assertBlockedClaude(claude(writeIn(root, 'src/messages/en/hud.json', '{ "apiKey": "Your Token" }')), 'R1');
    assertAllowedClaude(claude(writeIn(root, 'src/messages/en/hud.json', '{ "Token": "Access key", "webhook": "Notice" }')));
    assertAllowedClaude(claude(writeIn(root, 'src/messages/es/x.ts', "// Nada de API aquí\nexport default { a: 'Hola' }; /* Prompt */\n")));
  });
  test('fuera de src/messages no aplica', () => {
    assertAllowedClaude(claude(writeIn(root, 'src/lib/api.ts', "export const API = 'API';\n")));
  });
  test('Edit evalúa new_string en su contexto y solo lo que introduce', () => {
    write(root, 'src/messages/es/edit.ts', "export default {\n  titulo: 'Hola',\n  viejo: 'Tu Token',\n};\n");
    const edit = (o, n) => claudeInput(root, 'Edit', { file_path: abs(root, 'src/messages/es/edit.ts'), old_string: o, new_string: n, replace_all: false });
    assertBlockedClaude(claude(edit("'Hola'", "'Tu Prompt'")), 'R1', 'literal nuevo');
    assertBlockedClaude(claude(edit('Hola', 'Hola MCP')), 'R1', 'trozo sin comillas dentro de un literal');
    assertAllowedClaude(claude(edit('Hola', 'Saludos')), 'la violación previa no bloquea ediciones ajenas');
    const multi = claudeInput(root, 'MultiEdit', { file_path: abs(root, 'src/messages/es/edit.ts'), edits: [{ old_string: 'Hola', new_string: 'Hey' }, { old_string: 'Hey', new_string: 'Hey JSON' }] });
    assertBlockedClaude(claude(multi), 'R1', 'MultiEdit');
  });
});

describe('claude: R2 Gmail', () => {
  const root = makeRepo();
  test('bloquea en código, permite en docs, bloquea en comandos', () => {
    assertBlockedClaude(claude(writeIn(root, 'src/server/google/scopes.ts', `export const S = ['${fake.gmailScope()}'];\n`)), 'R2');
    assertBlockedClaude(claude(writeIn(root, 'src/x.ts', `fetch('https://${fake.gmailHost()}/')\n`)), 'R2');
    assertAllowedClaude(claude(writeIn(root, 'docs/adr/0002.md', `Prohibido ${fake.gmailScope()} y ${fake.gmailHost()}.\n`)));
    assertAllowedClaude(claude(writeIn(root, 'PROJECT_CONSTITUTION.md', `Prohibido ${fake.gmailHost()}\n`)));
    assertBlockedClaude(claude(bash(root, `curl https://${fake.gmailHost()}/x`)), 'R2');
  });
});

describe('claude: R3 secretos', () => {
  const root = makeRepo();
  test('nombres NEXT_PUBLIC_ y lista blanca', () => {
    assertBlockedClaude(claude(writeIn(root, 'src/lib/env.ts', `export const k = process.env.${fake.publicSecretName()};\n`)), 'R3');
    assertAllowedClaude(claude(writeIn(root, 'src/lib/env.ts', 'export const k = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;\n')));
  });
  test('patrones de claves reales (y el motivo no revela la clave)', () => {
    for (const make of [fake.google, fake.anthropic, fake.groq, fake.github, fake.aws, fake.supabase, fake.slack, fake.telegram, fake.pem]) {
      const value = make();
      const r = claude(writeIn(root, 'src/server/x.ts', `const v = ${JSON.stringify(value)};\n`));
      assertBlockedClaude(r, 'R3', value.slice(0, 4));
      assert.ok(!r.stderr.includes(value));
    }
    assertBlockedClaude(claude(writeIn(root, 'supabase/seed.sql', `-- ${fake.jwt('service_role')}\n`)), 'R3', 'JWT service_role');
    assertAllowedClaude(claude(writeIn(root, 'supabase/seed.sql', `-- ${fake.jwt('anon')}\n`)), 'JWT anon');
  });
  test('las pruebas y fixtures del guard están exentas de (b)', () => {
    assertAllowedClaude(claude(writeIn(root, '.orchestrator/scripts/__tests__/guard-extra.test.mjs', `const v = '${fake.google()}';\n`)));
    assertBlockedClaude(claude(writeIn(root, '.orchestrator/scripts/__tests__/otro.test.mjs', `const v = '${fake.google()}';\n`)), 'R3');
  });
  test('archivos .env y .dev.vars', () => {
    for (const rel of ['.env', '.env.local', 'apps/web/.env.production', '.dev.vars', '.dev.vars.preview']) {
      assertBlockedClaude(claude(writeIn(root, rel, 'A=\n')), 'R3', rel);
    }
    assertAllowedClaude(claude(writeIn(root, '.env.example', 'A=\nFEATURE_BILLING=false\n')));
    assertBlockedClaude(claude(writeIn(root, '.env.example', 'GROQ_API_KEY=abc\n')), 'R3', 'valor en .env.example');
    assertBlockedClaude(claude(bash(root, 'echo A=1 >> .env.local')), 'R3', 'redirección a .env.local');
    assertBlockedClaude(claude(pwsh(root, 'Copy-Item .env.example .dev.vars')), 'R3', 'copia a .dev.vars');
    assertAllowedClaude(claude(bash(root, 'cat .env.example')));
  });
  test('claves en comandos', () => {
    const r = claude(bash(root, `curl -H "Authorization: Bearer ${fake.openai()}" https://example.invalid`));
    assertBlockedClaude(r, 'R3');
  });
});

describe('claude: R4 destructivos', () => {
  const root = makeRepo();
  test('Bash y PowerShell', () => {
    for (const c of ['rm -rf node_modules', 'rm -r -f dist', 'git push --force origin develop', 'git reset --hard', 'git clean -fd', 'supabase db reset --linked']) {
      assertBlockedClaude(claude(bash(root, c)), 'R4', c);
    }
    for (const c of ['Remove-Item -Recurse -Force .next', 'ri .next -r -fo', 'cmd /c rd /s /q .next', 'del /s /q dist']) {
      assertBlockedClaude(claude(pwsh(root, c)), 'R4', c);
    }
    for (const c of ['npm test', 'git push origin feat/WK1-HUD-001', 'rm dist/a.js', 'Remove-Item dist/a.js']) {
      assertAllowedClaude(claude(bash(root, c)), c);
    }
  });
});

describe('claude: R5 dominio del ticket', () => {
  test('rama feat/<ID>: solo allowed_files', () => {
    const root = makeRepo('feat/WK1-HUD-001');
    ticketsFile(root, [HUD_TICKET]);
    assertAllowedClaude(claude(writeIn(root, 'src/components/hud/command-bar.tsx', 'export {};\n')));
    assertAllowedClaude(claude(writeIn(root, 'src/app/(hud)/consola/page.tsx', 'export {};\n')));
    const r = claude(writeIn(root, 'src/lib/x.ts', 'export {};\n'));
    assertBlockedClaude(r, 'R5');
    assert.match(r.stderr, /WK1-HUD-001/);
    assertAllowedClaude(claude(claudeInput(root, 'Write', { file_path: join(tempDir(), 'fuera.txt'), content: 'x' })), 'fuera del repo');
  });
  test('VEKTOR_TICKET cuando la rama no es de ticket', () => {
    const root = makeRepo('develop');
    ticketsFile(root, [HUD_TICKET]);
    assertBlockedClaude(claude(writeIn(root, 'src/lib/x.ts', 'x'), { VEKTOR_TICKET: 'WK1-HUD-001' }), 'R5');
    assertAllowedClaude(claude(writeIn(root, 'src/components/hud/a.tsx', 'x'), { VEKTOR_TICKET: 'WK1-HUD-001' }));
    assertAllowedClaude(claude(writeIn(root, 'src/lib/x.ts', 'x')), 'sin ticket, R5 no aplica');
  });
  test('definición del ticket ausente o inválida: bloquea con motivo', () => {
    const root = makeRepo('feat/WK1-API-009');
    ticketsFile(root, [HUD_TICKET]);
    const r = claude(writeIn(root, 'src/components/hud/a.tsx', 'x'));
    assertBlockedClaude(r, 'R5');
    assert.match(r.stderr, /no se encontró la definición del ticket WK1-API-009/);
    const root2 = makeRepo('develop');
    assertBlockedClaude(claude(writeIn(root2, 'src/a.ts', 'x'), { VEKTOR_TICKET: 'wk1 hud' }), 'R5', 'ID inválido');
  });
  test('VEKTOR_STRICT=1 sin ticket bloquea toda escritura', () => {
    const root = makeRepo('develop');
    assertBlockedClaude(claude(writeIn(root, 'src/a.ts', 'x'), { VEKTOR_STRICT: '1' }), 'R5');
  });
  test('escribir desde un worktree en el checkout principal se bloquea', () => {
    const main = makeRepo('develop');
    ticketsFile(main, [HUD_TICKET]);
    write(main, 'README.md', '# x\n');
    commitAll(main);
    const wt = join(main, '.claude', 'worktrees', 'WK1-HUD-001');
    git(main, 'worktree', 'add', '-q', '-b', 'feat/WK1-HUD-001', wt);
    assertAllowedClaude(claude(claudeInput(wt, 'Write', { file_path: abs(wt, 'src/components/hud/a.tsx'), content: 'x' })));
    const r = claude(claudeInput(wt, 'Write', { file_path: abs(main, 'src/components/hud/a.tsx'), content: 'x' }));
    assertBlockedClaude(r, 'R5', 'otro árbol de trabajo');
    assertBlockedClaude(claude(claudeInput(wt, 'Write', { file_path: abs(main, '.orchestrator/board.json'), content: '{}' })), 'R6', 'board.json del checkout principal');
  });
});

describe('claude: R6 estado y configuración', () => {
  const root = makeRepo();
  test('siempre bloqueados, también en la sesión interactiva', () => {
    for (const rel of ['.orchestrator/board.json', '.orchestrator/queue/to-claude.json', '.orchestrator/handoffs/WK1/x.json', '.claude/skills/x/SKILL.md']) {
      assertBlockedClaude(claude(writeIn(root, rel, '{}')), 'R6', rel);
    }
    const r = claude(writeIn(root, '.claude/skills/x/SKILL.md', 'x'));
    assert.match(r.stderr, /npm run skills:sync/);
    assertBlockedClaude(claude(bash(root, 'echo {} > .orchestrator/board.json')), 'R6', 'shell');
    assertAllowedClaude(claude(bash(root, 'cat .orchestrator/board.json')));
  });
  test('configuración: permitida a la persona, bloqueada a agentes', () => {
    const files = ['.mcp.json', '.agents/mcp_config.json', '.agents/hooks.json', '.claude/settings.json', '.orchestrator/guard.config.json',
      '.orchestrator/scripts/guard-vektor-rules.mjs', '.orchestrator/scripts/lib/guard/rules.mjs'];
    for (const rel of files) {
      assertAllowedClaude(claude(writeIn(root, rel, '{}')), `sesión interactiva: ${rel}`);
      assertBlockedClaude(claude(writeIn(root, rel, '{}', { agent_type: 'workers-backend-builder' })), 'R6', `agent_type: ${rel}`);
    }
    assertBlockedClaude(claude(writeIn(root, '.mcp.json', '{}'), { VEKTOR_STRICT: '1' }), 'R6');
    ticketsFile(root, [{ ...HUD_TICKET, allowed_files: ['**'] }]);
    assertBlockedClaude(claude(writeIn(root, '.claude/settings.json', '{}'), { VEKTOR_TICKET: 'WK1-HUD-001' }), 'R6', 'VEKTOR_TICKET');
  });
});

describe('claude: R7 HITL', () => {
  const root = makeRepo();
  test('importar el adaptador de escritura fuera de src/server/hitl', () => {
    assertBlockedClaude(claude(writeIn(root, 'src/server/protocols/morning.ts', "import { insertEvent } from '@/server/google/write/calendar';\n")), 'R7');
    assertBlockedClaude(claude(writeIn(root, 'src/server/protocols/morning.ts', "const w = require('../google/write');\n")), 'R7');
    assertBlockedClaude(claude(writeIn(root, 'src/app/api/x/route.ts', "export { a } from '@/server/google/write';\n")), 'R7');
    assertAllowedClaude(claude(writeIn(root, 'src/server/hitl/execute.ts', "import { insertEvent } from '@/server/google/write/calendar';\n")));
    assertAllowedClaude(claude(writeIn(root, 'src/server/protocols/morning.ts', "import { list } from '@/server/google/read/calendar';\n")));
  });
});

describe('claude: R8 db-qa-gatekeeper', () => {
  const root = makeRepo();
  const qa = { agent_type: 'db-qa-gatekeeper' };
  test('no puede escribir con ninguna herramienta', () => {
    assertBlockedClaude(claude(writeIn(root, 'supabase/tests/a.sql', 'select 1;', qa)), 'R8');
    assertBlockedClaude(claude(claudeInput(root, 'Edit', { file_path: abs(root, 'a.txt'), old_string: 'a', new_string: 'b' }, qa)), 'R8');
    assertBlockedClaude(claude(claudeInput(root, 'NotebookEdit', { notebook_path: abs(root, 'n.ipynb'), new_source: 'x' }, qa)), 'R8');
  });
  test('solo comandos de la lista blanca, sin redirecciones', () => {
    for (const c of ['npm test', 'npm run typecheck', 'npx vitest run src/server', 'npx tsc --noEmit', 'supabase test db', 'git diff --stat', 'rg -n lockdown src', 'npm test 2>&1']) {
      assertAllowedClaude(claude(bash(root, c, qa)), c);
    }
    for (const c of ['echo x > a.txt', 'npm test; rm a.txt', 'cat a | tee b', 'npx eslint --fix .', 'node -e "1"', 'ls $(touch x)', 'git commit -m x']) {
      assertBlockedClaude(claude(bash(root, c, qa)), 'R8', c);
    }
    assertBlockedClaude(claude(pwsh(root, 'Get-Content a.txt | Set-Content b.txt', qa)), 'R8');
  });
});

describe('claude: rutas no canónicas', () => {
  const root = makeRepo();
  test("'..' en la ruta", () => {
    const p = [root, 'src', '..', '.orchestrator', 'board.json'].join(sep);
    const r = claude(claudeInput(root, 'Write', { file_path: p, content: '{}' }));
    assertBlockedClaude(r, 'R0');
    assert.match(r.stderr, /R6/, 'además se detecta el destino real');
  });
  test('prefijo \\\\?\\ y barras mixtas', { skip: !IS_WIN && 'solo Windows' }, () => {
    assertBlockedClaude(claude(claudeInput(root, 'Write', { file_path: `\\\\?\\${abs(root, 'src/a.ts')}`, content: 'x' })), 'R0');
    assertBlockedClaude(claude(claudeInput(root, 'Write', { file_path: `${root}\\src/a.ts`, content: 'x' })), 'R0');
  });
  test('ruta absoluta con \\ y mayúsculas distintas en Windows', { skip: !IS_WIN && 'solo Windows' }, () => {
    const p = abs(root, '.orchestrator/board.json').toUpperCase().replace(/^([A-Z]):/, (m) => m.toLowerCase());
    assert.ok(p.includes('\\'));
    assertBlockedClaude(claude(claudeInput(root, 'Write', { file_path: p, content: '{}' })), 'R6');
    const q = abs(root, '.CLAUDE/Skills/x/SKILL.md');
    assertBlockedClaude(claude(claudeInput(root, 'Write', { file_path: q, content: 'x' })), 'R6');
    assertAllowedClaude(claude(claudeInput(root, 'Write', { file_path: abs(root, 'src/components/hud/a.tsx'), content: 'x' })));
  });
  test('en Linux las mayúsculas cuentan (en macOS, APFS no las distingue) y "\\" no es separador', { skip: IS_WIN && 'solo POSIX' }, () => {
    const r = claude(claudeInput(root, 'Write', { file_path: abs(root, '.ORCHESTRATOR/Board.json'), content: '{}' }));
    if (process.platform === 'darwin') assertBlockedClaude(r, 'R6', 'macOS: misma ruta que .orchestrator/board.json');
    else assertAllowedClaude(r);
    assertBlockedClaude(claude(claudeInput(root, 'Write', { file_path: `${root}/src\\a.ts`, content: 'x' })), 'R0');
  });
});

describe('claude: errores', () => {
  const root = makeRepo();
  test('stdin inválido o incompleto bloquea con exit 2 y motivo claro', () => {
    for (const input of ['no es json', '', '[]', JSON.stringify({ tool_name: 'Write', tool_input: {} })]) {
      const r = claude(input);
      assert.equal(r.code, 2, input);
      assert.match(r.stderr, /error interno/i);
    }
    assertAllowedClaude(claude(claudeInput(root, 'Read', { file_path: abs(root, 'a') })), 'herramientas de lectura');
  });
  test('configuración ausente: bloquea', () => {
    const r = runGuard(['--agent', 'claude', '--config', join(tempDir(), 'no.json')], writeIn(root, 'a.txt', 'x'));
    assert.equal(r.code, 2);
    assert.match(r.stderr, /configuración del guardrail/);
  });
});

describe('claude: fixtures con el stdin observado', () => {
  test('Write y Bash', () => {
    const root = makeRepo();
    const w = fixture('claude-write.json', { ROOT: root, FILE: ['src', 'messages', 'es', 'a.ts'].join(sep), CONTENT: "export default { a: 'Copia el Endpoint' };" });
    assertBlockedClaude(claude(w), 'R1');
    const ok = fixture('claude-write.json', { ROOT: root, FILE: ['src', 'messages', 'es', 'a.ts'].join(sep), CONTENT: "export default { a: 'Vincular cuenta' };" });
    assertAllowedClaude(claude(ok));
    assertBlockedClaude(claude(fixture('claude-bash.json', { ROOT: root, COMMAND: 'git push -f', AGENT_TYPE: '' })), 'R4');
    assertBlockedClaude(claude(fixture('claude-bash.json', { ROOT: root, COMMAND: 'npm ci', AGENT_TYPE: 'db-qa-gatekeeper' })), 'R8');
    assertAllowedClaude(claude(fixture('claude-bash.json', { ROOT: root, COMMAND: 'npm test', AGENT_TYPE: 'db-qa-gatekeeper' })));
  });
});

describe('rendimiento', () => {
  test('un hook termina en menos de 500 ms (coste propio sobre el arranque de node)', () => {
    const root = makeRepo('feat/WK1-HUD-001');
    ticketsFile(root, [{ ...HUD_TICKET, allowed_files: [...HUD_TICKET.allowed_files, 'src/messages/**'] }]);
    write(root, 'src/messages/es/hud.ts', "export default {\n" + Array.from({ length: 300 }, (_, k) => `  k${k}: 'Texto ${k}',`).join('\n') + '\n};\n');
    const input = claudeInput(root, 'Edit', { file_path: abs(root, 'src/messages/es/hud.ts'), old_string: "'Texto 1'", new_string: "'Texto uno'" });
    // GUARD_PERF_LIMIT_MS fija el límite tal cual; si no, 500 ms por el factor F (el presupuesto real del hook es 1500 ms).
    const limit = Number(process.env.GUARD_PERF_LIMIT_MS) || 500 * F;
    // node --test ejecuta muchos archivos en paralelo: con la CPU saturada,
    // solo arrancar Node ya cuesta cientos de ms. Se mide intercalado un
    // `node -e 0` como línea base y el límite se aplica al coste propio del
    // guard sobre esa base (arranque de Node sin carga: ~50 ms).
    const NODE_BOOT_UNLOADED = 50;
    const times = [];
    const base = [];
    const bare = () => {
      const t0 = performance.now();
      spawnSync(process.execPath, ['-e', '0'], { windowsHide: true });
      return performance.now() - t0;
    };
    const g = geminiInput(root, 'write_file', { Path: abs(root, 'docs/a.md'), Content: 'x' });
    for (let k = 0; k < 8; k++) {
      base.push(bare());
      const r = k < 5 ? claude(input) : gemini(g);
      assert.equal(r.code, 0, r.stderr);
      times.push(r.ms);
    }
    const best = Math.min(...times);
    const baseline = Math.min(...base);
    const own = best - Math.max(0, baseline - NODE_BOOT_UNLOADED);
    assert.ok(own < limit, `mejor tiempo ${best.toFixed(0)} ms con node -e 0 en ${baseline.toFixed(0)} ms: coste propio ${own.toFixed(0)} ms (límite ${limit} ms); tiempos: ${times.map((t) => t.toFixed(0)).join(', ')}`);
  });
});

// ---------------------------------------------------------------------------
// Antigravity
// ---------------------------------------------------------------------------

describe('gemini: dominio y estado', () => {
  const root = makeRepo('arch/WK1-ARC-001');
  test('permite su dominio con salida vacía', () => {
    assertAllowedGemini(gemini(geminiInput(root, 'write_file', { Path: abs(root, 'docs/adr/0002-x.md'), Content: '# ADR\n' })));
    assertAllowedGemini(gemini(geminiInput(root, 'write_file', { Path: abs(root, '.orchestrator/contracts/tickets/WK1.json'), Content: '{}', Overwrite: true })));
    assertAllowedGemini(gemini(geminiInput(root, 'write_file', { Path: abs(root, 'src/contracts/protocols.ts'), Content: 'export {};' })));
  });
  test('deniega fuera de su dominio', () => {
    assertDeniedGemini(gemini(geminiInput(root, 'write_file', { Path: abs(root, 'src/components/hud/a.tsx'), Content: 'x' })), 'R5');
    assertDeniedGemini(gemini(geminiInput(root, 'edit_file', { Path: abs(root, 'package.json'), Target: 'a', Replacement: 'b' })), 'R5');
    const r = gemini(geminiInput(root, 'write_file', { Path: abs(root, '.agents/hooks.json'), Content: '{}' }));
    assertDeniedGemini(r, 'R6');
    assertDeniedGemini(r, 'R5');
    assertDeniedGemini(gemini(geminiInput(root, 'write_file', { Path: abs(root, '.orchestrator/board.json'), Content: '{}' })), 'R6');
  });
  test('permite artefactos fuera del repo', () => {
    const brain = join(tempDir('cw-agy-brain-'), 'task.md');
    assertAllowedGemini(gemini(geminiInput(root, 'write_file', { Path: brain, Content: '- [ ] x' })));
  });
  test('herramientas heredadas: claves de ruta alternativas', () => {
    assertDeniedGemini(gemini(geminiInput(root, 'write_to_file', { TargetFile: abs(root, 'src/lib/a.ts'), CodeContent: 'x' })), 'R5');
    assertDeniedGemini(gemini(geminiInput(root, 'replace_file_content', { TargetFile: abs(root, 'src/lib/a.ts'), ReplacementChunks: [{ TargetContent: 'a', ReplacementContent: 'b' }] })), 'R5');
    assertDeniedGemini(gemini(geminiInput(root, 'sed_file', { file_path: abs(root, 'src/lib/a.ts'), expr: 's/a/b/' })), 'R5');
    assertDeniedGemini(gemini(geminiInput(root, 'mystery_tool', { Destination: abs(root, 'src/lib/a.ts'), Data: 'x' })), 'R5', 'ruta absoluta en clave desconocida');
    assertAllowedGemini(gemini(geminiInput(root, 'multi_replace_file_content', { TargetFile: abs(root, 'docs/a.md'), ReplacementChunks: [{ TargetContent: 'a', ReplacementContent: 'b' }] })));
  });
  test("'..' se rechaza", () => {
    assertDeniedGemini(gemini(geminiInput(root, 'write_file', { Path: [root, 'docs', '..', 'src', 'a.ts'].join(sep), Content: 'x' })), 'R0');
  });
});

describe('gemini: contenido y comandos', () => {
  const root = makeRepo('arch/WK1-ARC-001');
  test('R2: docs exentos, comandos no', () => {
    assertAllowedGemini(gemini(geminiInput(root, 'write_file', { Path: abs(root, 'docs/seguridad.md'), Content: `Prohibido ${fake.gmailScope()}` })));
    assertDeniedGemini(gemini(geminiInput(root, 'write_file', { Path: abs(root, '.orchestrator/contracts/api/scopes.json'), Content: `["${fake.gmailScope()}"]` })), 'R2');
    assertDeniedGemini(gemini(geminiInput(root, 'run_command', { CommandLine: `curl https://${fake.gmailHost()}`, WaitMsBeforeAsync: 0 })), 'R2');
  });
  test('R3 en todos los valores de texto, también anidados', () => {
    const chunks = [{ StartLine: 1, TargetContent: 'a', ReplacementContent: `key: ${fake.google()}` }];
    assertDeniedGemini(gemini(geminiInput(root, 'multi_replace_file_content', { TargetFile: abs(root, 'docs/a.md'), ReplacementChunks: chunks })), 'R3');
    assertDeniedGemini(gemini(geminiInput(root, 'call_mcp_tool', { ServerName: 'x', ToolName: 'note', Arguments: { deep: [{ v: fake.github() }] } })), 'R3');
    assertDeniedGemini(gemini(geminiInput(root, 'write_file', { Path: abs(root, 'docs/env.md'), Content: `${fake.publicSecretName()}=` })), 'R3');
  });
  test('R4 en run_command', () => {
    for (const c of ['git push --force', 'Remove-Item -Recurse -Force node_modules', 'rm -rf .next']) {
      assertDeniedGemini(gemini(geminiInput(root, 'run_command', { CommandLine: c, WaitMsBeforeAsync: 500, toolSummary: 'x' })), 'R4', c);
    }
    assertAllowedGemini(gemini(geminiInput(root, 'run_command', { CommandLine: 'npm test', WaitMsBeforeAsync: 500, toolSummary: 'x' })));
  });
  test('call_mcp_tool del bus permitido', () => {
    assertAllowedGemini(gemini(geminiInput(root, 'call_mcp_tool', { ServerName: 'agent-bus', ToolName: 'read_board', Arguments: {} })));
    assertAllowedGemini(gemini(geminiInput(root, 'call_mcp_tool', { ServerName: 'fs', ToolName: 'read_file', Arguments: { path: abs(root, 'src/a.ts') } })), 'lectura');
    assertDeniedGemini(gemini(geminiInput(root, 'call_mcp_tool', { ServerName: 'fs', ToolName: 'write_file', Arguments: { path: abs(root, 'src/a.ts'), content: 'x' } })), 'R5');
  });
  test('fixtures con el stdin observado', () => {
    const f = (name, vars) => gemini(fixture(name, { ROOT: root, ...vars }));
    assertAllowedGemini(f('gemini-write_file.json', { FILE: ['docs', 'qa', 'a.md'].join(sep), CONTENT: '# QA' }));
    assertDeniedGemini(f('gemini-write_file.json', { FILE: ['src', 'a.ts'].join(sep), CONTENT: 'x' }), 'R5');
    write(root, 'docs/b.md', 'hola\n');
    assertAllowedGemini(f('gemini-edit_file.json', { FILE: ['docs', 'b.md'].join(sep), TARGET: 'hola', REPLACEMENT: 'adiós' }));
    assertDeniedGemini(f('gemini-run_command.json', { COMMAND: 'git reset --hard' }), 'R4');
    assertAllowedGemini(f('gemini-run_command.json', { COMMAND: 'git status' }));
    assertAllowedGemini(f('gemini-call_mcp_tool.json', { TOOL: 'claim_ticket', NOTE: 'ok' }));
    assertDeniedGemini(f('gemini-call_mcp_tool.json', { TOOL: 'publish_handoff', NOTE: fake.gmailScope() }), 'R2');
  });
});

describe('gemini: fallos internos => deny', () => {
  test('stdin inválido, sin toolCall o args raros', () => {
    for (const input of ['{', '', 'null', JSON.stringify({ cwd: '.' }), JSON.stringify({ toolCall: { name: 'write_file', args: 5 } })]) {
      const reason = denyOf(gemini(input));
      assert.ok(reason, `debería denegar: ${input}`);
      assert.match(reason, /error interno/);
    }
  });
  test('configuración rota => deny', () => {
    const bad = join(tempDir(), 'guard.config.json');
    writeFileSync(bad, '{"schema_version": 1, "rules": {}}');
    const root = makeRepo();
    const r = runGuard(['--agent', 'gemini', '--config', bad], geminiInput(root, 'write_file', { Path: abs(root, 'docs/a.md'), Content: 'x' }));
    assert.match(denyOf(r), /error interno/);
  });
  test('tiempo agotado propio (stdin que nunca se cierra) => deny', async () => {
    const r = await runGuardOpenStdin(['--agent', 'gemini']);
    assert.equal(r.code, 0);
    const j = JSON.parse(r.stdout);
    assert.equal(j.decision, 'deny');
    assert.match(j.reason, /tiempo agotado/);
    assert.ok(r.ms < 5000 * F, `tardó ${r.ms} ms (límite ${5000 * F} ms)`);
  });
  test('argumento desconocido => deny', () => {
    const r = runGuard(['--agent', 'gemini', '--bogus'], '{}');
    assert.match(denyOf(r), /argumento desconocido/);
  });
});

