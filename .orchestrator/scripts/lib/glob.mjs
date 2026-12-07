// Coincidencia de patrones glob para allowed_files y reglas del guardrail.
// Rutas y patrones relativos al repo, con '/' como separador.
//
// Soporta:  **  (cualquier número de segmentos, incluido cero)
//           *   (cualquier texto sin '/')
//           ?   (un carácter que no sea '/')
//           {a,b,c} (alternativas, sin anidar)
// Todo lo demás es literal, incluidos ( ) [ ] + . que aparecen en rutas de Next.js
// como src/app/(hud)/**. La comparación distingue mayúsculas.

const cache = new Map();

function escapeLiteral(ch) {
  return /[\\^$.*+?()[\]{}|/]/.test(ch) ? '\\' + ch : ch;
}

/** Convierte un patrón glob en una RegExp anclada. */
export function globToRegExp(pattern) {
  if (cache.has(pattern)) return cache.get(pattern);
  let p = String(pattern).replace(/\\/g, '/').replace(/^\.\//, '');
  let re = '';
  for (let i = 0; i < p.length; i++) {
    const ch = p[i];
    if (ch === '*') {
      if (p[i + 1] === '*') {
        const prevIsSep = i === 0 || p[i - 1] === '/';
        const nextIsSep = p[i + 2] === '/';
        const atEnd = i + 2 === p.length;
        if (prevIsSep && nextIsSep) {
          re += '(?:.*/)?'; // "**/" : cero o más segmentos completos
          i += 2;
        } else if (prevIsSep && atEnd) {
          re += '.*'; // "/**" final: todo lo que haya debajo
          i += 1;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else if (ch === '{') {
      const close = p.indexOf('}', i);
      if (close === -1) {
        re += '\\{';
      } else {
        const alts = p.slice(i + 1, close).split(',').map((a) => [...a].map(escapeLiteral).join(''));
        re += '(?:' + alts.join('|') + ')';
        i = close;
      }
    } else {
      re += escapeLiteral(ch);
    }
  }
  const rx = new RegExp('^' + re + '$');
  cache.set(pattern, rx);
  return rx;
}

/** true si la ruta coincide con el patrón. */
export function matchGlob(path, pattern) {
  return globToRegExp(pattern).test(String(path).replace(/\\/g, '/').replace(/^\.\//, ''));
}

/** true si la ruta coincide con alguno de los patrones. */
export function matchesAny(path, patterns) {
  return (patterns || []).some((pt) => matchGlob(path, pt));
}

/**
 * true si dos listas de patrones PUEDEN solaparse. Aproximación conservadora:
 * compara el prefijo literal (hasta el primer comodín) de cada par; si uno es
 * prefijo del otro, se consideran solapados. Sirve para impedir reclamar dos
 * tickets que podrían tocar los mismos archivos.
 */
export function patternsMayOverlap(a, b) {
  const lit = (pt) => {
    const s = String(pt).replace(/\\/g, '/').replace(/^\.\//, '');
    const idx = s.search(/[*?{]/);
    return idx === -1 ? s : s.slice(0, idx);
  };
  for (const x of a || []) {
    for (const y of b || []) {
      const lx = lit(x);
      const ly = lit(y);
      if (lx.startsWith(ly) || ly.startsWith(lx)) return true;
    }
  }
  return false;
}
