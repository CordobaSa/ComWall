---
name: cloudflare-workers-cron
description: Guía la construcción, configuración, prueba y despliegue del Worker único de Command Wall (Next.js 16 compilado con @opennextjs/cloudflare) con sus handlers fetch, scheduled y email, los dos Cron Triggers, los secretos por entorno y los seguros de borde L1/L2 dentro del plan gratuito de Cloudflare. Se activa al tocar src/worker/**, wrangler.jsonc, open-next.config.ts, src/server/protocols/scheduler/** o los workflows de despliegue, y al medir CPU, tamaño o límites del Worker (tickets WK1-FND-001, WK3-CRON-001, WK3-P4-001, WK4-HARD-001, WK4-REL-001, DOM-001).
---

# cloudflare-workers-cron

Para: `workers-backend-builder`. Fuente de verdad: `PROJECT_CONSTITUTION.md` y `docs/PLAN_MAESTRO.md` (secciones 0, 2.7, 4 y 4.1). Si este skill contradice la constitución, gana la constitución.

Referencias:

- [references/worker-skeleton.md](references/worker-skeleton.md): esqueletos de `src/worker/index.ts`, `src/worker/email.ts` y `wrangler.jsonc`.
- [references/next-run-at.md](references/next-run-at.md): cálculo de `next_run_at` por zona horaria con cambios de hora, y casos de prueba.
- [references/edge-security.md](references/edge-security.md): lista de comprobación L1/L2 con verificación por punto.

## 1. Decisiones fijas (no se reabren en un ticket)

- **Un solo Worker** con `fetch` + `scheduled` (+ `email` solo con dominio propio). Compilado con `@opennextjs/cloudflare` (runtime Node de Next 16). Requiere el flag `nodejs_compat`.
- Prohibido: Cloudflare Pages, `@cloudflare/next-on-pages` (archivado el 2026-10-01) y `vinext` (beta; enmienda E1 del plan).
- Despliegue desde GitHub Actions con un token de Cloudflare de permisos mínimos. **No** se usa la integración Workers Builds.
- Dos entornos: `preview` (proyecto Supabase `commandwall-preview`) y `production` (`commandwall-prod`). Una vista previa nunca toca datos de producción.
- El código es agnóstico al dominio: toda URL absoluta sale de `APP_URL`.

## 2. Presupuesto del plan gratuito (diciembre 2026)

Fuente: developers.cloudflare.com/workers/platform/limits (consultada el 2026-12-07).

| Límite | Valor | Consecuencia en el diseño |
|---|---|---|
| Peticiones | 100.000/día, reinicio a medianoche UTC | Error 1027 al superarlo. Nada de sondeos frecuentes desde el navegador; Realtime de Supabase va directo a Supabase. |
| CPU | 10 ms por petición HTTP **y** por invocación de Cron | Error 1102 ("Worker exceeded resource limits"). El SSR suele costar 10-20 ms. |
| Subpeticiones | 50 por invocación | Cada llamada a Supabase, Google, motor o push cuenta. |
| Conexiones salientes simultáneas | 6 | Más de 6 `fetch` en paralelo se encolan: no lanzar `Promise.all` sin tope. |
| Cron Triggers | 5 **por cuenta** | Usamos 2. Un entorno con crons propios consume cupo de la misma cuenta. |
| Memoria | 128 MB por isolate | No cargar correos ni respuestas grandes enteros si se puede leer en flujo. |
| Variables de entorno | 64 por Worker (los secretos cuentan), 5 KB cada una | Contar `vars` + secretos por entorno. |
| Arranque | 1 s | Nada de trabajo pesado a nivel de módulo. |
| Duración de `scheduled` | 15 min de reloj por invocación | El límite real es la CPU; el router en serie para 4 protocolos cabe de sobra (skill `ai-router-zero-cost`, sección 4). |
| Tamaño | 64 MiB sin comprimir, sin límite comprimido | La documentación de OpenNext aún cita 3 MiB comprimidos en el plan gratuito: medir y registrar (paso 3.4). |

Tiempo de CPU no es tiempo de reloj: esperar un `fetch` no consume CPU; parsear JSON, validar con Zod, cifrar, renderizar y formatear con `Intl` sí.

## 3. Procedimiento: Worker propio (WK1-FND-001)

1. Instala `next@16`, `@opennextjs/cloudflare` y `wrangler` como dependencias locales (se invocan con `npx`; nunca globales). Fija versiones exactas en `package.json`.
2. Crea `src/worker/index.ts` según el patrón "custom worker" de OpenNext: importa el handler generado en `.open-next/worker.js` y exporta `{ fetch: handler.fetch, scheduled }`. El import lleva `// @ts-ignore` porque el archivo se genera al compilar. [validar la ruta relativa exacta del import con la versión instalada]. Si se usa la cola o la caché de etiquetas con Durable Objects, reexporta `DOQueueHandler`/`DOShardedTagCache` desde el mismo archivo.
   Los tipos de `env` salen de `wrangler types --env-interface CloudflareEnv <archivo>`: genera el archivo dentro de `src/worker/` (la raíz no está en los `allowed_files` de WK1-FND-001) [validar flags con la versión instalada].
3. En `wrangler.jsonc`, `"main"` apunta a `src/worker/index.ts` (no a `.open-next/worker.js`). Esqueleto completo en [references/worker-skeleton.md](references/worker-skeleton.md).
4. Mide el tamaño: `npx opennextjs-cloudflare build` y luego `npx wrangler deploy --dry-run --outdir .wrangler/dry-run` [validar flags con la versión instalada]. Anota en el handoff tamaño sin comprimir y comprimido.
5. Mide la CPU de la portada desplegada en `*.workers.dev` (métricas del Worker o Workers Logs) [validar la vista exacta que da CPU por petición] y anótala; debe ser < 10 ms.
6. Comprueba que `scheduled` escribe un registro (criterio de WK1-FND-001) con la prueba local de la sección 5. En WK1 la base puede no existir aún y `execution_logs.user_id` es `NOT NULL` en el esquema de referencia (skill `supabase-rls-hitl`): el registro es una línea estructurada en Workers Logs salvo que WK1-ARC-001 diga otra cosa [validar].

Reglas de código del Worker:

- Las rutas de Next acceden a bindings con `getCloudflareContext()`. El handler `scheduled` y `email` **no** tienen contexto de petición: todo módulo que use el despachador recibe `env` como parámetro; no llames a `getCloudflareContext()` desde `src/server/protocols/**` [validar el comportamiento fuera de `fetch`].
- No leas `process.env` en código compartido con `scheduled`; pasa `env` explícito [validar si `process.env` se rellena con la fecha de compatibilidad elegida].
- Páginas de inicio, legales, Demo y carcasa del HUD: prerenderizadas. Datos del HUD: desde el navegador con Supabase. Rutas de servidor: solo lo que exige secreto.

## 4. Tareas programadas (WK3-CRON-001)

Los Cron Triggers van en UTC en `triggers.crons`. Cambiar un cron tarda hasta 15 min en propagarse y pueden perderse ejecuciones mientras tanto.

| Expresión | Tarea |
|---|---|
| `*/15 * * * *` | Despachador de protocolos |
| `0 6 * * *` | Mantenimiento diario (06:00 UTC) |

**Enrutamiento.** `scheduled(controller, env, ctx)` elige la tarea con `switch (controller.cron)`. `controller.cron` coincide carácter a carácter con la cadena de `wrangler.jsonc`, espacios incluidos: define las expresiones como constantes exportadas en un solo módulo y úsalas en el `switch` y en las pruebas; una prueba compara esas constantes con `wrangler.jsonc`. Un `default` desconocido registra un aviso y no hace nada. `controller.scheduledTime` (ms desde época UTC) es el "ahora" de la tarea: no uses `Date.now()` dentro del despachador, así las pruebas son deterministas.

### 4.1 Despachador `*/15`

1. Selecciona de `protocols` las filas con `enabled = true` y `next_run_at <= scheduledTime` cuyo usuario tenga `lockdown_active = false`, ordenadas por `next_run_at`, `LIMIT MAX_PER_RUN` (4). El filtro de LOCKDOWN va en la consulta, no después.
2. Para cada uno, calcula `dedupe_key = <protocols.id>:<next_run_at en ISO UTC>` (la franja programada, nunca la hora real de ejecución) y la siguiente ocurrencia en la zona del usuario ([references/next-run-at.md](references/next-run-at.md)) **antes** de reclamar.
3. **Reclama antes de trabajar:** inserta la fila de `execution_logs` (`user_id`, `protocol_type`, `status`, `message`, `dedupe_key`) con "on conflict (dedupe_key) do nothing". Lo ideal es una RPC solo para `service_role` que inserte únicamente si el usuario sigue sin LOCKDOWN (`insert ... select ... where exists (...)`), con `search_path = ''` [validar con WK1-ARC-001].
4. **Avanza siempre** `next_run_at`, se haya reclamado o no, con un `update ... where id = $id and user_id = $uid and next_run_at = $franja` (comparar y cambiar). Si un disparo anterior murió entre reclamar y avanzar, este lo desatasca; si otro ya avanzó, no cambia nada. Si no se reclamó, sáltalo tras avanzar.
5. Ejecuta el protocolo pasando `env`. Cierra la fila reclamada (por `dedupe_key`) como correcta o fallida con mensaje en lenguaje llano (clave de `src/messages/`). Los valores de `execution_logs.status` los fija WK1-ARC-001 [validar].
6. Trabajo accesorio (notificaciones, métricas) con `ctx.waitUntil`. El runtime ya espera la promesa de `scheduled`; el primer `waitUntil` que falle queda como estado de la ejecución en "Past Events".

Comprobaciones verificables:

- **Subpeticiones:** prueba con un `fetch` simulado que cuenta llamadas: peor caso de 4 protocolos + consulta inicial + latido ≤ 50. Si un protocolo necesita más de ~11, baja `MAX_PER_RUN`; nunca subas el tope.
- **Idempotencia:** dos invocaciones con el mismo `scheduledTime` producen exactamente una ejecución por protocolo.
- **Sin filas atascadas:** fila ya reclamada con `next_run_at` sin avanzar → el siguiente disparo la avanza sin ejecutarla. Zona horaria inválida → `next_run_at` avanza igualmente (alternativa del contrato, p. ej. `UTC` como hace `consume_operation` en el esquema de referencia). Una fila que no avanza ocupa para siempre una de las 4 plazas y, con cuatro así, el despachador deja de servir a todos.
- **LOCKDOWN:** usuario con `lockdown_active = true` y protocolo vencido: cero filas nuevas, cero subpeticiones a Google o motores.
- **Retraso:** el despachador tolera disparos perdidos (usa `<=`, no `=`). La ventana máxima de retraso tras la cual una ejecución se descarta en vez de correr tarde la fija el contrato del protocolo [validar con WK2-ARC-002].
- Qué hace el despachador con `next_run_at` mientras dura un LOCKDOWN (congelar o avanzar sin ejecutar) lo fija el contrato [validar con WK2-ARC-002]; nunca ejecuta.
- Si las ejecuciones programadas consumen Energía Operativa lo fija el contrato [validar con WK2-ARC-002]. Con la clave secreta `auth.uid()` es `NULL` y `consume_operation(kind)` del esquema de referencia devuelve `NOT_AUTHENTICATED`: el despachador necesita la variante para `service_role` con `user_id` explícito que defina `vektor-architect`; no llames a la de navegador.

### 4.2 Mantenimiento `0 6 * * *`

1. **Keep-alive de Supabase** en producción y en vista previa (la capa gratuita pausa proyectos tras 7 días sin actividad): una consulta mínima a cada proyecto. Al proyecto de vista previa se llega con su clave pública, nunca con su clave secreta desde el Worker de producción [validar qué cuenta como actividad para Supabase]. Eso exige en el entorno `production` la URL y la clave pública de vista previa como `vars` (nombres en el contrato y en `.env.example`, destino en el mapa de datos, nombre admitido por el guardrail) [validar].
2. **Caducidad:** tarjetas `pending` más antiguas que el umbral del contrato pasan a `expired` en una sola sentencia.
3. **Latido** con el resultado de los pasos anteriores. `execution_logs.user_id` es `NOT NULL`: un latido de sistema no cabe ahí sin decisión del contrato (línea en Workers Logs o fila por usuario) [validar con WK1-ARC-001].

### 4.3 Reglas que el despachador no puede romper

- El despachador y los protocolos **nunca escriben** en Google Calendar ni Tasks: solo producen tarjetas `pending`. Los adaptadores de escritura solo se importan desde `src/server/hitl/`.
- La bitácora es texto visible: usa claves de `src/messages/` en ES y EN; nunca "Cron", "Endpoint", "Token", "JSON" ni el resto del vocabulario prohibido.
- El Worker usa la clave secreta de Supabase (salta RLS): toda consulta filtra por `user_id` explícito.

## 5. Probar en local

1. `.dev.vars` con valores de desarrollo (lo crea `setup:machine`; está en `.gitignore`).
2. Compila con OpenNext y arranca `npx wrangler dev` [validar si `opennextjs-cloudflare preview` sirve con un `main` propio]. En local los crons nunca se disparan solos.
3. Dispara cada tarea con la expresión codificada en la URL (ruta documentada por Cloudflare a 2026-12-07):
   - `curl "http://localhost:8787/cdn-cgi/local/scheduled?cron=*%2F15+*+*+*+*&format=json"`
   - `curl "http://localhost:8787/cdn-cgi/local/scheduled?cron=0+6+*+*+*&format=json"`
4. La ruta antigua `/__scheduled` (con `wrangler dev --test-scheduled`) ya no figura en la documentación. Quedan por confirmar el parámetro `time` para fijar `scheduledTime` y el panel Local Explorer (exige Wrangler ≥ 4.139.0) [validar con la versión instalada]. Fija la ruta que funcione en el ADR de WK1-FND-001.
5. Pruebas unitarias (Vitest): importa `runScheduled` de `src/worker/scheduled.ts`, **no** `src/worker/index.ts` (importa `.open-next/worker.js`, que no existe en CI sin compilar), y llámalo con `{ cron, scheduledTime, type: "scheduled", noRetry() {} }`, un `env` falso y un `ctx` falso.

## 6. Secretos, variables y entornos

- Secretos con `npx wrangler secret put <NOMBRE> --env preview` y `--env production`, una vez por entorno. Lista cerrada en la sección 2.7 del plan: `SUPABASE_SECRET_KEY`, `TOKEN_ENCRYPTION_KEY_V1`, `GOOGLE_CLIENT_SECRET`, `GEMINI_API_KEY`, `GROQ_API_KEY`, `VAPID_PRIVATE_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `BILLING_WEBHOOK_SECRET`.
- Un secreto nuevo (por ejemplo, el de Turnstile) exige actualizar la sección 2.7, `.env.example` (solo el nombre) y el mapa de datos en el mismo cambio; eso lo aprueba `vektor-architect`.
- `vars` de `wrangler.jsonc` solo para valores no secretos (`APP_URL`, `AI_FAST_CHAIN`, `AI_PRIVATE_CHAIN`, URL de Supabase, flags). `vars` y `services` no se heredan entre entornos (documentación de Wrangler): decláralos en cada `env`. `assets`, `observability`, `triggers`, `compatibility_flags` y `workers_dev` sí se heredan.
- `NEXT_PUBLIC_*` se incrustan al compilar: vienen de las variables del workflow de GitHub Actions, no de `vars`. Nunca un secreto en `NEXT_PUBLIC_*`.
- Secretos de Actions: `CLOUDFLARE_API_TOKEN` y `CLOUDFLARE_ACCOUNT_ID`. Token con el mínimo para desplegar Workers en esa cuenta [validar el conjunto exacto de permisos].
- **Vistas previas:** mecanismo exacto [validar en WK1-FND-001]: Workers Previews con `wrangler preview` (Wrangler ≥ 4.135) o `wrangler versions upload --preview-alias <rama>`. Decide también si el entorno `preview` tiene crons propios: si es un Worker aparte, sus crons cuentan contra los 5 de la cuenta; si las vistas previas son versiones subidas, los crons solo corren en la versión desplegada. Recomendación: preview sin crons (`"triggers": { "crons": [] }`) y pruebas manuales de la sección 5.

