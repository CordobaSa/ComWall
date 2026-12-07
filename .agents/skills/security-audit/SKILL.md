---
name: security-audit
description: Ejecuta el método de auditoría de seguridad de Command Wall en cinco pasos (mapa de datos, validación del mapa, caza de huecos por frontera, verificación con prueba reproducible y corrección con regresión) y redacta el informe en docs/audits/. Se activa en los tickets de auditoría (WK1-SEC-001, WK2-SEC-002, WK3-SEC-003, WK4-SEC-004) y en WK1-SEC-000, al revisar RLS, privilegios, cifrado, scopes, firmas de avisos entrantes, salida de datos hacia motores o terceros, o cuando haya que clasificar un hallazgo de seguridad o decidir si bloquea un merge.
---

# security-audit

Método repetible de la sección 4.1 del plan (`docs/PLAN_MAESTRO.md`). La constitución manda sobre este skill.

## Quién hace qué

| Agente | Papel en el método | Escribe en |
|---|---|---|
| `oauth-security-auditor` (Antigravity) | Ejecuta los pasos 1-5, decide severidad, firma el informe | `docs/audits/**` |
| `db-qa-gatekeeper` (Claude Code) | Ejecuta las pruebas de reproducción y de regresión, corre `/security-review` (o una sesión de Claude Code si el subagente no puede invocarlo **[validar]**) | nada (sin `Write`/`Edit`; solo lee y ejecuta) |
| `vektor-architect` | Mantiene el mapa de datos y su versión | `.orchestrator/contracts/security/**` |
| Builder dueño del archivo | Aplica la corrección y añade la prueba de regresión | sus `allowed_files` |

El auditor **no corrige código**: en los tickets `*-SEC-*` de auditoría sus `allowed_files` son `docs/audits/**`. Cada hallazgo confirmado se convierte en un ticket de corrección para el dueño de los archivos.

## Cuándo se ejecuta

- `WK1-SEC-001`, `WK2-SEC-002`, `WK3-SEC-003`, `WK4-SEC-004`: pasada completa al cierre de cada semana, más los criterios propios de cada ticket (ver "Foco por ticket").
- `WK1-SEC-000` crea el mapa y `validate-data-map.mjs` (pasos 1 y 2); `WK4-HARD-001` completa L1 y L2; `DOM-001` activa los seguros de zona.
- `WK2-SEC-001` (Cifrado) es un ticket de **construcción** de `workers-backend-builder`, no una auditoría: lo guía `google-oauth-sensitive`; este método solo aporta la comprobación de L4 en la pasada de `WK2-SEC-002`.
- Cualquier cambio que añada una columna, un destino externo, una ruta de servidor o un aviso entrante: como mínimo los pasos 1, 2 y la frontera afectada del paso 3.

## Entradas obligatorias antes de empezar

1. `PROJECT_CONSTITUTION.md` completo y la sección 4.1 del plan.
2. `.orchestrator/contracts/security/data-map.json` (anota su `version`).
3. Contratos de `.orchestrator/contracts/sql/` y `api/`, migraciones de `supabase/migrations/`, código de `src/server/`, `src/worker/`, `src/app/api/`, `src/app/auth/`, `src/proxy.ts`, `src/lib/supabase/`, `public/sw.js`, `.github/workflows/`.
4. Acceso al **entorno de vista previa** (`commandwall-preview` y el Worker de vista previa) con dos usuarios de prueba, A y B. Sus credenciales están en `.env.local` de la máquina y llegan a las sondas como variables de entorno del proceso: ningún agente lee, imprime ni copia ese archivo (Claude Code lo tiene en `permissions.deny`).
5. Sondas activas (llamadas que intentan leer o modificar) **solo en vista previa** y con cuentas de prueba. En producción, solo lectura pasiva de configuración: cabeceras de respuesta, scopes declarados en la consola de Google, ajustes del repo.

Si falta una pieza porque su ticket aún no existe (por ejemplo, el validador antes de `WK1-SEC-000`), hazlo a mano y anótalo en el informe como "comprobación manual".

## Paso 1 — Mapa de datos

Formato completo: [references/data-map-formato.md](references/data-map-formato.md).

- [ ] Cada columna de las 5 tablas tiene `class`, `browser_read`, `browser_write`, `encrypted`, `retention`.
- [ ] Cada dato que sale del Worker tiene un flujo con `external_domain` presente en `allowed_domains`.
- [ ] Ningún flujo de clase `google_user_data` apunta a un dominio de la cadena rápida.
- [ ] Toda columna `secret` tiene `browser_read: false` y `encrypted: true` (salvo excepción anotada en `notes`).
- [ ] `browser_write: true` solo en `users.sound_enabled`, `users.timezone`, `users.lockdown_active`.
- [ ] Exactamente las 5 tablas (`users`, `connected_accounts`, `protocols`, `approval_queue`, `execution_logs`), con las dos columnas de E4: `execution_logs.dedupe_key` (única y anulable; sin la restricción `UNIQUE` no hay idempotencia) y `connected_accounts.label`. Push, Telegram y pagos son filas de `connected_accounts` con otro `provider`, no tablas nuevas.
- [ ] El mapa refleja el estado real del código, no el deseado. Si difiere, eso ya es un hallazgo.

