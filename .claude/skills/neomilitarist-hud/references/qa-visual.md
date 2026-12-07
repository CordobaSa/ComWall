# QA visual en navegador (hud-browser-qa)

Para WK1-QA-002 y los QA visuales posteriores (WK3-QA-006, WK4-QA-008). QA solo escribe en `docs/qa/**`.

## Preparación

- Navegador basado en Chromium en perfil limpio o ventana privada sin extensiones: las extensiones inyectan avisos en consola que no son del producto.
- Vistas a revisar: `/demo` siempre; `/consola` con una cuenta de prueba cuando exista sesión (desde WK2). Nunca una cuenta personal real.
- Anchos exactos con la barra de dispositivos de DevTools. Altos sugeridos: 1440 × 900, 820 × 1180, 390 × 844.
- Abre la consola con niveles Error y Warning **antes** de cargar la página, y no la limpies durante el recorrido. Ejecuta los fragmentos de abajo después de anotar el resultado de la consola: sus `console.table` son registros, no avisos.

## Fragmentos de consola

### 1. Fondo exacto

```js
[document.documentElement, document.body].map((e) => getComputedStyle(e).backgroundColor);
// Esperado: ["rgb(11, 13, 14)", "rgb(11, 13, 14)"]
```

```js
// Fondo de cada bloque: base rgb(11, 13, 14) o surface rgb(20, 23, 26)
[...document.querySelectorAll("[data-hud-block]")].map((e) => [e.dataset.hudBlock, getComputedStyle(e).backgroundColor]);
```

### 2. Bloques y desbordamiento

```js
(() => {
  const rows = [...document.querySelectorAll("[data-hud-block]")].map((e) => {
    const r = e.getBoundingClientRect();
    return { block: e.dataset.hudBlock, x: Math.round(r.x), y: Math.round(r.y + scrollY), w: Math.round(r.width), h: Math.round(r.height) };
  });
  console.table(rows);
  return { count: rows.length, horizontalScroll: document.documentElement.scrollWidth > innerWidth };
})();
```

Esperado: `count: 4`, `horizontalScroll: false`.

- 1440: `command-bar` con `y` mínimo y `w` ≈ ancho de ventana; los otros tres con la misma `y`, `x` creciente en el orden matriz → cola → terminal, y `authorization-queue` con la mayor `w`.
- 820 y 390: los cuatro con la misma `x`, `y` creciente, `w` ≈ ancho de ventana.

### 3. Contraste del texto renderizado

```js
(() => {
  const lin = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  const lum = (c) => { const [r, g, b] = c.match(/[\d.]+/g).map(Number); return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b); };
  const opaque = (c) => c !== "transparent" && !/rgba\(.*,\s*0\)$/.test(c);
  const bgOf = (el) => { for (let e = el; e; e = e.parentElement) { const c = getComputedStyle(e).backgroundColor; if (opaque(c)) return c; } return "rgb(255, 255, 255)"; };
  const fails = [];
  for (const el of document.querySelectorAll("body *")) {
    if (![...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) continue;
    const s = getComputedStyle(el);
    if (s.display === "none" || s.visibility === "hidden" || el.closest(".sr-only")) continue;
    const bg = bgOf(el), a = lum(s.color), b = lum(bg);
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    const px = parseFloat(s.fontSize), large = px >= 24 || (Number(s.fontWeight) >= 700 && px >= 18.66);
    if (ratio < (large ? 3 : 4.5)) fails.push({ text: el.textContent.trim().slice(0, 40), color: s.color, bg, ratio: ratio.toFixed(2), px, large, disabled: !!el.closest("[disabled],[aria-disabled='true']") });
  }
  console.table(fails);
  return fails.length;
})();
```

Esperado: 0, salvo filas con `disabled: true` (exentas de 1.4.3) cuyo motivo esté escrito en otro texto que sí cumple. Coteja cualquier fallo con `contraste.md`. El fragmento no evalúa texto sobre imágenes ni con transparencia parcial: revísalo a ojo.

