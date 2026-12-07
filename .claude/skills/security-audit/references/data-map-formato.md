# Formato de `data-map.json`

Ruta: `.orchestrator/contracts/security/data-map.json`. Dueño: `vektor-architect`. Lo crea `WK1-SEC-000` y lo valida `validate-data-map.mjs` en `pre-commit` y en CI. Regla 8 de la constitución: toda columna nueva y todo destino externo nuevo se declara aquí **en el mismo cambio**.

## Estructura

| Clave | Tipo | Contenido |
|---|---|---|
| `version` | entero | Sube en 1 con cada cambio. El informe de auditoría cita la versión revisada. |
| `updated` | fecha ISO | Día del último cambio. |
| `classes` | objeto | Las cuatro clases y su definición. Lista cerrada: el validador rechaza cualquier otra. |
| `tables` | objeto | Una entrada por tabla. Exactamente las 5 de la constitución. |
| `tables.<t>.rls` | booleano | `true` obligatorio. |
| `tables.<t>.columns.<c>` | objeto | Ver campos por columna. |
| `flows` | lista | Datos en tránsito que salen del Worker o entran en él. |
| `allowed_domains` | lista | Lista cerrada de dominios externos permitidos. |

### Clases

| Clase | Definición |
|---|---|
| `public` | Puede verla cualquiera sin perjuicio: configuración no sensible, identificadores de protocolo, estados. |
| `personal` | Dato del usuario o sobre él que no viene de Google: correo, zona horaria, texto tecleado en la Terminal de Captura, preferencias, plan. |
| `secret` | Su exposición permite actuar en nombre del usuario o del sistema: accesos de Google, suscripciones push, chat de Telegram vinculado, claves, secretos de avisos. Nunca legible desde el navegador; cifrado en reposo. |
| `google_user_data` | Cualquier dato leído de Google Calendar o Tasks, y lo derivado de él (resúmenes, propuestas basadas en eventos). Sujeto a la política de datos de usuario de Google y al uso limitado. Solo hacia la cadena privada y minimizado. |

Si un dato encaja en dos clases, gana la más restrictiva (`secret` > `google_user_data` > `personal` > `public`).

### Campos por columna

| Campo | Tipo | Significado |
|---|---|---|
| `class` | enum de `classes` | Clase del contenido. |
| `browser_read` | booleano | El rol `authenticated` tiene `SELECT` sobre la columna (con RLS limitando a sus filas). |
| `browser_write` | booleano | El rol `authenticated` tiene `INSERT` o `UPDATE` sobre la columna. Solo `true` en `users.sound_enabled`, `users.timezone`, `users.lockdown_active`. |
| `encrypted` | booleano | Se guarda cifrada con AES-256-GCM (formato `v1.<kid>.<iv>.<cifrado>`). |
| `retention` | texto | Cuánto se conserva y qué lo borra: `account_lifetime`, `until_unlink`, `90d`, etc. Los valores concretos los fija el arquitecto. |
| `notes` | texto | Justificación, excepciones, RPC que la modifica. |

### Campos por flujo

| Campo | Significado |
|---|---|
| `id` | Identificador estable, por ejemplo `F-AI-PRIVATE-01`. Las pruebas y los informes lo citan. |
| `data` | Qué viaja, en concreto (por ejemplo, "título, hora y duración de eventos del día"). |
| `source` | Origen: `browser`, `worker`, `supabase`, `scheduled`, o un tercero. |
| `destination` | Destino lógico: `google_calendar`, `ai_fast_chain`, `ai_private_chain`, `web_push`, `telegram`, `billing`, `turnstile`. |
| `class` | Clase más restrictiva de lo que viaja. |
| `external_domain` | Dominio contactado; debe estar en `allowed_domains`. `null` si no sale de la plataforma. |
| `purpose` | Para qué, en una frase. |

### Campos por dominio permitido

| Campo | Significado |
|---|---|
| `host` | Nombre exacto. Comodines solo si el destino lo exige (servicios push) y anotados en `notes`. |
| `classes` | Clases de datos del usuario que pueden viajar a ese dominio. Las credenciales propias del servicio (clave del motor, token del bot) no cuentan aquí; se declaran como secretos del Worker. |
| `purpose` | Para qué se usa. |
| `notes` | Condición o pendiente de validar. |

## Ejemplo reducido

Valores ilustrativos. Las columnas reales salen del contrato de `WK1-ARC-001`; los hosts marcados se confirman en su ticket.

