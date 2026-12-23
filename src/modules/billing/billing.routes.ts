import { Router, type Request, type RequestHandler } from 'express';
import { z } from 'zod';
import { noStore } from '../../core/http/context.js';
import { idempotent } from '../../core/http/idempotency.js';
import { resolveLocale } from '../../core/http/locale.js';
import { validateRequest } from '../../core/http/validate.js';
import type { Logger } from '../../core/logger.js';
import type { LimiterFactory } from '../../core/middleware/limiter-factory.js';
import {
  jsonContent,
  problemResponse,
  secured,
  type ApiRegistry,
} from '../../core/openapi/registry.js';
import { authOf, type AuthGuard } from '../auth/auth.middleware.js';
import { AD_PLACEMENTS, AD_FREE_SCREENS, type AdRewardService, type AdsService } from './ads.js';
import { PAYMENT_STATUSES, BILLING_PROVIDERS } from './billing.models.js';
import { PLAN_IDS } from './billing.plans.js';
import type { BillingService } from './billing.service.js';
import { ENTITLEMENT_STATUSES } from './entitlement.service.js';

// ----- Schemas ------------------------------------------------------------------------------

const Localized = z.object({ en: z.string(), hi: z.string() });

export const TierFeaturesSchema = z
  .object({
    adFree: z.boolean(),
    aiCoachDailyMessages: z.number().int(),
    aiCoachMonthlyMessages: z.number().int().nullable(),
    aiMealPlansPerWeek: z.number().int(),
    aiWorkoutPlansPerWeek: z.number().int(),
    weeklyAiAnalysis: z.boolean(),
  })
  .meta({ id: 'TierFeatures' });

const PlansResponse = z
  .object({
    currency: z.literal('INR'),
    plans: z.array(
      z.object({
        id: z.enum(PLAN_IDS),
        period: z.enum(['monthly', 'yearly']),
        amountPaise: z.number().int().describe('Price in paise, GST included (2900 = ₹29)'),
        currency: z.literal('INR'),
        perMonthPaise: z.number().int(),
        savingsPercent: z.number().int().describe('Compared with paying monthly for a year'),
        name: Localized,
        providers: z.object({
          razorpay: z.object({ available: z.boolean() }),
          play: z.object({
            available: z.boolean(),
            productId: z.string(),
            basePlanId: z.string(),
          }),
        }),
      }),
    ),
    highlightPlanId: z
      .enum(PLAN_IDS)
      .nullable()
      .describe('The plan pricing screens should highlight (staff setting), or null'),
    benefits: z.array(
      Localized.extend({
        key: z.string(),
        available: z
          .boolean()
          .describe('false: part of Premium once the feature is switched on (AI is off)'),
      }),
    ),
    taxNote: Localized,
  })
  .meta({ id: 'BillingPlans' });

export const EntitlementResponse = z
  .object({
    tier: z.enum(['free', 'premium']),
    source: z.enum([...BILLING_PROVIDERS, 'grant']).nullable(),
    status: z.enum(ENTITLEMENT_STATUSES).nullable(),
    planId: z.enum(PLAN_IDS).nullable(),
    currentPeriodEnd: z.string().nullable(),
    cancelAtPeriodEnd: z.boolean(),
    graceUntil: z.string().nullable(),
    features: TierFeaturesSchema,
    playAccountId: z
      .string()
      .describe('Pass as obfuscatedAccountId to the Google Play purchase flow'),
    pendingCheckout: z
      .object({ subscriptionId: z.string(), planId: z.enum(PLAN_IDS) })
      .nullable()
      .describe('A web checkout that has not been paid yet'),
  })
  .meta({
    id: 'Entitlement',
    example: {
      tier: 'premium',
      source: 'razorpay',
      status: 'active',
      planId: 'premium_monthly',
      currentPeriodEnd: '2027-01-23T10:00:00.000Z',
      cancelAtPeriodEnd: false,
      graceUntil: null,
      features: {
        adFree: true,
        aiCoachDailyMessages: 30,
        aiCoachMonthlyMessages: 400,
        aiMealPlansPerWeek: 4,
        aiWorkoutPlansPerWeek: 1,
        weeklyAiAnalysis: true,
      },
      playAccountId: '5f1c…',
      pendingCheckout: null,
    },
  });

const CreateSubscriptionBody = z
  .object({ planId: z.enum(PLAN_IDS) })
  .strict()
  .meta({ id: 'CreateRazorpaySubscription', example: { planId: 'premium_monthly' } });

