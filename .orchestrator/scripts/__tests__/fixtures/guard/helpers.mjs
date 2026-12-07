// Utilidades compartidas por las pruebas del guardrail (guard*.test.mjs).
// Todo ocurre en carpetas temporales; los repos Git son SHA-256 y nunca
// tienen remotos reales.

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const SCRIPT = resolve(HERE, '..', '..', '..', 'guard-vektor-rules.mjs');
export const IS_WIN = process.platform === 'win32';

const temps = [];
export function cleanupTemps() {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 3 });
}

export function tempDir(prefix = 'cw-guard-') {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
}

export function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
}

/** Repo SHA-256 nuevo en una carpeta temporal, en la rama indicada. */
export function makeRepo(branch = 'develop') {
  const root = tempDir('cw-guard-repo-');
  git(root, 'init', '-q', '--object-format=sha256', '-b', branch);
  git(root, 'config', 'user.name', 'Guard Test');
  git(root, 'config', 'user.email', 'guard-test@example.invalid');
  git(root, 'config', 'core.autocrlf', 'false');
  git(root, 'config', 'commit.gpgsign', 'false');
  return root;
}

export function write(root, rel, content) {
  const full = join(root, ...rel.split('/'));
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
  return full;
}

/** Ruta absoluta nativa de un archivo del repo (con '\' en Windows). */
export function abs(root, rel) {
  return join(root, ...rel.split('/'));
}

export function commitAll(root, msg = 'test') {
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '--no-verify', '-m', msg);
}

/** Entorno limpio: sin las variables del guardrail heredadas de la sesión. */
export function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^VEKTOR_/i.test(k)) delete env[k];
  return { ...env, ...extra };
}

export function runGuard(args, input, env = {}) {
  const t0 = performance.now();
  const r = spawnSync(process.execPath, [SCRIPT, ...args], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8',
    env: cleanEnv(env),
    windowsHide: true,
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, ms: performance.now() - t0 };
}

/** Lanza el guard sin cerrar stdin y devuelve una promesa con el resultado. */
export function runGuardOpenStdin(args, env = {}) {
  return new Promise((res) => {
    const t0 = performance.now();
    const child = spawn(process.execPath, [SCRIPT, ...args], { env: cleanEnv(env), windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.stdin.write('{"toolCall":');
    child.on('close', (code) => res({ code, stdout, stderr, ms: performance.now() - t0 }));
  });
}

/** stdin de Claude Code PreToolUse (forma observada en F0-002). */
export function claudeInput(root, toolName, toolInput, extra = {}) {
  return {
    session_id: '00000000-0000-4000-8000-000000000001',
    transcript_path: join(tmpdir(), 'transcript.jsonl'),
    cwd: root,
    permission_mode: 'default',
    hook_event_name: 'PreToolUse',
    tool_name: toolName,
    tool_input: toolInput,
    tool_use_id: 'toolu_test',
    ...extra,
  };
}

/** stdin de Antigravity PreToolUse (forma observada en F0-002 y en F0-004). */
export function geminiInput(root, name, args, extra = {}) {
  return {
    conversationId: '11111111-1111-4111-8111-111111111111',
    rootConversationId: '11111111-1111-4111-8111-111111111111',
    stepIdx: 3,
    cwd: root,
    workspacePaths: [root],
    hookEventName: 'PreToolUse',
    toolCall: { id: 'call_test', name, args },
    ...extra,
  };
}

/**
 * Carga un fixture JSON de esta carpeta sustituyendo {{ROOT}} y {{SEP}} por
 * valores reales (escapados como JSON).
 */
export function fixture(name, vars) {
  let text = readFileSync(join(HERE, name), 'utf8');
  for (const [k, v] of Object.entries({ SEP: sep, ...vars })) {
    text = text.split(`{{${k}}}`).join(JSON.stringify(String(v)).slice(1, -1));
  }
  return JSON.parse(text);
}

// --- Cadenas con forma de secreto, construidas en tiempo de ejecución --------
// El repo es público: ningún patrón de clave aparece literal en el código.

function alnum(len) {
  let s = '';
  while (s.length < len) s += randomBytes(len).toString('base64').replace(/[^A-Za-z0-9]/g, '');
  // Garantiza mayúscula, minúscula y dígito.
  return ('aZ3' + s).slice(0, len);
}

export const fake = {
  google: () => ['AI', 'za'].join('') + alnum(35),
  openai: () => ['s', 'k-'].join('') + 'proj-' + alnum(40),
  anthropic: () => ['s', 'k-', 'ant-'].join('') + 'api03-' + alnum(40),
  groq: () => ['g', 'sk_'].join('') + alnum(52),
  github: () => ['g', 'hp_'].join('') + alnum(36),
  githubPat: () => ['github', '_pat_'].join('') + alnum(30),
  aws: () => ['AK', 'IA'].join('') + alnum(16).toUpperCase(),
  supabase: () => ['sb', '_secret_'].join('') + alnum(30),
  slack: () => ['xo', 'xb-'].join('') + '1234567890-' + alnum(20),
  telegram: () => '123456789' + ':' + alnum(35),
  pem: () => ['-----BEGIN', 'PRIVATE KEY-----'].join(' ') + '\nMIIB\n' + ['-----END', 'PRIVATE KEY-----'].join(' '),
  jwt: (role) => {
    const b = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    return `${b({ alg: 'HS256', typ: 'JWT' })}.${b({ iss: 'supabase', role, iat: 1 })}.${alnum(43)}`;
  },
  publicSecretName: () => ['NEXT', 'PUBLIC', 'SUPABASE', 'SECRET', 'KEY'].join('_'),
  gmailScope: () => ['https://www.', 'googleapis.com', '/auth/', 'gmail.readonly'].join(''),
  gmailHost: () => ['mail', 'google', 'com'].join('.'),
};
