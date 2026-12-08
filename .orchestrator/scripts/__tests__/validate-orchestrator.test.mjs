// Pruebas de validate-orchestrator.mjs (F0-009). Cada regla se prueba sobre
// una copia temporal de la configuración real: la copia sin cambios pasa y
// cada alteración produce el problema esperado (la comprobación muerde).

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CHECKOUT_KNOWN, CLAUDE_AGENTS, GEMINI_AGENTS, GEMINI_GUARD_TOOLS, READ_ONLY_AGENT,
  bashRuleCovers, checkClaudeAgent, checkClaudeMcp, checkClaudeSettings, checkGeminiAgent, checkGeminiHooks,
  checkGeminiMcp, checkWorkflows, checkoutProblemsIn, matcherCovers, parseFrontmatter, readRuleCovers, validateOrchestrator,
} from '../validate-orchestrator.mjs';
import { REVIEWER, SUBAGENTS } from '../lib/board.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..', '..');
const SCRIPT = join(REPO, '.orchestrator', 'scripts', 'validate-orchestrator.mjs');

const temps = [];
after(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 3 });
});

const COPY = [
  '.agents/agents', '.claude/agents', '.claude/settings.json', '.agents/hooks.json', '.mcp.json',
  '.agents/mcp_config.json', '.github/workflows', '.orchestrator/guard.config.json',
];
const SCRIPTS = ['session-sync.mjs', 'guard-vektor-rules.mjs', 'worktree-create.mjs', 'quality-gate.mjs', 'dispatch-handoff.mjs', 'agent-bus-mcp.mjs'];