const CheckoutResponse = z
  .object({
    subscriptionId: z.string().describe('Pass as subscription_id to Razorpay Checkout'),
    keyId: z.string().describe('Razorpay key id (public) for Checkout'),
    name: z.string(),
    description: z.string(),
    prefill: z.object({ email: z.string() }),
    notes: z.record(z.string(), z.string()),
  })
  .meta({ id: 'RazorpayCheckout' });

const VerifyBody = z
  .object({
    razorpay_payment_id: z.string().regex(/^pay_[A-Za-z0-9]{6,40}$/),
    razorpay_subscription_id: z.string().regex(/^sub_[A-Za-z0-9]{6,40}$/),
    razorpay_signature: z.string().regex(/^[0-9a-f]{64}$/i),
  })
  .strict()
  .meta({ id: 'VerifyRazorpayCheckout' });

const CancelBody = z
  .object({ atPeriodEnd: z.boolean().default(true) })
  .strict()
  .meta({ id: 'CancelRazorpaySubscription' });

const PlayPurchaseBody = z
  .object({
    productId: z.string().min(1).max(200),
    purchaseToken: z.string().min(10).max(4_096),
  })
  .strict()
  .meta({ id: 'RegisterPlayPurchase' });

const PaymentSchema = z
  .object({
    id: z.string(),
    provider: z.enum(BILLING_PROVIDERS),
    planId: z.enum(PLAN_IDS),
    amountPaise: z.number().int(),
    refundedPaise: z.number().int(),
    currency: z.string(),
    status: z.enum(PAYMENT_STATUSES),
    method: z.string().nullable(),
    failureReason: z.string().nullable(),
    paidAt: z.string(),
    receiptNumber: z.string().nullable(),
    receiptAvailable: z
      .boolean()
      .describe('NutriX receipts are for web payments; Google Play emails its own'),
  })
  .meta({ id: 'Payment' });

const PaymentsResponse = z.object({ items: z.array(PaymentSchema) }).meta({ id: 'PaymentList' });

const PaymentParams = z.object({ id: z.string().regex(/^[0-9a-f]{24}$/) });

const AdsConfigResponse = z
  .object({
    enabled: z.boolean(),
    reason: z.enum(['premium', 'disabled', 'not_configured']).nullable(),
    provider: z.literal('admob'),
    testMode: z.boolean(),
    nonPersonalizedOnly: z.literal(true),
    placements: z.record(
      z.enum(Object.keys(AD_PLACEMENTS) as [keyof typeof AD_PLACEMENTS]),
      z.object({
        enabled: z.boolean(),
        format: z.enum(['banner', 'native']),
        unitId: z.string().nullable(),
      }),
    ),
    blockedScreens: z.array(z.string()),
    frequency: z.object({
      maxPerScreen: z.number().int(),
      minRefreshSeconds: z.number().int(),
      interstitials: z.literal(false),
    }),
    rewarded: z.object({ enabled: z.boolean(), unitId: z.string().nullable() }),
  })
  .meta({ id: 'AdsConfig' });

const WebhookAck = z
  .object({ status: z.enum(['processed', 'ignored', 'duplicate']) })
  .meta({ id: 'WebhookAck' });

// ----- Router -------------------------------------------------------------------------------

export interface BillingRouterDeps {
  billing: BillingService;
  ads: AdsService;
  rewards: AdRewardService;
  requireAuth: AuthGuard;
  limiter: LimiterFactory;
  logger: Logger;
  idempotency?: RequestHandler;
}

/** The raw request body, kept for webhook signatures (see app.ts). */
export const rawBodyOf = (req: Request): Buffer | undefined =>
  (req as Request & { rawBody?: Buffer }).rawBody;

