// Hilo de evaluación de los hooks para entradas grandes. guard-vektor-rules.mjs
// lo lanza en cuanto el stdin supera inline_max_bytes y le pasa el stdin con
// postMessage; así el hilo principal conserva su temporizador y puede
// responder "deny"/bloquear a tiempo aunque la evaluación tarde (una expresión
// regular lenta, un comando enorme...). Sin el worker, un bucle síncrono
// impediría que el temporizador saltara y Antigravity, al vencer su propio
// timeout, dejaría pasar la acción.

import { parentPort, workerData } from 'node:worker_threads';

const { agent, configPath } = workerData;

// Módulos y configuración se cargan mientras el hilo principal termina de leer stdin.
const ready = import('./evaluate.mjs').then((m) => {
  m.configFor(configPath);
  return m;
});
ready.catch(() => {}); // el error se informa al recibir el stdin

parentPort.once('message', async (raw) => {
  let reply;
  try {
    const { evaluateRaw } = await ready;
    reply = { ok: true, lines: evaluateRaw(agent, raw, configPath) };
  } catch (err) {
    reply = { ok: false, message: err && err.message ? err.message : String(err) };
  }
  parentPort.postMessage(reply);
  parentPort.close();
});
