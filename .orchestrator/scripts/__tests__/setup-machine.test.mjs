// Pruebas de setup-machine.mjs (F0-010): idempotencia real, archivos de
// entorno que nunca se sobrescriben, --import-env sin imprimir valores,
// fusión del mcp_config.json global y requisitos bloqueantes.
// Repos SHA-256 temporales con remoto bare local; carpeta personal temporal.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { setupMachine, parseArgs } from '../setup-machine.mjs';
import { cleanupTemps, git, makeRepos } from './git-state-fixture.test.mjs';
import { SETUP, fakeHome, homeEnv, machineSnapshot, put, runScript } from './setup-fixture.test.mjs';

after(cleanupTemps);

const EXAMPLE = [
  '# Ejemplo de prueba: solo nombres.',
  'APP_URL=',
  'DEMO_KEY=',
  'OTHER_VALUE=',
  'QUOTED_VALUE=""',
  '',
].join('\n');

function repo({ config = {}, state = true } = {}) {
  const { roots, remote } = makeRepos({ clones: 1, config, state });
  const root = roots[0];
  put(root, '.env.example', EXAMPLE);
  return { root, remote };
}

function setup(root, home, args = [], extraEnv = {}) {
  return runScript(SETUP, ['--root', root, '--ci', ...args], { env: homeEnv(home, extraEnv) });
}

const fakeValue = () => `valor-falso-${randomBytes(6).toString('hex')}`;

describe('idempotencia', () => {
  test('la segunda ejecución no cambia nada (archivos, git config, refs y HOME)', () => {
    const { root } = repo({ config: { antigravity: { mcp_scope: 'global' } } });
    const home = fakeHome();
    put(home, '.gemini/config/mcp_config.json', JSON.stringify({ mcpServers: { otro: { command: 'x', args: ['y'] } } }, null, 2) + '\n');
    git(root, 'remote', 'set-head', 'origin', '-d'); // para que el primer paso tenga algo que hacer

    const r1 = setup(root, home);
    assert.equal(r1.code, 0, r1.out + r1.err);
    assert.match(r1.out, /git config: CAMBIADO — core\.hooksPath = \.githooks/);
    assert.match(r1.out, /origin\/HEAD: CAMBIADO/);
    assert.match(r1.out, /Tablero \(ops\/state\): CAMBIADO/);
    assert.match(r1.out, /\.env\.local y \.dev\.vars: CAMBIADO/);
    assert.match(r1.out, /agent-bus en Antigravity: CAMBIADO/);
    assert.match(r1.out, /Resultado: OK/);
    assert.equal(git(root, 'config', '--local', '--get', 'core.hooksPath'), '.githooks');
    assert.equal(git(root, 'config', '--local', '--get', 'core.autocrlf'), 'false');
    assert.equal(git(root, 'symbolic-ref', 'refs/remotes/origin/HEAD'), 'refs/remotes/origin/develop');

    const before = machineSnapshot(root, home);
    const r2 = setup(root, home);
    assert.equal(r2.code, 0, r2.out + r2.err);
    const after2 = machineSnapshot(root, home);
    assert.deepEqual(after2, before, 'la segunda ejecución no cambia ni un byte');
    assert.doesNotMatch(r2.out, /CAMBIADO/);
    for (const step of ['git config', 'origin/HEAD', 'Identidad de la máquina', 'Tablero (ops/state)', 'Espejo de skills', '.env.local y .dev.vars', 'agent-bus en Antigravity']) {
      assert.ok(r2.out.includes(`- ${step}: sin cambios`), `paso "${step}" informa sin cambios:\n${r2.out}`);
    }
    assert.match(r2.out, /setup:machine completado: sin cambios\./);
  });

  test('ámbito workspace (por defecto): no toca la configuración global', () => {
    const { root } = repo();
    const home = fakeHome();
    const r = setup(root, home);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /agent-bus en Antigravity: sin cambios — ámbito "workspace"/);
    assert.equal(existsSync(join(home, '.gemini')), false);
  });

  test('sin ops/state en el remoto: aviso con la orden de inicio, sin fallo', () => {
    const { root } = repo({ state: false });
    const home = fakeHome();
    const r = setup(root, home);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /Tablero \(ops\/state\): AVISO — ops\/state no existe todavía en el remoto: créalo una vez con "npm run bus:init"/);
  });
});

