# Tokens, fuentes y rejilla

Esqueletos de referencia para WK1-HUD-001. Los nombres de token, la variable de breakpoint y `data-hud-block` son contrato del proyecto (QA los usa); los nombres de archivo de fuente son ejemplos hasta que se elija la pareja.

## `src/styles/tokens.css`

Se importa desde `src/app/globals.css` (propiedad de WK1-FND-001) después de `@import "tailwindcss";`. No vuelvas a importar `tailwindcss` aquí.

```css
@theme {
  --color-*: initial; /* sin paleta por defecto: solo existen estos 8 */
  --color-base: #0B0D0E;
  --color-surface: #14171A;
  --color-line: #262B30;
  --color-fg: #E6E8EB;
  --color-fg-muted: #8A949E;
  --color-alert: #D99B26;
  --color-critical: #D9383A;
  --color-operational: #2E9E6B;

  --breakpoint-hud: 56.25rem; /* 900 px: por debajo, bloques apilados */
}

/* inline: la variable de next/font se resuelve en el elemento que la define */
@theme inline {
  --font-sans: var(--font-hud-sans), ui-sans-serif, system-ui, sans-serif;
  --font-mono: var(--font-hud-mono), ui-monospace, monospace;
}

@layer base {
  html,
  body {
    color-scheme: dark;
    background-color: var(--color-base); /* QA mide html y body */
    color: var(--color-fg);
  }
  *, ::before, ::after {
    border-color: var(--color-line); /* Tailwind 4 usa currentColor por defecto */
  }
  :focus-visible {
    outline: 2px solid var(--color-fg);
    outline-offset: 2px;
  }
}
```

- `html` y `body` deben acabar en `#0B0D0E`. Si `globals.css` o `layout.tsx` pintan otro fondo en `body`, pide el cambio a WK1-FND-001.
- El color de la barra del navegador (`themeColor` en `viewport` de Next) también es `#0B0D0E`; vive en `layout.tsx` o en el layout de `(hud)` **[validar dónde lo fija WK1-FND-001]**.

## `src/styles/fonts.ts`

```ts
import localFont from "next/font/local";

// Ejemplo con IBM Plex; sustituye por la pareja elegida. Solo pesos usados.
export const hudSans = localFont({
  src: [
    { path: "./fonts/IBMPlexSans-Regular.woff2", weight: "400", style: "normal" },
    { path: "./fonts/IBMPlexSans-SemiBold.woff2", weight: "600", style: "normal" },
    { path: "./fonts/IBMPlexSans-Bold.woff2", weight: "700", style: "normal" },
  ],
  variable: "--font-hud-sans",
  display: "swap",
});

export const hudMono = localFont({
  src: [{ path: "./fonts/IBMPlexMono-Regular.woff2", weight: "400", style: "normal" }],
  variable: "--font-hud-mono",
  display: "swap",
});
```

- Cada llamada a `localFont` se asigna a una constante de módulo; Next lo exige.
- Descarga los `.woff2` del repositorio oficial de la familia en desarrollo, súbelos con su `OFL.txt` y no vuelvas a pedir nada a la red en compilación ni en ejecución.
- Los caracteres del español (`á é í ó ú ñ ü ¿ ¡`) y el punto medio `·` están en Latin-1: un subconjunto "latin" basta; compruébalo con OPERATIVO · ESPERA.

## Rejilla de 4 bloques

```tsx
// src/app/(hud)/consola/page.tsx o un componente de src/components/hud/
// `t` = diccionario de mensajes de WK1-HUD-002 (forma exacta: [validar]).
<div className={`${hudSans.variable} ${hudMono.variable} font-sans min-h-dvh bg-base text-fg`}>
  <a href="#authorization-queue" className="sr-only focus:not-sr-only">{t.hud.skipToQueue}</a>
  <div className="grid grid-cols-1 gap-px bg-line hud:h-dvh hud:grid-cols-[minmax(16rem,1fr)_minmax(0,2fr)_minmax(18rem,1fr)] hud:grid-rows-[auto_minmax(0,1fr)]">
    <header data-hud-block="command-bar" className="bg-base hud:col-span-3">…</header>
    <section data-hud-block="protocol-matrix" aria-labelledby="protocol-matrix-title" className="bg-base hud:overflow-y-auto">…</section>
    <main id="authorization-queue" data-hud-block="authorization-queue" aria-labelledby="authorization-queue-title" className="bg-base hud:overflow-y-auto">…</main>
    <section data-hud-block="capture-terminal" aria-labelledby="capture-terminal-title" className="bg-base hud:overflow-y-auto">…</section>
  </div>
</div>
```

- `gap-px` sobre `bg-line` dibuja los separadores de 1 px sin bordes dobles.
- La columna central (`2fr`) da a la Cola el mayor peso visual. Ajusta las proporciones, no el orden.
- Los valores arbitrarios de rejilla están permitidos; los de color, no.
- Si `hud:overflow-y-auto` crea una zona con scroll sin elementos enfocables dentro, añade `tabIndex={0}` y un nombre accesible.
- Usa `min-h-dvh`/`h-dvh` y no `100vh`: en móvil `vh` incluye la barra del navegador.

## Medidor de Energía Operativa

Ocho elementos fijos, cada uno `bg-alert`, `bg-operational` o `bg-line` según el valor (elige la semántica en WK2-HUD-005). Evita `style={{ width: ... }}`. El texto `n/8 hoy` acompaña siempre al medidor y lleva `font-mono`; el medidor es decorativo (`aria-hidden`) si el texto ya da el valor.
