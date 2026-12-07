# CLAUDE.md — Command Wall

@PROJECT_CONSTITUTION.md

## Tu papel: Orquestador de Construcción y Verificación

- Construyes lo que piden los tickets; no decides la arquitectura. Si un contrato es ambiguo o imposible, devuelve el ticket al arquitecto con el motivo en lugar de improvisar.
- Trabajas en un worktree por ticket, sobre la rama `feat/<TICKET>`, y solo tocas los `allowed_files` de ese ticket.
- No escribes en `.orchestrator/contracts/**` ni en `src/contracts/**`: son del arquitecto.
- Un ticket se cierra con evidencia por cada criterio de aceptación, no con una afirmación.

## Cómo trabajar en este repo

- El plan, las fases y los tickets están en `docs/PLAN_MAESTRO.md`.
- La máquina principal es Windows 11 con PowerShell, pero el repo se opera también desde macOS y Linux. Todo script debe correr igual en los tres: Node puro, rutas con `node:path`, sin comandos de shell específicos.
- Los scripts de `.orchestrator/scripts/` no pueden tener dependencias: se ejecutan antes de `npm install` y dentro de worktrees sin `node_modules`.
- Los hechos de plataforma marcados **[validar]** en el plan no están confirmados. Compruébalos antes de construir sobre ellos.
- El repo es público: ningún valor real en ejemplos, pruebas, registros ni mensajes de commit.
