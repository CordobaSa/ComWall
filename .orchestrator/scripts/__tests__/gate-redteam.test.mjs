// Red team de F0-008 (compuerta de calidad y scripts de sesión). Cada prueba
// reproduce un fallo encontrado en la revisión y queda como regresión:
//
//   RT1  el informe (que acaba en ops/state, público) copiaba tal cual valores
//        secretos del entorno que un paso hijo imprimiera.
//   RT2  el informe no ocultaba la carpeta personal escrita con barras dobles
//        (JSON), al estilo MSYS (/c/Users/...) ni con nombre corto 8.3.
//   RT3  un archivo de la raíz llamado como una opción del guard (--audit) se
//        pasaba tal cual a --files: el guard lo leía como opción, no auditaba
//        nada y la compuerta daba (d) por buena.
//   RT4  git status no ve los archivos marcados assume-unchanged o
//        skip-worktree: el árbol parecía limpio y el guard (que lee del disco)
//        auditaba un contenido distinto del que se publica.
//   RT5  session:end solo miraba .claude/worktrees: con cambios sin confirmar
//        en el checkout principal sobre feat/<ID>, subía la rama sin ellos y
//        liberaba el arriendo.
//
// Todo con repos SHA-256 temporales y valores falsos construidos en tiempo de
// ejecución; nunca el repo real ni la configuración del usuario.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

import { runOp } from '../bus.mjs';
import { runGate } from '../quality-gate.mjs';
import { sessionEnd } from '../session-end.mjs';
import { readState } from '../lib/git-state.mjs';
import { buildReport } from '../lib/gate/report.mjs';
import { cleanupTemps, defsOf, git, write } from './git-state-fixture.test.mjs';
import { GATE_TICKETS, commitFiles, enableRepoHooks, prepare, testEnv } from './fixtures/gate/helpers.mjs';

after(cleanupTemps);

const ROOT_TICKET = {
  id: 'F0-ROOT-001',
  title: 'Toca archivos de la raíz',
  orchestrator: 'claude',
  assigned_subagent: 'workers-backend-builder',
  allowed_files: ['**'],
  acceptance_criteria: [{ id: 'AC1', text: 'sin verify' }],
};
const LEAK_TICKET = {
  id: 'F0-LEAK-001',
  title: 'Un verify que imprime el entorno y falla',
  orchestrator: 'claude',
  assigned_subagent: 'workers-backend-builder',
  allowed_files: ['src/leak/**'],
  acceptance_criteria: [{ id: 'AC1', text: 'falla mostrando el entorno', verify: 'node src/leak/dump.mjs' }],
};
const TICKETS = [...GATE_TICKETS, ROOT_TICKET, LEAK_TICKET];
const DEFS = defsOf(TICKETS);

const gate = (root, id, options = {}) => runGate({ root, ticketId: id, def: DEFS[id], options: { env: testEnv(), ...options } });

/** Alcance de Gmail armado en tiempo de ejecución (el literal haría saltar el guard sobre este archivo). */
const forbiddenScope = () => ['https://www.googleapis.com', 'auth', ['gm', 'ail'].join('') + '.read' + 'only'].join('/');

function stepLine(report, label) {
  const line = report.split('\n').find((l) => /^\s+\[(ok|FALLA|omitido)\]/.test(l) && l.includes(label));
  assert.ok(line, `no aparece el paso ${label} en:\n${report}`);
  return line;
}

describe('RT1: secretos del entorno en el informe', () => {
  test('el valor de una variable secreta que imprime un hijo no llega al informe', async () => {
    const { roots } = prepare({ tickets: TICKETS });
    const [a] = roots;
    git(a, 'checkout', '-q', '-b', 'feat/F0-LEAK-001');
    commitFiles(a, {
      'src/leak/dump.mjs': 'for (const [k, v] of Object.entries(process.env)) if (/^FAKE_/.test(k)) console.log(k + "=" + v);\nprocess.exit(1);\n',
    });
    // Valores falsos construidos aquí; ninguno es real.
    const fakeToken = ['valor', 'falso', 'de', 'prueba', String(Date.now())].join('-');
    const fakeKey = ['otra', 'clave', 'ficticia', 'x9'].join('_');
    const r = await gate(a, 'F0-LEAK-001', { env: testEnv({ FAKE_SERVICE_TOKEN: fakeToken, FAKE_API_KEY: fakeKey }) });
    assert.equal(r.passed, false);
    assert.match(r.report, /FAKE_SERVICE_TOKEN=/, 'la salida del verify sí aparece');
    assert.ok(!r.report.includes(fakeToken), `el informe filtra un valor secreto:\n${r.report}`);
    assert.ok(!r.report.includes(fakeKey), 'el informe filtra una clave');
  });
});

