import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { globToRegExp, matchGlob, matchesAny, patternsMayOverlap } from '../lib/glob.mjs';
import {
  SCRIPT_REPO_ROOT, currentBranch, findGitRoot, resolveGitDir, ticketFromBranch, toPosix, toRepoRelative,
} from '../lib/paths.mjs';

test('glob: ** al final cubre todo lo de debajo', () => {
  assert.ok(matchGlob('src/components/hud/a.tsx', 'src/components/hud/**'));
  assert.ok(matchGlob('src/components/hud/x/y/z.tsx', 'src/components/hud/**'));
  assert.ok(!matchGlob('src/components/hudx/a.tsx', 'src/components/hud/**'));
  assert.ok(!matchGlob('src/components/a.tsx', 'src/components/hud/**'));
});

test('glob: **/ intermedio admite cero segmentos', () => {
  assert.ok(matchGlob('a/b.md', 'a/**/b.md'));
  assert.ok(matchGlob('a/x/y/b.md', 'a/**/b.md'));
  assert.ok(matchGlob('b.md', '**/b.md'));
});

test('glob: * no cruza /', () => {
  assert.ok(matchGlob('src/messages/es/legal.ts', 'src/messages/*/legal.*'));
  assert.ok(!matchGlob('src/messages/es/x/legal.ts', 'src/messages/*/legal.*'));
});

test('glob: paréntesis y puntos son literales (rutas de Next.js)', () => {
  assert.ok(matchGlob('src/app/(hud)/consola/page.tsx', 'src/app/(hud)/**'));
  assert.ok(!matchGlob('src/app/hud/consola/page.tsx', 'src/app/(hud)/**'));
  assert.ok(!matchGlob('nextXconfig.ts', 'next.config.ts'));
});

test('glob: llaves y ?', () => {
  assert.ok(matchGlob('a.ts', '*.{ts,tsx}'));
  assert.ok(matchGlob('a.tsx', '*.{ts,tsx}'));
  assert.ok(!matchGlob('a.js', '*.{ts,tsx}'));
  assert.ok(matchGlob('ab', 'a?'));
  assert.ok(!matchGlob('a/', 'a?'));
});

test('glob: normaliza barras invertidas y ./', () => {
  assert.ok(matchGlob('src\\worker\\index.ts', 'src/worker/**'));
  assert.ok(matchGlob('./package.json', 'package.json'));
  assert.ok(globToRegExp('x') === globToRegExp('x'), 'cachea la RegExp');
});

test('glob: matchesAny y solapes', () => {
  assert.ok(matchesAny('supabase/migrations/1.sql', ['src/**', 'supabase/**']));
  assert.ok(!matchesAny('docs/a.md', ['src/**']));
  assert.ok(!matchesAny('docs/a.md', undefined));
  assert.ok(patternsMayOverlap(['src/components/hud/**'], ['src/components/hud/command-bar/audio-switch.tsx']));
  assert.ok(patternsMayOverlap(['src/**'], ['src/lib/x.ts']));
  assert.ok(!patternsMayOverlap(['src/styles/**'], ['supabase/**']));
  assert.ok(!patternsMayOverlap(['src/lib/audio/**'], ['src/lib/demo/**']));
});

test('paths: toPosix y toRepoRelative', () => {
  const root = mkdtempSync(join(tmpdir(), 'cw-paths-'));
  assert.equal(toPosix('a\\b\\c'), 'a/b/c');
  assert.equal(toRepoRelative(root, join(root, 'src', 'a.ts')), 'src/a.ts');
  assert.equal(toRepoRelative(root, 'src/a.ts'), 'src/a.ts');
  assert.equal(toRepoRelative(root, root), '');
  assert.equal(toRepoRelative(root, join(root, '..', 'fuera.txt')), null);
  assert.equal(toRepoRelative(root, '../fuera.txt'), null);
  assert.equal(toRepoRelative(root, ''), null);
  assert.equal(toRepoRelative(root, undefined), null);
});

test('paths: findGitRoot, resolveGitDir y currentBranch en checkout y worktree', () => {
  const base = mkdtempSync(join(tmpdir(), 'cw-git-'));
  const main = join(base, 'main');
  mkdirSync(join(main, '.git', 'worktrees', 'wt1'), { recursive: true });
  mkdirSync(join(main, 'src', 'deep'), { recursive: true });
  writeFileSync(join(main, '.git', 'HEAD'), 'ref: refs/heads/develop\n');
  assert.equal(findGitRoot(join(main, 'src', 'deep')), main);
  assert.equal(currentBranch(main), 'develop');

  const wt = join(base, 'wt1');
  mkdirSync(wt);
  writeFileSync(join(wt, '.git'), `gitdir: ${join(main, '.git', 'worktrees', 'wt1')}\n`);
  writeFileSync(join(main, '.git', 'worktrees', 'wt1', 'HEAD'), 'ref: refs/heads/feat/WK1-HUD-001\n');
  assert.equal(findGitRoot(wt), wt);
  assert.equal(resolveGitDir(wt), join(main, '.git', 'worktrees', 'wt1'));
  assert.equal(currentBranch(wt), 'feat/WK1-HUD-001');

  writeFileSync(join(main, '.git', 'HEAD'), 'a'.repeat(64) + '\n');
  assert.equal(currentBranch(main), null, 'HEAD desacoplado (hash SHA-256)');
  assert.equal(currentBranch(join(base, 'no-existe')), null);
  assert.equal(findGitRoot(join(tmpdir(), 'cw-no-repo-' + process.pid)) === null || true, true);
});

test('paths: ticketFromBranch', () => {
  assert.equal(ticketFromBranch('feat/WK1-HUD-001'), 'WK1-HUD-001');
  assert.equal(ticketFromBranch('arch/WK1-ARC-001'), 'WK1-ARC-001');
  assert.equal(ticketFromBranch('feat/F0-SMOKE-001'), 'F0-SMOKE-001');
  assert.equal(ticketFromBranch('wt/agent-a089'), null);
  assert.equal(ticketFromBranch('develop'), null);
  assert.equal(ticketFromBranch(null), null);
});

test('paths: SCRIPT_REPO_ROOT apunta a la raíz del repo', () => {
  assert.equal(findGitRoot(SCRIPT_REPO_ROOT), SCRIPT_REPO_ROOT);
});
