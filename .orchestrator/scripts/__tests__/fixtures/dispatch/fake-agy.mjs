#!/usr/bin/env node
// Simulador portable de `agy` headless para las pruebas de revisión (F0-007b).
//
// Imita el formato observado con agy 1.5.25 (docs/adr/0001, fila "agy
// headless, corrección de la ola 2") y rechaza las invocaciones que el agy real
// rechaza, para que una regresión en runAgy se note en las pruebas:
//   - `-p` TOMA UN VALOR: sin valor, o con una opción como valor
//     ("-p --input-format …"), sale con exit 2 y stdout vacío.
//   - `--input-format stream-json` exige `--output-format stream-json` y no se
//     combina con -p (el prompt llega por stdin como NDJSON).
//   - `--print-timeout` exige unidad (duración de Go: 120s, 15m, 1h30m…).
//   - `--json-schema <cadena JSON o ruta>` debe ser un objeto JSON; con él, el
//     evento result lleva structured_output.
//   - Una entrada con BOM (U+FEFF) falla: exit 1 y result ERROR.
// Salida con --output-format stream-json: NDJSON, un evento por línea (init,
// step_update, result). Error del agente: exit 1 y result con status ERROR.
//
// Registra la invocación en FAKE_AGY_LOG y responde según FAKE_AGY_MODE:
//   approve | request_changes | needs_browser_qa   veredicto válido
//   invalid        response en texto libre, sin JSON ni structured_output
//   no_structured  sin structured_output, pero response es el veredicto en JSON
//   bad_schema     structured_output que no cumple verdict.schema.json
//   denied         SUCCESS, response vacío y denied_actions dentro de result
//   denied_top     SUCCESS con denied_actions en el nivel superior del evento
//   error          exit 1 y result con status ERROR
// FAKE_AGY_FLOOD_BYTES=<n> emite antes del result eventos step_update hasta
// sumar unos n bytes (una sesión larga en stream-json).
// El registro incluye las variables VEKTOR_TICKET, VEKTOR_ENVELOPE_ID y
// VEKTOR_ORCHESTRATOR que recibe el proceso (sin distinguir mayúsculas).

import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const raw = readFileSync(0);
const stdin = raw.toString('utf8');
const mode = process.env.FAKE_AGY_MODE || 'approve';

const VALUED = new Set(['-p', '--agent', '--input-format', '--output-format', '--print-timeout', '--json-schema', '--log-file', '--settings']);
const GO_DURATION = /^(?:\d+(?:\.\d+)?(?:ns|us|µs|ms|s|m|h))+$/;

function log(extra) {
  if (!process.env.FAKE_AGY_LOG) return;
  const vektor = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => ['VEKTOR_TICKET', 'VEKTOR_ENVELOPE_ID', 'VEKTOR_ORCHESTRATOR'].includes(k.toUpperCase())),
  );
  appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify({ argv, cwd: process.cwd(), vektor_env: vektor, ...extra }) + '\n');
}

class UsageError extends Error {}

/** Error de uso: exit 2 con stdout vacío, como el agy real con opciones no válidas. */
function usage(message) {
  throw new UsageError(message);
}

try {
  run();
} catch (err) {
  if (!(err instanceof UsageError)) throw err;
  log({ usage_error: err.message, ndjson_user: false, prompt_len: 0, prompt: '' });
  process.stderr.write(`Error: ${err.message}\n`);
  process.exitCode = 2;
}

