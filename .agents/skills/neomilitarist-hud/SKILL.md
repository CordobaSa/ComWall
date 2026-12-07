---
name: neomilitarist-hud
description: Aplica el sistema visual neomilitarista de Command Wall (tokens de Tailwind 4, fuentes autoalojadas, layout de 4 bloques, audio diegético con Web Audio, LOCKDOWN, Modo Demo, textos desde src/messages y contraste AA) y define la checklist de QA visual en navegador. Se activa al crear o modificar cualquier pantalla, componente, estilo, texto visible o sonido de la interfaz (tickets WK*-HUD-*, Modo Demo, legales, onboarding, PWA) y al verificar el HUD en navegador (WK1-QA-002 y los demás QA de hud-browser-qa).
---

# HUD neomilitarista de Command Wall

Lo usan `hud-frontend-builder` (construye) y `hud-browser-qa` (verifica). Si algo aquí choca con `PROJECT_CONSTITUTION.md`, gana la constitución. Lo marcado **[validar]** no está confirmado: compruébalo antes de depender de ello y corrige este skill si resulta distinto.

Referencias:

- [references/tokens-y-layout.md](references/tokens-y-layout.md): esqueleto de `tokens.css`, `fonts.ts` y la rejilla de 4 bloques.
- [references/contraste.md](references/contraste.md): razones de contraste de toda la paleta y combinaciones permitidas.
- [references/audio.md](references/audio.md): motor de audio, catálogo de sonidos y pruebas.
- [references/qa-visual.md](references/qa-visual.md): fragmentos de consola para QA y plantilla de informe.

## 1. Antes de escribir una línea

1. Lee las secciones 3 y 4 de la constitución y los criterios de tu ticket.
2. Escribe solo en los `allowed_files` del ticket (guard R5). Propiedad según el plan (sección 5):

| Ticket | Archivos |
|---|---|
| WK1-HUD-001 Tokens y layout | `src/styles/**`, `src/components/hud/**`, `src/app/(hud)/**` |
| WK1-HUD-002 Mensajes | `src/messages/**`, `src/lib/i18n/**` |
| WK1-HUD-003 Modo Demo | `src/app/demo/**`, `src/lib/demo/**`, `src/components/demo/**` |
| WK1-HUD-004 Audio | `src/lib/audio/**`, `src/components/hud/command-bar/audio-switch.tsx` |
| WK1-LEG-001 Legales e inicio | `src/app/(legal)/**`, `src/app/(marketing)/**`, `src/messages/*/legal.*` |
| WK2-HUD-005 HUD conectado | `src/components/hud/**`, `src/app/(hud)/**`, `src/lib/realtime/**` |
| WK3-HUD-006 Matriz | `src/components/hud/protocol-matrix/**`, `src/messages/*/protocols.*` |
| WK3-PWA-001 Instalable | `src/app/manifest.ts`, `public/sw.js`, `public/icons/**`, `src/lib/pwa/**` |
| WK4-ONB-001 Primera experiencia | `src/components/onboarding/**`, `src/components/hud/**`, `src/messages/**` |
| Ajeno (no tocar) | `src/app/layout.tsx`, `src/app/globals.css`, `eslint.config.mjs` (WK1-FND-001) |

- Hay solapes (`audio-switch.tsx` en HUD-001 y HUD-004; `src/messages/*/legal.*` en HUD-002 y LEG-001; `src/components/hud/**` en HUD-001, HUD-005 y ONB-001): esos tickets no pueden estar en curso a la vez y el bus rechaza el segundo. No lo sortees escribiendo fuera de tu lista.
- Si necesitas un cambio en un archivo ajeno (por ejemplo, que `globals.css` importe `tokens.css`, o una clave nueva en `src/messages/` desde un ticket sin esa ruta), pídelo en el handoff; no lo edites.

## 2. Color: solo tokens

