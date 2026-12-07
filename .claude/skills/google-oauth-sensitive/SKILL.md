---
name: google-oauth-sensitive
description: "Guía la conexión de cuentas de Google en Command Wall con identidad básica por Supabase Auth, el flujo propio «Vincular cuenta» (PKCE S256, state ligado a una cookie sellada, acceso sin conexión), el cifrado AES-256-GCM de los accesos, su renovación y revocación, las lecturas de Calendar y Tasks y el expediente de verificación de scopes sensibles. Se activa al construir o auditar src/server/google/, src/app/api/connect/, src/app/auth/, src/server/crypto/ o la tabla connected_accounts, al tocar cualquier scope de Google, y al preparar la publicación o verificación de la app en Google Cloud (WK2-AUTH-001, WK2-SEC-001, WK2-GGL-001, WK4-GOV-001, DOM-001)."
---

# google-oauth-sensitive

Para `workers-backend-builder` (construcción) y `oauth-security-auditor` (auditoría y expediente). Manda la constitución (secciones 2 y 6) y el plan (E8, sección 4 «Cifrado», tickets citados). Las rutas y nombres marcados «propuesta» los fija el contrato de `WK2-ARC-002`; si el contrato dice otra cosa, gana el contrato.

## 1. Reglas duras

1. **Scopes permitidos, exactamente tres** (lista cerrada, en una sola constante de `src/server/google/`):
   - `https://www.googleapis.com/auth/calendar.events`
   - `https://www.googleapis.com/auth/calendar.readonly`
   - `https://www.googleapis.com/auth/tasks`
2. **Gmail prohibido.** Ningún scope de Gmail ni el de acceso completo al correo. La regla R2 del guardrail bloquea sus literales en *cualquier* archivo, incluida la documentación y las pruebas: no los escribas ni como ejemplo negativo. Para probar R2, construye la cadena por concatenación dentro de la prueba del guardrail, no aquí.
3. **Supabase no guarda ni refresca los accesos del proveedor.** Los gestiona el Worker. No uses `provider_token` ni `provider_refresh_token` de la sesión de Supabase para nada.
4. **Escrituras en Google solo desde `src/server/hitl/`**, tras `claim_approved_action`. `WK2-GGL-001` entrega solo adaptadores de **lectura**; los de escritura solo los importa `hitl` (ESLint + R7). Dónde viven los de escritura lo fija `WK2-ARC-002` **[validar]**: `WK2-HITL-001` solo puede escribir en `src/server/hitl/**`, así que o viven ahí o los crea otro ticket con `src/server/google/**`.
5. **Secretos:** `GOOGLE_CLIENT_SECRET` y `TOKEN_ENCRYPTION_KEY_V1` solo como secretos del Worker. Nunca en `NEXT_PUBLIC_*`, nunca en registros, nunca en mensajes de error.
6. **Texto visible:** el servidor devuelve **claves** de `src/messages/`, nunca frases. Ningún texto de interfaz dice «OAuth», «Token» ni «API»; el verbo es «Vincular cuenta».

## 2. Arquitectura en dos pasos (E8)

| Paso | Quién | Scopes | Para qué |
|---|---|---|---|
| 1. Identidad | Supabase Auth, proveedor Google (`WK2-AUTH-001`) | solo `openid email profile` | Sesión por cookies con `@supabase/ssr`. Sin scopes sensibles, el registro no muestra la pantalla de app no verificada y cabe en <90 s. |
| 2. Vincular cuenta | Flujo propio del Worker (`WK2-GGL-001`) | los tres de la regla 1 | Acceso sin conexión a Calendar y Tasks. Admite **varias cuentas Google por usuario** (una fila de `connected_accounts` por cuenta, con `label`). |

Comprobaciones del paso 1:
- `signInWithOAuth` no recibe `scopes` adicionales ni `queryParams` con `access_type=offline`.
- En servidor, la sesión se verifica contra Supabase (`getUser()`), no se confía en la cookie decodificada.
- La URL de retorno de Supabase (`src/app/auth/callback/route.ts`) redirige solo a rutas internas fijas.

## 3. Paso 2: «Vincular cuenta» (procedimiento)

Rutas (propuesta): `GET /api/connect/google/start`, `GET /api/connect/google/callback`, `DELETE /api/connect/google/[accountId]`.