```json
{
  "version": 1,
  "updated": "2026-12-07",
  "classes": {
    "public": "Visible sin perjuicio para nadie.",
    "personal": "Dato del usuario que no viene de Google.",
    "secret": "Permite actuar en nombre del usuario o del sistema. Nunca en el navegador; cifrado.",
    "google_user_data": "Leído de Google Calendar o Tasks, o derivado de ello. Solo cadena privada y minimizado."
  },
  "tables": {
    "users": {
      "rls": true,
      "columns": {
        "id": { "class": "personal", "browser_read": true, "browser_write": false, "encrypted": false, "retention": "account_lifetime", "notes": "= auth.uid()" },
        "plan": { "class": "personal", "browser_read": true, "browser_write": false, "encrypted": false, "retention": "account_lifetime", "notes": "Solo el servidor tras un aviso de pago verificado." },
        "lockdown_active": { "class": "personal", "browser_read": true, "browser_write": true, "encrypted": false, "retention": "account_lifetime", "notes": "" }
      }
    },
    "connected_accounts": {
      "rls": true,
      "columns": {
        "provider": { "class": "public", "browser_read": true, "browser_write": false, "encrypted": false, "retention": "until_unlink", "notes": "google, push, telegram, billing" },
        "label": { "class": "personal", "browser_read": true, "browser_write": false, "encrypted": false, "retention": "until_unlink", "notes": "E4" },
        "encrypted_tokens": { "class": "secret", "browser_read": false, "browser_write": false, "encrypted": true, "retention": "until_unlink", "notes": "AAD user_id:provider" }
      }
    },
    "execution_logs": {
      "rls": true,
      "columns": {
        "dedupe_key": { "class": "personal", "browser_read": false, "browser_write": false, "encrypted": false, "retention": "90d", "notes": "E4. UNIQUE y anulable. <protocol_id>:<next_run_at ISO UTC> o id del aviso entrante." }
      }
    }
  },
  "flows": [
    { "id": "F-AI-FAST-01", "data": "Texto tecleado en la Terminal de Captura", "source": "worker", "destination": "ai_fast_chain", "class": "personal", "external_domain": "generativelanguage.googleapis.com", "purpose": "Proponer una tarjeta de schedule_architect." },
    { "id": "F-AI-PRIV-01", "data": "Título, hora y duración de los eventos del día", "source": "scheduled", "destination": "ai_private_chain", "class": "google_user_data", "external_domain": "api.groq.com", "purpose": "Resumen de morning_briefing." }
  ],
  "allowed_domains": [
    { "host": "oauth2.googleapis.com", "classes": ["secret"], "purpose": "Intercambio y renovación de accesos.", "notes": "" },
    { "host": "accounts.google.com", "classes": [], "purpose": "Destino de la redirección de «Vincular cuenta»; el Worker no le envía datos del usuario.", "notes": "" },
    { "host": "www.googleapis.com", "classes": ["google_user_data", "secret"], "purpose": "Calendar.", "notes": "[validar hosts exactos en WK2-GGL-001]" },
    { "host": "tasks.googleapis.com", "classes": ["google_user_data", "secret"], "purpose": "Tasks.", "notes": "[validar hosts exactos en WK2-GGL-001]" },
    { "host": "generativelanguage.googleapis.com", "classes": ["personal"], "purpose": "Cadena rápida.", "notes": "Nunca google_user_data (E3) [validar en WK1-SEC-001]" },
    { "host": "api.groq.com", "classes": ["personal", "google_user_data"], "purpose": "Cadena rápida y privada.", "notes": "[validar condiciones de uso de datos en WK1-SEC-001]" },
    { "host": "challenges.cloudflare.com", "classes": ["public"], "purpose": "Verificación de Turnstile.", "notes": "" },
    { "host": "api.telegram.org", "classes": ["public", "secret"], "purpose": "Avisos sin contenido sensible.", "notes": "secret = solo el chat vinculado; el texto es genérico." }
  ]
}
```

Los servicios push (el host lo dicta el navegador del usuario en la suscripción) se declaran como entradas con comodín y su lista exacta se fija en `WK3-PUSH-001` **[validar]**.

## Qué comprueba `validate-data-map.mjs`

Obligatorias (cada una con su caso de prueba en `.orchestrator/scripts/__tests__/validate-data-map.test.mjs`):

| # | Falla si | Fuente que lee |
|---|---|---|
| V1 | Una columna creada o añadida en `supabase/migrations/` no está en el mapa | `CREATE TABLE`, `ALTER TABLE … ADD COLUMN` |
| V2 | El mapa declara una columna o tabla que no existe en las migraciones (incluye columnas borradas o renombradas) | Ídem, con `DROP COLUMN` y `RENAME` |
| V3 | Una tabla no tiene RLS, o el mapa dice `rls: false` | `ALTER TABLE … ENABLE ROW LEVEL SECURITY` |
| V4 | Los privilegios por columna de `authenticated` no coinciden con `browser_read`/`browser_write` (también si hay un `GRANT` de tabla completa) | `GRANT`/`REVOKE` en migraciones |
| V5 | Una columna `class: "secret"` tiene `browser_read: true`, o un `GRANT SELECT` que la incluye | Mapa y `GRANT` |
| V6 | Un archivo de `src/server/` contiene una URL o host literal que no está en `allowed_domains` | Literales `https://…` y hosts en `src/server/**` |

Recomendadas (estructura del propio mapa):

- `classes` es exactamente la lista cerrada de cuatro; cada `class` usada pertenece a ella.
- Exactamente las 5 tablas de la constitución.
- Cada `flows[].external_domain` existe en `allowed_domains` y su `class` está en `classes` de ese dominio.
- Toda columna `secret` tiene `encrypted: true` salvo excepción en `notes`.
- `browser_write: true` solo en las tres columnas permitidas.
- `anon` sin privilegios sobre ninguna columna.

Límites conocidos (se cubren a mano en el paso 3 del método):

- No ve URL construidas en tiempo de ejecución (endpoint de la suscripción push, cadenas de motores leídas de variables de entorno, `APP_URL`).
- No ve los privilegios por defecto que Supabase aplica fuera de las migraciones (tabla completa para `anon` y `authenticated`, `EXECUTE` en funciones) **[validar en el proyecto]**: el validador debe exigir un `REVOKE` explícito por tabla y función antes de los `GRANT` por columna.
- Lee las migraciones, no la base de datos desplegada. Comparar con la vista previa (`information_schema.column_privileges`, `pg_class.relrowsecurity`) es parte de la auditoría, no del validador.
- No es Node con dependencias: debe correr antes de `npm install`, en Windows, macOS y Linux, con LF.
