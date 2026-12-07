---
name: supabase-rls-hitl
description: Fija cómo diseñar, migrar y probar la capa de datos de Command Wall en Supabase (las 5 tablas, RLS, privilegios por columna, las RPC consume_operation, resolve_approval y claim_approved_action, el disparador de alta y Realtime) y la autorización humana en sus tres capas. Se activa al escribir o revisar contratos SQL, migraciones en supabase/migrations/, código de src/server/hitl/ o src/server/ops/, o pruebas pgTAP o Vitest sobre RLS, Energía Operativa, LOCKDOWN o la Cola de Autorización.
---

# supabase-rls-hitl

Capas L3 (base de datos) y L5 (autorización humana) de la sección 4.1 del plan, más las enmiendas E4 y E5.

| Agente | Usa este skill para | Tickets |
|---|---|---|
| `vektor-architect` | Convertir el borrador SQL en contrato | WK1-ARC-001 |
| `workers-backend-builder` | Migraciones, Energía Operativa, ejecutor HITL | WK1-DB-001, WK2-OPS-001, WK2-HITL-001 |
| `db-qa-gatekeeper` | Demostrar con pruebas que nada de esto se puede saltar (solo lee y ejecuta) | WK1-QA-001 y compuertas posteriores |

Referencias:
- [references/esquema-referencia.sql](references/esquema-referencia.sql): SQL completo (tablas, políticas, privilegios, 3 RPC, disparador, Realtime). Borrador, no migración.
- [references/pruebas-referencia.md](references/pruebas-referencia.md): esqueleto pgTAP y Vitest con dos usuarios.

## 1. Invariantes (romper uno bloquea el merge)

1. Exactamente 5 tablas en `public`: `users`, `connected_accounts`, `protocols`, `approval_queue`, `execution_logs`. Push, Telegram y pagos son filas de `connected_accounts` con otro `provider`, nunca tablas nuevas.
2. Columnas exactas (E4 solo añade `connected_accounts.label` y `execution_logs.dedupe_key`, única y anulable):
   - `users`: id, email, plan, ai_engine, lockdown_active, sound_enabled, timezone, daily_ops_used, monthly_ops_used, last_op_at, created_at
   - `connected_accounts`: id, user_id, provider, label, encrypted_tokens, scopes, status, updated_at
   - `protocols`: id, user_id, type, enabled, config, last_run_at, next_run_at
   - `approval_queue`: id, user_id, protocol_type, title, summary, action_type, proposed_payload, status, created_at, resolved_at
   - `execution_logs`: id, user_id, protocol_type, engine_used, status, message, dedupe_key, created_at
3. Valores cerrados: `provider` ∈ {google, webpush, telegram, billing} **[validar nombres en el contrato]**; `protocols.type` ∈ {morning_briefing, schedule_architect, daily_debrief, email_shield}; `approval_queue.status` ∈ {pending, approved, executing, executed, failed, aborted, expired}.
4. RLS activo en las 5. `anon` sin ningún privilegio en tablas ni funciones.
5. El navegador solo escribe `users(sound_enabled, timezone, lockdown_active)` y nunca lee `encrypted_tokens`. Todo lo demás: RPC o servidor.
6. Nada escribe en Google sin que `claim_approved_action` devuelva una fila.
7. Nunca `DROP TABLE` ni `TRUNCATE`. Todo cambio de columna actualiza `.orchestrator/contracts/security/data-map.json` en el mismo cambio.

## 2. Matriz de acceso (contrato)

| Tabla | `authenticated` (navegador, publishable key) | `service_role` (Worker, secret key) | Realtime |
|---|---|---|---|
| `users` | SELECT su fila · UPDATE solo `sound_enabled`, `timezone`, `lockdown_active` | SELECT, INSERT, UPDATE, DELETE | no |
| `connected_accounts` | SELECT de `id, user_id, provider, label, scopes, status, updated_at` en sus filas | ídem | no |
| `protocols` | SELECT sus filas | ídem | no |
| `approval_queue` | SELECT sus filas · cambios solo vía `resolve_approval` | ídem + `claim_approved_action` | sí |
| `execution_logs` | SELECT sus filas | ídem | sí |