function run() {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!VALUED.has(k)) usage(`unknown flag: ${k}`);
    if (i + 1 >= argv.length) usage(`flag needs an argument: ${k}`);
    const v = argv[++i];
    if (k === '-p' && v.startsWith('-')) usage(`-p took ${v} as its prompt; pass the prompt as the value of -p or use --input-format stream-json`);
    opts[k] = v;
  }

  const inputFormat = opts['--input-format'] ?? 'text';
  const outputFormat = opts['--output-format'] ?? 'text';
  if (!['text', 'stream-json'].includes(inputFormat)) usage(`invalid --input-format: ${inputFormat}`);
  if (!['text', 'json', 'stream-json'].includes(outputFormat)) usage(`invalid --output-format: ${outputFormat}`);
  if (inputFormat === 'stream-json' && outputFormat !== 'stream-json') usage('--input-format stream-json requires --output-format stream-json');
  if (inputFormat === 'stream-json' && opts['-p'] !== undefined) usage('-p cannot be used with --input-format stream-json');
  if (inputFormat !== 'stream-json' && opts['-p'] === undefined) usage('no prompt: use -p <prompt> or --input-format stream-json');
  if (opts['--print-timeout'] !== undefined && !GO_DURATION.test(opts['--print-timeout'])) {
    usage(`invalid value "${opts['--print-timeout']}" for --print-timeout: missing unit in duration`);
  }

  let schema = null;
  if (opts['--json-schema'] !== undefined) {
    const s = opts['--json-schema'];
    try {
      schema = JSON.parse(existsSync(s) ? readFileSync(s, 'utf8') : s);
    } catch {
      usage('--json-schema is neither valid JSON nor a readable file');
    }
    if (!schema || typeof schema !== 'object' || Array.isArray(schema)) usage('--json-schema must be a JSON object');
  }

  const conversation = `conv-${process.pid}`;
  const events = [];
  const emit = (obj) => events.push(obj);
  const result = (r, code = 0, top = {}) => {
    emit({ event: 'result', ...top, result: { conversation_id: conversation, duration_seconds: 0.1, num_turns: 1, ...r } });
    if (outputFormat === 'stream-json') process.stdout.write(events.map((e) => JSON.stringify(e)).join('\n') + '\n');
    else if (outputFormat === 'json') process.stdout.write(JSON.stringify(events.at(-1).result));
    else process.stdout.write(String(events.at(-1).result.response ?? ''));
    process.exitCode = code;
  };
  const agentError = (error) => result({ status: 'ERROR', response: '', error, finished_reason: 'error' }, 1);

  // Prompt: valor de -p o una línea NDJSON {"event":"user","message":{"content":…}} por stdin.
  let message = null;
  let inputError = null;
  if (inputFormat === 'stream-json') {
    if (raw.includes(Buffer.from([0xef, 0xbb, 0xbf]))) inputError = "invalid character 'U+FEFF' looking for beginning of value";
    else {
      for (const line of stdin.split('\n').filter((l) => l.trim())) {
        try {
          const ev = JSON.parse(line);
          if (ev?.event === 'user' && typeof ev.message?.content === 'string') message = (message ?? '') + ev.message.content;
          else inputError = `unexpected input event: ${String(ev?.event)}`;
        } catch (err) {
          inputError = `invalid input line: ${err.message}`;
        }
      }
      if (message === null && !inputError) inputError = 'no user message on stdin';
    }
  } else message = opts['-p'];

  log({
    ndjson_user: inputFormat === 'stream-json' && message !== null,
    prompt_len: message?.length ?? 0,
    prompt: message ?? stdin.slice(0, 2000),
    json_schema: schema,
    input_error: inputError,
  });
  if (opts['--log-file']) writeFileSync(opts['--log-file'], 'registro simulado de agy\n');

  emit({ event: 'init', conversation_id: conversation, init: { cwd: process.cwd(), tools: ['view_file', 'run_command', 'call_mcp_tool'], permission_mode: 'request-review' } });
  const flood = Number(process.env.FAKE_AGY_FLOOD_BYTES || 0);
  if (flood > 0) {
    const chunk = 'x'.repeat(64 * 1024);
    for (let n = 0; n < flood; n += chunk.length) emit({ event: 'step_update', step_update: { step_type: 'tool_output', text_delta: chunk } });
  }

  const VERDICTS = {
    approve: { verdict: 'approve', summary: 'Cumple todos los criterios.', findings: [] },
    needs_browser_qa: { verdict: 'needs_browser_qa', summary: 'Hay que verlo en el navegador.', findings: [] },
    request_changes: {
      verdict: 'request_changes',
      summary: 'Falta cubrir un criterio.',
      findings: [{ acceptance_id: 'AC1', severity: 'major', text: 'AC1 no tiene prueba que lo demuestre.' }],
    },
  };

  /** Respuesta del agente: con --json-schema, structured_output y response con el JSON. */
  function answer(obj, { structured = true } = {}) {
    const text = JSON.stringify(obj);
    emit({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: text } });
    const r = { status: 'SUCCESS', response: schema ? `${text}\n` : 'Veredicto:\n```json\n' + JSON.stringify(obj, null, 2) + '\n```\n' };
    if (schema && structured) {
      r.structured_output = obj;
      r.json_schema = schema;
    }
    result(r);
  }

  if (inputError) agentError(inputError);
  else if (mode === 'error') agentError('fallo simulado del agente');
  else if (mode === 'denied') result({ status: 'SUCCESS', response: '', denied_actions: [{ tool: 'call_mcp_tool', reason: 'soft-deny' }] });
  else if (mode === 'denied_top') result({ status: 'SUCCESS', response: '' }, 0, { denied_actions: [{ tool: 'call_mcp_tool', reason: 'soft-deny' }] });
  else if (mode === 'invalid') {
    emit({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'Lo he revisado y me parece bien, más o menos.' } });
    result({ status: 'SUCCESS', response: 'Lo he revisado y me parece bien, más o menos.\n' });
  } else if (mode === 'no_structured') answer(VERDICTS.approve, { structured: false });
  else if (mode === 'bad_schema') answer({ verdict: 'maybe', summary: '' });
  else answer(VERDICTS[mode] ?? VERDICTS.approve);
}
