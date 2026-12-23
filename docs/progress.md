# Progress, reports and notifications (Phase 7)

Everything here is deterministic. The numbers come from the pure engine in `src/engine/progress/`
(unit-tested against hand calculations) and the services only gather data. No AI is involved, and
weekly narratives are codes with en/hi messages. Push goes through the free Expo Push API.

## What the app logs

| Log          | Key                                      | Limits                                                                                                                                                        |
| ------------ | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Body metrics | `clientId` (ULID)                        | weight 30–300 kg, waist 40–200, chest 50–200, arm 15–70, hip 50–200, thigh 25–120, neck 20–70 cm, body fat 3–70 %, note ≤ 280 chars; at least one measurement |
| Sleep        | `clientId` (ULID), dated by the wake day | 0.5–16 h asleep, quality 1–5; with `bedAt` and `wakeAt`, time asleep ≤ time in bed (≤ 20 h)                                                                   |
| Steps        | (`localDate`, `source`)                  | whole number 0–100 000, one value per day and source                                                                                                          |

`source` is `manual` or `health_connect`. When both exist for a day, steps from `health_connect`
are shown. Weight limits match the onboarding body step (30–300 kg), so a weigh-in can always
become the profile weight.

### Sync

`POST /v1/progress/sync` (bearer + `Idempotency-Key`) accepts
`{ bodyMetrics: [], sleep: [], steps: [] }` with up to 100 entries each. It works like
`/v1/nutrition/sync`:

- **Last write wins.** If the stored copy has a later `clientUpdatedAt`, the entry comes back
  as `stale`. The same content returns `unchanged`. `deleted: true` is a tombstone, so a delete
  made offline syncs too.
- **Per-entry results.** Each entry is `created`, `updated`, `unchanged`, `stale` or `rejected`,
  with field `errors`. One bad entry doesn't fail the batch.
- **Dates.** Timestamps may be at most 730 days old and 36 h in the future. The device's
  `localDate` is kept if it is within a day of the server's date in the user's time zone.
- **Weight feeds targets.** When a batch adds, changes or deletes a weigh-in, the latest
  remaining weigh-in (by `measuredAt`) is copied to the profile. That recomputes targets through
  the profile's change hook. A back-dated weigh-in is history and changes nothing.
  `profileWeightKg` in the response is the profile weight after the sync.
- **Badges.** They are evaluated after this sync, `/v1/nutrition/sync` and
  `/v1/workout-sessions/sync`. `newBadges` lists the codes this sync earned.

Read the logs with `GET /v1/progress/body-metrics|sleep|steps?from&to` (default: the last 90
days; at most 400). Delete with `DELETE /v1/progress/body-metrics/{id}` or `/sleep/{id}`, which
keeps a tombstone. Only the owner can see or delete an entry; anyone else gets 404.

## Trends: no claims from too little data

- **EMA.** The weight trend is a time-aware EMA with a 7-day half-life (`src/engine/trend.ts`),
  using the last weigh-in of each day.
