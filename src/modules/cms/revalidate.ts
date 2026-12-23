import { createHmac } from 'node:crypto';
import type { Logger } from '../../core/logger.js';
import type { ContentType } from './revision.model.js';

export interface RevalidationRequest {
  type: ContentType;
  keys: string[];
  paths: string[];
  version: number;
}

/** Tells the website which pages to regenerate after a publish (fire and forget). */
export interface WebRevalidator {
  notify(request: RevalidationRequest): void;
}

export const NoopRevalidator: WebRevalidator = { notify: () => undefined };

/**
 * POSTs `{type, keys, paths, version}` to the website's revalidate endpoint, signed with
 * HMAC-SHA256 over `${timestamp}.${body}` (headers X-NutriX-Timestamp, X-NutriX-Signature:
 * sha256=<hex>). Retries 3 times with backoff; failures are logged, never thrown (pages also
 * revalidate on their own schedule).
 */
export class HttpWebRevalidator implements WebRevalidator {
  constructor(
    private readonly opts: {
      url: string;
      secret: string;
      logger: Logger;
      fetch?: typeof fetch;
      delaysMs?: readonly number[];
      now?: () => number;
    },
  ) {}

  /** Resolves when delivery finished or gave up (tests await it; callers don't). */
  deliver(request: RevalidationRequest): Promise<boolean> {
    const doFetch = this.opts.fetch ?? fetch;
    const delays = this.opts.delaysMs ?? [0, 1_000, 5_000];
    const body = JSON.stringify(request);
    const attempt = async (i: number): Promise<boolean> => {
      const delay = delays[i] ?? 0;
      if (delay) await new Promise((r) => setTimeout(r, delay).unref());
      const timestamp = String(Math.floor((this.opts.now?.() ?? Date.now()) / 1000));
      const signature = createHmac('sha256', this.opts.secret)
        .update(`${timestamp}.${body}`)
        .digest('hex');
      try {
        const res = await doFetch(this.opts.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-NutriX-Timestamp': timestamp,
            'X-NutriX-Signature': `sha256=${signature}`,
          },
          body,
          signal: AbortSignal.timeout(10_000),
        });
        if (res.ok) return true;
        this.opts.logger.warn({ status: res.status, type: request.type }, 'web revalidate failed');
      } catch (err) {
        this.opts.logger.warn({ err, type: request.type }, 'web revalidate failed');
      }
      return i + 1 < delays.length ? attempt(i + 1) : false;
    };
    return attempt(0);
  }

  notify(request: RevalidationRequest): void {
    void this.deliver(request);
  }
}
