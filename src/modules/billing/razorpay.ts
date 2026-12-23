import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Razorpay REST client (subscriptions, payments, invoices, refunds, plans) on plain fetch, so
 * there is no SDK to audit. Only the fields NutriX uses are typed. Keys never appear in logs or
 * errors: failures carry the HTTP status and Razorpay's error code/description only.
 */

export interface RazorpaySubscription {
  id: string;
  plan_id: string;
  status:
    | 'created'
    | 'authenticated'
    | 'active'
    | 'pending'
    | 'halted'
    | 'cancelled'
    | 'completed'
    | 'expired'
    | 'paused';
  current_start: number | null;
  current_end: number | null;
  ended_at: number | null;
  start_at: number | null;
  charge_at: number | null;
  paid_count: number;
  has_scheduled_changes?: boolean;
  /** Set when a cancel at cycle end is scheduled. */
  end_at?: number | null;
  notes?: Record<string, string> | unknown[];
  short_url?: string;
}

export interface RazorpayPayment {
  id: string;
  amount: number;
  currency: string;
  status: 'created' | 'authorized' | 'captured' | 'refunded' | 'failed';
  method: string | null;
  amount_refunded: number;
  refund_status: 'null' | 'partial' | 'full' | null;
  invoice_id?: string | null;
  error_description?: string | null;
  created_at: number;
  notes?: Record<string, string> | unknown[];
}

export interface RazorpayInvoice {
  id: string;
  subscription_id: string | null;
  payment_id: string | null;
  status: string;
}

export interface RazorpayPlan {
  id: string;
  period: string;
  interval: number;
  item: { amount: number; currency: string; name: string };
  notes?: Record<string, string> | unknown[];
}

export interface RazorpayRefund {
  id: string;
  payment_id: string;
  amount: number;
  status: string;
}

export interface RazorpayApi {
  readonly keyId: string;
  createSubscription(input: {
    planId: string;
    totalCount: number;
    expireBy: Date;
    notes: Record<string, string>;
  }): Promise<RazorpaySubscription>;
  fetchSubscription(id: string): Promise<RazorpaySubscription>;
  cancelSubscription(id: string, atCycleEnd: boolean): Promise<RazorpaySubscription>;
  fetchPayment(id: string): Promise<RazorpayPayment>;
  listSubscriptionInvoices(subscriptionId: string): Promise<RazorpayInvoice[]>;
  fetchInvoice(id: string): Promise<RazorpayInvoice>;
  refundPayment(
    paymentId: string,
    input: { amountPaise?: number; notes?: Record<string, string> },
  ): Promise<RazorpayRefund>;
  listPlans(): Promise<RazorpayPlan[]>;
  createPlan(input: {
    period: 'monthly' | 'yearly';
    interval: number;
    amountPaise: number;
    name: string;
    description: string;
    notes: Record<string, string>;
  }): Promise<RazorpayPlan>;
}

export class RazorpayError extends Error {
  override readonly name = 'RazorpayError';
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    description: string,
  ) {
    super(`Razorpay ${status}${code ? ` ${code}` : ''}: ${description}`);
  }
}

export class RazorpayHttpClient implements RazorpayApi {
  private readonly auth: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(opts: {
    keyId: string;
    keySecret: string;
    baseUrl?: string;
    fetch?: typeof fetch;
    timeoutMs?: number;
  }) {
    this.keyId = opts.keyId;
    this.auth = `Basic ${Buffer.from(`${opts.keyId}:${opts.keySecret}`).toString('base64')}`;
    this.baseUrl = (opts.baseUrl ?? 'https://api.razorpay.com/v1').replace(/\/+$/, '');
    this.fetchImpl = opts.fetch ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
  }

  readonly keyId: string;

