// Pruebas de los workflows de GitHub Actions (F0-011).
// Node puro, sin dependencias y sin parser YAML: lectura por líneas con
// sangría, suficiente para el subconjunto de YAML que usan estos archivos.
// Cada comprobación es una función pura que se prueba también contra un texto
// sintético que debe fallar, para demostrar que la comprobación muerde.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const WORKFLOWS_DIR = path.join(ROOT, '.github', 'workflows');
const CI_FILE = 'ci-quality-gate.yml';
const DEPLOY_FILES = ['deploy-preview.yml', 'deploy-production.yml'];

// SHA conocidos de actions/checkout con soporte SHA-256 (>= v6.0.3, ADR 0001).
// Si Dependabot propone otro, verifícalo con
//   gh api repos/actions/checkout/git/ref/tags/<tag>
// y añádelo aquí en el mismo PR.
const CHECKOUT_KNOWN = new Map([['3d3c42e5aac5ba805825da76410c181273ba90b1', 'v7.0.1']]);
const CHECKOUT_MIN = 'v6.0.3';

const GITLEAKS_VERSION = '8.30.1';
const GITHUB_ACTIONS_APP_ID = 15368;
const STATE_BRANCH = 'ops/state';
const DEPLOY_SECRETS = new Set(['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID']);

// ---------------------------------------------------------------------------
// Lectura de YAML por líneas
// ---------------------------------------------------------------------------

function readText(rel) {
  return fs.readFileSync(path.join(ROOT, ...rel.split('/')), 'utf8').replace(/\r\n/g, '\n');
}

function workflowFiles() {
  return fs
    .readdirSync(WORKFLOWS_DIR)
    .filter((f) => /\.ya?ml$/.test(f))
    .sort();
}

function unquote(s) {
  const t = s.trim();
  if ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"'))) return t.slice(1, -1);
  return t;
}

/** Quita un comentario de fin de línea fuera de comillas. */
function stripComment(line) {
  let q = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === q) q = null;
    } else if (c === "'" || c === '"') {
      q = c;
    } else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return { code: line.slice(0, i).replace(/\s+$/, ''), comment: line.slice(i + 1).trim() };
    }
  }
  return { code: line.replace(/\s+$/, ''), comment: '' };
}

/**
 * Convierte el texto en nodos { line, indent, path, key, value, item, comment }.
 * - path: claves de los ancestros (los elementos de lista no añaden nivel).
 * - item: true si la línea es un elemento de lista ("- ...").
 * - El contenido de los bloques "|" y ">" (scripts run) se omite.
 */