- La paleta vive en `src/styles/tokens.css` dentro de `@theme`, con `--color-*: initial` para eliminar la paleta por defecto de Tailwind. Nombres fijos del proyecto:

| Token | Valor | Uso |
|---|---|---|
| `base` | `#0B0D0E` | Fondo principal (`bg-base`) |
| `surface` | `#14171A` | Tarjetas, modales, barra (`bg-surface`) |
| `line` | `#262B30` | Bordes estructurales de 1 px (`border-line`) |
| `fg` | `#E6E8EB` | Texto principal, anillo de foco |
| `fg-muted` | `#8A949E` | Texto secundario, bordes de controles interactivos |
| `alert` | `#D99B26` | Alerta y autorización (APROBAR, tarjetas pendientes) |
| `critical` | `#D9383A` | Crítico y LOCKDOWN |
| `operational` | `#2E9E6B` | Estado OPERATIVO |

- En componentes: solo utilidades con esos nombres. Prohibido hex, `rgb()`, `hsl()`, `oklch()`, valores arbitrarios de color (`bg-[#...]`), `style={{ color }}` y modificadores de opacidad (`bg-critical/20`): crean colores cuyo contraste nadie midió.
- Trampa: Tailwind no falla con una clase inexistente; `bg-red-500` simplemente no pinta. Verifica siempre en el estilo calculado.
- Trampa: en Tailwind 4 el color de borde por defecto es `currentColor`. Usa `border border-line` o la regla base de `tokens.css` que lo fija a `line`.

## 3. Tipografía autoalojada

- Una sans geométrica (`Inter`, `Space Grotesk` o `IBM Plex Sans`) y una mono (`JetBrains Mono` o `IBM Plex Mono`). La pareja se elige en WK1-HUD-001 y se registra en `tokens.css`; no mezcles más de esas dos familias.
- Archivos `.woff2` en `src/styles/fonts/` con la licencia OFL al lado (`OFL.txt`), cargados con `next/font/local` desde `src/styles/fonts.ts`. Solo los pesos que se usan.
- Prohibido: `next/font/google`, `fonts.googleapis.com`, `fonts.gstatic.com`, cualquier CDN de fuentes o `@import url(...)` remoto. Ninguna petición a terceros en tiempo de ejecución.
- `font-mono` obligatorio en: telemetría, estados (OPERATIVO, ESPERA, LOCKDOWN), Energía Operativa, horas y fechas, Bitácora.
- Trampas:
  - La clase `.variable` de next/font define la variable CSS solo en el elemento donde se aplica. Ponla en el envoltorio del HUD junto con `font-sans`, y mapea en `@theme inline` (no en `@theme`), o la fuente cae al respaldo del sistema.
  - Un peso declarado y no usado en la página provoca el aviso de consola "preloaded but not used"; QA lo cuenta como fallo.
  - `.woff2` ya está marcado `binary` en `.gitattributes` (F0-001). No añadas otro formato de fuente sin su regla `binary`: la normalización LF lo corrompería.

## 4. Layout de 4 bloques

| `data-hud-block` | Carpeta | Elemento | Contenido |
|---|---|---|---|
| `command-bar` | `src/components/hud/command-bar/` | `<header>` | Estado OPERATIVO/LOCKDOWN, Energía Operativa `n/8 hoy`, interruptor de audio, gestor de cuentas, botón LOCKDOWN |
| `protocol-matrix` | `protocol-matrix/` | `<section aria-labelledby>` | Switch ON/OFF por protocolo, última ejecución, modal de ajustes |
| `authorization-queue` | `authorization-queue/` | `<main id="authorization-queue">` | Tarjetas pendientes |
| `capture-terminal` | `capture-terminal/` + `logbook/` | `<section aria-labelledby>` | Campo único arriba y Bitácora debajo |

