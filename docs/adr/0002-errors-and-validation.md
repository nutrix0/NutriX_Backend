# ADR 0002: Problem details errors and Zod validation

- Status: Accepted
- Date: 2026-12-22

## Decision

- Every error response is RFC 9457 `application/problem+json` with an extra stable `code` and `requestId`. Clients branch on `code` only.
- Only `AppError` is treated as a client-facing error. Any other thrown value becomes a generic 500 with no internal details, and is logged with the request ID.
- Request input (body, query, params) is validated with Zod at the HTTP edge via `validateRequest()`, which returns typed parsed values. Express 5 makes `req.query` read-only, so values are returned rather than written back.
- Configuration is validated with Zod at process start. Invalid configuration stops the process with a report of paths and messages, never values.
- OpenAPI is generated from the same Zod schemas (`@asteasolutions/zod-to-openapi`, using `.meta({ id })` for components, without patching Zod).

## Consequences

One schema definition gives runtime validation, TypeScript types and documentation. Error handling is uniform, and internal details can't leak through error messages.
