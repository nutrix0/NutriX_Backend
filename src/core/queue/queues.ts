import { Queue, Worker, type ConnectionOptions, type Processor, type WorkerOptions } from 'bullmq';

/** Every queue the system uses. Add new ones here so names stay unique and greppable. */
export const QueueName = {
  /** Platform housekeeping: worker heartbeat now; cleanup and roll-ups in later phases. */
  system: 'system',
  /** Transactional email (verification and reset codes, security notices). */
  email: 'email',
  /** AI plan generation (meal and workout plans). */
  ai: 'ai',
  /** Progress: reminders and deferred pushes (every 15 min), weekly reports (hourly). */
  progress: 'progress',
  /** Privacy: daily erasure of accounts whose 30-day deletion grace period is over. */
  privacy: 'privacy',
  /** Billing: subscription reconciliation with Razorpay and Google Play (every 6 hours). */
  billing: 'billing',
  /** Admin: nightly analytics roll-up, notification campaigns (scheduler every 5 min). */
  admin: 'admin',
} as const;

export type QueueName = (typeof QueueName)[keyof typeof QueueName];

export function queuePrefix(redisKeyPrefix: string): string {
  return `${redisKeyPrefix}:bull`;
}

export function createQueue(name: QueueName, connection: ConnectionOptions, prefix: string): Queue {
  return new Queue(name, {
    connection,
    prefix,
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: 'exponential', delay: 5_000 },
      removeOnComplete: { age: 24 * 3600, count: 1_000 },
      removeOnFail: { age: 7 * 24 * 3600 },
    },
  });
}

export function createWorker(
  name: QueueName,
  processor: Processor,
  connection: ConnectionOptions,
  prefix: string,
  options: Omit<WorkerOptions, 'connection' | 'prefix'> = {},
): Worker {
  return new Worker(name, processor, { concurrency: 5, ...options, connection, prefix });
}
