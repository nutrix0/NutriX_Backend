import type { Queue } from 'bullmq';

/** Hands generation jobs to the worker. The payload is only the ai_jobs id. */
export interface AiJobQueue {
  enqueue(jobId: string): Promise<void>;
}

export const AI_GENERATE_JOB_NAME = 'generate';

export class BullMqAiJobQueue implements AiJobQueue {
  constructor(private readonly queue: Queue) {}

  async enqueue(jobId: string): Promise<void> {
    await this.queue.add(
      AI_GENERATE_JOB_NAME,
      { jobId },
      {
        // The pipeline has its own repair/escalation/fallback; a retry only covers a crash.
        attempts: 2,
        backoff: { type: 'fixed', delay: 15_000 },
        jobId,
        removeOnComplete: { age: 24 * 3600 },
        removeOnFail: { age: 7 * 24 * 3600 },
      },
    );
  }
}
