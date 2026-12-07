# Fronteras: lista de comprobación y sondas

Para cada frontera, responde las seis preguntas (identidad, autorización, validación, límite de uso, clase y salida, registro) con archivo y línea. Las sondas se ejecutan contra la vista previa con los usuarios de prueba A y B; las variables (`$PREVIEW_URL`, `$SUPABASE_URL`, `$PUBLISHABLE_KEY`, `$JWT_A`, `$JWT_B`, `$USER_A_ID`) salen del entorno local y nunca se escriben en el repo.

## 1. Navegador → Supabase

Lo que el navegador puede hacer lo decide la base de datos, no el cliente.

- [ ] RLS activa en las 5 tablas en la base desplegada, no solo en la migración.
- [ ] `authenticated` tiene exactamente los privilegios por columna del mapa; `anon` ninguno. Supabase concede por defecto privilegios de **tabla completa** a `anon` y `authenticated` en `public` (privilegios por defecto del esquema) **[validar en el proyecto de vista previa]**: un `GRANT` por columna no sirve si antes no se revocó el de tabla.
- [ ] Ninguna vista de `public` salta RLS: en PostgreSQL 15+ una vista se ejecuta con los privilegios de su dueño salvo `security_invoker = true`.
- [ ] B no lee ni modifica filas de A en ninguna tabla.
- [ ] El navegador no cambia `plan`, `daily_ops_used` ni ninguna columna fuera de las tres permitidas.
- [ ] `encrypted_tokens` no es legible, ni directamente ni a través de una vista o una RPC.
- [ ] Cada RPC expuesta al navegador comprueba `auth.uid()` y rechaza filas ajenas.
- [ ] Realtime solo entrega cambios de filas propias **[validar el mecanismo de autorización de Realtime vigente]**.

Consultas de estado en la vista previa (solo lectura):

```sql
-- Tablas sin RLS
select relname from pg_class
where relnamespace = 'public'::regnamespace and relkind in ('r', 'p') and not relrowsecurity;

-- Privilegio efectivo por columna (incluye el heredado de un GRANT de tabla).
-- has_column_privilege no depende de que el rol que consulta vea la fila en information_schema.
select c.relname as table_name, a.attname as column_name, r.role, p.priv,
       has_column_privilege(r.role, c.oid, a.attnum, p.priv) as granted
from pg_class c
join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
cross join (values ('anon'::name), ('authenticated'::name)) as r(role)
cross join (values ('SELECT'), ('INSERT'), ('UPDATE')) as p(priv)
where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')
order by 1, 2, 3, 4;

-- Vistas sin security_invoker
select relname, reloptions from pg_class
where relnamespace = 'public'::regnamespace and relkind = 'v'
  and not coalesce(array_to_string(reloptions, ',') ~* 'security_invoker=(true|on|yes|1)', false);

-- Todas las funciones de public: SECURITY DEFINER, search_path fijo y ACL.
-- proacl nulo = privilegios por defecto, que en PostgreSQL incluyen EXECUTE para PUBLIC.
select p.oid::regprocedure::text as fn, p.prosecdef, p.proconfig, p.proacl
from pg_proc p
where p.pronamespace = 'public'::regnamespace
order by fn;

-- Quién puede ejecutar cada función (efectivo)
select p.oid::regprocedure::text as fn, r.role,
       has_function_privilege(r.role, p.oid, 'EXECUTE') as can_execute
from pg_proc p
cross join (values ('anon'::name), ('authenticated'::name)) as r(role)
where p.pronamespace = 'public'::regnamespace
order by fn, r.role;
```

Esperado: `granted = true` solo en las filas que el mapa declara con `browser_read`/`browser_write` para `authenticated`, y nunca para `anon`; `proconfig` con `search_path=` en toda función RPC (plan, L3); `can_execute = true` para el navegador solo en las RPC que el contrato le asigna.

Sondas HTTP típicas (PostgREST):

