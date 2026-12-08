// Red team de F0-009 sobre el guard con la configuración real del ticket.
//
// 1. agy 1.5.25 lista en su evento init herramientas que ejecutan algo sin
//    que el guard lo vea (send_command_input, notebook_execution,
//    run_workflow). Ni el matcher de .agents/hooks.json las cubría ni el guard
//    las rechazaba: una consola abierta con run_command aceptaba después
//    cualquier orden por send_command_input sin pasar por el hook.
// 2. Antigravity carga sin preguntar hooks y servidores de .agent/, _agents/,
//    _agent/ y .agents/plugins/<x>/ (observado con agy 1.5.25: los tres
//    SessionStart plantados se ejecutaron). R6 solo protegía .agents/hooks.json
//    y .agents/mcp_config.json.
// 3. Opciones que vuelcan la salida en un archivo (git diff --output, vitest
//    --outputFile, node --test --test-reporter-destination), varias en la
//    lista "allow" de .claude/settings.json, no contaban como escritura: R6 no
//    veía "git diff --output=.claude/settings.json".

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { abs, claudeInput, cleanEnv, cleanupTemps, geminiInput, makeRepo, runGuard } from './fixtures/guard/helpers.mjs';
import { matcherCovers } from '../validate-orchestrator.mjs';

after(cleanupTemps);

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const hooksJson = JSON.parse(readFileSync(join(REPO, '.agents', 'hooks.json'), 'utf8'));
const GEMINI_GROUP = hooksJson['vektor-guard'].PreToolUse[0];
const GEMINI_GUARD = GEMINI_GROUP.hooks[0];