## 7. email_shield (WK3-P4-001, solo con dominio propio)

Diferido hasta `DOM-001`. Mientras no haya dominio, `index.ts` no exporta `email`.

1. `email(message, env, ctx)` en `src/worker/email.ts`, exportado desde `index.ts`.
2. Antes de leer el cuerpo: si `message.from` (remitente del sobre) no está vinculado al usuario, `message.setReject(...)` (rechazo SMTP 5xx permanente) y termina. Si `message.rawSize` supera el tope propio (≤ 25 MiB, el límite de entrada), rechaza.
3. Usuario en LOCKDOWN: ni motor ni tarjeta (regla 2 de la constitución); si además se rechaza el correo o se descarta en silencio, y si consume Energía Operativa, lo fija el contrato [validar con WK2-ARC-002].
4. `message.raw` es un `ReadableStream` de un solo uso: `PostalMime.parse(message.raw)` una vez y reutiliza el resultado.
5. El parseo cuenta contra los 10 ms de CPU: quédate con asunto, remitente y texto plano recortado; descarta adjuntos y HTML.
6. Resultado: resumen y acción propuesta como tarjeta `pending` en la Cola. Ningún permiso de Gmail, jamás. El contenido va por la cadena privada de motores [validar la clase de dato en el mapa].
7. Cómo vincula el usuario sus remitentes y si el remitente del sobre se conserva al reenviar desde Gmail [validar con WK2-ARC-002 y una prueba real].

