// Identidad de la máquina: .orchestrator/.local/machine.json del checkout
// principal ({ machine_id: "m_" + 8 hex, label: hostname }), creada si no existe.
//
// Los worktrees comparten la identidad del checkout principal: si cada worktree
// tuviera la suya, un ticket reclamado desde el checkout no se podría publicar
// desde su worktree (el arriendo es por máquina).

import { randomBytes } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

import { resolveGitDir } from './paths.mjs';

export const MACHINE_ID_PATTERN = /^m_[0-9a-f]{4,32}$/;

/**
 * Raíz del checkout principal al que pertenece `root`. En un worktree, `.git`
 * apunta a `<principal>/.git/worktrees/<nombre>`, que contiene `commondir`.
 * Si no se puede deducir, devuelve `root`.
 */
export function mainCheckoutRoot(root) {
  try {
    const gitDir = resolveGitDir(root);
    const commondirFile = join(gitDir, 'commondir');
    if (!existsSync(commondirFile)) return resolve(root);
    const common = resolve(gitDir, readFileSync(commondirFile, 'utf8').trim());
    if (basename(common) !== '.git') return resolve(root); // repo bare u otra forma: no adivinamos
    return dirname(common);
  } catch {
    return resolve(root);
  }
}

/** Carpeta .orchestrator/.local de la máquina (en el checkout principal). */
export function localRoot(root) {
  return join(mainCheckoutRoot(root), '.orchestrator', '.local');
}

export function machineFile(root) {
  return join(localRoot(root), 'machine.json');
}

function parseMachine(file) {
  const raw = readFileSync(file, 'utf8');
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`${file} no es JSON válido. Bórralo para generar una identidad nueva (perderás los arriendos de esta máquina).`);
  }
  if (!data || typeof data !== 'object' || !MACHINE_ID_PATTERN.test(String(data.machine_id))) {
    throw new Error(`${file} no tiene un machine_id válido (m_ + 8 hex). Bórralo para generar uno nuevo.`);
  }
  return { machine_id: data.machine_id, label: String(data.label ?? '') };
}

/**
 * Lee la identidad de la máquina y la crea si no existe. La creación es
 * atómica (archivo temporal + link, que falla si otro proceso ganó), así que
 * dos procesos simultáneos terminan con la misma identidad.
 */
export function loadMachine(root, { create = true } = {}) {
  const file = machineFile(root);
  if (existsSync(file) && statSync(file).size > 0) return parseMachine(file);
  if (!create) return null;
  mkdirSync(dirname(file), { recursive: true });
  const data = { machine_id: 'm_' + randomBytes(4).toString('hex'), label: hostname() };
  const body = JSON.stringify(data, null, 2) + '\n';
  const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  writeFileSync(tmp, body, 'utf8');
  try {
    linkSync(tmp, file);
  } catch (err) {
    if (err.code !== 'EEXIST') {
      // Sistemas de archivos sin enlaces duros: creación exclusiva directa.
      try {
        writeFileSync(file, body, { encoding: 'utf8', flag: 'wx' });
      } catch (err2) {
        if (err2.code !== 'EEXIST') throw err2;
      }
    }
  } finally {
    rmSync(tmp, { force: true });
  }
  return parseMachine(file);
}
