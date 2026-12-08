// Regresión F0-009 de lib/setup/tools.mjs: en Windows, gh se encuentra
// también en sus carpetas de instalación por defecto aunque no esté en el
// PATH (%ProgramFiles%\GitHub CLI, %LOCALAPPDATA%\Programs\GitHub CLI), igual
// que agy en ~/.gemini/bin. Todo con carpetas temporales: nunca se mira la
// instalación real de esta máquina.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { detectTool, ghDefaultDirs } from '../lib/setup/tools.mjs';

const temps = [];
after(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 3 });
});
function tmp(prefix = 'vektor-f0009-gh-') {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
}
function fakeExe(dir, name = 'gh.exe') {
  mkdirSync(dir, { recursive: true });
  const p = join(dir, name);
  writeFileSync(p, 'falso\n');
  return p;
}

const WIN = 'win32';
const base = () => ({ PATH: tmp('vektor-f0009-path-'), PATHEXT: '.COM;.EXE;.BAT;.CMD' });

describe('gh en Windows fuera del PATH', () => {
  test('%ProgramFiles%\\GitHub CLI\\gh.exe', () => {
    const pf = tmp();
    const gh = fakeExe(join(pf, 'GitHub CLI'));
    const d = detectTool('gh', { env: { ...base(), ProgramFiles: pf }, platform: WIN, home: tmp() });
    assert.equal(d.found, true);
    assert.equal(d.path, gh);
    assert.equal(d.where, '%ProgramFiles%\\GitHub CLI');
  });

  test('%ProgramW6432% y %ProgramFiles(x86)%', () => {
    for (const key of ['ProgramW6432', 'ProgramFiles(x86)']) {
      const pf = tmp();
      const gh = fakeExe(join(pf, 'GitHub CLI'));
      const d = detectTool('gh', { env: { ...base(), [key]: pf }, platform: WIN, home: tmp() });
      assert.equal(d.path, gh, key);
    }
  });

  test('%LOCALAPPDATA%\\Programs\\GitHub CLI\\gh.exe (instalación por usuario)', () => {
    const la = tmp();
    const gh = fakeExe(join(la, 'Programs', 'GitHub CLI'));
    const d = detectTool('gh', { env: { ...base(), LOCALAPPDATA: la }, platform: WIN, home: tmp() });
    assert.equal(d.path, gh);
    assert.equal(d.where, '%LOCALAPPDATA%\\Programs\\GitHub CLI');
  });

  test('el PATH tiene prioridad sobre las carpetas por defecto', () => {
    const env = base();
    const inPath = fakeExe(env.PATH);
    const pf = tmp();
    fakeExe(join(pf, 'GitHub CLI'));
    const d = detectTool('gh', { env: { ...env, ProgramFiles: pf }, platform: WIN, home: tmp() });
    assert.equal(d.path, inPath);
    assert.equal(d.where, 'PATH');
  });

  test('sin gh en ningún sitio: no encontrado', () => {
    const d = detectTool('gh', { env: { ...base(), ProgramFiles: tmp(), LOCALAPPDATA: tmp() }, platform: WIN, home: tmp() });
    assert.equal(d.found, false);
  });

  test('una variable con ruta de red no se consulta', () => {
    const dirs = ghDefaultDirs({ env: { ProgramFiles: '\\\\vektor-sin-host.invalid\\pf', LOCALAPPDATA: '//vektor-sin-host.invalid/la' } });
    assert.deepEqual(dirs, []);
  });

  test('con VEKTOR_HOME (máquina simulada) se ignoran las carpetas del sistema y se mira la de esa carpeta personal', () => {
    const pf = tmp();
    fakeExe(join(pf, 'GitHub CLI'));
    const home = tmp('vektor-f0009-home-');
    const env = { ...base(), ProgramFiles: pf, LOCALAPPDATA: pf, VEKTOR_HOME: home };
    assert.equal(detectTool('gh', { env, platform: WIN, home }).found, false, 'no mira %ProgramFiles% real');
    const gh = fakeExe(join(home, 'AppData', 'Local', 'Programs', 'GitHub CLI'));
    assert.equal(detectTool('gh', { env, platform: WIN, home }).path, gh);
  });

  test('fuera de Windows no se miran estas carpetas', () => {
    const pf = tmp();
    fakeExe(join(pf, 'GitHub CLI'));
    const d = detectTool('gh', { env: { PATH: tmp(), ProgramFiles: pf }, platform: 'linux', home: tmp() });
    assert.equal(d.found, false);
  });
});