## 8. Seguridad de borde (WK4-HARD-001, DOM-001)

En `*.workers.dev` no existen reglas de zona (WAF, límite de peticiones de zona): la primera línea vive en el Worker. Resumen; detalle y verificación por punto en [references/edge-security.md](references/edge-security.md):

- **L1 hoy:** HTTPS; Turnstile en registro y en la Terminal de Captura (verificado en servidor); límite de peticiones propio por usuario y por IP. Binding de Rate Limiting de Workers (`ratelimits`): aproximado y por ubicación, periodo de 10 o 60 s; su disponibilidad en el plan gratuito no está documentada [validar]. Va en `wrangler.jsonc`, que no está en los `allowed_files` de WK4-HARD-001: pide la ampliación a `vektor-architect` antes de tocarlo.
- **L2:** cabeceras de seguridad y política de contenido, comprobación de `Origin` en rutas que modifican datos, tamaño máximo de cuerpo, Zod en toda entrada, errores sin detalles internos.
- **Con dominio (DOM-001):** reglas gestionadas, límite de peticiones de zona, Bot Fight Mode, HSTS y DNSSEC [validar cuotas del plan gratuito]. Desactiva `workers_dev` en producción: si no, la URL `*.workers.dev` salta todas las reglas de zona.

## 9. Observabilidad

