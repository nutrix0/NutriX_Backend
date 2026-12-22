# ADR 0001: Standalone backend repository

- Status: Accepted
- Date: 2026-12-22

## Context

The initial plan proposed a single monorepo (pnpm + Turborepo) for the backend, Android app, website and admin, with shared TypeScript packages for API contracts and the fitness calculation engine. The project owner created a dedicated repository for the backend (`nutrix0/NutriX_Backend`).

## Decision

The backend lives in its own repository, deployed and versioned independently.

- **API contract**: Zod schemas in this repo are the source of truth. The OpenAPI 3.1 document (`docs/openapi.json`) is generated from them and committed, and CI fails if it's out of date. Clients (mobile, web, admin) generate typed clients from it (for example with `openapi-typescript`) instead of importing backend code.
- **Fitness engine**: deterministic calculations (BMR/TDEE, targets, safety rules, nutrition totals) live in `src/modules/` here, as pure modules with no I/O. If a client needs the same maths offline, the engine is extracted into a published package then, not before.

## Consequences

- Clients can't import backend types directly, so contract drift is caught by regenerating clients from `openapi.json`.
- Backend CI, releases and access control are independent of the apps.
- Cross-repo changes (new endpoint + app screen) need two PRs, sequenced backend-first.
