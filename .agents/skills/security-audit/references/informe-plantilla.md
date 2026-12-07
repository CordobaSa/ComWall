# Plantilla del informe de auditoría

Copia a `docs/audits/<TICKET>.md`. Las sondas van en `docs/audits/<TICKET>/probes/` y se citan por ruta relativa. Español, sin secretos, JWT, correos, identificadores reales ni rutas absolutas.

```markdown
# Auditoría <TICKET> — <título corto>

- Fecha: AAAA-MM-DD
- Auditor: oauth-security-auditor · Pruebas: db-qa-gatekeeper
- Rama y commit auditados: `<rama>` @ `<sha corto>`
- Entorno de pruebas: vista previa
- Dictamen: APTO | BLOQUEADO (n críticos, n altos abiertos)

## 1. Alcance

- Tickets y rutas revisados.
- Fronteras recorridas (1-9) y las que no aplican todavía, con motivo.
- Criterios propios del ticket (copiados del plan) y dónde se responde cada uno.
- Fuera de alcance.

## 2. Mapa revisado

- `data-map.json` versión N.
- Resultado de `validate-data-map.mjs`: verde | rojo (salida resumida) | manual (motivo).
- Diferencias entre mapa, migraciones y base desplegada en vista previa.

## 3. Hallazgos confirmados

### H-01 · <título> · Crítico | Alto | Medio | Bajo

- Archivo: `ruta/archivo.ts:línea` (y función o política SQL).
- Frontera y pregunta: <frontera> · <identidad | autorización | validación | límite | clase | registro>.
- Trampa relacionada: T<n> o "nueva".
- Prueba: `probes/H-01.<ext>` — esperado: … · observado: …
- Impacto: qué dato o acción queda expuesto y para quién.
- Corrección propuesta y ticket asignado: `<TICKET-FIX>` (dueño: <agente>).
- Estado: abierto | corregido en `<sha>`.

## 4. Descartados

| Candidato | Origen (propio, `/security-review`, trampa T<n>) | Motivo del descarte | Prueba |
|---|---|---|---|

## 5. Correcciones y regresiones añadidas

| Hallazgo | Commit | Prueba de regresión (ruta) | Falla antes / pasa después |
|---|---|---|---|

## 6. Estado de las capas

| Capa | Estado | Evidencia o ticket pendiente |
|---|---|---|
| L1 Borde | completa · parcial · pendiente · no aplica todavía | |
| L2 Worker | | |
| L3 Base de datos | | |
| L4 Cifrado | | |
| L5 Autorización humana | | |
| L6 Salida de datos | | |
| L7 Repo y suministro | | |

## 7. Puntos [validar] abiertos

- Hecho de plataforma pendiente de confirmar, con la fuente que lo resolverá.
```
