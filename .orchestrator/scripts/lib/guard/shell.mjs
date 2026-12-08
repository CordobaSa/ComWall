// Análisis de comandos de shell (Bash, PowerShell, cmd) para R4, R6 y R8.
//
// Dos lecturas distintas a propósito:
// - looseSegments(): para buscar comandos destructivos. Ignora las comillas
//   (las trata como espacios), así detecta también `bash -c "rm -rf x"` o
//   `cmd /c "rd /s /q x"`. Puede dar falsos positivos (un echo que menciona
//   rm -rf): es aceptable, el guardrail se equivoca hacia bloquear.
// - strictParts(): para la lista blanca de R8. Respeta comillas, separa por
//   ; && || | & y saltos de línea, extrae $( ) y `...` como partes propias y
//   anota las redirecciones de escritura.

const SEPARATORS = /[;&|\n\r(){}]+/;
// PowerShell acepta guion largo, raya y barra horizontal como prefijo de parámetro.
const DASHES = /[‐-―−﹘﹣－]/g;

/** Segmentos de comando con las comillas tratadas como espacios. */
export function looseSegments(command) {
  const text = String(command)
    .replace(DASHES, '-')
    .replace(/[`'"]/g, ' ')
    .replace(/\$\(/g, ' ( ')
    // cmd acepta rd/s/q: separa el nombre del comando de sus opciones.
    .replace(/(^|[\s&|;(])(rd|rmdir|del|erase)(?=\/)/gi, '$1$2 ');
  return text
    .split(SEPARATORS)
    .map((seg) => seg.trim().split(/\s+/).filter(Boolean))
    .filter((toks) => toks.length > 0);
}

/** Nombre de comando normalizado: sin ruta, sin extensión ejecutable, en minúsculas. */
export function commandName(token) {
  let t = String(token).replace(/^[\\&.]+(?=[A-Za-z])/, '');
  t = t.split(/[\\/]/).pop() || '';
  t = t.replace(/\.(exe|cmd|bat|ps1|com)$/i, '');
  return t.toLowerCase();
}

const DELETE_FAMILY = new Set(['rm', 'remove-item', 'ri', 'del', 'erase', 'rd', 'rmdir']);
const CMD_DELETE = new Set(['del', 'erase', 'rd', 'rmdir']);
// Parámetros de Remove-Item que no son -Recurse ni -Force y que, por sus
// letras, se confundirían con una agrupación de opciones cortas de rm.
const PS_OTHER_PARAMS = ['filter', 'include', 'exclude', 'path', 'literalpath', 'confirm', 'whatif', 'credential', 'stream', 'erroraction', 'warningaction', 'informationaction', 'verbose', 'debug'];

function isPrefixOf(name, full, min) {
  return name.length >= min && full.startsWith(name);
}

// Bits de cada token (se agregan en sufijos para que el análisis sea lineal).
const F = {
  RECURSE: 1, FORCE: 2, SLASH_S: 4, SLASH_Q: 8, PUSH_FORCE: 16, HARD: 32, CLEAN_FORCE: 64, PUSH_DELETE: 128,
  LINKED: 256, MIRROR: 512, DELETE_OPT: 1024,
};

function tokenBits(raw) {
  const tok = raw.toLowerCase();
  let b = 0;
  if (tok.startsWith('--')) {
    const name = tok.slice(2).split('=')[0];
    // GNU getopt acepta prefijos únicos (--rec, --forc).
    if (isPrefixOf(name, 'recursive', 1)) b |= F.RECURSE;
    if (isPrefixOf(name, 'force', 1)) b |= F.FORCE | F.PUSH_FORCE | F.CLEAN_FORCE;
    if (name.startsWith('force-with-lease') || name === 'force-if-includes') b |= F.PUSH_FORCE;
    if (isPrefixOf(name, 'mirror', 3) || isPrefixOf(name, 'prune', 4)) b |= F.PUSH_FORCE;
    if (isPrefixOf(name, 'delete', 3)) b |= F.PUSH_DELETE | F.DELETE_OPT;
    if (isPrefixOf(name, 'hard', 2)) b |= F.HARD;
    if (name === 'linked' || name === 'db-url') b |= F.LINKED;
    return b;
  }
  if (tok.startsWith('-') && tok.length > 1) {
    if (tok === '-delete') b |= F.DELETE_OPT;
    const name = tok.slice(1).split(':')[0];
    if (isPrefixOf(name, 'recurse', 1)) return b | F.RECURSE;
    if (isPrefixOf(name, 'force', 2)) return b | F.FORCE;
    if (PS_OTHER_PARAMS.some((p) => isPrefixOf(name, p, 3))) return b;
    // Opciones cortas agrupadas, también pegadas a otra cosa (-rf$IFS).
    const letters = /^[a-z]+/.exec(name);
    if (letters) {
      const l = letters[0];
      if (l.includes('r')) b |= F.RECURSE;
      if (l.includes('f')) b |= F.FORCE | F.PUSH_FORCE | F.CLEAN_FORCE;
      if (l.includes('d') && l === name) b |= F.PUSH_DELETE;
    }
    return b;
  }
  if (tok.startsWith('/') && /^(\/[a-z]+)+$/.test(tok)) {
    for (const o of tok.split('/').filter(Boolean)) {
      if (o === 's') b |= F.SLASH_S;
      if (o === 'q') b |= F.SLASH_Q;
      if (o === 'mir' || o === 'purge') b |= F.MIRROR;
      if (o.length > 1 && /^[sq]+$/.test(o)) {
        if (o.includes('s')) b |= F.SLASH_S;
        if (o.includes('q')) b |= F.SLASH_Q;
      }
    }
    return b;
  }
  // git push origin +rama (refspec forzado) o :rama (borrado remoto).
  if (tok.length > 1 && tok.startsWith('+')) b |= F.PUSH_FORCE;
  if (tok.length > 1 && tok.startsWith(':')) b |= F.PUSH_DELETE;
  return b;
}

const FIX_CLEAN = 'Borra archivos concretos sin -r/-f, o usa npm run clean para limpiar artefactos.';
const FIX_PUSH = 'Haz push normal; si la rama diverge, integra con git pull --rebase o abre un PR. main y develop están protegidas.';

/**
 * Comandos destructivos (R4). Devuelve una lista de { what, fix }.
 * opts.scripting: además, borrados recursivos desde node/python/rimraf (solo
 * para comandos de los hooks; en --audit el script "clean" puede usarlos).
 */
export function destructiveFindings(command, opts = {}) {
  const text = String(command);
  const found = [];
  const add = (what, fix) => {
    if (!found.some((f) => f.what === what)) found.push({ what, fix });
  };

  // SQL: también con comentarios entre palabras (DROP/**/TABLE).
  const sqlForms = [text, text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ')];
  for (const t of sqlForms) {
    const drop = /\bdrop\s+(table|schema|database)\b/i.exec(t);
    if (drop) add(`DROP ${drop[1].toUpperCase()}`, 'Cambia el esquema con una migración nueva que no borre tablas (alter table ... add column, etc.).');
    if (/\btruncate\s+(?!on\b)(?:table\s+)?(?:only\s+)?["A-Za-z_]/i.test(t)) {
      add('TRUNCATE', 'Borra filas concretas con DELETE ... WHERE en una prueba o usa datos de prueba únicos por ejecución.');
    }
  }
  if (/\[\s*(?:system\.)?io\.directory\s*\]::delete\s*\([^)]*,\s*(?:\$true|1)\s*\)/i.test(text) || /\.delete\(\s*\$true\s*\)/i.test(text)) {
    add('[IO.Directory]::Delete recursivo', 'Usa npm run clean para limpiar artefactos.');
  }
  if (opts.scripting) {
    if (/\b(?:rmSync|rmdirSync|rm|rmdir)\s*\([^)]*recursive\s*:\s*(?:true|!0|1)/i.test(text) || /\bshutil\.rmtree\b/i.test(text) || /\brimraf\b/i.test(text)) {
      add('borrado recursivo desde un script', 'Usa npm run clean para limpiar artefactos, o borra archivos concretos.');
    }
  }

  let anyDelete = false;
  for (const toks of looseSegments(text)) {
    const n = toks.length;
    const bits = toks.map(tokenBits);
    const names = toks.map(commandName);
    // Sufijos: suf[k] = OR de bits de toks[k..n-1].
    const suf = new Int32Array(n + 1);
    for (let k = n - 1; k >= 0; k--) suf[k] = suf[k + 1] | bits[k];
    // git: cualquier "push/reset/clean" (o alias.x=push) tras "git" con sus opciones detrás.
    const gitAt = new Int32Array(n + 1); // bits de findings git a partir de k
    for (let k = n - 1; k >= 0; k--) {
      const t = toks[k].toLowerCase();
      const sub = /(?:^|=)(push|reset|clean)$/.exec(t);
      let g = 0;
      if (sub) {
        const after = suf[k + 1];
        if (sub[1] === 'push' && after & F.PUSH_FORCE) g |= 1;
        if (sub[1] === 'push' && after & F.PUSH_DELETE) g |= 8;
        if (sub[1] === 'reset' && after & F.HARD) g |= 2;
        if (sub[1] === 'clean' && after & F.CLEAN_FORCE) g |= 4;
      }
      gitAt[k] = gitAt[k + 1] | g;
    }
    // supabase db reset --linked|--db-url
    const resetAfter = new Uint8Array(n + 1);
    const dbResetAfter = new Uint8Array(n + 1);
    for (let k = n - 1; k >= 0; k--) {
      const t = toks[k].toLowerCase();
      resetAfter[k] = resetAfter[k + 1] || t === 'reset' ? 1 : 0;
      dbResetAfter[k] = dbResetAfter[k + 1] || (t === 'db' && resetAfter[k + 1]) ? 1 : 0;
    }

    let gitDone = false;
    let supaDone = false;
    for (let k = 0; k < n; k++) {
      const name = names[k];
      if (DELETE_FAMILY.has(name)) {
        anyDelete = true;
        const fl = suf[k + 1];
        if (fl & F.RECURSE && fl & F.FORCE) add(`${toks[k]} recursivo y forzado`, FIX_CLEAN);
        if (CMD_DELETE.has(name) && fl & F.SLASH_S && fl & F.SLASH_Q) add(`${toks[k]} /s /q`, 'Borra archivos concretos, o usa npm run clean para limpiar artefactos.');
      } else if (name === 'robocopy' && suf[k + 1] & F.MIRROR) {
        add('robocopy /MIR o /PURGE (borra en el destino)', FIX_CLEAN);
      } else if (name === 'find' && suf[k + 1] & F.DELETE_OPT) {
        add('find -delete', FIX_CLEAN);
      } else if (name === 'git' && !gitDone) {
        gitDone = true;
        const g = gitAt[k + 1];
        if (g & 1) add('git push forzado', FIX_PUSH);
        if (g & 8) add('git push que borra una rama remota', 'Las ramas remotas no las borra un agente: las limpia una persona o el bus tras fusionar.');
        if (g & 2) add('git reset --hard', 'Usa git stash, git restore <archivo> o git reset --soft/--mixed, que no destruyen trabajo.');
        if (g & 4) add('git clean forzado', 'Revisa con git clean -n y borra archivos concretos, o usa npm run clean.');
      } else if (name === 'supabase' && !supaDone) {
        supaDone = true;
        if (dbResetAfter[k + 1] && suf[k + 1] & F.LINKED) {
          add('supabase db reset --linked', 'Resetea solo la base local (supabase db reset sin --linked ni --db-url); los proyectos remotos se cambian con migraciones.');
        }
      } else if (name === 'gh') {
        const seg = toks.slice(k + 1).join(' ').toLowerCase();
        if (/(?:^|\s)repo\s+delete\b/.test(seg)) add('gh repo delete', 'Un agente no borra repositorios.');
        if (/(?:^|\s)api\b/.test(seg) && /(?:^|\s)(?:-x\s*|--method[=\s]+)delete\b/.test(seg)) add('gh api con DELETE', 'Un agente no borra recursos de GitHub; pídeselo a una persona.');
        break; // el resto del segmento ya se revisó
      }
    }
  }
  // Splatting de PowerShell: $o=@{Recurse=$true;Force=$true}; Remove-Item x @o
  if (anyDelete && /\brecurse\s*=\s*\$?(?:true|1)\b/i.test(text) && /\bforce\s*=\s*\$?(?:true|1)\b/i.test(text)) {
    add('Remove-Item recursivo y forzado (parámetros en una tabla)', FIX_CLEAN);
  }
  return found;
}

// ---------------------------------------------------------------------------
// Lectura estricta para R8
// ---------------------------------------------------------------------------

const NULL_SINKS = /^(?:\/dev\/null|\$null|nul)$/i;

/**
 * Divide un comando en partes respetando comillas. Devuelve
 * { parts: string[], problems: string[] }. problems recoge redirecciones de
 * escritura y construcciones que esconden comandos.
 */
export function strictParts(command, depth = 0) {
  const text = String(command);
  // Anidamiento acotado: cada nivel se vuelve a recorrer, así el coste sigue siendo lineal.
  if (depth > 16) return { parts: [], problems: ['anidamiento excesivo de subexpresiones'] };
  const parts = [];
  const problems = [];
  let cur = '';
  let quote = null;
  let i = 0;
  const flush = () => {
    if (cur.trim()) parts.push(cur.trim());
    cur = '';
  };
  const readTarget = (from) => {
    let k = from;
    while (k < text.length && /[ \t]/.test(text[k])) k++;
    let t = '';
    if (text[k] === '"' || text[k] === "'") {
      const q = text[k];
      const end = text.indexOf(q, k + 1);
      t = text.slice(k + 1, end === -1 ? text.length : end);
      k = end === -1 ? text.length : end + 1;
    } else {
      while (k < text.length && !/[\s;&|<>()]/.test(text[k])) t += text[k++];
    }
    return { target: t, end: k };
  };

  while (i < text.length) {
    const ch = text[i];
    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = null;
      i++;
      continue;
    }
    if (ch === '$' && text[i + 1] === '(') {
      // Subexpresión: se extrae como parte propia (vale en bash y PowerShell, también entre comillas dobles).
      let level = 1;
      let k = i + 2;
      while (k < text.length && level > 0) {
        if (text[k] === '(') level++;
        else if (text[k] === ')') level--;
        k++;
      }
      const inner = text.slice(i + 2, level === 0 ? k - 1 : k);
      const sub = strictParts(inner, depth + 1);
      parts.push(...sub.parts);
      problems.push(...sub.problems);
      problems.push('sustitución de comando $( )');
      cur += ' ';
      i = k;
      continue;
    }
    if (ch === '`') {
      const end = text.indexOf('`', i + 1);
      const inner = text.slice(i + 1, end === -1 ? text.length : end);
      const sub = strictParts(inner, depth + 1);
      parts.push(...sub.parts);
      problems.push(...sub.problems);
      problems.push('comillas invertidas (`)');
      cur += ' ';
      i = end === -1 ? text.length : end + 1;
      continue;
    }
    if (quote === '"') {
      cur += ch;
      if (ch === '"') quote = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      i++;
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '\r') {
      flush();
      i++;
      continue;
    }
    if (ch === '&') {
      if (text[i + 1] === '>') {
        problems.push('redirección &>');
        const r = readTarget(text[i + 2] === '>' ? i + 3 : i + 2);
        i = r.end;
        continue;
      }
      flush();
      i += text[i + 1] === '&' ? 2 : 1;
      continue;
    }
    if (ch === '|') {
      flush();
      i += text[i + 1] === '|' ? 2 : 1;
      continue;
    }
    if (ch === '<' && text[i + 1] === '(') {
      problems.push('sustitución de proceso <( )');
      i += 2;
      continue;
    }
    if (ch === '(') {
      // Subexpresión de PowerShell (Get-Content (Copy-Item a b)) o subshell de bash.
      let level = 1;
      let k = i + 1;
      while (k < text.length && level > 0) {
        if (text[k] === '(') level++;
        else if (text[k] === ')') level--;
        k++;
      }
      const sub = strictParts(text.slice(i + 1, level === 0 ? k - 1 : k), depth + 1);
      parts.push(...sub.parts);
      problems.push(...sub.problems);
      problems.push('subexpresión ( )');
      cur += ' ';
      i = k;
      continue;
    }
    if (ch === '>') {
      if (text[i + 1] === '(') {
        problems.push('sustitución de proceso >( )');
        i += 2;
        continue;
      }
      // Quita el descriptor ya copiado (2>, 1>) de la parte actual.
      cur = cur.replace(/\d$/, '');
      let k = i + 1;
      if (text[k] === '>') k++;
      if (text[k] === '&') {
        // Duplicado de descriptor (2>&1, >&2, >&-): no escribe en archivos.
        // Pero >&archivo en bash redirige stdout y stderr a ese archivo.
        let d = k + 1;
        while (d < text.length && /[0-9-]/.test(text[d])) d++;
        if (d > k + 1 && (d >= text.length || /[\s;&|<>()]/.test(text[d]))) {
          i = d;
          continue;
        }
        const r = readTarget(k + 1);
        if (!NULL_SINKS.test(r.target)) problems.push(`redirección a "${r.target || '?'}"`);
        i = r.end;
        continue;
      }
      const r = readTarget(k);
      if (!NULL_SINKS.test(r.target)) problems.push(`redirección a "${r.target || '?'}"`);
      i = r.end;
      continue;
    }
    cur += ch;
    i++;
  }
  flush();
  return { parts, problems };
}

