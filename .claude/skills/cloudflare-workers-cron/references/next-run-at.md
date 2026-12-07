# `next_run_at` por zona horaria

`next_run_at` se guarda en UTC (`timestamptz`) y se calcula a partir de la hora local que eligió el usuario (`users.timezone`, IANA) con `Intl`. Sumar 24 h o aplicar el desfase actual falla en cada cambio de hora.

Reglas:

- **Hueco** (adelanto de hora: la hora local no existe, por ejemplo 02:30 en Madrid el último domingo de marzo): se ejecuta desplazada hacia delante por la duración del hueco (03:30 local).
- **Solape** (retraso de hora: la hora local ocurre dos veces): se ejecuta en la **primera** ocurrencia, una sola vez (el `dedupe_key` usa el instante UTC, así que la segunda ocurrencia nunca se calcula).
- La siguiente ejecución se calcula desde `max(franja ejecutada, scheduledTime)`: si el despachador llegó tarde, no se programa algo ya pasado.
- `users.timezone` lo escribe el navegador: puede ser inválido. `Intl` lanza `RangeError`; el despachador lo captura por protocolo (no tumba el lote). Pase lo que pase, `next_run_at` tiene que avanzar: una fila que sigue vencida ocupa para siempre una de las 4 plazas del despachador. Propuesta: caer a `UTC`, igual que `consume_operation` en el esquema de referencia del skill `supabase-rls-hitl` [validar con WK2-ARC-002]. Valida la zona con Zod en toda entrada.
- Comprueba en `wrangler dev` que `Intl.DateTimeFormat` con `timeZone` devuelve los valores esperados en el runtime de Workers [validar una vez en WK3-CRON-001].
- Cachea un formateador por zona: crearlo cuesta CPU.

## Código

```ts
const DAY_MS = 86_400_000;
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(timeZone, f);
  }
  return f;
}

export type WallTime = { y: number; m: number; d: number; hh: number; mi: number };

export function toWall(instant: number, timeZone: string): WallTime & { ss: number } {
  const parts = formatter(timeZone).formatToParts(new Date(instant));
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((p) => p.type === type)?.value);
  return { y: get("year"), m: get("month"), d: get("day"), hh: get("hour"), mi: get("minute"), ss: get("second") };
}

/** Local wall clock minus UTC at `instant`, in ms. */
function offsetMs(instant: number, timeZone: string): number {
  const w = toWall(instant, timeZone);
  return Date.UTC(w.y, w.m - 1, w.d, w.hh, w.mi, w.ss) - Math.floor(instant / 1000) * 1000;
}

/**
 * Wall time in `timeZone` -> UTC instant.
 * Gap: shifted forward by the gap length. Overlap: first occurrence.
 * Assumes at most one offset change within +-24 h (true for every IANA zone in use).
 */
export function wallToInstant(w: WallTime, timeZone: string): number {
  const asUtc = Date.UTC(w.y, w.m - 1, w.d, w.hh, w.mi, 0);
  const before = offsetMs(asUtc - DAY_MS, timeZone);
  const after = offsetMs(asUtc + DAY_MS, timeZone);
  const candidates = [...new Set([asUtc - before, asUtc - after])].sort((a, b) => a - b);
  for (const t of candidates) {
    if (t + offsetMs(t, timeZone) === asUtc) return t;
  }
  return asUtc - before; // gap
}

/** Next daily occurrence of local hh:mi strictly after `afterMs`. */
export function nextDailyRunAt(afterMs: number, timeZone: string, hh: number, mi: number): number {
  const today = toWall(afterMs, timeZone);
  for (let add = 0; add <= 2; add++) {
    const day = new Date(Date.UTC(today.y, today.m - 1, today.d + add));
    const t = wallToInstant(
      { y: day.getUTCFullYear(), m: day.getUTCMonth() + 1, d: day.getUTCDate(), hh, mi },
      timeZone,
    );
    if (t > afterMs) return t;
  }
  throw new Error("nextDailyRunAt: no occurrence found");
}
```

Para protocolos que no corren todos los días (por ejemplo, solo laborables), amplía el bucle a 8 días y filtra con el día de la semana local (`Date.UTC(y, m - 1, d)` → `getUTCDay()`).

## Casos de prueba mínimos (Vitest)

Fechas de 2027. Madrid cambia a la 01:00 UTC del último domingo de marzo (28) y de octubre (31); Nueva York a las 02:00 locales del 14 de marzo y del 7 de noviembre.

| Caso | Entrada | Esperado |
|---|---|---|
| Madrid, día normal antes del adelanto | `nextDailyRunAt(2027-03-27T06:00:00Z, "Europe/Madrid", 7, 0)` | `2027-03-28T05:00:00Z` (23 h después) |
| Madrid, hueco | `wallToInstant({2027-03-28 02:30}, "Europe/Madrid")` | `2027-03-28T01:30:00Z` (03:30 local) |
| Madrid, solape | `wallToInstant({2027-10-31 02:30}, "Europe/Madrid")` | `2027-10-31T00:30:00Z` (primera ocurrencia) |
| Madrid, día del retraso | `nextDailyRunAt(2027-10-30T05:00:00Z, "Europe/Madrid", 7, 0)` | `2027-10-31T06:00:00Z` (25 h después) |
| Nueva York, adelanto | `nextDailyRunAt(2027-03-13T12:00:00Z, "America/New_York", 7, 0)` | `2027-03-14T11:00:00Z` |
| Nueva York, retraso | `nextDailyRunAt(2027-11-06T11:00:00Z, "America/New_York", 7, 0)` | `2027-11-07T12:00:00Z` |
| Ciudad de México (sin horario de verano desde 2022) | `nextDailyRunAt(2027-03-14T00:00:00Z, "America/Mexico_City", 7, 0)` | `2027-03-14T13:00:00Z` |
| Desfase de media hora | `nextDailyRunAt(2027-01-01T00:00:00Z, "Asia/Kolkata", 7, 0)` | `2027-01-01T01:30:00Z` |
| Llegada tarde | `nextDailyRunAt(max(franja, now))` con `now` 3 h después de la franja | la ocurrencia de mañana, nunca una ya pasada |
| Zona inválida | `"Mars/Base"` | `RangeError` capturado; `next_run_at` avanza con la alternativa del contrato; el resto del lote se ejecuta |