describe('archivos de entorno', () => {
  test('crea .env.local y .dev.vars desde .env.example y nunca sobrescribe un .env.local existente', () => {
    const { root } = repo();
    const home = fakeHome();
    const mine = `APP_URL=${fakeValue()}\nMI_PROPIA=1\n`;
    put(root, '.env.local', mine);
    const r = setup(root, home);
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(readFileSync(join(root, '.env.local'), 'utf8'), mine, '.env.local intacto');
    assert.equal(readFileSync(join(root, '.dev.vars'), 'utf8'), EXAMPLE, '.dev.vars creado como copia de .env.example');
    assert.match(r.out, /creados desde \.env\.example: \.dev\.vars \(ya existían: \.env\.local\)/);
    if (process.platform !== 'win32') assert.equal(statSync(join(root, '.dev.vars')).mode & 0o777, 0o600);
  });

  test('--import-env rellena solo claves vacías de .env.example y nunca imprime valores', () => {
    const { root } = repo();
    const home = fakeHome();
    const local = fakeValue();
    put(root, '.env.local', `# mío\nAPP_URL=${local}\nDEMO_KEY=\r\nQUOTED_VALUE=""\n`);
    const v = { app: fakeValue(), demo: fakeValue(), other: fakeValue(), quoted: fakeValue(), extra: fakeValue() };
    const imp = put(home, 'export.env', [
      `APP_URL=${v.app}`,
      `export DEMO_KEY="${v.demo}"`,
      `OTHER_VALUE=${v.other} # comentario`,
      `QUOTED_VALUE='${v.quoted}'`,
      `NO_EN_EJEMPLO=${v.extra}`,
      '',
    ].join('\n'));
    const r = setup(root, home, ['--import-env', imp]);
    assert.equal(r.code, 0, r.out + r.err);
    for (const val of Object.values(v)) {
      assert.ok(!r.out.includes(val) && !r.err.includes(val), 'ningún valor aparece en la salida');
    }
    assert.ok(!r.out.includes(local));
    const envLocal = readFileSync(join(root, '.env.local'), 'utf8');
    assert.ok(envLocal.includes(`APP_URL=${local}`), 'el valor local no vacío se conserva');
    assert.ok(!envLocal.includes(v.app));
    assert.ok(envLocal.includes(`DEMO_KEY="${v.demo}"`), 'valor vacío rellenado tal cual (con sus comillas)');
    assert.ok(envLocal.includes(`QUOTED_VALUE='${v.quoted}'`), '"" cuenta como vacío');
    assert.ok(envLocal.includes(`OTHER_VALUE=${v.other}`), 'clave que faltaba: se añade');
    assert.ok(!envLocal.includes('comentario'), 'sin el comentario final');
    assert.ok(!envLocal.includes('NO_EN_EJEMPLO'), 'claves ajenas a .env.example se ignoran');
    assert.match(r.out, /Importar variables: CAMBIADO — .*\.env\.local: 3 claves \(DEMO_KEY, OTHER_VALUE, QUOTED_VALUE\)/);
    assert.match(r.out, /1 claves del archivo no están en \.env\.example y se ignoran/);
    const devVars = readFileSync(join(root, '.dev.vars'), 'utf8');
    assert.ok(devVars.includes(`APP_URL=${v.app}`), '.dev.vars nuevo: todas las claves vacías rellenadas');

    // Segunda vez: nada que rellenar, nada cambia.
    const snap = machineSnapshot(root, home);
    const r2 = setup(root, home, ['--import-env', imp]);
    assert.equal(r2.code, 0, r2.out + r2.err);
    assert.match(r2.out, /Importar variables: sin cambios/);
    assert.deepEqual(machineSnapshot(root, home), snap);
  });

  test('--import-env con un archivo inexistente: error del paso sin valores y código 1', () => {
    const { root } = repo();
    const home = fakeHome();
    const r = setup(root, home, ['--import-env', join(home, 'no-existe.env')]);
    assert.equal(r.code, 1);
    assert.match(r.out, /Importar variables: ERROR — --import-env: No existe el archivo a importar/);
  });
});