## Paso 2 — Validar el mapa

Ejecuta `node .orchestrator/scripts/validate-data-map.mjs` (flags definidos en `WK1-SEC-000`). Debe fallar si:

- una columna de `supabase/migrations/` no está en el mapa, o el mapa declara una que no existe;
- una tabla no tiene RLS;
- los privilegios por columna de `authenticated` difieren de `browser_read`/`browser_write`;
- una columna `secret` es legible desde el navegador;
- `src/server/` llama a un dominio que no está en `allowed_domains`.

Comprobación verificable: el validador tiene un caso de prueba que falla por cada una de esas cinco causas. Si un caso falta, es hallazgo (severidad medio). El validador es estático: las URL construidas en tiempo de ejecución (suscripciones push, cadenas de motores por variable de entorno) se cubren en el paso 3.

## Paso 3 — Cazar huecos por frontera

Recorre cada dato del mapa por cada frontera que cruza. Lista detallada y sondas: [references/fronteras.md](references/fronteras.md).

Fronteras:

1. navegador → Supabase
2. navegador → Worker
3. Worker → Supabase
4. Worker → terceros (Google, motores, Web Push, Telegram, pagos, Turnstile)
5. terceros → Worker (avisos entrantes)
6. tareas programadas (`scheduled`)
7. service worker y notificaciones
8. registros y mensajes de error
9. repo público, rama `ops/state`, handoffs y GitHub Actions

En cada frontera responde las seis preguntas y anota la respuesta con archivo y línea:

| Pregunta | Qué cuenta como respuesta |
|---|---|
| Identidad | Quién llama y cómo se verifica en servidor (no en el cliente) |
| Autorización | Qué impide actuar sobre filas o recursos de otro usuario |
| Validación de entrada | Esquema Zod aplicado antes de usar el dato; tamaño máximo |
| Límite de uso | Cuota (`consume_operation`), enfriamiento, límite de peticiones |
| Clase de dato y salida | Clase según el mapa y destino permitido para esa clase |
| Registro | Qué se registra; sin secretos ni datos personales |

Después recorre **siempre** la lista de trampas del proyecto: [references/trampas.md](references/trampas.md). Cada trampa tiene cómo localizarla y cómo demostrarla.

### Complemento: `/security-review`

`db-qa-gatekeeper` (o una sesión de Claude Code) ejecuta `/security-review` sobre el diff de la rama contra `origin/develop`. Sus resultados son **candidatos**, no hallazgos: pasan por el paso 4 igual que los propios. Pega en el informe solo lo que sobrevive.

## Paso 4 — Verificar y filtrar

Por cada candidato:

1. Escribe la prueba mínima que demuestra el fallo contra la vista previa: llamada HTTP, consulta SQL con el JWT de un usuario de prueba, o prueba Vitest/SQL. Usa nombres de variables de entorno, **nunca valores**. Se guarda en `docs/audits/<TICKET>/probes/`, salvo la de un hallazgo crítico o alto abierto: esa queda fuera del repo hasta que se fusione la corrección (ver "Informe").
2. Ejecútala (o pide a `db-qa-gatekeeper` que lo haga) y anota resultado esperado frente a observado.
3. Si se reproduce: hallazgo confirmado, asigna severidad.
4. Si no se reproduce: descártalo con el motivo concreto (por ejemplo, "RLS devuelve 0 filas para B; prueba `probes/03.sql`").

Reglas:

- **Ningún hallazgo llega al informe sin su prueba.** "Podría pasar" no es un hallazgo; es un descartado o una nota de defensa en profundidad con su propia prueba de que falta la capa.
- Una prueba que necesita datos o secretos reales para funcionar está mal diseñada: usa usuarios y cuentas de prueba de vista previa.
- Las pruebas de escritura en Google usan una cuenta de Google de prueba vinculada en vista previa.

### Severidad

| Nivel | Criterio | Merge |
|---|---|---|
| Crítico | Exposición de secretos o de datos de otro usuario; escritura en Google sin aprobación | Bloquea |
| Alto | Salto de cuota, de plan o de LOCKDOWN; datos de Google hacia un destino no permitido | Bloquea |
| Medio | Falta una capa de defensa en profundidad pero existe otra mitigación que se ha probado | No bloquea; ticket de corrección |
| Bajo | Higiene (cabeceras menores, dependencias de desarrollo, mensajes demasiado detallados sin datos) | No bloquea; ticket o anotación |

Ante la duda entre dos niveles, elige el más alto y explica por qué.

## Paso 5 — Corregir y asegurar