Sin INSERT ni DELETE para `authenticated` en ninguna tabla: la fila de `users` la crea el disparador; las demás, el servidor. `service_role` no recibe TRUNCATE.

## 3. Tres filtros distintos (la trampa central)

- **RLS filtra filas; los privilegios filtran tablas y columnas.** Las dos capas deben dejar pasar. Una política `auth.uid() = id` perfecta no impide `update users set plan = 'pro'` sobre la propia fila: eso lo impide que `authenticated` no tenga UPDATE sobre `plan`.
- **Revocar una columna no anula un GRANT de tabla.** `revoke select (encrypted_tokens)` después de `grant select on table` no hace nada. Patrón correcto: `revoke all` de la tabla y `grant select (col1, col2, ...)` de las permitidas.
- **Consecuencia en el cliente:** `from('connected_accounts').select('*')` falla con `42501`. Listar columnas siempre. También fallan `.upsert()` sobre `users` (exige INSERT) y cualquier `.update()` que incluya una columna no concedida.
- **No depender de los privilegios por defecto.** Supabase concede privilegios amplios a `anon`, `authenticated` y `service_role` sobre lo que se crea en `public` **[validar el ajuste de exposición de tablas nuevas de cada proyecto]**. La migración revoca todo y concede explícitamente, así el resultado es el mismo en local, vista previa y producción.
- **Las funciones nacen con EXECUTE para PUBLIC.** `revoke execute ... from authenticated` sin `from public` no cierra nada.
- **SECURITY DEFINER salta RLS** (el dueño es el de las tablas y no se usa FORCE). Cada RPC ejecutable por `authenticated` filtra por `auth.uid()` a mano; `claim_approved_action` no, y por eso solo la ejecuta `service_role` (4.3).
- **RLS en UPDATE/DELETE de filas ajenas no da error: afecta 0 filas.** Las pruebas comprueban el efecto, no la ausencia de error.

## 4. Funciones RPC

Comunes a todas: `security definer`, `set search_path = ''`, nombres totalmente calificados (`public.users`, `auth.uid()`; lo de `pg_catalog` se resuelve igual). Los nombres de parámetro son públicos: PostgREST los empareja por nombre en `rpc('resolve_approval', { id, decision })`. Dentro de PL/pgSQL, `id` choca con la columna: calificar como `resolve_approval.id` y usar alias de tabla. `create or replace` conserva los privilegios; **cambiar la firma crea otra función** con EXECUTE para PUBLIC y hay que repetir los `revoke`/`grant`.

| Función | EXECUTE | Devuelve |
|---|---|---|
| `consume_operation(kind text)` | authenticated, service_role | `jsonb` `{ok, ...}` |
| `resolve_approval(id uuid, decision text, edited_payload jsonb default null)` | authenticated | fila de `approval_queue` o excepción |
| `claim_approved_action(id uuid)` | solo service_role | `setof approval_queue` (0 o 1 fila) |

### 4.1 `consume_operation` (Energía Operativa, WK2-OPS-001)

Pasos, en este orden y dentro de la misma transacción:
1. `auth.uid()` nulo → `NOT_AUTHENTICATED`. `kind` fuera de {manual, scheduled} **[validar lista]** → `INVALID_KIND`.
2. `select ... for update` sobre la fila de `users`: serializa las llamadas concurrentes. Sin este bloqueo, 20 peticiones simultáneas leen el mismo contador y pasan todas.
3. `lockdown_active` → `LOCKDOWN`.
4. Hora con `clock_timestamp()` tras obtener el bloqueo. Si la fecha local de `last_op_at` difiere de la de ahora en `users.timezone`, `daily_ops_used` vuelve a 0. Zona no reconocida → UTC (el navegador puede escribir `timezone`; la función no debe romperse).
5. `daily_ops_used >= 8` → `DAILY_LIMIT`. `kind = 'manual'` y menos de 60 s desde `last_op_at` → `COOLDOWN` con `retry_after_s`.
6. Incrementa `daily_ops_used`, `monthly_ops_used` y fija `last_op_at`. Devuelve `{ok: true, daily_ops_used, daily_limit, remaining}`.

