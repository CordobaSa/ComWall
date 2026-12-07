// Pruebas de sync-skills.mjs. Cada caso trabaja en una carpeta temporal propia
// (os.tmpdir() + mkdtemp) con un .git vacio; nunca toca el repo real.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { parseFrontmatter, normalizeEol, portabilityProblem, skillNameProblem } from '../sync-skills.mjs';

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'sync-skills.mjs');
const temps = [];

after(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

function makeRepo({ git = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-skills-'));
  temps.push(root);
  if (git) fs.mkdirSync(path.join(root, '.git'));
  return root;
}

function write(root, rel, content) {
  const full = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function skillMd(name, description = `Skill de prueba ${name}.`) {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nCuerpo.\n`;
}

function addSkill(root, name, extra = {}) {
  write(root, `.agents/skills/${name}/SKILL.md`, skillMd(name));
  for (const [rel, content] of Object.entries(extra)) write(root, `.agents/skills/${name}/${rel}`, content);
}

function run(root, ...args) {
  const res = spawnSync(process.execPath, [SCRIPT, '--root', root, ...args], { encoding: 'utf8' });
  return { code: res.status, stdout: res.stdout, stderr: res.stderr, out: res.stdout + res.stderr };
}

const dest = (root, rel = '') => path.join(root, '.claude', 'skills', ...rel.split('/').filter(Boolean));
const readLock = (root) => JSON.parse(fs.readFileSync(dest(root, '.skills-lock.json'), 'utf8'));
const sha = (data) => crypto.createHash('sha256').update(data).digest('hex');

/** Mapa ruta relativa -> { bytes, mtimeMs } de todo lo que hay bajo dir. */
function snapshot(dir) {
  const out = new Map();
  if (!fs.existsSync(dir)) return out;
  const walk = (d, base) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const rel = base ? `${base}/${ent.name}` : ent.name;
      const full = path.join(d, ent.name);
      if (ent.isSymbolicLink()) {
        out.set(rel, { link: fs.readlinkSync(full) });
      } else if (ent.isDirectory()) {
        if (rel === '.git') continue;
        out.set(`${rel}/`, { mtimeMs: fs.statSync(full).mtimeMs });
        walk(full, rel);
      } else out.set(rel, { bytes: fs.readFileSync(full).toString('base64'), mtimeMs: fs.statSync(full).mtimeMs });
    }
  };
  walk(dir, '');
  return out;
}

describe('sincronizacion', () => {
  test('copia las skills, sus subcarpetas y escribe un lock determinista', () => {
    const root = makeRepo();
    addSkill(root, 'beta', { 'references/guia.md': 'Guia\n', 'references/deep/nota.txt': 'nota\n' });
    addSkill(root, 'alpha');
    write(root, '.agents/skills/.gitkeep', '');
    write(root, '.agents/skills/LEEME.txt', 'no es una skill\n');

    const res = run(root);
    assert.equal(res.code, 0, res.out);
    assert.match(res.stdout, /alpha: 1 archivos/);
    assert.match(res.stdout, /beta: 3 archivos/);
    assert.match(res.stdout, /2 skills en \.claude\/skills/);

    assert.equal(fs.readFileSync(dest(root, 'beta/references/guia.md'), 'utf8'), 'Guia\n');
    assert.equal(fs.readFileSync(dest(root, 'beta/references/deep/nota.txt'), 'utf8'), 'nota\n');
    assert.equal(fs.readFileSync(dest(root, 'alpha/SKILL.md'), 'utf8'), skillMd('alpha'));
    assert.ok(!fs.existsSync(dest(root, '.gitkeep')), 'no copia archivos ocultos de la raiz');
    assert.ok(!fs.existsSync(dest(root, 'LEEME.txt')), 'no copia archivos sueltos de la raiz');
    assert.ok(!fs.lstatSync(dest(root, 'beta')).isSymbolicLink());

    const lockText = fs.readFileSync(dest(root, '.skills-lock.json'), 'utf8');
    assert.ok(lockText.endsWith('}\n') && !lockText.includes('\r'));
    assert.deepEqual(JSON.parse(lockText), {
      version: 1,
      source: '.agents/skills',
      skills: {
        alpha: { 'SKILL.md': sha(skillMd('alpha')) },
        beta: {
          'SKILL.md': sha(skillMd('beta')),
          'references/deep/nota.txt': sha('nota\n'),
          'references/guia.md': sha('Guia\n'),
        },
      },
    });
    // Claves ordenadas en el texto.
    assert.ok(lockText.indexOf('"alpha"') < lockText.indexOf('"beta"'));
    assert.ok(lockText.indexOf('references/deep/nota.txt') < lockText.indexOf('references/guia.md'));
    assert.equal(run(root, '--check').code, 0);
  });

  test('es idempotente: la segunda pasada no cambia bytes ni mtime', () => {
    const root = makeRepo();
    addSkill(root, 'alpha', { 'references/a.md': 'A\r\nB\r\n' });
    addSkill(root, 'beta');
    assert.equal(run(root).code, 0);

    // Fechas antiguas fijas: cualquier reescritura las cambiaria.
    const old = new Date('2001-01-01T00:00:00Z');
    for (const rel of snapshot(dest(root)).keys()) {
      if (!rel.endsWith('/')) fs.utimesSync(dest(root, rel), old, old);
    }
    const before = snapshot(dest(root));
    const res = run(root);
    assert.equal(res.code, 0, res.out);
    assert.match(res.stdout, /0 archivos escritos, 0 eliminados, 0 skills eliminadas, lock sin cambios/);
    assert.deepEqual(snapshot(dest(root)), before);
  });

  test('normaliza CRLF a LF: mismo espejo y mismo hash que una fuente LF', () => {
    const lf = makeRepo();
    const crlf = makeRepo();
    const body = '---\nname: uno\ndescription: >-\n  Texto en\n  dos lineas.\n---\n# Uno\n';
    write(lf, '.agents/skills/uno/SKILL.md', body);
    write(lf, '.agents/skills/uno/references/r.md', 'a\nb\n');
    write(crlf, '.agents/skills/uno/SKILL.md', body.replace(/\n/g, '\r\n'));
    write(crlf, '.agents/skills/uno/references/r.md', 'a\r\nb\r\n');

    assert.equal(run(lf).code, 0);
    const res = run(crlf);
    assert.equal(res.code, 0, res.out);
    assert.equal(fs.readFileSync(dest(crlf, 'uno/SKILL.md'), 'utf8'), body);
    assert.equal(fs.readFileSync(dest(crlf, 'uno/references/r.md'), 'utf8'), 'a\nb\n');
    assert.equal(
      fs.readFileSync(dest(crlf, '.skills-lock.json'), 'utf8'),
      fs.readFileSync(dest(lf, '.skills-lock.json'), 'utf8'),
    );
    assert.equal(run(crlf, '--check').code, 0);
  });

  test('copia los binarios intactos (sin normalizar CRLF)', () => {
    const root = makeRepo();
    const bin = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x0d, 0x0a, 0x00]);
    addSkill(root, 'img', { 'assets/logo.png': bin });
    assert.equal(run(root).code, 0);
    assert.ok(fs.readFileSync(dest(root, 'img/assets/logo.png')).equals(bin));
    assert.equal(readLock(root).skills.img['assets/logo.png'], sha(bin));
  });

  test('fuente ausente o vacia: espejo vacio con lock sin skills', () => {
    const root = makeRepo();
    let res = run(root);
    assert.equal(res.code, 0, res.out);
    assert.deepEqual(readLock(root), { version: 1, source: '.agents/skills', skills: {} });
    assert.deepEqual(fs.readdirSync(dest(root)), ['.skills-lock.json']);

    write(root, '.agents/skills/.gitkeep', '');
    res = run(root);
    assert.equal(res.code, 0, res.out);
    assert.equal(run(root, '--check').code, 0);
  });

  test('borra skills eliminadas de la fuente y archivos sobrantes', () => {
    const root = makeRepo();
    addSkill(root, 'keep', { 'references/old.md': 'viejo\n', 'references/new.md': 'nuevo\n' });
    addSkill(root, 'gone');
    assert.equal(run(root).code, 0);

    fs.rmSync(path.join(root, '.agents/skills/gone'), { recursive: true });
    fs.rmSync(path.join(root, '.agents/skills/keep/references/old.md'));
    write(root, '.claude/skills/keep/references/extra/basura.txt', 'x');
    // Una skill espejada sin lock previo pero con SKILL.md tambien se borra.
    write(root, '.claude/skills/huerfana/SKILL.md', skillMd('huerfana'));

    const res = run(root);
    assert.equal(res.code, 0, res.out);
    assert.match(res.stdout, /gone: eliminada/);
    assert.match(res.stdout, /huerfana: eliminada/);
    assert.ok(!fs.existsSync(dest(root, 'gone')));
    assert.ok(!fs.existsSync(dest(root, 'huerfana')));
    assert.ok(!fs.existsSync(dest(root, 'keep/references/old.md')));
    assert.ok(!fs.existsSync(dest(root, 'keep/references/extra')));
    assert.ok(fs.existsSync(dest(root, 'keep/references/new.md')));
    assert.deepEqual(Object.keys(readLock(root).skills), ['keep']);
    assert.equal(run(root, '--check').code, 0);
  });

  test('no borra nada fuera de .claude/skills ni carpetas desconocidas', () => {
    const root = makeRepo();
    addSkill(root, 'alpha');
    write(root, '.claude/settings.json', '{}\n');
    write(root, '.claude/agents/agente.md', '# agente\n');
    write(root, '.claude/skills/.gitkeep', '');
    write(root, '.claude/skills/notas.txt', 'suelto\n');
    write(root, '.claude/skills/manual/README.md', 'sin SKILL.md ni lock\n');
    write(root, 'otra/SKILL.md', skillMd('otra'));
    write(root, 'src/app.ts', 'export {};\n');
    const outside = ['.claude/settings.json', '.claude/agents/agente.md', 'otra/SKILL.md', 'src/app.ts'];
    const before = outside.map((rel) => fs.readFileSync(path.join(root, rel)));

    const res = run(root);
    assert.equal(res.code, 0, res.out);
    assert.match(res.stderr, /se conserva \.claude\/skills\/manual/);
    outside.forEach((rel, k) => assert.ok(fs.readFileSync(path.join(root, rel)).equals(before[k]), rel));
    assert.ok(fs.existsSync(dest(root, '.gitkeep')));
    assert.ok(fs.existsSync(dest(root, 'notas.txt')));
    assert.ok(fs.existsSync(dest(root, 'manual/README.md')));
    // Una carpeta desconocida no hace fallar --check (sync tampoco la tocaria).
    assert.equal(run(root, '--check').code, 0);
  });

  test('se niega a escribir si .claude/skills es un enlace', (t) => {
    const root = makeRepo();
    addSkill(root, 'alpha');
    const elsewhere = makeRepo({ git: false });
    fs.mkdirSync(path.join(root, '.claude'));
    try {
      fs.symlinkSync(elsewhere, dest(root), 'junction');
    } catch {
      t.skip('el sistema no permite crear enlaces');
      return;
    }
    const res = run(root);
    assert.equal(res.code, 1, res.out);
    assert.match(res.stderr, /enlace simbolico o junction/);
    assert.deepEqual(fs.readdirSync(elsewhere), []);
  });
});

describe('--check', () => {
  function synced() {
    const root = makeRepo();
    addSkill(root, 'alpha', { 'references/r.md': 'r\n' });
    addSkill(root, 'beta');
    assert.equal(run(root).code, 0);
    return root;
  }

  function assertCheckFails(root, pattern) {
    const before = snapshot(dest(root));
    const res = run(root, '--check');
    assert.equal(res.code, 1, res.out);
    assert.match(res.stderr, pattern);
    assert.match(res.stderr, /npm run skills:sync/);
    assert.deepEqual(snapshot(dest(root)), before, '--check no debe escribir');
  }

  test('pasa con el espejo al dia', () => {
    const res = run(synced(), '--check');
    assert.equal(res.code, 0, res.out);
    assert.match(res.stdout, /espejo al dia: 2 skills/);
  });

  test('detecta un archivo modificado en el espejo', () => {
    const root = synced();
    write(root, '.claude/skills/alpha/references/r.md', 'editado a mano\n');
    assertCheckFails(root, /archivo distinto: \.claude\/skills\/alpha\/references\/r\.md/);
  });

  test('detecta CRLF en el espejo como diferencia', () => {
    const root = synced();
    write(root, '.claude/skills/alpha/references/r.md', 'r\r\n');
    assertCheckFails(root, /archivo distinto/);
  });

  test('detecta archivos sobrantes y faltantes dentro de una skill', () => {
    const root = synced();
    write(root, '.claude/skills/alpha/extra.md', 'x\n');
    fs.rmSync(dest(root, 'alpha/references/r.md'));
    assertCheckFails(root, /archivo sobrante: \.claude\/skills\/alpha\/extra\.md/);
    assert.match(run(root, '--check').stderr, /archivo faltante: \.claude\/skills\/alpha\/references\/r\.md/);
  });

  test('detecta una skill sobrante', () => {
    const root = synced();
    fs.rmSync(path.join(root, '.agents/skills/beta'), { recursive: true });
    assertCheckFails(root, /skill sobrante: \.claude\/skills\/beta/);
  });

  test('detecta una skill faltante', () => {
    const root = synced();
    addSkill(root, 'gamma');
    assertCheckFails(root, /skill faltante: \.claude\/skills\/gamma/);
  });

  test('detecta un lock desactualizado', () => {
    const root = synced();
    const lock = readLock(root);
    lock.skills.alpha['SKILL.md'] = '0'.repeat(64);
    write(root, '.claude/skills/.skills-lock.json', `${JSON.stringify(lock, null, 2)}\n`);
    assertCheckFails(root, /lock desactualizado/);

    fs.rmSync(dest(root, '.skills-lock.json'));
    assertCheckFails(root, /lock desactualizado: falta/);
  });

  test('detecta un espejo inexistente', () => {
    const root = makeRepo();
    addSkill(root, 'alpha');
    const res = run(root, '--check');
    assert.equal(res.code, 1);
    assert.match(res.stderr, /skill faltante: \.claude\/skills\/alpha/);
    assert.ok(!fs.existsSync(path.join(root, '.claude')), '--check no crea carpetas');
  });

  test('una sincronizacion corrige todas las diferencias', () => {
    const root = synced();
    write(root, '.claude/skills/alpha/references/r.md', 'editado\n');
    write(root, '.claude/skills/alpha/extra.md', 'x\n');
    fs.rmSync(path.join(root, '.agents/skills/beta'), { recursive: true });
    addSkill(root, 'gamma');
    assert.equal(run(root, '--check').code, 1);
    assert.equal(run(root).code, 0);
    assert.equal(run(root, '--check').code, 0);
  });
});

describe('validacion', () => {
  const cases = {
    'sin frontmatter': ['mala', '# mala\n\nSin frontmatter.\n', /mala: SKILL\.md no empieza con un frontmatter/],
    'name distinto de la carpeta': ['mala', skillMd('otra'), /declara name "otra"/],
    'description vacia': ['mala', '---\nname: mala\ndescription:\n---\n', /description" vacia/],
    'description solo espacios': ['mala', '---\nname: mala\ndescription: "  "\n---\n', /description" vacia/],
    'sin name': ['mala', '---\ndescription: algo\n---\n', /no declara "name"/],
    'frontmatter sin cierre': ['mala', '---\nname: mala\ndescription: algo\n', /sin.*cierre|no tiene linea de cierre/],
  };

  for (const [label, [name, content, pattern]] of Object.entries(cases)) {
    test(`${label}: sale con 1 y no escribe nada`, () => {
      const root = makeRepo();
      addSkill(root, 'buena');
      write(root, `.agents/skills/${name}/SKILL.md`, content);
      const res = run(root);
      assert.equal(res.code, 1, res.out);
      assert.match(res.stderr, pattern);
      assert.match(res.stderr, /no se escribio nada/);
      assert.ok(!fs.existsSync(path.join(root, '.claude')), 'no debe crear nada');
      assert.equal(run(root, '--check').code, 1);
    });
  }

  test('una skill invalida no altera un espejo existente', () => {
    const root = makeRepo();
    addSkill(root, 'buena');
    assert.equal(run(root).code, 0);
    const before = snapshot(dest(root));
    write(root, '.agents/skills/buena/references/nuevo.md', 'nuevo\n');
    write(root, '.agents/skills/mala/SKILL.md', '---\nname: mala\ndescription: ""\n---\n');
    assert.equal(run(root).code, 1);
    assert.deepEqual(snapshot(dest(root)), before);
  });

  test('falta SKILL.md', () => {
    const root = makeRepo();
    write(root, '.agents/skills/vacia/README.md', 'x\n');
    const res = run(root);
    assert.equal(res.code, 1);
    assert.match(res.stderr, /vacia: falta SKILL\.md/);
  });
});

describe('fuera de un repo Git', () => {
  test('sin .git la sincronizacion no hace nada y sale con 0', () => {
    const root = makeRepo({ git: false });
    addSkill(root, 'alpha');
    const res = run(root);
    assert.equal(res.code, 0, res.out);
    assert.match(res.stderr, /no es un repositorio Git/);
    assert.ok(!fs.existsSync(path.join(root, '.claude')));
  });

  test('sin .git --check sigue verificando (nunca un falso verde en CI) y no escribe', () => {
    const root = makeRepo({ git: false });
    addSkill(root, 'alpha');
    let res = run(root, '--check');
    assert.equal(res.code, 1, res.out);
    assert.match(res.stderr, /skill faltante: \.claude\/skills\/alpha/);
    assert.ok(!fs.existsSync(path.join(root, '.claude')));

    // Con el espejo al dia pasa aunque no haya .git (p. ej. un tarball).
    fs.mkdirSync(path.join(root, '.git'));
    assert.equal(run(root).code, 0);
    fs.rmSync(path.join(root, '.git'), { recursive: true });
    res = run(root, '--check');
    assert.equal(res.code, 0, res.out);
  });

  test('una ruta --root inexistente: sync no hace nada, --check falla', () => {
    const missing = path.join(makeRepo({ git: false }), 'no-existe');
    assert.equal(run(missing).code, 0);
    assert.equal(run(missing, '--check').code, 1);
    assert.ok(!fs.existsSync(missing));
  });

  test('.git como archivo (worktree) cuenta como repo', () => {
    const root = makeRepo({ git: false });
    write(root, '.git', 'gitdir: ../main/.git/worktrees/x\n');
    addSkill(root, 'alpha');
    assert.equal(run(root).code, 0);
    assert.ok(fs.existsSync(dest(root, 'alpha/SKILL.md')));
    assert.equal(run(root, '--check').code, 0);
  });
});

describe('argumentos', () => {
  test('argumento desconocido sale con 2', () => {
    const res = run(makeRepo(), '--nope');
    assert.equal(res.code, 2);
    assert.match(res.stderr, /argumento desconocido/);
  });
});

describe('parseFrontmatter', () => {
  test('escalares planos y entre comillas', () => {
    const { data } = parseFrontmatter(
      "---\nname: demo\ndescription: 'It''s here' # comentario\nversion: \"1.0\\n\"\nlicense: MIT # x\n---\n",
    );
    assert.equal(data.name, 'demo');
    assert.equal(data.description, "It's here");
    assert.equal(data.version, '1.0\n');
    assert.equal(data.license, 'MIT');
  });

  test('bloques plegados y literales', () => {
    const { data } = parseFrontmatter(
      '---\nname: demo\ndescription: >-\n  Linea uno\n  sigue aqui.\n\n  Parrafo dos.\n' +
        'notes: |\n  a\n    b\n  c\n\nkeep: |+\n  x\n\n---\n',
    );
    assert.equal(data.description, 'Linea uno sigue aqui.\nParrafo dos.');
    assert.equal(data.notes, 'a\n  b\nc\n');
    assert.equal(data.keep, 'x\n\n');
  });

  test('escalar plano multilinea y valores anidados', () => {
    const { data } = parseFrontmatter(
      '---\nname: demo\ndescription:\n  primera\n  segunda\nmetadata:\n  owner: x\ntools:\n  - Read\n---\n',
    );
    assert.equal(data.description, 'primera segunda');
    assert.deepEqual(data.metadata, { nested: true });
    assert.deepEqual(data.tools, { nested: true });
  });

  test('BOM y CRLF', () => {
    const { data } = parseFrontmatter('\uFEFF---\r\nname: demo\r\ndescription: hola\r\n---\r\n');
    assert.equal(data.name, 'demo');
    assert.equal(data.description, 'hola');
  });

  test('errores claros', () => {
    assert.throws(() => parseFrontmatter('hola'), /primera linea/);
    assert.throws(() => parseFrontmatter('---\nname: a\nname: b\n---\n'), /duplicada/);
    assert.throws(() => parseFrontmatter('---\ndescription: usa: esto\n---\n'), /": "/);
    assert.throws(() => parseFrontmatter('---\ndescription: "sin cerrar\n---\n'), /sin cerrar/);
    assert.throws(() => parseFrontmatter('---\nsolo texto\n---\n'), /clave: valor/);
  });

  test('normalizeEol solo toca CRLF en texto', () => {
    assert.equal(normalizeEol(Buffer.from('a\r\nb\rc\n')).toString(), 'a\nb\rc\n');
    const bin = Buffer.from([0, 13, 10]);
    assert.equal(normalizeEol(bin), bin);
  });

  test('comillas: claves y valores, ": " dentro de comillas, escapes', () => {
    const { data } = parseFrontmatter(
      '---\n"name": \'demo\'\n\'description\': "Usa esto: cuando \\x41 y \\U0001F600"\n' +
        "multi: 'linea uno\n  linea dos'\n---\n",
    );
    assert.equal(data.name, 'demo');
    assert.equal(data.description, `Usa esto: cuando A y ${String.fromCodePoint(0x1f600)}`);
    assert.equal(data.multi, 'linea uno linea dos');
  });

  test('null sin comillas es nulo; entre comillas es texto', () => {
    const { data } = parseFrontmatter('---\na: ~\nb: null\nc: "null"\nd: >-\n---\n');
    assert.equal(data.a, null);
    assert.equal(data.b, null);
    assert.equal(data.c, 'null');
    assert.equal(data.d, '');
  });

  test('indicadores YAML al inicio de un valor sin comillas son error', () => {
    for (const v of ['> texto', '| texto', '- item', '? x', '%x', ']x', '}x', ',x', '@x', '`x']) {
      assert.throws(() => parseFrontmatter(`---\ndescription: ${v}\n---\n`), /no puede empezar/, v);
    }
    // Pero dentro del texto son validos.
    assert.equal(parseFrontmatter('---\ndescription: a > b - c | d\n---\n').data.description, 'a > b - c | d');
  });

  test('mapa anidado con clave entre comillas', () => {
    const { data } = parseFrontmatter('---\nname: x\nmetadata:\n  "owner": yo\n---\n');
    assert.deepEqual(data.metadata, { nested: true });
  });
});

