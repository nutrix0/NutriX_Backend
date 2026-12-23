/**
 * Creates the NutriX Premium plans in Razorpay (test or live, by the key in .env) if they don't
 * exist yet, and stores their ids in system_config. Safe to run repeatedly.
 *   npm run billing:razorpay:plans
 * Prints plan ids and the mode only, never keys.
 */
import { loadEnv } from '../src/config/env.js';
import { deriveKey } from '../src/core/crypto/keys.js';
import { connectMongo, disconnectMongo } from '../src/core/db/mongo.js';
import { createLogger } from '../src/core/logger.js';
import {
  BillingCounter,
  BillingCustomer,
  BillingEvent,
  EntitlementGrant,
  Payment,
  Subscription,
} from '../src/modules/billing/billing.models.js';
import { BillingService, systemConfigStore } from '../src/modules/billing/billing.service.js';
import {
  EntitlementService,
  MemoryEntitlementCache,
} from '../src/modules/billing/entitlement.service.js';
import { GooglePubSubVerifier, UnconfiguredPlayPublisher } from '../src/modules/billing/play.js';
import { RazorpayHttpClient } from '../src/modules/billing/razorpay.js';
import mongoose from 'mongoose';
import { User } from '../src/modules/users/user.model.js';

/* eslint-disable no-console */
const env = loadEnv();
if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
  console.error('✗ Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in .env first.');
  process.exit(1);
}
const logger = createLogger(env, 'nutrix-billing-setup');
await connectMongo(env, logger, 'nutrix-billing-setup');
try {
  const api = new RazorpayHttpClient({
    keyId: env.RAZORPAY_KEY_ID,
    keySecret: env.RAZORPAY_KEY_SECRET,
  });
  const entitlements = new EntitlementService({
    subscriptions: Subscription,
    grants: EntitlementGrant,
    cache: new MemoryEntitlementCache(),
    prefix: env.REDIS_KEY_PREFIX,
  });
  const billing = new BillingService({
    subscriptions: Subscription,
    payments: Payment,
    events: BillingEvent,
    grants: EntitlementGrant,
    customers: BillingCustomer,
    counters: BillingCounter,
    users: User,
    config: systemConfigStore(() => mongoose.connection.collection('system_config')),
    entitlements,
    razorpay: {
      api,
      keySecret: env.RAZORPAY_KEY_SECRET,
      webhookSecret: env.RAZORPAY_WEBHOOK_SECRET,
      mode: env.RAZORPAY_KEY_ID.startsWith('rzp_live_') ? 'live' : 'test',
    },
    play: new UnconfiguredPlayPublisher(env.GOOGLE_PLAY_PACKAGE_NAME),
    rtdn: new GooglePubSubVerifier(undefined, undefined),
    playAccountKey: deriveKey(env.DATA_ENCRYPTION_MASTER_KEY, 'play-account-id'),
    subjectPepper: deriveKey(env.DATA_ENCRYPTION_MASTER_KEY, 'privacy-subject'),
    aiEnabled: () => false,
    logger,
  });
  const result = await billing.ensureRazorpayPlans();
  console.log(`Razorpay ${result.mode} mode:`);
  for (const [planId, p] of Object.entries(result.plans)) {
    console.log(`  ${planId}: ${p.id} (${p.created ? 'created' : 'already there'})`);
  }
  console.log(`✓ Stored in system_config as billing.razorpay.plans.${result.mode}`);
} catch (err) {
  console.error(`✗ ${(err as Error).message}`);
  process.exitCode = 1;
} finally {
  await disconnectMongo();
}