En una ejecución manual, la ruta de servidor (`src/app/api/ops/**`, `src/app/api/capture/**`) llama a `consume_operation` con el cliente de la sesión del usuario (publishable key + su sesión), no con la secret key: con esta, `auth.uid()` es nulo. `kind` lo fija el servidor, nunca el cuerpo de la petición. Una sola llamada por ejecución, antes del router de motores (skill `ai-router-zero-cost`).

Decisiones abiertas para `vektor-architect` (no improvisarlas en la migración):
- **Ruta programada [validar]:** el despachador usa la secret key, `auth.uid()` es nulo y la función responde `NOT_AUTHENTICATED`. Hace falta una variante solo para `service_role` con `user_id` explícito, o equivalente. Si las programadas consumen Energía también está abierto en `cloudflare-workers-cron`.
- **Cambio de zona horaria [validar]:** como `timezone` es editable, un usuario puede saltar a una zona donde ya es "mañana" y reiniciar el contador antes de tiempo (trampa T25 de `security-audit`: validar la zona IANA y ligar el reinicio a la fecha del último consumo, sin añadir columnas).
- **Enfriamiento compartido [validar]:** `last_op_at` es único; una operación programada también arranca los 60 s de la siguiente manual.
- **Reinicio mensual [validar]:** el borrador reinicia `monthly_ops_used` al cambiar de mes en la zona del usuario; la especificación solo fija el diario.

### 4.2 `resolve_approval` (Cola de Autorización)

- Solo desde `pending`; si no, `NOT_PENDING`. Filtra por `user_id = auth.uid()`; tarjeta ajena o inexistente → `NOT_FOUND` (no distinguir ambos casos).
- `approve` → `approved`, aplica `edited_payload` si viene, fija `resolved_at`. Con LOCKDOWN → `LOCKDOWN`.
- `abort` → `aborted` y `resolved_at`. Permitido en LOCKDOWN.
- `edit` → guarda `edited_payload` y la tarjeta sigue en `pending`. Exige un objeto JSON (`INVALID_PAYLOAD`). El borrador también lo permite en LOCKDOWN.
- La consola congela APROBAR, EDITAR y ABORTAR durante LOCKDOWN (skill `neomilitarist-hud`). Si la base debe rechazar también abortar y editar lo fija el contrato **[validar]**; aprobar se rechaza siempre.
- Errores: `raise exception` con SQLSTATE `P0001` y `message` = código estable. El cliente compara `error.message` con la lista y lo traduce a una clave de `src/messages/` (ES y EN); nunca muestra el código ni texto de Postgres. Nombres exactos de `decision` **[validar en el contrato]**.

### 4.3 `claim_approved_action` (única puerta hacia Google)

```sql
update public.approval_queue as aq
   set status = 'executing'
 where aq.id = claim_approved_action.id
   and aq.status = 'approved'
   and exists (select 1 from public.users as u
                where u.id = aq.user_id and u.lockdown_active = false)
returning aq.*;
```

- Una sola sentencia: la comprobación de estado, la de LOCKDOWN y el cambio son atómicos. No partirla en SELECT + UPDATE (doble clic = doble escritura).
- Conjunto vacío = no se escribe en Google, sin excepciones ni reintentos.
- No usa `auth.uid()`: su guardia es que solo `service_role` tiene EXECUTE (`revoke ... from public, anon, authenticated`).
- Opción para el contrato **[validar]**: declararla `security invoker` daría una segunda barrera (sin UPDATE en la tabla, un EXECUTE concedido por error no bastaría). El borrador sigue la especificación (DEFINER).

## 5. Autorización humana en tres capas

1. **Base de datos:** `claim_approved_action` + `resolve_approval` (sección 4).
2. **Código:** los adaptadores de escritura de Google solo se importan desde `src/server/hitl/`. Regla ESLint (`no-restricted-imports` con `patterns`) en todo `src/` salvo `src/server/hitl/**`, más la regla R7 del guardrail. Ruta de los adaptadores de escritura **[validar: la fija vektor-architect]**; los de lectura viven en `src/server/google/`.
3. **Pruebas:** intentar escribir sin `approved`, con LOCKDOWN y con doble clic; las tres deben acabar con 0 o 1 llamada a Google, nunca 2.