**Inicio (`start`)**
1. Exige sesión verificada; sin sesión → 401 sin detalles.
2. Genera `code_verifier` (32 bytes aleatorios, base64url) y `code_challenge = base64url(SHA-256(verifier))`.
3. Genera `state` = 32 bytes aleatorios en base64url. **No** metas `user_id` ni otros datos en `state`: viaja a Google y sería un dato saliente más para el mapa de datos.
4. Guarda `{state, verifier, uid, exp}` (exp = ahora + 10 min) en una cookie **sellada** con AES-GCM (el sellado autentica: una cookie alterada no se abre), con `HttpOnly; Secure; SameSite=Lax; Path=/api/connect/google; Max-Age=600`. `SameSite=Strict` rompe el retorno desde Google. El `verifier` nunca viaja en `state` ni en la URL.
5. Redirige a `https://accounts.google.com/o/oauth2/v2/auth` con: `client_id`, `redirect_uri` (de la lista cerrada, sección 7), `response_type=code`, `scope` (los tres, separados por espacio), `access_type=offline`, `prompt=consent`, `state`, `code_challenge`, `code_challenge_method=S256`. **No** envíes `include_granted_scopes=true`.

Llave del sellado: no existe en la tabla de secretos (plan 2.7). Opción sin secreto nuevo: derivarla con HKDF-SHA-256 desde los bytes de la llave de cifrado activa con un `info` propio (`cw-link-cookie-v1`); importa esos bytes aparte con uso `deriveKey` (la llave AES no extraíble no sirve como material HKDF). Opción alternativa: secreto dedicado añadido por el arquitecto a `.env.example` y a la sección 2.7. Decisión de `WK2-ARC-002` **[validar]**.

**Retorno (`callback`)**
1. Borra la cookie de vinculación en **todas** las salidas.
2. Si llega `error` → mapea según [references/error-map.md](references/error-map.md) y redirige. No hay intercambio.
3. Verifica, en este orden: la cookie existe y se abre (sellado válido), `exp` no vencido, `state` de la URL == `state` de la cookie en tiempo constante (`crypto.subtle.timingSafeEqual`, extensión de Workers, con longitudes iguales comprobadas antes), `uid` == usuario de la sesión verificada actual. Cualquier fallo → `connect.expired`, sin intercambio.
4. Intercambia **solo en servidor**: `POST https://oauth2.googleapis.com/token` (form-urlencoded) con `grant_type=authorization_code`, `code`, `code_verifier`, `client_id`, `client_secret` y el **mismo** `redirect_uri` del inicio.
5. Valida la respuesta con Zod. Exige `refresh_token` (con `prompt=consent` debe llegar); si falta, no guardes nada.
6. **Consentimiento granular:** lee el campo `scope` (separado por espacios). Guarda en `connected_accounts.scopes` la intersección con la lista de la regla 1. Si no queda ninguno de los tres, revoca lo recibido y no crees la fila. Si aparece un scope sensible fuera de la lista, revoca y registra un incidente sin datos personales.
7. Cifra (sección 5) y crea o actualiza la fila (`provider = 'google'`) con `status = 'active'` y su `label` (E4: texto visible de la cuenta, lo muestra el gestor de cuentas). De dónde sale la `label` (elegida por el usuario en `start`, validada con Zod y llevada en la cookie sellada, o derivada de la cuenta) lo fija `WK2-ARC-002` **[validar]**; el borrador de `supabase-rls-hitl` la limita a 120 caracteres.
8. Redirige a una ruta fija construida desde `APP_URL` (p. ej. `/consola?link=<resultado>` con resultado de un enum cerrado). **Nunca** tomes el destino de un parámetro de la petición.

**Degradación por scope ausente**

| Falta | Se pierde | Se mantiene |
|---|---|---|
| `calendar.events` | Crear o mover eventos (`schedule_architect`, reprogramaciones de `daily_debrief`) | Lectura de agenda si está `calendar.readonly` |
| `calendar.readonly` | Listar calendarios y leer metadatos del calendario (`calendarList`, `calendars.get`) **[validar]**; los eventos se siguen leyendo con `calendar.events`. Sin ambos, `morning_briefing` sin agenda | Tareas |
| `tasks` | Leer y crear tareas | Calendario |

Los protocolos consultan `scopes` antes de proponer una tarjeta; una tarjeta que no podría ejecutarse no se crea, y la consola ofrece «Vincular cuenta» de nuevo (clave `accounts.missingPermission`).

## 4. Identidad de la cuenta vinculada

