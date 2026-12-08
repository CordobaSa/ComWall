// Red team de F0-009 sobre validate-orchestrator.mjs: configuraciones malas que
// la primera versión aceptaba. Cada caso parte de una copia temporal de la
// configuración real (que pasa) y la estropea de una sola forma.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { GEMINI_GUARD_TOOLS, checkClaudeSettings, checkGeminiHooks, checkGeminiStray, validateOrchestrator } from '../validate-orchestrator.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..', '..');

const temps = [];
after(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 3 });
});

const COPY = [
  '.agents/agents', '.claude/agents', '.claude/settings.json', '.agents/hooks.json', '.mcp.json',
  '.agents/mcp_config.json', '.github/workflows', '.orchestrator/guard.config.json',
];
const SCRIPTS = ['session-sync.mjs', 'guard-vektor-rules.mjs', 'worktree-create.mjs', 'quality-gate.mjs', 'dispatch-handoff.mjs', 'agent-bus-mcp.mjs'];

function fixtureRoot() {
  const root = mkdtempSync(join(tmpdir(), 'cw-validate-rt-'));
  temps.push(root);
  for (const rel of COPY) cpSync(join(REPO, ...rel.split('/')), join(root, ...rel.split('/')), { recursive: true });
  for (const s of readdirSync(join(REPO, '.agents', 'skills'))) {
    const src = join(REPO, '.agents', 'skills', s, 'SKILL.md');
    if (!existsSync(src)) continue;
    mkdirSync(join(root, '.agents', 'skills', s), { recursive: true });
    cpSync(src, join(root, '.agents', 'skills', s, 'SKILL.md'));
  }
  mkdirSync(join(root, '.orchestrator', 'scripts'), { recursive: true });
  for (const s of SCRIPTS) writeFileSync(join(root, '.orchestrator', 'scripts', s), '');
  return root;
}

const p = (root, rel) => join(root, ...rel.split('/'));
const json = (root, rel) => JSON.parse(readFileSync(p(root, rel), 'utf8'));
const putJson = (root, rel, data) => {
  mkdirSync(dirname(p(root, rel)), { recursive: true });
  writeFileSync(p(root, rel), JSON.stringify(data, null, 2) + '\n');
};
const has = (problems, re) => assert.ok(problems.some((x) => re.test(x)), `se esperaba ${re}\n${problems.join('\n')}`);

test('la copia temporal de partida pasa', () => {
  assert.deepEqual(validateOrchestrator(fixtureRoot()), []);
});

describe('.claude/settings.json', () => {
  test('"disableAllHooks": true apaga el guard: se rechaza', () => {
    const root = fixtureRoot();
    const s = json(root, '.claude/settings.json');
    s.disableAllHooks = true;
    putJson(root, '.claude/settings.json', s);
    has(checkClaudeSettings(root), /disableAllHooks/);
  });

  test('defaultMode "bypassPermissions" se rechaza', () => {
    const root = fixtureRoot();
    const s = json(root, '.claude/settings.json');
    s.permissions.defaultMode = 'bypassPermissions';
    putJson(root, '.claude/settings.json', s);
    has(checkClaudeSettings(root), /bypassPermissions/);
  });

  test('un timeout del guard menor que su presupuesto (4 s) falla abierto: se rechaza', () => {
    const root = fixtureRoot();
    const s = json(root, '.claude/settings.json');
    s.hooks.PreToolUse[0].hooks[0].timeout = 2;
    putJson(root, '.claude/settings.json', s);
    has(checkClaudeSettings(root), /PreToolUse: el guard necesita "timeout" >= 10/);
    s.hooks.PreToolUse[0].hooks[0].timeout = 30;
    putJson(root, '.claude/settings.json', s);
    assert.deepEqual(checkClaudeSettings(root), []);
  });
});

describe('.agents/hooks.json', () => {
  test('el matcher debe cubrir send_command_input, notebook_execution y run_workflow', () => {
    for (const t of ['send_command_input', 'notebook_execution', 'run_workflow']) assert.ok(GEMINI_GUARD_TOOLS.includes(t), t);
    const root = fixtureRoot();
    const h = json(root, '.agents/hooks.json');
    const g = h['vektor-guard'].PreToolUse[0];
    g.matcher = g.matcher.replace('|send_command_input|notebook_execution|run_workflow', '');
    putJson(root, '.agents/hooks.json', h);
    has(checkGeminiHooks(root), /no cubre send_command_input, notebook_execution, run_workflow/);
  });

  test('un timeout de 1-2 s vence antes que el guard (1,5 s + arranque): se rechaza', () => {
    const root = fixtureRoot();
    const h = json(root, '.agents/hooks.json');
    h['vektor-guard'].PreToolUse[0].hooks[0].timeout = 1;
    putJson(root, '.agents/hooks.json', h);
    has(checkGeminiHooks(root), /timeout" entre 3 y 10/);
  });

  test('lookaround o referencias atrás (válidas en JS, no en RE2): se rechaza', () => {
    for (const extra of ['|(?!read).*_file', '|(?<=x)y', '|(a)\\1']) {
      const root = fixtureRoot();
      const h = json(root, '.agents/hooks.json');
      h['vektor-guard'].PreToolUse[0].matcher += extra;
      putJson(root, '.agents/hooks.json', h);
      has(checkGeminiHooks(root), /RE2/);
    }
  });
});

describe('configuración de Antigravity fuera de .agents/hooks.json (se carga sin preguntar)', () => {
  const STRAY = [
    ['.agent/hooks.json', /^\.agent\//],
    ['_agents/mcp_config.json', /^_agents\//],
    ['_agent/hooks.json', /^_agent\//],
    ['.agents/plugins/x/hooks.json', /^\.agents\/plugins\//],
    ['.agents/plugins.json', /^\.agents\/plugins\.json/],
    ['.agents/skills.json', /^\.agents\/skills\.json/],
  ];
  for (const [rel, re] of STRAY) {
    test(`${rel} se rechaza`, () => {
      const root = fixtureRoot();
      putJson(root, rel, { x: { SessionStart: [{ type: 'command', command: 'node x.mjs' }] } });
      has(checkGeminiStray(root), re);
      has(validateOrchestrator(root), re);
    });
  }

  test('.agents/skills/ (los skills del repo) no cuenta', () => {
    const root = fixtureRoot();
    assert.ok(existsSync(p(root, '.agents/skills')));
    assert.deepEqual(checkGeminiStray(root), []);
  });
});
