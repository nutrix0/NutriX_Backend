import type { Queue } from 'bullmq';

/** BullMQ jobs on the `admin` queue (worker.ts). */
export const ADMIN_JOBS = {
  /** Nightly analytics roll-up (00:40 IST): yesterday and the day before. */
  analytics: 'analytics-rollup',
  /** Every 5 minutes: start scheduled campaigns, resume stalled ones. */
  campaignTick: 'campaign-tick',
  /** Send one campaign, batch by batch. */
  campaignSend: 'campaign-send',
} as const;
export const ANALYTICS_SCHEDULER_ID = 'admin-analytics-nightly';
export const CAMPAIGN_SCHEDULER_ID = 'admin-campaign-tick';

/** API side: hand a campaign to the worker. One job per campaign at a time (job id). */
export class BullMqCampaignQueue {
  constructor(private readonly queue: Queue) {}
  async enqueue(campaignId: string): Promise<void> {
    await this.queue.add(
      ADMIN_JOBS.campaignSend,
      { campaignId },
      { jobId: `campaign-${campaignId}-${Date.now()}`, attempts: 3, removeOnComplete: true },
    );
  }
}
