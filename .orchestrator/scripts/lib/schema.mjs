// Validador mínimo de JSON Schema, sin dependencias.
//
// Palabras clave: type (incluido "integer" y listas), required, properties,
// additionalProperties (booleano o esquema), propertyNames, enum, const,
// pattern, minLength, maxLength, minimum, maximum, items, minItems, maxItems,
// uniqueItems, oneOf, anyOf y $ref. Los $ref pueden ser locales
// ("#/$defs/x") o apuntar a otro esquema de la misma carpeta
// ("envelope.schema.json" o "envelope.schema.json#/$defs/x").
// Las palabras clave de cada tipo solo se aplican a valores de ese tipo, como
// en JSON Schema: {"type":["object","null"], "required":[...]} acepta null.
//
// Los errores llevan la ruta JSON del valor ($.tickets[0].id) y un mensaje en
// español pensado para que un agente sepa qué corregir.

import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Carpeta de esquemas del checkout que contiene este script. */
export const SCHEMAS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'schemas');

export class SchemaError extends Error {
  constructor(label, errors) {
    super(`${label} no cumple el esquema:\n${formatErrors(errors)}`);
    this.name = 'SchemaError';
    this.errors = errors;
  }
}

const registry = new Map(); // nombre de archivo -> esquema

/** Registra un esquema con nombre (p. ej. "envelope.schema.json"). */
export function registerSchema(name, schema) {
  registry.set(name, schema);
}

/** Carga (y cachea) todos los *.schema.json de `dir`. */
export function loadSchemas(dir = SCHEMAS_DIR) {
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.schema.json') || registry.has(f)) continue;
    registerSchema(f, JSON.parse(readFileSync(join(dir, f), 'utf8')));
  }
  return registry;
}

/** Devuelve el esquema "<name>.schema.json" (name sin extensión o con ella). */
export function getSchema(name) {
  const file = name.endsWith('.schema.json') ? name : `${name}.schema.json`;
  if (!registry.has(file)) loadSchemas();
  const schema = registry.get(file);
  if (!schema) throw new Error(`Esquema desconocido: ${file} (busca en ${SCHEMAS_DIR})`);
  return schema;
}

function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (Number.isInteger(v)) return 'integer';
  return typeof v; // number | string | boolean | object | undefined | ...
}

function typeMatches(v, t) {
  const actual = typeOf(v);
  if (t === actual) return true;
  if (t === 'number' && actual === 'integer') return true;
  return false;
}

function pathKey(path, key) {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
}

function show(v) {
  const s = JSON.stringify(v);
  if (s === undefined) return String(v);
  return s.length > 60 ? s.slice(0, 57) + '...' : s;
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
}

function resolvePointer(doc, pointer) {
  let node = doc;
  for (const raw of pointer.split('/').filter(Boolean)) {
    const part = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (node === null || typeof node !== 'object' || !(part in node)) return undefined;
    node = node[part];
  }
  return node;
}

function resolveRef(ref, rootSchema) {
  const [file, frag = ''] = ref.split('#');
  const doc = file ? getSchema(file) : rootSchema;
  const target = frag ? resolvePointer(doc, frag) : doc;
  if (target === undefined) throw new Error(`$ref sin resolver: ${ref}`);
  return { schema: target, root: doc };
}

