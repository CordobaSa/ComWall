# Proveedores de motores (estado a diciembre de 2026)

Las cifras y los modelos cambian a menudo; por eso no van en código. Antes de rellenar `AI_FAST_CHAIN` o `AI_PRIVATE_CHAIN`, comprueba en la consola de cada proveedor los modelos vigentes y sus límites. Lo marcado **[validar]** no está confirmado contra documentación oficial y debe comprobarse antes de implementarlo.

## Resumen por cadena

| Proveedor | Cadena rápida (`personal`, `public`) | Cadena privada (`google_user_data`) | Motivo |
|---|---|---|---|
| `groq` | Sí (respaldo ante `429` de Gemini) | **Sí** (único proveedor elegible en la Beta) | No usa los datos para entrenar [validar términos y retención en `WK1-SEC-001`] |
| `gemini` (Flash, capa gratuita) | Sí (primero) | **No** | La página de precios de Google AI Studio declara que en la capa gratuita los datos se usan para mejorar productos; choca con la política de uso limitado de datos de Google [compatibilidad exacta: `WK1-SEC-001`] |
| `gemini` (Pro, Motor Analítico) | Solo con `FEATURE_ANALYTIC_ENGINE=true` | **No** mientras sea capa gratuita | Mismo motivo |
| `anthropic` (Claude, Motor Analítico) | Solo con `FEATURE_ANALYTIC_ENGINE=true` | Por decidir en `WK4-AIR-002` | Ver sección Claude |

Ejemplo de forma de los valores (no es una recomendación fija; los IDs se comprueban el día que se rellenan):

```
AI_FAST_CHAIN=gemini:<flash-vigente>,groq:openai/gpt-oss-20b
AI_PRIVATE_CHAIN=groq:openai/gpt-oss-120b,groq:openai/gpt-oss-20b
```

Dos modelos de Groq en la misma cadena suman cuota diaria, porque los límites son por modelo.

## Groq

- **Interfaz:** compatible con OpenAI. Base `https://api.groq.com/openai/v1`; petición `POST /chat/completions` con `Authorization: Bearer <GROQ_API_KEY>`.
- **Plan gratuito, por modelo (aprox.):** 1.000 peticiones/día (contrastado en el plan maestro, E3); ~30 peticiones/min, ~8.000 tokens/min y ~200.000 tokens/día [validar en la consola de Groq]. El límite que más aprieta es el de tokens por minuto cuando el despachador ejecuta varios protocolos seguidos.
- **Modelos candidatos:** `openai/gpt-oss-20b` y `openai/gpt-oss-120b` [validar que sigan en el plan gratuito el día que se rellena la cadena]. La oferta cambia a menudo.
- **Salida estructurada estricta:** `response_format: { type: "json_schema", json_schema: { name, strict: true, schema } }` [validar qué modelos admiten `strict: true`]. Con salida estructurada no se usan streaming ni herramientas.
- **Esquemas en modo estricto:** todas las propiedades en `required` y `additionalProperties: false` en cada objeto; los campos opcionales se expresan como anulables [validar el subconjunto exacto de JSON Schema admitido].
- **Lectura de la respuesta:** texto en `choices[0].message.content`; `finish_reason` distinto de fin normal (p. ej. corte por longitud) → `empty_output` [validar valores].
- **Cabeceras de límite** (`x-ratelimit-*`, `retry-after`): útiles para registrar, no para esperar [validar nombres].

## Gemini (Google AI Studio)

- **Capa gratuita aproximada para Flash:** ~5 peticiones/min y ~20 peticiones/día por proyecto. Es una lectura de terceros, no oficial; los límites reales del proyecto se consultan en AI Studio [validar la página exacta].
- **Modelos:** los IDs de Flash cambiaron varias veces en 2026 (plan, E3). El ID vigente se comprueba en AI Studio al rellenar la cadena; nunca se copia de un ejemplo.
- **Interfaces:** para la Beta basta `generateContent`: `POST https://generativelanguage.googleapis.com/v1beta/models/<model>:generateContent` [validar ruta, versión y si Google recomienda ya otra interfaz].
- **Clave:** en la cabecera `x-goog-api-key` [validar], nunca como `?key=` en la URL, que acaba en registros.
- **Salida estructurada:** soporta un subconjunto de JSON Schema. Configuración en `generationConfig` con `responseMimeType: "application/json"` y el esquema en `responseSchema` o `responseJsonSchema` [validar nombres exactos de campos y subconjunto admitido antes de implementar].
- **Lectura de la respuesta:** texto en `candidates[0].content.parts[].text`; un `finishReason` de bloqueo o de longitud → `empty_output` [validar].
- **Proyecto:** la clave de producción (`GEMINI_API_KEY`) es de un proyecto distinto al de orquestación (`ORCH_GEMINI_API_KEY`), para no compartir cuota.

## Claude (Anthropic) — Motor Analítico, apagado en la Beta

- **Interfaz:** `POST https://api.anthropic.com/v1/messages` con cabeceras `x-api-key: <ANTHROPIC_API_KEY>`, `anthropic-version` (la versión vigente es `2026-10-21`; las peticiones hechas a mano conservan la versión que envían, así que se fija explícitamente y se confirma al implementar) y `content-type: application/json`.
- **Salida estructurada:** `output_config: { format: { type: "json_schema", schema } }`. El parámetro antiguo `output_format` está obsoleto.
- **Trampas:** con la versión `2026-10-21`, enviar `temperature`, `top_p` o `top_k` devuelve `400`: no se envían. No se usa prefill de asistente. Antes de leer el contenido se comprueba `stop_reason`: `refusal` o `max_tokens` → `empty_output`.
- **Modelos:** Haiku y Sonnet, siempre desde el entorno. Nada de IDs en código.
- **SDK o `fetch`:** Anthropic recomienda su SDK oficial (`@anthropic-ai/sdk`); el proyecto prefiere `fetch` directo por peso y CPU en Workers. La elección se fija y se justifica en `WK4-AIR-002` [validar compatibilidad y tamaño del SDK en Workers].
- **Datos:** según los términos comerciales de Anthropic, los datos de la API no se usan para entrenar por defecto [validar en `WK1-SEC-001` antes de admitir `anthropic` en la lista de proveedores elegibles para la cadena privada].
- **Coste:** no tiene capa gratuita; por eso queda tras `FEATURE_ANALYTIC_ENGINE=false` y sin llamadas reales en la Beta.

## Derivar el esquema del proveedor desde Zod

- Una sola fuente: el esquema Zod de `src/contracts/`. El esquema JSON para cada proveedor se genera desde él (en Zod 4, `z.toJSONSchema` [validar versión instalada]) y se adapta por proveedor en el adaptador.
- Mantén los esquemas planos y compatibles con el subconjunto común: objetos estrictos, `enum` de cadenas, números, cadenas con `maxLength`, arrays con `maxItems`. Evita `oneOf`/`anyOf` complejos, `$ref` recursivos, `pattern` y formatos exóticos: cada proveedor admite un subconjunto distinto.
- La validación con Zod tras la respuesta es obligatoria aunque el proveedor prometa salida estricta.
