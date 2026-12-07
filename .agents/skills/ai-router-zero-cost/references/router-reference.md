# Router de motores: pseudocódigo de referencia

Pseudocódigo con sintaxis de TypeScript. Muestra la forma, no el código final: nombres de archivos, tipos de contrato y columnas exactas los fijan `WK1-ARC-001` y `WK2-ARC-002`. Ruta prevista: `src/server/ai-router/`.

## 1. Tipos

```ts
type DataClass = "public" | "personal" | "secret" | "google_user_data";
type ProviderId = "gemini" | "groq" | "anthropic"; // "anthropic" solo con FEATURE_ANALYTIC_ENGINE=true
type EngineRef = { provider: ProviderId; model: string }; // model sale del entorno, nunca de un literal

type AttemptOutcome =
  | "ok" | "rate_limited" | "upstream_error" | "timeout" | "auth_error"
  | "bad_request" | "too_large" | "invalid_output" | "empty_output";

interface EngineRequest {
  instructions: string;          // constante del protocolo, en código
  data: unknown;                 // ya minimizado; se serializa como datos, no se concatena
  outputSchema: JsonSchemaLike;  // derivado del esquema Zod del contrato
  schemaName: string;
  maxOutputTokens: number;
}

type EngineResult =
  | { ok: true; text: string }
  | { ok: false; outcome: Exclude<AttemptOutcome, "ok"> };

interface EngineAdapter {
  provider: ProviderId;
  host: string;                  // declarado en data-map.json
  privateEligible: boolean;      // true solo si el proveedor no usa los datos para entrenar (hoy: groq)
  call(model: string, req: EngineRequest, signal: AbortSignal, env: Env): Promise<EngineResult>;
}

type RouterResult<T> =
  | { kind: "proposal"; value: T; engineUsed: string; attempts: Attempt[] }
  | { kind: "template"; engineUsed: "template"; attempts: Attempt[] }
  | { kind: "none"; engineUsed: "none"; attempts: Attempt[] };
```

## 2. Registro de proveedores y parseo de cadenas

```ts
function buildRegistry(env: Env): Map<ProviderId, EngineAdapter> {
  const reg = new Map([["gemini", geminiAdapter], ["groq", groqAdapter]]);
  if (env.FEATURE_ANALYTIC_ENGINE === "true") reg.set("anthropic", anthropicAdapter); // WK4-AIR-002
  return reg;
}

function parseChain(raw: string | undefined, reg: Map<ProviderId, EngineAdapter>): EngineRef[] | "config_error" {
  const refs: EngineRef[] = [];
  for (const item of (raw ?? "").split(",").map(s => s.trim()).filter(Boolean)) {
    const i = item.indexOf(":");                   // primer ":" — el modelo puede llevar "/"
    if (i <= 0 || i === item.length - 1) return "config_error";
    const provider = item.slice(0, i) as ProviderId;
    if (!reg.has(provider)) return "config_error"; // desconocido o tras flag apagado
    refs.push({ provider, model: item.slice(i + 1) });
  }
  return refs;
}

function resolveChain(cls: DataClass, env: Env, reg): EngineRef[] | "config_error" {
  if (cls === "secret") throw new BlockedSecretError();       // nunca sale
  if (cls === "google_user_data") {
    const chain = parseChain(env.AI_PRIVATE_CHAIN, reg);
    if (chain === "config_error") return chain;
    if (chain.some(r => !reg.get(r.provider)!.privateEligible)) return "config_error"; // falla cerrado
    return chain;
  }
  return parseChain(env.AI_FAST_CHAIN, reg);                   // public | personal
}
```

La clase la declara quien llama, con el tipo de la entrada, y se toma la más restrictiva si hay mezcla: `secret` > `google_user_data` > `personal` > `public`. Nunca se infiere mirando el contenido.

## 3. Bucle de fallback

```ts
const MAX_ATTEMPTS = 3;            // ajustar al presupuesto de 50 subpeticiones del despachador
const PER_ATTEMPT_MS = 8_000;      // [validar con mediciones en WK2-AIR-001]
const TOTAL_MS = 20_000;           // tope; el despachador puede pasar menos. 4 × TOTAL_MS debe caber en la duración del scheduled [validar]
const MAX_RESPONSE_BYTES = 32_768;

async function route<T>(cls: DataClass, req: EngineRequest, schema: ZodType<T>, env: Env): Promise<RouterResult<T>> {
  const reg = buildRegistry(env);
  const chain = resolveChain(cls, env, reg);
  const attempts: Attempt[] = [];
  const onExhausted = () =>
    cls === "google_user_data"
      ? { kind: "template", engineUsed: "template", attempts } as const
      : { kind: "none", engineUsed: "none", attempts } as const;

  if (chain === "config_error") { attempts.push({ engine: "-", outcome: "config_error", ms: 0 }); return onExhausted(); }

  const deadline = Date.now() + TOTAL_MS;
  for (const ref of chain.slice(0, MAX_ATTEMPTS)) {
    const left = deadline - Date.now();
    if (left <= 0) break;
    const started = Date.now();
    const adapter = reg.get(ref.provider)!;
    let res: EngineResult;
    try {
      res = await adapter.call(ref.model, req, AbortSignal.timeout(Math.min(PER_ATTEMPT_MS, left)), env);
    } catch (e) {
      res = { ok: false, outcome: isAbort(e) ? "timeout" : "upstream_error" };
    }
    const engine = `${ref.provider}:${ref.model}`;
    if (res.ok) {
      const parsed = parseAndValidate(res.text, schema);  // tope de bytes + JSON.parse + safeParse
      if (parsed.ok) {
        attempts.push({ engine, outcome: "ok", ms: Date.now() - started });
        return { kind: "proposal", value: parsed.value, engineUsed: engine, attempts };
      }
      res = { ok: false, outcome: parsed.outcome };        // "too_large" | "invalid_output"
    }
    attempts.push({ engine, outcome: res.outcome, ms: Date.now() - started });
    // sin sleep, sin reintentar el mismo motor: siguiente de la cadena
  }
  return onExhausted();
}
```