function check(schema, value, path, root, errors) {
  if (schema === true || schema === undefined) return;
  if (schema === false) {
    errors.push({ path, message: 'no se admite ningún valor aquí' });
    return;
  }
  if (schema.$ref) {
    const r = resolveRef(schema.$ref, root);
    check(r.schema, value, path, r.root, errors);
  }

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => typeMatches(value, t))) {
      errors.push({ path, message: `debe ser de tipo ${types.join(' o ')} (es ${typeOf(value)})` });
      return; // el resto de comprobaciones no tiene sentido con el tipo equivocado
    }
  }
  if (schema.const !== undefined && !deepEqual(value, schema.const)) {
    errors.push({ path, message: `debe ser exactamente ${show(schema.const)} (es ${show(value)})` });
  }
  if (schema.enum && !schema.enum.some((e) => deepEqual(e, value))) {
    errors.push({ path, message: `debe ser uno de: ${schema.enum.map(show).join(', ')} (es ${show(value)})` });
  }

  const t = typeOf(value);
  if (t === 'string') {
    const len = [...value].length;
    if (schema.minLength !== undefined && len < schema.minLength) {
      errors.push({ path, message: `debe tener al menos ${schema.minLength} caracteres (tiene ${len})` });
    }
    if (schema.maxLength !== undefined && len > schema.maxLength) {
      errors.push({ path, message: `debe tener como máximo ${schema.maxLength} caracteres (tiene ${len})` });
    }
    if (schema.pattern !== undefined && !new RegExp(schema.pattern, 'u').test(value)) {
      errors.push({ path, message: `no cumple el patrón ${schema.pattern} (es ${show(value)})` });
    }
  }
  if (t === 'integer' || t === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push({ path, message: `debe ser >= ${schema.minimum} (es ${value})` });
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push({ path, message: `debe ser <= ${schema.maximum} (es ${value})` });
    }
  }
  if (t === 'array') {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push({ path, message: `debe tener al menos ${schema.minItems} elementos (tiene ${value.length})` });
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      errors.push({ path, message: `debe tener como máximo ${schema.maxItems} elementos (tiene ${value.length})` });
    }
    if (schema.uniqueItems) {
      for (let i = 0; i < value.length; i++) {
        for (let j = 0; j < i; j++) {
          if (deepEqual(value[i], value[j])) {
            errors.push({ path: `${path}[${i}]`, message: `está repetido (igual que ${path}[${j}])` });
          }
        }
      }
    }
    if (schema.items !== undefined) {
      value.forEach((item, i) => check(schema.items, item, `${path}[${i}]`, root, errors));
    }
  }
  if (t === 'object') {
    for (const key of schema.required || []) {
      if (!Object.hasOwn(value, key)) errors.push({ path: pathKey(path, key), message: 'falta (es obligatorio)' });
    }
    const props = schema.properties || {};
    for (const [key, v] of Object.entries(value)) {
      if (schema.propertyNames !== undefined) {
        const sub = [];
        check(schema.propertyNames, key, pathKey(path, key), root, sub);
        for (const e of sub) errors.push({ path: e.path, message: `nombre de clave no válido: ${e.message}` });
      }
      if (Object.hasOwn(props, key)) {
        check(props[key], v, pathKey(path, key), root, errors);
      } else if (schema.additionalProperties === false) {
        errors.push({ path: pathKey(path, key), message: 'propiedad no permitida' });
      } else if (schema.additionalProperties !== undefined && schema.additionalProperties !== true) {
        check(schema.additionalProperties, v, pathKey(path, key), root, errors);
      }
    }
  }

  if (schema.oneOf) {
    const results = schema.oneOf.map((s) => {
      const sub = [];
      check(s, value, path, root, sub);
      return sub;
    });
    const ok = results.filter((r) => r.length === 0).length;
    if (ok === 0) {
      // El mensaje más útil es el de la alternativa que más se acerca.
      const best = results.reduce((a, b) => (b.length < a.length ? b : a));
      errors.push({ path, message: 'no coincide con ninguna de las alternativas permitidas' });
      errors.push(...best);
    } else if (ok > 1) {
      errors.push({ path, message: `coincide con ${ok} alternativas y debe coincidir con una sola` });
    }
  }
  if (schema.anyOf) {
    const results = schema.anyOf.map((s) => {
      const sub = [];
      check(s, value, path, root, sub);
      return sub;
    });
    if (!results.some((r) => r.length === 0)) {
      const best = results.reduce((a, b) => (b.length < a.length ? b : a));
      errors.push({ path, message: 'no coincide con ninguna de las alternativas permitidas' });
      errors.push(...best);
    }
  }
}

/**
 * Valida `value` contra `schema` (objeto o nombre registrado).
 * Devuelve la lista de errores [{path, message}] (vacía si es válido).
 */
export function validate(schema, value) {
  const s = typeof schema === 'string' ? getSchema(schema) : schema;
  const errors = [];
  check(s, value, '$', s, errors);
  return errors;
}

/** Texto legible de una lista de errores, uno por línea. */
export function formatErrors(errors, max = 20) {
  const lines = errors.slice(0, max).map((e) => `  - ${e.path}: ${e.message}`);
  if (errors.length > max) lines.push(`  - ... y ${errors.length - max} errores más`);
  return lines.join('\n');
}

/** Lanza SchemaError si `value` no cumple el esquema. `label` describe el valor. */
export function assertValid(schema, value, label) {
  const errors = validate(schema, value);
  if (errors.length) {
    const name = label || (typeof schema === 'string' ? schema : schema.title || 'el valor');
    throw new SchemaError(name, errors);
  }
  return value;
}
