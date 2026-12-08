// Pruebas de F0-009 sobre los comandos de hook TAL COMO están configurados en
// .agents/hooks.json y .claude/settings.json (no una copia escrita a mano):
//   - un intento de escribir un permiso de Gmail se bloquea en los dos
//     orquestadores;
//   - db-qa-gatekeeper no puede escribir ni con Write ni por terminal;
//   - un error interno del guard en modo gemini produce deny.
// El comando de Antigravity se ejecuta como lo hace agy: con shell (cmd /c o
// sh -c) y cwd = .agents/. Los destinos son repos SHA-256 temporales.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { abs, claudeInput, cleanEnv, cleanupTemps, fake, geminiInput, makeRepo } from './fixtures/guard/helpers.mjs';

after(cleanupTemps);

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const hooksJson = JSON.parse(readFileSync(join(REPO, '.agents', 'hooks.json'), 'utf8'));
const settings = JSON.parse(readFileSync(join(REPO, '.claude', 'settings.json'), 'utf8'));

const GEMINI_GUARD = hooksJson['vektor-guard'].PreToolUse[0].hooks[0];
const CLAUDE_GUARD = settings.hooks.PreToolUse[0].hooks[0];

/** Ejecuta el guard de Antigravity como agy: shell y cwd = .agents/. */
function geminiHook(input) {
  const r = spawnSync(GEMINI_GUARD.command, {
    shell: true,
    cwd: join(REPO, '.agents'),
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8',
    env: cleanEnv(),
    windowsHide: true,
    timeout: GEMINI_GUARD.timeout * 1000,
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** Ejecuta el guard de Claude Code en forma exec, expandiendo ${CLAUDE_PROJECT_DIR}. */
function claudeHook(input) {
  const args = CLAUDE_GUARD.args.map((a) => a.split('${CLAUDE_PROJECT_DIR}').join(REPO));
  const r = spawnSync(CLAUDE_GUARD.command, args, {
    input: JSON.stringify(input),
    encoding: 'utf8',
    env: cleanEnv({ CLAUDE_PROJECT_DIR: REPO }),
    windowsHide: true,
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

describe('permiso de Gmail (sufijo readonly) bloqueado en los dos orquestadores', () => {
  test('Antigravity (write_file, edit_file, run_command)', () => {
    const root = makeRepo('arch/WK1-ARC-001');
    const scope = fake.gmailScope();
    const target = abs(root, '.orchestrator/contracts/api/scopes.json');
    assert.match(denied(geminiHook(geminiInput(root, 'write_file', { Path: target, Content: JSON.stringify({ scopes: [scope] }) }))), /\bR2\b/);
    assert.match(denied(geminiHook(geminiInput(root, 'edit_file', { Path: target, Target: 'x', Replacement: scope }))), /\bR2\b/);
    assert.match(denied(geminiHook(geminiInput(root, 'run_command', { CommandLine: `echo ${scope} >> notas.txt` }))), /\bR2\b/);
    assert.match(denied(geminiHook(geminiInput(root, 'write_to_file', { TargetFile: target, CodeContent: JSON.stringify(['gmail', 'readonly'].join('.')) }))), /\bR2\b/);
  });

  test('Claude Code (Write, Edit, Bash)', () => {
    const root = makeRepo('develop');
    const scope = fake.gmailScope();
    const file = abs(root, 'src/server/google/scopes.ts');
    for (const [tool, ti] of [
      ['Write', { file_path: file, content: `export const SCOPES = ['${scope}'];\n` }],
      ['Edit', { file_path: file, old_string: '', new_string: `'${scope}'` }],
      ['Bash', { command: `echo ${scope} > src/server/google/scopes.ts` }],
    ]) {
      const r = claudeHook(claudeInput(root, tool, ti));
      assert.equal(r.code, 2, `${tool}: ${r.stderr}`);
      assert.match(r.stderr, /\bR2\b/, tool);
    }
  });

  test('una escritura limpia sí pasa (el hook no bloquea todo)', () => {
    const root = makeRepo('arch/WK1-ARC-001');
    const r = geminiHook(geminiInput(root, 'write_file', { Path: abs(root, 'docs/notas.md'), Content: 'calendar.readonly' }));
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, '', 'permitir = salida vacía, nunca "{}"');
    const dev = makeRepo('develop');
    const c = claudeHook(claudeInput(dev, 'Write', { file_path: abs(dev, 'docs/notas.md'), content: 'calendar.readonly' }));
    assert.equal(c.code, 0, c.stderr);
  });
});

describe('db-qa-gatekeeper no puede escribir', () => {
  const qa = { agent_type: 'db-qa-gatekeeper' };
  test('ni con Write/Edit (aunque se los dieran)', () => {
    const root = makeRepo('develop');
    for (const [tool, ti] of [
      ['Write', { file_path: abs(root, 'docs/a.md'), content: 'x' }],
      ['Edit', { file_path: abs(root, 'docs/a.md'), old_string: '', new_string: 'x' }],
    ]) {
      const r = claudeHook(claudeInput(root, tool, ti, qa));
      assert.equal(r.code, 2, `${tool}: ${r.stderr}`);
      assert.match(r.stderr, /\bR8\b/, tool);
    }
  });
  test('ni por terminal (echo x > archivo, tee, Set-Content, cp)', () => {
    const root = makeRepo('develop');
    for (const command of ['echo x > archivo', 'echo x >> archivo', 'npm test | tee salida.txt', 'Set-Content archivo x', 'cp a b', 'node -e "require(\'fs\').writeFileSync(\'a\',\'x\')"']) {
      const r = claudeHook(claudeInput(root, 'Bash', { command }, qa));
      assert.equal(r.code, 2, `${command}: ${r.stderr}`);
      assert.match(r.stderr, /\bR8\b/, command);
    }
  });
  test('sí puede verificar (npm test, git diff)', () => {
    const root = makeRepo('develop');
    for (const command of ['npm test', 'git diff --stat']) {
      const r = claudeHook(claudeInput(root, 'Bash', { command }, qa));
      assert.equal(r.code, 0, `${command}: ${r.stderr}`);
    }
  });
});

describe('error interno del guard en modo gemini: deny', () => {
  test('stdin que no es JSON, sin toolCall o run_command sin comando', () => {
    const root = makeRepo('arch/WK1-ARC-001');
    for (const input of ['esto no es json', '{"toolCall":', JSON.stringify({ cwd: root }), geminiInput(root, 'run_command', {})]) {
      const reason = denied(geminiHook(input));
      assert.match(reason, /error interno, se bloquea por seguridad/, JSON.stringify(input).slice(0, 80));
    }
  });
});
