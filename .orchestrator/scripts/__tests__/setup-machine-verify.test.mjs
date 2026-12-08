// Verificación adversarial de F0-010r (setup-machine y lib/setup). Cada prueba
// reproduce un fallo encontrado al revisar el red team. Todo ocurre en repos,
// carpetas personales y archivos temporales: nunca la configuración real.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { McpConfigError, globalMcpFile, mergeGlobalMcp } from '../lib/setup/mcp-global.mjs';
import { TIME_FACTOR as F, cleanEnv, cleanupTemps, git, makeRepos, tempDir } from './git-state-fixture.test.mjs';
import { SETUP, fakeHome, homeEnv, put, runScript } from './setup-fixture.test.mjs';

after(cleanupTemps);

const SLOW = { timeout: 180_000 * F };

function checkIgnore(cwd, abs) {
  return spawnSync('git', ['check-ignore', '-q', '--no-index', '--', abs], { cwd, env: cleanEnv() }).status;
}

describe('--import-env con el archivo exportado dentro de un worktree', () => {
  test('ignorado desde el checkout principal (.claude/worktrees/) pero no en su worktree: avisa', SLOW, () => {
    const { roots } = makeRepos({ clones: 1 });
    const root = roots[0];
    put(root, '.env.example', 'APP_URL=\n');
    // Como en el .gitignore real: los worktrees de tickets están ignorados en el checkout principal.
    writeFileSync(join(root, '.git', 'info', 'exclude'), '.claude/worktrees/\n');
    const wt = join(root, '.claude', 'worktrees', 'F0-EXPUESTO-001');
    git(root, 'worktree', 'add', '-q', '-b', 'feat/F0-EXPUESTO-001', wt, 'origin/develop');
    const file = put(wt, 'exportado.env', `APP_URL=falso-${randomBytes(4).toString('hex')}\n`);
    // Premisa: desde el principal parece ignorado; desde su worktree, no (un "git add -A" allí lo publica).
    assert.equal(checkIgnore(root, file), 0, 'desde el checkout principal está ignorado');
    assert.equal(checkIgnore(wt, file), 1, 'en el worktree no está ignorado');

    const r = runScript(SETUP, ['--root', root, '--ci', '--import-env', file], { env: homeEnv(fakeHome()) });
    assert.match(r.out, /Importar variables: AVISO/, r.out);
    assert.match(r.out, /dentro del repo y Git no lo ignora/, r.out);
  });
});

describe('mcp_config.json global que no es JSON estricto', () => {
  // V8 cita un trozo del texto en algunos errores de JSON.parse
  // (Unexpected token ''', ..."TOKEN": 'valor"... is not valid JSON), y este
  // archivo guarda las claves de otros servidores.
  const secretConfig = (secret) => `{\n  "mcpServers": {\n    "otro": { "command": "x", "env": { "OTRO_TOKEN": '${secret}' } }\n  }\n}\n`;

  test('el error no cita ningún trozo del archivo (puede haber claves de otros servidores)', () => {
    const home = fakeHome();
    const secret = `QZ${randomBytes(12).toString('hex')}`;
    const text = secretConfig(secret);
    put(home, '.gemini/config/mcp_config.json', text);
    let err;
    try {
      mergeGlobalMcp({ home, mainRoot: tempDir('vektor-root-') });
    } catch (e) {
      err = e;
    }
    assert.ok(err instanceof McpConfigError, String(err));
    assert.ok(!err.message.includes(secret.slice(0, 6)), `el mensaje cita el valor: ${err.message}`);
    assert.match(err.message, /no es JSON válido/);
    assert.equal(readFileSync(globalMcpFile(home), 'utf8'), text, 'el archivo queda intacto');
  });

  test('setup:machine --ci con ámbito global: ningún trozo del valor llega a la salida', SLOW, () => {
    const { roots } = makeRepos({ clones: 1, config: { antigravity: { mcp_scope: 'global' } } });
    const root = roots[0];
    const home = fakeHome();
    const secret = `QZ${randomBytes(12).toString('hex')}`;
    const text = secretConfig(secret);
    const file = put(home, '.gemini/config/mcp_config.json', text);
    const r = runScript(SETUP, ['--root', root, '--ci'], { env: homeEnv(home) });
    const all = r.out + r.err;
    assert.equal(r.code, 1, all);
    assert.match(r.out, /agent-bus en Antigravity: ERROR/, r.out);
    assert.ok(!all.includes(secret.slice(0, 6)), `la salida cita el valor:\n${all}`);
    assert.equal(readFileSync(file, 'utf8'), text, 'el archivo queda intacto');
  });
});