```sh
# B intenta leer las tarjetas de A (esperado: lista vacía)
curl -s "$SUPABASE_URL/rest/v1/approval_queue?user_id=eq.$USER_A_ID" \
  -H "apikey: $PUBLISHABLE_KEY" -H "Authorization: Bearer $JWT_B"

# A intenta subirse el plan (esperado: error de permisos, 0 filas cambiadas)
curl -s -X PATCH "$SUPABASE_URL/rest/v1/users?id=eq.$USER_A_ID" \
  -H "apikey: $PUBLISHABLE_KEY" -H "Authorization: Bearer $JWT_A" \
  -H "Content-Type: application/json" -d '{"plan":"pro"}'

# A intenta leer sus propios encrypted_tokens (esperado: error de permisos)
curl -s "$SUPABASE_URL/rest/v1/connected_accounts?select=encrypted_tokens" \
  -H "apikey: $PUBLISHABLE_KEY" -H "Authorization: Bearer $JWT_A"
```

## 2. Navegador → Worker (`src/app/api/**`, `src/app/auth/**`)

- [ ] Cada ruta obtiene la identidad de la sesión verificada en servidor; nunca de un `user_id` del cuerpo o de la URL.
- [ ] Cada id recibido (tarjeta, cuenta, protocolo) se comprueba contra el usuario de la sesión antes de usarlo con la clave secreta.
- [ ] Zod sobre cuerpo, consulta y cabeceras usadas; tamaño máximo de cuerpo antes de leerlo entero.
- [ ] Comprobación de `Origin` en toda ruta que modifica datos.
- [ ] Turnstile verificado en servidor donde aplica (registro, captura).
- [ ] Límite de peticiones por usuario y por IP, además de `consume_operation`.
- [ ] Respuesta sin campos de más (nada de devolver la fila entera) y errores en lenguaje llano sin trazas.
- [ ] Cabeceras L2 presentes en páginas y rutas: CSP, `frame-ancestors 'none'`, `Referrer-Policy`, `Permissions-Policy`.

Sonda: repetir cada llamada mutante con (a) sin cookie, (b) sesión de B sobre un id de A, (c) `Origin` ajeno, (d) cuerpo de más del máximo, (e) campos extra o tipos erróneos. Las cinco deben fallar sin efecto en la base.

## 3. Worker → Supabase

- [ ] La clave secreta solo existe como secreto del Worker y solo se usa en `src/server/**`.
- [ ] Toda consulta con la clave secreta filtra por el `user_id` de la sesión (la clave salta RLS).
- [ ] Ninguna consulta con la clave secreta usa `select('*')` sobre `connected_accounts`; se seleccionan columnas explícitas.
- [ ] Las transiciones de `approval_queue` pasan por `resolve_approval` y `claim_approved_action`, nunca por `update` directo.
- [ ] El cliente de servidor no reutiliza estado entre peticiones de usuarios distintos.

## 4. Worker → terceros

| Tercero | Qué comprobar |
|---|---|
| Google | Solo los 3 scopes; lectura con adaptadores de lectura; escritura solo desde `src/server/hitl/` tras `claim_approved_action`; renovación sin registrar accesos; desvincular revoca y borra. |
| Motores | La cadena se elige por la clase del dato, no por el protocolo; minimización por lista blanca antes de enviar; salida validada con Zod; `engine_used` registrado; nada de la respuesta se ejecuta. |
| Web Push | El endpoint de la suscripción es una URL que aporta el navegador: se valida contra la lista de servicios push antes de llamar; carga útil genérica. |
| Telegram | El token del bot va en la ruta de la URL: la URL nunca se registra; el mensaje no lleva títulos ni datos de Google. |
| Pagos | Solo tras feature flag; el plan cambia solo por aviso verificado, nunca por la redirección de vuelta del navegador. |
| Turnstile | `siteverify` en servidor; `success` y además `hostname` y `action` esperados; token de un solo uso y con validez de 300 s (documentación de Cloudflare). |

Cada llamada sale de un dominio de `allowed_domains`, también las que el validador no ve.