### 4. Red en el Modo Demo

```js
performance.getEntriesByType("resource")
  .filter((e) => !e.name.startsWith(location.origin) || ["fetch", "xmlhttprequest", "beacon"].includes(e.initiatorType))
  .map((e) => [e.initiatorType, e.name]);
// Esperado: [] tras recorrer el Demo completo
```

Confirma además en la pestaña Network (filtro WS incluido) que no hay conexiones a Supabase ni a otros orígenes. Las fuentes deben venir del propio origen.

### 5. Teclado y foco

Recorre la página solo con Tab, Shift+Tab, Enter, Espacio y Esc: el primer Tab muestra el enlace de salto a la Cola; el orden sigue el orden visual; cada control muestra el anillo de foco; ningún foco queda atrapado salvo en el modal abierto; Esc cierra el modal y el foco vuelve a su disparador.

### 6. Movimiento reducido y audio

- DevTools > Rendering > Emulate CSS media feature `prefers-reduced-motion: reduce`: repite LOCKDOWN y aprobar; no hay animaciones.
- Carga la página y espera sin tocar nada: ningún sonido y ningún aviso de `AudioContext` en consola. Primer clic: el sonido responde si está activado. Interruptor: silencio inmediato.

## Recorridos obligatorios por ancho

1. Carga en frío.
2. Modo Demo: APROBAR en una tarjeta, EDITAR y ABORTAR en la otra; comprobar que el botón de registro existe.
3. Recarga, activa LOCKDOWN: estado global LOCKDOWN en rojo, botones de las tarjetas deshabilitados (inspecciona el atributo `disabled`), anuncio en la región de estado. Desactiva: vuelve a OPERATIVO y los botones se habilitan.
4. Alterna el interruptor de audio dos veces.
5. Revisa la consola: cero errores y cero avisos acumulados en todo el recorrido.

## Manifiesto (desde WK3-PWA-001)

DevTools > Application > Manifest: sin errores ni avisos en la sección de instalabilidad; `name` y `short_name` sin "VEKTOR"; `display: standalone`; `background_color` y `theme_color` `#0B0D0E`; iconos de 192 y 512 px. Requisitos de instalabilidad vigentes de cada navegador: **[validar en WK3-PWA-001]**. Antes de ese ticket, el punto se anota como "no aplica".

## Evidencia y capturas

Estructura en el repo (público):

```text
docs/qa/<TICKET>/informe.md
docs/qa/<TICKET>/capturas/<vista>-<ancho>[-<estado>].png   p. ej. demo-1440.png, demo-390-lockdown.png
```

- Mínimo por ancho: vista en reposo, Demo con LOCKDOWN activo y consola visible tras el recorrido.
- Sin correos, nombres, eventos reales ni direcciones internas en ninguna captura. Recorta o usa el Demo.
- Adjunta las capturas también al handoff.

Plantilla de `informe.md`:

```markdown
# <TICKET> QA visual

Fecha · navegador y versión · commit evaluado

| # | Punto | 1440 | 820 | 390 | Evidencia |
|---|---|---|---|---|---|
| 1 | Fondo #0B0D0E | OK/FALLO | | | resultado del fragmento 1 |
| 2 | 4 bloques, sin scroll horizontal | | | | captura + fragmento 2 |
| 3 | Tipografía local y mono | | | | |
| 4 | Contraste AA | | | | fragmento 3 |
| 5 | Teclado y foco | | | | |
| 6 | Modo Demo completo y sin red | | | | fragmento 4 |
| 7 | LOCKDOWN | | | | captura |
| 8 | Audio | | | | |
| 9 | Movimiento reducido | | | | |
| 10 | Consola limpia | | | | captura de consola |
| 11 | Manifiesto | | | | o "no aplica" |

## Fallos

Cada uno: pasos para reproducir, resultado esperado, resultado observado, captura.

## Dictamen

APTO / NO APTO.
```