  private async call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: this.auth,
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      // Non-JSON error page.
    }
    if (!res.ok) {
      const err = (json as { error?: { code?: string; description?: string } } | null)?.error;
      throw new RazorpayError(res.status, err?.code, err?.description ?? res.statusText);
    }
    return json as T;
  }

  createSubscription(input: {
    planId: string;
    totalCount: number;
    expireBy: Date;
    notes: Record<string, string>;
  }) {
    return this.call<RazorpaySubscription>('POST', '/subscriptions', {
      plan_id: input.planId,
      total_count: input.totalCount,
      quantity: 1,
      customer_notify: 1,
      expire_by: Math.floor(input.expireBy.getTime() / 1000),
      notes: input.notes,
    });
  }

  fetchSubscription(id: string) {
    return this.call<RazorpaySubscription>('GET', `/subscriptions/${encodeURIComponent(id)}`);
  }

  cancelSubscription(id: string, atCycleEnd: boolean) {
    return this.call<RazorpaySubscription>(
      'POST',
      `/subscriptions/${encodeURIComponent(id)}/cancel`,
      { cancel_at_cycle_end: atCycleEnd ? 1 : 0 },
    );
  }

  fetchPayment(id: string) {
    return this.call<RazorpayPayment>('GET', `/payments/${encodeURIComponent(id)}`);
  }

  async listSubscriptionInvoices(subscriptionId: string) {
    const res = await this.call<{ items: RazorpayInvoice[] }>(
      'GET',
      `/invoices?subscription_id=${encodeURIComponent(subscriptionId)}&count=100`,
    );
    return res.items;
  }

  fetchInvoice(id: string) {
    return this.call<RazorpayInvoice>('GET', `/invoices/${encodeURIComponent(id)}`);
  }

  refundPayment(
    paymentId: string,
    input: { amountPaise?: number; notes?: Record<string, string> },
  ) {
    return this.call<RazorpayRefund>('POST', `/payments/${encodeURIComponent(paymentId)}/refund`, {
      ...(input.amountPaise === undefined ? {} : { amount: input.amountPaise }),
      ...(input.notes ? { notes: input.notes } : {}),
    });
  }

  async listPlans() {
    const all: RazorpayPlan[] = [];
    for (let skip = 0; ; skip += 100) {
      const page = await this.call<{ items: RazorpayPlan[] }>(
        'GET',
        `/plans?count=100&skip=${skip}`,
      );
      all.push(...page.items);
      if (page.items.length < 100) return all;
    }
  }

  createPlan(input: {
    period: 'monthly' | 'yearly';
    interval: number;
    amountPaise: number;
    name: string;
    description: string;
    notes: Record<string, string>;
  }) {
    return this.call<RazorpayPlan>('POST', '/plans', {
      period: input.period,
      interval: input.interval,
      item: {
        name: input.name,
        amount: input.amountPaise,
        currency: 'INR',
        description: input.description,
      },
      notes: input.notes,
    });
  }
}

const hmacHex = (secret: string, data: string | Buffer) =>
  createHmac('sha256', secret).update(data).digest('hex');

function safeEqualHex(expected: string, given: string): boolean {
  if (!/^[0-9a-f]+$/i.test(given) || given.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(given.toLowerCase(), 'hex'));
}

/** Checkout success handler signature: HMAC-SHA256(payment_id + "|" + subscription_id, key secret). */
export function verifySubscriptionPaymentSignature(input: {
  paymentId: string;
  subscriptionId: string;
  signature: string;
  keySecret: string;
}): boolean {
  return safeEqualHex(
    hmacHex(input.keySecret, `${input.paymentId}|${input.subscriptionId}`),
    input.signature,
  );
}

/** Webhook signature: HMAC-SHA256 of the raw request body with the webhook secret. */
export function verifyWebhookSignature(
  rawBody: Buffer,
  signature: string,
  secret: string,
): boolean {
  return safeEqualHex(hmacHex(secret, rawBody), signature);
}

/** Notes come back as an object, or as an empty array when there are none. */
export function notesOf(entity: {
  notes?: Record<string, string> | unknown[];
}): Record<string, string> {
  return entity.notes && !Array.isArray(entity.notes) ? entity.notes : {};
}