/** Copia temporal de la configuración real (scripts como archivos vacíos). */
function fixtureRoot() {
  const root = mkdtempSync(join(tmpdir(), 'cw-validate-'));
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
const read = (root, rel) => readFileSync(p(root, rel), 'utf8');
const put = (root, rel, text) => writeFileSync(p(root, rel), text);
const edit = (root, rel, from, to) => {
  const t = read(root, rel);
  assert.ok(t.includes(from), `${rel} no contiene ${JSON.stringify(from)}`);
  put(root, rel, t.split(from).join(to));
};
const json = (root, rel) => JSON.parse(read(root, rel));
const putJson = (root, rel, data) => put(root, rel, JSON.stringify(data, null, 2) + '\n');
const has = (problems, re) => assert.ok(problems.some((x) => re.test(x)), `se esperaba ${re}\n${problems.join('\n')}`);

describe('configuración real', () => {
  test('el repo pasa sin problemas', () => {
    assert.deepEqual(validateOrchestrator(REPO), []);
  });

  test('la copia temporal también pasa (base de los casos malos)', () => {
    assert.deepEqual(validateOrchestrator(fixtureRoot()), []);
  });

  test('las listas de agentes coinciden con las del bus (lib/board.mjs)', () => {
    assert.deepEqual([...CLAUDE_AGENTS].sort(), [...SUBAGENTS.claude].sort());
    assert.deepEqual([...GEMINI_AGENTS].sort(), [...SUBAGENTS.gemini].sort());
    assert.equal(REVIEWER.claude, READ_ONLY_AGENT);
  });

  test('los SHA de checkout coinciden con los de __tests__/ci-workflows.test.mjs', () => {
    const text = readFileSync(join(HERE, 'ci-workflows.test.mjs'), 'utf8');
    const m = /const CHECKOUT_KNOWN = new Map\((\[.*\])\);/.exec(text);
    assert.ok(m, 'no se encontró CHECKOUT_KNOWN en ci-workflows.test.mjs');
    const theirs = JSON.parse(m[1].replace(/'/g, '"'));
    assert.deepEqual(theirs, [...CHECKOUT_KNOWN.entries()]);
  });
});

describe('CLI', () => {
  test('exit 0 sobre el repo y exit 1 con la lista de problemas', () => {
    const ok = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8', windowsHide: true });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /sin problemas/);
    const root = fixtureRoot();
    rmSync(p(root, '.mcp.json'));
    edit(root, '.claude/agents/db-qa-gatekeeper.md', 'tools: Read, Grep, Glob, Bash', 'tools: Read, Grep, Glob, Bash, Write');
    const bad = spawnSync(process.execPath, [SCRIPT, '--root', root], { encoding: 'utf8', windowsHide: true });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /problema\(s\)/);
    assert.match(bad.stderr, /- \.mcp\.json: no existe/);
    assert.match(bad.stderr, /- \.claude\/agents\/db-qa-gatekeeper\.md: .*no puede tener Write/);
  });

  test('argumento desconocido: exit 2', () => {
    const r = spawnSync(process.execPath, [SCRIPT, '--otro'], { encoding: 'utf8', windowsHide: true });
    assert.equal(r.status, 2);
  });
});

describe('frontmatter', () => {
  test('listas en línea y en bloque, booleanos, escalares de bloque y comillas', () => {
    const fm = parseFrontmatter('---\nname: "x"\ntools: [a, b]\nskills:\n  - s1\n  - s2\nmainAgent: true\ndescription: >-\n  uno\n  dos\n---\ncuerpo\n');
    assert.deepEqual(fm.errors, []);
    assert.deepEqual(fm.data, { name: 'x', tools: ['a', 'b'], skills: ['s1', 's2'], mainAgent: true, description: 'uno dos' });
    assert.equal(fm.body, 'cuerpo\n');
  });
  test('sin frontmatter, sin cierre o con claves repetidas: error', () => {
    assert.ok(parseFrontmatter('# hola\n').errors.length > 0);
    assert.ok(parseFrontmatter('---\nname: x\n').errors.length > 0);
    assert.ok(parseFrontmatter('---\nname: x\nname: y\n---\n').errors.length > 0);
    assert.ok(parseFrontmatter('\uFEFF---\nname: x\n---\n').errors.some((e) => /BOM/.test(e)));
  });
  test('CRLF se acepta', () => {
    const fm = parseFrontmatter('---\r\nname: x\r\n---\r\ncuerpo');
    assert.equal(fm.data.name, 'x');
  });
});

describe('agentes de Antigravity', () => {
  const rel = '.agents/agents/vektor-architect.md';
  test('falta un agente', () => {
    const root = fixtureRoot();
    rmSync(p(root, '.agents/agents/hud-browser-qa.md'));
    has(validateOrchestrator(root), /hud-browser-qa\.md: no existe/);
  });
  test('name distinto del archivo y sin description', () => {
    const root = fixtureRoot();
    edit(root, rel, 'name: vektor-architect', 'name: arquitecto');
    has(checkGeminiAgent(root, 'vektor-architect'), /"name" debe ser "vektor-architect"/);
    const root2 = fixtureRoot();
    const t = read(root2, rel).replace(/^description: .*$/m, '');
    put(root2, rel, t);
    has(checkGeminiAgent(root2, 'vektor-architect'), /falta "description"/);
  });
  test('sin mainAgent: true o sin subagent: true', () => {
    const root = fixtureRoot();
    edit(root, rel, 'mainAgent: true', 'mainAgent: false');
    has(checkGeminiAgent(root, 'vektor-architect'), /mainAgent: true/);
    const root2 = fixtureRoot();
    edit(root2, rel, 'subagent: true\n', '');
    has(checkGeminiAgent(root2, 'vektor-architect'), /subagent: true/);
  });
  test('call_mcp_tool, alias heredados y nombres desconocidos en tools', () => {
    for (const [tool, re] of [['call_mcp_tool', /call_mcp_tool" no es válido/], ['view_file', /alias heredado/], ['write_to_file', /alias heredado/], ['browser_click', /desconocida "browser_click"/]]) {
      const root = fixtureRoot();
      edit(root, rel, 'tools: [read_file,', `tools: [${tool}, read_file,`);
      has(checkGeminiAgent(root, 'vektor-architect'), re);
    }
  });
  test('tools como texto o vacío: debe ser una lista YAML', () => {
    const root = fixtureRoot();
    const t = read(root, rel).replace(/^tools: .*$/m, 'tools: read_file, write_file');
    put(root, rel, t);
    has(checkGeminiAgent(root, 'vektor-architect'), /"tools" debe ser una lista YAML/);
  });
  test('sin remitir a la constitución o citando un skill inexistente', () => {
    const root = fixtureRoot();
    edit(root, rel, 'PROJECT_CONSTITUTION.md', 'LA_CONSTITUCION');
    has(checkGeminiAgent(root, 'vektor-architect'), /PROJECT_CONSTITUTION\.md/);
    const root2 = fixtureRoot();
    edit(root2, rel, '.agents/skills/security-audit/SKILL.md', '.agents/skills/no-existe/SKILL.md');
    has(checkGeminiAgent(root2, 'vektor-architect'), /skill "no-existe"/);
  });
});

describe('agentes de Claude Code', () => {
  const qa = '.claude/agents/db-qa-gatekeeper.md';
  const builder = '.claude/agents/hud-frontend-builder.md';
  test('db-qa-gatekeeper con cualquier herramienta de escritura o PowerShell: problema', () => {
    for (const t of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'PowerShell']) {
      const root = fixtureRoot();
      edit(root, qa, 'tools: Read, Grep, Glob, Bash', `tools: Read, Grep, Glob, Bash, ${t}`);
      has(checkClaudeAgent(root, 'db-qa-gatekeeper'), new RegExp(`no puede tener ${t}`));
    }
  });
  test('db-qa-gatekeeper sin tools (heredaría todas): problema', () => {
    const root = fixtureRoot();
    edit(root, qa, 'tools: Read, Grep, Glob, Bash\n', '');
    has(checkClaudeAgent(root, 'db-qa-gatekeeper'), /"tools" es obligatorio/);
  });
  test('db-qa-gatekeeper fuera de R8.agent_types del guard: problema', () => {
    const root = fixtureRoot();
    const cfg = json(root, '.orchestrator/guard.config.json');
    cfg.rules.R8.agent_types = [];
    putJson(root, '.orchestrator/guard.config.json', cfg);
    has(validateOrchestrator(root), /R8\.agent_types debe incluir db-qa-gatekeeper/);
  });
  test('constructor sin isolation: worktree o sin publish_handoff', () => {
    const root = fixtureRoot();
    edit(root, builder, 'isolation: worktree\n', '');
    has(checkClaudeAgent(root, 'hud-frontend-builder'), /isolation: worktree/);
    const root2 = fixtureRoot();
    edit(root2, builder, ', mcp__agent-bus__publish_handoff', '');
    has(checkClaudeAgent(root2, 'hud-frontend-builder'), /publish_handoff/);
  });
  test('herramienta desconocida, del bus inexistente o de un servidor no declarado', () => {
    for (const [t, re] of [['Escribir', /desconocida "Escribir"/], ['mcp__agent-bus__borrar_todo', /no es una herramienta del bus/], ['mcp__otro__x', /servidor MCP que no está en \.mcp\.json/]]) {
      const root = fixtureRoot();
      edit(root, builder, 'tools: Read,', `tools: ${t}, Read,`);
      has(checkClaudeAgent(root, 'hud-frontend-builder'), re);
    }
  });
  test('skill inexistente en "skills"', () => {
    const root = fixtureRoot();
    edit(root, builder, '  - neomilitarist-hud', '  - no-existe');
    has(checkClaudeAgent(root, 'hud-frontend-builder'), /skill "no-existe"/);
  });
  test('name distinto del archivo', () => {
    const root = fixtureRoot();
    edit(root, qa, 'name: db-qa-gatekeeper', 'name: qa');
    has(checkClaudeAgent(root, 'db-qa-gatekeeper'), /"name" debe ser "db-qa-gatekeeper"/);
  });
});

describe('.claude/settings.json', () => {
  const rel = '.claude/settings.json';
  test('falta cada hook exigido', () => {
    for (const ev of ['SessionStart', 'PreToolUse', 'WorktreeCreate', 'TaskCompleted', 'SubagentStop', 'Stop']) {
      const root = fixtureRoot();
      const s = json(root, rel);
      delete s.hooks[ev];
      putJson(root, rel, s);
      has(checkClaudeSettings(root), new RegExp(`falta el hook ${ev}`));
    }
  });
  test('script o argumentos equivocados', () => {
    const root = fixtureRoot();
    const s = json(root, rel);
    s.hooks.Stop[0].hooks[0].args = ['${CLAUDE_PROJECT_DIR}/.orchestrator/scripts/quality-gate.mjs', '--on', 'subagent-stop'];
    s.hooks.SessionStart[0].hooks[0].args[2] = 'gemini';
    putJson(root, rel, s);
    const pr = checkClaudeSettings(root);
    has(pr, /falta el hook Stop/);
    has(pr, /falta el hook SessionStart/);
  });
  test('forma de shell en vez de exec', () => {
    const root = fixtureRoot();
    const s = json(root, rel);
    s.hooks.PreToolUse[0].hooks[0] = { type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.orchestrator/scripts/guard-vektor-rules.mjs" --agent claude' };
    putJson(root, rel, s);
    const pr = checkClaudeSettings(root);
    has(pr, /forma exec/);
    has(pr, /falta el hook PreToolUse/);
  });
  test('script inexistente', () => {
    const root = fixtureRoot();
    rmSync(p(root, '.orchestrator/scripts/worktree-create.mjs'));
    has(checkClaudeSettings(root), /worktree-create\.mjs no existe/);
  });
  test('matcher de PreToolUse sin PowerShell o sin MultiEdit', () => {
    for (const m of ['Write|Edit|MultiEdit|NotebookEdit|Bash', 'Write|Edit|NotebookEdit|Bash|PowerShell']) {
      const root = fixtureRoot();
      const s = json(root, rel);
      s.hooks.PreToolUse[0].matcher = m;
      putJson(root, rel, s);
      has(checkClaudeSettings(root), /matcher de PreToolUse/);
    }
  });
  test('worktree.baseRef distinto de fresh', () => {
    const root = fixtureRoot();
    const s = json(root, rel);
    s.worktree.baseRef = 'head';
    putJson(root, rel, s);
    has(checkClaudeSettings(root), /worktree\.baseRef/);
  });
  test('sin deny de .env* / .dev.vars* / git push --force / git reset --hard', () => {
    const cases = [
      [(d) => d.filter((r) => !r.startsWith('Read(**/.env')), /impedir leer \.env/],
      [(d) => d.filter((r) => !r.startsWith('Read(**/.dev.vars')), /impedir leer \.dev\.vars/],
      [(d) => d.filter((r) => !r.startsWith('Bash(git push')), /cubrir "git push --force/],
      [(d) => d.filter((r) => !r.startsWith('Bash(git reset')), /cubrir "git reset --hard/],
    ];
    for (const [f, re] of cases) {
      const root = fixtureRoot();
      const s = json(root, rel);
      s.permissions.deny = f(s.permissions.deny);
      putJson(root, rel, s);
      has(checkClaudeSettings(root), re);
    }
  });
  test('allow que abre git push o cualquier comando', () => {
    const root = fixtureRoot();
    const s = json(root, rel);
    s.permissions.allow.push('Bash(git *)', 'Bash');
    putJson(root, rel, s);
    const pr = checkClaudeSettings(root);
    has(pr, /allow "Bash\(git \*\)" permite "git push/);
    has(pr, /allow "Bash" permite cualquier comando/);
  });
  test('un hook que imprime {} con echo', () => {
    const root = fixtureRoot();
    const s = json(root, rel);
    s.hooks.Notification = [{ hooks: [{ type: 'command', command: 'echo', args: ['{}'] }] }];
    putJson(root, rel, s);
    has(checkClaudeSettings(root), /no imprime "\{\}"/);
  });
  test('JSON inválido o con BOM', () => {
    const root = fixtureRoot();
    put(root, rel, '{ "hooks": ');
    has(checkClaudeSettings(root), /no es JSON válido/);
    put(root, rel, '\uFEFF{}');
    has(checkClaudeSettings(root), /BOM/);
  });
});

describe('reglas de permisos', () => {
  test('Bash: prefijo con espacio, legado ":*" y exacta', () => {
    assert.ok(bashRuleCovers('Bash(git push *)', 'git push --force origin x'));
    assert.ok(bashRuleCovers('Bash(git push *)', 'git push'));
    assert.ok(bashRuleCovers('Bash(git push:*)', 'git push -f'));
    assert.ok(!bashRuleCovers('Bash(git push)', 'git push -f'));
    assert.ok(!bashRuleCovers('Bash(git status *)', 'git push'));
    assert.ok(bashRuleCovers('Bash', 'cualquier cosa'));
    assert.ok(!bashRuleCovers('Read(**/.env)', 'git push'));
  });
  test('Read: comodines y prefijos ./ y /', () => {
    assert.ok(readRuleCovers('Read(**/.env)', '.env'));
    assert.ok(readRuleCovers('Read(**/.env)', 'a/b/.env'));
    assert.ok(readRuleCovers('Read(./.env.*)', '.env.local'));
    assert.ok(readRuleCovers('Read(/.dev.vars*)', '.dev.vars.preview'));
    assert.ok(!readRuleCovers('Read(./.env)', '.env.local'));
    assert.ok(!readRuleCovers('Bash(.env)', '.env'));
  });
  test('matcher anclado', () => {
    assert.ok(matcherCovers('Write|Edit', 'Edit'));
    assert.ok(!matcherCovers('Write|Edit', 'MultiEdit'));
    assert.ok(matcherCovers('.*replace.*', 'multi_replace_file_content'));
    assert.ok(matcherCovers(undefined, 'x'));
    assert.ok(!matcherCovers('(', 'x'));
  });
});

describe('.agents/hooks.json', () => {
  const rel = '.agents/hooks.json';
  test('el matcher real cubre todas las herramientas de escritura y ejecución', () => {
    const m = json(REPO, rel)['vektor-guard'].PreToolUse[0].matcher;
    for (const t of GEMINI_GUARD_TOOLS) assert.ok(matcherCovers(m, t), t);
  });
  test('falta SessionStart, PreToolUse o Stop', () => {
    for (const [name, ev] of [['vektor-session-sync', 'SessionStart'], ['vektor-guard', 'PreToolUse'], ['vektor-dispatch', 'Stop']]) {
      const root = fixtureRoot();
      const h = json(root, rel);
      delete h[name];
      putJson(root, rel, h);
      has(checkGeminiHooks(root), new RegExp(`falta el hook ${ev}`));
    }
  });
  test('matcher que no cubre una herramienta de escritura', () => {
    for (const missing of ['sed_file', 'call_mcp_tool', 'write_to_file']) {
      const root = fixtureRoot();
      const h = json(root, rel);
      h['vektor-guard'].PreToolUse[0].matcher = GEMINI_GUARD_TOOLS.filter((t) => t !== missing).join('|');
      putJson(root, rel, h);
      has(checkGeminiHooks(root), new RegExp(`no cubre ${missing}`));
    }
  });
  test('timeout del guard ausente o mayor que 10', () => {
    for (const t of [undefined, 30, 0]) {
      const root = fixtureRoot();
      const h = json(root, rel);
      if (t === undefined) delete h['vektor-guard'].PreToolUse[0].hooks[0].timeout;
      else h['vektor-guard'].PreToolUse[0].hooks[0].timeout = t;
      putJson(root, rel, h);
      has(checkGeminiHooks(root), /necesita "timeout" entre 1 y 10/);
    }
  });
  test('guard desactivado', () => {
    const root = fixtureRoot();
    const h = json(root, rel);
    h['vektor-guard'].enabled = false;
    putJson(root, rel, h);
    has(checkGeminiHooks(root), /desactivado/);
  });
  test('ruta sin ../ (relativa a la raíz en vez de a .agents/), absoluta o con variables', () => {
    const root = fixtureRoot();
    const h = json(root, rel);
    h['vektor-dispatch'].Stop[0].command = 'node .orchestrator/scripts/dispatch-handoff.mjs --from gemini --detach';
    putJson(root, rel, h);
    const pr = checkGeminiHooks(root);
    has(pr, /se citan con \.\.\/\.orchestrator\/scripts/);
    has(pr, /falta el hook Stop/);
    const root2 = fixtureRoot();
    const h2 = json(root2, rel);
    h2['vektor-session-sync'].SessionStart[0].command = 'node C:/repo/.orchestrator/scripts/session-sync.mjs --agent gemini';
    putJson(root2, rel, h2);
    has(checkGeminiHooks(root2), /sin rutas absolutas ni variables/);
  });
  test('un hook que imprime {} (en Antigravity bloquea)', () => {
    const root = fixtureRoot();
    const h = json(root, rel);
    h.otro = { PreToolUse: [{ matcher: 'view_file', hooks: [{ type: 'command', command: 'echo {}', timeout: 5 }] }] };
    putJson(root, rel, h);
    has(checkGeminiHooks(root), /no imprime "\{\}"/);
  });
  test('PreToolUse sin el envoltorio matcher/hooks', () => {
    const root = fixtureRoot();
    const h = json(root, rel);
    h['vektor-guard'].PreToolUse = [{ type: 'command', command: 'node ../.orchestrator/scripts/guard-vektor-rules.mjs --agent gemini', timeout: 10 }];
    putJson(root, rel, h);
    has(checkGeminiHooks(root), /necesita \{ "matcher", "hooks"/);
  });
});

describe('MCP', () => {
  test('.mcp.json: args sin valor por defecto, env equivocado o sin agent-bus', () => {
    const root = fixtureRoot();
    const m = json(root, '.mcp.json');
    m.mcpServers['agent-bus'].args = ['${CLAUDE_PROJECT_DIR}/.orchestrator/scripts/agent-bus-mcp.mjs'];
    m.mcpServers['agent-bus'].env.VEKTOR_ORCHESTRATOR = 'gemini';
    putJson(root, '.mcp.json', m);
    const pr = checkClaudeMcp(root);
    has(pr, /"args" debe ser/);
    has(pr, /VEKTOR_ORCHESTRATOR = "claude"/);
    putJson(root, '.mcp.json', { mcpServers: {} });
    has(checkClaudeMcp(root), /falta mcpServers\["agent-bus"\]/);
  });
  test('.agents/mcp_config.json: con ${…}, ruta absoluta o env equivocado', () => {
    const root = fixtureRoot();
    const m = json(root, '.agents/mcp_config.json');
    m.mcpServers['agent-bus'].args = ['${workspaceFolder}/.orchestrator/scripts/agent-bus-mcp.mjs'];
    putJson(root, '.agents/mcp_config.json', m);
    has(checkGeminiMcp(root), /contiene "\$\{"/);
    m.mcpServers['agent-bus'].args = ['C:/repo/.orchestrator/scripts/agent-bus-mcp.mjs'];
    m.mcpServers['agent-bus'].env.VEKTOR_ORCHESTRATOR = 'claude';
    putJson(root, '.agents/mcp_config.json', m);
    const pr = checkGeminiMcp(root);
    has(pr, /"args" debe ser/);
    has(pr, /VEKTOR_ORCHESTRATOR = "gemini"/);
    has(pr, /sin rutas absolutas/);
  });
});

describe('workflows', () => {
  const sha = [...CHECKOUT_KNOWN.keys()][0];
  const tag = CHECKOUT_KNOWN.get(sha);
  test('checkout fijado por SHA conocido: sin problemas', () => {
    assert.deepEqual(checkoutProblemsIn(`steps:\n  - uses: actions/checkout@${sha} # ${tag}\n`), []);
    assert.deepEqual(checkoutProblemsIn(`      uses: 'actions/checkout@${sha}' # ${tag}\n`), []);
  });
  test('tag suelto, SHA desconocido, comentario que no coincide o sin versión', () => {
    assert.equal(checkoutProblemsIn('- uses: actions/checkout@v4\n').length, 1);
    assert.equal(checkoutProblemsIn(`- uses: actions/checkout@${'b'.repeat(40)} # v7.0.1\n`).length, 1);
    assert.equal(checkoutProblemsIn(`- uses: actions/checkout@${sha} # v4.2.2\n`).length, 1);
    assert.equal(checkoutProblemsIn('- uses: actions/checkout\n').length, 1);
    assert.deepEqual(checkoutProblemsIn('# - uses: actions/checkout@v4\n'), []);
  });
  test('un workflow con checkout v4 en la copia: problema', () => {
    const root = fixtureRoot();
    put(root, '.github/workflows/otro.yml', 'jobs:\n  a:\n    steps:\n      - uses: actions/checkout@v4\n');
    has(checkWorkflows(root), /otro\.yml:4: actions\/checkout@v4 no está fijado por SHA/);
  });
});
