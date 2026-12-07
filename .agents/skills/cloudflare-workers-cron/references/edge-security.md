# Seguridad de borde: capas L1 y L2

Detalle de la sección 4.1 del plan para `WK4-HARD-001` y `DOM-001`. Cada punto lleva su forma de verificarlo; un punto sin evidencia no está hecho.

## Punto de partida

En `*.workers.dev` no hay zona: no existen reglas WAF, reglas de límite de peticiones de zona ni Bot Fight Mode. Todo lo de esta lista, salvo la última sección, vive en el código del Worker.

## L1 en `*.workers.dev`

| Seguro | Cómo | Verificación |
|---|---|---|
| HTTPS | Por defecto en `*.workers.dev` [validar el comportamiento ante `http://`] | `curl -I http://<subdominio>.workers.dev/` |
| Turnstile en registro y en la Terminal de Captura | Widget en el navegador; el servidor valida el token contra `https://challenges.cloudflare.com/turnstile/v0/siteverify` antes de hacer nada más, y comprueba `success`, `hostname` y `action` esperados; el token es de un solo uso y vale 300 s (como en el skill `security-audit`, `references/fronteras.md`) | Prueba: petición sin token, con token inventado o reutilizado → rechazada |
| Límite de peticiones propio, por usuario y por IP | Binding de Rate Limiting de Workers si está en el plan gratuito [validar]: clave = `user_id` o `CF-Connecting-IP`; periodo 10 o 60 s; es aproximado y por ubicación (no global). Las operaciones de protocolo ya tienen su límite fuerte en `consume_operation` (8/día, 60 s). El binding va en `wrangler.jsonc`, fuera de los `allowed_files` de `WK4-HARD-001`: pedir la ampliación a `vektor-architect` | Prueba: ráfaga por encima del tope → `429` con mensaje en lenguaje llano |

Trampas:

- El secreto de Turnstile no está en la lista de la sección 2.7: añadirlo exige actualizar 2.7, `.env.example` (solo el nombre) y el mapa de datos (destino `challenges.cloudflare.com`) en el mismo cambio.
- La clave pública del widget lleva `KEY` en el nombre si se llama como en la documentación de Cloudflare; el guardrail (E10) solo admite tres variables públicas con `KEY`. Coordinar con `vektor-architect` la ampliación de la lista blanca en `guard.config.json`; no renombrar la variable para esquivar la regla.
- Nada de contadores en memoria (`Map` global): cada isolate tiene el suyo y se recicla en cualquier momento.

## L2 en el Worker

| Seguro | Cómo | Verificación |
|---|---|---|
| Cabeceras | `Content-Security-Policy` con `frame-ancestors 'none'`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy` restrictiva (`camera=(), microphone=(), geolocation=()`), `X-Content-Type-Options: nosniff` | `curl -I` sobre una página prerenderizada, un recurso estático y una ruta `/api/**` |
| Comprobación de origen | En métodos que modifican datos (`POST`, `PUT`, `PATCH`, `DELETE`): `Origin` debe ser exactamente `new URL(env.APP_URL).origin`; ausente → `403`. Excepción: avisos entrantes (Telegram, pagos), que se autentican por firma o cabecera secreta | Prueba con `Origin` ajeno y sin `Origin` |
| Tamaño máximo de cuerpo | Tope por ruta (la captura de texto necesita pocos KB). Rechaza `Content-Length` excesivo con `413` **y** corta la lectura en flujo al superar el tope, porque una petición fragmentada no trae `Content-Length` | Prueba con cuerpo grande con y sin `Content-Length` |
| Validación | Zod en toda entrada, también en `scheduled` y `email` | Pruebas de entradas inválidas |
| Avisos entrantes | Leer el cuerpo crudo una vez, verificar la firma en tiempo constante (`crypto.subtle.timingSafeEqual` en Workers, sobre resúmenes SHA-256 de ambos valores para igualar longitudes; skill `security-audit`, `references/trampas.md`) y solo después parsear; idempotencia con `dedupe_key` | Firma alterada en un byte, de otra longitud o vacía → rechazo; aviso repetido → sin efecto doble |
| Sesión | Verificada en servidor con Supabase, no decodificando la cookie a mano | Cookie manipulada → `401` |
| Errores | Clave de `src/messages/` en lenguaje llano; sin pila, sin cuerpo de terceros, sin nombres internos | Forzar un fallo de Google o del motor y revisar respuesta y registro |
| CPU | p95 < 10 ms en las rutas principales | Métricas del Worker o Workers Logs [validar la vista], anotado en el handoff |

Trampas:

- **Recursos estáticos sin Worker.** Con el binding `assets`, un archivo estático se sirve sin ejecutar el Worker, así que un envoltorio de `fetch` no le pone cabeceras. Usa un archivo `_headers` en el directorio de assets [validar soporte con OpenNext] o comprueba cómo sirve OpenNext las páginas prerenderizadas [validar]. Ojo: `public/` no está en los `allowed_files` de `WK4-HARD-001` (solo `src/worker/**`, `src/server/**`, `next.config.ts`); si hace falta `public/_headers`, pide la ampliación a `vektor-architect`.
- **CSP sin scripts en línea frente a Next.js.** Next inserta scripts en línea para la hidratación. Una CSP con `nonce` obliga a renderizar en cada petición: rompe la prerenderización y dispara la CPU. Opciones a evaluar en `WK4-HARD-001` y registrar en ADR: hashes calculados al compilar para las páginas prerenderizadas, la integridad de subrecursos experimental de Next, o `nonce` solo en rutas que ya son dinámicas [validar cada opción con Next 16].
- El envoltorio de cabeceras crea `new Response(res.body, res)` y modifica `headers`; no leas ni copies el cuerpo.

Forma del envoltorio en `src/worker/index.ts`:

```ts
const SECURITY_HEADERS: Record<string, string> = {
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Content-Type-Options": "nosniff",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  // "Content-Security-Policy": decided in WK4-HARD-001 (see trap above)
};

async function fetchWithHeaders(request: Request, env: CloudflareEnv, ctx: ExecutionContext) {
  const res = await handler.fetch(request, env, ctx);
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) out.headers.set(k, v);
  return out;
}
```

## Con dominio propio (DOM-001)

| Seguro | Nota |
|---|---|
| Dominio en Cloudflare con DNSSEC | Activar en el panel y publicar el registro DS en el registrador |
| HSTS | Empezar con `max-age` bajo; `preload` solo cuando todo subdominio sirva HTTPS |
| Reglas WAF gestionadas | [validar qué conjunto incluye el plan gratuito] |
| Regla de límite de peticiones de zona | [validar cuántas reglas y qué periodos permite el plan gratuito] |
| Bot Fight Mode | Puede bloquear avisos entrantes de Telegram o del proveedor de pagos y no siempre admite excepciones en el plan gratuito [validar]: probar cada aviso entrante tras activarlo |
| `workers_dev: false` en producción | Si queda activo, `*.workers.dev` es una puerta trasera que salta todas las reglas de zona |
| `APP_URL` | Cambiar solo la variable; direcciones de retorno de Google y de Supabase Auth actualizadas en sus consolas, sin cambios de código |
