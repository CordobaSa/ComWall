// Red team de lib/git-state.mjs: entorno Git heredado, candados de refs,
// push con éxito y fallo local, estado corrupto o borrado en ops/state, rutas
// con espacios y acentos, worktrees. Repos SHA-256 temporales con remoto bare.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { claimTicket, prepareState } from '../lib/board.mjs';
import { GitError, commitState, readState } from '../lib/git-state.mjs';
import { localRoot } from '../lib/machine.mjs';
import {
  BUS, MACHINE_A, MACHINE_B, cleanEnv, cleanupTemps, defsOf, git, makeRepos, repoSnapshot, tempDir, validStateFiles, writeRawState,
} from './git-state-fixture.test.mjs';

after(cleanupTemps);

const DEFS = defsOf();
const claimMutate = (id, machine_id = MACHINE_A) => (s) => {
  const c = { machine_id, orchestrator: 'claude', now: new Date() };
  return claimTicket(prepareState(s, DEFS, c), DEFS, { ticket_id: id }, c);
};
const remoteRef = (remote) => spawnSync('git', ['rev-parse', '--verify', '--quiet', 'refs/heads/ops/state'], { cwd: remote, encoding: 'utf8' }).stdout.trim();
const busCli = (root, args, env = {}) => {
  const r = spawnSync(process.execPath, [BUS, ...args, '--root', root], { encoding: 'utf8', env: cleanEnv(env) });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

/** Ruta del candado del ref de seguimiento (formato "files" o "reftable"). */
function trackingLock(root) {
  const gitDir = git(root, 'rev-parse', '--absolute-git-dir');
  const fmt = spawnSync('git', ['rev-parse', '--show-ref-format'], { cwd: root, encoding: 'utf8' }).stdout.trim();
  if (fmt === 'reftable') return join(gitDir, 'reftable', 'tables.list.lock');
  const dir = join(gitDir, 'refs', 'remotes', 'origin', 'ops');
  mkdirSync(dir, { recursive: true });
  return join(dir, 'state.lock');
}

/** Borra `file` desde otro proceso pasados `ms` (el bus usa esperas síncronas). */
function removeLater(file, ms) {
  const child = spawn(process.execPath, ['-e', `setTimeout(() => require('fs').rmSync(process.argv[1], { force: true }), ${ms})`, file], {
    stdio: 'ignore',
  });
  return new Promise((resolve) => child.on('exit', resolve));
}

describe('entorno y candados', () => {
  test('GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE heredados (p. ej. desde un hook) no desvían el bus a otro repo', async () => {
    const { roots, remote } = makeRepos({ clones: 1 });
    const [a] = roots;
    const other = tempDir('vektor-otro-repo-');
    git(other, 'init', '-q', '--object-format=sha256');
    const saved = {};
    const vars = { GIT_DIR: join(other, '.git'), GIT_WORK_TREE: other, GIT_INDEX_FILE: join(other, '.git', 'index') };
    for (const [k, v] of Object.entries(vars)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
    try {
      const res = await commitState(a, claimMutate('F0-ALPHA-001'));
      assert.equal(res.changed, true);
    } finally {
      for (const k of Object.keys(vars)) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
    assert.equal(remoteRef(remote).length, 64, 'ops/state se creó en el remoto del repo pedido');
    assert.equal(spawnSync('git', ['for-each-ref'], { cwd: other, encoding: 'utf8', env: cleanEnv() }).stdout, '', 'el otro repo no recibe refs');
    // Y por CLI, con el entorno de un hook.
    const r = busCli(a, ['claim', 'F0-DELTA-001'], vars);
    assert.equal(r.code, 0, r.err);
  });

  test('candado del ref de seguimiento ocupado por otro proceso de la misma máquina: se espera y se reintenta', async () => {
    const { roots, remote } = makeRepos();
    const [a, b] = roots;
    await commitState(a, (s) => s);
    await commitState(b, claimMutate('F0-DELTA-001', MACHINE_B)); // el fetch de A tendrá que mover el ref
    const lock = trackingLock(a);
    writeFileSync(lock, '');
    const gone = removeLater(lock, 700);
    const res = await commitState(a, claimMutate('F0-ALPHA-001'));
    await gone;
    assert.equal(res.changed, true);
    assert.equal(remoteRef(remote), res.commit);
  });

  test('push con éxito pero fallo al actualizar el ref local: la operación se da por hecha (no se repite ni se informa como error)', async () => {
    const { roots, remote } = makeRepos({ clones: 1 });
    const [a] = roots;
    await commitState(a, (s) => s);
    const lock = trackingLock(a);
    let res;
    try {
      res = await commitState(a, (s) => {
        writeFileSync(lock, ''); // otro proceso toma el candado justo antes del push
        return claimMutate('F0-ALPHA-001')(s);
      });
    } finally {
      rmSync(lock, { force: true });
    }
    assert.equal(res.changed, true);
    assert.equal(remoteRef(remote), res.commit, 'el commit está publicado');
    assert.equal(res.state.board.tickets['F0-ALPHA-001'].status, 'claimed');
    const logs = readdirSync(join(localRoot(a), 'logs')).map((f) => readFileSync(join(localRoot(a), 'logs', f), 'utf8')).join('');
    assert.match(logs, /ref local/);
    // La siguiente lectura se pone al día sola.
    assert.equal(readState(a).ref, res.commit);
  });

  test('push que llega al remoto pero git sale con error (hook local rechaza el ref de seguimiento): éxito, sin commit duplicado', async () => {
    const { roots, remote } = makeRepos({ clones: 1 });
    const [a] = roots;
    await commitState(a, (s) => s);
    const hooks = join(git(a, 'rev-parse', '--absolute-git-dir'), 'hooks');
    mkdirSync(hooks, { recursive: true });
    const hook = join(hooks, 'reference-transaction');
    let calls = 0;
    let res;
    try {
      res = await commitState(a, (s) => {
        calls++;
        writeFileSync(hook, '#!/bin/sh\nwhile read o n r; do case "$r" in refs/remotes/*) exit 1;; esac; done\nexit 0\n', { mode: 0o755 });
        return claimMutate('F0-ALPHA-001')(s);
      });
    } finally {
      rmSync(hook, { force: true });
    }
    assert.equal(calls, 1, 'no se reintenta una operación ya publicada');
    assert.equal(res.changed, true);
    assert.equal(remoteRef(remote), res.commit);
    assert.equal(git(remote, 'rev-list', '--count', 'ops/state'), '2', 'un solo commit encima del inicial');
  });
});

describe('estado corrupto o inválido en ops/state: falla claro y nunca sobrescribe', () => {
  const cases = [
    ['board.json = null', { ...validStateFiles(), 'board.json': 'null\n' }, /board\.json/],
    ['falta board.json', (() => { const f = validStateFiles(); delete f['board.json']; return f; })(), /falta board\.json/],
    ['falta una cola', (() => { const f = validStateFiles(); delete f['queue/to-claude.json']; return f; })(), /queue\/to-claude\.json/],
    ['board.json no cumple el esquema', validStateFiles({ schema_version: 1, tickets: { 'F0-ALPHA-001': { status: 'inventado' } } }), /tickets\.F0-ALPHA-001|status/],
    ['versión de esquema futura', validStateFiles({ schema_version: 2, tickets: {} }), /schema_version 2/],
    ['JSON roto', { ...validStateFiles(), 'board.json': '{"schema_version":1,' }, /no es JSON válido/],
    ['cola con un sobre inválido', { ...validStateFiles(), 'queue/to-gemini.json': JSON.stringify({ schema_version: 1, envelopes: [{ envelope_id: 'x' }] }) }, /to-gemini/],
    ['historial con huecos', {
      ...validStateFiles(),
      'handoffs/F0-ALPHA-001/0002.json': JSON.stringify({ schema_version: 1, ticket_id: 'F0-ALPHA-001', seq: 2, subject: 'ticket', by: 'human', machine_id: MACHINE_A, from: null, to: 'backlog', reason: 'x', at: '2026-12-07T18:00:00Z' }),
    }, /handoffs\/F0-ALPHA-001/],
  ];
  // Un solo repo para todos los casos (cada uno reescribe ops/state desde cero):
  // menos procesos git en paralelo con el resto de la suite.
  let shared;
  const repo = () => (shared ??= makeRepos({ clones: 1 }));
  cases.forEach(([name, files, re], i) => {
    test(name, async () => {
      const { roots, remote } = repo();
      const [a] = roots;
      const bad = writeRawState(remote, files, { parent: null, message: name });
      await assert.rejects(commitState(a, claimMutate('F0-ALPHA-001')), (err) => {
        assert.ok(err instanceof GitError, err.stack);
        assert.equal(err.code, 'STATE_CORRUPT', err.message);
        assert.match(err.message, re);
        assert.match(err.message, /no (se )?escribe/);
        return true;
      });
      assert.equal(remoteRef(remote), bad, 'ops/state no se tocó');
      assert.throws(() => readState(a), (err) => err.code === 'STATE_CORRUPT');
      if (i === 0) {
        const st = busCli(a, ['status']);
        assert.equal(st.code, 2);
        assert.match(st.err, /STATE_CORRUPT/);
      }
    });
  });

  test('nombres de carpeta de historial con ".." o "\\" en la rama: se rechazan sin escribir fuera de la vista', async () => {
    const { roots, remote } = repo();
    const [a] = roots;
    const entry = (id) => JSON.stringify({ schema_version: 1, ticket_id: 'F0-ALPHA-001', seq: 1, subject: 'ticket', by: 'human', machine_id: MACHINE_A, from: null, to: 'backlog', reason: id, at: '2026-12-07T18:00:00Z' });
    for (const evil of ['..\\..\\evil', '..']) {
      const bad = writeRawState(remote, { ...validStateFiles(), [`handoffs/${evil}/0001.json`]: entry(evil) }, { parent: null });
      assert.throws(() => readState(a), (err) => err.code === 'STATE_CORRUPT' && /handoffs/.test(err.message));
      await assert.rejects(commitState(a, (s) => s), (err) => err.code === 'STATE_CORRUPT');
      assert.equal(remoteRef(remote), bad);
    }
    assert.ok(!existsSync(join(a, 'evil')), 'nada escrito en el árbol de trabajo');
    assert.ok(!existsSync(join(a, '.orchestrator', '0001.json')));
    assert.equal(repoSnapshot(a).status, '');
  });
});

describe('rama ops/state borrada en el remoto', () => {
  test('no se recrea vacía en silencio: STATE_MISSING; init la restaura desde el último estado conocido', async () => {
    const { roots, remote } = makeRepos({ clones: 1 });
    const [a] = roots;
    const first = await commitState(a, claimMutate('F0-ALPHA-001'));
    git(remote, 'update-ref', '-d', 'refs/heads/ops/state');

    await assert.rejects(commitState(a, claimMutate('F0-DELTA-001')), (err) => {
      assert.equal(err.code, 'STATE_MISSING', err.message);
      assert.match(err.message, /npm run bus:init/);
      return true;
    });
    assert.equal(remoteRef(remote), '', 'no se creó una rama vacía');
    const r = readState(a);
    assert.equal(r.exists, false);
    assert.equal(r.last_known_ref, first.commit, 'se conserva el último estado conocido');

    const c = busCli(a, ['claim', 'F0-DELTA-001']);
    assert.equal(c.code, 2);
    assert.match(c.err, /STATE_MISSING/);

    const init = busCli(a, ['init']);
    assert.equal(init.code, 0, init.err);
    assert.match(init.out, /restaurad/);
    assert.equal(remoteRef(remote), first.commit);
    const after = await commitState(a, claimMutate('F0-DELTA-001'));
    assert.equal(after.state.board.tickets['F0-ALPHA-001'].status, 'claimed', 'no se perdió nada');
    assert.equal(after.state.board.tickets['F0-DELTA-001'].status, 'claimed');
  });
});

describe('archivos ajenos y formato', () => {
  test('se conservan modo y contenido; un archivo ajeno bajo handoffs/ no provoca commits vacíos', async () => {
    const { roots, remote } = makeRepos({ clones: 1 });
    const [a] = roots;
    const first = await commitState(a, (s) => s);
    const tree = git(remote, 'ls-tree', '-r', 'ops/state').split('\n');
    const files = {};
    for (const line of tree) {
      const [meta, path] = line.split('\t');
      files[path] = git(remote, 'cat-file', 'blob', meta.split(' ')[2]) + '\n';
    }
    files['tools/run.sh'] = { content: '#!/bin/sh\necho hola\n', mode: '100755' };
    files['handoffs/README.md'] = 'notas\n';
    const manual = writeRawState(remote, files, { parent: first.commit });
    const noop = await commitState(a, (s) => s);
    assert.equal(noop.changed, false, 'sin cambios no hay commit');
    assert.equal(remoteRef(remote), manual);
    await commitState(a, claimMutate('F0-ALPHA-001'));
    assert.match(git(remote, 'ls-tree', 'ops/state', 'tools/run.sh'), /^100755 blob /);
    assert.equal(git(remote, 'show', 'ops/state:handoffs/README.md'), 'notas');
  });
});

describe('rutas con espacios y acentos, y worktrees', () => {
  test('repo y carpeta temporal con espacios y acentos: lectura, escritura y CLI', async () => {
    const { roots, remote } = makeRepos({ baseName: 'carpeta con espacios ñandú áéíóú', clones: 1 });
    const [a] = roots;
    const before = repoSnapshot(a);
    const tmp = join(tempDir('vektor-tmp-'), 'temporal con acentos ñ é');
    mkdirSync(tmp, { recursive: true });
    const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
    Object.assign(process.env, { TEMP: tmp, TMP: tmp, TMPDIR: tmp });
    try {
      const res = await commitState(a, claimMutate('F0-ALPHA-001'));
      assert.equal(remoteRef(remote), res.commit);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    const r = busCli(a, ['claim', 'F0-DELTA-001'], { TEMP: tmp, TMP: tmp, TMPDIR: tmp });
    assert.equal(r.code, 0, r.err);
    assert.equal(readState(a).state.board.tickets['F0-DELTA-001'].status, 'claimed');
    assert.deepEqual(repoSnapshot(a), before);
    assert.deepEqual(readdirSync(tmp), [], 'sin temporales olvidados');
  });

  test('desde un worktree (ruta con espacios): no toca árbol, índice ni HEAD de ninguno de los dos', async () => {
    const { roots, remote } = makeRepos({ clones: 1 });
    const [a] = roots;
    const wt = join(tempDir('vektor-wt-'), 'mi worktree ñ');
    git(a, 'worktree', 'add', '-q', '-b', 'feat/F0-ALPHA-001', wt);
    const snapMain = repoSnapshot(a);
    const snapWt = repoSnapshot(wt);
    const res = await commitState(wt, claimMutate('F0-ALPHA-001'));
    const r = busCli(wt, ['claim', 'F0-DELTA-001']);
    assert.equal(r.code, 0, r.err);
    assert.notEqual(remoteRef(remote), res.commit);
    assert.deepEqual(repoSnapshot(a), snapMain);
    assert.deepEqual(repoSnapshot(wt), snapWt);
    assert.ok(existsSync(join(wt, '.orchestrator', 'board.json')), 'vista materializada (ignorada) en el worktree');
    assert.equal(git(a, 'rev-parse', 'refs/remotes/origin/ops/state'), remoteRef(remote), 'ref de seguimiento compartido');
  });
});