El paso 2 no pide `openid`/`email`, así que la respuesta no trae `id_token`. Para evitar duplicar la misma cuenta Google en un usuario, el contrato decide el identificador. Opción sin scopes extra: `GET .../calendar/v3/calendars/primary` devuelve `id`, que es la dirección de la cuenta **[validar]**; exige que se haya concedido `calendar.readonly` **[validar]**, así que con consentimiento parcial puede no estar disponible. Si se guarda, es dato `personal` y va al mapa de datos; guardarlo en una columna nueva exige enmienda aprobada (E4 fija las columnas exactas) y declararla en el mapa de datos en el mismo cambio (regla 8). Añadir `openid email` al paso 2 cambia la lista de la regla 1 y requiere al arquitecto.

## 5. Cifrado en `connected_accounts.encrypted_tokens` (`WK2-SEC-001`)

- Contenido cifrado: JSON `{ rt, at, exp }` (refresh token, access token, caducidad en epoch ms).
- AES-256-GCM con Web Crypto. Llave importada `raw`, **no extraíble**, cacheada a nivel de módulo por aislado.
- IV aleatorio de **12 bytes por cada cifrado** (`crypto.getRandomValues`). Cada reescritura tras renovar genera IV nuevo.
- Datos asociados: `${user_id}:${provider}` en UTF-8. Descifrar con otro `user_id` debe fallar (prueba obligatoria).
- Formato: `v1.<kid>.<iv>.<cifrado>`, con `iv` y `cifrado` en base64url sin relleno; `cifrado` incluye la etiqueta GCM de 16 bytes que Web Crypto añade al final. `v1` es la versión del formato; `kid` elige la llave.
- Llave `TOKEN_ENCRYPTION_KEY_V1`: 32 bytes en base64, secreto del Worker. Convención propuesta: `kid` `V1` → variable `TOKEN_ENCRYPTION_KEY_V1`.
- **Rotación por `kid`:** se añade `TOKEN_ENCRYPTION_KEY_V2` (y su nombre a `.env.example` y a la sección 2.7 del plan en el mismo cambio), se cifra todo lo nuevo con la activa, se descifra con la que indique el `kid`, y cada renovación reescribe con la activa. Las cuentas sin uso no se renuevan solas: hace falta un recifrado por lotes. La llave vieja se retira solo cuando no queda ninguna fila con su prefijo (`v1.V1.`). Procedimiento en el runbook de `WK4-REL-001`.
- Límite conocido: con varias cuentas Google, todas las filas de un usuario comparten AAD, así que una fila podría sustituirse por otra del mismo usuario sin detección. Si el arquitecto lo considera relevante, el AAD se amplía con el id de fila; hoy la constitución fija `user_id:provider`.
- El navegador nunca lee `encrypted_tokens` (privilegios por columna). El Worker escribe con la clave secreta de Supabase desde `src/server/db/`.

## 6. Renovación, uso y desvinculación

**Obtener un access token válido (bajo demanda):**
1. Descifra. Si `exp - 60 s > ahora`, usa `at`.
2. Si no: `POST https://oauth2.googleapis.com/token` con `grant_type=refresh_token`, `refresh_token`, `client_id`, `client_secret`.
3. Éxito → reescribe cifrado (nuevo `at`, `exp`; si llega un `refresh_token` nuevo, sustitúyelo) y actualiza `scopes` con el `scope` devuelto.
4. `invalid_grant` → `status = 'revoked'` (la concesión ya no vale; hay que volver a vincular), no reintentes, aviso en lenguaje llano (`accounts.relinkRequired`). Causas según la documentación de Google: el usuario retiró el acceso; seis meses sin usar el refresh token; modo Testing (caducidad a 7 días); acceso por tiempo limitado vencido; restricción de un administrador de Workspace; o más de 100 refresh tokens vivos por cuenta y cliente (se invalida el más antiguo sin aviso: cada «Vincular cuenta» repetido gasta uno). El cambio de contraseña solo invalida si hay scopes de Gmail, que aquí no existen.
5. `invalid_client` / `unauthorized_client` → problema de configuración del servidor. **No** marques `revoked` (marcaría a todos los usuarios); alerta de operación.
6. Ante 401 de Calendar/Tasks: renueva una vez y reintenta una vez. Tabla completa en [references/error-map.md](references/error-map.md).

