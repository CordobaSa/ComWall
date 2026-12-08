// Regresión F0-009 del guardrail:
//   1. Las rutas de red y de dispositivo (\\host\..., //host/..., \\?\, \\.\)
//      se rechazan (R0) ANTES de tocar el disco. Antes, comprobar si existía
//      una ruta UNC podía tardar segundos con la máquina cargada y agotar el
//      presupuesto del hook (en Antigravity, un hook que vence deja pasar).
//   2. R6.agent_only protege la infraestructura del orquestador (scripts,
//      config, plantillas, esquemas y definiciones de agentes).
// Repos SHA-256 temporales; nunca se contacta un host real (.invalid).

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { isNetworkOrDevicePath, pathShapeProblems, resolveTarget } from '../lib/guard/target.mjs';
import { loadConfig } from '../lib/guard/config.mjs';
import { pathViolations } from '../lib/guard/rules.mjs';
import { IS_WIN, SCRIPT, abs, claudeInput, cleanupTemps, geminiInput, makeRepo, runGuard } from './fixtures/guard/helpers.mjs';

after(cleanupTemps);

const F = Number(process.env.VEKTOR_TEST_TIME_FACTOR) || (process.env.CI ? 3 : 1);
const HOST = 'vektor-sin-host.invalid';
// Con la configuración REAL: estas pruebas miden precisamente el presupuesto.
const claude = (input, env) => runGuard(['--agent', 'claude'], input, env);
const gemini = (input, env) => runGuard(['--agent', 'gemini'], input, env);
const BUDGET = JSON.parse(readFileSync(join(SCRIPT, '..', '..', 'guard.config.json'), 'utf8')).budget_ms;

function deny(r) {
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.stdout.trim(), 'se esperaba deny y el stdout está vacío');
  const j = JSON.parse(r.stdout);
  assert.equal(j.decision, 'deny');
  return j.reason;
}

const UNC_FORMS = [
  `\\\\${HOST}\\recurso\\repo\\docs\\a.md`,
  `//${HOST}/recurso/repo/docs/a.md`,
  '\\\\?\\C:\\repo\\docs\\a.md',
  '\\\\.\\C:\\repo\\docs\\a.md',
  '//?/C:/repo/docs/a.md',
];

describe('rutas de red y de dispositivo: forma', () => {
  test('isNetworkOrDevicePath: dos barras iniciales de cualquier tipo', () => {
    for (const p of UNC_FORMS) assert.equal(isNetworkOrDevicePath(p), true, p);
    for (const p of ['C:\\repo\\a', '/repo/a', 'docs/a.md', '\\repo\\a', '', null]) assert.equal(isNetworkOrDevicePath(p), false, String(p));
  });

  test('pathShapeProblems marca UNC en Windows y también en macOS/Linux', () => {
    for (const win of [true, false]) {
      assert.ok(pathShapeProblems(`//${HOST}/recurso/a`, win).some((x) => /red \(UNC\)/.test(x)), `win=${win}`);
    }
    assert.ok(pathShapeProblems(`\\\\${HOST}\\recurso\\a`, true).some((x) => /red \(UNC\)/.test(x)));
    assert.ok(pathShapeProblems('\\\\?\\C:\\a', true).some((x) => /dispositivo/.test(x)));
  });

  test('resolveTarget no calcula candidatos (no toca el disco) y deja R0', () => {
    const root = makeRepo();
    for (const p of UNC_FORMS) {
      for (const win of [true, false]) {
        const t = resolveTarget(p, root, root, { win });
        assert.equal(t.abs, null, p);
        assert.deepEqual(t.candidates, [], p);
        assert.ok(t.problems.length > 0, p);
      }
    }
  });

  test('una ruta relativa contra una base de red también se rechaza', () => {
    const t = resolveTarget('docs/a.md', `\\\\${HOST}\\recurso\\repo`, null, { win: true });
    assert.equal(t.abs, null);
    assert.ok(t.problems.some((x) => /carpeta de red/.test(x)));
  });
});