Flujo del ejecutor (WK2-HITL-001), en `src/server/hitl/`:
1. Recibe el `id` de la tarjeta, valida con Zod, comprueba el origen y verifica la sesión en servidor.
2. **Propiedad antes de reclamar:** `claim_approved_action` no mira `auth.uid()`. Comprueba que la tarjeta es del usuario de la sesión (lectura con su cliente, filtrada por RLS, o `user_id` explícito con la secret key); si no, responde igual que "no existe". Sin esto, A dispara la ejecución de una tarjeta aprobada de B (IDOR, trampa T5 de `security-audit`).
3. Llama a `claim_approved_action(id)` con la secret key. Vacío → responde que no hay nada que ejecutar y termina.
4. Valida `proposed_payload` con el esquema Zod de su `action_type`. El usuario pudo editarlo: es entrada no confiable.
5. Descifra el acceso de Google y llama al adaptador de escritura.
6. Marca el resultado con guardia de estado: `update ... set status = 'executed' where id = $1 and status = 'executing'` (o `failed`), y escribe en `execution_logs` con un `dedupe_key` derivado del `id` de la tarjeta, con un prefijo que no se confunda con el del despachador (`<protocol_id>:<next_run_at>`, skill `cloudflare-workers-cron`) **[validar formato]**. `message` guarda una clave de `src/messages/`, no texto literal (regla 4 de la constitución) **[validar formato en el contrato]**; nunca detalles internos ni la respuesta de Google.
7. Nunca devolver `executing` a `approved` ni reintentar solo: si Google aplicó la escritura y la respuesta se perdió, el reintento la duplica. Qué hacer con filas atascadas en `executing` **[validar: decisión de vektor-architect]**.

## 6. Procedimiento por agente

### vektor-architect (WK1-ARC-001)
1. Partir de `references/esquema-referencia.sql`; resolver cada **[validar]** o dejarlo explícito en un ADR.
2. Publicar el DDL en `.orchestrator/contracts/sql/`. La matriz de la sección 2 va a `.orchestrator/contracts/security/data-map.json` en `WK1-SEC-000` (dueño de `.orchestrator/contracts/security/**`; dos tickets en curso no comparten archivos), con la clase de cada columna: `encrypted_tokens` = `secret`, legible solo por servidor.
3. Definir el catálogo de `action_type` con su esquema Zod en `src/contracts/`.

### workers-backend-builder (WK1-DB-001, WK2-OPS-001, WK2-HITL-001)
1. `supabase migration new <nombre>` → `supabase/migrations/<marca_de_tiempo>_<nombre>.sql`. Nunca editar una migración ya aplicada: crear otra.
2. `supabase db reset` en local aplica todo desde cero; debe terminar sin errores antes de abrir PR.
3. Cambios posteriores sin `DROP TABLE`: `alter table ... add column`, sustituir un CHECK con `alter table ... drop constraint ... , add constraint ...`, `alter policy` para políticas. Comprobar que el guardrail acepta esas formas **[validar]**.
4. Aplicar primero a `commandwall-preview` y después a `commandwall-prod`.
5. En el servidor, el cliente con secret key solo se crea en `src/server/**`; el navegador usa siempre la publishable key.

### db-qa-gatekeeper (WK1-QA-001)
No escribe archivos: las pruebas las escribe `workers-backend-builder` (pgTAP en `supabase/tests/` dentro de WK1-DB-001; Vitest de concurrencia en WK2-OPS-001). El gatekeeper las ejecuta y señala en su informe cada caso ausente.
1. `supabase db reset` limpio y `supabase test db` en verde.
2. Ejecutar las comprobaciones de catálogo de la sección 7.
3. Casos mínimos (esqueleto en `references/pruebas-referencia.md`):
   - A no lee ni modifica filas de B (modificar: comprobar que la fila de B no cambió).
   - A no cambia `plan` ni contadores (`42501`).
   - A no lee `encrypted_tokens`, ni con `select('*')` (`42501`).
   - `consume_operation`: 20 llamadas concurrentes con `kind = 'scheduled'` → exactamente 8 `ok`. Con `'manual'` el enfriamiento deja pasar 1, así que **no sirve para probar el tope de 8**.
   - `claim_approved_action` con LOCKDOWN → vacío; segunda reclamación → vacío; `authenticated` → `42501`.