describe('mcp_config.json global (mcp_scope = "global")', () => {
  const cfg = { antigravity: { mcp_scope: 'global' } };

  test('fusiona agent-bus conservando los demás servidores y claves; .bak solo si cambia', () => {
    const { root } = repo({ config: cfg });
    const home = fakeHome();
    const original = {
      mcpServers: {
        otro: { command: 'otro-servidor', args: ['--x'], env: { A: '1' } },
        remoto: { url: 'https://example.invalid/mcp' },
        'agent-bus': { command: 'viejo', args: ['ruta-vieja'], disabled: false },
      },
      otraClave: { conservar: true },
    };
    const file = put(home, '.gemini/config/mcp_config.json', JSON.stringify(original, null, 4));
    const r = setup(root, home);
    assert.equal(r.code, 0, r.out + r.err);
    const data = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(data.mcpServers.otro, original.mcpServers.otro);
    assert.deepEqual(data.mcpServers.remoto, original.mcpServers.remoto);
    assert.deepEqual(data.otraClave, original.otraClave);
    const bus = data.mcpServers['agent-bus'];
    assert.equal(bus.command, 'node');
    assert.equal(bus.disabled, false, 'se conservan las claves propias del bloque');
    assert.equal(bus.args.length, 1);
    assert.ok(bus.args[0].endsWith('/.orchestrator/scripts/agent-bus-mcp.mjs'));
    assert.ok(bus.args[0].toLowerCase().startsWith(root.split('\\').join('/').toLowerCase()), 'ruta absoluta del checkout de esta máquina');
    assert.equal(readFileSync(`${file}.bak`, 'utf8'), JSON.stringify(original, null, 4), '.bak con el original exacto');

    // Sin cambios: ni escritura ni .bak nuevo.
    writeFileSync(`${file}.bak`, 'marca');
    const before = readFileSync(file, 'utf8');
    const r2 = setup(root, home);
    assert.equal(r2.code, 0);
    assert.equal(readFileSync(file, 'utf8'), before);
    assert.equal(readFileSync(`${file}.bak`, 'utf8'), 'marca', 'no se rehace la copia si no cambia');
  });

  test('archivo inexistente o vacío: se crea con agent-bus', () => {
    for (const initial of [null, '', '  \n']) {
      const { root } = repo({ config: cfg });
      const home = fakeHome();
      const file = join(home, '.gemini', 'config', 'mcp_config.json');
      if (initial !== null) put(home, '.gemini/config/mcp_config.json', initial);
      const r = setup(root, home);
      assert.equal(r.code, 0, r.out + r.err);
      const data = JSON.parse(readFileSync(file, 'utf8'));
      assert.deepEqual(Object.keys(data.mcpServers), ['agent-bus']);
      assert.equal(existsSync(`${file}.bak`), initial !== null, 'copia solo si había archivo');
    }
  });

  test('JSON con BOM, comentarios o forma inesperada: no se toca y el paso se aborta con explicación', () => {
    const cases = [
      ['\ufeff{"mcpServers":{}}', /BOM/],
      ['{\n  // comentario\n  "mcpServers": {}\n}', /no es JSON válido/],
      ['{"mcpServers": {"a": {"command": "x"},}}', /no es JSON válido/],
      ['[1, 2]', /no contiene un objeto JSON/],
      ['{"mcpServers": []}', /"mcpServers" no es un objeto/],
    ];
    for (const [content, why] of cases) {
      const { root } = repo({ config: cfg });
      const home = fakeHome();
      const file = put(home, '.gemini/config/mcp_config.json', content);
      const r = setup(root, home);
      assert.equal(r.code, 1, `debe fallar con: ${JSON.stringify(content)}`);
      assert.match(r.out, /agent-bus en Antigravity: ERROR/);
      assert.match(r.out, why);
      assert.equal(readFileSync(file, 'utf8'), content, 'archivo intacto, byte a byte');
      assert.equal(existsSync(`${file}.bak`), false);
      assert.match(r.out, /- \.env\.local y \.dev\.vars: CAMBIADO/, 'los demás pasos se ejecutan igualmente');
    }
  });

  test('modo interactivo: si la persona dice que no, no se toca', async () => {
    const { root } = repo({ config: cfg });
    const home = fakeHome();
    const out = [];
    const res = await setupMachine({
      root,
      home,
      env: homeEnv(home),
      interactive: true,
      ask: async (q) => {
        out.push(q);
        return false;
      },
      stdout: { write: (s) => out.push(s), isTTY: false },
      runDoctorAtEnd: false,
    });
    assert.equal(res.code, 0);
    assert.equal(out.filter((s) => s.includes('¿Registrar agent-bus')).length, 1);
    assert.equal(existsSync(join(home, '.gemini')), false);
    assert.equal(res.steps.find((s) => s.name === 'agent-bus en Antigravity').status, 'warn');
  });
});

