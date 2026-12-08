// Pruebas de la compuerta de calidad (quality-gate.mjs, F0-008) sobre repos
// SHA-256 temporales: allowed_files, árbol sucio, guardrail, npm ci en un
// worktree nuevo, verify portables, tiempo límite y tamaño del informe.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { runGate } from '../quality-gate.mjs';
import { createWorktree } from '../worktree-create.mjs';
import { CommandError, resolveVerify, tokenize } from '../lib/gate/command.mjs';
import { REPORT_LIMIT } from '../lib/gate/report.mjs';
import { LOCK_HASH_FILE } from '../lib/gate/steps.mjs';
import { cleanupTemps, defsOf, git, write } from './git-state-fixture.test.mjs';
import { GATE, GATE_TICKETS, commitFiles, npmFixture, prepare, runNode, scaled, testEnv } from './fixtures/gate/helpers.mjs';

after(cleanupTemps);

const DEFS = defsOf(GATE_TICKETS);
const gate = (root, id, options = {}) => runGate({ root, ticketId: id, def: DEFS[id], options: { env: testEnv(), ...options } });

/** Línea del resumen de un paso: "[ok]      (c) ..." */
function stepLine(report, label) {
  const line = report.split('\n').find((l) => /^\s+\[(ok|FALLA|omitido)\]/.test(l) && l.includes(label));
  assert.ok(line, `no aparece el paso ${label} en:\n${report}`);
  return line;
}

