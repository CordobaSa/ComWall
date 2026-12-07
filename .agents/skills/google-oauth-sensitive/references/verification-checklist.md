# Checklist del expediente de verificación (`WK4-GOV-001`, cierre en `DOM-001`)

Dueño: `oauth-security-auditor`, que escribe en `docs/google-verification/**`. Cada casilla se cierra con evidencia (enlace, captura o comando) anotada en el expediente. Lo marcado **[validar]** se contrasta con la documentación vigente de Google antes de enviar.

## A. Requisitos previos

- [ ] Dominio propio comprado y en Cloudflare (`DOM-001`). Si `*.workers.dev` sirve como dominio autorizado no está confirmado **[validar]**; no se envía el expediente con él.
- [ ] `APP_URL` de producción apunta al dominio propio; las URI de retorno registradas en Google son solo las de la lista cerrada de producción.
- [ ] Proyecto de Google Cloud de producción distinto del de desarrollo y vista previa.
- [ ] Pantalla de consentimiento: tipo externo, estado «En producción» (no Testing: en Testing las autorizaciones caducan a los 7 días y el máximo es 100 usuarios de prueba).
- [ ] Mientras no haya verificación: asumida la pantalla de advertencia y el tope **vitalicio** de 100 usuarios nuevos.

## B. Search Console (pasos)

1. Añadir una propiedad de tipo dominio para el dominio propio.
2. Crear el registro TXT que indica Search Console en el DNS de Cloudflare.
3. Pulsar «Verificar» y guardar la captura del resultado.
4. Comprobar que la cuenta de Google que verificó el dominio figura como propietaria o editora del proyecto de Google Cloud (requisito de la ayuda de verificación de Google).
5. Añadir el dominio a «Dominios autorizados» en la marca de la pantalla de consentimiento.

## C. Marca y páginas públicas

- [ ] Nombre de la app en la pantalla de consentimiento = «Command Wall», igual que en la página de inicio (nunca «VEKTOR»).
- [ ] Correo de asistencia y contacto del desarrollador atendidos (Google escribe ahí durante la revisión).
- [ ] Logo: subirlo puede exigir verificación de marca adicional **[validar]**.
- [ ] Página de inicio pública en el dominio verificado que describe qué hace la app y **no es solo un inicio de sesión**; enlaza Privacidad y Términos (`WK1-LEG-001`).
- [ ] Política de privacidad en el **mismo dominio**, en ES y EN, enlazada desde la página de inicio y desde la consola.

## D. Contenido de la política de privacidad

- [ ] Qué datos de Google se leen (eventos de calendario y tareas) y para qué protocolo.
- [ ] Declaración de cumplimiento con «Google API Services User Data Policy», **incluido el requisito de uso limitado (Limited Use)**. Redacción habitual en EN: *«Command Wall's use and transfer to any other app of information received from Google will adhere to the Google API Services User Data Policy, including the Limited Use requirements.»* El nombre de la política está en la lista blanca de R1 (E10); evita otras apariciones de la palabra prohibida en el texto **[validar que la variación de redacción es aceptable]**.
- [ ] Los datos de Google **no se usan para entrenar modelos**.
- [ ] Los datos de Google solo salen hacia motores de la cadena privada (sin uso para entrenamiento) y **minimizados**: título, hora y duración; nunca asistentes ni descripciones.
- [ ] Almacenamiento: accesos cifrados (AES-256-GCM); qué se conserva y cuánto.
- [ ] Ninguna escritura en Google sin aprobación expresa en la Cola de Autorización.
- [ ] Cómo retirar el acceso: «Vincular cuenta» → desvincular revoca en Google y borra los datos; borrar la cuenta hace lo mismo con todas.
- [ ] Contacto para ejercer derechos.

## E. Scopes declarados y justificación

- [ ] En «Acceso a datos» figuran exactamente: `calendar.events`, `calendar.readonly`, `tasks`. Ningún scope de Gmail. Captura en el expediente.
- [ ] Coinciden con la constante de `src/server/google/` (búsqueda en el repo adjunta).
- [ ] Por cada scope, qué función lo usa, en qué pantalla se ve y **por qué uno más estrecho no sirve**:

| Scope | Función | Por qué no basta uno más estrecho |
|---|---|---|
| `calendar.events` | Crear y mover eventos aprobados por el usuario (`schedule_architect`, `daily_debrief`) | Un scope de solo lectura no permite escribir. Google ofrece scopes de Calendar más acotados (p. ej. solo calendarios creados por la app o solo eventos propios) **[validar lista vigente]**: explicar por qué no cubren el caso o elevarlo al arquitecto. |
| `calendar.readonly` | Leer la agenda para `morning_briefing` y `daily_debrief` | Riesgo: `calendar.events` ya permite leer eventos, y la revisión puede preguntar por qué hace falta este. Justificarlo con un uso real (p. ej. lista de calendarios o ajustes como la zona horaria) **[validar]** o proponer quitarlo; quitarlo cambia la constitución y requiere aprobación humana. |
| `tasks` | Leer tareas del día y crear tareas aprobadas | La variante de solo lectura no permite crear tareas. |

- La evaluación de seguridad solo aplica a scopes restringidos. Que Calendar y Tasks figuren como sensibles y no restringidos se confirma en la consola al declararlos **[validar en la consola]**.
- Añadir un scope después de verificar obliga a una nueva revisión **[validar]**.

## F. Video de demostración

- [ ] Recorrido en el dominio de producción: página de inicio → registro → «Vincular cuenta».
- [ ] Muestra la **pantalla de consentimiento** completa con los tres scopes; la barra de direcciones muestra el `client_id` **[validar requisito]**; pantalla de consentimiento con el idioma en inglés (requisito de la ayuda de verificación de Google).
- [ ] Muestra el uso de **cada** scope: agenda leída en el resumen matinal; tarjeta aprobada → evento visible en Google Calendar; tareas leídas y una tarea creada tras aprobar.
- [ ] Muestra desvincular.
- [ ] Publicado como enlace no listado en la plataforma que pida Google **[validar]**. La grabación de `WK2-QA-004` sirve de base.
- [ ] Sin datos reales de terceros en pantalla (cuenta de demostración).

## G. Envío y seguimiento

- [ ] Envío desde la pantalla de consentimiento; fecha anotada. La verificación es gratuita; el plazo no está publicado en la ayuda de Google **[validar]**: reserva margen antes del lanzamiento.
- [ ] Respuestas a Google archivadas en `docs/google-verification/` sin datos personales ni valores secretos (el repo es público).
- [ ] Tras la aprobación: retirar el aviso de Beta limitada a 100 usuarios en legales y mensajes.