describe('requisitos bloqueantes', () => {
  test('Node que no cumple .nvmrc: no se cambia nada y código 1', async () => {
    const { root } = repo();
    put(root, '.nvmrc', '24\n');
    const home = fakeHome();
    const before = machineSnapshot(root, home);
    const out = [];
    const res = await setupMachine({ root, home, env: homeEnv(home), nodeVersion: '22.11.0', stdout: { write: (s) => out.push(s) } });
    assert.equal(res.code, 1);
    assert.match(out.join(''), /Requisitos: ERROR — bloqueante: Node 22\.11\.0 no cumple \.nvmrc \(24\).*No se ha cambiado nada/);
    assert.deepEqual(machineSnapshot(root, home), before);
  });

  test('Git ausente del PATH: bloqueante, sin cambios', async () => {
    const { root } = repo();
    const home = fakeHome();
    const before = machineSnapshot(root, home);
    const out = [];
    const res = await setupMachine({ root, home, env: homeEnv(home, { PATH: join(home, 'vacio') }), stdout: { write: (s) => out.push(s) } });
    assert.equal(res.code, 1);
    assert.match(out.join(''), /Git no está en el PATH/);
    assert.deepEqual(machineSnapshot(root, home), before);
  });
});

test('argumentos', () => {
  assert.deepEqual(parseArgs(['--ci', '--import-env', 'a.env']), { ci: true, importEnv: 'a.env', root: null, home: null, help: false });
  assert.throws(() => parseArgs(['--import-env']), /necesita un valor/);
  assert.throws(() => parseArgs(['--nada']), /desconocida/);
  const r = runScript(SETUP, ['--nada']);
  assert.equal(r.code, 2);
});

describe('librería de archivos de entorno', () => {
  test('parseDotenv: comillas, varias líneas, export, comentarios y BOM', async () => {
    const { parseDotenv, isEmptyValue } = await import('../lib/setup/envfiles.mjs');
    const e = parseDotenv('﻿A=1\nexport B="x # no es comentario"\nC=\'multi\nlínea\'\nD= # solo comentario\nE=""\n#F=2\n');
    assert.deepEqual(e.map((x) => [x.key, x.raw]), [
      ['A', '1'],
      ['B', '"x # no es comentario"'],
      ['C', "'multi\nlínea'"],
      ['D', ''],
      ['E', '""'],
    ]);
    assert.deepEqual([e[2].start, e[2].end], [2, 3]);
    assert.ok(isEmptyValue('') && isEmptyValue('""') && isEmptyValue("''") && !isEmptyValue('0'));
  });

  test('fillEnvFile conserva CRLF, BOM y el resto del archivo; valores de varias líneas', async () => {
    const { fillEnvFile } = await import('../lib/setup/envfiles.mjs');
    const { root } = repo();
    const file = put(root, '.env.local', '﻿# cabecera\r\nA=\r\nB=local\r\n');
    const multi = `"línea1\nlínea2-${randomBytes(3).toString('hex')}"`;
    const r = fillEnvFile(file, ['A', 'B', 'C'], new Map([['A', multi], ['B', 'importado'], ['C', 'nuevo']]));
    assert.deepEqual(r.filled, ['A', 'C']);
    const text = readFileSync(file, 'utf8');
    assert.equal(text, `﻿# cabecera\r\nA=${multi.replace('\n', '\r\n')}\r\nB=local\r\n\r\n# Añadidas por setup:machine --import-env\r\nC=nuevo\r\n`);
    assert.deepEqual(fillEnvFile(file, ['A', 'B', 'C'], new Map([['A', 'otro']])), { filled: [], changed: false }, 'lo ya relleno no se pisa');
  });
});