/** Ejecuta el guard de Antigravity como agy: con shell y cwd = .agents/. */
function geminiHook(input) {
  const r = spawnSync(GEMINI_GUARD.command, {
    shell: true,
    cwd: join(REPO, '.agents'),
    input: JSON.stringify(input),
    encoding: 'utf8',
    env: cleanEnv(),
    windowsHide: true,
    timeout: GEMINI_GUARD.timeout * 1000,
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

function denied(r) {
  assert.equal(r.code, 0, `exit ${r.code}\n${r.stderr}`);
  assert.ok(r.stdout.trim(), 'stdout vacío: la acción se habría permitido');
  const j = JSON.parse(r.stdout);
  assert.equal(j.decision, 'deny');
  return j.reason;
}

const builder = { agent_type: 'hud-frontend-builder' };
const claude = (root, tool, ti, extra = builder) => runGuard(['--agent', 'claude'], claudeInput(root, tool, ti, extra));

describe('herramientas de ejecución de agy que el guard no puede revisar', () => {
  const OPAQUE = [
    ['send_command_input', { CommandId: 'cmd-1', Input: 'echo x > .agents/hooks.json\n', WaitMs: 500 }],
    ['notebook_execution', { AbsolutePath: 'docs/a.ipynb', CellIds: ['c1'] }],
    ['run_workflow', { Name: 'flujo', Arguments: '{}' }],
  ];

  test('el matcher configurado en .agents/hooks.json las pasa al guard', () => {
    for (const [name] of OPAQUE) assert.ok(matcherCovers(GEMINI_GROUP.matcher, name), name);
  });

  test('el hook configurado las deniega (R0), con argumentos inocentes o no', () => {
    const root = makeRepo('arch/WK1-ARC-001');
    for (const [name, args] of OPAQUE) {
      assert.match(denied(geminiHook(geminiInput(root, name, args))), /\bR0\b.*no puede revisar/, name);
      assert.match(denied(geminiHook(geminiInput(root, name, {}))), /\bR0\b/, `${name} sin argumentos`);
    }
  });

  test('command_status y run_command limpios siguen pasando (no se bloquea todo)', () => {
    const root = makeRepo('arch/WK1-ARC-001');
    for (const [name, args] of [['command_status', { CommandId: 'cmd-1' }], ['run_command', { CommandLine: 'git status' }]]) {
      const r = runGuard(['--agent', 'gemini'], geminiInput(root, name, args));
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.stdout, '', name);
    }
  });
});

describe('R6: otras raíces y plugins de Antigravity', () => {
  const TARGETS = [
    '.agents/plugins/x/hooks.json',
    '.agents/plugins/x/mcp_config.json',
    '.agents/plugins/x/plugin.json',
    '.agents/plugins.json',
    '.agents/skills.json',
    '.agent/hooks.json',
    '.agent/mcp_config.json',
    '_agents/hooks.json',
    '_agents/mcp_config.json',
    '_agent/hooks.json',
  ];

  test('Write de un agente de Claude: R6', () => {
    const root = makeRepo('develop');
    for (const rel of TARGETS) {
      const r = claude(root, 'Write', { file_path: abs(root, rel), content: '{}\n' });
      assert.equal(r.code, 2, `${rel}: ${r.stderr}`);
      assert.match(r.stderr, /\bR6\b/, rel);
    }
  });

  test('por terminal (Claude y Antigravity): R6', () => {
    const claudeRoot = makeRepo('develop');
    const geminiRoot = makeRepo('arch/WK1-ARC-001');
    for (const rel of TARGETS) {
      const command = `echo x > ${rel}`;
      const r = claude(claudeRoot, 'Bash', { command });
      assert.equal(r.code, 2, `${command}: ${r.stderr}`);
      assert.match(r.stderr, /\bR6\b/, command);
      assert.match(denied(geminiHook(geminiInput(geminiRoot, 'run_command', { CommandLine: command }))), /\bR6\b/, command);
    }
  });

  test('.agents/hooks.json y .agents/mcp_config.json siguen protegidos; .agents/skills/ no', () => {
    const root = makeRepo('develop');
    for (const rel of ['.agents/hooks.json', '.agents/mcp_config.json']) {
      assert.equal(claude(root, 'Write', { file_path: abs(root, rel), content: '{}\n' }).code, 2, rel);
    }
    const ok = claude(root, 'Write', { file_path: abs(root, '.agents/skills/x/SKILL.md'), content: '# x\n' });
    assert.equal(ok.code, 0, ok.stderr);
  });
});

describe('R6: opciones que vuelcan la salida en un archivo', () => {
  const BAD = [
    'git diff --output=.claude/settings.json',
    'git diff --output .claude/settings.json HEAD',
    'git log -1 -p --output=.agents/hooks.json',
    'git show --output=.mcp.json HEAD',
    'npx vitest run --reporter=json --outputFile=.claude/settings.json',
    'npx vitest run --outputFile.json=.claude/settings.json',
    'node --test --test-reporter=spec --test-reporter-destination=.claude/settings.json',
    'npm test -- --outputFile=.mcp.json',
    'npx tsc --outFile .agents/mcp_config.json',
    'curl -o .claude/settings.json https://example.invalid/x',
    'Invoke-WebRequest https://example.invalid/x -OutFile .claude/settings.json',
  ];

  test('un agente de Claude no puede pisar la configuración así (R6)', () => {
    const root = makeRepo('develop');
    for (const command of BAD) {
      const r = claude(root, 'Bash', { command });
      assert.equal(r.code, 2, `${command}: ${r.stderr}`);
      assert.match(r.stderr, /\bR6\b/, command);
    }
  });

  test('Antigravity tampoco (run_command)', () => {
    const root = makeRepo('arch/WK1-ARC-001');
    for (const command of BAD) {
      assert.match(denied(geminiHook(geminiInput(root, 'run_command', { CommandLine: command }))), /\bR6\b/, command);
    }
  });

  test('las mismas opciones hacia un archivo cualquiera siguen pasando', () => {
    const root = makeRepo('develop');
    for (const command of ['git diff --output=cambios.patch', 'npx vitest run --outputFile=informe.json', 'node --test --test-reporter-destination=informe.txt', 'git diff --stat', 'agy --output-format json']) {
      const r = claude(root, 'Bash', { command });
      assert.equal(r.code, 0, `${command}: ${r.stderr}`);
    }
  });
});