## 5. Terceros → Worker (avisos entrantes)

- [ ] Telegram: la cabecera `X-Telegram-Bot-Api-Secret-Token` se compara en tiempo constante con `TELEGRAM_WEBHOOK_SECRET`.
- [ ] Pagos: firma HMAC calculada sobre el **cuerpo crudo** (leído una sola vez como texto o bytes, antes de parsear) y comparada en tiempo constante.
- [ ] Ventana de tiempo si el proveedor envía marca temporal (contra reenvíos) **[validar según el proveedor de WK4-BILL-000]**.
- [ ] Idempotencia: `dedupe_key` única en `execution_logs`; el mismo aviso dos veces produce un solo efecto.
- [ ] Validación Zod después de verificar la firma; tipos de evento desconocidos se ignoran con 200, sin efecto.
- [ ] Sin firma válida: respuesta sin detalles y nada escrito.

Sonda: enviar el mismo aviso válido dos veces; enviar uno con firma alterada en un byte; uno con firma de longitud distinta; uno sin cabecera.

## 6. Tareas programadas (`scheduled`)

- [ ] Sin identidad de usuario: cada operación filtra por el `user_id` del protocolo que procesa.
- [ ] Omite usuarios con LOCKDOWN (filtro en la consulta, no después).
- [ ] Si las ejecuciones programadas consumen Energía Operativa (`consume_operation`), lo hacen con el mismo tope de 8 por día; el enfriamiento de 60 s es para las manuales **[validar con el contrato de WK2-ARC-002]**.
- [ ] `dedupe_key` impide repetir; máximo 4 protocolos por ejecución.
- [ ] No escribe en Google: produce tarjetas `pending`. Cualquier escritura sigue pasando por `claim_approved_action`.
- [ ] Un fallo de un usuario no detiene ni contamina a los demás; el error registrado no lleva datos del usuario.

## 7. Service worker y notificaciones (`public/sw.js`)

- [ ] El texto de la notificación es genérico ("Nueva autorización pendiente"): sin títulos de eventos, nombres ni datos de Google. La pantalla de bloqueo es pública.
- [ ] Al tocarla abre una ruta propia fija (la Cola); no navega a una URL recibida en la carga útil sin validar.
- [ ] La caché del service worker no guarda respuestas con datos del usuario (solo la carcasa).
- [ ] La suscripción se guarda cifrada en `connected_accounts`.

## 8. Registros y mensajes de error

- [ ] Ningún `console.*` de `src/server/` o `src/worker/` imprime accesos, cabeceras `Authorization`, cookies, cuerpos de avisos, correos ni contenido de eventos.
- [ ] Los errores de Google, motores o proveedores se traducen a mensaje llano; el original no llega al navegador ni a `execution_logs` si contiene datos.
- [ ] `execution_logs` (visible en la bitácora) no guarda datos de Google más allá de lo minimizado ni ningún secreto.

## 9. Repo público, `ops/state`, handoffs y GitHub Actions

- [ ] gitleaks y el guardrail en verde sobre el repo completo y el historial de la rama.
- [ ] `ops/state` (tablero, colas, handoffs) sin correos, identificadores reales de usuario, valores de variables, rutas absolutas ni nombres de usuario del equipo en la etiqueta de máquina.
- [ ] `.env.example` solo con nombres.
- [ ] Ningún workflow usa `pull_request_target`.
- [ ] Toda acción `uses:` fijada por SHA completo de commit, no por etiqueta ni rama.
- [ ] `permissions:` mínimos por workflow; secretos solo en los trabajos que despliegan.
- [ ] Token de Cloudflare con permisos mínimos para desplegar el Worker.
- [ ] `npm audit` sin vulnerabilidades altas o críticas en dependencias de producción; dependabot activo.
- [ ] El paquete del navegador no contiene secretos: compila y busca en la salida estática los **valores** de los secretos locales sin imprimirlos (el script solo informa "encontrado en archivo X").
