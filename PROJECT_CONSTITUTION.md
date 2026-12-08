# PROJECT_CONSTITUTION — Command Wall

Fuente maestra de reglas para personas y agentes. Si un ticket, un skill o un agente contradice este archivo, gana este archivo. Cambiarlo requiere aprobación humana.

> **Estado del repo (2026-12-07): Fase 0 en curso.** Hechos: F0-001 (repo), F0-002 (spikes, `docs/adr/0001-spikes-fase-0.md`), F0-003 (este archivo), F0-004 (guardrail: `npm run guard:audit`), F0-005 (los 6 skills en `.agents/skills/` y su espejo), F0-006 (bus: `npm run bus`, rama `ops/state`), F0-007 (despacho), F0-008 (compuerta: `npm run gate`; sesión: `npm run session:start|end`), F0-010 (`npm run setup:machine`, `doctor`, `ticket:resume`, hooks de Git) y F0-011 (CI). Los agentes y la conexión de hooks y servidor MCP en Claude Code y Antigravity **todavía no existen**: los crea F0-009; F0-012 es la prueba de humo. No invoques herramientas que no estén en el repo. Actualiza esta nota al cerrar cada ticket.

## 1. Producto

- **Marca visible:** Command Wall. **Nombre en clave interno:** VEKTOR; aparece en nombres de agentes y scripts y nunca en texto visible al usuario.
- **Qué es:** consola web instalable, de estética neomilitarista funcional, que conecta cuentas personales de Google, ejecuta protocolos preconfigurados en segundo plano y exige autorización humana antes de cualquier acción sensible.
- **Para quién:** personas sin conocimientos técnicos. Si una pantalla necesita explicación técnica, está mal diseñada.
- **Idiomas:** español e inglés desde el lanzamiento, con las mismas claves en ambos.
- **Presupuesto:** 0 USD. Solo capas gratuitas.
- **Protocolos V1:** `morning_briefing`, `schedule_architect`, `daily_debrief`, `email_shield` (este último solo con dominio propio).
- **Fuera de V1:** editor visual de flujos, acceso a la bandeja de Gmail, WhatsApp Business, conectores externos (Notion, Slack, GitHub, Jira), multiusuario.

## 2. Reglas no negociables

1. **Autorización humana.** Ningún protocolo escribe en Google Calendar o Tasks sin una fila en `approval_queue` con `status = 'approved'` y `users.lockdown_active = false`. La única puerta es la función `claim_approved_action`; los adaptadores de escritura solo se importan desde `src/server/hitl/`.
2. **LOCKDOWN.** Con `lockdown_active = true` no se ejecuta, programa ni aprueba nada.
3. **Permisos de Google.** Solo `calendar.events`, `calendar.readonly` y `tasks`. Prohibido cualquier permiso de Gmail (`googleapis.com/auth/gmail*`, `mail.google.com`).
4. **Texto visible.** Todo texto que ve el usuario vive en `src/messages/`. Ningún literal en componentes.
5. **Vocabulario.** Ver sección 4. Las palabras prohibidas no aparecen en ningún texto de interfaz, en ningún idioma.
6. **Secretos.** Nunca en el repo (es público), nunca en una variable `NEXT_PUBLIC_*`, nunca en registros. Los accesos de Google se cifran con AES-256-GCM.
7. **Datos.** Cinco tablas, ni una más: `users`, `connected_accounts`, `protocols`, `approval_queue`, `execution_logs`. RLS en todas.
8. **Mapa de datos.** Toda columna nueva y todo destino externo nuevo se declara en `.orchestrator/contracts/security/data-map.json` en el mismo cambio.
9. **Nada destructivo.** Prohibido `DROP TABLE`, `TRUNCATE`, `rm -rf`, `git push --force`, `git reset --hard`.
10. **Cuota.** Máximo 8 operaciones por usuario y día, y 60 segundos entre ejecuciones manuales, aplicados en el servidor.

## 3. Sistema visual

| Uso | Valor |
|---|---|
| Fondo principal | `#0B0D0E` |
| Superficies y tarjetas | `#14171A` |
| Bordes estructurales (1 px) | `#262B30` |
| Texto principal | `#E6E8EB` |
| Texto secundario | `#8A949E` |
| Alerta y autorización | `#D99B26` |
| Crítico y LOCKDOWN | `#D9383A` |
| Estado operativo | `#2E9E6B` |

- **Tipografía:** sans geométrica (`Inter`, `Space Grotesk` o `IBM Plex Sans`) para la interfaz; monoespaciada (`JetBrains Mono` o `IBM Plex Mono`) para telemetría, estados, energía y bitácora.
- **Cuatro bloques fijos**, apilados en vertical en móvil y tablet: barra superior de comando; matriz de protocolos (izquierda); cola de autorización (centro, prioridad visual absoluta); terminal de captura y bitácora (derecha).
- **Audio:** micro-sonidos secos generados con Web Audio API, opcionales, con interruptor de silencio en la barra superior.
- **Prohibido:** gradientes neón saturados y gamificación infantil.

## 4. Lenguaje

**Prohibido en cualquier texto de interfaz:** `API`, `API Key`, `Token`, `Webhook`, `JSON`, `Prompt`, `MCP`, `LLM`, `OAuth`, `Cron`, `Endpoint`.

