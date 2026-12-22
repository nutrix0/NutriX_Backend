import type { Queue } from 'bullmq';
import type { EmailMessage } from './email.templates.js';

/** Queues emails for the worker to send, so API requests never wait on (or fail with) SMTP. */
export interface EmailOutbox {
  enqueue(message: EmailMessage): Promise<void>;
}

export const EMAIL_JOB_NAME = 'send';

export class QueueEmailOutbox implements EmailOutbox {
  constructor(private readonly queue: Queue) {}

  async enqueue(message: EmailMessage): Promise<void> {
    await this.queue.add(EMAIL_JOB_NAME, message, {
      attempts: 5,
      backoff: { type: 'exponential', delay: 10_000 },
      // Jobs contain one-time codes: don't keep them around after delivery.
      removeOnComplete: true,
      removeOnFail: { age: 3_600 },
    });
  }
}