export function parseYamlLines(text) {
  const nodes = [];
  const stack = []; // { indent, key }
  let scalarIndent = -1;
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  lines.forEach((raw, idx) => {
    if (!raw.trim()) return;
    const indent = raw.length - raw.trimStart().length;
    if (scalarIndent >= 0) {
      if (indent > scalarIndent) return;
      scalarIndent = -1;
    }
    if (raw.trimStart().startsWith('#')) return;
    const { code, comment } = stripComment(raw);
    if (!code.trim()) return;
    let body = code.trim();
    let keyIndent = indent;
    let item = false;
    if (body.startsWith('- ') || body === '-') {
      item = true;
      body = body.slice(1).trim();
      keyIndent = indent + 2;
    }
    while (stack.length && stack[stack.length - 1].indent >= (item ? indent + 1 : keyIndent)) stack.pop();
    const m = /^((?:'[^']*'|"[^"]*"|[^\s:'"][^:]*?)):(?:\s+(.*))?$/.exec(body);
    const parentPath = stack.map((s) => s.key);
    if (m) {
      const key = unquote(m[1]);
      const value = m[2] === undefined ? '' : m[2].trim();
      nodes.push({ line: idx + 1, indent: keyIndent, path: parentPath, key, value, item, comment });
      if (/^[|>][-+0-9]*$/.test(value)) scalarIndent = keyIndent;
      else if (value === '') stack.push({ indent: keyIndent, key });
    } else {
      nodes.push({ line: idx + 1, indent, path: parentPath, key: null, value: unquote(body), item, comment });
    }
  });
  return nodes;
}

function samePath(a, b) {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** Valor escalar o lista bajo una ruta exacta de claves. */
function listAt(nodes, keyPath) {
  const parent = keyPath.slice(0, -1);
  const last = keyPath[keyPath.length - 1];
  const holder = nodes.find((n) => n.key === last && samePath(n.path, parent));
  if (!holder) return undefined;
  const inline = /^\[(.*)\]$/.exec(holder.value);
  if (inline) return inline[1].split(',').map(unquote).filter(Boolean);
  if (holder.value) return [unquote(holder.value)];
  return nodes.filter((n) => n.item && n.key === null && samePath(n.path, keyPath)).map((n) => n.value);
}

function hasKey(nodes, keyPath) {
  const parent = keyPath.slice(0, -1);
  const last = keyPath[keyPath.length - 1];
  return nodes.some((n) => n.key === last && samePath(n.path, parent));
}

function valueAt(nodes, keyPath) {
  const parent = keyPath.slice(0, -1);
  const last = keyPath[keyPath.length - 1];
  const n = nodes.find((x) => x.key === last && samePath(x.path, parent));
  return n ? unquote(n.value) : undefined;
}

/** Disparadores declarados bajo "on" (forma de mapa, lista o escalar). */
export function triggers(nodes) {
  const onKeys = ['on', 'true'];
  for (const k of onKeys) {
    const holder = nodes.find((n) => n.key === k && n.path.length === 0);
    if (!holder) continue;
    if (holder.value) {
      const inline = /^\[(.*)\]$/.exec(holder.value);
      return { key: k, names: inline ? inline[1].split(',').map(unquote) : [unquote(holder.value)] };
    }
    const names = nodes
      .filter((n) => samePath(n.path, [k]) && n.indent > holder.indent)
      .map((n) => (n.key === null ? n.value : n.key));
    return { key: k, names };
  }
  return { key: null, names: [] };
}

// ---------------------------------------------------------------------------
// Filtros de rama de GitHub Actions
// ---------------------------------------------------------------------------

/** Patrón de filtro de GitHub ("*", "**", "?", "+", "[]") a RegExp. */
export function filterToRegExp(pattern) {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*' && pattern[i + 1] === '*') {
      re += '.*';
      i++;
    } else if (c === '*') {
      re += '[^/]*';
    } else if (c === '?' || c === '+') {
      re += c;
    } else if (c === '[') {
      const end = pattern.indexOf(']', i);
      if (end === -1) re += '\\[';
      else {
        re += pattern.slice(i, end + 1);
        i = end;
      }
    } else {
      re += c.replace(/[.^$|(){}\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`);
}

/** ¿Un push a `branch` dispara el workflow según branches / branches-ignore? */
export function pushMatchesBranch(nodes, branch) {
  const t = triggers(nodes);
  if (!t.key || !t.names.includes('push')) return false;
  const include = listAt(nodes, [t.key, 'push', 'branches']);
  const ignore = listAt(nodes, [t.key, 'push', 'branches-ignore']);
  const tagsOnly = !include && !ignore && (hasKey(nodes, [t.key, 'push', 'tags']) || hasKey(nodes, [t.key, 'push', 'tags-ignore']));
  if (tagsOnly) return false;
  if (ignore) return !ignore.some((p) => filterToRegExp(p).test(branch));
  if (!include) return true; // push sin filtro de ramas: dispara en todas
  let matched = false;
  for (const p of include) {
    if (p.startsWith('!')) {
      if (filterToRegExp(p.slice(1)).test(branch)) matched = false;
    } else if (filterToRegExp(p).test(branch)) {
      matched = true;
    }
  }
  return matched;
}

// ---------------------------------------------------------------------------
// Comprobaciones
// ---------------------------------------------------------------------------

/** Referencias "uses:" con su ref y comentario de versión. */
export function usesRefs(nodes) {
  return nodes
    .filter((n) => n.key === 'uses')
    .map((n) => {
      const ref = unquote(n.value);
      const at = ref.lastIndexOf('@');
      return {
        line: n.line,
        ref,
        local: ref.startsWith('./'),
        action: at === -1 ? ref : ref.slice(0, at),
        version: at === -1 ? '' : ref.slice(at + 1),
        comment: n.comment,
      };
    });
}

/** Problemas de fijación: cada "uses" remoto con SHA de 40 o 64 hex y comentario de versión. */
export function pinningProblems(nodes) {
  const out = [];
  for (const u of usesRefs(nodes)) {
    if (u.local) continue;
    if (u.ref.startsWith('docker://')) {
      if (!/@sha256:[0-9a-f]{64}$/.test(u.ref)) out.push(`línea ${u.line}: imagen sin digest: ${u.ref}`);
      continue;
    }
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(u.version)) out.push(`línea ${u.line}: ${u.ref} no está fijada por SHA completo`);
    if (!/^v\d+(?:\.\d+){0,2}\b/.test(u.comment)) out.push(`línea ${u.line}: ${u.ref} sin comentario de versión (# vX.Y.Z)`);
  }
  return out;
}

function semver(tag) {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(tag);
  return m ? [Number(m[1]), Number(m[2] || 0), Number(m[3] || 0)] : null;
}

function semverGte(a, b) {
  const x = semver(a);
  const y = semver(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return true;
}

export function checkoutProblems(nodes) {
  const out = [];
  for (const u of usesRefs(nodes)) {
    if (u.action !== 'actions/checkout') continue;
    const tag = CHECKOUT_KNOWN.get(u.version);
    if (!tag) {
      out.push(`línea ${u.line}: actions/checkout@${u.version} no es un SHA conocido (>= ${CHECKOUT_MIN})`);
      continue;
    }
    if (!semverGte(tag, CHECKOUT_MIN)) out.push(`línea ${u.line}: actions/checkout ${tag} < ${CHECKOUT_MIN} (falla con SHA-256)`);
    if (!u.comment.startsWith(tag)) out.push(`línea ${u.line}: el comentario "${u.comment}" no coincide con ${tag}`);
  }
  return out;
}

/** Código sin comentarios (para buscar disparadores y secretos sin falsos positivos). */
function codeOnly(text) {
  return text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => (l.trimStart().startsWith('#') ? '' : stripComment(l).code))
    .join('\n');
}

export function forbiddenTriggerProblems(text) {
  const nodes = parseYamlLines(text);
  const t = triggers(nodes);
  const out = [];
  if (t.names.includes('pull_request_target') || /\bpull_request_target\b/.test(codeOnly(text))) out.push('usa pull_request_target');
  if (t.names.includes('workflow_run')) out.push('usa workflow_run (los despliegues encadenan la compuerta con needs)');
  return out;
}

export function permissionProblems(text) {
  const nodes = parseYamlLines(text);
  const out = [];
  if (!hasKey(nodes, ['permissions'])) out.push('no declara "permissions" a nivel de workflow');
  for (const n of nodes) {
    if (n.key === 'permissions' && /^(write-all|read-all)$/.test(n.value)) out.push(`línea ${n.line}: permissions: ${n.value}`);
    if (n.path.includes('permissions') && n.key && /^write$/.test(unquote(n.value))) out.push(`línea ${n.line}: ${n.key}: write`);
  }
  return out;
}

export function secretNames(text) {
  return [...codeOnly(text).matchAll(/\bsecrets\.([A-Za-z0-9_]+)/g)].map((m) => m[1]);
}

export function gitleaksProblems(text) {
  const out = [];
  const code = codeOnly(text);
  const version = /GITLEAKS_VERSION:\s*['"]?([0-9.]+)['"]?/.exec(code)?.[1];
  const sha = /GITLEAKS_SHA256:\s*['"]?([0-9a-fA-F]*)['"]?/.exec(code)?.[1];
  if (version !== GITLEAKS_VERSION) out.push(`GITLEAKS_VERSION debe ser ${GITLEAKS_VERSION} (es ${version})`);
  if (!sha || !/^[0-9a-f]{64}$/.test(sha)) out.push('GITLEAKS_SHA256 no es un SHA-256 en hexadecimal');
  if (!/https:\/\/github\.com\/gitleaks\/gitleaks\/releases\/download\//.test(code)) out.push('no descarga de las releases oficiales de gitleaks/gitleaks');
  if (!/sha256sum\s+--check\b/.test(code) || !/\$\{?GITLEAKS_SHA256\}?/.test(code)) out.push('no verifica el checksum con sha256sum --check');
  const run = /gitleaks"?\s+git\b([^\n]*)/.exec(code);
  if (!run) out.push('no ejecuta "gitleaks git"');
  else {
    if (!/--log-opts=["']?--all["']?/.test(run[1])) out.push('gitleaks git sin --log-opts="--all" (historial completo)');
    if (!/--redact\b/.test(run[1])) out.push('gitleaks git sin --redact');
    if (/--exit-code[ =]0\b/.test(run[1])) out.push('gitleaks con --exit-code 0 no falla al encontrar secretos');
  }
  if (/gitleaks\/gitleaks-action/.test(code)) out.push('usa gitleaks-action (prohibido: versión antigua, solo el commit empujado)');
  const check = code.search(/sha256sum\s+--check/);
  const exec = code.search(/gitleaks"?\s+git\b/);
  if (check !== -1 && exec !== -1 && check > exec) out.push('ejecuta gitleaks antes de verificar el checksum');
  return out;
}

// ---------------------------------------------------------------------------
// Pruebas sobre los archivos reales
// ---------------------------------------------------------------------------

describe('workflows: inventario', () => {
  test('existen la compuerta y los dos despliegues', () => {
    const files = workflowFiles();
    for (const f of [CI_FILE, ...DEPLOY_FILES]) assert.ok(files.includes(f), `falta .github/workflows/${f}`);
  });
});

describe('workflows: cadena de suministro', () => {
  for (const f of workflowFiles()) {
    test(`${f}: toda acción remota fijada por SHA con comentario de versión`, () => {
      assert.deepEqual(pinningProblems(parseYamlLines(readText(`.github/workflows/${f}`))), []);
    });
    test(`${f}: actions/checkout en un SHA conocido >= ${CHECKOUT_MIN}`, () => {
      assert.deepEqual(checkoutProblems(parseYamlLines(readText(`.github/workflows/${f}`))), []);
    });
    test(`${f}: sin pull_request_target ni workflow_run`, () => {
      assert.deepEqual(forbiddenTriggerProblems(readText(`.github/workflows/${f}`)), []);
    });
    test(`${f}: declara permissions y nunca concede escritura`, () => {
      assert.deepEqual(permissionProblems(readText(`.github/workflows/${f}`)), []);
    });
    test(`${f}: ${STATE_BRANCH} no dispara`, () => {
      const nodes = parseYamlLines(readText(`.github/workflows/${f}`));
      assert.equal(pushMatchesBranch(nodes, STATE_BRANCH), false);
      const t = triggers(nodes);
      const prBranches = listAt(nodes, [t.key, 'pull_request', 'branches']) || [];
      assert.ok(!prBranches.some((p) => filterToRegExp(p).test(STATE_BRANCH)), 'ops/state como destino de PR');
    });
  }

  test('todos los checkout usan el mismo SHA', () => {
    const shas = new Set();
    for (const f of workflowFiles()) {
      for (const u of usesRefs(parseYamlLines(readText(`.github/workflows/${f}`)))) if (u.action === 'actions/checkout') shas.add(u.version);
    }
    assert.equal(shas.size, 1, `checkout con varios SHA: ${[...shas].join(', ')}`);
  });
});

describe(`${CI_FILE}: compuerta de calidad`, () => {
  const text = readText(`.github/workflows/${CI_FILE}`);
  const nodes = parseYamlLines(text);
  const code = codeOnly(text);
  const t = triggers(nodes);

  test('dispara en push y pull_request (y es reutilizable)', () => {
    for (const ev of ['push', 'pull_request', 'workflow_call']) assert.ok(t.names.includes(ev), `falta el disparador ${ev}`);
  });

  test('push a develop, main, feat/** y arch/** dispara; ops/state no', () => {
    for (const b of ['develop', 'main', 'feat/F0-011', 'feat/WK1-HUD-001', 'arch/WK1-ARC-001']) {
      assert.equal(pushMatchesBranch(nodes, b), true, `push a ${b} debería disparar`);
    }
    for (const b of [STATE_BRANCH, 'wt/agent-123', 'ops/otra']) assert.equal(pushMatchesBranch(nodes, b), false, `push a ${b} no debería disparar`);
  });

  test('pull_request hacia develop y main', () => {
    assert.deepEqual((listAt(nodes, [t.key, 'pull_request', 'branches']) || []).sort(), ['develop', 'main']);
  });

  test('permissions: contents: read y sin secretos', () => {
    assert.equal(valueAt(nodes, ['permissions', 'contents']), 'read');
    assert.deepEqual(secretNames(text), []);
  });

  test('concurrency por ref con cancel-in-progress', () => {
    assert.match(valueAt(nodes, ['concurrency', 'group']) || '', /github\.ref/);
    assert.ok(hasKey(nodes, ['concurrency', 'cancel-in-progress']));
  });

  test('job con nombre estable "quality-gate"', () => {
    assert.equal(valueAt(nodes, ['jobs', 'quality-gate', 'name']), 'quality-gate');
  });

  test('checkout con historial completo y sin credenciales persistidas', () => {
    assert.match(code, /fetch-depth:\s*0\b/);
    assert.match(code, /persist-credentials:\s*false\b/);
  });

  test('Node desde .nvmrc con setup-node fijado', () => {
    assert.ok(usesRefs(nodes).some((u) => u.action === 'actions/setup-node'));
    assert.match(code, /node-version-file:\s*\.nvmrc\b/);
  });

  test('gitleaks: binario oficial 8.30.1 verificado por checksum sobre todo el historial', () => {
    assert.deepEqual(gitleaksProblems(text), []);
  });

  test('pasos del orquestador', () => {
    assert.match(code, /guard-vektor-rules\.mjs --audit/);
    assert.match(code, /sync-skills\.mjs --check/);
    assert.match(code, /npm run test:orchestrator/);
    for (const s of ['validate-orchestrator', 'validate-data-map']) {
      assert.match(code, new RegExp(`scripts/${s}\\.mjs`), `falta ${s}`);
    }
  });

  test('validate-orchestrator y validate-data-map: obligatorios si existen', () => {
    for (const s of ['validate-orchestrator', 'validate-data-map']) {
      const re = new RegExp(`script=\\.orchestrator/scripts/${s}\\.mjs\\s*\\n\\s*if \\[ -f "\\$script" \\]; then\\s*\\n\\s*node "\\$script"`);
      assert.match(code, re, `${s} debe ejecutarse sin "|| true" cuando el archivo existe`);
    }
    assert.doesNotMatch(code, /\|\|\s*true/);
  });

  test('skills --check antes de npm ci (prepare regenera el espejo)', () => {
    const check = code.indexOf('sync-skills.mjs --check');
    const ci = code.indexOf('npm ci');
    assert.ok(check !== -1 && ci !== -1 && check < ci);
  });

  test('pasos de la app con --if-present y npm ci / npm audit solo con lockfile', () => {
    for (const s of ['typecheck', 'lint', 'test', 'build']) {
      assert.match(code, new RegExp(`npm run ${s} --if-present`), `falta npm run ${s} --if-present`);
    }
    assert.match(code, /if \[ -f package-lock\.json \]; then\s*\n\s*npm ci\b/);
    assert.match(code, /if \[ -f package-lock\.json \]; then\s*\n\s*npm audit --audit-level=high\b/);
  });
});

describe('despliegues', () => {
  for (const f of DEPLOY_FILES) {
    const text = readText(`.github/workflows/${f}`);
    const nodes = parseYamlLines(text);
    const code = codeOnly(text);

    test(`${f}: inerte hasta WK1 (DEPLOY_ENABLED) en cada job`, () => {
      const jobs = nodes.filter((n) => samePath(n.path, ['jobs']) && n.key);
      assert.ok(jobs.length >= 2);
      for (const j of jobs) {
        assert.match(valueAt(nodes, ['jobs', j.key, 'if']) || '', /vars\.DEPLOY_ENABLED == 'true'/, `job ${j.key} sin la condición DEPLOY_ENABLED`);
      }
    });

    test(`${f}: despliega solo tras pasar la compuerta del mismo commit`, () => {
      assert.equal(valueAt(nodes, ['jobs', 'ci', 'uses']), `./.github/workflows/${CI_FILE}`);
      assert.equal(valueAt(nodes, ['jobs', 'deploy', 'needs']), 'ci');
    });

    test(`${f}: solo los secretos de Cloudflare del plan 2.7, y solo en el paso de despliegue`, () => {
      const names = secretNames(text);
      assert.ok(names.length > 0);
      for (const n of names) assert.ok(DEPLOY_SECRETS.has(n), `secreto inesperado ${n}`);
      const lines = code.split('\n');
      const secretLines = lines.map((l, i) => (/\bsecrets\./.test(l) ? i : -1)).filter((i) => i !== -1);
      const deployLine = lines.findIndex((l) => /npx --no-install wrangler deploy --env /.test(l));
      for (const i of secretLines) assert.ok(i < deployLine && deployLine - i <= 4, 'los secretos deben estar en el env del paso de despliegue');
    });

    test(`${f}: OpenNext y wrangler locales (sin descargas de npx)`, () => {
      assert.match(code, /npx --no-install opennextjs-cloudflare build/);
      assert.match(code, /npx --no-install wrangler deploy --env (preview|production)\b/);
      assert.doesNotMatch(code, /npx (?!--no-install)\S/);
      assert.match(code, /\bnpm ci\b/);
    });
  }

  test('deploy-preview: push a develop, entorno preview', () => {
    const nodes = parseYamlLines(readText('.github/workflows/deploy-preview.yml'));
    assert.equal(pushMatchesBranch(nodes, 'develop'), true);
    assert.equal(pushMatchesBranch(nodes, 'main'), false);
    assert.equal(valueAt(nodes, ['jobs', 'deploy', 'environment', 'name']), 'preview');
  });

  test('deploy-production: push a main o manual, solo desde main, entorno production', () => {
    const text = readText('.github/workflows/deploy-production.yml');
    const nodes = parseYamlLines(text);
    assert.equal(pushMatchesBranch(nodes, 'main'), true);
    assert.equal(pushMatchesBranch(nodes, 'develop'), false);
    assert.ok(triggers(nodes).names.includes('workflow_dispatch'));
    assert.equal(valueAt(nodes, ['jobs', 'deploy', 'environment', 'name']), 'production');
    for (const j of ['ci', 'deploy']) assert.match(valueAt(nodes, ['jobs', j, 'if']) || '', /github\.ref == 'refs\/heads\/main'/);
  });
});

describe('dependabot y ruleset', () => {
  test('dependabot: npm y github-actions, semanal, hacia develop', () => {
    const text = readText('.github/dependabot.yml');
    const blocks = text.split(/\n\s*- package-ecosystem:\s*/).slice(1);
    const eco = new Map(blocks.map((b) => [unquote(b.split('\n')[0]), b]));
    for (const e of ['npm', 'github-actions']) {
      assert.ok(eco.has(e), `falta el ecosistema ${e}`);
      assert.match(eco.get(e), /target-branch:\s*develop\b/);
      assert.match(eco.get(e), /interval:\s*weekly\b/);
    }
    assert.match(text, /SHA-256/, 'falta el aviso del ADR sobre SHA-256');
  });

  test('ruleset de main exige el check "quality-gate" de GitHub Actions y conserva las reglas previas', () => {
    const rs = JSON.parse(readText('.github/rulesets/main-protegida.json'));
    assert.deepEqual(rs.conditions.ref_name.include, ['refs/heads/main']);
    const types = rs.rules.map((r) => r.type);
    for (const t of ['deletion', 'non_fast_forward', 'pull_request', 'required_status_checks']) assert.ok(types.includes(t), `falta la regla ${t}`);
    const rsc = rs.rules.find((r) => r.type === 'required_status_checks').parameters;
    const jobName = valueAt(parseYamlLines(readText(`.github/workflows/${CI_FILE}`)), ['jobs', 'quality-gate', 'name']);
    assert.deepEqual(rsc.required_status_checks, [{ context: jobName, integration_id: GITHUB_ACTIONS_APP_ID }]);
    assert.equal(typeof rsc.strict_required_status_checks_policy, 'boolean');
  });
});

// ---------------------------------------------------------------------------
// Controles negativos: cada comprobación detecta el fallo que debe detectar
// ---------------------------------------------------------------------------

describe('controles negativos', () => {
  test('acción con tag suelto o SHA corto: detectada', () => {
    const y = 'jobs:\n  a:\n    steps:\n      - uses: actions/checkout@v4\n      - uses: actions/setup-node@949feb2 # v7.1.0\n      - uses: ./local\n';
    const p = pinningProblems(parseYamlLines(y));
    assert.equal(p.length, 3);
  });

  test('SHA de 64 hex aceptado; sin comentario de versión: detectado', () => {
    const sha64 = 'a'.repeat(64);
    assert.deepEqual(pinningProblems(parseYamlLines(`steps:\n  - uses: o/r@${sha64} # v1.2.3\n`)), []);
    assert.equal(pinningProblems(parseYamlLines(`steps:\n  - uses: o/r@${sha64}\n`)).length, 1);
  });

  test('checkout desconocido o con comentario que no coincide: detectado', () => {
    assert.equal(checkoutProblems(parseYamlLines(`- uses: actions/checkout@${'b'.repeat(40)} # v7.0.1\n`)).length, 1);
    assert.equal(checkoutProblems(parseYamlLines('- uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v4.2.2\n')).length, 1);
    assert.ok(semverGte('v7.0.1', CHECKOUT_MIN) && !semverGte('v6.0.2', CHECKOUT_MIN));
  });

  test('pull_request_target y workflow_run: detectados (mapa, lista y escalar)', () => {
    assert.equal(forbiddenTriggerProblems('on:\n  pull_request_target:\n    branches: [develop]\n').length, 1);
    assert.equal(forbiddenTriggerProblems('on: [push, pull_request_target]\n').length, 1);
    assert.equal(forbiddenTriggerProblems('on: pull_request_target\n').length, 1);
    assert.equal(forbiddenTriggerProblems('on:\n  workflow_run:\n    workflows: [x]\n').length, 1);
    assert.deepEqual(forbiddenTriggerProblems('# sin pull_request_target\non:\n  push:\n'), []);
  });

  test('permissions ausente o con escritura: detectado', () => {
    assert.equal(permissionProblems('on: push\njobs: {}\n').length, 1);
    assert.equal(permissionProblems('permissions: write-all\n').length, 1);
    assert.equal(permissionProblems('permissions:\n  contents: write\n').length, 1);
    assert.deepEqual(permissionProblems('permissions:\n  contents: read\n'), []);
  });

  test('ops/state: dispara sin filtro, con "**" o con "ops/*"; no con la lista de ramas', () => {
    const p = (y) => pushMatchesBranch(parseYamlLines(y), STATE_BRANCH);
    assert.equal(p('on:\n  push:\n'), true);
    assert.equal(p('on: push\n'), true);
    assert.equal(p("on:\n  push:\n    branches: ['**']\n"), true);
    assert.equal(p('on:\n  push:\n    branches:\n      - ops/*\n'), true);
    assert.equal(p('on:\n  push:\n    branches:\n      - "**"\n      - "!ops/state"\n'), false);
    assert.equal(p('on:\n  push:\n    branches-ignore:\n      - ops/state\n'), false);
    assert.equal(p("on:\n  push:\n    branches:\n      - develop\n      - 'feat/**'\n"), false);
    assert.equal(p('on:\n  push:\n    tags:\n      - v*\n'), false);
  });

  test('gitleaks sin checksum, de otra fuente, con la acción o sin --all: detectado', () => {
    const ok = [
      "env:\n  GITLEAKS_VERSION: '8.30.1'\n  GITLEAKS_SHA256: '" + 'c'.repeat(64) + "'",
      'run: |',
      '  curl -o a https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/a.tar.gz',
      '  echo "${GITLEAKS_SHA256}  a" | sha256sum --check --strict -',
      '  "$d/gitleaks" git . --log-opts="--all" --redact --exit-code 1',
    ].join('\n');
    assert.deepEqual(gitleaksProblems(ok), []);
    assert.ok(gitleaksProblems(ok.replace(/sha256sum --check --strict -/, 'cat')).length > 0);
    assert.ok(gitleaksProblems(ok.replace('github.com/gitleaks/gitleaks', 'example.invalid/gitleaks')).length > 0);
    assert.ok(gitleaksProblems(ok.replace(' --log-opts="--all"', '')).length > 0);
    assert.ok(gitleaksProblems(ok.replace(' --redact', '')).length > 0);
    assert.ok(gitleaksProblems(ok.replace("'8.30.1'", "'8.24.3'")).length > 0);
    assert.ok(gitleaksProblems(ok + '\n- uses: gitleaks/gitleaks-action@' + 'd'.repeat(40) + ' # v2.3.9').length > 0);
  });
});