- Workers Logs activo (`"observability": { "enabled": true }`) [validar cuotas y retención del plan gratuito].
- Registros estructurados con: tarea, `protocol_id`, `dedupe_key`, duración, resultado, número de subpeticiones. **Nunca** tokens, cabeceras `Authorization`, cuerpos de petición, correos, títulos de eventos ni direcciones de correo.
- No registres objetos de error de terceros sin filtrar: suelen llevar la URL con parámetros o el cuerpo de la respuesta.

## 10. Anti-patrones y trampas

- Exportar `scheduled` desde un archivo distinto del `main`, o apuntar `main` a `.open-next/worker.js`: los crons disparan contra un Worker sin `scheduled` y cada disparo falla.
- Comparar `controller.cron` con una cadena escrita a mano distinta de la de `wrangler.jsonc` (un espacio de más basta para que no se ejecute nada).
- Calcular `next_run_at` sumando 24 h o con el desfase actual del usuario: falla dos veces al año. Usa [references/next-run-at.md](references/next-run-at.md).
- `Promise.all` sobre todos los protocolos vencidos: supera las 6 conexiones simultáneas y las 50 subpeticiones.
- Ejecutar primero y registrar después: un 1102 o un disparo repetido duplica efectos.
- Crear formateadores `Intl.DateTimeFormat` dentro de bucles: cuestan CPU; cachéalos por zona horaria.
- Usar la API de Node `web-push` o librerías que dependan de `net`/`tls`: no funcionan en Workers.
- Añadir middleware o `proxy.ts` pesado: corre en cada petición y se come los 10 ms.
- Poner valores reales en `wrangler.jsonc`, en el ADR o en el handoff (el repo y `ops/state` son públicos), incluidos IDs de cuenta, nombres de proyectos de Supabase con su referencia y direcciones internas.
- Un tercer cron "para pruebas" en la cuenta: el cupo es de 5 por cuenta, no por Worker.

## 11. Cierre de ticket

- [ ] `tsc --noEmit`, ESLint, Vitest y guardrail en verde.
- [ ] Solo se tocaron los `allowed_files` del ticket.
- [ ] Prueba de subpeticiones ≤ 50 y de idempotencia del despachador (WK3-CRON-001).
- [ ] CPU medida por ruta principal y tamaño del Worker anotados en el handoff (WK1-FND-001, WK4-HARD-001).
- [ ] Ningún secreto en `vars`, en `NEXT_PUBLIC_*`, en registros ni en el repo.
- [ ] Mapa de datos actualizado si hay columna o destino externo nuevo.
- [ ] Cada [validar] resuelto en el ticket queda en el ADR con su resultado.
