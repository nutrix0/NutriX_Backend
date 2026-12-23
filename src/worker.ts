import { RedisAiCounterStore } from './ai/counters.js';
import { AI_GENERATE_JOB_NAME, BullMqAiJobQueue } from './ai/generation/job-queue.js';
import { loadEnv } from './config/env.js';
import { buildServices } from './container.js';
import { connectMongo, disconnectMongo } from './core/db/mongo.js';
import { registerShutdown } from './core/lifecycle/shutdown.js';
import { createLogger } from './core/logger.js';
import { createQueue, createWorker, QueueName, queuePrefix } from './core/queue/queues.js';
import { closeRedis, createRedis } from './core/redis/redis.js';
import { RedisLoginThrottle } from './modules/auth/login-throttle.js';
import { RedisEntitlementCache } from './modules/billing/entitlement.service.js';
import { RedisRevocationList } from './modules/auth/revocation.js';
import { EMAIL_JOB_NAME, QueueEmailOutbox } from './modules/email/email.outbox.js';
import { SmtpEmailSender } from './modules/email/email.sender.js';
import type { EmailMessage } from './modules/email/email.templates.js';
import {
  PROGRESS_JOBS,
  REMINDERS_SCHEDULER_ID,
  WEEKLY_REPORTS_SCHEDULER_ID,
} from './modules/progress/progress-jobs.js';
import { ERASURE_JOB_NAME, ERASURE_SCHEDULER_ID } from './modules/privacy/privacy.service.js';
import {
  BILLING_RECONCILE_JOB,
  BILLING_RECONCILE_SCHEDULER_ID,
} from './modules/billing/billing.service.js';
import {
  ADMIN_JOBS,
  ANALYTICS_SCHEDULER_ID,
  BullMqCampaignQueue,
  CAMPAIGN_SCHEDULER_ID,
} from './modules/admin/admin-jobs.js';
import {
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_JOB_NAME,
  HEARTBEAT_SCHEDULER_ID,
  writeHeartbeat,
} from './modules/system/worker-heartbeat.js';

const SERVICE_NAME = 'nutrix-worker';

const env = loadEnv();
const logger = createLogger(env, SERVICE_NAME);

try {
  // Job processors in later phases read and write application data.
  await connectMongo(env, logger, SERVICE_NAME);
} catch (err) {
  logger.fatal({ err }, 'could not connect to mongodb; exiting');
  process.exit(1);
}

const connection = createRedis(env.REDIS_URL, logger, { name: SERVICE_NAME, forQueue: true });
const prefix = queuePrefix(env.REDIS_KEY_PREFIX);

const systemQueue = createQueue(QueueName.system, connection, prefix);
await systemQueue.upsertJobScheduler(
  HEARTBEAT_SCHEDULER_ID,
  { every: HEARTBEAT_INTERVAL_MS },
  { name: HEARTBEAT_JOB_NAME, opts: { attempts: 1, removeOnComplete: true, removeOnFail: 100 } },
);

const systemWorker = createWorker(
  QueueName.system,
  async (job) => {
    switch (job.name) {
      case HEARTBEAT_JOB_NAME:
        return writeHeartbeat(connection, env.REDIS_KEY_PREFIX);
      default:
        throw new Error(`unknown job "${job.name}" on queue ${QueueName.system}`);
    }
  },
  connection,
  prefix,
  { concurrency: 1 },
);

// AI plan generation runs the same application services as the API.
const commands = createRedis(env.REDIS_URL, logger, { name: `${SERVICE_NAME}-commands` });
const emailQueue = createQueue(QueueName.email, connection, prefix);
const aiQueue = createQueue(QueueName.ai, connection, prefix);
const adminQueue = createQueue(QueueName.admin, connection, prefix);
const services = buildServices(env, logger, {
  revocations: new RedisRevocationList(commands, env.REDIS_KEY_PREFIX),
  throttle: new RedisLoginThrottle(commands, env.REDIS_KEY_PREFIX),
  outbox: new QueueEmailOutbox(emailQueue),
  aiCounters: new RedisAiCounterStore(commands),
  aiJobs: new BullMqAiJobQueue(aiQueue),
  entitlementCache: new RedisEntitlementCache(commands),
  campaignJobs: new BullMqCampaignQueue(adminQueue),
});
const aiWorker = createWorker(
  QueueName.ai,
  async (job) => {
    if (job.name !== AI_GENERATE_JOB_NAME)
      throw new Error(`unknown job "${job.name}" on queue ${QueueName.ai}`);
    const { jobId } = job.data as { jobId: string };
    await services.planGeneration.run(jobId);
  },
  connection,
  prefix,
  // Each job makes at most three model calls; keep provider concurrency modest.
  { concurrency: 3, lockDuration: 5 * 60_000 },
);
logger.info(
  { ai: services.ai.configured ? 'enabled' : 'disabled (no ANTHROPIC_API_KEY)' },
  'ai provider',
);