export function billingRouter(deps: BillingRouterDeps): Router {
  const router = Router();
  const auth = [noStore, deps.requireAuth];
  const idem =
    deps.idempotency ?? idempotent({ userOf: (req) => (req.auth ? req.auth.userId : undefined) });
  const checkoutLimit = deps.limiter('billing-checkout', { limit: 20, windowMs: 3_600_000 });
  const webhookLimit = deps.limiter('billing-webhooks', { limit: 600, windowMs: 60_000 });
  /** Signed-in users get their own answer; anyone else the default. */
  const optionalAuth: RequestHandler = (req, res, next) => {
    if (!req.headers.authorization) {
      next();
      return;
    }
    return deps.requireAuth(req, res, next);
  };

  router.get('/billing/plans', (_req, res) => {
    res.set('Cache-Control', 'public, max-age=300');
    res.json(deps.billing.plans());
  });

  router.get('/billing/entitlement', ...auth, async (req, res) => {
    res.json(await deps.billing.entitlement(authOf(req).userId));
  });

  router.post('/billing/razorpay/subscriptions', ...auth, checkoutLimit, idem, async (req, res) => {
    const { body } = validateRequest(req, { body: CreateSubscriptionBody });
    res
      .status(201)
      .json(await deps.billing.createRazorpaySubscription(authOf(req).userId, body.planId));
  });

  router.post('/billing/razorpay/verify', ...auth, checkoutLimit, async (req, res) => {
    const { body } = validateRequest(req, { body: VerifyBody });
    res.json(await deps.billing.verifyRazorpayCheckout(authOf(req).userId, body));
  });

  router.post('/billing/razorpay/cancel', ...auth, checkoutLimit, async (req, res) => {
    const { body } = validateRequest(req, { body: CancelBody });
    res.json(await deps.billing.cancelRazorpay(authOf(req).userId, body.atPeriodEnd));
  });

  router.post('/billing/play/purchases', ...auth, checkoutLimit, async (req, res) => {
    const { body } = validateRequest(req, { body: PlayPurchaseBody });
    res.json(await deps.billing.registerPlayPurchase(authOf(req).userId, body));
  });

  router.get('/billing/payments', ...auth, async (req, res) => {
    res.json(await deps.billing.listPayments(authOf(req).userId));
  });

  router.get('/billing/payments/:id/receipt.pdf', ...auth, async (req, res) => {
    const { params } = validateRequest(req, { params: PaymentParams });
    const { pdf, filename } = await deps.billing.receiptPdf(
      authOf(req).userId,
      params.id,
      resolveLocale(req),
    );
    res.status(200).type('application/pdf').attachment(filename).send(pdf);
  });

  router.get('/ads/config', noStore, optionalAuth, async (req, res) => {
    res.json(await deps.ads.configFor(req.auth?.userId));
  });

  // ----- Server-to-server callbacks ---------------------------------------------------------
  router.post('/webhooks/razorpay', webhookLimit, async (req, res) => {
    const status = await deps.billing.handleRazorpayWebhook(
      rawBodyOf(req),
      req.get('x-razorpay-signature'),
      req.get('x-razorpay-event-id'),
    );
    res.json({ status });
  });

  router.post('/webhooks/play-rtdn', webhookLimit, async (req, res) => {
    const status = await deps.billing.handlePlayNotification(
      req.get('authorization'),
      (req.body ?? {}) as Parameters<BillingService['handlePlayNotification']>[1],
    );
    res.json({ status });
  });

  router.get('/webhooks/admob-ssv', webhookLimit, async (req, res) => {
    const raw = req.originalUrl.split('?')[1] ?? '';
    try {
      const status = await deps.rewards.handleCallback(raw);
      res.json({ status });
    } catch (err) {
      deps.logger.warn({ err: (err as Error).message }, 'admob ssv rejected');
      res.status(400).json({ status: 'rejected' });
    }
  });

  return router;
}

