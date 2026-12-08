# Command Wall V1 — Plan Maestro de Implementación

**Fecha:** 2026-12-07 · **Estado:** aprobado con las decisiones de la sección 6; Fase 0 en curso (`F0-001` y `F0-003` hechos) · **Raíz del proyecto:** `C:\ComWall`

**Marca visible:** Command Wall. **Nombre en clave interno:** VEKTOR; se conserva en nombres de agentes y scripts (`vektor-architect`, `guard-vektor-rules.mjs`) y nunca aparece en texto visible al usuario.

Este documento diseña dos cosas: (1) la arquitectura de desarrollo Dual-Orquestador Gemini (Antigravity) ↔ Claude Code, portable vía GitHub, y (2) la base y la hoja de ruta de Command Wall V1 a costo $0.

**Cómo se verificó.** Los hechos de plataforma se contrastaron el 2026-12-07 contra: la documentación de Antigravity instalada en esta máquina (`~/.gemini/antigravity/builtin/skills/agy-customizations/`), la documentación oficial de Claude Code y la de Cloudflare, Supabase, Google, Groq y Lemon Squeezy. Lo que no pudo confirmarse se marcó **[validar]**. Los puntos que afectaban al orquestador se resolvieron con pruebas reales en `F0-002` ([ADR 0001](adr/0001-spikes-fase-0.md)); los **[validar]** que quedan son del producto y se resuelven en el ticket que los usa.

---

## 0. Hallazgos que obligan a enmendar la especificación congelada

La especificación se respeta al pie de la letra salvo en estos puntos, donde seguirla literalmente rompería el proyecto. Las enmiendas E1–E5 cambian el producto; E6–E10 son decisiones de arquitectura dentro del alcance pedido.

**Resolución (2026-12-07):** E3, E4 y E5 aprobadas; E5 se amplía con la capa de seguridad de la sección 4.1. E1 y E2 se dan por aceptadas porque no tienen alternativa viable y la decisión de dominio (`*.workers.dev`) presupone E1; quedan a la espera de una objeción expresa.

| # | La especificación dice | Hallazgo | Enmienda propuesta |
|---|---|---|---|
| **E1** | Hosting en Cloudflare Pages + Workers | `@cloudflare/next-on-pages` está archivado (2026-10-01); Pages queda solo para exportación estática. | **Cloudflare Workers** con `@opennextjs/cloudflare` (Next.js 16). Un solo Worker sirve la app y los Cron Triggers. El subdominio gratuito pasa a ser `*.workers.dev`. Cloudflare recomienda `vinext`, pero está en beta; OpenNext es la opción estable y documenta el handler `scheduled`. |
| **E2** | Pagos con Lemon Squeezy | Su documentación de migración indica altas cerradas desde 2026-11-16 y cierre el 2027-03-31. | Puerto `BillingProvider` agnóstico (firma HMAC + idempotencia). El proveedor se elige en `WK4-BILL-000` según el país del vendedor. Los pagos siguen tras feature flag, así que no bloquea las semanas 1–3. |
| **E3** | Motor Rápido = Gemini Flash, con Groq ante `429` | (a) La capa gratuita de Gemini Flash ronda las 20 peticiones/día por proyecto (cifra de terceros, no oficial); Groq da 1.000/día por modelo. (b) La capa gratuita de Gemini usa los datos para mejorar productos, lo que choca con la política de uso limitado de datos de Google Workspace cuando el contenido son eventos del calendario del usuario **[validar en WK1-SEC-001]**. (c) Los IDs de modelo cambiaron varias veces en 2026. | Cadena de motores **configurable por entorno** (sin IDs en código) y **enrutamiento por clase de dato**: texto tecleado por el usuario → Gemini Flash primero, Groq ante `429`; datos leídos de Google (Calendar/Tasks) → solo motores sin uso para entrenamiento (Groq), con degradación a plantilla determinista si no hay cuota. |
| **E4** | 5 tablas con columnas exactas | Faltan dónde guardar suscripciones push, chat de Telegram, cliente de pagos e idempotencia. | Se mantienen las **5 tablas**. Push, Telegram y pagos se guardan como filas de `connected_accounts` con otro `provider`. Se añaden **2 columnas**: `execution_logs.dedupe_key` (única, anulable) y `connected_accounts.label` (texto visible de la cuenta). |
| **E5** | RLS `auth.uid() = user_id` | Con solo esa regla, un usuario puede ponerse `plan = 'pro'` o reiniciar `daily_ops_used` desde el navegador. | RLS + **privilegios por columna** + funciones RPC. El cliente solo puede modificar `sound_enabled`, `timezone` y `lockdown_active`; nunca lee `encrypted_tokens`. |
| E6 | Versionar `board.json` y `queue/**` | Si viven en las ramas de código, cada worktree y cada máquina tiene una copia distinta y los merges chocan. | Mismo repo y mismas rutas, pero en una **rama dedicada `ops/state`**, escrita solo por el bus con *compare-and-swap* sobre `git push`. Sin merges, sin conflictos. |
| E7 | Hooks bloquean con exit code `2` | Cierto en Claude Code. En Antigravity el bloqueo es `{"decision":"deny"}` por stdout; además sus hooks son síncronos (timeout 30 s). | `guard-vektor-rules.mjs` con adaptador `--agent claude\|gemini`. El hook `Stop` de Antigravity lanza un proceso desacoplado y retorna en <1 s. |
| E8 | "Continuar con Google" + "Vincular cuenta" | Supabase no guarda ni refresca los tokens del proveedor; pedir permisos sensibles en el login muestra la pantalla de app no verificada antes de que el usuario vea nada. | Dos pasos: identidad con Supabase Auth (sin permisos sensibles) y "Vincular cuenta" con flujo propio para Calendar/Tasks. Permite varias cuentas y mantiene el registro en <90 s. |
| E9 | Claude → Gemini por `GEMINI_API_KEY` | Correcto. Además, los términos de Antigravity permiten expresamente `agy -p` (CLI en modo headless) y prohíben reutilizar sus credenciales OAuth fuera del runtime oficial. | Transporte por defecto: **`agy -p --agent <agente Gemini>`**, validado en headless en `F0-002`, con permisos acotados por sesión vía `--settings`. Respaldo: API oficial con una clave **exclusiva de desarrollo** (`ORCH_GEMINI_API_KEY`, de un proyecto de AI Studio distinto al del producto). |
| E10 | Guardrail de jerga y de `NEXT_PUBLIC_*KEY` | La política de privacidad debe citar "Google API Services User Data Policy" (contiene "API"), y las claves públicas de Supabase y VAPID llevan `KEY` en el nombre. | Lista blanca explícita y auditada en `guard.config.json`: nombres propios legales exactos y tres variables públicas por diseño. Todo lo demás se bloquea. |

**Otros riesgos del presupuesto $0** (sin enmienda, pero condicionan el diseño):

- **CPU de 10 ms por petición** en Workers Free; el renderizado en servidor suele gastar 10–20 ms. El HUD se entrega como páginas estáticas + datos desde el navegador; las rutas de servidor son mínimas.
- **Google OAuth:** una app en producción sin verificar tiene tope vitalicio de 100 usuarios y pantalla de advertencia; en modo "Testing" los accesos caducan a los 7 días. La verificación es gratuita pero exige dominio verificado; que `*.workers.dev` sirva no está confirmado.
- **Repo público** (decidido): permite proteger `main` con un ruleset real, y da gratis escaneo de secretos, protección de push y minutos ilimitados de Actions. Contrapartida: el código, el tablero (`ops/state`) y los handoffs son visibles para cualquiera, así que nunca contienen valores reales ni direcciones internas, y ningún workflow usa `pull_request_target`.
- **`claude -p`** consume los límites de tu suscripción de Claude; el bus limita turnos, reintentos y despachos diarios.
- **Dominio propio** (~10 USD/año) es lo único que rompe el $0 estricto, y solo si eliges `email_shield` o quieres verificar con Google por la vía segura.

---

## 1. Árbol completo del repositorio

Leyenda: **[V]** versionado en ramas de código · **[S]** versionado en la rama `ops/state` (vista local materializada, ignorada en ramas de código) · **[G]** generado por script pero versionado y verificado en CI · **[M]** generado por máquina, en `.gitignore`.