// Progress: reminders and deferred pushes every 15 minutes, weekly reports hourly.
const progressQueue = createQueue(QueueName.progress, connection, prefix);
const once = { attempts: 1, removeOnComplete: true, removeOnFail: 100 };
await progressQueue.upsertJobScheduler(
  REMINDERS_SCHEDULER_ID,
  { pattern: '*/15 * * * *' },
  { name: PROGRESS_JOBS.reminders, opts: once },
);
await progressQueue.upsertJobScheduler(
  WEEKLY_REPORTS_SCHEDULER_ID,
  { pattern: '5 * * * *' },
  { name: PROGRESS_JOBS.weeklyReports, opts: once },
);
const progressWorker = createWorker(
  QueueName.progress,
  async (job) => {
    switch (job.name) {
      case PROGRESS_JOBS.reminders: {
        const reminders = await services.reminders.run();
        const deferred = await services.notifications.flushDeferred();
        logger.info({ jobId: job.id, reminders, deferred }, 'reminders run');
        return;
      }
      case PROGRESS_JOBS.weeklyReports: {
        const result = await services.weeklyReports.run();
        logger.info({ jobId: job.id, ...result }, 'weekly reports run');
        return;
      }
      default:
        throw new Error(`unknown job "${job.name}" on queue ${QueueName.progress}`);
    }
  },
  connection,
  prefix,
  // One run at a time: de-dup keys make overlaps safe, but there's no need for them.
  { concurrency: 1, lockDuration: 10 * 60_000 },
);
logger.info({ push: env.PUSH_ENABLED ? 'expo' : 'disabled' }, 'push delivery');

// Privacy: erase accounts whose deletion grace period is over, daily at 03:30 IST (22:00 UTC).
const privacyQueue = createQueue(QueueName.privacy, connection, prefix);
await privacyQueue.upsertJobScheduler(
  ERASURE_SCHEDULER_ID,
  { pattern: '0 22 * * *' },
  { name: ERASURE_JOB_NAME, opts: { attempts: 3, removeOnComplete: true, removeOnFail: 100 } },
);
const privacyWorker = createWorker(
  QueueName.privacy,
  async (job) => {
    if (job.name !== ERASURE_JOB_NAME)
      throw new Error(`unknown job "${job.name}" on queue ${QueueName.privacy}`);
    // Batches of 100 until nothing is due; each erasure is idempotent, so retries are safe.
    let total = { erased: 0, failed: 0 };
    for (;;) {
      const run = await services.privacy.runErasure(100);
      total = { erased: total.erased + run.erased, failed: total.failed + run.failed };
      if (run.erased === 0 || run.erased + run.failed < 100) break;
    }
    logger.info({ jobId: job.id, ...total }, 'erasure run');
    if (total.failed > 0) throw new Error(`${total.failed} account erasures failed; will retry`);
  },
  connection,
  prefix,
  { concurrency: 1, lockDuration: 30 * 60_000 },
);

// Billing: re-check subscriptions with Razorpay / Google Play every 6 hours (missed webhooks).
const billingQueue = createQueue(QueueName.billing, connection, prefix);
await billingQueue.upsertJobScheduler(
  BILLING_RECONCILE_SCHEDULER_ID,
  { pattern: '20 */6 * * *' },
  { name: BILLING_RECONCILE_JOB, opts: { attempts: 1, removeOnComplete: true, removeOnFail: 100 } },
);
const billingWorker = createWorker(
  QueueName.billing,
  async (job) => {
    if (job.name !== BILLING_RECONCILE_JOB)
      throw new Error(`unknown job "${job.name}" on queue ${QueueName.billing}`);
    const result = await services.billing.reconcile(500);
    logger.info({ jobId: job.id, ...result }, 'billing reconcile run');
  },
  connection,
  prefix,
  { concurrency: 1, lockDuration: 30 * 60_000 },
);

