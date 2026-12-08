#!/usr/bin/env node
// Simulador portable de `gh` para las pruebas (F0-007). Registra los
// argumentos en FAKE_GH_LOG. `pr list` devuelve [] o, con FAKE_GH_EXISTING=1,
// un PR ya abierto; `pr create` imprime una URL ficticia.

import { appendFileSync } from 'node:fs';

const argv = process.argv.slice(2);
if (process.env.FAKE_GH_LOG) appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify({ argv, cwd: process.cwd() }) + '\n');

if (argv[0] === 'pr' && argv[1] === 'list') {
  process.stdout.write(process.env.FAKE_GH_EXISTING === '1' ? '[{"number":7,"url":"https://example.invalid/pr/7"}]\n' : '[]\n');
} else if (argv[0] === 'pr' && argv[1] === 'create') {
  process.stdout.write('https://example.invalid/pr/8\n');
} else {
  process.stderr.write('orden no simulada\n');
  process.exitCode = 1;
}
