# ADR 0005: Deterministic fitness engine, encrypted safety assessment, append-only targets

- Status: accepted
- Date: 2026-12-23

## Context

Calorie, macro and training targets drive every plan, and later the AI coach (Phase 6) must not be able to produce a number outside the safety limits. The rules must be reviewable by clinicians, testable over every possible input, and explainable to users. Health screening results are derived from sensitive health data.

## Decision

1. **A pure engine in `src/engine/`.** No I/O, clock or randomness, enforced by ESLint. Every limit lives in one `LIMITS` object and every screening rule in one `SAFETY_RULES` table. `docs/safety-rules.md` is generated from them, and a test fails if the document is stale, so the reviewed document always matches the running code.
2. **Property-based tests** (fast-check) assert the safety limits across random valid inputs and safety contexts, in addition to worked examples.
3. **Encrypt the assessment.** Constraint tags and matched rules are encrypted with the user's data key. Only `riskLevel` and `requiresClearance` stay in the clear. Plan doc 03 had `constraintTags` in the clear for filtering; per-user filtering can decrypt (the key is cached), and aggregates only need the risk level.
4. **Append-only targets history** keyed by an `inputsHash`. Recompute on every change hook and again on read, adding a row only when the inputs changed. Rows computed with health data are flagged `healthInfluenced` and deleted when health consent is withdrawn.

## Consequences

- Clients and the AI layer can trust targets as the single source of truth, and `POST /v1/targets/preview` is cheap (no model call).
- Changing a number means bumping `ENGINE_VERSION` (or `SAFETY_VERSION`), regenerating the doc and getting it re-reviewed. Old rows keep their version for audit.
- Reading health constraints costs a decryption (cached key, a few microseconds). Exercise filtering in Phase 4 works per user, so this is acceptable.
- Recompute-on-read means `GET /v1/targets/current` does three small reads. Fine at current scale; it can be cached per user if needed.
