# .orchestrator

Maquinaria de desarrollo del Dual-Orquestador (Gemini en Antigravity ↔ Claude Code). No forma parte del producto y no se despliega.

**Estado: esqueleto.** Las carpetas existen; su contenido lo crean los tickets de la Fase 0 de [docs/PLAN_MAESTRO.md](../docs/PLAN_MAESTRO.md).

| Ruta | Qué contendrá | Ticket |
|---|---|---|
| `scripts/` | Scripts en Node puro, sin dependencias: bus, guardrail, compuerta de calidad, despacho, sincronización, bootstrap | F0-004 a F0-010 |
| `scripts/lib/` | Utilidades compartidas (estado en Git, esquemas, rutas) | F0-006 |
| `scripts/__tests__/` | Pruebas con `node:test` | cada ticket |
| `schemas/` | JSON Schema del sobre, el ticket, el tablero y el handoff | F0-006 |
| `templates/` | Prompts de despacho y plantilla de configuración para Antigravity | F0-007, F0-010 |
| `contracts/sql/` · `contracts/api/` | Contratos del arquitecto | WK1-ARC-001 |
| `contracts/tickets/` | Grafo de tickets por semana | WK1-ARC-001 |
| `contracts/security/` | Mapa de datos (`data-map.json`) | WK1-SEC-000 |
| `config.json` · `guard.config.json` | Límites del bus y reglas del guardrail | F0-004, F0-006 |

## Lo que no verás en las ramas de código

`board.json`, `queue/` y `handoffs/` se versionan en la rama `ops/state` y solo los escribe el bus. En tu copia local son una vista de lectura ignorada por Git: no los edites a mano.

`.local/` guarda candados, registros y la identidad de la máquina. Nunca se versiona.
