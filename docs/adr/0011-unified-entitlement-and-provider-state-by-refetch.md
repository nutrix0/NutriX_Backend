# ADR 0011: One entitlement from every source, provider state by re-fetch

- Status: accepted
- Date: 2027-01-01

## Context

Premium (₹29/month, ₹249/year) is sold on the web through Razorpay Subscriptions and in the
Android app through Google Play Billing; support staff also need to grant it. Webhooks from both
providers can arrive late, twice, out of order, or not at all (a developer laptop has no public
URL). Card and UPI mandates fail and retry. Play requires purchases to be acknowledged within 3
days and one purchase must not unlock several accounts. Payment records must survive account
erasure for accounting, while personal data must not.

## Decisions

1. **One entitlement, computed.** `subscriptions` (both providers) and `entitlement_grants` are
   the facts; `computeEntitlement` is a pure function over them: active and grants rank above
   cancelled-but-paid, which ranks above grace; ties go to the later end. AI quotas, ads and the
   weekly AI analysis read the same `entitlementFor(userId)`, cached 60 s in Redis and invalidated
   on every write.
2. **Webhooks are triggers, not data.** A webhook (signature checked first: raw-body HMAC for
   Razorpay, Pub/Sub OIDC for Play) only says _which_ subscription changed. The state always
   comes from a fresh provider fetch, so order and duplicates do not matter. Deliveries are
   de-duplicated in `billing_events` by provider event id; failed or stuck ones are reprocessed.
3. **Confirmation never depends on webhooks.** Checkout verification fetches immediately; an
   unpaid web checkout is re-checked when the client polls the entitlement; a worker reconciles
   every 6 hours and expires abandoned checkouts after 48 hours.
4. **Grace.** Razorpay `pending`/`halted` keep Premium for 3 days from the failed renewal, then
   `on_hold`. Play's own grace period and account hold are used as reported. A stale `active`
   more than 3 days past its period end counts as expired.
5. **One account per Play purchase.** Purchases carry `obfuscatedAccountId` = HMAC of the user id.
   A token bought for, or already linked to, another account is refused (`PURCHASE_IN_USE`).
   Replaced purchases (`linkedPurchaseToken`) are marked `replaced` and never count.
6. **Play is code-complete behind an interface.** `PlayPublisher` (`subscriptionsv2.get`,
   acknowledge) authenticates with a service-account JWT (jose); without one it is the
   `UnconfiguredPlayPublisher` and both Play endpoints answer 503.
7. **Erasure pseudonymises payments.** Subscriptions and payments keep amounts and dates with
   `userId = null` and a peppered `subjectHash`; tokens, grants, customer links and ad credits are
   deleted. Any live Razorpay mandate is cancelled when deletion is requested (at cycle end) and
   again at erasure (immediately).
8. **Receipts, not invoices.** Until NutriX has a GSTIN, the PDF is a payment receipt that says
   it is not a GST tax invoice.
9. **Ads are non-personalised and minimal.** No interstitials, none on workout, onboarding,
   health, coach, privacy or billing screens, off for Premium, Google test units outside
   production. Rewarded ads are verified (AdMob SSV, ECDSA) but credit nothing while disabled.

## Consequences

- Adding a provider means a mapper to our statuses and a `sync` method; the entitlement logic
  does not change.
- Every webhook costs one provider API call; fine at our volume, and Razorpay and Play quotas are
  generous.
- Play order amounts are list prices, not what Google charged after local pricing and tax.
- Live Razorpay keys are refused outside `NODE_ENV=production`, so a dev machine cannot charge
  real money by accident.
