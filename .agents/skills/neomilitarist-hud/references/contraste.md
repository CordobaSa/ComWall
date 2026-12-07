# Contraste de la paleta (WCAG 2.x)

Calculado el 2026-12-07 sobre los 8 colores de la sección 3 de la constitución. Si la paleta cambia, recalcula toda la tabla con el fragmento del final.

## Fórmula

1. Cada canal sRGB de 8 bits: `c = C / 255`.
2. Linealizar: `c_lin = c / 12.92` si `c <= 0.04045`; si no, `((c + 0.055) / 1.055) ^ 2.4`. (El texto de WCAG 2.x cita el umbral `0.03928`; con colores de 8 bits ambos dan el mismo resultado, comprobado aquí.)
3. Luminancia relativa: `L = 0.2126 * R_lin + 0.7152 * G_lin + 0.0722 * B_lin`.
4. Razón de contraste: `(L_clara + 0.05) / (L_oscura + 0.05)`.

Umbrales AA:

| Caso | Mínimo | Criterio |
|---|---|---|
| Texto normal | 4.5:1 | 1.4.3 |
| Texto grande: ≥ 24 px normal, o ≥ 18.66 px (14 pt) con peso ≥ 700 | 3:1 | 1.4.3 |
| Límites y estados de controles, iconos con significado, anillo de foco | 3:1 | 1.4.11 |

Los controles deshabilitados están exentos de 1.4.3, pero su motivo debe poder leerse en otro texto que sí cumpla.

## Luminancia de cada token

| Token | Hex | L |
|---|---|---|
| `base` | `#0B0D0E` | 0.00391 |
| `surface` | `#14171A` | 0.00836 |
| `line` | `#262B30` | 0.02353 |
| `fg` | `#E6E8EB` | 0.80534 |
| `fg-muted` | `#8A949E` | 0.29052 |
| `alert` | `#D99B26` | 0.38334 |
| `critical` | `#D9383A` | 0.17886 |
| `operational` | `#2E9E6B` | 0.26096 |

## Texto sobre fondos oscuros

| Texto \ Fondo | `base` | `surface` | `line` (hover o selección) |
|---|---|---|---|
| `fg` | 15.87 AA | 14.66 AA | 11.63 AA |
| `fg-muted` | 6.32 AA | 5.83 AA | 4.63 AA (justo) |
| `alert` | 8.04 AA | 7.43 AA | 5.89 AA |
| `operational` | 5.77 AA | 5.33 AA | **4.23 solo grande** |
| `critical` | **4.25 solo grande** | **3.92 solo grande** | **3.11 solo grande** |

## Texto sobre fondos de color (botones y etiquetas rellenas)

| Texto \ Fondo | `alert` | `critical` | `operational` | `fg-muted` |
|---|---|---|---|---|
| `base` | 8.04 AA | **4.25 solo grande** | 5.77 AA | 6.32 AA |
| `fg` | **1.97 no cumple** | **3.74 solo grande** | **2.75 no cumple** | **2.51 no cumple** |

## Elementos no textuales (1.4.11, mínimo 3:1)

| Elemento \ Fondo | `base` | `surface` |
|---|---|---|
| `line` | **1.36 no cumple** | **1.26 no cumple** |
| `fg-muted` | 6.32 | 5.83 |
| `critical` | 4.25 | 3.92 |
| `alert` | 8.04 | 7.43 |
| `operational` | 5.77 | 5.33 |
| `fg` (anillo de foco) | 15.87 | 14.66 |
| `surface` sobre `base` | 1.08: no distingue una tarjeta por sí solo | — |

## Combinaciones que NO cumplen AA para texto normal y cómo usarlas

| Combinación | Razón | Uso permitido |
|---|---|---|
| `critical` sobre `base` | 4.25 | Texto grande (LOCKDOWN del estado global en ≥ 24 px, o ≥ 18.66 px en negrita), iconos, bordes y el relleno del botón. Nunca texto pequeño. |
| `critical` sobre `surface` | 3.92 | Solo bordes, iconos y texto grande. ABORTAR va con borde `critical` y texto `fg`. |
| `critical` sobre `line` | 3.11 | Solo iconos o texto grande; evita `critical` en filas resaltadas. |
| `base` sobre `critical` | 4.25 | Botón LOCKDOWN relleno solo si su etiqueta es grande (≥ 18.66 px en negrita). Si el botón es compacto: borde `critical` sobre `base` y texto `fg` (15.87). |
| `fg` sobre `critical` | 3.74 | Igual que la anterior: solo etiqueta grande. Prefiere texto `base`. |
| `operational` sobre `line` | 4.23 | OPERATIVO en filas resaltadas solo en texto grande; en tamaño normal úsalo sobre `base` o `surface`. |
| `fg` sobre `alert` | 1.97 | Nunca. APROBAR relleno lleva texto `base` (8.04). |
| `fg` sobre `operational` | 2.75 | Nunca. Etiqueta rellena verde lleva texto `base` (5.77). |
| `fg` sobre `fg-muted` | 2.51 | Nunca. |
| `line` como límite de un control | 1.26-1.36 | Solo separador estructural decorativo. Campos de texto, switches y botones sin relleno usan borde `fg-muted` (≥ 5.83). |

## Reglas que se derivan

- El estado nunca se comunica solo por color (1.4.1): OPERATIVO, ESPERA, LOCKDOWN, ON y OFF van siempre escritos.
- Anillo de foco: `fg`, 2 px, separado 2 px; contrasta ≥ 14:1 con los fondos oscuros. No uses `alert` para el foco: ya significa autorización.
- Una tarjeta se distingue del fondo por su borde de 1 px y su contenido, no por `surface` frente a `base` (1.08).

## Recalcular

```js
const hex = { base: "#0B0D0E", surface: "#14171A", line: "#262B30", fg: "#E6E8EB", "fg-muted": "#8A949E", alert: "#D99B26", critical: "#D9383A", operational: "#2E9E6B" };
const lin = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
const lum = (h) => { const n = parseInt(h.slice(1), 16); return 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255); };
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
for (const f in hex) for (const b in hex) if (f !== b) console.log(`${f} on ${b}: ${ratio(hex[f], hex[b]).toFixed(2)}`);
```
