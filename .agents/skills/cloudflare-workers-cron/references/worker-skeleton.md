# Esqueletos de referencia del Worker

Esqueletos mínimos, sin valores reales. Los nombres de funciones de `src/server/**` son ilustrativos: los fija el contrato (`WK1-ARC-001`, `WK2-ARC-002`). Todo lo marcado [validar] se resuelve en `WK1-FND-001` y queda en el ADR.

## `src/worker/crons.ts`

Única fuente de las expresiones. Una prueba comprueba que coinciden carácter a carácter con `env.production.triggers.crons` de `wrangler.jsonc`.

```ts
export const CRON_DISPATCH = "*/15 * * * *";
export const CRON_MAINTENANCE = "0 6 * * *";
```

## `src/worker/index.ts`

Patrón "custom worker" de OpenNext: reutiliza el `fetch` generado y añade `scheduled` (y `email` cuando exista dominio).

```ts
// @ts-ignore -- generated at build time by `opennextjs-cloudflare build`
import { default as handler } from "../../.open-next/worker.js"; // [validar ruta relativa con la versión instalada]
import { runScheduled } from "./scheduled";
// import { handleEmail } from "./email"; // solo tras DOM-001 (WK3-P4-001)

export default {
  fetch: handler.fetch,
  // WK4-HARD-001: sustituir por un envoltorio que añade cabeceras (ver edge-security.md)
  async scheduled(controller, env, ctx) {
    await runScheduled(controller, env, ctx);
  },
  // email: handleEmail,
} satisfies ExportedHandler<CloudflareEnv>;

// Solo si se usan la cola o la caché de etiquetas con Durable Objects:
// // @ts-ignore -- generated at build time
// export { DOQueueHandler, DOShardedTagCache } from "../../.open-next/worker.js";
```

`CloudflareEnv` lo genera `wrangler types` a partir de `wrangler.jsonc` [validar el nombre de la interfaz y el script `cf-typegen` con la versión instalada].

## `src/worker/scheduled.ts`

```ts
import { CRON_DISPATCH, CRON_MAINTENANCE } from "./crons";
import { dispatchDueProtocols } from "../server/protocols/scheduler/dispatch";
import { runMaintenance } from "../server/protocols/scheduler/maintenance";

export async function runScheduled(
  controller: ScheduledController,
  env: CloudflareEnv,
  ctx: ExecutionContext,
): Promise<void> {
  const now = controller.scheduledTime; // single source of "now" for the run
  switch (controller.cron) {
    case CRON_DISPATCH:
      await dispatchDueProtocols({ env, ctx, now });
      return;
    case CRON_MAINTENANCE:
      await runMaintenance({ env, ctx, now });
      return;
    default:
      console.warn(JSON.stringify({ evt: "scheduled.unknown_cron", cron: controller.cron }));
  }
}
```

## `src/server/protocols/scheduler/dispatch.ts` (forma)

Secuencial a propósito: respeta las 6 conexiones simultáneas y hace predecible el recuento de subpeticiones. Reclamar y avanzar pueden fundirse en una sola llamada RPC para ahorrar una subpetición por protocolo (decisión del contrato). `execution_logs` no tiene `protocol_id` (tiene `protocol_type`): la fila reclamada se cierra siempre por `dedupe_key`.

```ts
export const MAX_PER_RUN = 4;

export async function dispatchDueProtocols({ env, ctx, now }: SchedulerDeps): Promise<void> {
  const db = createServiceDb(env); // service key: every query filters by user_id
  // WHERE p.enabled AND p.next_run_at <= now AND u.lockdown_active = false ORDER BY p.next_run_at
  const due = await db.selectDueProtocols({ now, limit: MAX_PER_RUN });

  for (const p of due) {
    const slot = Date.parse(p.next_run_at);
    const dedupeKey = `${p.id}:${new Date(slot).toISOString()}`;
    let claimed = false;
    try {
      // Compute before claiming. Invalid timezone -> contract fallback (e.g. UTC), never an exception
      // that leaves the row due: a row that never advances holds one of the 4 slots forever.
      const next = nextRunFor(p, Math.max(slot, now)); // references/next-run-at.md

      // insert ... on conflict (dedupe_key) do nothing; ideally an RPC that also re-checks LOCKDOWN
      claimed = await db.claimRun({ userId: p.user_id, protocolType: p.type, dedupeKey });

      // Always advance, claimed or not: unsticks a row whose previous run died before advancing.
      // Compare-and-set: UPDATE ... WHERE id = $id AND user_id = $uid AND next_run_at = $slot
      await db.advanceNextRun({ userId: p.user_id, protocolId: p.id, from: p.next_run_at, to: next });
      if (!claimed) continue;

      const outcome = await runProtocol(p, { env, ctx, now }); // produces pending cards only, never writes to Google
      await db.finishRun({ userId: p.user_id, dedupeKey, ok: true, outcome }); // status values: WK1-ARC-001 [validar]
    } catch (err) {
      // one bad row must not stop the batch; no user data in the log line
      console.error(JSON.stringify({ evt: "dispatch.failed", protocol_id: p.id, kind: errorKind(err) }));
      if (claimed) await db.finishRun({ userId: p.user_id, dedupeKey, ok: false }).catch(() => {});
    }
  }
}
```