- Desde 900 px (`hud:` = `--breakpoint-hud: 56.25rem`): barra a todo el ancho y tres columnas; la Cola en el centro y la más ancha. Por debajo de 900 px: una sola columna, en el orden del DOM.
- El atributo `data-hud-block` es el contrato con QA: exactamente 4 por página del HUD y del Demo.
- Orden del DOM = orden visual = orden de foco. No reordenes con `order` ni con áreas de rejilla. El orden apilado es el de la tabla **[validar con vektor-architect si la Cola debe ir primero en móvil]**. Primer elemento enfocable: enlace "saltar a la Cola de Autorización".
- Separadores de 1 px con `gap-px` sobre `bg-line` y bloques `bg-base`, o `border-line`; nunca sombras.
- En escritorio cada columna desplaza su propio contenido; un contenedor con scroll lleva `tabIndex={0}` y nombre accesible desde mensajes.
- Los componentes de `src/components/hud/**` son presentacionales: reciben datos y callbacks por props y no importan Supabase. Los datos entran por hooks de `src/lib/realtime/**` (WK2-HUD-005). Así el Demo reutiliza los mismos componentes sin red.

## 5. Piezas de cada bloque

**Barra de comando.**
- Estado global en mono: OPERATIVO en `operational`; LOCKDOWN en `critical`.
- Energía Operativa: etiqueta + `n/8 hoy` en mono + medidor de 8 segmentos (elementos, no `style={{ width }}`; ver CSP en sección 10). El 8 llega como dato, no fijo en el mensaje. Si `n` cuenta usadas o restantes: **[validar contra WK2-OPS-001]**.
  - Trampa: `users.daily_ops_used` solo se reinicia en la siguiente llamada a `consume_operation`. Si la fecha de `last_op_at` en `users.timezone` no es hoy, muestra 0 usadas, no el valor guardado.
  - `users` no está en Realtime (borrador de `supabase-rls-hitl`): vuelve a leer la fila tras cada operación y usa la respuesta de `consume_operation` (`remaining`, códigos `DAILY_LIMIT`, `COOLDOWN` con `retry_after_s`, `LOCKDOWN`), traducida desde mensajes.
- Gestor de cuentas: filas de `connected_accounts` con `provider = 'google'` (las de `webpush`, `telegram` y `billing` no son cuentas vinculadas). Columnas explícitas: `select('*')` falla con `42501` porque `encrypted_tokens` no es legible. Muestra `label` (si es nula, texto de respaldo desde mensajes); acción "Vincular cuenta".

**Matriz de Protocolos.**
- Switch = `<button role="switch" aria-checked>` con el texto ON/OFF visible (el estado nunca solo por color).
- Última ejecución en mono, formateada en el navegador con la zona `users.timezone`.
- Modal con `<dialog>` y `showModal()`: máximo 2 ajustes en lenguaje natural, Esc cierra y el foco vuelve al disparador. `email_shield` aparece como no disponible sin dominio.
- El navegador solo tiene SELECT sobre `protocols`: el switch y el modal escriben `enabled` y `config` por la RPC o ruta de servidor del contrato **[validar en WK2-ARC-002]**. Un `.update()` directo afecta 0 filas o falla; no lo uses.

**Cola de Autorización** (prioridad visual absoluta).
- Tarjeta = `<article aria-labelledby aria-describedby>` dentro de `<ol>`: qué se detectó + qué se hará exactamente (calendario o lista, título, fecha, hora con zona, duración) + APROBAR / EDITAR / ABORTAR.
- APROBAR: fondo `alert` con texto `base`. EDITAR: borde `fg-muted`, texto `fg`. ABORTAR: borde `critical`, texto `fg` (el rojo como texto pequeño no cumple AA).
- Las tres acciones pasan por `resolve_approval` (`approve` · `edit` · `abort`); nunca `.update()` sobre `approval_queue`. Sus errores llegan como códigos estables (`NOT_PENDING`, `LOCKDOWN`, `NOT_FOUND`...): tradúcelos con mensajes, nunca muestres el código ni el texto de Postgres.
- `title`, `summary` y `proposed_payload` pueden venir de un motor: se pintan como texto, nunca con `dangerouslySetInnerHTML`.
- Una región `role="status"` aparte anuncia "nueva tarjeta"; no conviertas la lista entera en región viva.
- Estado vacío útil, sin celebraciones.

