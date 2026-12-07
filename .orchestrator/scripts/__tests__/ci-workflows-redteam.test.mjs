// Red team de F0-011: comprobaciones de los workflows que la prueba base no
// cubría. Node puro, sin dependencias y sin parser YAML.
// Cada comprobación lleva un control negativo con YAML sintético.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const WORKFLOWS_DIR = path.join(ROOT, '.github', 'workflows');
const CI_FILE = 'ci-quality-gate.yml';
const DEPLOY_FILES = ['deploy-preview.yml', 'deploy-production.yml'];
const REQUIRED_CHECK = 'quality-gate';

// SHA-256 de gitleaks_8.30.1_linux_x64.tar.gz en gitleaks_8.30.1_checksums.txt
// de la release oficial v8.30.1 de gitleaks/gitleaks (comprobado de forma
// independiente al revisar F0-011). Si cambia la versión, se actualizan los dos.
const GITLEAKS_LINUX_X64_SHA256 = '551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb';

function readWorkflow(f) {
  return fs.readFileSync(path.join(WORKFLOWS_DIR, f), 'utf8').replace(/\r\n/g, '\n');
}

function workflowFiles() {
  return fs
    .readdirSync(WORKFLOWS_DIR)
    .filter((f) => /\.ya?ml$/.test(f))
    .sort();
}

const indentOf = (l) => l.length - l.trimStart().length;

/** Bloques "run:" (en línea o "|"/">") con su línea inicial. */
export function runBlocks(text) {
  const lines = text.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)(?:-\s+)?run:\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    const head = m[2].trim();
    if (/^[|>][-+0-9]*$/.test(head)) {
      const base = indentOf(lines[i]);
      const body = [];
      let j = i + 1;
      for (; j < lines.length; j++) {
        if (lines[j].trim() && indentOf(lines[j]) <= base) break;
        body.push(lines[j]);
      }
      out.push({ line: i + 1, body: body.join('\n') });
      i = j - 1;
    } else {
      out.push({ line: i + 1, body: head });
    }
  }
  return out;
}