```
ComWall/
├─ PROJECT_CONSTITUTION.md          [V] fuente maestra de reglas (≤12 KB; Antigravity trunca a 24 KB)
├─ CLAUDE.md                        [V] importa @PROJECT_CONSTITUTION.md + reglas del dominio Claude
├─ AGENTS.md                        [V] incluye @[constitution](PROJECT_CONSTITUTION.md) + reglas del dominio Gemini
├─ README.md                        [V] arranque en 5 minutos
├─ package.json · package-lock.json [V]
├─ .nvmrc · .editorconfig · .gitattributes · .gitignore   [V]
├─ .mcp.json                        [V] registra agent-bus para Claude Code
├─ .env.example                     [V] nombres de variables, sin valores
├─ .env.local · .dev.vars           [M] secretos locales
├─ wrangler.jsonc · open-next.config.ts · next.config.ts  [V]
├─ tsconfig.json · eslint.config.mjs · vitest.config.ts   [V]
│
├─ .devcontainer/devcontainer.json  [V] Codespaces (Node de .nvmrc, postCreate = setup:machine --ci)
├─ .githooks/                       [V] pre-commit · pre-push · post-merge (shims sh → node)
├─ .github/
│  ├─ workflows/ci-quality-gate.yml · deploy-preview.yml · deploy-production.yml
│  └─ pull_request_template.md · dependabot.yml
│
├─ .agents/                         [V] dominio Gemini + ÚNICA fuente de skills
│  ├─ agents/vektor-architect.md · hud-browser-qa.md · oauth-security-auditor.md
│  ├─ skills/
│  │  ├─ neomilitarist-hud/SKILL.md (+ references/)
│  │  ├─ supabase-rls-hitl/SKILL.md
│  │  ├─ ai-router-zero-cost/SKILL.md
│  │  ├─ google-oauth-sensitive/SKILL.md
│  │  ├─ cloudflare-workers-cron/SKILL.md
│  │  └─ security-audit/SKILL.md      (6.º skill, añadido con E5: método de auditoría de la sección 4.1)
│  ├─ hooks.json                    SessionStart · PreToolUse · Stop
│  └─ mcp_config.json               agent-bus a nivel de workspace (validado; agy debe lanzarse desde la raíz)
│
├─ .claude/
│  ├─ settings.json                 [V] hooks, permisos, worktree.baseRef
│  ├─ settings.local.json           [M]
│  ├─ agents/hud-frontend-builder.md · workers-backend-builder.md · db-qa-gatekeeper.md   [V]
│  ├─ skills/                       [G] espejo de .agents/skills + .skills-lock.json
│  └─ worktrees/                    [M] un worktree por ticket
│
├─ .orchestrator/
│  ├─ config.json                   [V] max_hops, límites de despacho, modelos de revisión, modo MCP
│  ├─ guard.config.json             [V] términos prohibidos, listas blancas, dominios por orquestador
│  ├─ schemas/                      [V] envelope · ticket · board · handoff (JSON Schema)
│  ├─ contracts/                    [V] contratos del arquitecto: sql/ · api/ · tickets/WKn.json · security/data-map.json
│  ├─ templates/                    [V] prompts de despacho, plantilla MCP de Antigravity
│  ├─ scripts/                      [V] Node puro, sin dependencias (funcionan antes de npm install)
│  │  ├─ agent-bus-mcp.mjs          servidor MCP stdio
│  │  ├─ bus.mjs                    CLI humana del bus
│  │  ├─ guard-vektor-rules.mjs     guardrail (hook + auditoría de repo)
│  │  ├─ quality-gate.mjs           compuerta de calidad
│  │  ├─ dispatch-handoff.mjs · dispatch-runner.mjs · gemini-review.mjs
│  │  ├─ session-sync.mjs · session-end.mjs · worktree-create.mjs
│  │  ├─ sync-skills.mjs · setup-machine.mjs · doctor.mjs · validate-orchestrator.mjs · validate-data-map.mjs
│  │  ├─ lib/                       git-state (CAS) · schema · glob · paths · log
│  │  └─ __tests__/                 node:test
│  ├─ board.json                    [S]
│  ├─ queue/to-claude.json · to-gemini.json   [S]
│  ├─ handoffs/<ticket>/<n>.json    [S]
│  └─ .local/                       [M] machine.json · locks/ · logs/ · outbox/
│
├─ docs/PLAN_MAESTRO.md · adr/ · runbooks/    [V]
├─ supabase/config.toml · migrations/ · tests/ [V]
├─ public/sw.js · icons/            [V]
└─ src/
   ├─ app/
   │  ├─ (marketing)/page.tsx       página de inicio pública (la exige la verificación de Google)
   │  ├─ (legal)/privacidad · terminos · reembolsos
   │  ├─ demo/page.tsx              Modo Demo sin registro
   │  ├─ (hud)/consola/page.tsx     consola de 4 bloques
   │  ├─ auth/callback/route.ts · api/**/route.ts · manifest.ts · layout.tsx
   ├─ components/hud/command-bar · protocol-matrix · authorization-queue · capture-terminal · logbook
   ├─ messages/es/ · en/ · index.ts ÚNICO lugar con texto visible
   ├─ styles/tokens.css             paleta y tipografías exactas
   ├─ contracts/                    esquemas Zod (propiedad del arquitecto)
   ├─ lib/                          cliente: supabase · audio · push · i18n · demo
   ├─ server/                       solo servidor: ai-router · google · crypto · protocols · hitl · ops · notify · billing · db
   └─ worker/index.ts               entrada del Worker: fetch + scheduled (+ email)
```

**`.gitignore` blindado:** `.env*` (excepto `.env.example`), `.dev.vars*`, `*.pem`, `*.key`, `.orchestrator/.local/`, `.orchestrator/board.json`, `.orchestrator/queue/`, `.orchestrator/handoffs/`, `.claude/settings.local.json`, `.claude/worktrees/`, `.wrangler/`, `.open-next/`, `.next/`, `node_modules/`, `supabase/.temp/`, `.gemini/`. El CI añade escaneo de secretos (gitleaks) como segunda barrera.

**`.gitattributes`:** `* text=auto eol=lf` más reglas explícitas `eol=lf` para `.mjs .sh .json .md .ts .tsx .css .sql .yml` y `/.githooks/*`; binarios marcados como `binary`. Los hashes del espejo de skills se calculan sobre contenido normalizado a LF, así que coinciden en los tres sistemas.

---

## 2. Portabilidad multi-máquina y estrategia Git

### 2.1 Ramas

| Rama | Contenido | Quién escribe | Regla |
|---|---|---|---|
| `main` | Producción | Solo PR de release desde `develop` | Protegida con ruleset de GitHub (repo público) y hook `pre-push` |
| `develop` | Integración; rama por defecto del repo | PR desde ramas de ticket | CI verde obligatorio |
| `feat/WK1-HUD-001` | Un ticket de construcción | Subagente Claude dueño del ticket, en su worktree | Solo toca sus `allowed_files` |
| `arch/WK1-ARC-001` | Contratos, QA y auditorías | Orquestador Gemini, en el checkout principal | Solo toca su dominio (contratos, docs) |
| `ops/state` | `board.json`, `queue/**`, `handoffs/**` | Únicamente los scripts del bus | Nunca se hace checkout ni merge; no dispara CI |

`develop` es la rama por defecto en GitHub, pero eso **no basta** para que los worktrees de Claude Code (`worktree.baseRef: "fresh"`) nazcan de `develop`: hace falta que el `refs/remotes/origin/HEAD` local apunte a `develop`. Sin él, parten de `origin/main` (observado en `F0-002`). `git clone` lo deja bien; `setup:machine` lo fuerza con `git remote set-head origin develop`. El hook `WorktreeCreate` elige la base explícitamente, así que esto queda como segunda línea.

### 2.2 Estado del tablero sin conflictos (rama `ops/state`)

Cada operación del bus (`claim_ticket`, `publish_handoff`, `dispatch_*`) es una función pura sobre el estado, aplicada así:

1. `git fetch origin ops/state`.
2. Leer `board.json` y las colas directamente del ref (`git show`), sin tocar el árbol de trabajo.
3. Aplicar la operación en memoria y validar contra los JSON Schema. Si la precondición falla (ticket ya reclamado, circuito abierto), se rechaza aquí.
4. Crear el commit con *plumbing* (`hash-object`, `mktree`, `commit-tree`) y hacer `git push origin <sha>:refs/heads/ops/state`.
5. Si el push se rechaza porque otra máquina escribió antes, volver al paso 1 (hasta 5 intentos con espera aleatoria).

El push *fast-forward* de Git actúa como candado distribuido: dos máquinas no pueden reclamar el mismo ticket, y nunca hay un merge de JSON. Funciona igual desde cualquier worktree y cualquier rama. Las copias en `.orchestrator/board.json` y `.orchestrator/queue/` son una **vista de solo lectura** que `session-sync.mjs` materializa; el guardrail bloquea editarlas a mano.

Sin red: las lecturas usan el último estado conocido; las publicaciones se guardan en `.orchestrator/.local/outbox/` y se envían en la siguiente sincronización; **reclamar tickets sin conexión está prohibido**.

### 2.3 Flujo exacto al cambiar de PC

**Al terminar en la máquina A**

```
npm run session:end
```
- Lista los worktrees con cambios sin confirmar y se detiene si los hay (con `--wip` crea un commit `wip:` por worktree).
- Hace push de todas las ramas `feat/*` y `arch/*` con commits locales.
- Marca en el tablero cada ticket propio como reanudable y libera el arriendo de la máquina A.

**Al empezar en la máquina B**

```
git pull                      # develop
npm run setup:machine         # solo la primera vez o tras cambios de entorno; es idempotente
npm run session:start         # sincroniza el tablero y lista tickets reanudables
npm run ticket:resume WK1-HUD-001
```
- `ticket:resume` crea el worktree `.claude/worktrees/WK1-HUD-001` desde `origin/feat/WK1-HUD-001` y transfiere el arriendo a la máquina B.
- A partir de ahí: `claude --worktree WK1-HUD-001`, o abrir Antigravity (su hook `SessionStart` inyecta el resumen del tablero).

**Arriendos:** cada reclamo guarda `orchestrator`, `machine_id` y `lease_until` (4 h, renovado por actividad). Un arriendo vencido puede tomarlo otra máquina; uno vigente solo se transfiere con `ticket:resume --takeover`, que deja constancia en el historial.

### 2.4 Worktrees

- El hook `WorktreeCreate` (`worktree-create.mjs`) decide la rama: si el nombre del worktree es un ID de ticket, usa `origin/feat/<ticket>` si existe (reanudación) o crea `feat/<ticket>` desde `origin/develop`. Con otro nombre (los subagentes llegan como `agent-<id>`) crea `wt/<nombre>` desde `origin/develop`, y `publish_handoff` la renombra a `feat/<ticket>`. El stdin del hook solo trae `name` y `cwd`; el hook escribe en stdout únicamente la ruta absoluta del worktree.
- Dentro de un subagente con `isolation: worktree`, `CLAUDE_PROJECT_DIR` apunta al checkout principal, no al worktree. Por eso los hooks deducen rama y ticket del `cwd` del stdin, nunca de esa variable.
- Los worktrees no tienen `node_modules`. Por eso los scripts de `.orchestrator/` no usan dependencias, y `quality-gate.mjs` ejecuta `npm ci --prefer-offline` en el worktree solo si falta `node_modules` o cambió el hash del lockfile.
- Claude Code no limpia los worktrees creados por hook: `npm run worktrees:prune` elimina los de tickets fusionados y sin cambios pendientes.
- El checkout principal queda para Gemini y para ti; los subagentes de Claude trabajan siempre en worktrees. Así nunca compiten por el mismo árbol de trabajo.

### 2.5 Skills sin symlinks

