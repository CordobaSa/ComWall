// Escaneo léxico ligero de JS/TS/JSON para el guardrail (sin dependencias).
//
// scanJs(src) devuelve:
//   literals: [{ value, line, isKey }]  literales '...', "..." y `...` con los
//             escapes decodificados (\uXXXX, \x41, ...). En las plantillas se
//             conservan solo las partes estáticas, separadas por un espacio.
//             isKey = el literal es una clave de objeto ('{' o ',' antes y ':'
//             después), como en JSON o en { 'clave': 'valor' }.
//             start/end = posición en el código fuente. En las plantillas,
//             joined = partes estáticas unidas sin espacio, sustituyendo cada
//             ${'literal'} por su valor (`To${'ke'}n` -> "Token").
//   code:     el texto con los comentarios sustituidos por espacios (se
//             conservan los saltos de línea, así los números de línea valen).
//
// No es un parser completo: está pensado para archivos de mensajes y para
// localizar imports. Ante código raro se equivoca hacia "hay un literal".

const REGEX_PREFIX_WORDS = new Set([
  'return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'yield', 'await', 'instanceof',
]);
const REGEX_PREFIX_CHARS = new Set(['', '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^']);

function isIdentChar(ch) {
  return /[\p{L}\p{N}_$]/u.test(ch);
}

/** Decodifica el escape que empieza en src[j] === '\\'. Devuelve { text, end }. */
function decodeEscape(src, j) {
  const e = src[j + 1];
  if (e === undefined) return { text: '', end: j + 1 };
  switch (e) {
    case 'n': return { text: '\n', end: j + 2 };
    case 't': return { text: '\t', end: j + 2 };
    case 'r': return { text: '\r', end: j + 2 };
    case 'b': return { text: '\b', end: j + 2 };
    case 'f': return { text: '\f', end: j + 2 };
    case 'v': return { text: '\v', end: j + 2 };
    case '0': return { text: '\0', end: j + 2 };
    case '\r': return { text: '', end: src[j + 2] === '\n' ? j + 3 : j + 2 };
    case '\n': return { text: '', end: j + 2 };
    case 'x': {
      const hex = src.slice(j + 2, j + 4);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) return { text: String.fromCharCode(parseInt(hex, 16)), end: j + 4 };
      return { text: 'x', end: j + 2 };
    }
    case 'u': {
      if (src[j + 2] === '{') {
        const close = src.indexOf('}', j + 3);
        const hex = close === -1 ? '' : src.slice(j + 3, close);
        if (/^[0-9a-fA-F]{1,6}$/.test(hex)) {
          const cp = parseInt(hex, 16);
          if (cp <= 0x10ffff) return { text: String.fromCodePoint(cp), end: close + 1 };
        }
        return { text: 'u', end: j + 2 };
      }
      const hex = src.slice(j + 2, j + 6);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) return { text: String.fromCharCode(parseInt(hex, 16)), end: j + 6 };
      return { text: 'u', end: j + 2 };
    }
    default:
      return { text: e, end: j + 2 };
  }
}

function joinTemplate(t) {
  let s = '';
  for (let k = 0; k < t.parts.length; k++) s += t.parts[k] + (k < t.subs.length ? t.subs[k] : '');
  return s;
}

function countNewlines(s) {
  let c = 0;
  for (let k = 0; k < s.length; k++) if (s.charCodeAt(k) === 10) c++;
  return c;
}