/** Texto fuera de comillas simples y dobles (para buscar palabras clave). */
export function unquotedText(command) {
  return String(command).replace(/'[^']*'|"(?:[^"\\`]|\\.|`.)*"/g, ' ');
}

const WRITE_CMDLETS = /(?:^|[\s;&|(])(Out-File|Set-Content|Add-Content|New-Item|Tee-Object|tee)(?=$|[\s;&|)])/i;

/** Primer cmdlet o comando de escritura que aparece fuera de comillas, o null. */
export function writeCmdletIn(command) {
  const m = WRITE_CMDLETS.exec(unquotedText(command));
  return m ? m[1] : null;
}

// ---------------------------------------------------------------------------
// Heurística de escritura para R6 y R3(c) en comandos
// ---------------------------------------------------------------------------

const WRITE_WORDS = new Set([
  'out-file', 'set-content', 'add-content', 'new-item', 'tee-object', 'tee', 'cp', 'mv', 'copy', 'move', 'copy-item',
  'move-item', 'rename-item', 'ren', 'rename', 'touch', 'truncate', 'dd', 'install', 'ln', 'rm', 'del', 'erase',
  'remove-item', 'ri', 'ni', 'sc', 'ac', 'xcopy', 'robocopy', 'cpi', 'mi', 'rni', 'clc', 'clear-content',
  'mklink', 'fsutil', 'icacls', 'attrib', 'chmod', 'chown', 'patch', 'unzip', 'tar', 'expand-archive', 'set-itemproperty',
  // Descargas a archivo (curl -o, wget -O, Invoke-WebRequest -OutFile).
  'curl', 'wget', 'invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm',
]);
// Opciones que vuelcan la salida de un comando en un archivo (red team F0-009):
// git diff|log|show --output, vitest --outputFile, node --test
// --test-reporter-destination, tsc --outFile/--outDir, -OutFile de PowerShell...
// Varias van en la lista "allow" de .claude/settings.json (git diff *, npx
// vitest *, node --test *): sin esto, "git diff --output=.claude/settings.json"
// pisaba la configuración de hooks sin que R6 lo viera.
const OUTPUT_FLAG = /(?:^|[\s;&|(])(?:--(?:output(?:-file|-dir(?:ectory)?)?|outputFile(?:\.[A-Za-z]+)?|out-?file|out-?dir|test-reporter-destination|(?:coverage\.)?reportsDirectory|tsBuildInfoFile|generateTrace|log-?file)|-OutFile)(?=[\s=:]|$)/i;
// Escrituras desde .NET, Node o Python dentro de un comando.
const SCRIPT_WRITE = /\b(?:WriteAll(?:Text|Lines|Bytes)|AppendAll(?:Text|Lines)|File\]::(?:Create|Copy|Move|Replace|Open(?:Write)?)|writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|copyFileSync|copyFile|renameSync|cpSync|symlinkSync|linkSync|write_text|write_bytes|shutil\.(?:copy\w*|move))\b|\bopen\s*\([^)]*,\s*['"][wax]/i;

/** true si el comando parece escribir o borrar archivos. */
export function looksLikeWrite(command) {
  const text = String(command);
  // Redirección real (no 2>&1, >&- ni a /dev/null, $null o NUL; sí >&archivo).
  const redirect = /(?:^|[^-=<>])>{1,2}(&?)\s*("?)([^\s"'|;&)]+)/g;
  let m;
  while ((m = redirect.exec(text))) {
    if (m[1] === '&' && /^(?:\d+|-)$/.test(m[3])) continue;
    if (!NULL_SINKS.test(m[3])) return true;
  }
  if (/\bsed\s+(?:-[a-z]*i|--in-place)/i.test(text)) return true;
  if (SCRIPT_WRITE.test(text)) return true;
  if (OUTPUT_FLAG.test(text)) return true;
  for (const toks of looseSegments(text)) {
    for (const t of toks) if (WRITE_WORDS.has(commandName(t))) return true;
  }
  return false;
}