**Vocabulario oficial:**

| Español | English |
|---|---|
| Protocolos | Protocols |
| Cola de Autorización | Authorization Queue |
| Motor Rápido | Fast Engine |
| Motor Analítico | Analytical Engine |
| Energía Operativa | Operational Energy |
| Vincular cuenta | Link account |
| LOCKDOWN | LOCKDOWN |
| OPERATIVO · ESPERA | OPERATIONAL · STANDBY |
| APROBAR · EDITAR · ABORTAR | APPROVE · EDIT · ABORT |

Única excepción: nombres propios legales exactos en las páginas legales (por ejemplo, el nombre oficial de la política de datos de Google), declarados en la lista blanca del guardrail.

## 5. Stack

| Capa | Elección |
|---|---|
| Aplicación | Next.js 16 (App Router), TypeScript estricto, Tailwind CSS 4 |
| Hosting y tareas programadas | Cloudflare Workers con `@opennextjs/cloudflare`; un solo Worker con `fetch` y `scheduled` |
| Datos, identidad, tiempo real | Supabase (PostgreSQL + RLS) |
| Motor Rápido | Gemini Flash y Groq, en cadenas definidas por variables de entorno |
| Motor Analítico | Claude y Gemini Pro, apagados tras feature flag |
| Notificaciones | Web Push (VAPID) y Telegram opcional |
| Pagos | Proveedor por decidir en `WK4-BILL-000`, tras feature flag |

Restricción de diseño: 10 ms de CPU por petición. Las páginas se prerenderizan y los datos se leen desde el navegador; las rutas de servidor se reservan para lo que exige secreto.

## 6. Datos y seguridad

- **Clases de dato:** `public`, `personal`, `secret`, `google_user_data`.
- **Salida de datos:** el texto tecleado por el usuario puede ir a la cadena rápida. Los datos leídos de Google solo van a la cadena privada (motores que no usan los datos para entrenar) y minimizados: título, hora y duración; nunca asistentes ni descripciones.
- **Base de datos:** RLS `auth.uid() = user_id` más privilegios por columna. El navegador solo puede modificar `sound_enabled`, `timezone` y `lockdown_active`, y nunca lee `encrypted_tokens`. Todo lo demás pasa por funciones RPC o por el servidor.
- **Cifrado:** AES-256-GCM con Web Crypto, IV aleatorio por registro, datos asociados `user_id:provider`, formato `v1.<kid>.<iv>.<cifrado>`.
- **Entradas externas:** toda entrada se valida con Zod; todo aviso entrante verifica su firma sobre el cuerpo crudo en tiempo constante y es idempotente.
- **Método de auditoría:** mapa de datos → búsqueda de huecos por frontera → verificación de cada hallazgo con una prueba reproducible → descarte de lo no reproducible → corrección con prueba de regresión. Detalle en la sección 4.1 del plan.

## 7. Orquestadores y propiedad de archivos

| | Gemini (Antigravity) | Claude (Claude Code) |
|---|---|---|
| Papel | Arquitectura, UX, QA visual, auditoría | Construcción y verificación determinista |
| Agentes | `vektor-architect`, `hud-browser-qa`, `oauth-security-auditor` | `hud-frontend-builder`, `workers-backend-builder`, `db-qa-gatekeeper` |
| Puede escribir | `.orchestrator/contracts/**`, `src/contracts/**`, `docs/**` | Solo los `allowed_files` de su ticket |
| Dónde trabaja | Checkout principal, ramas `arch/*` | Worktrees, ramas `feat/*` |

- **Un ticket, un dueño, una rama.** Dos tickets en curso nunca comparten archivos.
- **El tablero no se edita a mano.** `board.json`, `queue/` y `handoffs/` viven en la rama `ops/state` y solo los escribe el bus.
- **Skills:** la fuente única es `.agents/skills/`. `.claude/skills/` es un espejo generado; no se edita.
- **Circuito:** un ticket admite como máximo tres rondas de corrección (revisión que pide cambios, corrección y nueva revisión); la cuarta petición de cambios lo bloquea, y solo una persona lo reabre. En el bus equivale a `max_hops: 8` (decisión del 2026-12-07).

## 8. Git

- `main`: producción, protegida; solo recibe PR de release desde `develop`.
- `develop`: integración y rama por defecto.
- `feat/<TICKET>` y `arch/<TICKET>`: un ticket por rama, PR hacia `develop`.
- `ops/state`: estado del bus; nunca se fusiona ni se le hace checkout.
- Fin de línea LF en todo el repo. Los scripts de `.orchestrator/scripts/` son Node puro, sin dependencias, y corren igual en Windows, macOS y Linux.

## 9. Definición de terminado

Un ticket está terminado cuando:

1. Cumple todos sus criterios de aceptación, cada uno con evidencia.
2. Solo tocó sus `allowed_files`.
3. Pasan el guardrail, `tsc --noEmit`, ESLint y las pruebas.
4. Los textos nuevos están en español e inglés.
5. El mapa de datos refleja cualquier columna o destino externo nuevo.
6. Tiene handoff publicado y CI en verde.