Renovaciones concurrentes (despachador y ejecución manual): se asume que ambos access tokens valen y que gana la última escritura **[validar]**. Si la respuesta trae un `refresh_token` nuevo, la escritura debe ser condicional (`updated_at` sin cambios desde la lectura) para no pisarlo con el viejo.

**Desvincular (`DELETE`):** comprueba el origen de la petición (L2), verifica sesión y propiedad de la fila (IDOR, trampa T5 de `security-audit`) → `POST https://oauth2.googleapis.com/revoke` (form-urlencoded, `token=<refresh token>`) → borra la fila. Si Google responde 400 (ya inválido), borra igual. Si falla por red o 5xx tras un reintento, borra y avisa (`accounts.unlinkedRevokePending`) de que puede retirar el acceso desde su cuenta de Google. Al borrar la cuenta de usuario, revoca todas sus filas antes.

Trampa: revocar en Google retira la concesión completa de esa cuenta para el cliente **[validar]**. Por eso: al volver a vincular la misma cuenta **no** revoques el refresh token anterior después de recibir el nuevo; y si dos usuarios de Command Wall vincularon la misma cuenta Google, desvincular en uno puede invalidar al otro (que pasará a `revoked`).

## 7. Redirecciones

- Lista **cerrada** de `redirect_uri` por entorno, en código y registrada igual en la consola de Google (coincidencia exacta, sin comodines):
  - local: `http://localhost:<puerto>/api/connect/google/callback`
  - preview: un nombre de host **fijo** del Worker de vista previa (las URL por versión cambian y no pueden registrarse una a una) **[validar]**
  - producción: `${APP_URL}/api/connect/google/callback`
- El código elige la entrada según `APP_URL`; si `APP_URL` no está en la lista, falla cerrado.
- Sin redirecciones abiertas: ni `next`, ni `returnTo`, ni `redirect` aceptados del cliente.
- Recomendado: cliente OAuth y proyecto de Google Cloud separados para local/preview (modo Testing aceptable allí) y producción. Los despliegues de vista previa nunca usan el cliente de producción.
- `DOM-001` cambia `APP_URL` y las direcciones registradas en Google **sin cambios de código**.

## 8. Lecturas (adaptadores de `src/server/google/`)

- **Calendar `events.list`:** `GET https://www.googleapis.com/calendar/v3/calendars/{calendarId}/events` con `timeMin`, `timeMax` (RFC 3339 con desfase), `singleEvents=true`, `orderBy=startTime` (exige `singleEvents=true`), `timeZone` del usuario y `fields` mínimo (`items(id,summary,start,end,status),nextPageToken`). Pagina con `pageToken`.
- Eventos de día completo traen `start.date`, no `start.dateTime`: calcula la duración sin romperte.
- **Tasks:** `GET https://tasks.googleapis.com/tasks/v1/users/@me/lists` y `GET https://tasks.googleapis.com/tasks/v1/lists/{tasklist}/tasks`. Pagina con `pageToken`. `due` solo guarda la fecha (la hora se descarta); las tareas sin `due` no salen si filtras por `dueMin`/`dueMax`.
- **Minimización** antes de cualquier motor: título, hora y duración. Nunca asistentes ni descripciones. Los datos de Google solo van a `AI_PRIVATE_CHAIN`.
- Todos los dominios usados (`accounts.google.com`, `oauth2.googleapis.com`, `www.googleapis.com`, `tasks.googleapis.com`) figuran en `.orchestrator/contracts/security/data-map.json`.

## 9. Escrituras (solo `src/server/hitl/`)

- `events.insert`, `events.patch`, `tasks.insert`, `tasks.patch` y similares solo tras `claim_approved_action`.
- `events.insert` con `id` propio derivado de la fila de `approval_queue` (base32hex en minúsculas, a-v y 0-9, 5–1024 caracteres): un reintento devuelve 409 y se trata como éxito. Usa `sendUpdates=none`.
- `tasks.insert` no ofrece idempotencia equivalente **[validar]**: ante un corte de red tras el envío, no reintentes a ciegas; deja `failed` con mensaje que pide revisar.

## 10. Publicación y verificación en Google

