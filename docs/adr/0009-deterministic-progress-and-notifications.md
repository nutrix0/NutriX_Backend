# ADR 0009: Deterministic progress analytics, computed streaks, Expo push

- Status: accepted
- Date: 2026-12-30

## Context

Phase 7 adds body metrics, sleep and steps, trends, streaks, badges, weekly and monthly reports,
exports, reminders and an inbox. The owner wants no paid services and no AI for now. Reports must
match hand calculations, must not claim a trend from one weigh-in, and notifications must respect
the user's time zone and quiet hours.

## Decisions

1. **Pure engine, thin services.** `src/engine/progress/` handles:
   - the weight trend, pace and adherence;
   - intake vs target, the heatmap and insights;
   - streaks, badge rules, e1RM series and local-time maths.

   It has no I/O, no `Date.now()` and no randomness. Services gather data and call it. Unit
   tests use hand-calculated fixtures.

2. **Evidence threshold for language.** There is no direction statement below 3 weigh-ins over 7
   days. With 3 weigh-ins it is `low` confidence. With 4 or more a 95 % interval is required to
   exclude zero; otherwise the statement is `no_clear_change`.
3. **Streaks are computed, not counted.** Every request derives them from the logs in the user's
   time zone (`distinct` local dates on indexed fields). Nothing can drift after edits, deletes,
   late offline syncs or time-zone changes. The workout streak allows a make-up day and one
   freeze per Monday week.
4. **Insights are codes.** Insights are `{ code, tone, params }` with en/hi templates. Weekly
   reports store codes and numbers, so the text follows the reader's language and can be
   reworded later. AI narratives can be added on top later without changing stored data.
5. **Expo Push API.** It is free, works for Android and iOS tokens from `expo-notifications`,
   and needs no FCM server key on our side. `EXPO_ACCESS_TOKEN` is optional (enhanced security).
   Delivery sits behind a `PushSender` adapter. Tests inject a fake one and the test environment
   sets `PUSH_ENABLED=false`, so tests never send real pushes.
6. **One delivery path.** `NotificationService.notify` applies the category opt-in, a unique
   de-dup key and quiet hours. Reminders in quiet hours are dropped; event pushes are deferred
   until quiet hours end (and dropped after 24 h).
7. **Bundled OFL fonts for PDFs.** pdfkit with Noto Sans and Noto Sans Devanagari renders shaped
   Hindi, checked by rendering. Latin and Devanagari text is written in runs, because the
   Devanagari font has no Latin letters.

## Consequences

- Report numbers are reproducible from the logs. A stored weekly report keeps the numbers of the
  day it was generated, even if old logs change later.
- Streak reads cost a few indexed `distinct` and aggregate queries per request. Caching can be
  added if the dashboard becomes hot.
- Push receipts are not polled yet. Tokens Expo rejects on the ticket are removed; receipt
  polling is future work.