**Terminal de Captura y Bitácora.**
- Un único campo arriba, con `<label>` (puede ser solo para lectores) y borde `fg-muted`: `line` no alcanza 3:1 como límite de control.
- Bitácora: `<ol role="log">` en mono, hora en cada línea, desde `execution_logs` (Realtime). Orden (más reciente arriba o abajo): **[validar con vektor-architect]**.
- `engine_used` nunca se muestra crudo ni con nombre de modelo: se traduce a Motor Rápido / Motor Analítico o al texto de plantilla (skill `ai-router-zero-cost`). Si `message` llega como clave de `src/messages/` o como frase: **[validar en WK2-ARC-002]**; en ningún caso añadas jerga prohibida.

## 6. Estética: permitido y prohibido

- Sí: superficies planas, bordes de 1 px, etiquetas de estado en mono, medidores segmentados, transiciones ≤ 150 ms.
- No: gradientes (`bg-linear-*`, `bg-radial`, `bg-conic`, `bg-gradient-*`), brillos (`shadow-[...]`, `drop-shadow`, `text-shadow`, `blur`), colores neón, confeti, medallas, rachas, puntos, niveles, mensajes de felicitación.
- Movimiento: toda animación dentro de `motion-safe:` (o anulada con `motion-reduce:`). Nada parpadea más de 3 veces por segundo; un cursor parpadeante se detiene antes de 5 s. LOCKDOWN no destella.

## 7. Audio diegético

- Solo síntesis con Web Audio API (`OscillatorNode` o búfer de ruido) con envolvente de 20-80 ms. Ningún archivo de audio en el repo.
- `AudioContext` creado o reanudado únicamente dentro de un manejador de gesto. Crearlo al cargar el módulo produce en Chrome el aviso "The AudioContext was not allowed to start", que hace fallar QA.
- Silencio por defecto hasta el primer gesto, aunque `sound_enabled` sea `true`. Sonidos no provocados por gesto (tarjeta nueva por Realtime) suenan solo si el contexto ya está en marcha.
- El interruptor de la barra silencia al instante (ganancia maestra a 0 en `currentTime`), y luego persiste `users.sound_enabled` (columna que el navegador sí puede modificar). En el Demo, preferencia solo en memoria.
- `prefers-reduced-motion` gobierna animaciones, no audio. Detalle y catálogo en [references/audio.md](references/audio.md).

## 8. LOCKDOWN

- Botón rojo en la barra, siempre visible y alcanzable por teclado. Activarlo escribe `users.lockdown_active = true` y cambia el estado global a LOCKDOWN.
- Con LOCKDOWN las tarjetas se congelan (WK1-HUD-003): APROBAR, EDITAR y ABORTAR con `disabled` real (no solo estilo) y un texto en cada tarjeta que diga por qué; se anuncia el cambio en `role="status"`. APROBAR deshabilitado es obligatorio (constitución, regla 2; WK2-HUD-005). Ojo: `resolve_approval` sí admite `abort` y `edit` en LOCKDOWN; si ABORTAR debe seguir disponible en la consola real: **[validar con vektor-architect]**.
- Regla 2: con LOCKDOWN no se ejecuta ni se programa nada. Deshabilita también el envío de la Terminal de Captura y el paso de un protocolo a ON, con el motivo escrito. Si apagar (OFF) sigue permitido: **[validar con vektor-architect]**.
- El servidor ya rechaza por su cuenta: `consume_operation` → `LOCKDOWN`, `resolve_approval('approve')` → `LOCKDOWN`, `claim_approved_action` → ninguna fila.
- Reversible por el usuario desde el mismo control (escribe `lockdown_active = false`). Si la desactivación pide confirmación: **[validar]**.
- La interfaz solo refleja: nunca confíes en el botón deshabilitado como única barrera.