- Fuente única: `.agents/skills/` (Antigravity la lee de forma nativa; Claude Code no).
- `sync-skills.mjs` **copia** cada skill a `.claude/skills/` y escribe `.claude/skills/.skills-lock.json` con el SHA-256 de cada archivo. No usa symlinks ni junctions ni permisos de administrador.
- Se ejecuta en `prepare` (cada `npm install`) y en el hook `post-merge`. Fuera de un repo Git no hace nada y no falla.
- El espejo **se versiona**: un clon recién hecho funciona con Claude Code sin instalar nada, y `sync-skills.mjs --check` en CI falla si el espejo difiere de la fuente.
- El guardrail bloquea cualquier edición directa en `.claude/skills/**` con el mensaje "edita `.agents/skills/` y ejecuta `npm run skills:sync`".

### 2.6 `npm run setup:machine` (idempotente, interactivo; `--ci` sin preguntas)

1. Verifica Node contra `.nvmrc`, Git ≥ 2.42 (el repo usa objetos SHA-256), y la presencia de `claude`, `wrangler` (dependencia local, vía `npx`), `agy` y `gh` (opcionales). `agy` se busca también en `~/.gemini/bin/`, donde lo instala Antigravity sin añadirlo al PATH. Para cada ausente imprime la instrucción de instalación; solo Node y Git son bloqueantes.
2. `git config core.hooksPath .githooks`, `git config core.autocrlf false` y `git remote set-head origin develop` en el repo.
3. Genera `.orchestrator/.local/machine.json` (`machine_id` aleatorio + etiqueta del equipo).
4. `git fetch origin ops/state` y materializa el tablero.
5. Ejecuta `sync-skills.mjs`.
6. Crea `.env.local` y `.dev.vars` desde `.env.example` si no existen; nunca sobrescribe. Con `--import-env <archivo>` rellena valores desde un archivo exportado de tu gestor de contraseñas.
7. Registra `agent-bus` para Antigravity según `config.json → antigravity.mcp_scope`:
   - `workspace`: no hace nada; `.agents/mcp_config.json` ya viaja en el repo.
   - `global`: fusiona el bloque `agent-bus` en `~/.gemini/config/mcp_config.json` con la ruta absoluta resuelta en esta máquina, conservando los demás servidores y dejando copia `.bak`.
8. Termina con `npm run doctor`: tabla de comprobaciones en verde/rojo.

En esta máquina hoy faltan `claude` (CLI en el PATH), `wrangler`, `gh` y `agy`; `~/.gemini/config/mcp_config.json` existe y está vacío.

### 2.7 Secretos

| Dónde | Qué contiene | Cómo llega |
|---|---|---|
| `.env.local` / `.dev.vars` (por máquina) | Claves de desarrollo, incluida `ORCH_GEMINI_API_KEY` (solo orquestación) | Gestor de contraseñas → `setup:machine --import-env`. Nunca por Git. |
| Secretos de GitHub Actions | `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, variables públicas de build | Configuración del repo, una vez |
| Secretos del Worker (`wrangler secret put`) | `SUPABASE_SECRET_KEY`, `TOKEN_ENCRYPTION_KEY_V1`, `GOOGLE_CLIENT_SECRET`, `GEMINI_API_KEY`, `GROQ_API_KEY`, `VAPID_PRIVATE_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `BILLING_WEBHOOK_SECRET` | Una vez por entorno (`preview`, `production`) |
| Repo | Solo `.env.example` con nombres | — |

Dos proyectos de Supabase (los dos que permite la capa gratuita): `commandwall-prod` y `commandwall-preview`. Los despliegues de vista previa nunca tocan datos de producción.

### 2.8 Reproducibilidad

`.nvmrc` fija Node 24 LTS; `.editorconfig` fija UTF-8, LF y 2 espacios; `.devcontainer/devcontainer.json` reproduce el entorno en Codespaces y ejecuta `npm ci && npm run setup:machine -- --ci`. Los hooks de Git son shims `sh` de una línea que delegan en Node, de modo que corren igual en Git para Windows, macOS y Linux.

**Formato de objetos SHA-256.** `CordobaSa/ComWall` es un repo SHA-256 (`GET /repos/CordobaSa/ComWall/hash-algorithm`). El valor por defecto de GitHub es SHA-1, así que se eligió al crearlo. La función está en *public preview* desde el 2026-12-03 y el formato no se puede cambiar. Consecuencias:
- Los clones heredan el formato solos.
- Los scripts no asumen longitud de hash (64 caracteres, no 40) y comprueban el formato con `git rev-parse --show-object-format`.
- El CI usa `actions/checkout` ≥ v6.0.3 (fijado en v7.0.1); las versiones anteriores fallan.
- La compatibilidad de cada herramienta está en el [ADR 0001](adr/0001-spikes-fase-0.md). El panel Git de editores basados en VS Code anteriores a 1.150, incluido posiblemente Antigravity, puede no funcionar: se usa la línea de comandos.

---

## 3. Arquitectura de automatización Dual-Orquestador

### 3.1 Dominios

| | Orquestador Gemini (Antigravity) | Orquestador Claude (Claude Code) |
|---|---|---|
| Rol | Arquitectura, UX, QA visual, auditoría | Construcción y verificación determinista |
| Subagentes | `vektor-architect`, `hud-browser-qa`, `oauth-security-auditor` en `.agents/agents/` | `hud-frontend-builder`, `workers-backend-builder` (ambos `isolation: worktree`), `db-qa-gatekeeper` (sin `Write`/`Edit`) en `.claude/agents/` |
| Puede escribir | `.orchestrator/contracts/**`, `src/contracts/**`, `docs/**` | Solo los `allowed_files` del ticket activo |
| Lugar de trabajo | Checkout principal, ramas `arch/*` | Worktrees, ramas `feat/*` |

El guardrail hace cumplir esta división: con `--agent gemini` deniega escrituras fuera de su dominio; con `--agent claude` deniega escrituras fuera de los `allowed_files` del ticket, que deduce del nombre de la rama. La propiedad exclusiva de archivos es una regla ejecutable, no una convención.

Formato de los agentes de Antigravity (según su documentación): frontmatter con `name`, `description`, `tools` (por ejemplo `read_file`, `edit_file`, `write_file`, `run_command`, `invoke_subagent`), `model`, `subagent: true`, `mainAgent: false`. Un nombre de herramienta mal escrito puede colgar el subagente, así que `validate-orchestrator.mjs` los comprueba contra una lista cerrada.

### 3.2 Bus MCP (`agent-bus-mcp.mjs`)

Servidor MCP por stdio, en Node sin dependencias, que resuelve la raíz del repo desde su propia ubicación (`import.meta.url`) y nunca desde el directorio de trabajo. Registrado en:

- **Claude Code:** `.mcp.json` → `"command": "node", "args": ["${CLAUDE_PROJECT_DIR:-.}/.orchestrator/scripts/agent-bus-mcp.mjs"]`.
- **Antigravity:** `.agents/mcp_config.json` (workspace) o el bloque global que escribe `setup:machine`.

| Herramienta | Efecto |
|---|---|
| `read_board` | Sincroniza y devuelve tablero, colas y handoffs pendientes para quien llama. Solo lectura. |
| `claim_ticket` | Reclama un ticket `ready` con dependencias cumplidas y sin solape de `allowed_files` con otro ticket en curso. Atómico por CAS. |
| `publish_handoff` | Ejecuta la compuerta de calidad; si pasa, hace push de la rama, registra el handoff y encola el sobre de vuelta. Si falla, devuelve los errores al agente. |
| `dispatch_to_claude` | Valida y encola un sobre en `queue/to-claude.json`. Rechaza si el circuito está abierto. |
| `dispatch_to_gemini` | Ídem hacia `queue/to-gemini.json`. |

`bus.mjs` expone lo mismo como CLI para ti, más `reset-circuit <ticket>`, que **no** existe como herramienta MCP: solo una persona reabre un circuito.

### 3.3 Esquema del sobre

```json
{
  "schema_version": 1,
  "envelope_id": "env_01JF3Z8K2Q",
  "parent_envelope_id": null,
  "ticket_id": "WK1-HUD-001",
  "from": "gemini",
  "to": "claude",
  "intent": "build",
  "assigned_subagent": "hud-frontend-builder",
  "branch": "feat/WK1-HUD-001",
  "base_ref": "develop",
  "allowed_files": ["src/components/hud/**", "src/app/(hud)/**"],
  "read_context": ["PROJECT_CONSTITUTION.md", ".orchestrator/contracts/tickets/WK1.json"],
  "acceptance_criteria": [
    { "id": "AC1", "text": "Los 4 bloques se apilan en vertical por debajo de 900 px", "verify": "npx vitest run hud-layout" }
  ],
  "findings": [],
  "hop_count": 0,
  "max_hops": 8,
  "attempt": 0,
  "status": "queued",
  "created_at": "2026-12-07T18:00:00Z",
  "created_by": { "orchestrator": "gemini", "machine_id": "m_7f3a" },
  "dispatched_by": null
}
```

- `intent`: `build` · `fix` · `review` · `browser_qa` · `security_audit`.
- `status`: `queued` → `dispatched` → `consumed`; o `failed`; o `circuit_open`.
- `findings` lleva los hallazgos del revisor en las devoluciones; cada uno referencia un `acceptance_criteria.id` o un archivo.

Estados del ticket en `board.json`: `backlog` → `ready` → `claimed` → `in_progress` → `review` → `awaiting_browser_qa` → `approved` → `merged`, con salidas a `gate_failed` y `blocked`.

### 3.4 Flujo de eventos

```mermaid
sequenceDiagram
    participant G as Gemini (Antigravity)
    participant B as Bus MCP + ops/state
    participant R as dispatch-runner
    participant C as Claude (claude -p)
    participant Q as quality-gate
    participant A as Gemini headless (agy -p)

    G->>B: dispatch_to_claude (sobre validado)
    G->>R: hook Stop lanza proceso desacoplado (<1 s)
    R->>B: marca "dispatched" (CAS)
    R->>C: claude -p --agent <subagente> --worktree <ticket>
    C->>C: PreToolUse guard en cada escritura
    C->>B: publish_handoff
    B->>Q: guard + tsc + lint + tests + diff contra allowed_files
    Q-->>C: falla: errores devueltos, el agente corrige (máx. 3)
    Q-->>B: pasa: push de la rama y sobre a to-gemini
    B->>A: revisión por vektor-architect (salida estructurada)
    A-->>B: approve / request_changes / needs_browser_qa
    B->>C: request_changes: nuevo sobre con hop_count + 1
    B->>G: approve o QA visual: visible al abrir sesión (hook SessionStart)
```