describe('allowed_files', () => {
  test('pasa con todos los cambios dentro de allowed_files', async () => {
    const { roots } = prepare();
    const [a] = roots;
    git(a, 'checkout', '-q', '-b', 'feat/F0-ALPHA-001');
    commitFiles(a, { 'src/alpha/a.ts': 'export const a = 1;\n', 'src/alpha/sub/b.ts': 'export const b = 2;\n' });
    const r = await gate(a, 'F0-ALPHA-001');
    assert.equal(typeof r.passed, 'boolean');
    assert.equal(typeof r.report, 'string');
    assert.equal(r.passed, true, r.report);
    assert.match(r.report, /^COMPUERTA DE CALIDAD F0-ALPHA-001: PASA/);
    assert.match(stepLine(r.report, '(a)'), /\[ok\]/);
    assert.match(stepLine(r.report, '(b)'), /2 archivo\(s\)/);
    assert.match(stepLine(r.report, '(c)'), /\[ok\]/);
    assert.match(stepLine(r.report, '(d)'), /\[ok\].*sin violaciones/);
    assert.match(stepLine(r.report, '(e)'), /\[omitido\].*no hay package\.json/);
    assert.match(stepLine(r.report, 'npm run typecheck'), /\[omitido\].*no hay package\.json/);
    assert.match(stepLine(r.report, 'AC1 verify'), /\[ok\].*node -e 0/);
    assert.match(stepLine(r.report, '(g) AC2'), /\[omitido\].*sin comando verify/);
    assert.doesNotMatch(r.report, new RegExp(a.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'), 'i'), 'el informe no lleva rutas locales');
  });

  test('falla si el diff toca un archivo fuera de allowed_files, listando cada uno primero', async () => {
    const { roots } = prepare();
    const [a] = roots;
    git(a, 'checkout', '-q', '-b', 'feat/F0-ALPHA-001');
    commitFiles(a, {
      'src/alpha/a.ts': 'export const a = 1;\n',
      'src/otro.ts': 'export const x = 1;\n',
      'README.md': '# cambiado\n',
    });
    // Borrar un archivo ajeno también es tocarlo.
    git(a, 'rm', '-q', '.orchestrator/config.json');
    git(a, 'commit', '-q', '-m', 'borra config');
    const r = await gate(a, 'F0-ALPHA-001');
    assert.equal(r.passed, false);
    assert.match(r.report, /^COMPUERTA DE CALIDAD F0-ALPHA-001: FALLA/);
    const fallos = r.report.indexOf('FALLOS (corrige esto primero)');
    const pasos = r.report.indexOf('PASOS:');
    assert.ok(fallos > 0 && fallos < pasos, 'los fallos van antes del resumen');
    const block = r.report.slice(fallos, pasos);
    assert.match(block, /\(c\) Todos los archivos dentro de allowed_files: 3 archivo\(s\) fuera/);
    for (const f of ['src/otro.ts', 'README.md', '.orchestrator/config.json']) assert.ok(block.includes(`- ${f}`), `${f} listado`);
    assert.ok(!block.includes('- src/alpha/a.ts'), 'lo permitido no se lista');
    assert.match(block, /git restore --source=/);
    assert.match(stepLine(r.report, '(c)'), /\[FALLA\]/);
  });

  test('una rama sin cambios pasa con aviso; sin definición falla', async () => {
    const { roots } = prepare();
    const [a] = roots;
    git(a, 'checkout', '-q', '-b', 'feat/F0-ALPHA-001');
    const r = await gate(a, 'F0-ALPHA-001');
    assert.equal(r.passed, true, r.report);
    assert.match(stepLine(r.report, '(b)'), /no cambia nada/);
    const bad = await runGate({ root: a, ticketId: 'F0-ALPHA-001', def: DEFS['F0-DELTA-001'] });
    assert.equal(bad.passed, false);
    assert.match(bad.report, /es de F0-DELTA-001/);
  });
});

describe('árbol de trabajo', () => {
  test('árbol sucio: falla (a) y omite los pasos caros, diciendo por qué', async () => {
    const { roots } = prepare();
    const [a] = roots;
    git(a, 'checkout', '-q', '-b', 'feat/F0-ALPHA-001');
    commitFiles(a, { 'src/alpha/a.ts': 'export const a = 1;\n' });
    write(a, 'src/alpha/a.ts', 'export const a = 2;\n'); // modificado sin confirmar
    write(a, 'src/alpha/nuevo.ts', 'x\n'); // sin seguimiento
    write(a, 'node_modules/ignorado.js', 'x\n'); // ignorado: no cuenta
    const r = await gate(a, 'F0-ALPHA-001');
    assert.equal(r.passed, false);
    const a1 = stepLine(r.report, '(a)');
    assert.match(a1, /\[FALLA\].*2 cambio\(s\)/);
    assert.match(r.report, /M src\/alpha\/a\.ts/);
    assert.match(r.report, /\?\? src\/alpha\/nuevo\.ts/);
    assert.doesNotMatch(r.report, /ignorado\.js/);
    assert.match(stepLine(r.report, '(c)'), /\[ok\]/, 'los pasos baratos sobre HEAD sí se ejecutan');
    assert.match(stepLine(r.report, 'AC1 verify'), /\[omitido\].*árbol no está limpio/);
    assert.match(r.report, /git commit/);
  });

  test('sin red usa el último origin/develop conocido y lo dice', async () => {
    const { roots, base } = prepare();
    const [a] = roots;
    git(a, 'checkout', '-q', '-b', 'feat/F0-ALPHA-001');
    commitFiles(a, { 'src/alpha/a.ts': 'export const a = 1;\n' });
    git(a, 'remote', 'set-url', 'origin', join(base, 'no-existe.git'));
    const r = await gate(a, 'F0-ALPHA-001');
    assert.equal(r.passed, true, r.report);
    assert.match(stepLine(r.report, '(b)'), /sin red: se usa el último origin\/develop conocido/);
  });
});

describe('guardrail', () => {
  test('una violación del guardrail en un archivo permitido hace fallar (d)', async () => {
    const { roots } = prepare();
    const [a] = roots;
    git(a, 'checkout', '-q', '-b', 'feat/F0-ALPHA-001');
    // Se arma en tiempo de ejecución: el literal haría saltar el guardrail sobre este mismo archivo.
    const scope = ['https://www.googleapis.com', 'auth', ['gm', 'ail'].join('') + '.read' + 'only'].join('/');
    commitFiles(a, { 'src/alpha/permisos.ts': `export const scope = '${scope}';\n` });
    const r = await gate(a, 'F0-ALPHA-001');
    assert.equal(r.passed, false);
    assert.match(stepLine(r.report, '(d)'), /\[FALLA\].*violaciones/);
    assert.match(r.report, /src\/alpha\/permisos\.ts:1 R2/);
  });
});

describe('dependencias en un worktree nuevo', () => {
  test('npm ci se ejecuta si falta node_modules o cambia el lockfile, y no si está al día', async () => {
    const { roots } = prepare({ files: npmFixture() });
    const [a] = roots;
    const wt = createWorktree({ name: 'F0-NPM-001', cwd: a });
    assert.ok(!existsSync(join(wt, 'node_modules')), 'un worktree nuevo no tiene node_modules');
    commitFiles(wt, { 'src/npm/x.ts': 'export const x = 1;\n' });
    const count = () => readFileSync(join(wt, 'node_modules', 'ci-count.txt'), 'utf8').length;

    const r1 = await gate(wt, 'F0-NPM-001');
    assert.equal(r1.passed, true, r1.report);
    assert.match(stepLine(r1.report, '(e)'), /\[ok\].*npm ci --prefer-offline ejecutado \(falta node_modules\)/);
    assert.equal(count(), 1);
    assert.ok(existsSync(join(wt, 'node_modules', LOCK_HASH_FILE)));
    assert.match(stepLine(r1.report, 'npm run test'), /\[ok\]/);
    assert.match(stepLine(r1.report, 'npm run lint'), /\[omitido\].*no definido todavía/);

    const r2 = await gate(wt, 'F0-NPM-001');
    assert.equal(r2.passed, true, r2.report);
    assert.match(stepLine(r2.report, '(e)'), /al día/);
    assert.equal(count(), 1, 'con el lockfile igual no se repite npm ci');

    // Hash distinto = lockfile cambiado: npm ci vuelve a ejecutarse (y, como
    // siempre, empieza borrando node_modules: el marcador desaparece).
    const realHash = readFileSync(join(wt, 'node_modules', LOCK_HASH_FILE), 'utf8');
    writeFileSync(join(wt, 'node_modules', LOCK_HASH_FILE), 'otro-hash\n');
    writeFileSync(join(wt, 'node_modules', 'marcador.txt'), 'x');
    const r3 = await gate(wt, 'F0-NPM-001');
    assert.equal(r3.passed, true, r3.report);
    assert.match(stepLine(r3.report, '(e)'), /npm ci --prefer-offline ejecutado \(cambió package-lock\.json\)/);
    assert.ok(!existsSync(join(wt, 'node_modules', 'marcador.txt')), 'npm ci se ejecutó de nuevo');
    assert.equal(count(), 1, 'postinstall volvió a correr sobre un node_modules limpio');
    assert.equal(readFileSync(join(wt, 'node_modules', LOCK_HASH_FILE), 'utf8'), realHash);
    assert.equal(git(wt, 'status', '--porcelain'), '', 'la compuerta no ensucia el árbol');
  });

  test('un script npm test que falla hace fallar (f) con su salida', async () => {
    const { roots } = prepare({ files: npmFixture({ testScript: 'node -e "console.error(\'prueba rota\');process.exit(4)"' }) });
    const [a] = roots;
    git(a, 'checkout', '-q', '-b', 'feat/F0-NPM-001');
    commitFiles(a, { 'src/npm/x.ts': 'export const x = 1;\n' });
    const r = await gate(a, 'F0-NPM-001');
    assert.equal(r.passed, false);
    assert.match(stepLine(r.report, 'npm run test'), /\[FALLA\].*código/);
    assert.match(r.report, /prueba rota/);
  });
});

describe('verify', () => {
  test('marca cada criterio: código de salida, sintaxis de shell rechazada, argumentos y entorno', async () => {
    const { roots } = prepare();
    const [a] = roots;
    git(a, 'checkout', '-q', '-b', 'feat/F0-GATE-001');
    commitFiles(a, {
      'src/gate/check.mjs':
        "const ok = process.argv[2] === 'con espacio' && process.argv[3] === 'literal $x' && process.env.VEKTOR_PRUEBA === 'si';\n" +
        "if (!ok) { console.error('argumentos: ' + JSON.stringify(process.argv.slice(2))); process.exit(1); }\n",
    });
    const r = await gate(a, 'F0-GATE-001');
    assert.equal(r.passed, false);
    assert.match(stepLine(r.report, 'AC1 verify'), /\[FALLA\].*código 3/);
    assert.match(stepLine(r.report, 'AC2 verify'), /\[FALLA\].*no es portable.*"&"/);
    assert.match(stepLine(r.report, 'AC3 verify'), /\[ok\]/);
    assert.match(r.report, /npm run <script>/);
  });

  test('un verify que no termina se corta al vencer su tiempo límite', async () => {
    const { roots } = prepare({
      tickets: [
        {
          id: 'F0-SLOW-001',
          title: 'Lento',
          orchestrator: 'claude',
          assigned_subagent: 'workers-backend-builder',
          allowed_files: ['src/slow/**'],
          acceptance_criteria: [{ id: 'AC1', text: 'no acaba', verify: 'node -e "setTimeout(()=>{},120000)"' }],
        },
      ],
    });
    const [a] = roots;
    git(a, 'checkout', '-q', '-b', 'feat/F0-SLOW-001');
    commitFiles(a, { 'src/slow/x.ts': 'x\n' });
    const def = defsOf([JSON.parse(readFileSync(join(a, '.orchestrator/contracts/tickets/F0.json'), 'utf8')).tickets[0]])['F0-SLOW-001'];
    const started = Date.now();
    const r = await runGate({ root: a, ticketId: 'F0-SLOW-001', def, options: { env: testEnv(), timeouts: { verify: 1500 } } });
    assert.ok(Date.now() - started < scaled(30_000), 'no espera al proceso');
    assert.equal(r.passed, false);
    assert.match(stepLine(r.report, 'AC1 verify'), /superó el tiempo límite \(1500 ms\)/);
  });

  test('el informe se acota aunque un paso produzca mucha salida', async () => {
    const { roots } = prepare({
      tickets: [
        {
          id: 'F0-LOUD-001',
          title: 'Ruidoso',
          orchestrator: 'claude',
          assigned_subagent: 'workers-backend-builder',
          allowed_files: ['src/loud/**'],
          acceptance_criteria: [{ id: 'AC1', text: 'mucha salida', verify: 'node -e "console.log(\'x\'.repeat(200000));console.error(\'ERROR FINAL\');process.exit(1)"' }],
        },
      ],
    });
    const [a] = roots;
    git(a, 'checkout', '-q', '-b', 'feat/F0-LOUD-001');
    commitFiles(a, { 'src/loud/x.ts': 'x\n', 'fuera.txt': 'x\n' });
    const def = defsOf(JSON.parse(readFileSync(join(a, '.orchestrator/contracts/tickets/F0.json'), 'utf8')).tickets)['F0-LOUD-001'];
    const r = await runGate({ root: a, ticketId: 'F0-LOUD-001', def, options: { env: testEnv() } });
    assert.equal(r.passed, false);
    assert.ok(r.report.length <= REPORT_LIMIT, `informe de ${r.report.length} caracteres`);
    assert.ok(r.report.length <= 8000);
    assert.match(r.report, /ERROR FINAL/, 'se conserva el final de la salida');
    assert.match(r.report, /- fuera\.txt/);
    assert.match(r.report, /PASOS:/);
  });
});

describe('troceado portable de verify', () => {
  test('comillas, escapes y asignaciones de entorno', () => {
    assert.deepEqual(tokenize('npx vitest run hud-layout'), ['npx', 'vitest', 'run', 'hud-layout']);
    assert.deepEqual(tokenize(`node -e "console.log(\\"a b\\")"`), ['node', '-e', 'console.log("a b")']);
    assert.deepEqual(tokenize(`a 'b c' d"e f"g`), ['a', 'b c', 'de fg']);
    assert.deepEqual(tokenize('node C:\\ruta\\x.mjs src/**/*.test.ts'), ['node', 'C:\\ruta\\x.mjs', 'src/**/*.test.ts']);
    for (const bad of ['a | b', 'a && b', 'a; b', 'a > f', 'echo $HOME', 'a `b`', 'a "$(b)"', 'x (y)', "a 'b", 'a "b', 'a\nb']) {
      assert.throws(() => tokenize(bad), CommandError, bad);
    }
    const v = resolveVerify('A=1 B=dos node -e 0', { root: process.cwd() });
    assert.equal(v.file, process.execPath);
    assert.deepEqual(v.args, ['-e', '0']);
    assert.deepEqual(v.env, { A: '1', B: 'dos' });
    const n = resolveVerify('npm run test:unit', { root: process.cwd() });
    assert.equal(n.file, process.execPath, 'npm se lanza con node y npm-cli.js, sin shell');
    assert.match(n.args[0], /npm-cli\.js$/);
    const x = resolveVerify('vitest run', { root: process.cwd() });
    assert.match(x.args[0], /npx-cli\.js$/);
    assert.deepEqual(x.args.slice(1), ['--no', '--', 'vitest', 'run']);
  });
});

describe('modo manual (CLI)', () => {
  test('--ticket imprime el informe y sale con 0 o 1', async () => {
    const { roots } = prepare();
    const [a] = roots;
    git(a, 'checkout', '-q', '-b', 'feat/F0-ALPHA-001');
    commitFiles(a, { 'src/alpha/a.ts': 'x\n' });
    const ok = await runNode(GATE, ['--ticket', 'F0-ALPHA-001', '--root', a]);
    assert.equal(ok.code, 0, ok.err + ok.out);
    assert.match(ok.out, /PASA/);
    commitFiles(a, { 'src/beta.ts': 'x\n' });
    const ko = await runNode(GATE, ['--ticket', 'F0-ALPHA-001'], { cwd: a });
    assert.equal(ko.code, 1);
    assert.match(ko.out, /- src\/beta\.ts/);
    const none = await runNode(GATE, ['--ticket', 'F0-NOPE-001', '--root', a]);
    assert.equal(none.code, 2);
    assert.match(none.err, /no está definido/);
  });

  test('con definitions_ref, --ticket usa la definición del ref confirmado, no la de la rama', async () => {
    const { roots } = prepare({ config: { definitions_ref: 'origin/develop' } });
    const [a] = roots;
    git(a, 'checkout', '-q', '-b', 'feat/F0-ALPHA-001');
    // La rama amplía sus propios allowed_files (y añade un ticket) en el contrato.
    const contract = JSON.parse(readFileSync(join(a, '.orchestrator/contracts/tickets/F0.json'), 'utf8'));
    const alpha = contract.tickets.find((t) => t.id === 'F0-ALPHA-001');
    alpha.allowed_files = ['src/**', '.orchestrator/contracts/**'];
    contract.tickets.push({ ...alpha, id: 'F0-NUEVO-001', title: 'Solo en la rama' });
    commitFiles(a, { '.orchestrator/contracts/tickets/F0.json': contract, 'src/otro.ts': 'export const x = 1;\n' });
    const r = await runNode(GATE, ['--ticket', 'F0-ALPHA-001', '--root', a]);
    assert.equal(r.code, 1, r.err + r.out);
    assert.match(r.out, /\(c\) Todos los archivos dentro de allowed_files: 2 archivo\(s\) fuera/);
    assert.match(r.out, /- src\/otro\.ts/);
    assert.match(r.out, /- \.orchestrator\/contracts\/tickets\/F0\.json/);
    const only = await runNode(GATE, ['--ticket', 'F0-NUEVO-001', '--root', a]);
    assert.equal(only.code, 2, only.err + only.out);
    assert.match(only.err, /F0-NUEVO-001 no está definido/);
    assert.match(only.err, /origin\/develop/);
  });
});
