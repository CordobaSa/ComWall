// Normalización de texto contra trucos de ofuscación (red team de F0-004).
//
// Dos usos:
// - wordForms(): para R1 (jerga). NFKC (letras de ancho completo y ligaduras),
//   sin caracteres invisibles (U+200B.., guion blando) y con los homoglifos
//   cirílicos y griegos más comunes plegados a latín; además una variante sin
//   guiones entre letras ("Web-hook" -> "Webhook").
// - normalizeForScan(): para R2/R3 y la heurística de escritura de comandos.
//   Une literales concatenados ('a' + 'b', "a"'b'), decodifica %XX, \uXXXX,
//   \u{...} y \xXX, convierte las barras invertidas en '/', quita los
//   escapes inocuos de PowerShell (gm`ail) y los invisibles, y aplica NFKC.
//   Devuelve además el índice original de cada carácter para conservar los
//   números de línea.
//
// Lo que NO se intenta (documentado en el informe de F0-004): expresiones
// calculadas (String.fromCharCode, join de arrays, variables), entidades HTML,
// letras separadas por puntos o espacios ("A.P.I.", "T o k e n").

const INVISIBLE = /[­͏؜ᅟᅠ឴឵᠋-᠎​-‏‪-‮⁠-⁤⁪-⁯︀-️﻿]/gu;

// Homoglifos cirílicos y griegos que se confunden con letras latinas. La
// interfaz es solo español e inglés, así que plegarlos no causa falsos positivos.
const CONFUSABLES = {
  'А': 'A', 'В': 'B', 'Е': 'E', 'К': 'K', 'М': 'M', 'Н': 'H', 'О': 'O', 'Р': 'P', 'С': 'C', 'Т': 'T', 'Х': 'X', 'І': 'I', 'Ј': 'J', 'Ѕ': 'S', 'Ү': 'Y',
  'а': 'a', 'е': 'e', 'о': 'o', 'р': 'p', 'с': 'c', 'у': 'y', 'х': 'x', 'і': 'i', 'ј': 'j', 'ѕ': 's', 'һ': 'h', 'ԁ': 'd', 'ԛ': 'q', 'ԝ': 'w',
  'Α': 'A', 'Β': 'B', 'Ε': 'E', 'Ζ': 'Z', 'Η': 'H', 'Ι': 'I', 'Κ': 'K', 'Μ': 'M', 'Ν': 'N', 'Ο': 'O', 'Ρ': 'P', 'Τ': 'T', 'Υ': 'Y', 'Χ': 'X',
  'ο': 'o', 'ν': 'v', 'ρ': 'p', 'κ': 'k', 'τ': 't', 'ι': 'i',
};
const CONFUSABLE_RE = new RegExp(`[${Object.keys(CONFUSABLES).join('')}]`, 'gu');

/** NFKC + sin invisibles + homoglifos plegados. */
export function normalizeWords(value) {
  const s = String(value);
  // eslint-disable-next-line no-control-regex
  if (/^[\x00-\x7F]*$/.test(s)) return s;
  return s.normalize('NFKC').replace(INVISIBLE, '').replace(CONFUSABLE_RE, (c) => CONFUSABLES[c]);
}

/** Variantes de un texto para buscar palabras: normalizado y sin guiones entre letras. */
export function wordForms(value) {
  const norm = normalizeWords(value);
  const forms = [norm];
  const dehyphen = norm.replace(/(?<=\p{L})[-‐-―−](?=\p{L})/gu, '');
  if (dehyphen !== norm) forms.push(dehyphen);
  return forms;
}

const QUOTES = new Set(["'", '"', '`']);
// Unión de literales: comilla de cierre, '+' opcional con espacios, comilla de apertura.
const JOINT = /['"`](?:[ \t\r\n]*\+[ \t\r\n]*|)['"`]/y;
const TEMPLATE_LIT = /\$\{\s*(['"])([^'"\n]{0,200})\1\s*\}/y;
const HEX2 = /^[0-9A-Fa-f]{2}$/;
const HEX4 = /^[0-9A-Fa-f]{4}$/;
// Caracteres que obligan a la pasada lenta.
// eslint-disable-next-line no-control-regex
const NEEDS_WORK = /['"`%\\\u0080-￿]/;

/**
 * Texto normalizado para buscar patrones (R2, R3, menciones en comandos).
 * @returns {{ text: string, map: Int32Array|null }} map[k] = índice original del carácter k (null si no cambió).
 */
export function normalizeForScan(input) {
  const src = String(input);
  if (!NEEDS_WORK.test(src)) return { text: src, map: null };
  const n = src.length;
  const out = [];
  const map = new Int32Array(n + 1);
  let len = 0;
  const push = (s, at) => {
    for (let k = 0; k < s.length; k++) {
      out.push(s[k]);
      map[len++] = at;
    }
  };
  let i = 0;
  while (i < n) {
    const ch = src[i];
    if (ch === '$' && src[i + 1] === '{') {
      // `...${'gmail'}...`: un literal dentro de una plantilla vale su texto.
      TEMPLATE_LIT.lastIndex = i;
      const m = TEMPLATE_LIT.exec(src);
      if (m) {
        push(m[2], i);
        i += m[0].length;
        continue;
      }
    }
    if (QUOTES.has(ch)) {
      JOINT.lastIndex = i;
      const m = JOINT.exec(src);
      if (m) {
        i += m[0].length;
        continue;
      }
      // Escape inocuo de PowerShell dentro de una palabra: gm`ail == gmail.
      if (ch === '`' && /[A-Za-z0-9./:_-]/.test(src[i + 1] || '') && !/[abefnrtuv0]/.test(src[i + 1])) {
        i++;
        continue;
      }
      push(ch, i);
      i++;
      continue;
    }
    if (ch === '%' && HEX2.test(src.slice(i + 1, i + 3))) {
      const code = parseInt(src.slice(i + 1, i + 3), 16);
      if (code >= 0x20 && code <= 0x7e) {
        push(String.fromCharCode(code), i);
        i += 3;
        continue;
      }
    }
    if (ch === '\\') {
      const e = src[i + 1];
      if (e === 'u' && src[i + 2] === '{') {
        const close = src.indexOf('}', i + 3);
        const hex = close === -1 ? '' : src.slice(i + 3, close);
        if (/^[0-9A-Fa-f]{1,6}$/.test(hex) && parseInt(hex, 16) <= 0x10ffff) {
          push(String.fromCodePoint(parseInt(hex, 16)), i);
          i = close + 1;
          continue;
        }
      }
      if (e === 'u' && HEX4.test(src.slice(i + 2, i + 6))) {
        push(String.fromCharCode(parseInt(src.slice(i + 2, i + 6), 16)), i);
        i += 6;
        continue;
      }
      if (e === 'x' && HEX2.test(src.slice(i + 2, i + 4))) {
        push(String.fromCharCode(parseInt(src.slice(i + 2, i + 4), 16)), i);
        i += 4;
        continue;
      }
      // Una o más barras invertidas: separador de ruta.
      let k = i;
      while (src[k] === '\\') k++;
      push('/', i);
      i = k;
      continue;
    }
    const code = ch.charCodeAt(0);
    if (code >= 0x80) {
      const cp = src.codePointAt(i);
      const s = String.fromCodePoint(cp);
      INVISIBLE.lastIndex = 0;
      if (!INVISIBLE.test(s)) push(s.normalize('NFKC'), i);
      INVISIBLE.lastIndex = 0;
      i += s.length;
      continue;
    }
    push(ch, i);
    i++;
  }
  map[len] = n;
  return { text: out.join(''), map: map.subarray(0, len + 1) };
}