/** Expresiones ${{ }} dentro de scripts run (vector de inyección). */
export function runExpressionProblems(text) {
  return runBlocks(text)
    .filter((b) => /\$\{\{/.test(b.body))
    .map((b) => `línea ${b.line}: expresión \${{ }} dentro de run (pásala por env)`);
}

/** Jobs de primer nivel: { id, name, if, uses, lines } por sangría. */
export function jobsOf(text) {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => /^jobs:\s*$/.test(l));
  if (start === -1) return [];
  const jobs = [];
  let cur = null;
  let jobIndent = -1;
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    if (!l.trim() || l.trimStart().startsWith('#')) continue;
    const ind = indentOf(l);
    if (ind === 0) break;
    if (jobIndent === -1) jobIndent = ind;
    if (ind === jobIndent) {
      const m = /^\s*([A-Za-z0-9_-]+):\s*$/.exec(l);
      cur = { id: m ? m[1] : null, name: null, if: null, uses: null, lines: [] };
      jobs.push(cur);
      continue;
    }
    if (!cur) continue;
    cur.lines.push(l);
    if (ind === jobIndent + 2) {
      const kv = /^\s*(name|if|uses):\s*(.*)$/.exec(l);
      if (kv) cur[kv[1]] = kv[2].replace(/\s+#.*$/, '').replace(/^['"]|['"]$/g, '');
    }
  }
  return jobs;
}

/** Nombre con el que un job publica su check (name o, si falta, el id). */
const checkName = (j) => j.name || j.id;

/**
 * Evalúa el subconjunto de expresiones de GitHub usado en concurrency
 * (==, !=, &&, ||, paréntesis, cadenas entre comillas simples y github.*).
 * && y || devuelven operandos igual que en JavaScript.
 */
export function evalGroup(template, github) {
  return template.replace(/\$\{\{([\s\S]*?)\}\}/g, (_, expr) => {
    if (!/^[\s\w.'()=!&|/-]*$/.test(expr)) throw new Error(`expresión no soportada: ${expr}`);
    const js = expr.replace(/==/g, '===').replace(/!=/g, '!==').replace(/!====/g, '!==');
    // eslint-disable-next-line no-new-func
    return String(new Function('github', `return (${js});`)(github));
  });
}

function concurrencyGroup(text) {
  const m = /^concurrency:\s*\n(?:\s+#.*\n)*\s+group:\s*(.+)$/m.exec(text);
  return m ? m[1].trim() : null;
}

describe('red team F0-011: inyección y credenciales', () => {
  for (const f of workflowFiles()) {
    const text = readWorkflow(f);
    test(`${f}: ningún run contiene expresiones \${{ }}`, () => {
      assert.deepEqual(runExpressionProblems(text), []);
    });
    test(`${f}: todo checkout con persist-credentials: false`, () => {
      const lines = text.split('\n');
      lines.forEach((l, i) => {
        if (!/uses:\s*actions\/checkout@/.test(l)) return;
        const block = lines.slice(i + 1, i + 6).join('\n');
        assert.match(block, /persist-credentials:\s*false\b/, `línea ${i + 1}: checkout sin persist-credentials: false`);
      });
    });
    test(`${f}: sin "secrets: inherit" ni secretos pasados a workflows reutilizados`, () => {
      assert.doesNotMatch(text, /^\s*secrets:\s*inherit\b/m);
      for (const j of jobsOf(text).filter((x) => x.uses)) {
        assert.ok(!j.lines.some((l) => /^\s*secrets:/.test(l)), `job ${j.id} pasa secretos al workflow reutilizado`);
      }
    });
  }

  test('control negativo: ${{ github.head_ref }} en run se detecta', () => {
    const y = 'jobs:\n  a:\n    steps:\n      - run: |\n          echo "${{ github.head_ref }}"\n      - run: echo ok\n';
    assert.equal(runExpressionProblems(y).length, 1);
    assert.equal(runExpressionProblems('jobs:\n  a:\n    steps:\n      - run: echo "${{ github.event.pull_request.title }}"\n').length, 1);
    assert.deepEqual(runExpressionProblems('env:\n  X: ${{ github.ref }}\njobs:\n  a:\n    steps:\n      - run: echo "$X"\n'), []);
  });
});

describe('red team F0-011: el check obligatorio no se puede saltar ni suplantar', () => {
  test(`solo ${CI_FILE} publica un check llamado "${REQUIRED_CHECK}" (fuera de llamadas reutilizadas)`, () => {
    const owners = [];
    for (const f of workflowFiles()) {
      for (const j of jobsOf(readWorkflow(f))) if (!j.uses && checkName(j) === REQUIRED_CHECK) owners.push(`${f}:${j.id}`);
    }
    assert.deepEqual(owners, [`${CI_FILE}:quality-gate`]);
  });

  test('el job quality-gate no tiene if ni continue-on-error (un job saltado cuenta como verde)', () => {
    const j = jobsOf(readWorkflow(CI_FILE)).find((x) => x.id === 'quality-gate');
    assert.ok(j);
    assert.equal(j.if, null);
    assert.ok(!j.lines.some((l) => /continue-on-error:\s*(true|\$\{\{)/.test(l)), 'continue-on-error en la compuerta');
  });

  test('la compuerta no filtra por rutas (el check quedaría pendiente o ausente)', () => {
    assert.doesNotMatch(readWorkflow(CI_FILE), /^\s*paths(-ignore)?:/m);
  });

  test('control negativo: un segundo job "quality-gate" o un if en la compuerta se detectan', () => {
    const y = 'jobs:\n  fake:\n    name: quality-gate\n    runs-on: x\n  quality-gate:\n    if: false\n    runs-on: x\n';
    const jobs = jobsOf(y);
    assert.deepEqual(jobs.filter((j) => checkName(j) === REQUIRED_CHECK).map((j) => j.id), ['fake', 'quality-gate']);
    assert.equal(jobs.find((j) => j.id === 'quality-gate').if, 'false');
  });
});

describe('red team F0-011: concurrencia', () => {
  const group = concurrencyGroup(readWorkflow(CI_FILE));
  const ctx = (ref, sha) => ({ workflow: 'CI quality gate', ref, sha });

  test('develop y main: dos commits seguidos no comparten grupo (ninguno se cancela en cola)', () => {
    assert.ok(group, 'falta concurrency.group');
    for (const ref of ['refs/heads/develop', 'refs/heads/main']) {
      assert.notEqual(evalGroup(group, ctx(ref, 'a'.repeat(64))), evalGroup(group, ctx(ref, 'b'.repeat(64))), ref);
    }
  });

  test('ramas de ticket y PR: un grupo por ref (la ejecución nueva sustituye a la anterior)', () => {
    for (const ref of ['refs/heads/feat/F0-011', 'refs/pull/7/merge']) {
      assert.equal(evalGroup(group, ctx(ref, 'a'.repeat(64))), evalGroup(group, ctx(ref, 'b'.repeat(64))), ref);
    }
    assert.notEqual(evalGroup(group, ctx('refs/heads/feat/a', 'c')), evalGroup(group, ctx('refs/heads/feat/b', 'c')));
  });

  test('control negativo: el grupo original por ref juntaba los commits de develop', () => {
    const old = 'ci-${{ github.workflow }}-${{ github.ref }}';
    assert.equal(evalGroup(old, ctx('refs/heads/develop', 'a')), evalGroup(old, ctx('refs/heads/develop', 'b')));
  });
});

describe('red team F0-011: despliegues', () => {
  for (const f of DEPLOY_FILES) {
    const text = readWorkflow(f);
    test(`${f}: el job deploy no puede saltarse el resultado de la compuerta`, () => {
      const d = jobsOf(text).find((j) => j.id === 'deploy');
      assert.ok(d && d.if);
      assert.doesNotMatch(d.if, /\b(always|failure|cancelled)\(\)/);
    });
    test(`${f}: setup-node sin caché automática`, () => {
      const lines = text.split('\n');
      const i = lines.findIndex((l) => /uses:\s*actions\/setup-node@/.test(l));
      assert.ok(i !== -1);
      assert.match(lines.slice(i + 1, i + 5).join('\n'), /package-manager-cache:\s*false\b/);
    });
  }

  test('control negativo: if con always() se detecta', () => {
    const d = jobsOf("jobs:\n  deploy:\n    needs: ci\n    if: always() && vars.DEPLOY_ENABLED == 'true'\n").find((j) => j.id === 'deploy');
    assert.match(d.if, /\balways\(\)/);
  });
});

describe('red team F0-011: gitleaks', () => {
  test('el checksum del workflow es el de la release oficial 8.30.1 (linux x64)', () => {
    const m = /GITLEAKS_SHA256:\s*'([0-9a-f]{64})'/.exec(readWorkflow(CI_FILE));
    assert.ok(m);
    assert.equal(m[1], GITLEAKS_LINUX_X64_SHA256);
  });
});