Dentro de cada adaptador, el mapeo de estado HTTP sigue la tabla de la sección 5 de `SKILL.md`. El adaptador lee como mucho `MAX_RESPONSE_BYTES` y nunca devuelve ni registra el cuerpo de un error.

## 4. Llamada desde un protocolo

```ts
// Runner del protocolo (no el router). El despachador ya filtró LOCKDOWN y reclamó la fila
// de execution_logs con su dedupe_key (skill cloudflare-workers-cron, sección 4.1).
if (contractSaysScheduledConsumes) await consumeOperation(userId); // [validar con WK2-ARC-002]; en manuales, siempre
const input = minimizeDay(await readCalendarDay(...), await readTasksDay(...));
const r = await route("google_user_data", buildRequest(input), BriefingSchema, env);
const briefing = r.kind === "proposal" ? r.value : renderBriefingTemplate(input);
await updateClaimedExecutionLog(dedupeKey, { engine_used: r.engineUsed }); // sin contenido; intentos solo si el contrato tiene campo
// morning_briefing no escribe en Google; las acciones propuestas por otros protocolos van a approval_queue como "pending".
```

## 5. Minimización (lista blanca)

```ts
type MinEvent = { i: number; title: string; start: string; durationMin: number };
type MinTask  = { i: number; title: string; due?: string };

const clean = (s: string | undefined) =>
  (s ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 120);

function minimizeEvent(e: CalendarEvent, i: number): MinEvent {
  // Se construye un objeto NUEVO: nada de copiar y borrar campos.
  return {
    i,                                              // índice local; el ID de Google se queda en el servidor
    title: clean(e.summary),
    start: e.start.dateTime ?? e.start.date,        // hora local del usuario
    durationMin: minutesBetween(e.start, e.end),
  };
  // Fuera siempre: attendees, organizer, creator, description, location,
  // conferenceData, hangoutLink, attachments, id, htmlLink, iCalUID.
}

function minimizeTask(t: Task, i: number): MinTask {
  return { i, title: clean(t.title), due: t.due };  // fuera: notes, links, id, parent
}
```

Los nombres de campo de Google (`summary`, `start.dateTime`, `due`...) se toman de los adaptadores de lectura de `WK2-GGL-001`; si difieren, manda el adaptador. Si para Tasks hace falta algún campo más que título y fecha, se declara antes en `data-map.json` y lo aprueba `oauth-security-auditor`.

## 6. Pruebas mínimas (Vitest, `fetch` simulado)

1. `google_user_data` con `AI_PRIVATE_CHAIN` vacía → plantilla, y ninguna llamada a `fetch` hacia ningún motor.
2. `google_user_data` con `AI_PRIVATE_CHAIN=gemini:x` → `config_error`, plantilla, cero llamadas a `generativelanguage.googleapis.com`.
3. `google_user_data` con la cadena privada devolviendo `429` en todos los motores → plantilla; nunca se toca un host de la cadena rápida.
4. `personal`: primer motor `429` → segundo motor llamado; `engine_used` = segundo.
5. Salida que no cumple el esquema → siguiente motor; todos inválidos → `none`.
6. Respuesta mayor que el tope → `too_large` sin parsear.
7. Timeout simulado → `timeout` y siguiente motor.
8. Cuerpo enviado: no contiene `attendees`, `description`, `location`, IDs de Google, correos, `user_id` ni ningún valor de variable secreta del entorno simulado.
9. Clave del motor solo en cabeceras; nunca en la URL ni en el cuerpo.
10. `secret` → excepción antes de cualquier `fetch`.
11. Una ejecución manual con tres fallbacks llama una sola vez a `consume_operation` (prueba del runner del protocolo, no del router).
12. `FEATURE_ANALYTIC_ENGINE=false` y cadena con `anthropic:x` → `config_error`, cero `fetch`.
13. Importaciones: `src/server/ai-router/**` no importa `src/server/hitl/**` ni adaptadores de escritura (regla ESLint verificada por prueba).
14. Ningún literal de ID de modelo en `src/server/ai-router/**` fuera de `__tests__`.
15. Usuario con `lockdown_active = true`: cero `fetch` hacia cualquier motor, en ejecución manual y programada.
16. `FEATURE_ANALYTIC_ENGINE=false`: la cadena del Motor Analítico no se lee aunque tenga valor (Gemini Pro comparte el adaptador `gemini`).