export function registerBillingOpenApi(registry: ApiRegistry): void {
  const tags = ['Billing'];
  const unauthorized = problemResponse('Not signed in');
  const unavailable = problemResponse('SERVICE_UNAVAILABLE: this payment method is not configured');
  const provider = problemResponse('PAYMENT_PROVIDER_ERROR: the store could not be reached');

  registry.registerPath({
    method: 'get',
    path: '/v1/billing/plans',
    tags,
    summary: 'Premium plans and prices (public)',
    description:
      'Prices are in paise and include GST. `providers.*.available` says which stores can sell on this server right now. Benefits marked `available: false` arrive when the feature is switched on.',
    responses: { 200: { description: 'Plans', ...jsonContent(PlansResponse) } },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/billing/entitlement',
    tags,
    security: secured,
    summary: 'Your plan: free or Premium, from which store, until when',
    description:
      'Combines web (Razorpay), Google Play and staff grants; the highest active one wins. `status` is shown even on the free tier (e.g. `on_hold` after failed renewals) so the app can say what to fix.',
    responses: {
      200: { description: 'Entitlement', ...jsonContent(EntitlementResponse) },
      401: unauthorized,
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/v1/billing/razorpay/subscriptions',
    tags,
    security: secured,
    summary: 'Start a web subscription (Razorpay Checkout)',
    description:
      'Returns what Razorpay Checkout needs (`subscription_id`, `key`). An unpaid checkout from the last day for the same plan is reused. Requires `Idempotency-Key`.',
    request: {
      headers: z.object({ 'idempotency-key': z.string() }),
      body: { required: true, ...jsonContent(CreateSubscriptionBody) },
    },
    responses: {
      201: { description: 'Checkout details', ...jsonContent(CheckoutResponse) },
      401: unauthorized,
      409: problemResponse('ALREADY_SUBSCRIBED'),
      502: provider,
      503: unavailable,
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/v1/billing/razorpay/verify',
    tags,
    security: secured,
    summary: 'Confirm a finished checkout (Checkout success handler fields)',
    request: { body: { required: true, ...jsonContent(VerifyBody) } },
    responses: {
      200: { description: 'Entitlement after the payment', ...jsonContent(EntitlementResponse) },
      400: problemResponse('INVALID_SIGNATURE or VALIDATION_FAILED'),
      401: unauthorized,
      404: problemResponse('Not your subscription'),
      502: provider,
      503: unavailable,
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/v1/billing/razorpay/cancel',
    tags,
    security: secured,
    summary: 'Cancel the web subscription (by default at the end of the paid period)',
    request: { body: { required: false, ...jsonContent(CancelBody) } },
    responses: {
      200: { description: 'Entitlement after cancelling', ...jsonContent(EntitlementResponse) },
      401: unauthorized,
      404: problemResponse('No web subscription'),
      502: provider,
      503: unavailable,
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/v1/billing/play/purchases',
    tags,
    security: secured,
    summary: 'Report a Google Play subscription purchase (verified with Google, then acknowledged)',
    description:
      'Send after every successful purchase and on app start for restored purchases. Returns 503 while Google Play billing is not configured on the server (hide Play purchase then).',
    request: { body: { required: true, ...jsonContent(PlayPurchaseBody) } },
    responses: {
      200: { description: 'Entitlement', ...jsonContent(EntitlementResponse) },
      400: problemResponse('VALIDATION_FAILED: Google Play does not recognise this purchase'),
      401: unauthorized,
      409: problemResponse('PURCHASE_IN_USE: belongs to another NutriX account'),
      502: provider,
      503: unavailable,
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/billing/payments',
    tags,
    security: secured,
    summary: 'Payment history (newest first)',
    responses: {
      200: { description: 'Payments', ...jsonContent(PaymentsResponse) },
      401: unauthorized,
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/billing/payments/{id}/receipt.pdf',
    tags,
    security: secured,
    summary: 'Payment receipt as a PDF (web payments; not a GST tax invoice)',
    request: { params: PaymentParams },
    responses: {
      200: {
        description: 'PDF attachment',
        content: { 'application/pdf': { schema: z.string().meta({ format: 'binary' }) } },
      },
      401: unauthorized,
      404: problemResponse('No receipt for this payment'),
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/ads/config',
    tags: ['Ads'],
    summary: 'Where the app may show ads, and which ad units to use',
    description: `Signed-in Premium users get \`enabled: false\` (reason \`premium\`). Ads are never shown on these screens: ${AD_FREE_SCREENS.join(', ')}. Only non-personalised ads. Optional bearer token.`,
    responses: { 200: { description: 'Ads config', ...jsonContent(AdsConfigResponse) } },
  });
  registry.registerPath({
    method: 'post',
    path: '/v1/webhooks/razorpay',
    tags: ['Webhooks'],
    summary: 'Razorpay webhook (signed with X-Razorpay-Signature)',
    description:
      'Subscription and payment events. De-duplicated by X-Razorpay-Event-Id; state always comes from a fresh fetch, so delivery order does not matter. Non-2xx makes Razorpay retry.',
    responses: {
      200: { description: 'Acknowledged', ...jsonContent(WebhookAck) },
      400: problemResponse('INVALID_SIGNATURE'),
      503: unavailable,
    },
  });
  registry.registerPath({
    method: 'post',
    path: '/v1/webhooks/play-rtdn',
    tags: ['Webhooks'],
    summary: 'Google Play real-time developer notifications (Pub/Sub push, OIDC-authenticated)',
    responses: {
      200: { description: 'Acknowledged', ...jsonContent(WebhookAck) },
      401: problemResponse('Bad push token'),
      503: unavailable,
    },
  });
  registry.registerPath({
    method: 'get',
    path: '/v1/webhooks/admob-ssv',
    tags: ['Webhooks'],
    summary: 'AdMob rewarded-ad server-side verification callback (ECDSA-signed query)',
    description:
      'Rewards are off (`rewarded.enabled: false`) until there is something to spend credits on; verified callbacks are then acknowledged and ignored.',
    responses: {
      200: {
        description: 'Verified',
        ...jsonContent(z.object({ status: z.enum(['credited', 'duplicate', 'ignored']) })),
      },
      400: { description: 'Bad signature' },
    },
  });
}
