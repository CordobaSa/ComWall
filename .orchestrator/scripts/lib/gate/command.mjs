// Ejecución portable de los comandos `verify` de los criterios de aceptación.
//
// Decisión: NO se usa shell. Un mismo texto se interpreta distinto en cmd.exe
// y en sh (comillas, &&, %VAR% frente a $VAR, globs), así que un verify que
// pasa en macOS podría fallar en Windows o hacer otra cosa. En su lugar:
//
//   1. Se trocea con reglas propias y fijas, iguales en los tres sistemas:
//      espacios separan; '...' es literal; "..." admite \" y \\; fuera de
//      comillas la barra invertida es literal (rutas de Windows).
//   2. Se rechaza con un mensaje claro cualquier sintaxis de shell fuera de
//      comillas ( | & ; < > ` $ ( ) y saltos de línea ): el verify debe ser UN
//      comando. Si hace falta encadenar, se define un script npm y el verify es
//      `npm run <script>` (npm lo ejecuta con su shell, de forma documentada).
//   3. Los globs (*, ?) y ~ se pasan tal cual, sin expandir: las herramientas
//      (vitest, tsc, node --test) los expanden por sí mismas.
//   4. Asignaciones iniciales NOMBRE=valor fijan variables de entorno del hijo.
//   5. El programa se resuelve así:
//        node                -> process.execPath (el mismo node que corre la compuerta)
//        npm, npx            -> process.execPath + npm-cli.js / npx-cli.js
//        git                 -> git del PATH (ejecutable real en los tres sistemas)
//        ruta (./x, a/b.mjs) -> relativa a la raíz; .js/.mjs/.cjs con node
//        otro nombre (vitest, tsc, eslint...) -> `npx --no -- <nombre> ...`:
//                               binario local de node_modules/.bin, sin
//                               instalar nada de la red.
//
// Los verify salen de las definiciones confirmadas por el arquitecto (el bus
// rechaza sobres que cambien un verify, board.mjs checkCriteria); aun así, sin
// shell, un verify no puede encadenar comandos ni redirigir a archivos.

import { isAbsolute, resolve } from 'node:path';

import { resolveNpm } from './proc.mjs';

export class CommandError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CommandError';
  }
}

const META = new Set(['|', '&', ';', '<', '>', '`', '$', '(', ')', '\n', '\r']);
const ENV_ASSIGN = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;

/** Trocea un comando según las reglas de la cabecera. Lanza CommandError. */
export function tokenize(command) {
  const s = String(command ?? '');
  const tokens = [];
  let cur = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === ' ' || ch === '\t') {
      if (cur !== null) tokens.push(cur);
      cur = null;
    } else if (ch === "'") {
      const end = s.indexOf("'", i + 1);
      if (end === -1) throw new CommandError('comilla simple sin cerrar');
      cur = (cur ?? '') + s.slice(i + 1, end);
      i = end;
    } else if (ch === '"') {
      let j = i + 1;
      let buf = '';
      for (; j < s.length && s[j] !== '"'; j++) {
        if (s[j] === '\\' && (s[j + 1] === '"' || s[j + 1] === '\\')) {
          buf += s[++j];
        } else if (s[j] === '$' || s[j] === '`') {
          throw new CommandError(`"${s[j]}" dentro de comillas dobles se expande distinto según el shell`);
        } else {
          buf += s[j];
        }
      }
      if (j >= s.length) throw new CommandError('comilla doble sin cerrar');
      cur = (cur ?? '') + buf;
      i = j;
    } else if (META.has(ch)) {
      const shown = ch === '\n' || ch === '\r' ? 'salto de línea' : `"${ch}"`;
      throw new CommandError(`sintaxis de shell no portable (${shown}) fuera de comillas`);
    } else {
      cur = (cur ?? '') + ch;
    }
  }
  if (cur !== null) tokens.push(cur);
  return tokens;
}

/**
 * Convierte un verify en { file, args, env, display } listo para runProcess.
 * Lanza CommandError si no es portable o no se puede resolver.
 */
export function resolveVerify(command, { root, env = process.env } = {}) {
  const tokens = tokenize(command);
  const extraEnv = {};
  while (tokens.length && ENV_ASSIGN.test(tokens[0])) {
    const [, k, v] = ENV_ASSIGN.exec(tokens.shift());
    extraEnv[k] = v;
  }
  if (!tokens.length) throw new CommandError('comando vacío');
  const [prog, ...rest] = tokens;
  const npmLike = (tool, args) => {
    const r = resolveNpm(tool, env);
    if (!r) throw new CommandError(`no se encontró ${tool}-cli.js junto a node (${process.execPath}); reinstala Node con npm incluido`);
    return { file: r.file, args: [...r.args, ...args] };
  };
  let spec;
  if (prog === 'node') spec = { file: process.execPath, args: rest };
  else if (prog === 'npm' || prog === 'npx') spec = npmLike(prog, rest);
  else if (prog === 'git') spec = { file: 'git', args: rest };
  else if (prog.includes('/') || prog.includes('\\') || prog.startsWith('.')) {
    const abs = isAbsolute(prog) ? prog : resolve(root ?? process.cwd(), prog);
    spec = /\.(c|m)?js$/i.test(abs) ? { file: process.execPath, args: [abs, ...rest] } : { file: abs, args: rest };
  } else if (/^[A-Za-z0-9@][A-Za-z0-9@._/-]*$/.test(prog)) {
    spec = npmLike('npx', ['--no', '--', prog, ...rest]);
  } else {
    throw new CommandError(`programa no válido: ${JSON.stringify(prog)}`);
  }
  return { ...spec, env: extraEnv, display: String(command) };
}
