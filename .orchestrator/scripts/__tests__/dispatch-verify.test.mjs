// Verificación adversarial de F0-007b sobre el despacho.
//   V2. El runner lanzado desde el hook TaskCompleted de un claude hereda su
//       VEKTOR_TICKET, VEKTOR_ENVELOPE_ID y VEKTOR_ORCHESTRATOR=claude. El
//       runner atiende a toda la máquina: launchRunner no se los pasa.
//   V1. runProcess conserva el final de una salida que supera el límite de
//       captura (ahí van el result de agy stream-json y el JSON de claude).

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';

import { launchRunner } from '../dispatch-handoff.mjs';
import { childEnv, removeLock, runProcess } from '../lib/dispatch/common.mjs';
import { cleanupTemps } from './git-state-fixture.test.mjs';
import { setup, testEnv } from './fixtures/dispatch/helpers.mjs';

after(cleanupTemps);

describe('launchRunner: entorno del runner', () => {
  test('sin VEKTOR_TICKET, VEKTOR_ENVELOPE_ID ni VEKTOR_ORCHESTRATOR del proceso que avisa; conserva ORCH_GEMINI_API_KEY', async () => {
    const ctx = setup();
    let seen = null;
    const env = testEnv(ctx, {
      VEKTOR_TICKET: 'F0-OTRO-999',
      vektor_envelope_id: 'env_AJENO000001',
      VEKTOR_ORCHESTRATOR: 'claude',
      ORCH_GEMINI_API_KEY: 'clave-de-prueba',
    });
    const r = await launchRunner(ctx.root, {
      detach: true,
      env,
      spawnRunner: (_cmd, _args, opts) => {
        seen = opts.env;
        return { pid: 4242, on() {}, unref() {} };
      },
    });
    removeLock(ctx.root, 'dispatch-launch.lock');
    assert.equal(r.launched, true);
    const vektor = Object.keys(seen).filter((k) => /^VEKTOR_(TICKET|ENVELOPE_ID|ORCHESTRATOR)$/i.test(k));
    assert.deepEqual(vektor, [], `el runner heredó ${vektor.join(', ')}`);
    assert.equal(seen.ORCH_GEMINI_API_KEY, 'clave-de-prueba');
  });

  test('childEnv con drop quita la variable en cualquier combinación de mayúsculas', () => {
    assert.deepEqual(childEnv({ PATH: 'p', vektor_ticket: 'X', VEKTOR_TICKET: 'Y' }, { A: '1' }, { drop: ['VEKTOR_TICKET'] }), { PATH: 'p', A: '1' });
  });
});

describe('runProcess: salida mayor que el límite de captura', () => {
  test('conserva el principio y el final, con una marca de lo omitido', async () => {
    const script = [
      "const c = 'x'.repeat(1024 * 1024) + '\\n';",
      "process.stdout.write('PRIMERA\\n');",
      'for (let i = 0; i < 40; i++) process.stdout.write(c);',
      "process.stdout.write('{\"ultimo\":true}\\n');",
    ].join('\n');
    const r = await runProcess({ cmd: process.execPath, args: ['-e', script] });
    assert.equal(r.code, 0);
    assert.ok(r.stdout.startsWith('PRIMERA\n'));
    assert.ok(r.stdout.endsWith('{"ultimo":true}\n'), 'el final de la salida se conserva');
    assert.match(r.stdout, /bytes omitidos/);
    assert.ok(r.stdout.length <= 33 * 1024 * 1024, `captura acotada (${r.stdout.length} caracteres)`);
  });
});