## 9. Texto visible

- Todo texto sale de `src/messages/es` y `src/messages/en`, con las mismas claves. Incluye `aria-label`, `title`, `placeholder`, `alt`, textos de estado vacío, errores y el contenido de las tarjetas del Demo.
- `react/jsx-no-literals` cubre el texto entre etiquetas; si también cubre atributos depende de su configuración **[validar en `eslint.config.mjs`]**. Por eso la comprobación 9 de la sección 12.
- Vocabulario oficial (constitución, sección 4): Protocolos, Cola de Autorización, Energía Operativa, Vincular cuenta, LOCKDOWN, OPERATIVO · ESPERA, APROBAR · EDITAR · ABORTAR, Motor Rápido, Motor Analítico.
- Prohibido en cualquier idioma: `API`, `API Key`, `Token`, `Webhook`, `JSON`, `Prompt`, `MCP`, `LLM`, `OAuth`, `Cron`, `Endpoint`. Tampoco `VEKTOR`: la marca visible es Command Wall.
- Las mayúsculas de APROBAR, LOCKDOWN, OPERATIVO, etc. están escritas así en los mensajes. Prohibido `uppercase` (`text-transform`) en el HUD.

## 10. Rendimiento y entrega (10 ms de CPU por petición)

- Las páginas del HUD y del Demo se prerenderizan. Prohibido en `src/app/(hud)/**` y `src/app/demo/**`: `cookies()`, `headers()`, `connection()`, `searchParams` en servidor, `dynamic = "force-dynamic"`, `fetch` de datos en componentes de servidor.
- Datos desde el navegador: Supabase con RLS + Realtime. Cancela suscripciones al desmontar (StrictMode monta dos veces en desarrollo).
- Horas, idioma del navegador y todo lo que dependa del cliente se calcula tras montar; si no, hay avisos de hidratación en consola.
- Evita `style={...}` con valores estáticos: la política de contenido estricta de WK4-HARD-001 puede bloquear estilos en línea **[validar directivas finales]**.
- Comprueba en la salida de `next build` que esas rutas salen estáticas **[validar el símbolo exacto en Next 16]**.

## 11. Modo Demo

- Sin registro y sin red: ninguna importación de Supabase ni `fetch` en `src/app/demo/**`, `src/lib/demo/**`, `src/components/demo/**`. Solo se cargan los recursos estáticos del propio origen.
- 2 tarjetas simuladas (datos en `src/lib/demo/`, textos en mensajes) con APROBAR / EDITAR / ABORTAR funcionando en estado local.
- LOCKDOWN funcional en local: congela las 2 tarjetas y es reversible.
- Botón para pasar al registro con `prefetch={false}`: el prefetch del enlace de Next pide datos al servidor y rompe "sin red".
- Los mismos 4 bloques y los mismos componentes que la consola real.

## 12. Comprobaciones del constructor antes del handoff

Desde la raíz del worktree (sirven en PowerShell, Git Bash, macOS y Linux; `--untracked` incluye los archivos nuevos aún sin commit). Cada una debe salir vacía o con hallazgos justificados en el handoff:

```sh
git grep --untracked -nE "#[0-9a-fA-F]{3,8}([^0-9a-zA-Z]|$)|rgba?\(|hsla?\(|oklch\(" -- src ":(exclude)src/styles/tokens.css"  # 1 colores sueltos
git grep --untracked -nE "(bg|text|border|ring|outline|fill|stroke|shadow|from|via|to|decoration|caret|accent)-\[(#|rgb|hsl|oklch|color)" -- src  # 2 color arbitrario
git grep --untracked -nE -e "-(base|surface|line|fg|fg-muted|alert|critical|operational)/[0-9]" -- src  # 3 opacidad sobre tokens
git grep --untracked -nE "gradient|bg-linear|bg-radial|bg-conic|text-shadow|drop-shadow|shadow-\[|blur" -- src  # 4 neón y brillos
git grep --untracked -nE "fonts\.googleapis|fonts\.gstatic|next/font/google|@import url\(" -- src public  # 5 fuentes de terceros
git grep --untracked -nE "new Audio\(|\.(mp3|wav|ogg|m4a|aac)" -- src public  # 6 archivos de audio
git grep --untracked -nE "confetti|streak|badge|achievement|racha|medalla|insignia|logro" -- src  # 7 gamificación
git grep --untracked -nw "uppercase" -- src  # 8 text-transform
git grep --untracked -nE "(aria-label|title|placeholder|alt)=[^{]" -- src/components src/app  # 9 literales en atributos
git grep --untracked -niw "vektor" -- src public  # 10 nombre en clave
git grep --untracked -nE "cookies\(|headers\(|connection\(|force-dynamic" -- "src/app/(hud)" src/app/demo  # 11 servidor por petición
git grep --untracked -nE "supabase|fetch\(" -- src/app/demo src/lib/demo src/components/demo  # 12 red en el Demo
git grep --untracked -nE "dangerouslySetInnerHTML|select\(.\*.\)" -- src/components src/app src/lib  # 13 HTML crudo y select('*')
```

Además: `tsc --noEmit`, ESLint, guard `--audit`, prueba de paridad de claves ES/EN y la prueba de audio de [references/audio.md](references/audio.md).

## 13. Checklist de QA visual (hud-browser-qa)

Navegador limpio (sin extensiones), anchos 1440, 820 y 390 px. Procedimiento y fragmentos en [references/qa-visual.md](references/qa-visual.md). Cada punto con evidencia:

1. **Fondo**: el estilo calculado de `html` y `body` es `rgb(11, 13, 14)` (= `#0B0D0E`) en los 3 anchos; los bloques usan `base` o `surface`.
2. **4 bloques**: exactamente 4 `[data-hud-block]`. A 1440: barra arriba a todo el ancho, tres columnas y la Cola la más ancha en el centro. A 820 y 390: apilados en una columna. Sin scroll horizontal.
3. **Tipografía**: fuentes servidas desde el propio origen; mono en estados, energía, horas y Bitácora.
4. **Contraste AA**: ningún texto por debajo de 4.5:1 (3:1 si es texto grande) según el fragmento de contraste; cotejar con [references/contraste.md](references/contraste.md).
5. **Teclado**: todo alcanzable con Tab en orden visual, foco visible en cada control, Esc cierra el modal, el enlace de salto lleva a la Cola.
6. **Modo Demo completo**: entra sin registro; 2 tarjetas; APROBAR, EDITAR y ABORTAR responden; cero peticiones de datos y cero peticiones a otros orígenes; botón a registro presente.
7. **LOCKDOWN**: estado global en rojo, botones de las tarjetas deshabilitados, anuncio de estado, y vuelta a OPERATIVO.
8. **Audio**: ningún sonido antes del primer gesto; el interruptor silencia al instante.
9. **Movimiento**: con `prefers-reduced-motion: reduce` emulado no hay animaciones.
10. **Consola**: cero errores y cero avisos tras cargar, recorrer el Demo, alternar LOCKDOWN y el audio.
11. **Manifiesto**: en Application > Manifest sin errores ni avisos de instalabilidad; `name` Command Wall, `display: standalone`, colores `#0B0D0E`. Obligatorio desde WK3-PWA-001; antes, anotar "no aplica".
12. **Capturas**: una por vista y ancho, adjuntas al handoff y guardadas en `docs/qa/<TICKET>/`, sin datos personales (repo público).

Cualquier punto fallido devuelve el ticket con la evidencia; QA no corrige código.