// ---------------------------------------------------------------------------
// Casos adversariales (revision)
// ---------------------------------------------------------------------------

const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

/** Crea un junction (Windows) o symlink de carpeta; si no se puede, omite la prueba. */
function link(t, target, linkPath) {
  try {
    fs.symlinkSync(target, linkPath, 'junction');
    return true;
  } catch {
    t.skip('el sistema no permite crear enlaces');
    return false;
  }
}

/** Carpeta externa con un archivo que nunca debe desaparecer. */
function precious() {
  const dir = makeRepo({ git: false });
  write(dir, 'precioso.txt', 'no me borres\n');
  return dir;
}
const intact = (dir) => fs.readFileSync(path.join(dir, 'precioso.txt'), 'utf8') === 'no me borres\n';

describe('raiz y argumentos', () => {
  test('la raiz sale de la ubicacion del script, no de process.cwd()', () => {
    const repo = makeRepo();
    const copy = path.join(repo, '.orchestrator', 'scripts', 'sync-skills.mjs');
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.copyFileSync(SCRIPT, copy);
    addSkill(repo, 'alpha');
    const other = makeRepo();
    addSkill(other, 'beta');

    const res = spawnSync(process.execPath, [copy], { cwd: other, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.ok(fs.existsSync(dest(repo, 'alpha/SKILL.md')));
    assert.ok(!fs.existsSync(path.join(other, '.claude')), 'no toca el directorio actual');
    const chk = spawnSync(process.execPath, [copy, '--check'], { cwd: other, encoding: 'utf8' });
    assert.equal(chk.status, 0, chk.stdout + chk.stderr);
  });

  test('--root=<ruta> funciona; --root sin valor o seguido de otra opcion sale con 2', () => {
    const root = makeRepo();
    addSkill(root, 'alpha');
    const res = spawnSync(process.execPath, [SCRIPT, `--root=${root}`], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    assert.ok(fs.existsSync(dest(root, 'alpha/SKILL.md')));
    for (const args of [['--root'], ['--root='], ['--root', '--check']]) {
      const bad = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
      assert.equal(bad.status, 2, args.join(' '));
      assert.match(bad.stderr, /--root requiere una ruta/);
    }
  });
});

describe('enlaces y junctions', () => {
  test('un junction dentro de una skill fuente es un error y no se escribe nada', (t) => {
    const root = makeRepo();
    addSkill(root, 'alpha');
    const outside = precious();
    if (!link(t, outside, path.join(root, '.agents', 'skills', 'alpha', 'references'))) return;
    const res = run(root);
    assert.equal(res.code, 1, res.out);
    assert.match(res.stderr, /"references" es un enlace simbolico o junction/);
    assert.ok(!fs.existsSync(path.join(root, '.claude')));
    assert.ok(intact(outside));
  });

  test('un junction como skill de primer nivel en la fuente se ignora con aviso', (t) => {
    const root = makeRepo();
    addSkill(root, 'alpha');
    const outside = makeRepo({ git: false });
    write(outside, 'SKILL.md', skillMd('enlazada'));
    if (!link(t, outside, path.join(root, '.agents', 'skills', 'enlazada'))) return;
    const res = run(root);
    assert.equal(res.code, 0, res.out);
    assert.match(res.stderr, /se ignora \.agents\/skills\/enlazada: es un enlace/);
    assert.deepEqual(Object.keys(readLock(root).skills), ['alpha']);
  });

  test('un junction dentro de la skill espejada se elimina sin seguirlo', (t) => {
    const root = makeRepo();
    addSkill(root, 'alpha', { 'references/r.md': 'r\n' });
    assert.equal(run(root).code, 0);
    const outside = precious();
    fs.rmSync(dest(root, 'alpha/references'), { recursive: true });
    if (!link(t, outside, dest(root, 'alpha/references'))) return;

    const chk = run(root, '--check');
    assert.equal(chk.code, 1);
    assert.match(chk.stderr, /no es un archivo regular: \.claude\/skills\/alpha\/references/);
    assert.ok(intact(outside));

    const res = run(root);
    assert.equal(res.code, 0, res.out);
    assert.ok(intact(outside), 'no borra el destino del enlace');
    assert.deepEqual(fs.readdirSync(outside), ['precioso.txt']);
    assert.ok(!fs.lstatSync(dest(root, 'alpha/references')).isSymbolicLink());
    assert.equal(fs.readFileSync(dest(root, 'alpha/references/r.md'), 'utf8'), 'r\n');
    assert.equal(run(root, '--check').code, 0);
  });

  test('una skill espejada que es un junction se reemplaza por una carpeta real', (t) => {
    const root = makeRepo();
    addSkill(root, 'alpha');
    const outside = precious();
    fs.mkdirSync(dest(root), { recursive: true });
    if (!link(t, outside, dest(root, 'alpha'))) return;
    assert.match(run(root, '--check').stderr, /skill faltante: \.claude\/skills\/alpha/);
    const res = run(root);
    assert.equal(res.code, 0, res.out);
    assert.ok(intact(outside));
    assert.deepEqual(fs.readdirSync(outside), ['precioso.txt']);
    assert.ok(!fs.lstatSync(dest(root, 'alpha')).isSymbolicLink());
    assert.equal(run(root, '--check').code, 0);
  });

  test('una skill obsoleta que es un junction se borra sin seguirlo', (t) => {
    const root = makeRepo();
    addSkill(root, 'alpha');
    addSkill(root, 'beta');
    assert.equal(run(root).code, 0);
    const outside = precious();
    write(outside, 'SKILL.md', skillMd('beta'));
    fs.rmSync(dest(root, 'beta'), { recursive: true });
    if (!link(t, outside, dest(root, 'beta'))) return;
    fs.rmSync(path.join(root, '.agents', 'skills', 'beta'), { recursive: true });
    const res = run(root);
    assert.equal(res.code, 0, res.out);
    assert.ok(!fs.existsSync(dest(root, 'beta')));
    assert.ok(intact(outside));
  });

  test('un junction desconocido en .claude/skills se conserva con aviso', (t) => {
    const root = makeRepo();
    addSkill(root, 'alpha');
    const outside = precious();
    fs.mkdirSync(dest(root), { recursive: true });
    if (!link(t, outside, dest(root, 'ajeno'))) return;
    const res = run(root);
    assert.equal(res.code, 0, res.out);
    assert.match(res.stderr, /se conserva \.claude\/skills\/ajeno/);
    assert.ok(fs.lstatSync(dest(root, 'ajeno')).isSymbolicLink());
    assert.ok(intact(outside));
  });

  test('si .claude es un enlace se niega en ambos modos', (t) => {
    const root = makeRepo();
    addSkill(root, 'alpha');
    const outside = precious();
    if (!link(t, outside, path.join(root, '.claude'))) return;
    for (const args of [[], ['--check']]) {
      const res = run(root, ...args);
      assert.equal(res.code, 1, res.out);
      assert.match(res.stderr, /\.claude es un enlace simbolico o junction/);
    }
    assert.deepEqual(fs.readdirSync(outside), ['precioso.txt']);
  });

  test('fuente enlazada al propio espejo: error y no borra nada', (t) => {
    const root = makeRepo();
    addSkill(root, 'alpha');
    assert.equal(run(root).code, 0);
    const before = snapshot(dest(root));
    fs.rmSync(path.join(root, '.agents', 'skills'), { recursive: true });
    if (!link(t, dest(root), path.join(root, '.agents', 'skills'))) return;
    for (const args of [[], ['--check']]) {
      const res = run(root, ...args);
      assert.equal(res.code, 1, res.out);
      assert.match(res.stderr, /misma carpeta/);
    }
    assert.deepEqual(snapshot(dest(root)), before);
  });

  test('un lock manipulado con ".." no borra fuera de .claude/skills', () => {
    const root = makeRepo();
    addSkill(root, 'alpha');
    write(root, 'fuera/SKILL.md', skillMd('fuera'));
    write(root, '.claude/keep.txt', 'k\n');
    const evil = { version: 1, source: '.agents/skills', skills: { '..': {}, '../..': {}, '../../fuera': {}, '': {} } };
    write(root, '.claude/skills/.skills-lock.json', JSON.stringify(evil));
    const res = run(root);
    assert.equal(res.code, 0, res.out);
    assert.ok(fs.existsSync(path.join(root, 'fuera', 'SKILL.md')));
    assert.ok(fs.existsSync(path.join(root, '.claude', 'keep.txt')));
    assert.ok(fs.existsSync(path.join(root, '.agents', 'skills', 'alpha', 'SKILL.md')));
    assert.equal(run(root, '--check').code, 0);
  });
});

describe('solo lectura y permisos', () => {
  test('sobrescribe y borra archivos de solo lectura del espejo, y el lock', () => {
    const root = makeRepo();
    addSkill(root, 'alpha', { 'references/r.md': 'v1\n', 'references/viejo.md': 'x\n' });
    assert.equal(run(root).code, 0);
    for (const rel of ['alpha/references/r.md', 'alpha/references/viejo.md', '.skills-lock.json']) {
      fs.chmodSync(dest(root, rel), 0o444);
    }
    write(root, '.agents/skills/alpha/references/r.md', 'v2\n');
    fs.rmSync(path.join(root, '.agents/skills/alpha/references/viejo.md'));
    const res = run(root);
    assert.equal(res.code, 0, res.out);
    assert.equal(fs.readFileSync(dest(root, 'alpha/references/r.md'), 'utf8'), 'v2\n');
    assert.ok(!fs.existsSync(dest(root, 'alpha/references/viejo.md')));
    assert.equal(readLock(root).skills.alpha['references/r.md'], sha('v2\n'));
    assert.equal(run(root, '--check').code, 0);
  });

  test('borra una skill obsoleta con archivos de solo lectura', () => {
    const root = makeRepo();
    addSkill(root, 'alpha');
    addSkill(root, 'beta', { 'references/r.md': 'r\n' });
    assert.equal(run(root).code, 0);
    fs.chmodSync(dest(root, 'beta/SKILL.md'), 0o444);
    fs.chmodSync(dest(root, 'beta/references/r.md'), 0o444);
    fs.rmSync(path.join(root, '.agents/skills/beta'), { recursive: true });
    const res = run(root);
    assert.equal(res.code, 0, res.out);
    assert.ok(!fs.existsSync(dest(root, 'beta')));
  });

  test('una fuente de solo lectura produce un espejo escribible', () => {
    const root = makeRepo();
    addSkill(root, 'alpha', { 'references/r.md': 'r\n' });
    fs.chmodSync(path.join(root, '.agents/skills/alpha/references/r.md'), 0o444);
    assert.equal(run(root).code, 0);
    fs.accessSync(dest(root, 'alpha/references/r.md'), fs.constants.W_OK);
    assert.equal(run(root).code, 0, 'segunda pasada sin errores');
    fs.chmodSync(path.join(root, '.agents/skills/alpha/references/r.md'), 0o644);
  });

  test('POSIX: copia el bit de ejecucion de la fuente', { skip: process.platform === 'win32' }, () => {
    const root = makeRepo();
    addSkill(root, 'alpha', { 'scripts/run.sh': '#!/bin/sh\necho hi\n', 'references/r.md': 'r\n' });
    fs.chmodSync(path.join(root, '.agents/skills/alpha/scripts/run.sh'), 0o755);
    assert.equal(run(root).code, 0);
    assert.ok(fs.statSync(dest(root, 'alpha/scripts/run.sh')).mode & 0o100);
    assert.equal(fs.statSync(dest(root, 'alpha/references/r.md')).mode & 0o111, 0);
    fs.chmodSync(path.join(root, '.agents/skills/alpha/scripts/run.sh'), 0o644);
    assert.equal(run(root).code, 0);
    assert.equal(fs.statSync(dest(root, 'alpha/scripts/run.sh')).mode & 0o111, 0);
  });
});

describe('carpetas vacias y marcadores', () => {
  test('una skill vacia o con solo .gitkeep se ignora con aviso (no rompe npm install)', () => {
    const root = makeRepo();
    addSkill(root, 'alpha');
    fs.mkdirSync(path.join(root, '.agents/skills/vacia'), { recursive: true });
    write(root, '.agents/skills/marcador/.gitkeep', '');
    write(root, '.agents/skills/basura/sub/Thumbs.db', 'x');
    const res = run(root);
    assert.equal(res.code, 0, res.out);
    for (const n of ['vacia', 'marcador', 'basura']) {
      assert.match(res.stderr, new RegExp(`se ignora \\.agents/skills/${n}: carpeta sin archivos`));
      assert.ok(!fs.existsSync(dest(root, n)));
    }
    assert.deepEqual(Object.keys(readLock(root).skills), ['alpha']);
    assert.equal(run(root, '--check').code, 0);
  });

  test('una skill que se vacia elimina su espejo', () => {
    const root = makeRepo();
    addSkill(root, 'alpha');
    addSkill(root, 'beta');
    assert.equal(run(root).code, 0);
    fs.rmSync(path.join(root, '.agents/skills/beta/SKILL.md'));
    write(root, '.agents/skills/beta/.gitkeep', '');
    const res = run(root);
    assert.equal(res.code, 0, res.out);
    assert.ok(!fs.existsSync(dest(root, 'beta')));
  });

  test('.gitkeep no se copia ni entra en el lock; subcarpetas vacias no se crean', () => {
    const root = makeRepo();
    addSkill(root, 'alpha', { '.gitkeep': '', 'references/.gitkeep': '' });
    fs.mkdirSync(path.join(root, '.agents/skills/alpha/assets/vacia'), { recursive: true });
    assert.equal(run(root).code, 0);
    assert.deepEqual(fs.readdirSync(dest(root, 'alpha')), ['SKILL.md']);
    assert.deepEqual(readLock(root).skills.alpha, { 'SKILL.md': sha(skillMd('alpha')) });
    // Un .gitkeep o una carpeta vacia en el espejo no cuentan como diferencia.
    write(root, '.claude/skills/alpha/.gitkeep', '');
    fs.mkdirSync(dest(root, 'alpha/vacia'));
    assert.equal(run(root, '--check').code, 0);
    assert.equal(run(root).code, 0);
    assert.deepEqual(fs.readdirSync(dest(root, 'alpha')), ['SKILL.md']);
  });
});

describe('BOM y frontmatter en SKILL.md', () => {
  test('SKILL.md con BOM y CRLF: se acepta con aviso y se copia byte a byte (sin CR)', () => {
    const root = makeRepo();
    const text = '---\r\nname: alpha\r\ndescription: con BOM\r\n---\r\n# A\r\n';
    write(root, '.agents/skills/alpha/SKILL.md', Buffer.concat([BOM, Buffer.from(text)]));
    const res = run(root);
    assert.equal(res.code, 0, res.out);
    assert.match(res.stderr, /alpha: SKILL\.md empieza con BOM UTF-8/);
    const expected = Buffer.concat([BOM, Buffer.from(text.replace(/\r\n/g, '\n'))]);
    assert.ok(fs.readFileSync(dest(root, 'alpha/SKILL.md')).equals(expected));
    assert.equal(readLock(root).skills.alpha['SKILL.md'], sha(expected));
    assert.equal(run(root, '--check').code, 0);
  });

  const valid = {
    'name entre comillas dobles': '---\nname: "alpha"\ndescription: "Usa: esto"\n---\n',
    'name entre comillas simples': "---\nname: 'alpha'\ndescription: 'It''s: ok'\n---\n",
    'description con >-': '---\nname: alpha\ndescription: >-\n  Linea uno\n  linea dos.\n---\n',
    'description con |': '---\nname: alpha\ndescription: |\n  Literal\n---\n',
    'claves entre comillas': '---\n"name": alpha\n\'description\': algo\n---\n',
  };
  for (const [label, content] of Object.entries(valid)) {
    test(`valido: ${label}`, () => {
      const root = makeRepo();
      write(root, '.agents/skills/alpha/SKILL.md', content);
      const res = run(root);
      assert.equal(res.code, 0, res.out);
      assert.equal(fs.readFileSync(dest(root, 'alpha/SKILL.md'), 'utf8'), content);
    });
  }

  const invalid = {
    'description >- vacia': ['---\nname: alpha\ndescription: >-\n---\n', /description" vacia/],
    'description null': ['---\nname: alpha\ndescription: null\n---\n', /description" vacia/],
    'description ~': ['---\nname: alpha\ndescription: ~\n---\n', /description" vacia/],
    'name ~': ['---\nname: ~\ndescription: x\n---\n', /no declara "name"/],
    'description "> texto"': ['---\nname: alpha\ndescription: > texto\n---\n', /no puede empezar/],
    'description como lista': ['---\nname: alpha\ndescription:\n  - a\n---\n', /no es un texto/],
    'texto tras la comilla': ['---\nname: alpha\ndescription: "a" b\n---\n', /despues de la comilla/],
    'name con comillas distinto': ['---\nname: "Alpha"\ndescription: x\n---\n', /declara name "Alpha"/],
  };
  for (const [label, [content, pattern]] of Object.entries(invalid)) {
    test(`invalido: ${label}`, () => {
      const root = makeRepo();
      write(root, '.agents/skills/alpha/SKILL.md', content);
      const res = run(root);
      assert.equal(res.code, 1, res.out);
      assert.match(res.stderr, pattern);
      assert.ok(!fs.existsSync(path.join(root, '.claude')));
    });
  }
});

describe('nombres raros', () => {
  test('skillNameProblem', () => {
    for (const ok of ['a', 'mi-skill', 'abc123', 'a'.repeat(64)]) assert.equal(skillNameProblem(ok), null, ok);
    for (const bad of ['Alpha', 'mi_skill', 'mi skill', '-a', 'a-', 'a--b', 'con', 'nul', 'com1', 'a'.repeat(65)]) {
      assert.notEqual(skillNameProblem(bad), null, bad);
    }
  });

  test('portabilityProblem', () => {
    for (const ok of ['SKILL.md', 'mi archivo.md', '.hidden', 'a.b.c', 'console.md', 'nulo.txt']) {
      assert.equal(portabilityProblem(ok), null, ok);
    }
    const bad = ['a<b', 'a>b', 'a:b', 'a"b', 'a|b', 'a?b', 'a*b', 'a\\b', 'fin.', 'fin ', 'NUL', 'nul.txt', 'COM1.md',
      'LPT9', `gu${String.fromCharCode(0xed)}a.md`, 'tab\tx', '..', '.', ''];
    for (const b of bad) assert.notEqual(portabilityProblem(b), null, JSON.stringify(b));
  });

  test('carpeta de skill con mayusculas, espacios o guion bajo: error', () => {
    for (const name of ['Alpha', 'mi skill', 'mi_skill']) {
      const root = makeRepo();
      write(root, `.agents/skills/${name}/SKILL.md`, skillMd(name));
      const res = run(root);
      assert.equal(res.code, 1, res.out);
      assert.match(res.stderr, /nombre de skill invalido/);
      assert.ok(!fs.existsSync(path.join(root, '.claude')));
    }
  });

  test('archivo con nombre no ASCII dentro de una skill: error', () => {
    const root = makeRepo();
    addSkill(root, 'alpha', { [`references/gu${String.fromCharCode(0xed)}a.md`]: 'x\n' });
    const res = run(root);
    assert.equal(res.code, 1, res.out);
    assert.match(res.stderr, /fuera de ASCII/);
  });

  test('carpetas que solo difieren en mayusculas dentro de una skill: error', (t) => {
    const root = makeRepo();
    addSkill(root, 'alpha', { 'References/a.md': 'a\n' });
    const lower = path.join(root, '.agents/skills/alpha/references');
    if (fs.existsSync(lower)) {
      t.skip('sistema de archivos sin distincion de mayusculas');
      return;
    }
    write(root, '.agents/skills/alpha/references/b.md', 'b\n');
    const res = run(root);
    assert.equal(res.code, 1, res.out);
    assert.match(res.stderr, /"References" y "references" solo difieren en mayusculas/);
  });

  test('una carpeta del espejo que solo difiere en mayusculas se reemplaza en una pasada', () => {
    const root = makeRepo();
    addSkill(root, 'alpha');
    write(root, '.claude/skills/Alpha/README.md', 'resto viejo\n');
    const res = run(root);
    assert.equal(res.code, 0, res.out);
    assert.ok(fs.readdirSync(dest(root)).includes('alpha'));
    assert.ok(!fs.readdirSync(dest(root)).includes('Alpha'));
    assert.deepEqual(fs.readdirSync(dest(root, 'alpha')), ['SKILL.md']);
    assert.equal(run(root, '--check').code, 0);
  });

  test('archivo del espejo con otra capitalizacion: --check lo detecta y sync lo corrige', () => {
    const root = makeRepo();
    addSkill(root, 'alpha', { 'references/guia.md': 'g\n' });
    assert.equal(run(root).code, 0);
    fs.rmSync(dest(root, 'alpha/references'), { recursive: true });
    write(root, '.claude/skills/alpha/References/Guia.md', 'g\n');
    const chk = run(root, '--check');
    assert.equal(chk.code, 1);
    assert.match(chk.stderr, /archivo faltante: \.claude\/skills\/alpha\/references\/guia\.md/);
    assert.equal(run(root).code, 0);
    assert.deepEqual(fs.readdirSync(dest(root, 'alpha')).sort(), ['SKILL.md', 'references']);
    assert.deepEqual(fs.readdirSync(dest(root, 'alpha/references')), ['guia.md']);
    assert.equal(run(root, '--check').code, 0);
  });
});

describe('determinismo', () => {
  test('el lock no depende del orden de creacion ni de las fechas', () => {
    const a = makeRepo();
    const b = makeRepo();
    const files = { 'references/z.md': 'z\n', 'references/a.md': 'a\n', 'assets/B.txt': 'B\n', 'assets/a.txt': 'a\n' };
    addSkill(a, 'zeta', files);
    addSkill(a, 'alpha');
    addSkill(b, 'alpha');
    addSkill(b, 'zeta', Object.fromEntries(Object.entries(files).reverse()));
    const old = new Date('2001-01-01T00:00:00Z');
    fs.utimesSync(path.join(b, '.agents/skills/zeta/SKILL.md'), old, old);
    assert.equal(run(a).code, 0);
    assert.equal(run(b).code, 0);
    const la = fs.readFileSync(dest(a, '.skills-lock.json'), 'utf8');
    assert.equal(la, fs.readFileSync(dest(b, '.skills-lock.json'), 'utf8'));
    assert.ok(!la.includes('\\\\'), 'sin separadores de Windows');
    assert.deepEqual(Object.keys(JSON.parse(la).skills.zeta), [
      'SKILL.md', 'assets/B.txt', 'assets/a.txt', 'references/a.md', 'references/z.md',
    ]);
  });

  test('--check informa las diferencias en orden estable', () => {
    const root = makeRepo();
    addSkill(root, 'alpha');
    assert.equal(run(root).code, 0);
    for (const n of ['z.md', 'm.md', 'a.md']) write(root, `.claude/skills/alpha/extra/${n}`, 'x\n');
    const lines = run(root, '--check').stderr.split('\n').filter((l) => l.includes('archivo sobrante'));
    assert.deepEqual(lines.map((l) => l.trim()), [
      '- archivo sobrante: .claude/skills/alpha/extra/a.md',
      '- archivo sobrante: .claude/skills/alpha/extra/m.md',
      '- archivo sobrante: .claude/skills/alpha/extra/z.md',
    ]);
  });

  test('--check nunca escribe en el repo (ni con diferencias ni con skills invalidas)', () => {
    const root = makeRepo();
    addSkill(root, 'alpha');
    addSkill(root, 'beta');
    assert.equal(run(root).code, 0);
    write(root, '.claude/skills/alpha/SKILL.md', 'editado\n');
    fs.rmSync(dest(root, '.skills-lock.json'));
    fs.chmodSync(dest(root, 'beta/SKILL.md'), 0o444);
    const before = snapshot(root);
    assert.equal(run(root, '--check').code, 1);
    assert.deepEqual(snapshot(root), before);

    write(root, '.agents/skills/mala/SKILL.md', 'sin frontmatter\n');
    const before2 = snapshot(root);
    assert.equal(run(root, '--check').code, 1);
    assert.deepEqual(snapshot(root), before2);
  });
});