4. La concurrencia no se puede probar en pgTAP (una conexión): va en Vitest contra la base local.

## 7. Comprobaciones verificables

```sql
-- Exactamente 5 tablas y RLS en las 5 (esperado: 5, 5)
select count(*) as tables, count(*) filter (where relrowsecurity) as with_rls
  from pg_class
 where relnamespace = 'public'::regnamespace and relkind = 'r';

-- Privilegios clave (esperado: false, false, false, false)
select has_column_privilege('authenticated', 'public.connected_accounts', 'encrypted_tokens', 'SELECT'),
       has_column_privilege('authenticated', 'public.users', 'plan', 'UPDATE'),
       has_function_privilege('authenticated', 'public.claim_approved_action(uuid)', 'EXECUTE'),
       has_table_privilege('anon', 'public.users', 'SELECT');

-- Toda función de public: SECURITY DEFINER y search_path vacío (esperado: 0 filas;
-- si el contrato declara alguna SECURITY INVOKER, excluirla por nombre)
select proname from pg_proc
 where pronamespace = 'public'::regnamespace
   and not (prosecdef and proconfig @> array['search_path=""']);

-- Realtime (esperado: approval_queue, execution_logs)
select tablename from pg_publication_tables where pubname = 'supabase_realtime';
```

El Security Advisor del panel de Supabase también señala tablas sin RLS y funciones con `search_path` mutable **[validar disponibilidad en el plan gratuito]**.

## 8. Claves, Realtime y entornos

- **Publishable key** en el navegador (rol `anon` hasta iniciar sesión, `authenticated` después). **Secret key** solo en el Worker: actúa como `service_role` y salta RLS. Nunca en una variable `NEXT_PUBLIC_*`, nunca en registros, nunca en el repo.
- **Realtime:** `approval_queue` y `execution_logs` están en `supabase_realtime`; `postgres_changes` aplica RLS y exige SELECT del rol. Un canal abierto sin sesión (rol `anon`) no recibe filas: suscribirse después de iniciar sesión (si además da error o calla **[validar]**).
- `connected_accounts` no se publica en Realtime.
- **Capa gratuita:** 500 MB de base de datos; el proyecto se pausa tras 7 días de baja actividad; 2 proyectos: `commandwall-prod` y `commandwall-preview`. No hay tercer proyecto para pruebas: se prueba en local.
- **Keep-alive (`0 6 * * *`, skill `cloudflare-workers-cron`):** a vista previa se llega con su publishable key, y `anon` no tiene privilegios en ninguna tabla ni función: una consulta a una tabla devuelve `42501`. No conceder nada a `anon` para el keep-alive; qué petición cuenta como actividad sin abrir permisos **[validar]**.
- **Latido sin usuario:** `execution_logs.user_id` es `not null` en el borrador, así que el latido diario no cabe como fila. Decisión de `vektor-architect` **[validar]**: `user_id` anulable (RLS ya oculta esas filas a todo usuario) o latido solo en los registros del Worker. Nunca una sexta tabla.

## 9. Anti-patrones

- Añadir una sexta tabla (por ejemplo `push_subscriptions` o `audit_log`). Va como `provider` o como fila de `execution_logs`.
- Política `for all using (auth.uid() = user_id)` como única protección: deja escribir cualquier columna de la propia fila.
- `grant select on table connected_accounts` "para simplificar" y confiar en no pedir `encrypted_tokens` desde el cliente.
- Leer el estado de la tarjeta, comprobar en TypeScript y después actualizar: carrera entre doble clic y LOCKDOWN. La decisión la toma una sentencia SQL.
- Usar la secret key en rutas que leen datos del usuario para "evitar errores de RLS": oculta fallos de permisos y salta el aislamiento entre usuarios.
- Funciones sin `set search_path = ''` o con nombres sin calificar.
- Probar RLS solo con el rol dueño o con `service_role`: ambos saltan RLS y todo "funciona".
- Confiar en la ausencia de error como prueba de aislamiento (UPDATE ajeno = 0 filas, sin error).
- Valores reales de claves, ids de proyecto o direcciones internas en migraciones, pruebas o handoffs: el repo es público.
