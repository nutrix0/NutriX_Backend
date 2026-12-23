# ADR 0006: Deterministic workout plans, live validation and offline sync

- Status: accepted
- Date: 2026-12-24

## Context

Phase 4 needs workout plans for every user, including free-tier users and anyone for whom AI
generation is unavailable or fails. Plans must respect health screening. People train in gyms and
homes with poor connectivity, so logging must work offline and survive retries, reinstalls and
edits from two devices.

## Decisions

1. **The deterministic builder is the baseline, AI is an add-on.**
   - A pure, template-based builder in `src/engine/workout/` produces the starter plan and the
     fallback for AI plans.
   - It reads only the profile, the targets and the screening constraint tags, so it is
     reproducible and testable over every input combination.
2. **One validator for every plan source.**
   - Template, custom and AI plans all pass `validatePlan`.
   - Safety problems are errors and block saving.
   - Fit problems are warnings: they are saved and shown.
3. **Live validation on read.**
   - Plans are stored as written and re-validated against the current profile and health answers whenever they are read.
   - A new injury therefore surfaces immediately without a background job or data migration.
4. **Exercise library cached in memory.**
   - The library is small (hundreds of documents) and read on every plan operation, so the
     published set is cached for 60 seconds per process.
   - Search and filters run in memory; MongoDB indexes cover only lookups and future admin queries.
   - The planned `{status, location, equipment}` index is not possible, because MongoDB cannot
     index two array fields together. It is replaced by `{status, movementPattern}`.
5. **Two layers of idempotency for sync.**
   - A generic `Idempotency-Key` middleware (`src/core/http/idempotency.ts`) stores the first
     successful response for 24 hours in MongoDB (TTL index); a key reused with a different body
     is refused.
   - Sessions are also keyed by a device-generated ULID `clientId`, so a re-upload with a new
     key is a no-op.
   - The device's `clientUpdatedAt` decides conflicts: last writer wins, and older edits are reported as `stale`.
   - MongoDB instead of Redis for the store: it survives Redis restarts and keeps the stored
     response next to the data it describes.
6. **Records are derived, not accumulated.**
   - Personal records are rebuilt from all completed sessions of an exercise whenever one changes.
   - Correctness after edits and deletes matters more than the small extra read, and the per-user, per-exercise volumes are small.
7. **ETags on plans.**
   - Every edit increments `version`. `PATCH` requires `If-Match`: `428` without it, `412` if it is stale.
   - The update is conditional on the version, so concurrent edits from two devices can't silently overwrite each other.

## Consequences

- AI plan generation (Phase 6) plugs into `validatePlan` and falls back to `buildPlan`.
- Exercise content changes take effect within a minute without a deploy.
- The plan document doesn't change when a user's health changes. The validation shown to the
  client does, so it must be taken from `validation` on every read, not cached for a long time.