describe('RT2: rutas personales en el informe', () => {
  test('oculta la carpeta personal con barras dobles, estilo MSYS y nombre corto', () => {
    const home = homedir();
    const user = basename(home);
    const jsonEscaped = JSON.stringify(join(home, 'proyecto', 'a.txt')).slice(1, -1);
    const msys = '/' + home.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, d) => d.toLowerCase()) + '/proyecto/b.txt';
    // Nombre corto 8.3 de un usuario ficticio, como el que Windows pone a veces en TEMP.
    const shortName = ['C:', 'Users', 'PERSO' + 'N~1', 'AppData', 'Local', 'Temp', 'x.tmp'].join('\\');
    const posixOther = ['', 'home', 'otra' + 'persona', 'repo', 'c.txt'].join('/');
    const report = buildReport({
      ticketId: 'F0-X-001',
      passed: false,
      root: join(home, 'no-es-la-raiz'),
      steps: [{ key: 'g:AC1', title: 'AC1 verify', status: 'fail', detail: 'falla', output: [jsonEscaped, msys, shortName, posixOther].join('\n'), ms: 1 }],
    });
    const section = report.slice(report.indexOf('SALIDA DE LOS PASOS FALLIDOS'));
    assert.ok(!section.includes(jsonEscaped), `ruta con barras dobles sin ocultar:\n${section}`);
    assert.ok(!section.includes(msys), `ruta MSYS sin ocultar:\n${section}`);
    assert.ok(!section.includes('PERSON~1'), `nombre corto sin ocultar:\n${section}`);
    assert.ok(!section.includes('otrapersona'), `carpeta personal ajena sin ocultar:\n${section}`);
    if (user.length >= 3) assert.ok(!new RegExp(`[\\\\/]${user.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\\\/]`, 'i').test(section), 'el usuario no aparece en una ruta');
  });
});

describe('RT3: nombres de archivo que parecen opciones del guard', () => {
  test('un archivo "--audit" con una violación no desactiva el guardrail', async () => {
    const { roots } = prepare({ tickets: TICKETS });
    const [a] = roots;
    git(a, 'checkout', '-q', '-b', 'feat/F0-ROOT-001');
    commitFiles(a, { '--audit': `scope = '${forbiddenScope()}'\n` });
    const r = await gate(a, 'F0-ROOT-001');
    assert.match(stepLine(r.report, '(c)'), /\[ok\]/, 'el archivo está dentro de allowed_files');
    assert.match(stepLine(r.report, '(d)'), /\[FALLA\]/, `el guard no auditó el archivo:\n${r.report}`);
    assert.equal(r.passed, false);
    assert.match(r.report, /--audit:1 R2/);
  });
});

describe('RT4: archivos ocultos a git status', () => {
  for (const flag of ['--assume-unchanged', '--skip-worktree']) {
    test(`${flag}: el árbol no cuenta como limpio y la compuerta falla`, async () => {
      const { roots } = prepare({ tickets: TICKETS });
      const [a] = roots;
      git(a, 'checkout', '-q', '-b', 'feat/F0-ALPHA-001');
      // HEAD lleva la violación; el disco, una versión limpia que git status no ve.
      commitFiles(a, { 'src/alpha/permisos.ts': `export const scope = '${forbiddenScope()}';\n` });
      git(a, 'update-index', flag, 'src/alpha/permisos.ts');
      write(a, 'src/alpha/permisos.ts', 'export const scope = null;\n');
      assert.equal(git(a, 'status', '--porcelain'), '', 'precondición: git status no ve el cambio');
      const r = await gate(a, 'F0-ALPHA-001');
      assert.equal(r.passed, false, `la compuerta pasó con un árbol que no es HEAD:\n${r.report}`);
      assert.match(stepLine(r.report, '(a)'), /\[FALLA\]/);
      assert.match(r.report, /src\/alpha\/permisos\.ts/);
      assert.match(r.report, /update-index --no-(assume-unchanged|skip-worktree)/);
    });
  }
});

describe('RT5: session:end y el checkout principal', () => {
  test('cambios sin confirmar en el checkout principal sobre feat/<ID>: se detiene sin subir ni liberar', async () => {
    const { roots, remote } = prepare({ tickets: TICKETS });
    const [a] = roots;
    const ID = 'F0-ALPHA-001';
    await runOp(a, 'claim', { ticket_id: ID }, { orchestrator: 'claude' });
    await runOp(a, 'start', { ticket_id: ID }, { orchestrator: 'claude' });
    git(a, 'checkout', '-q', '-b', `feat/${ID}`);
    commitFiles(a, { 'src/alpha/a.ts': 'export const a = 1;\n' });
    write(a, 'src/alpha/a.ts', 'export const a = 2;\n'); // trabajo sin confirmar
    const r = await sessionEnd({ root: a });
    const text = r.lines.join('\n');
    assert.equal(r.code, 1, text);
    assert.match(text, /DETENIDO/);
    assert.match(text, /feat\/F0-ALPHA-001/);
    let pushed = null;
    try {
      pushed = git(remote, 'rev-parse', '--verify', '--quiet', `refs/heads/feat/${ID}`);
    } catch {
      pushed = null;
    }
    assert.equal(pushed, null, 'no se subió la rama');
    assert.notEqual(readState(a).state.board.tickets[ID].lease, null, 'el arriendo sigue');

    // --wip en el checkout principal sobre la rama del ticket: commit y adelante
    // (con los hooks del repo activos, como deja npm run setup:machine).
    enableRepoHooks(a);
    const w = await sessionEnd({ root: a, wip: true });
    assert.equal(w.code, 0, w.lines.join('\n'));
    assert.equal(git(a, 'log', '-1', '--format=%s'), `wip: ${ID}`);
    assert.equal(readState(a).state.board.tickets[ID].lease, null);
  });

  test('el checkout principal en develop con cambios no detiene session:end ni recibe un commit wip', async () => {
    const { roots } = prepare({ tickets: TICKETS });
    const [a] = roots;
    write(a, 'README.md', '# cambiado en develop\n');
    const before = git(a, 'rev-parse', 'HEAD');
    const r = await sessionEnd({ root: a, wip: true });
    assert.equal(r.code, 0, r.lines.join('\n'));
    assert.equal(git(a, 'rev-parse', 'HEAD'), before, 'develop no recibe commits wip');
  });
});
