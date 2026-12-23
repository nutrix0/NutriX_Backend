# Operational playbooks

What happens when a dependency fails, and what to do. Measured behaviour is in
[resilience.md](../resilience.md).

## Redis lost

Redis holds rate-limit counters, the access-token revocation list, login throttles, AI quota
counters, the entitlement cache, the worker heartbeat and the BullMQ queues (email, AI jobs,
reminders, reconcile, analytics). Mongo holds everything users own.

**Symptoms**: `/readyz` reports `redis: down` (instances drop out of the load balancer), worker
logs `redis error` lines at most once per 10 s per client.

**Do**:

1. Check the provider status; restart or fail over the Redis instance.
2. If the data is gone (no persistence or a new instance): nothing users own is lost. Effects:
   rate-limit windows and login throttles reset; the revocation list empties (access tokens that
   were revoked stay usable until they expire, max 15 min); AI quota counters for the day reset
   (the daily budget is also tracked in Mongo `ai_usage`); queued emails and jobs that weren't
   processed are lost. Repeatable jobs (reminders, reconcile, analytics, deletions) are recreated
   when the worker starts.
3. Restart the worker after Redis is back so repeatable jobs are re-registered, then run
   `POST /v1/admin/billing/reconcile` to catch up on payments.
4. Password-reset or verification emails sent during the outage may be lost: users can request
   them again.

## Razorpay webhook replay

Deliveries are de-duplicated by `x-razorpay-event-id` (`billing_events`, kept 90 days), and every
delivery re-fetches the subscription from Razorpay, so replaying is always safe.

- **Missed deliveries** (outage, wrong secret): Razorpay Dashboard → Webhooks → the endpoint →
  failed deliveries → _Resend_. Or run `POST /v1/admin/billing/reconcile` (admin dashboard →
  Billing → Reconcile), which fetches state for active and pending subscriptions; it also runs
  every 6 hours.
- **One user**: Admin → Billing → subscription → _Reconcile_.
- **Signature failures in logs**: check `RAZORPAY_WEBHOOK_SECRET` matches the Dashboard; failures
  are answered 400 and not processed.

## AI kill switch

AI is off unless `ANTHROPIC_API_KEY` is set. With it set:

- **Stop all AI now**: Admin → AI (or Settings) → `ai.killSwitch` = on (needs step-up; audited).
  Every AI feature reports "unavailable" and falls back to the deterministic plans; no calls.
- **Cap spend**: `ai.dailyBudgetUsd` in admin Settings (or `AI_DAILY_BUDGET_USD`); reaching it
  stops calls until midnight UTC.
- **Remove the key**: unset `ANTHROPIC_API_KEY` and deploy (permanent off).
- Check the provider's status page; the client retries with backoff (`AI_MAX_RETRIES`) and times
  out after `AI_TIMEOUT_MS`.

## Email (SMTP) down

Emails go through a BullMQ queue with retries and backoff; sign-in and the app keep working.
Users waiting for a code can request it again once mail flows. If the outage is long, switch the
SMTP provider (`SMTP_URL`) and redeploy the worker.

## Razorpay API down

Checkout answers `502 PAYMENT_PROVIDER_ERROR` (the website shows "try again later"); existing
Premium users are unaffected (entitlements are stored locally). After recovery run reconcile.

## MongoDB primary failover

Atlas elects a new primary in seconds. The driver retries reads and writes once (retryable
writes), and offline syncs are idempotent (`Idempotency-Key` + client ids), so the apps simply
retry. Expect a short burst of 5xx/timeouts; nothing to do unless it lasts more than a minute.

## A user is locked out

Admin → Users → the user: check suspension, sessions and deletion status. Staff can't see or set
passwords; the user resets via email. Lost staff TOTP: another admin re-invites them.