- **Testing:** autorizaciones y refresh tokens caducan a los 7 días; máximo 100 usuarios de prueba. Solo para desarrollo.
- **Producción sin verificar:** pantalla de advertencia y tope **vitalicio** de 100 usuarios nuevos.
- **Verificación de scopes sensibles:** gratuita; plazo no publicado por Google **[validar]**. Exige todos los dominios autorizados verificados en Search Console por una cuenta propietaria o editora del proyecto, página de inicio en un dominio propio que no sea solo un inicio de sesión, política de privacidad en el mismo dominio de la página de inicio, video de demostración del flujo completo con la pantalla de consentimiento en inglés y justificación por scope. Los scopes sensibles no requieren la evaluación de seguridad de los restringidos.
- Si `*.workers.dev` sirve como dominio autorizado: **no confirmado [validar]**. La vía segura es el dominio propio (`DOM-001`).
- Checklist completa del expediente (`WK4-GOV-001`): [references/verification-checklist.md](references/verification-checklist.md).

## 11. Comprobaciones verificables (auditor y compuerta)

- [ ] Búsqueda en el repo: las únicas URL de scope de Google son las tres de la regla 1, y viven en una sola constante.
- [ ] Prueba: la URL de autorización contiene exactamente los tres scopes, `access_type=offline`, `prompt=consent`, `code_challenge_method=S256`, y no contiene `include_granted_scopes`.
- [ ] Pruebas del callback: `state` alterado, caducado, de otra sesión o sin cookie → rechazo sin llamada al endpoint de token.
- [ ] Prueba: `code_verifier` no aparece en `state` ni en ninguna URL.
- [ ] Prueba: respuesta con `scope` parcial guarda solo lo concedido; sin ninguno de los tres no crea fila.
- [ ] Prueba: el destino del callback no cambia con parámetros añadidos (`?next=https://...`).
- [ ] Cifrado: vectores de prueba; 1000 cifrados del mismo texto dan 1000 IV distintos; AAD de otro usuario falla; `kid` viejo descifra y la reescritura usa el activo.
- [ ] Base de datos: el rol del navegador no puede seleccionar `encrypted_tokens` (prueba con el cliente publicable).
- [ ] `invalid_grant` simulado → `revoked`; `invalid_client` simulado → estado intacto.
- [ ] Desvincular llama a revoke y borra la fila; con revoke en 400 también borra.
- [ ] Ningún import de adaptadores de escritura fuera de `src/server/hitl/` (R7 + ESLint).
- [ ] Registros y `execution_logs` sin `code`, `state`, tokens, cuerpos de Google ni direcciones de correo.
- [ ] Paquete del navegador sin `GOOGLE_CLIENT_SECRET` ni llaves: búsqueda en `.open-next/assets/` (lo que se sirve al navegador), no en todo `.open-next/`, cuyo código de servidor nombra la variable legítimamente.
- [ ] `DELETE` con el `accountId` de otro usuario → rechazo, sin llamada a revoke.
- [ ] Consola de Google Cloud: pantalla de consentimiento con exactamente los tres scopes sensibles declarados y ningún scope de Gmail (captura en `docs/audits/`).

## 12. Anti-patrones y trampas

- Pedir los scopes sensibles en «Continuar con Google»: dispara la pantalla de app no verificada en el registro.
- Usar `provider_refresh_token` de Supabase: Supabase no lo renueva y no está cifrado con nuestra llave.
- Intercambiar el código en el navegador o exponer `client_secret` a una ruta prerenderizada.
- Confiar en los scopes pedidos en vez de leer el `scope` concedido.
- Si identidad y vinculación comparten cliente OAuth, el `scope` devuelto puede incluir `openid`/`email`/`profile` ya concedidos **[validar]**: filtra por intersección, no rechaces por ellos.
- Supabase Auth registra su propia URL de retorno en el cliente de Google (dominio de Supabase); cómo afecta a los dominios autorizados en la verificación **[validar en `WK2-AUTH-001`/`DOM-001`]**. Alternativa: cliente o proyecto de Google separado solo para identidad.
- Marcar `revoked` ante cualquier error: solo `invalid_grant` lo justifica.
- Reutilizar un IV, o dejar el IV fijo en pruebas y olvidarlo así.
- Mensajes de error con la respuesta cruda de Google: filtran detalles y jerga a la interfaz.
- Añadir un scope «por si acaso»: obliga a reverificar y la justificación por scope debe explicar por qué uno más estrecho no sirve.

Estados de `connected_accounts.status` usados aquí: `active` y `revoked` (requiere volver a vincular), alineados con el borrador `supabase-rls-hitl/references/esquema-referencia.sql` (`active`, `revoked`, `error`). El conjunto definitivo lo fija el contrato de `WK1-ARC-001` **[validar]**.