- [ ] Cada hallazgo crítico o alto tiene ticket de corrección asignado al dueño de los archivos y bloquea el merge de la rama afectada hasta cerrarse.
- [ ] La corrección entra **en el mismo cambio** que su prueba de regresión; la sonda del paso 4 se convierte en prueba permanente (Vitest en `src/**`, pruebas SQL en `supabase/tests/`).
- [ ] La prueba de regresión falla sobre el código anterior y pasa sobre el corregido (pide la evidencia de ambas ejecuciones).
- [ ] El mapa se actualiza (`version` + 1) si la corrección cambia columnas, privilegios o destinos.
- [ ] El informe anota qué prueba cubre cada hallazgo cerrado.

## Informe

Ruta: `docs/audits/<TICKET>.md` (sondas en `docs/audits/<TICKET>/probes/`). Plantilla: [references/informe-plantilla.md](references/informe-plantilla.md).

Secciones obligatorias: alcance; mapa revisado (versión); hallazgos confirmados (con prueba y archivo); descartados (con motivo); correcciones y regresiones añadidas; estado de las capas L1-L7.

El repo es público: el informe y las sondas no contienen secretos, JWT, correos, identificadores reales de usuario, direcciones internas ni rutas absolutas de una máquina. Un hallazgo crítico o alto sin corregir se describe sin receta explotable paso a paso (en el informe, en el ticket de corrección y en los `findings` del sobre, que viven en `ops/state` y también son públicos) hasta que esté cerrado; su sonda se commitea en `probes/` cuando se fusione la corrección.

## Capas L1-L7 (qué comprobar en cada pasada)

| Capa | Comprobación mínima |
|---|---|
| L1 Borde | En `*.workers.dev` **no hay reglas de zona de Cloudflare** (WAF, Bot Fight Mode, reglas de límite): la primera línea vive en el Worker. HTTPS forzado; Turnstile verificado en servidor en registro y Terminal de Captura; límite de peticiones dentro del Worker **[validar disponibilidad en el plan gratuito]**. Seguros de zona solo tras `DOM-001` **[validar cuotas del plan gratuito]**. |
| L2 Worker | CSP estricta sin scripts en línea, `frame-ancestors 'none'`, `Referrer-Policy`, `Permissions-Policy`; Zod en toda entrada; tamaño máximo de cuerpo; comprobación de origen en rutas que modifican; sesión verificada en servidor; firmas en tiempo constante; errores sin detalles internos; registros sin datos personales. |
| L3 Base de datos | RLS en las 5 tablas; privilegios por columna; RPC con `search_path` fijo; clave secreta solo en el Worker; `encrypted_tokens` ilegible desde el navegador. |
| L4 Cifrado | AES-256-GCM, IV aleatorio de 12 bytes por registro, datos asociados `user_id:provider`, formato `v1.<kid>.<iv>.<cifrado>`, rotación por `kid`. |
| L5 Autorización humana | `claim_approved_action` como única puerta; adaptadores de escritura solo en `src/server/hitl/` (ESLint + R7); pruebas de escritura sin aprobación y con LOCKDOWN que fallan. |
| L6 Salida de datos | Enrutamiento por clase; minimización por lista blanca (título, hora, duración) antes de cualquier motor. |
| L7 Repo y suministro | Guardrail, `pre-commit`, gitleaks, `npm audit`, dependabot; acciones fijadas por SHA; token de Cloudflare con permisos mínimos; escaneo de secretos y protección de push. |

Estado por capa en el informe: `completa`, `parcial (motivo)`, `pendiente (ticket)` o `no aplica todavía`.

## Foco por ticket

| Ticket | Además de la pasada completa |
|---|---|
| `WK1-SEC-001` | Dictamen sobre RLS y privilegios por columna; confirmar o corregir E3 con la política vigente de Google; scopes cerrados a `calendar.events`, `calendar.readonly`, `tasks`; legales frente a requisitos de verificación. |
| `WK2-SEC-002` | Sin scopes de Gmail en código ni en la consola de Google; ningún secreto en el paquete del navegador; intentos documentados (y fallidos) de saltarse HITL. |
| `WK3-SEC-003` | Datos de Google solo por la cadena privada; cabeceras secretas verificadas (Telegram); nada sensible en notificaciones push ni de Telegram. |
| `WK4-SEC-004` | Repaso de RLS, cifrado, scopes, firmas, legales y secretos; cero críticos abiertos; L1 y L2 tal como las dejó `WK4-HARD-001`. |

## Anti-patrones

- Informar un hallazgo "teórico" sin sonda, o descartar uno sin motivo escrito.
- Probar contra producción o con datos reales de un usuario.
- Dar por buena una protección del cliente (botón deshabilitado, filtro en el componente) como control de seguridad.
- Revisar solo el diff: la pasada semanal recorre todas las fronteras, aunque no hayan cambiado.
- Confiar en que el validador estático cubre URL dinámicas o cadenas de motores configuradas por entorno.
- Copiar al informe la salida de `/security-review` sin pasar por el paso 4.
- Corregir el código desde el ticket de auditoría: el auditor no tiene esos `allowed_files`.
- Usar `getSession()`/datos de la cookie sin verificar como identidad en servidor **[validar la recomendación vigente de `@supabase/ssr`: `getUser()` o `getClaims()`]**.