**Gemini → Claude, paso a paso**

1. `vektor-architect` llama a `dispatch_to_claude`. El bus valida esquema, circuito y solapes, y escribe el sobre.
2. Al terminar el turno, el hook `Stop` de Antigravity ejecuta `dispatch-handoff.mjs --from gemini --detach`. Solo actúa si se cumplen tres condiciones:
   - `conversationId === rootConversationId` (el `Stop` también se dispara al terminar cada subagente);
   - `terminationReason === "NO_TOOL_CALL"`;
   - `fullyIdle === true`.

   Si se cumplen, toma un candado local, lanza `dispatch-runner.mjs` con `spawn(process.execPath, …, {detached: true, stdio: "ignore", windowsHide: true}).unref()` y sale sin imprimir nada (en Antigravity, un `{}` en `PreToolUse` bloquea; por prudencia ningún hook imprime `{}`). Es el patrón observado en `F0-002`: el hook retorna en <50 ms y el hijo sobrevive a agy. Como `Stop` no se dispara si el turno acaba por un *soft-deny* de permisos, la sesión siguiente también revisa la cola al arrancar.
3. El runner marca el sobre como `dispatched` con su `machine_id` (dos máquinas no pueden despachar el mismo sobre) y ejecuta desde la raíz del repo, sin shell y con el prompt por stdin:
   `claude -p --agent <assigned_subagent> --worktree <ticket_id> --permission-mode acceptEdits --allowedTools TaskCreate,TaskUpdate,mcp__agent-bus__* --max-turns 80 --output-format json`
   - **Binario:** se resuelve con `resolveClaude()` (`CLAUDE_BIN`, PATH o el ejecutable nativo junto al shim de npm). Con `shell:false`, Windows no ejecuta los `.cmd` ni los `.ps1`.
   - **Entorno:** se filtran las variables `CLAUDE*` heredadas.
   - **Herramientas de tareas:** se habilitan expresamente, porque con los modelos actuales no existen por defecto en `-p` y sin ellas `TaskCompleted` nunca se dispara.
   - **Permisos:** salen de `.claude/settings.json`, compartidos con las sesiones interactivas.
   - **Sin `--bare`:** desactivaría hooks y `CLAUDE.md`.
4. El resultado JSON (`is_error`, `subtype`, `total_cost_usd`, `session_id`) se guarda en `.orchestrator/.local/logs/`.

**Claude → Gemini, paso a paso**

1. El subagente llama a `publish_handoff`. La compuerta corre **dentro del bus**, así que no existe handoff sin compuerta, dispare o no el hook.
2. Hooks de Claude como red de seguridad: `TaskCompleted` → `quality-gate.mjs --notify-gemini` (según la especificación), y además `SubagentStop` y `Stop`. `TaskCompleted` solo se dispara si el modelo usa las herramientas de tareas, así que no basta como única red.
   - Si la sesión termina con un ticket `in_progress` sin handoff, el hook bloquea el cierre y pide publicar o liberar el ticket.
   - El bloqueo se hace con JSON `{"decision":"block","reason":…}` y exit 0, no con exit 2: Claude Code trata como no bloqueante un exit 2 cuyo stderr diga "No such file".
   - Respeta `stop_hook_active` para no entrar en bucle.
3. `dispatch-handoff.mjs --from claude` lanza el runner, y `gemini-review.mjs` arma el paquete de revisión: ticket, contrato, diff del commit que pasó la compuerta (acotado a ~60 KB) e informe de la compuerta. Lo envía a `agy --agent vektor-architect` desde la raíz del repo, **sin `-p`**, con `--input-format stream-json` (prompt por stdin), `--output-format stream-json`, `--print-timeout <n>s` y `--json-schema <veredicto>` (forma comprobada con agy 1.5.25; ver ADR).
   - La salida es válida solo con exit 0, último evento `result` con `status: "SUCCESS"`, sin `denied_actions` y con `structured_output` (o un `response` con JSON válido).
   - El veredicto se valida contra un esquema JSON.
   - Si `agy` no está disponible, usa la API de Gemini con `ORCH_GEMINI_API_KEY`.
4. Según el veredicto:
   - `approve` → ticket a `awaiting_browser_qa` si lo requiere, o a `approved` con PR abierto hacia `develop`.
   - `request_changes` → sobre nuevo hacia Claude con `findings` y `hop_count + 1`; el runner lo despacha solo.
   - `needs_browser_qa` → queda en el tablero; el hook `SessionStart` de Antigravity lo inyecta como mensaje de sistema y `hud-browser-qa` lo ejecuta con Chrome.

Las pruebas con el navegador integrado de Antigravity son siempre interactivas y se sincronizan por `SessionStart` + tablero, como pide la especificación.

### 3.5 Hooks

**`.claude/settings.json`** (forma `exec`, sin shell, igual en Windows, macOS y Linux):

```json
{
  "worktree": { "baseRef": "fresh" },
  "hooks": {
    "SessionStart":   [{ "hooks": [{ "type": "command", "command": "node", "args": ["${CLAUDE_PROJECT_DIR}/.orchestrator/scripts/session-sync.mjs", "--agent", "claude"] }] }],
    "PreToolUse":     [{ "matcher": "Write|Edit|MultiEdit|NotebookEdit|Bash|PowerShell",
                         "hooks": [{ "type": "command", "command": "node", "args": ["${CLAUDE_PROJECT_DIR}/.orchestrator/scripts/guard-vektor-rules.mjs", "--agent", "claude"] }] }],
    "WorktreeCreate": [{ "hooks": [{ "type": "command", "command": "node", "args": ["${CLAUDE_PROJECT_DIR}/.orchestrator/scripts/worktree-create.mjs"] }] }],
    "TaskCompleted":  [{ "hooks": [{ "type": "command", "command": "node", "args": ["${CLAUDE_PROJECT_DIR}/.orchestrator/scripts/quality-gate.mjs", "--notify-gemini"] }] }],
    "SubagentStop":   [{ "hooks": [{ "type": "command", "command": "node", "args": ["${CLAUDE_PROJECT_DIR}/.orchestrator/scripts/quality-gate.mjs", "--on", "subagent-stop"] }] }],
    "Stop":           [{ "hooks": [{ "type": "command", "command": "node", "args": ["${CLAUDE_PROJECT_DIR}/.orchestrator/scripts/quality-gate.mjs", "--on", "stop"] }] }]
  }
}
```

La forma `exec` con `${CLAUDE_PROJECT_DIR}` en `args` está validada en Windows (`F0-002`). El matcher incluye `PowerShell` porque en Windows el modelo dispone de `Bash` y de `PowerShell`. El mismo archivo define `permissions.allow` (lectura, edición, `npm run *`, `npx vitest *`, `git add/commit/status/diff`, herramientas `mcp__agent-bus__*`) y `permissions.deny` (lectura de `.env*` y `.dev.vars`, `git push --force`, `git reset --hard`).

**`.agents/hooks.json`** (los comandos corren con `cmd /c` o `sh -c` desde `.agents/`, por eso las rutas son relativas a esa carpeta). En Antigravity, **cualquier fallo de un hook deja pasar la acción** (exit ≠ 0, salida que no es JSON, timeout), así que el guard nunca falla con error: ante un problema interno responde `deny`. Además termina en menos de 2 s, porque en Windows un hook que vence el timeout no se mata.

```json
{
  "vektor-session-sync": {
    "SessionStart": [{ "type": "command", "command": "node ../.orchestrator/scripts/session-sync.mjs --agent gemini", "timeout": 20 }]
  },
  "vektor-guard": {
    "PreToolUse": [{ "matcher": "write_file|edit_file|run_command|call_mcp_tool|.*replace.*|sed_file",
                     "hooks": [{ "type": "command", "command": "node ../.orchestrator/scripts/guard-vektor-rules.mjs --agent gemini", "timeout": 10 }] }]
  },
  "vektor-dispatch": {
    "Stop": [{ "type": "command", "command": "node ../.orchestrator/scripts/dispatch-handoff.mjs --from gemini --detach", "timeout": 10 }]
  }
}
```

### 3.6 Guardrail (`guard-vektor-rules.mjs`)

Un solo motor de reglas con tres modos:

- **`--agent claude`:** lee `tool_input` (`file_path`, `content`, `new_string`, `command`); bloquea con exit `2` y el motivo por stderr.
- **`--agent gemini`:** lee `toolCall.args` (`Path`, `Content`, `Replacement`, `CommandLine`, `ServerName`/`ToolName`); bloquea con `{"decision":"deny","reason":…}` y exit `0`; ante un error interno también responde `deny`.
- **`--audit`:** recorre el repo completo; lo usan `pre-commit` y CI.