export function scanJs(src) {
  const text = String(src);
  const n = text.length;
  const literals = [];
  const out = [];
  let i = 0;
  let line = 1;
  let prevSig = ''; // último carácter significativo de código ('w' = identificador, 's' = literal)
  let prevWord = '';
  const tstack = []; // plantillas abiertas: { parts, cur, line, inExpr, depth }
  let mode = 'code';

  const emit = (raw) => {
    out.push(raw);
    line += countNewlines(raw);
  };
  const blank = (raw) => {
    out.push(raw.replace(/[^\n]/g, ' '));
    line += countNewlines(raw);
  };

  const nextSignificant = (from) => {
    let k = from;
    for (;;) {
      while (k < n && /\s/.test(text[k])) k++;
      if (text[k] === '/' && text[k + 1] === '/') {
        while (k < n && text[k] !== '\n') k++;
        continue;
      }
      if (text[k] === '/' && text[k + 1] === '*') {
        const end = text.indexOf('*/', k + 2);
        k = end === -1 ? n : end + 2;
        continue;
      }
      return text[k];
    }
  };

  while (i < n) {
    if (mode === 'template') {
      const t = tstack[tstack.length - 1];
      const ch = text[i];
      if (ch === '\\') {
        const r = decodeEscape(text, i);
        t.cur += r.text;
        emit(text.slice(i, r.end));
        i = r.end;
      } else if (ch === '`') {
        t.parts.push(t.cur);
        literals.push({ value: t.parts.join(' '), joined: joinTemplate(t), line: t.line, isKey: false, start: t.start, end: i + 1 });
        tstack.pop();
        emit('`');
        i++;
        mode = 'code';
        prevSig = 's';
      } else if (ch === '$' && text[i + 1] === '{') {
        t.parts.push(t.cur);
        t.cur = '';
        t.inExpr = true;
        t.depth = 0;
        t.exprStart = i + 2;
        t.exprLits = literals.length;
        emit('${');
        i += 2;
        mode = 'code';
        prevSig = '{';
      } else {
        t.cur += ch;
        emit(ch);
        i++;
      }
      continue;
    }

    const ch = text[i];
    const nx = text[i + 1];

    if (ch === '/' && nx === '/') {
      let end = text.indexOf('\n', i);
      if (end === -1) end = n;
      blank(text.slice(i, end));
      i = end;
      continue;
    }
    if (ch === '/' && nx === '*') {
      const close = text.indexOf('*/', i + 2);
      const end = close === -1 ? n : close + 2;
      blank(text.slice(i, end));
      i = end;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const startLine = line;
      const before = prevSig;
      let j = i + 1;
      let value = '';
      while (j < n) {
        const c = text[j];
        if (c === '\\') {
          const r = decodeEscape(text, j);
          value += r.text;
          j = r.end;
          continue;
        }
        if (c === ch) {
          j++;
          break;
        }
        if (c === '\n') break; // sin cerrar: se corta en la línea
        value += c;
        j++;
      }
      const isKey = (before === '{' || before === ',') && nextSignificant(j) === ':';
      literals.push({ value, line: startLine, isKey, start: i, end: j });
      emit(text.slice(i, j));
      i = j;
      prevSig = 's';
      continue;
    }
    if (ch === '`') {
      tstack.push({ parts: [], subs: [], cur: '', line, inExpr: false, depth: 0, start: i, exprStart: 0, exprLits: 0 });
      emit('`');
      i++;
      mode = 'template';
      continue;
    }
    if (ch === '/' && (REGEX_PREFIX_CHARS.has(prevSig) || (prevSig === 'w' && REGEX_PREFIX_WORDS.has(prevWord)))) {
      // Literal de expresión regular: se copia tal cual hasta la barra de cierre.
      let j = i + 1;
      let inClass = false;
      while (j < n && text[j] !== '\n') {
        const c = text[j];
        if (c === '\\') {
          j += 2;
          continue;
        }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) {
          j++;
          break;
        }
        j++;
      }
      while (j < n && /[a-z]/i.test(text[j])) j++;
      emit(text.slice(i, j));
      i = j;
      prevSig = 's';
      continue;
    }
    if (ch === '{' && tstack.length && tstack[tstack.length - 1].inExpr) {
      tstack[tstack.length - 1].depth++;
    }
    if (ch === '}' && tstack.length && tstack[tstack.length - 1].inExpr) {
      const t = tstack[tstack.length - 1];
      if (t.depth === 0) {
        // ${'literal'}: se sustituye por su valor en `joined`.
        const expr = text.slice(t.exprStart, i).trim();
        const only = literals.length === t.exprLits + 1 ? literals[literals.length - 1] : null;
        t.subs.push(only && text.slice(only.start, only.end) === expr ? (only.joined ?? only.value) : '');
        t.inExpr = false;
        emit('}');
        i++;
        mode = 'template';
        continue;
      }
      t.depth--;
    }
    if (isIdentChar(ch)) {
      let j = i + 1;
      while (j < n && isIdentChar(text[j])) j++;
      prevWord = text.slice(i, j);
      prevSig = 'w';
      emit(prevWord);
      i = j;
      continue;
    }
    emit(ch);
    if (!/\s/.test(ch)) prevSig = ch;
    i++;
  }

  // Plantillas sin cerrar: se entregan igualmente (mejor revisar de más).
  while (tstack.length) {
    const t = tstack.pop();
    t.parts.push(t.cur);
    literals.push({ value: t.parts.join(' '), joined: joinTemplate(t), line: t.line, isKey: false, start: t.start, end: n });
  }

  return { literals, code: out.join('') };
}

/**
 * Cadenas de literales concatenados con '+' ('Tu To' + 'ken'). Devuelve
 * [{ value, line }] solo para cadenas de dos o más literales. `code` es el
 * código devuelto por scanJs (mismas posiciones que el original).
 */
export function literalChains(literals, code) {
  const sorted = literals.filter((l) => typeof l.start === 'number').sort((a, b) => a.start - b.start);
  const chains = [];
  let cur = null;
  for (const lit of sorted) {
    const val = lit.joined ?? lit.value;
    if (cur && lit.start >= cur.end && /^\s*\+\s*$/.test(code.slice(cur.end, lit.start))) {
      cur.value += val;
      cur.count++;
      cur.end = lit.end;
      continue;
    }
    if (cur && lit.start < cur.end) continue; // literal anidado en una plantilla
    if (cur && cur.count > 1) chains.push({ value: cur.value, line: cur.line });
    cur = { value: val, line: lit.line, end: lit.end, count: 1 };
  }
  if (cur && cur.count > 1) chains.push({ value: cur.value, line: cur.line });
  return chains;
}
