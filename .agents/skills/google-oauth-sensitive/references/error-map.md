# Errores de Google → estado → mensaje

Las claves de mensaje son **propuesta**: las crea, en `src/messages/es/` y `src/messages/en/` con las mismas claves, el ticket que tenga `src/messages/**` en sus `allowed_files` (`WK1-HUD-002`; en la Semana 2 ningún ticket lo tiene, así que `WK2-ARC-002` debe asignarlo **[validar]**). El servidor devuelve la clave (o un código de un enum cerrado que la consola traduce a clave), nunca el texto ni la respuesta cruda de Google. El texto de ejemplo es orientativo y respeta el vocabulario: sin «OAuth», «Token», «API».

Columna «Estado»: valor de `connected_accounts.status` tras el error. «sin fila» = no se crea ninguna; «sin cambio» = la fila queda como estaba. Los códigos de error de la API de Google se leen de `error.errors[].reason` o `error.status` en el cuerpo; valídalo con Zod y trata lo desconocido como la fila «otro».

## Vinculación (inicio y retorno)

| Origen | Señal de Google | Estado | Clave | Ejemplo ES |
|---|---|---|---|---|
| Retorno | `error=access_denied` (el usuario canceló) | sin fila | `connect.cancelled` | Vinculación cancelada. Puedes intentarlo cuando quieras. |
| Retorno | `state` inválido, caducado, de otra sesión o sin cookie (control propio) | sin fila | `connect.expired` | La vinculación caducó. Vuelve a pulsar «Vincular cuenta». |
| Token | `invalid_grant` en el intercambio (código usado o caducado, `code_verifier` no coincide) | sin fila | `connect.expired` | Igual que arriba. |
| Token | Respuesta sin `refresh_token` | sin fila | `connect.retry` | No pudimos completar la vinculación. Inténtalo de nuevo. |
| Token | `scope` sin ninguno de los tres permitidos | sin fila (revocar lo recibido) | `connect.noPermissions` | Para funcionar necesitamos acceso al calendario o a las tareas. |
| Token | `scope` con parte de los tres | `active`, `scopes` = lo concedido | `connect.partialPermissions` | Cuenta vinculada con permisos parciales. Algunas funciones quedan desactivadas. |
| Token | Scope sensible fuera de la lista | sin fila (revocar, incidente) | `connect.retry` | Igual que arriba. |
| Token | `invalid_client` / `unauthorized_client` | sin fila; alerta de operación | `common.serviceUnavailable` | El servicio no está disponible ahora. |
| Página de Google | `redirect_uri_mismatch`, `admin_policy_enforced`, `org_internal` | no llegan al retorno: Google los muestra en su página **[validar]** | — (runbook) | — |
| Token | Red o 5xx | sin fila | `connect.retry` | Igual que arriba. |

## Uso (renovación, lecturas y escrituras)

| Origen | Señal de Google | Estado | Clave | Ejemplo ES |
|---|---|---|---|---|
| Renovación | `invalid_grant` | `revoked` | `accounts.relinkRequired` | Necesitamos que vuelvas a vincular esta cuenta de Google. |
| Renovación | `invalid_client` / `unauthorized_client` | sin cambio; alerta de operación | `common.serviceUnavailable` | El servicio no está disponible ahora. |
| Calendar/Tasks | 401 | sin cambio; renovar una vez y reintentar una vez. Si la renovación da `invalid_grant` → `revoked` | `accounts.relinkRequired` si aplica | — |
| Calendar/Tasks | 403 `insufficientPermissions` o `ACCESS_TOKEN_SCOPE_INSUFFICIENT` | `active`; quitar el scope afectado de `scopes` | `accounts.missingPermission` | A esta cuenta le falta un permiso. Vincúlala de nuevo para activarlo. |
| Calendar/Tasks | 403 `rateLimitExceeded` / `userRateLimitExceeded`, o 429 | sin cambio; una espera y un reintento como máximo | `google.busy` | Google está saturado. Lo intentaremos más tarde. |
| Calendar/Tasks | 403 servicio no habilitado en el proyecto (`accessNotConfigured` / `SERVICE_DISABLED`) | sin cambio; alerta de operación | `common.serviceUnavailable` | El servicio no está disponible ahora. |
| Escritura | 404 (calendario, lista o elemento ya no existe) | sin cambio; tarjeta `failed` | `google.targetNotFound` | No encontramos el calendario o la lista de destino. |
| Escritura | 409 en `events.insert` con `id` propio | sin cambio; **éxito** (ya existía) | — | — |
| Escritura | 400 (datos rechazados) | sin cambio; tarjeta `failed` | `google.rejected` | Google no aceptó el cambio. Revisa la tarjeta y edítala. |
| Cualquiera | 5xx o red | sin cambio; un reintento; luego `failed` en la tarjeta si era escritura | `google.unavailable` | Google no responde ahora. Inténtalo más tarde. |
| Cualquiera | otro | sin cambio; registro sin datos personales | `google.unavailable` | Igual que arriba. |

## Desvinculación

| Señal de Google en revoke | Estado | Clave | Ejemplo ES |
|---|---|---|---|
| 200 | fila borrada | `accounts.unlinked` | Cuenta desvinculada. |
| 400 (ya inválido) | fila borrada | `accounts.unlinked` | Igual que arriba. |
| 5xx o red tras un reintento | fila borrada | `accounts.unlinkedRevokePending` | Cuenta desvinculada aquí. Para retirar también el acceso en Google, revísalo en la seguridad de tu cuenta de Google. |
