// Lectura del stdin de un hook (JSON) con tope de tamaño y de tiempo.
// Si stdin es una terminal (ejecución manual) no espera: devuelve ''.

const MAX_BYTES = 1024 * 1024;

/** Lee stdin completo como texto, o lo que haya llegado al vencer `timeoutMs`. */
export function readStdinText({ timeoutMs = 1500, stream = process.stdin } = {}) {
  return new Promise((resolve) => {
    if (stream.isTTY) {
      resolve('');
      return;
    }
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stream.removeAllListeners('data');
      stream.pause();
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const timer = setTimeout(finish, timeoutMs);
    stream.on('data', (c) => {
      if (size + c.length > MAX_BYTES) {
        finish();
        return;
      }
      chunks.push(c);
      size += c.length;
    });
    stream.on('end', finish);
    stream.on('error', finish);
  });
}

/** Igual que readStdinText, pero devuelve el objeto JSON o {} si no lo es. */
export async function readStdinJson(opts) {
  const raw = (await readStdinText(opts)).replace(/^﻿/, '').trim();
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}