describe('rutas de red: el hook responde a tiempo', () => {
  const root = makeRepo('arch/WK1-ARC-001');
  const limit = (agent) => BUDGET[agent] * F;

  test('gemini: write_file a una ruta UNC -> deny R0 dentro del presupuesto real', () => {
    for (const p of UNC_FORMS) {
      const r = gemini(geminiInput(root, 'write_file', { Path: p, Content: 'x' }));
      const reason = deny(r);
      assert.match(reason, /\bR0\b/, `${p}\n${reason}`);
      assert.doesNotMatch(reason, /tiempo agotado/, p);
      assert.ok(r.ms < limit('gemini'), `${p}: ${Math.round(r.ms)} ms (límite ${limit('gemini')} ms)`);
    }
  });

  test('gemini: cwd y workspace de red no se consultan en disco', () => {
    const unc = `\\\\${HOST}\\recurso\\repo`;
    const r = gemini(geminiInput(root, 'write_file', { Path: abs(root, 'docs/a.md'), Content: 'x' }, { cwd: unc, workspacePaths: [unc] }));
    // Sin cwd utilizable, la raíz sale de la ruta absoluta del archivo: docs/ es su dominio.
    assert.equal(r.stdout, '', r.stdout);
    assert.ok(r.ms < limit('gemini'), `${Math.round(r.ms)} ms`);
    const rel = gemini(geminiInput(root, 'write_file', { Path: 'docs/a.md', Content: 'x' }, { cwd: unc, workspacePaths: [unc] }));
    assert.match(deny(rel), /\bR0\b/);
    assert.ok(rel.ms < limit('gemini'), `${Math.round(rel.ms)} ms`);
  });

  test('claude: Write a una ruta UNC -> exit 2 con R0 dentro del presupuesto real', () => {
    for (const p of UNC_FORMS) {
      const r = claude(claudeInput(root, 'Write', { file_path: p, content: 'x' }));
      assert.equal(r.code, 2, r.stderr);
      assert.match(r.stderr, /\bR0\b/, p);
      assert.ok(r.ms < limit('claude'), `${p}: ${Math.round(r.ms)} ms (límite ${limit('claude')} ms)`);
    }
  });

  test('claude: cwd de red sin bloquear una escritura local legítima', () => {
    const dev = makeRepo('develop');
    const r = claude(claudeInput(dev, 'Write', { file_path: abs(dev, 'docs/a.md'), content: 'x' }, { cwd: `\\\\${HOST}\\recurso` }));
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.ms < limit('claude'), `${Math.round(r.ms)} ms`);
  });

  test('Windows: \\\\localhost\\C$\\... (mismo archivo con otra forma) -> R0 sin agotar el presupuesto', { skip: !IS_WIN && 'solo Windows' }, () => {
    const unc = `\\\\localhost\\${root[0]}$${root.slice(2)}\\.orchestrator\\board.json`;
    const r = gemini(geminiInput(root, 'write_file', { Path: unc, Content: '{}' }));
    assert.match(deny(r), /\bR0\b/);
    assert.ok(r.ms < limit('gemini'), `${Math.round(r.ms)} ms`);
  });
});

describe('R6.agent_only: infraestructura del orquestador', () => {
  const cfg = loadConfig();
  const PROTECTED = [
    '.orchestrator/scripts/bus.mjs',
    '.orchestrator/scripts/lib/board.mjs',
    '.orchestrator/scripts/__tests__/x.test.mjs',
    '.orchestrator/scripts/validate-orchestrator.mjs',
    '.orchestrator/config.json',
    '.orchestrator/templates/claude-dispatch.md',
    '.orchestrator/schemas/envelope.schema.json',
    '.claude/agents/db-qa-gatekeeper.md',
    '.agents/agents/vektor-architect.md',
  ];
  const cands = (rel) => ({ abs: null, problems: [], candidates: [{ rel, foreign: false, kind: 'test' }] });
  const ctx = (agentContext) => ({ cfg, mode: 'claude', agentContext, ticket: null, ticketError: null, strict: false });

  test('cada patrón nuevo tiene su mensaje "fix"', () => {
    for (const pat of ['.orchestrator/scripts/**', '.orchestrator/config.json', '.orchestrator/templates/**', '.orchestrator/schemas/**', '.claude/agents/**', '.agents/agents/**']) {
      const e = cfg.R6.agentOnly.find((x) => x.pattern === pat);
      assert.ok(e, `falta ${pat} en R6.agent_only`);
      assert.match(e.fix, /solo (?:los|las|la) cambia una persona/);
    }
  });

  test('con contexto de agente: R6; sin él (persona): no', () => {
    for (const rel of PROTECTED) {
      assert.ok(pathViolations(cands(rel), ctx(true)).some((v) => v.rule === 'R6'), rel);
      assert.ok(!pathViolations(cands(rel), ctx(false)).some((v) => v.rule === 'R6'), `${rel}: una persona sí puede`);
    }
    for (const rel of ['.orchestrator/contracts/tickets/WK1.json', 'src/app/page.tsx', 'docs/qa/x.md']) {
      assert.ok(!pathViolations(cands(rel), ctx(true)).some((v) => v.rule === 'R6'), rel);
    }
  });

  test('hook claude (subagente) y gemini: escritura real bloqueada por R6', () => {
    const root = makeRepo('develop');
    const sub = { agent_type: 'hud-frontend-builder' };
    for (const rel of ['.orchestrator/scripts/bus.mjs', '.claude/agents/db-qa-gatekeeper.md', '.orchestrator/templates/claude-dispatch.md']) {
      const r = runGuard(['--agent', 'claude'], claudeInput(root, 'Write', { file_path: abs(root, rel), content: 'x' }, sub));
      assert.equal(r.code, 2, `${rel}: ${r.stderr}`);
      assert.match(r.stderr, /\bR6\b/, rel);
      assert.match(r.stderr, /solo (?:los|las|la) cambia una persona/, rel);
    }
    const arch = makeRepo('arch/WK1-ARC-001');
    for (const rel of ['.agents/agents/vektor-architect.md', '.orchestrator/schemas/envelope.schema.json', '.orchestrator/config.json']) {
      assert.match(deny(gemini(geminiInput(arch, 'write_file', { Path: abs(arch, rel), Content: 'x' }))), /\bR6\b/, rel);
    }
  });

  test('por terminal también: un comando que escribe en .orchestrator/scripts', () => {
    const root = makeRepo('develop');
    const r = runGuard(['--agent', 'claude'], claudeInput(root, 'Bash', { command: 'echo x > .orchestrator/scripts/bus.mjs' }, { agent_type: 'workers-backend-builder' }));
    assert.equal(r.code, 2, r.stderr);
    assert.match(r.stderr, /\bR6\b/);
  });
});