En los dos primeros modos las rutas llegan absolutas y con `\`: se normalizan a rutas relativas al repo con `/` antes de evaluar.

| Regla | Bloquea | Notas |
|---|---|---|
| R1 Jerga | `API`, `API Key`, `Token`, `Webhook`, `JSON`, `Prompt`, `MCP`, `LLM`, `OAuth`, `Cron`, `Endpoint` en `src/messages/**` | Palabra completa, sin distinguir mayúsculas, solo en **valores** de texto (no en nombres de clave). "cronológico" no dispara. Lista blanca: nombres propios legales exactos. |
| R2 Gmail | `googleapis.com/auth/gmail`, `mail.google.com` en cualquier archivo | Sin excepciones. |
| R3 Secretos | `NEXT_PUBLIC_*(SECRET\|KEY\|TOKEN)`, patrones de claves reales (`AIza…`, `sk-…`, `gsk_…`, claves privadas PEM) | Lista blanca: `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `NEXT_PUBLIC_VAPID_PUBLIC_KEY`, `NEXT_PUBLIC_TURNSTILE_SITE_KEY`. |
| R4 Destructivos | `DROP TABLE`, `TRUNCATE`, `rm -rf`, `Remove-Item -Recurse -Force`, `git push --force`, `git reset --hard`, `supabase db reset --linked` | La limpieza de artefactos se hace con `npm run clean`. |
| R5 Dominio | Escrituras fuera de los `allowed_files` del ticket o del dominio del orquestador | Deduce el ticket de la rama. |
| R6 Estado y configuración | Edición por agentes de `board.json`, `queue/**`, `handoffs/**`, `.claude/skills/**`, y de la configuración que ejecuta código sin preguntar: `.mcp.json`, `.agents/mcp_config.json`, `.agents/hooks.json`, `.claude/settings.json` | Mensaje con la herramienta correcta. Los archivos de configuración solo los cambia una persona, porque `claude -p` y `agy -p` arrancan esos servidores y hooks sin aprobación. |
| R7 HITL | Importar los adaptadores de escritura de Google fuera de `src/server/hitl/` | Refuerza la regla ESLint equivalente. |
| R8 Solo lectura | Si `agent_type` es `db-qa-gatekeeper`: cualquier comando de shell fuera de una lista cerrada (pruebas, `tsc`, lint, consultas de `supabase`), y toda redirección o comando que escriba | Quitar `Write` y `Edit` no basta: con `Bash` el agente puede escribir (observado en `F0-002`). |

**Defensa en profundidad.** Además de los argumentos conocidos, en modo gemini el guard inspecciona todos los valores de texto del `toolCall`, porque Antigravity conserva herramientas heredadas (`multi_replace_file_content`, `sed_file`) con otros nombres de argumento. La garantía determinista no depende del hook: `pre-commit` audita el contenido realmente preparado para commit y CI audita el repo completo. Un hook que falle deja pasar una edición; no deja pasar un commit ni un merge.

### 3.7 Circuit breaker y manejo de fallos

| Mecanismo | Límite | Al alcanzarlo |
|---|---|---|
| Saltos entre orquestadores | `hop_count ≥ max_hops` (8: tres rondas de corrección; decisión del 2026-12-07) | El bus rechaza el despacho; ticket a `blocked` con motivo `circuit_open`; aviso en el tablero. Solo `npm run bus -- reset-circuit <ticket>` lo reabre. |
| Intentos de compuerta por handoff | 3 | Ticket a `gate_failed`; se deja el informe en `handoffs/`. |
| Ejecución de `claude -p` | `--max-turns 80`, 30 min | Un reintento; al segundo fallo, `blocked`. |
| Despachos por máquina y día | 20 (configurable) | La cola espera; protege los límites de tu suscripción. |
| Paralelismo | 2 ejecuciones simultáneas, solo con `allowed_files` disjuntos | El resto espera en cola. |

| Fallo | Respuesta |
|---|---|
| Push a `ops/state` rechazado | Reintento CAS (5 veces, espera aleatoria). |
| Sin red | Publicaciones a `outbox/`; reclamar queda bloqueado. |
| `claude` no instalado en esta máquina | El sobre queda `queued`; lo recoge otra máquina o una sesión interactiva (su `SessionStart` avisa de la cola). |
| `429` o error de la API de Gemini | Reintentos con espera y modelo alternativo; si persiste, ticket en `review` para revisión manual en Antigravity. |
| Arriendo vencido | Otra máquina puede tomar el ticket; queda registrado. |
| Sobre inválido o con solape de archivos | Rechazo inmediato con el motivo; nada se encola. |

Cada transición añade una línea a `handoffs/<ticket>/` con quién, desde qué máquina y por qué: el historial completo de un ticket se lee desde cualquier PC.

---

## 4. Diseño base del producto (resumen para los tickets)

**Entrega.** Next.js 16 (App Router, TypeScript estricto, Tailwind 4) compilado con OpenNext a un único Worker. `src/worker/index.ts` reexporta el `fetch` generado y añade `scheduled` (y `email` si hay dominio). Página de inicio, legales, Demo y carcasa del HUD se prerenderizan; los datos del HUD se leen desde el navegador con Supabase (RLS + Realtime). Las rutas de servidor se reservan para lo que exige secreto.

**Datos.** 5 tablas con RLS. El cliente lee sus filas; las escrituras sensibles pasan por RPC:

- `consume_operation` — atómica: comprueba LOCKDOWN, reinicia el contador al cambiar de día en la zona horaria del usuario, aplica 8/día y 60 s de enfriamiento, incrementa.
- `resolve_approval` — única vía para pasar una tarjeta de `pending` a `approved` o `aborted`, o para guardar una edición.
- `claim_approved_action` — cambia `approved` → `executing` solo si `lockdown_active = false`, en una única sentencia. Es la **única puerta** hacia Google Calendar/Tasks.

Estados de `approval_queue.status`: `pending` · `approved` · `executing` · `executed` · `failed` · `aborted` · `expired`.

**Human-in-the-Loop en tres capas.** (1) Base de datos: `claim_approved_action`. (2) Código: los adaptadores de escritura solo se importan desde `src/server/hitl/` (regla ESLint + R7). (3) Pruebas: casos que intentan escribir sin aprobación o con LOCKDOWN activo y deben fallar.

**Cifrado.** AES-256-GCM con Web Crypto, IV aleatorio de 12 bytes por registro, datos asociados `user_id:provider`, formato `v1.<kid>.<iv>.<cifrado>` para rotar llaves sin migración.

**Motores.** `AI_FAST_CHAIN` y `AI_PRIVATE_CHAIN` en variables de entorno; salida estructurada validada con Zod; ante `429`, siguiente motor de la cadena; cada ejecución registra `engine_used`. Motor Analítico implementado y apagado por feature flag.

**Tareas programadas** (2 de los 5 Cron Triggers gratuitos):

- `*/15 * * * *` — despachador: toma protocolos con `next_run_at` vencido, máximo 4 por ejecución (tope de 50 subpeticiones), con `dedupe_key` para no repetir.
- `0 6 * * *` — keep-alive de Supabase (producción y vista previa), caducidad de tarjetas viejas y latido en la bitácora.

**Texto e idiomas.** Diccionarios tipados en `src/messages/<idioma>/`; la regla ESLint `react/jsx-no-literals` impide texto fuera de ellos.

**Notificaciones.** Web Push con una librería basada en Web Crypto (`web-push` depende de Node y no sirve en Workers); service worker escrito a mano en `public/sw.js`. En iOS/iPadOS requiere 16.4+ y la app instalada en la pantalla de inicio. Telegram solo notifica y enlaza a la Cola de Autorización: las aprobaciones se hacen siempre en la consola.

### 4.1 Capa de seguridad (E5 ampliada)

Dos piezas: un **método de auditoría** repetible, empaquetado como el skill `security-audit`, y un conjunto de **seguros por capa**. El método lo ejecuta `oauth-security-auditor` en cada ticket `*-SEC-*` y lo apoya `db-qa-gatekeeper` con las pruebas.

**Método `security-audit` (cinco pasos)**

1. **Mapa de datos.** `.orchestrator/contracts/security/data-map.json` declara, para cada columna y cada dato en tránsito: clase (`public`, `personal`, `secret`, `google_user_data`), quién lo lee y quién lo escribe (navegador o servidor), si se guarda cifrado, a qué destinos externos puede salir y cuánto se conserva.
2. **Validar el mapa.** `validate-data-map.mjs` corre en `pre-commit` y en CI, y falla si:
   - una columna de `supabase/migrations/` no figura en el mapa, o figura una que no existe;
   - una tabla no tiene RLS, o sus permisos por columna no coinciden con lo declarado;
   - una columna `secret` es legible desde el navegador;
   - el código de `src/server/` llama a un dominio externo que no está en la lista de destinos del mapa.
3. **Cazar huecos.** Se recorre cada dato por cada frontera que cruza, con una lista de comprobación por frontera (identidad, permiso, validación, límite de uso, clase de dato, registro):
   - navegador → Supabase · navegador → Worker · Worker → Supabase
   - Worker → terceros (Google, motores, notificaciones) · terceros → Worker (avisos entrantes)
   - tareas programadas · service worker y notificaciones · registros y mensajes de error

   Se complementa con `/security-review` de Claude Code sobre el diff de la rama.
4. **Verificar y filtrar.** Cada hallazgo candidato se reproduce con una prueba que demuestra el fallo contra el entorno de vista previa. Lo que no se reproduce se descarta con el motivo anotado; lo confirmado se clasifica como crítico, alto, medio o bajo. Ningún hallazgo llega al informe sin su prueba.
5. **Corregir y asegurar.** La corrección entra junto con la prueba, que queda como regresión permanente. Críticos y altos bloquean el merge. Se actualiza el mapa.

**Seguros por capa**

| Capa | Seguros |
|---|---|
| L1 Borde (Cloudflare) | **Hoy, en `*.workers.dev`:** HTTPS forzado; Turnstile en el registro y en la Terminal de Captura; límite de peticiones dentro del Worker **[validar disponibilidad en el plan gratuito]**. **Con dominio propio:** reglas WAF gestionadas, regla de límite de peticiones, Bot Fight Mode, HSTS y DNSSEC **[validar cuotas del plan gratuito]**. Las reglas de zona no existen en `*.workers.dev`, por eso la primera línea vive en el Worker. |
| L2 Worker | Política de contenido estricta sin scripts en línea, `frame-ancestors 'none'`, `Referrer-Policy`, `Permissions-Policy`; validación Zod de toda entrada; tamaño máximo de cuerpo; comprobación de origen en rutas que modifican datos; sesión verificada en servidor; firmas de avisos entrantes en tiempo constante; errores sin detalles internos; registros sin datos personales. |
| L3 Base de datos | RLS en las 5 tablas; privilegios por columna; funciones RPC con `search_path` fijo; clave secreta solo en el Worker; `encrypted_tokens` ilegible desde el navegador. |
| L4 Cifrado | AES-256-GCM, IV por registro, datos asociados `user_id:provider`, rotación por `kid`. |
| L5 Autorización humana | Las tres capas de la sección 4: base de datos, código y pruebas. |
| L6 Salida de datos | Enrutamiento por clase de dato; minimización antes de enviar a un motor (título, hora y duración; nunca asistentes ni descripciones). |
| L7 Repo y cadena de suministro | Guardrail, `pre-commit`, gitleaks, `npm audit` y dependabot; acciones de GitHub fijadas por SHA; token de Cloudflare con permisos mínimos; escaneo de secretos y protección de push de GitHub. |

**Tickets:** `WK1-SEC-000` crea el mapa y el validador; cada semana cierra con una pasada completa del método (`WK1-SEC-001`, `WK2-SEC-002`, `WK3-SEC-003`, `WK4-SEC-004`); `WK4-HARD-001` completa L1 y L2; `DOM-001` activa los seguros de zona al comprar el dominio.

---

## 5. Plan de ejecución por fases

### Fase 0 — Fundación GitHub + Multi-Agente

La ejecuta Claude en una sesión directa (aún no existe bus). Cada ticket termina con sus pruebas `node:test` en verde.

| ID | Entregable | Criterios de aceptación |
|---|---|---|
| **F0-001** Higiene del repo | `git init`, ramas `main`/`develop`/`ops/state`, `.gitignore`, `.gitattributes`, `.editorconfig`, `.nvmrc`, `package.json`, `.devcontainer/`, `.githooks/`, `README.md` | Clon limpio en Windows y en Linux (Codespaces) sin diferencias de fin de línea; `git status` limpio tras `npm install`. |
| **F0-002** Spikes de validación ✅ | `docs/adr/0001-spikes-fase-0.md` | Resuelve cada **[validar]**: MCP de workspace en Antigravity con ruta relativa; nombres de argumentos de `write_file`/`edit_file`; `agy -p` sin terminal; campos de stdin de `WorktreeCreate`; `${CLAUDE_PROJECT_DIR}` en `args` en Windows; `TaskCompleted` en `claude -p`; compatibilidad del repo SHA-256 con `actions/checkout`, gitleaks, Codespaces, worktrees de Claude Code y Antigravity. Cada uno con resultado y decisión. |
| **F0-003** Constitución | `PROJECT_CONSTITUTION.md`, `CLAUDE.md`, `AGENTS.md` | Constitución ≤ 12 KB; contiene paleta, vocabulario, stack, regla HITL, scopes permitidos, dominios y flujo de tickets; ambos orquestadores la cargan (comprobado preguntando una regla a cada uno). |
| **F0-004** Guardrail | `guard-vektor-rules.mjs`, `guard.config.json`, pruebas | Reglas R1–R7 con casos positivos y negativos; exit `2` en modo Claude; JSON `deny` en modo Gemini; `--audit` devuelve código ≠ 0 con la lista de violaciones; "cronológico" y los nombres de la lista blanca no disparan. |
| **F0-005** Skills ✅ | 6 `SKILL.md` en `.agents/skills/` (los 5 originales + `security-audit`), `sync-skills.mjs`, espejo `.claude/skills/` | Frontmatter `name` = carpeta y `description` presentes; `--check` falla al alterar un byte del espejo; sin symlinks; idéntico resultado en Windows y Linux. |
| **F0-006** Núcleo del bus | `lib/git-state.mjs`, `schemas/*`, `bus.mjs`, `agent-bus-mcp.mjs`, pruebas | Las 5 herramientas responden por MCP en Claude Code y en Antigravity; dos procesos que reclaman el mismo ticket a la vez: exactamente uno gana; sobre inválido rechazado con motivo; cero escrituras en el árbol de trabajo. |
| **F0-007** Despacho y circuito | `dispatch-handoff.mjs`, `dispatch-runner.mjs`, `gemini-review.mjs`, plantillas | Con `claude` y la API simulados: ida y vuelta completa; al tercer salto el circuito se abre y el bus rechaza el cuarto; el hook `Stop` retorna en <1 s; un sobre no se despacha dos veces. |
| **F0-008** Compuerta y sesión | `quality-gate.mjs`, `worktree-create.mjs`, `session-sync.mjs`, `session-end.mjs` | La compuerta falla si el diff toca un archivo fuera de `allowed_files`; instala dependencias en un worktree nuevo; `session-sync` imprime el resumen en el formato que espera cada orquestador. |
| **F0-009** Agentes y hooks | 3 agentes Gemini, 3 agentes Claude, `.claude/settings.json`, `.agents/hooks.json`, `.mcp.json`, `.agents/mcp_config.json`, `validate-orchestrator.mjs` | Los 6 agentes aparecen en su herramienta (los Gemini con `mainAgent: true`, comprobado con `agy -p x --agent __none__`); `db-qa-gatekeeper` no puede escribir ni con `Write` ni por shell (`echo x > archivo`); un intento real de escribir `gmail.readonly` es bloqueado en ambos orquestadores; un error interno del guard en modo gemini produce `deny`. |
| **F0-010** Bootstrap | `setup-machine.mjs`, `doctor.mjs`, scripts `session:*`, `ticket:resume`, `worktrees:prune` | Segunda ejecución de `setup:machine` no cambia nada; no sobrescribe `.env.local`; conserva otros servidores en el `mcp_config.json` global; `doctor` detecta cada herramienta ausente. |
| **F0-011** GitHub Actions | `ci-quality-gate.yml`, `deploy-preview.yml`, `deploy-production.yml`, plantilla de PR, dependabot | CI en push y PR: guard `--audit`, `sync-skills --check`, `validate-orchestrator`, `validate-data-map`, pruebas del orquestador, `tsc --noEmit`, ESLint, Vitest, build, gitleaks y `npm audit`; acciones fijadas por SHA, con `actions/checkout` en v7.0.1 (las versiones anteriores a v6.0.3 fallan con SHA-256); gitleaks como binario oficial 8.30.1 verificado por checksum sobre todo el historial (no la acción `gitleaks-action`); sin `pull_request_target`; el ruleset de `main` pasa a exigir este check; ignora `ops/state`; los pasos de la app usan `--if-present` hasta WK1. |
| **F0-012** Prueba de humo | Ticket ficticio `F0-SMOKE-001` | Ciclo real Gemini → Claude → Gemini con un cambio trivial; ciclo forzado a fallar que abre el circuito; ticket iniciado aquí y reanudado en Codespaces con `ticket:resume`. |

**Salida de la Fase 0:** CI verde en `develop`, prueba de humo superada, ADR de spikes cerrado y tablero cargado con los tickets de la Semana 1.

### Semana 1 — Fundación del producto, HUD, Modo Demo y legales

| ID | Subagente | `allowed_files` | Criterios de aceptación |
|---|---|---|---|
| **WK1-ARC-001** Contratos y grafo | `vektor-architect` | `.orchestrator/contracts/**`, `src/contracts/**`, `docs/adr/**` | DDL de las 5 tablas con RLS, privilegios por columna y las 3 RPC; esquemas Zod de las cargas de cada protocolo; grafo WK1–WK2 sin solapes de `allowed_files` (verificado por script). |
| **WK1-FND-001** Andamiaje | `workers-backend-builder` | `package.json`, `package-lock.json`, `next.config.ts`, `open-next.config.ts`, `wrangler.jsonc`, `tsconfig.json`, `eslint.config.mjs`, `vitest.config.ts`, `src/worker/**`, `src/app/layout.tsx`, `src/app/globals.css` | Next 16 + TS estricto + Tailwind 4; el Worker responde en `*.workers.dev` y su `scheduled` escribe un registro; `jsx-no-literals` activo; tiempo de CPU de la portada medido y anotado (<10 ms). |
| **WK1-HUD-001** Tokens y layout | `hud-frontend-builder` | `src/styles/**`, `src/components/hud/**`, `src/app/(hud)/**` | Los 8 colores exactos como tokens; tipografías sans geométrica y monoespaciada cargadas localmente; 4 bloques fijos en escritorio y apilados en móvil y tablet; la Cola de Autorización ocupa la zona de mayor peso visual; sin gradientes. |
| **WK1-HUD-002** Mensajes | `hud-frontend-builder` | `src/messages/**`, `src/lib/i18n/**` | Todo texto visible sale de `src/messages/`; diccionarios tipados (clave ausente = error de compilación); **ES y EN completos y con las mismas claves** (prueba de paridad); idioma inicial según el navegador y selector visible; guard R1 en verde en ambos idiomas; vocabulario oficial usado. |
| **WK1-HUD-003** Modo Demo | `hud-frontend-builder` | `src/app/demo/**`, `src/lib/demo/**`, `src/components/demo/**` | Funciona sin registro y sin peticiones de red; 2 tarjetas simuladas con `APROBAR`/`EDITAR`/`ABORTAR`; `LOCKDOWN` cambia el estado y congela las tarjetas; botón para pasar al registro. |
| **WK1-HUD-004** Audio diegético | `hud-frontend-builder` | `src/lib/audio/**`, `src/components/hud/command-bar/audio-switch.tsx` | Sonidos generados con Web Audio API (sin archivos); silencio por defecto hasta el primer gesto; el switch de la barra superior silencia al instante y recuerda la preferencia. |
| **WK1-LEG-001** Legales e inicio | `hud-frontend-builder` | `src/app/(legal)/**`, `src/app/(marketing)/**`, `src/messages/*/legal.*` | Privacidad (política de datos de usuario de Google, uso limitado, aviso de Beta gratuita, qué motores procesan qué datos), Términos y Reembolsos enlazados desde todas las páginas; página de inicio pública que no es solo un inicio de sesión; todo en ES y EN. |
| **WK1-DB-001** Migraciones | `workers-backend-builder` | `supabase/**` | Migraciones que implementan el contrato de WK1-ARC-001; RLS activo en las 5 tablas; disparador que crea la fila de `users` al registrarse. |
| **WK1-QA-001** Compuerta de datos | `db-qa-gatekeeper` | — (solo lectura y ejecución) | Informe: migraciones aplican en limpio; pruebas que demuestran que un usuario no lee ni modifica filas ajenas, no cambia su `plan` ni `daily_ops_used`, y no lee `encrypted_tokens`; `tsc`, lint y auditoría de jerga en verde. |
| **WK1-SEC-000** Mapa de datos | `vektor-architect` (mapa) + `workers-backend-builder` (validador) | `.orchestrator/contracts/security/**`, `.orchestrator/scripts/validate-data-map.mjs`, `.orchestrator/scripts/__tests__/validate-data-map.test.mjs` | Todas las columnas de las 5 tablas y todos los destinos externos declarados con su clase; el validador falla ante una columna sin declarar, una tabla sin RLS, una columna `secret` legible desde el navegador o un dominio externo no listado (un caso de prueba por cada fallo). |
| **WK1-SEC-001** Auditoría inicial | `oauth-security-auditor` | `docs/audits/**` | Primera pasada completa del método `security-audit` (sección 4.1), con cada hallazgo respaldado por una prueba reproducible; dictamen sobre RLS y privilegios; confirma o corrige la enmienda E3 con la política vigente de Google; lista de scopes cerrada a `calendar.events`, `calendar.readonly`, `tasks`; legales contrastados con los requisitos de verificación. |
| **WK1-QA-002** QA visual | `hud-browser-qa` | `docs/qa/**` | En 3 anchos (1440, 820, 390): fondo `#0B0D0E` y contraste AA del texto; 4 bloques; Modo Demo completo; `LOCKDOWN`; consola sin errores ni avisos; capturas adjuntas al handoff. |

### Semana 2 — Cuentas, cifrado, motores y Cola de Autorización real

| ID | Subagente | `allowed_files` | Criterios de aceptación |
|---|---|---|---|
| **WK2-ARC-002** Contratos WK2–WK3 | `vektor-architect` | `.orchestrator/contracts/**`, `src/contracts/**` | Contratos de las rutas de servidor, del router de motores y de los protocolos; grafo WK2–WK3 sin solapes. |
| **WK2-AUTH-001** Registro | `workers-backend-builder` | `src/app/auth/**`, `src/proxy.ts`, `src/lib/supabase/**`, `src/server/db/**` | "Continuar con Google" solo con identidad básica; sesión por cookies con `@supabase/ssr`; `/consola` exige sesión; del clic a la consola en <90 s. |
| **WK2-SEC-001** Cifrado | `workers-backend-builder` | `src/server/crypto/**` | AES-256-GCM con Web Crypto; vectores de prueba; un IV nunca se repite; descifrar con `user_id` distinto falla; rotación por `kid` probada. |
| **WK2-GGL-001** Vincular cuenta | `workers-backend-builder` | `src/server/google/**`, `src/app/api/connect/**` | Solicita exactamente los 3 scopes con acceso sin conexión; `state` y PKCE verificados; tokens cifrados en `connected_accounts`; renovación automática; desvincular revoca en Google y borra; adaptadores de **lectura** de Calendar y Tasks. |
| **WK2-AIR-001** Router de motores | `workers-backend-builder` | `src/server/ai-router/**` | Cadenas desde variables de entorno; ante `429` pasa al siguiente motor; clase de dato respetada (prueba: datos de Google nunca salen hacia un motor de la cadena rápida); salida validada con Zod; `engine_used` registrado. |
| **WK2-OPS-001** Energía Operativa | `workers-backend-builder` | `src/server/ops/**`, `src/app/api/ops/**` | 9.ª operación del día rechazada; segunda ejecución manual dentro de 60 s rechazada; reinicio al cambiar de día en la zona del usuario; 20 peticiones concurrentes no superan el límite. |
| **WK2-HITL-001** Ejecutor | `workers-backend-builder` | `src/server/hitl/**`, `src/app/api/approvals/**` | Único módulo que importa adaptadores de escritura; pruebas: sin `approved` no escribe, con LOCKDOWN no escribe, doble clic ejecuta una sola vez; fallo de Google deja `failed` con mensaje en lenguaje llano. |
| **WK2-P2-001** `schedule_architect` | `workers-backend-builder` | `src/server/protocols/schedule-architect/**`, `src/app/api/capture/**` | Texto libre → propuesta estructurada → tarjeta `pending` con qué se detectó y qué se hará exactamente; consume 1 de Energía; texto ambiguo produce una tarjeta que pide precisión, no un evento inventado. |
| **WK2-HUD-005** HUD conectado | `hud-frontend-builder` | `src/components/hud/**`, `src/app/(hud)/**`, `src/lib/realtime/**` | Cola en tiempo real; `APROBAR`, `EDITAR` y `ABORTAR` operativos; bitácora cronológica; barra de Energía `n/8 hoy`; gestor de cuentas; `LOCKDOWN` persiste y bloquea aprobar. |
| **WK2-QA-003** Compuerta | `db-qa-gatekeeper` | — | Vitest, `tsc`, lint, jerga y migraciones en verde; cobertura de `crypto`, `hitl` y `ops` ≥ 90 %. |
| **WK2-SEC-002** Auditoría | `oauth-security-auditor` | `docs/audits/**` | Sin scopes de Gmail en código ni en la consola de Google; ningún secreto en el paquete del navegador; intentos de saltarse HITL documentados y fallidos. |
| **WK2-QA-004** QA de flujo | `hud-browser-qa` | `docs/qa/**` | Registro → vincular → capturar → aprobar → evento visible en Google Calendar; grabación adjunta. |

### Semana 3 — Protocolos programados, PWA y notificaciones

| ID | Subagente | `allowed_files` | Criterios de aceptación |
|---|---|---|---|
| **WK3-CRON-001** Despachador | `workers-backend-builder` | `src/worker/**`, `src/server/protocols/scheduler/**`, `wrangler.jsonc` | Dos Cron Triggers; `next_run_at` calculado por zona horaria, incluidos cambios de hora; `dedupe_key` impide repetir; máximo 4 por ejecución; keep-alive diario registrado; omite usuarios en LOCKDOWN. |
| **WK3-P1-001** `morning_briefing` | `workers-backend-builder` | `src/server/protocols/morning-briefing/**` | Lee agenda y tareas del día; usa la cadena privada; sin cuota produce el resumen por plantilla; no escribe en Google; aparece en la consola y dispara notificación. |
| **WK3-P3-001** `daily_debrief` | `workers-backend-builder` | `src/server/protocols/daily-debrief/**` | Resume lo cumplido y lo pendiente; cada reprogramación propuesta entra como tarjeta `pending`; nada se mueve sin aprobar. |
| **WK3-HUD-006** Matriz de Protocolos | `hud-frontend-builder` | `src/components/hud/protocol-matrix/**`, `src/messages/*/protocols.*` | Switch `ON/OFF` por protocolo; estado y hora de la última ejecución; modal con un máximo de 2 ajustes en lenguaje natural; `email_shield` visible como no disponible si no hay dominio. |
| **WK3-PWA-001** Instalable | `hud-frontend-builder` | `src/app/manifest.ts`, `public/sw.js`, `public/icons/**`, `src/lib/pwa/**` | Manifiesto válido e instalable en Chrome, Edge y Safari iOS; `display: standalone`; carcasa disponible sin conexión con aviso de estado. |
| **WK3-PUSH-001** Web Push | `workers-backend-builder` | `src/server/notify/push/**`, `src/app/api/push/**`, `src/lib/push/**` | Permiso pedido tras un gesto; suscripción cifrada en `connected_accounts`; envío desde el Worker con Web Crypto; al tocar la notificación abre la Cola; suscripciones caducadas se eliminan. |
| **WK3-TG-001** Telegram opcional | `workers-backend-builder` | `src/server/notify/telegram/**`, `src/app/api/telegram/**` | Vinculación por enlace profundo de un solo uso; cabecera secreta verificada; solo notifica y enlaza a la consola; desvincular borra el dato. |
| **WK3-P4-001** `email_shield` (condicional) | `workers-backend-builder` | `src/server/protocols/email-shield/**`, `src/worker/email.ts` | Solo si hay dominio propio: correo reenviado → resumen y acción propuesta en la Cola; no usa ningún permiso de Gmail; remitentes no vinculados rechazados. Sin dominio, el ticket queda diferido. |
| **WK3-QA-005** Compuerta | `db-qa-gatekeeper` | — | Suite completa en verde; pruebas de zona horaria y de idempotencia del despachador. |
| **WK3-SEC-003** Auditoría | `oauth-security-auditor` | `docs/audits/**` | Los datos de Google solo salen por la cadena privada; cabeceras secretas verificadas; nada sensible en las notificaciones. |
| **WK3-QA-006** QA visual y PWA | `hud-browser-qa` | `docs/qa/**` | Instalación, notificación con el navegador cerrado, Matriz en 3 anchos, consola limpia. |

### Semana 4 — Pagos, endurecimiento, verificación y lanzamiento Beta

| ID | Subagente | `allowed_files` | Criterios de aceptación |
|---|---|---|---|
| **WK4-BILL-000** Decisión de pagos | `vektor-architect` | `docs/adr/**`, `.orchestrator/contracts/**` | ADR que compara proveedores disponibles para tu país (comisiones, pago único + suscripción, firma de avisos) y fija el contrato del puerto. |
| **WK4-BILL-001** Pagos tras feature flag | `workers-backend-builder` | `src/server/billing/**`, `src/app/api/billing/**` | Firma HMAC verificada sobre el cuerpo crudo en tiempo constante; aviso repetido no duplica efectos (`dedupe_key`); Pase Fundador y Operador Pro actualizan `plan` solo desde el servidor; apagado por defecto. |
| **WK4-AIR-002** Motor Analítico | `workers-backend-builder` | `src/server/ai-router/**` | Adaptadores de Claude y Gemini Pro detrás de feature flag; apagados; pruebas con respuestas simuladas; sin llamadas reales en Beta. |
| **WK4-HARD-001** Endurecimiento | `workers-backend-builder` | `src/worker/**`, `src/server/**`, `next.config.ts` | Capas L1 y L2 de la sección 4.1 completas: Turnstile en registro y captura, cabeceras de seguridad y política de contenido, límite de peticiones por usuario y por IP, comprobación de origen, tamaño máximo de cuerpo; errores en lenguaje llano; CPU p95 <10 ms medido en las rutas principales. |
| **WK4-ONB-001** Primera experiencia | `hud-frontend-builder` | `src/components/onboarding/**`, `src/components/hud/**`, `src/messages/**` | Demo → registro → primer protocolo activo en <90 s medidos; estados vacíos útiles; navegación por teclado; `prefers-reduced-motion` respetado. |
| **WK4-GOV-001** Expediente de Google | `oauth-security-auditor` | `docs/google-verification/**` | Justificación por cada scope, guion del video de demostración, lista de requisitos cumplidos y pendientes, pasos de Search Console. |
| **WK4-REL-001** Lanzamiento | `workers-backend-builder` | `.github/workflows/**`, `docs/runbooks/**`, `wrangler.jsonc` | Despliegue a producción desde `main`; runbook de incidencias, LOCKDOWN global y rotación de llaves; copia semanal cifrada de la base de datos. |
| **WK4-QA-007** Compuerta final | `db-qa-gatekeeper` | — | Todo en verde sobre el candidato a release; sin pruebas omitidas. |
| **WK4-SEC-004** Auditoría final | `oauth-security-auditor` | `docs/audits/**` | Repaso completo: RLS, cifrado, scopes, firmas, legales, secretos. Sin hallazgos críticos abiertos. |
| **WK4-QA-008** Regresión visual | `hud-browser-qa` | `docs/qa/**` | Recorrido completo en producción en 3 anchos y como app instalada; manifiesto y consola limpios. |
| **DOM-001** Dominio propio (diferido hasta la compra) | `workers-backend-builder` + `oauth-security-auditor` | `wrangler.jsonc`, `docs/runbooks/**`, `docs/google-verification/**` | Dominio en Cloudflare con HSTS y DNSSEC; seguros de zona de L1 activos; `APP_URL` y direcciones de retorno de Google actualizadas sin cambios de código; Search Console verificado y expediente de Google enviado; desbloquea `WK3-P4-001` (`email_shield`). |

---

## 6. Decisiones registradas y checklist de arranque

### 6.1 Decisiones de configuración inicial (fijadas el 2026-12-07)

| Decisión | Valor fijado | Consecuencia |
|---|---|---|
| Nombre oficial de marca | **Command Wall** | Fijado en la constitución y en `src/messages/`. VEKTOR queda como nombre en clave interno. |
| Idioma de lanzamiento | **Bilingüe `ES/EN`** | Todos los textos y las páginas legales se entregan en ambos idiomas desde WK1, con prueba de paridad de claves. |
| Dominio en el Día 1 | **Subdominio `*.workers.dev`** con Protocolos 1–3; dominio propio (~10 USD/año) más adelante | `email_shield` diferido y tope de 100 usuarios hasta verificar con Google. Todo el código es agnóstico al dominio (`APP_URL`); la migración es el ticket `DOM-001`. |
| Repositorio | **Público** | Ruleset real en `main`; nada sensible en código, tablero ni handoffs. |

### 6.2 Estado de las enmiendas

| Enmienda | Estado |
|---|---|
| **E1** Cloudflare Workers + OpenNext en lugar de Pages | Asumida (sin alternativa viable; implícita en la decisión de dominio). Pendiente de objeción. |
| **E2** Puerto de pagos agnóstico; proveedor decidido en la Semana 4 | Asumida. Conviene que confirmes en un minuto si Lemon Squeezy sigue sin aceptar altas. |
| **E3** Enrutamiento por clase de dato y cadena de motores configurable | **Aprobada.** |
| **E4** Dos columnas adicionales manteniendo las 5 tablas | **Aprobada.** |
| **E5** Privilegios por columna y RPC además de RLS | **Aprobada y ampliada** con la capa de seguridad de la sección 4.1. |

### 6.3 Requisitos previos por tu parte

- [x] Repo público en GitHub: `https://github.com/CordobaSa/ComWall`.
- [ ] `claude` CLI instalado y en el PATH de esta máquina (hoy solo está la extensión de VS Code); sin él, el despacho automático Gemini → Claude no funciona aquí.
- [x] `claude` (2.1.337) en el PATH, `agy` (1.5.25) en `~/.gemini/bin/` y `gh` (2.106.1) autenticado, en esta máquina.
- [ ] Opcional: clave de Google AI Studio de un proyecto **solo para orquestación** (`ORCH_GEMINI_API_KEY`). Ya no es imprescindible: el transporte por defecto hacia Gemini es `agy -p`; la clave solo sirve de respaldo.
- [ ] Cuentas gratuitas: Cloudflare, Supabase (2 proyectos), Groq. Se necesitan a partir de `WK1-FND-001`, no para la Fase 0.
- [ ] Proyecto en Google Cloud con pantalla de consentimiento en estado "En producción" (no "Testing", cuyos accesos caducan a los 7 días). Se necesita en la Semana 2.

### 6.4 Estado de la Fase 0

| Ticket | Estado |
|---|---|
| `F0-001` Higiene del repo | Hecho: commit inicial, ramas `main` y `develop`, remoto `origin`, archivos de higiene y esqueleto de carpetas. Ruleset `main-protegida` activo en GitHub (sin borrado, sin force-push, PR obligatorio), definido en `.github/rulesets/main-protegida.json`; la comprobación de CI obligatoria se le añade en `F0-011`. La rama `ops/state` la crea el bus en `F0-006`; los hooks de Git llegan con `F0-004` y `F0-010`. |
| `F0-003` Constitución | Hecho: `PROJECT_CONSTITUTION.md`, `CLAUDE.md`, `AGENTS.md`. Falta comprobar que ambos orquestadores la cargan. |
| `F0-002` Spikes | Hecho: [ADR 0001](adr/0001-spikes-fase-0.md). 20 comprobaciones con verificación independiente; decisiones incorporadas en las secciones 2, 3 y 5. `origin/HEAD → develop` fijado en esta máquina; la ejecución de prueba del CI se borró de Actions. |
| `F0-005` Skills | Hecho: 6 skills en `.agents/skills/`, cada uno escrito por un autor y corregido por un revisor adversarial; `sync-skills.mjs` con 82 pruebas (80 pasan, 2 omitidas en Windows por requerir enlaces simbólicos); espejo `.claude/skills/` con su lock. |
| `F0-004` Guardrail | Hecho: `guard-vektor-rules.mjs` (modos `--agent claude`, `--agent gemini`, `--audit`/`--staged`/`--files`), reglas R0–R8 configurables en `guard.config.json`, librería compartida `lib/paths.mjs` y `lib/glob.mjs`. Red team: 48 huecos reproducidos y corregidos con prueba de regresión (entre ellos un cuelgue cuadrático que acababa en "permitir"); entradas grandes evaluadas en un worker con presupuesto de 1,5 s. Hallazgo para el ADR: en Antigravity, una salida `{}` de un hook PreToolUse **bloquea**; permitir es stdout vacío. `--audit` sobre el repo: 0 violaciones. |
| `F0-011` GitHub Actions | Hecho: `ci-quality-gate.yml` (check obligatorio `quality-gate`: gitleaks 8.30.1 por checksum sobre todo el historial, guard, espejo de skills, validadores si existen, pruebas del orquestador, pasos de la app con `--if-present`, `npm audit` con lockfile), despliegues `deploy-preview.yml` y `deploy-production.yml` inertes hasta `vars.DEPLOY_ENABLED` y encadenados al CI con `needs`, `dependabot.yml` y `.gitleaks.toml` con una única excepción acotada. Acciones fijadas por SHA (`checkout` v7.0.1, `setup-node` v7.1.0). El guard protege frente a agentes `.github/workflows/**` y la configuración de gitleaks. Primer CI real en verde sobre `develop` (`3ae72c6`); el ruleset `main-protegida` ya exige el check `quality-gate`. Dependabot funciona con el repo SHA-256 (abrió su primer PR). |
| `F0-006` Núcleo del bus | Hecho: `lib/git-state.mjs` (CAS con plumbing de git, outbox sin red), `lib/board.mjs` (máquina de estados, arriendos, circuito de 3 saltos), esquemas en `.orchestrator/schemas/`, CLI `npm run bus` y servidor `agent-bus-mcp.mjs`. Rama huérfana `ops/state` creada en el remoto con `npm run bus:init`. Comprobado con clientes reales: Claude Code (`claude -p`) y Antigravity (`agy -p`) listan las 5 herramientas y leen el tablero. Red team: 21 fallos reproducidos y corregidos (escalada por outbox, estado corrupto sobrescrito, carreras de fetch, inyección de criterios). Refuerzo `F0-006b` (`cdbb503`): publicación desde worktrees de subagentes, definiciones leídas de `origin/develop`, la rama solo se sube tras validar, revisor y contexto fijados por la definición, `reset-circuit` con terminal y confirmación, `max_hops` 8. |
| `F0-008` Compuerta y sesión | Hecho (`29c579d`): `quality-gate.mjs` (árbol limpio, diff contra `origin/develop`, `allowed_files`, guard, `npm ci` en worktrees nuevos, scripts de la app si existen, `verify` sin shell; informe sin rutas personales ni secretos), hooks Stop/SubagentStop/TaskCompleted, `worktree-create.mjs`, `session-sync.mjs` (formato propio de Claude y de Antigravity) y `session-end.mjs`. Red team y verificación: 8 fallos corregidos (fuga de secretos al informe público, archivo llamado `--audit` que anulaba el guard, commits `wip` sin pre-commit). |
| `F0-010` Bootstrap | Hecho (`e8f76cb`): `setup:machine` idempotente, `doctor`, `ticket:resume`, `worktrees:prune` y hooks de Git (`pre-commit` audita el índice, `pre-push` protege `main`). Red team y verificación: 13 fallos corregidos (push a `MAIN` en mayúsculas, espejo comprobado en disco y no en el índice, `.bak` pisado, fragmento de secreto en un error, temporales de `.env.local` no ignorados, shims sin bit ejecutable). |
| `F0-007` Despacho y circuito | Hecho: `dispatch-handoff.mjs` (hook Stop de Antigravity, <1 s, stdout vacío), `dispatch-runner.mjs` (un solo despacho por sobre gracias al CAS, límites diarios y de paralelismo) y `gemini-review.mjs` (revisor `vektor-architect` con la invocación real de `agy` comprobada, veredicto por `--json-schema`, respaldo por API). Red team y verificación: 10 fallos corregidos (fuga de `.env.local` al revisor, revisión de un commit distinto del que pasó la compuerta, inyección en el prompt, identidad de otro ticket heredada). Pendiente para `F0-012`: validar con `agy` real el esquema completo y el permiso MCP mínimo del revisor. |
