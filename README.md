# Command Wall

Consola web instalable que vive abierta en un monitor secundario, una tablet o una pestaña fija. Conecta tu cuenta de Google, ejecuta protocolos en segundo plano y te pide autorización antes de cualquier acción sensible.

**Estado:** Fase 0 en curso. Hoy el repo contiene la estructura, las reglas del proyecto y el plan; todavía no hay aplicación que ejecutar.

## Por dónde empezar

| Quieres… | Lee |
|---|---|
| Entender qué se construye y en qué orden | [docs/PLAN_MAESTRO.md](docs/PLAN_MAESTRO.md) |
| Conocer las reglas que nadie puede saltarse | [PROJECT_CONSTITUTION.md](PROJECT_CONSTITUTION.md) |
| Saber cómo se coordinan los dos orquestadores | [.orchestrator/README.md](.orchestrator/README.md) |

## Requisitos

- Node 24 (ver `.nvmrc`)
- Git 2.42 o superior (el repo usa objetos SHA-256)

```
git clone https://github.com/CordobaSa/ComWall.git
cd ComWall
npm install
```

El arranque en un comando (`npm run setup:machine`) llega con el ticket F0-010.

## Estructura

```
.agents/        Orquestador Gemini (Antigravity): agentes, hooks y la fuente única de skills
.claude/        Orquestador Claude Code: agentes, ajustes y espejo de skills
.orchestrator/  Bus, guardrail, compuerta de calidad y contratos
docs/           Plan, decisiones, auditorías y runbooks
supabase/       Migraciones y pruebas de la base de datos
src/            Aplicación (Next.js) y Worker
```

## Reglas rápidas

- Nada se escribe en Google Calendar o Tasks sin una autorización registrada.
- Todo texto visible vive en `src/messages/`, en español e inglés.
- Ningún secreto entra al repo: es público.