// Admin: analytics roll-up nightly at 00:40 IST (19:10 UTC); campaigns checked every 5 minutes.
await adminQueue.upsertJobScheduler(
  ANALYTICS_SCHEDULER_ID,
  { pattern: '10 19 * * *' },
  { name: ADMIN_JOBS.analytics, opts: { attempts: 3, removeOnComplete: true, removeOnFail: 100 } },
);
await adminQueue.upsertJobScheduler(
  CAMPAIGN_SCHEDULER_ID,
  { pattern: '*/5 * * * *' },
  {
    name: ADMIN_JOBS.campaignTick,
    opts: { attempts: 1, removeOnComplete: true, removeOnFail: 100 },
  },
);
const adminWorker = createWorker(
  QueueName.admin,
  async (job) => {
    switch (job.name) {
      case ADMIN_JOBS.analytics: {
        const days = await services.admin.analytics.nightly();
        logger.info({ jobId: job.id, days }, 'analytics rolled up');
        return;
      }
      case ADMIN_JOBS.campaignTick: {
        const due = await services.admin.campaigns.due();
        for (const id of due) await services.admin.campaigns.send(id);
        if (due.length) logger.info({ jobId: job.id, campaigns: due.length }, 'campaigns sent');
        return;
      }
      case ADMIN_JOBS.campaignSend: {
        const { campaignId } = job.data as { campaignId: string };
        await services.admin.campaigns.send(campaignId);
        return;
      }
      default:
        throw new Error(`unknown job "${job.name}" on queue ${QueueName.admin}`);
    }
  },
  connection,
  prefix,
  // One at a time: campaigns pause between batches, which is the push rate limit.
  { concurrency: 1, lockDuration: 30 * 60_000 },
);

const emailSender = new SmtpEmailSender(env.SMTP_URL, env.EMAIL_FROM);
const emailWorker = createWorker(
  QueueName.email,
  async (job) => {
    if (job.name !== EMAIL_JOB_NAME)
      throw new Error(`unknown job "${job.name}" on queue ${QueueName.email}`);
    const message = job.data as EmailMessage;
    await emailSender.send(message);
    // Never log the recipient or the code.
    logger.info({ jobId: job.id, template: message.template }, 'email sent');
  },
  connection,
  prefix,
  { concurrency: 5 },
);

for (const worker of [
  systemWorker,
  emailWorker,
  aiWorker,
  progressWorker,
  privacyWorker,
  billingWorker,
  adminWorker,
]) {
  worker.on('failed', (job, err) => {
    logger.error({ err, jobId: job?.id, jobName: job?.name, queue: worker.name }, 'job failed');
  });
  // Connection errors repeat on every retry while Redis is down: one line per queue per 10 s.
  let lastErrorAt = 0;
  worker.on('error', (err) => {
    const now = Date.now();
    if (now - lastErrorAt < 10_000) return;
    lastErrorAt = now;
    logger.error({ err, queue: worker.name }, 'worker error');
  });
}

// Write one heartbeat immediately so /readyz reports the worker without waiting 30s.
await writeHeartbeat(connection, env.REDIS_KEY_PREFIX);
logger.info(
  {
    queues: [
      QueueName.system,
      QueueName.email,
      QueueName.ai,
      QueueName.progress,
      QueueName.privacy,
      QueueName.billing,
      QueueName.admin,
    ],
  },
  'worker started',
);

registerShutdown(
  logger,
  [
    {
      name: 'workers',
      run: () =>
        Promise.all([
          systemWorker.close(),
          emailWorker.close(),
          aiWorker.close(),
          progressWorker.close(),
          privacyWorker.close(),
          billingWorker.close(),
          adminWorker.close(),
        ]).then(() => undefined),
    },
    { name: 'smtp', run: () => (emailSender.close(), Promise.resolve()) },
    {
      name: 'queues',
      run: () =>
        Promise.all([
          systemQueue.close(),
          emailQueue.close(),
          aiQueue.close(),
          progressQueue.close(),
          privacyQueue.close(),
          billingQueue.close(),
          adminQueue.close(),
        ]).then(() => undefined),
    },
    {
      name: 'redis',
      run: () => Promise.all([closeRedis(connection), closeRedis(commands)]).then(() => undefined),
    },
    { name: 'mongo', run: disconnectMongo },
  ],
  env.SHUTDOWN_TIMEOUT_MS,
);
