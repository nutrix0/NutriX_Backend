# Incident response

## Severity

| Sev | Meaning                                                                         | Examples                                                                      | Response                    |
| --- | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | --------------------------- |
| 1   | Personal or health data exposed, or the service is down for most users          | Data leak, DB credentials leaked, `/readyz` failing everywhere, API 5xx > 20% | Page immediately, all hands |
| 2   | A core flow is broken for many users, or a security weakness is being exploited | Sign-in failing, sync failing, payments not activating, admin account misuse  | Page on-call, within 30 min |
| 3   | Degraded or partial                                                             | One endpoint slow, push or email delayed, AI off unexpectedly                 | Next working hours          |
| 4   | Cosmetic or internal                                                            | Admin chart wrong, a translation missing                                      | Backlog                     |

Anything that **might** involve personal data starts as Sev 1 until ruled out: the CERT-In clock
(6 hours) starts when we become aware, not when we are sure.

## Roles

- **Incident lead**: owns the timeline and decisions; not the person fixing.
- **Fixer(s)**: investigate and change things; announce every change in the incident channel.
- **Comms**: status page, in-app maintenance banner (`maintenance` in admin Settings), support
  replies, and (Sev 1 with personal data) the [breach notification](breach-notification.md) work.
- **Scribe**: timestamps every observation and action (UTC and IST). Feeds the report.

One person may hold several roles in a small team, but name them at the start.

## First 15 minutes

1. Open an incident channel/doc; write the time you became aware (UTC + IST) and the reporter.
2. Assign roles; set the severity (raise it freely, lower it only with evidence).
3. Stop the bleeding before diagnosing:
   - Bad deploy → [roll back](deploy-rollback.md).
   - Leaked secret → [rotate it](key-rotation.md) now; revoke sessions if signing keys leaked.
   - Abusive traffic → Cloudflare rate-limit or block rules; `RATE_LIMIT_GLOBAL_PER_MIN`.
   - AI misbehaving or overspending → [AI kill switch](playbooks.md#ai-kill-switch).
   - Admin account misuse → suspend the staff account in the admin dashboard (or set
     `role: 'user'` and delete its `admin_sessions` in Mongo), then rotate its password.
4. **Preserve evidence**: don't delete logs, audit entries or affected records. Export the
   relevant log window and the admin audit log (`GET /v1/admin/audit`, `/audit/verify`).
5. Turn on the maintenance banner if users are affected; update the status page.

## Investigate

- `/readyz` on each instance (mongo, redis, worker heartbeat).
- Logs: filter by `requestId` (returned to clients as `X-Request-Id`), `service`, `level>=50`.
- Admin audit log: who changed what (hash chain shows tampering: `GET /v1/admin/audit/verify`).
- Atlas: metrics, slow query profiler, access logs (who connected from where).
- Queues: BullMQ keys under `<REDIS_KEY_PREFIX>:bull:*` (waiting/failed counts).

## Close

- Confirm recovery with metrics, not hope: 5xx rate, p95, queue lag back to normal for 30 min.
- Remove the maintenance banner; final status page update.
- Within 5 working days: a blameless report (timeline, impact, root cause, what worked, actions
  with owners). Sev 1/2 actions get dates.
- If personal data was involved, the breach notification steps must be complete, and the report
  is kept for the regulators (**Needs counsel**: retention period for incident records).