## `src/worker/email.ts` (WK3-P4-001, solo con dominio)

```ts
import PostalMime from "postal-mime";

const MAX_RAW_BYTES = 1 * 1024 * 1024; // own cap, well below the 25 MiB inbound limit
const MAX_TEXT_CHARS = 4000;

export async function handleEmail(
  message: ForwardableEmailMessage,
  env: CloudflareEnv,
  ctx: ExecutionContext,
): Promise<void> {
  const owner = await findUserByLinkedSender(env, message.from.toLowerCase()); // 1 subrequest; returns lockdown_active too
  if (!owner) {
    message.setReject("Sender not linked"); // permanent 5xx; text is SMTP-only, not UI
    return;
  }
  if (owner.lockdown_active) {
    return; // LOCKDOWN: no engine call, no card. Reject vs. silent drop: contract [validar]
  }
  if (message.rawSize > MAX_RAW_BYTES) {
    message.setReject("Message too large");
    return;
  }
  const parsed = await PostalMime.parse(message.raw); // raw is single-use: parse once
  const input = {
    subject: (parsed.subject ?? "").slice(0, 200),
    text: (parsed.text ?? "").slice(0, MAX_TEXT_CHARS), // no HTML, no attachments
  };
  await proposeShieldCard(env, owner, input); // private engine chain -> pending card
}
```

## `wrangler.jsonc`

Sin valores reales: los marcadores `<...>` se sustituyen en el ticket por valores públicos (subdominio, URL de Supabase) o se dejan fuera si son secretos. Los secretos nunca aparecen aquí.

```jsonc
{
  "$schema": "node_modules/wrangler/config-schema.json",
  "name": "commandwall-dev", // never the production name: a deploy without --env must not overwrite production
  "main": "src/worker/index.ts",
  "compatibility_date": "<YYYY-MM-DD>", // [validar mínimo exigido por OpenNext; fijar en WK1-FND-001]
  "compatibility_flags": ["nodejs_compat", "global_fetch_strictly_public"], // [validar segundo flag con la plantilla de OpenNext]
  "assets": { "directory": ".open-next/assets", "binding": "ASSETS" },
  // services is NOT inherited: repeat it in every env with that env's own name
  "services": [{ "binding": "WORKER_SELF_REFERENCE", "service": "commandwall-dev" }], // [validar si la versión de OpenNext lo exige]
  "observability": { "enabled": true },

  // Local dev (wrangler dev) uses the top level + .dev.vars
  "vars": {
    "APP_URL": "http://localhost:8787",
    "SUPABASE_URL": "<url-proyecto-preview>",
    "AI_FAST_CHAIN": "<cadena>",
    "AI_PRIVATE_CHAIN": "<cadena>"
  },
  // No crons at top level: local testing calls /cdn-cgi/local/scheduled with ?cron= [validar that it needs no configured trigger]
  "triggers": { "crons": [] },

  "env": {
    "preview": {
      "name": "commandwall-preview",
      "services": [{ "binding": "WORKER_SELF_REFERENCE", "service": "commandwall-preview" }],
      "vars": {
        "APP_URL": "https://<subdominio-preview>.workers.dev",
        "SUPABASE_URL": "<url-proyecto-preview>",
        "AI_FAST_CHAIN": "<cadena>",
        "AI_PRIVATE_CHAIN": "<cadena>"
      },
      "triggers": { "crons": [] } // preview without crons: the account has 5 in total
    },
    "production": {
      "name": "commandwall",
      "workers_dev": true, // DOM-001: false once the custom domain is live
      // "routes": [{ "pattern": "<dominio>", "custom_domain": true }], // DOM-001
      "services": [{ "binding": "WORKER_SELF_REFERENCE", "service": "commandwall" }],
      "vars": {
        "APP_URL": "https://<subdominio>.workers.dev",
        "SUPABASE_URL": "<url-proyecto-prod>",
        "AI_FAST_CHAIN": "<cadena>",
        "AI_PRIVATE_CHAIN": "<cadena>"
      },
      "triggers": { "crons": ["*/15 * * * *", "0 6 * * *"] }
      // "ratelimits": [...] // WK4-HARD-001 if available on the free plan [validar]; needs wrangler.jsonc added to its allowed_files
      // Keep-alive of the preview project: its URL and public key as vars here (names: contract) [validar]
    }
  }
}
```

Notas:

- No heredables (documentación de Wrangler): `vars` y `services`, por eso se repiten en cada `env`. Heredables: `assets`, `observability`, `triggers`, `compatibility_flags`, `workers_dev`. La herencia de `ratelimits` no está documentada [validar].
- `wrangler deploy --env production` despliega con el `name` de ese entorno; `WORKER_SELF_REFERENCE` apunta al nombre real de cada entorno.
- El nivel superior existe solo para `wrangler dev`; nunca despliegues sin `--env` (los workflows siempre lo pasan). Por eso su `name` no es el de producción y no tiene crons: un despliegue accidental crearía un Worker aparte sin secretos ni crons en lugar de pisar producción con valores locales (bórralo si ocurre).
- `triggers` se hereda y al desplegar sustituye a los crons existentes: `"crons": []` en `preview` deja ese Worker sin crons.