- **Band.** ±1.96 × the RMS scatter of weigh-ins around the EMA, at least ±0.3 kg.
- **Rate.** Least-squares kg per week. With 4 or more weigh-ins it also has a 95 % interval
  (Student's t).
- **Statements.** `insufficient_data` until there are **at least 3 weigh-ins over at least 7
  days**. After that:
  - `stable`: less than 0.1 kg/week of change.
  - `no_clear_change`: the interval spans zero.
  - `losing` or `gaining` otherwise. With exactly 3 weigh-ins, `confidence` is `low`.
- **Pace.** Compared with the planned weekly change from the targets:
  - `on_track`: half to double the planned rate. For maintenance, within ±0.25 kg/week.
  - Otherwise `slower_than_planned` or `faster_than_planned`.
  - `unknown` without a statement.
- **Strength.** e1RM uses the Epley formula on working sets of 1–12 reps, best set per session.
  `changeKg` stays null with a single session.

## Streaks

All streaks are computed from the data in the user's time zone, so they never drift:

| Streak  | A day counts when…                      | Notes                                                                                                                                                                                                  |
| ------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| workout | a scheduled day has a completed session | A miss can be made up on an unscheduled day before the next scheduled day. A miss that isn't made up uses the week's **one freeze** (weeks start Monday); a second miss resets. Today never breaks it. |
| logging | at least one food entry                 | Alive if the last logged day is today or yesterday                                                                                                                                                     |
| water   | water ≥ the target                      | `null` when the water target is hidden (fluid guidance from a doctor)                                                                                                                                  |

Scheduled days come from every plan the user activated. A plan covers its start date until the
next plan starts, or until it was archived. Water uses the **current** target for past days too,
which is documented as a limitation.

## Badges

`content/achievements.json` holds 23 badges (en/hi), each a "metric ≥ threshold" rule. The
metrics are:

- workouts completed;
- personal records (baseline records excluded);
- longest workout, logging and water streaks;
- days with food logged;
- weigh-ins;
- sleep logs;
- best daily steps;
- total volume.

Import them with `npm run content:achievements`. It is idempotent by code, and badges removed
from the file are deactivated, never deleted. Awards are idempotent (unique `userId` + `code`)
and each one goes to the inbox (`achievement_earned`).

`GET /v1/progress/badges` lists every badge with `current`, `threshold`, `progress` (0–1),
`earned` and `earnedAt`.

## Summary and reports

`GET /v1/progress/summary?range=week|month&date=` returns the Monday–Sunday week or the calendar
month containing `date` (default: today). The week view's weight trend looks back 21 extra days
(`weight.windowFrom`).

| Field                                      | Contents                                                                                                                                                                                                   |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `weight`                                   | `points[]` (weight, EMA, band), `latestKg`, `emaKg`, `rateKgPerWeek`, `ci95KgPerWeek`, `statement`, `confidence`, `pace`, `plannedKgPerWeek`, `message`                                                    |
| `intake`                                   | `targets`, `days[]` (kcal, % of target, in range, protein, protein met at ≥ 90 %), `loggedDays`, averages over **logged** days only, days in/above/below range, days protein met. `null` before onboarding |
| `water`                                    | `targetMl`, `days[]` with `met`, `daysLogged`, `daysMet`, `avgMl`                                                                                                                                          |
| `workouts`                                 | `adherence` {scheduled, done (incl. make-ups), extra, pct}, sessions, sets, volume, minutes, `setsPerMuscle` vs `hardSetsPerMuscleTarget`, `e1rm[]` (top 5 exercises)                                      |
| `personalRecords`                          | New records in the range (baselines excluded)                                                                                                                                                              |
| `sleep`, `steps`                           | Nights, average hours and quality; steps per day, average, total                                                                                                                                           |
| `streaks`, `badges`, `heatmap`, `insights` | Current streaks; badges earned in the range; per-day level 0–3 (workout + logged + water met); insight codes with `tone`, `params` and localized `message`                                                 |

Insights need enough data before they speak:

- intake insights need at least 3 logged days;
- water insights need at least 3 days with water logged;
- sleep insights need at least 3 nights;
- weight insights need a trend statement;
- "most days" means more than half.

**Hidden calories.** When screening hides calorie numbers (`display.showCalorieNumbers: false`),
every calorie field is `null`, no calorie insight is produced, the CSV has no `kcal` column and
the PDF leaves calories out. The dashboard follows the nutrition day view's rules.

**Exports** (owner only, 10 an hour per user, `Cache-Control: no-store`):

- `GET /v1/progress/export.csv?from&to`: one row per day, at most 400 days. The columns are
  `date, weight_kg, waist_cm, chest_cm, arm_cm, hip_cm, thigh_cm, neck_cm, body_fat_pct,
food_entries, kcal, protein_g, water_ml, workouts, sets, volume_kg, workout_min, steps,
sleep_hours, sleep_quality`.
- `GET /v1/progress/report.pdf?range&date`: an A4 report in the request language.

**Hindi in the PDF.** The fonts are bundled in `assets/fonts` (Noto Sans and Noto Sans
Devanagari, SIL OFL). pdfkit shapes Devanagari through fontkit, and conjuncts, pre-base matras
and reph were checked by rendering. Noto Sans Devanagari has no Latin letters, so Hindi lines are
written in runs: Latin letters in Noto Sans, everything else in Devanagari. The Docker image
copies `assets/`.

### Weekly analysis

The worker's `progress` queue runs `weekly-reports` hourly at :05. It finds users whose local
time has passed **Monday 06:00** and who have no report for the week that just ended. For each
one it stores the summary in `weekly_reports` (unique `userId` + `weekStart`), creates an inbox
item (`weekly_report_ready`, link `nutrix://progress/weekly/{weekStart}`) and pushes it if the
user opted in.

- **Catch-up.** Missed runs catch up later in the week.
- **No early reports.** There is no report for a week that ended before the account existed,
  or before onboarding is complete.
- **Language.** Reports store codes and numbers, so the text follows the reader's language at
  read time.

Read them with `GET /v1/progress/weekly-reports` (headlines) and `/{weekStart}`.

## Notifications

| Category                | Default            | Reminder time | Sent when                                                               |
| ----------------------- | ------------------ | ------------- | ----------------------------------------------------------------------- |
| `workout_reminder`      | off                | 07:00         | Today is a scheduled day of the active plan and no session is completed |
| `meal_logging_reminder` | off                | 20:00         | Nothing logged today                                                    |
| `water_reminder`        | off                | 15:00         | Water below the target (never when the target is hidden)                |
| `weekly_report`         | inbox on, push off | —             | Weekly report ready                                                     |
| `achievements`          | inbox on, push off | —             | Badge earned                                                            |
| `coach`                 | inbox on, push off | —             | Reserved for coach events                                               |

- **Opt-in.** Push is opt-in per category (`push: true`) and needs a registered device.
- **Quiet hours.** They default to 22:00–07:00 in the user's time zone and may wrap midnight.
  A reminder inside quiet hours is dropped. Other pushes are **deferred** until quiet hours end,
  and dropped if they are still unsent after 24 h.
- **Reminder job.** `reminders` runs every 15 minutes. Each reminder time falls in exactly one
  run, using the window (run − 15 min, run], with the run time floored to the quarter hour. A
  de-dup key per user, category and local day guarantees at most one of each per day. The same
  job sends deferred pushes.
- **Devices.** `POST /v1/notifications/push-tokens` with `{ token: "ExponentPushToken[…]",
platform }` registers a device. A device that signs in to another account moves to it, and
  each user keeps at most 10 tokens. `DELETE` with `{ token }` unregisters on sign-out. Tokens
  that Expo answers with `DeviceNotRegistered` are deleted.
- **Inbox.**
  - `GET /v1/notifications?cursor&limit` returns `items[]` (`title` and `body` in the request
    language, `link`, `read`), plus `unreadCount` and `nextCursor`.
  - `GET /unread-count`, `POST /{id}/read` and `POST /read-all` cover read state.
  - Items expire after 180 days.
- **Preferences.** `GET/PATCH /v1/notifications/preferences` with
  `{ categories: { <cat>: { enabled, push, time } }, quietHours: { start, end } }`. Times are
  `HH:MM`, and event categories ignore `time`.
- **Delivery.** Expo push messages carry `channelId` = the category and
  `data: { notificationId, category, link }`. Create Android channels with those ids in the app.

## Dashboard

`GET /v1/dashboard/today` gathers the home screen in one call, fetching the parts in parallel:

```jsonc
{
  "date": "2026-12-24", "timezone": "Asia/Kolkata",
  "workout": { "scheduled": true, "title": "Full body A", "estimatedMinutes": 30, "exerciseCount": 6,
               "completed": false, "inProgress": false, "planId": "…", "nextWorkout": { "date": "…", "dayIndex": 1, "title": "…" } }, // null without a plan
  "nutrition": { "display": {…}, "totals": {…}, "kcalRange": {…} | null, "progress": {…}, "entries": 3,
                 "plannedMeals": 4, "plannedMealsLogged": 1 },                     // null before onboarding
  "water": { "ml": 1250, "targetMl": 2400 | null },
  "steps": { "count": 6120, "source": "health_connect" } | null,
  "sleep": { "hours": 7.2, "quality": 4 } | null,
  "streaks": { "workout": {…, "freezesUsedThisWeek": 0}, "logging": {…}, "water": {…} | null },
  "unreadNotifications": 2,
  "pendingCoachProposals": null,   // a number only when AI is configured
  "weeklyReport": { "weekStart": "…", "weekEnd": "…", "generatedAt": "…", "headline": { "code", "tone", "params", "message" } } | null
}
```

## Account deletion

`ProgressLogService`, `ProgressService`, `NotificationService` and `WeeklyReportService` each
have a `deleteForUser(userId)`, which the account-erasure flow (Phase 8) must call.

## Limitations

- **Push receipts.** Expo's second step (receipts) isn't polled yet, so `DeviceNotRegistered`
  is only seen on the ticket.
- **Water streak.** It uses the current water target for past days.
- **Weekly report scan.** The job scans active users in batches each hour. That's fine for
  thousands of users; it needs sharding or a local-time index beyond that.
