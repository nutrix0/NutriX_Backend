import { readFileSync } from 'node:fs';
import { createRemoteJWKSet, importPKCS8, jwtVerify, SignJWT, type JWTVerifyGetKey } from 'jose';

/**
 * Google Play Developer API (subscriptions v2) and Real-time developer notifications (RTDN).
 * The access token comes from a service account via a signed JWT (RFC 7523) with jose, so the
 * large googleapis package isn't needed for three calls.
 */

export type PlaySubscriptionState =
  | 'SUBSCRIPTION_STATE_UNSPECIFIED'
  | 'SUBSCRIPTION_STATE_PENDING'
  | 'SUBSCRIPTION_STATE_ACTIVE'
  | 'SUBSCRIPTION_STATE_PAUSED'
  | 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD'
  | 'SUBSCRIPTION_STATE_ON_HOLD'
  | 'SUBSCRIPTION_STATE_CANCELED'
  | 'SUBSCRIPTION_STATE_EXPIRED'
  | 'SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED';

/** The parts of a SubscriptionPurchaseV2 NutriX uses. */
export interface PlaySubscriptionPurchase {
  subscriptionState: PlaySubscriptionState;
  startTime?: string;
  latestOrderId?: string;
  linkedPurchaseToken?: string;
  acknowledgementState?:
    | 'ACKNOWLEDGEMENT_STATE_UNSPECIFIED'
    | 'ACKNOWLEDGEMENT_STATE_PENDING'
    | 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED';
  externalAccountIdentifiers?: { obfuscatedExternalAccountId?: string };
  testPurchase?: Record<string, never>;
  lineItems?: {
    productId: string;
    expiryTime?: string;
    autoRenewingPlan?: { autoRenewEnabled?: boolean };
    offerDetails?: { basePlanId?: string; offerId?: string };
    latestSuccessfulOrderId?: string;
  }[];
}

export interface PlayPublisher {
  readonly configured: boolean;
  readonly packageName: string;
  getSubscription(purchaseToken: string): Promise<PlaySubscriptionPurchase>;
  acknowledge(productId: string, purchaseToken: string): Promise<void>;
}

export class PlayApiError extends Error {
  override readonly name = 'PlayApiError';
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(`Google Play ${status}: ${message}`);
  }
}

interface ServiceAccount {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

const SCOPE = 'https://www.googleapis.com/auth/androidpublisher';
const API = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications';

/** Used when no service account is configured: every call says so. */
export class UnconfiguredPlayPublisher implements PlayPublisher {
  readonly configured = false;
  constructor(readonly packageName: string) {}
  getSubscription(): Promise<PlaySubscriptionPurchase> {
    return Promise.reject(new PlayApiError(503, 'Google Play billing is not configured'));
  }
  acknowledge(): Promise<void> {
    return Promise.reject(new PlayApiError(503, 'Google Play billing is not configured'));
  }
}

export class GooglePlayPublisher implements PlayPublisher {
  readonly configured = true;
  private token: { value: string; expiresAt: number } | null = null;
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly account: ServiceAccount,
    readonly packageName: string,
    opts: { fetch?: typeof fetch } = {},
  ) {
    this.fetchImpl = opts.fetch ?? fetch;
  }

  /** Reads the service-account JSON key file (never logged). */
  static fromFile(file: string, packageName: string): GooglePlayPublisher {
    const account = JSON.parse(readFileSync(file, 'utf8')) as ServiceAccount;
    if (!account.client_email || !account.private_key) {
      throw new Error('GOOGLE_PLAY_SERVICE_ACCOUNT_JSON is not a service-account key file');
    }
    return new GooglePlayPublisher(account, packageName);
  }

  private async accessToken(): Promise<string> {
    const now = Date.now();
    if (this.token && this.token.expiresAt - 60_000 > now) return this.token.value;
    const tokenUri = this.account.token_uri ?? 'https://oauth2.googleapis.com/token';
    const key = await importPKCS8(this.account.private_key, 'RS256');
    const assertion = await new SignJWT({ scope: SCOPE })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
      .setIssuer(this.account.client_email)
      .setAudience(tokenUri)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(key);
    const res = await this.fetchImpl(tokenUri, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new PlayApiError(res.status, 'could not get an access token');
    const json = (await res.json()) as { access_token: string; expires_in: number };
    this.token = { value: json.access_token, expiresAt: now + json.expires_in * 1000 };
    return json.access_token;
  }

  private async call<T>(method: 'GET' | 'POST', url: string): Promise<T> {
    const res = await this.fetchImpl(url, {
      method,
      headers: { Authorization: `Bearer ${await this.accessToken()}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    if (!res.ok) {
      let message = res.statusText;
      try {
        message = (JSON.parse(text) as { error?: { message?: string } }).error?.message ?? message;
      } catch {
        // keep statusText
      }
      throw new PlayApiError(res.status, message);
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  getSubscription(purchaseToken: string) {
    return this.call<PlaySubscriptionPurchase>(
      'GET',
      `${API}/${encodeURIComponent(this.packageName)}/purchases/subscriptionsv2/tokens/${encodeURIComponent(purchaseToken)}`,
    );
  }

  async acknowledge(productId: string, purchaseToken: string): Promise<void> {
    await this.call(
      'POST',
      `${API}/${encodeURIComponent(this.packageName)}/purchases/subscriptions/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}:acknowledge`,
    );
  }
}

/** RTDN notification types (SubscriptionNotification.notificationType). */
export const PLAY_NOTIFICATION_TYPES: Record<number, string> = {
  1: 'SUBSCRIPTION_RECOVERED',
  2: 'SUBSCRIPTION_RENEWED',
  3: 'SUBSCRIPTION_CANCELED',
  4: 'SUBSCRIPTION_PURCHASED',
  5: 'SUBSCRIPTION_ON_HOLD',
  6: 'SUBSCRIPTION_IN_GRACE_PERIOD',
  7: 'SUBSCRIPTION_RESTARTED',
  8: 'SUBSCRIPTION_PRICE_CHANGE_CONFIRMED',
  9: 'SUBSCRIPTION_DEFERRED',
  10: 'SUBSCRIPTION_PAUSED',
  11: 'SUBSCRIPTION_PAUSE_SCHEDULE_CHANGED',
  12: 'SUBSCRIPTION_REVOKED',
  13: 'SUBSCRIPTION_EXPIRED',
  19: 'SUBSCRIPTION_PRICE_CHANGE_UPDATED',
  20: 'SUBSCRIPTION_PENDING_PURCHASE_CANCELED',
};

export interface RtdnMessage {
  version?: string;
  packageName: string;
  eventTimeMillis?: string;
  subscriptionNotification?: {
    version?: string;
    notificationType: number;
    purchaseToken: string;
    subscriptionId?: string;
  };
  voidedPurchaseNotification?: {
    purchaseToken: string;
    orderId?: string;
    productType?: number;
    refundType?: number;
  };
  testNotification?: { version?: string };
}

/** Verifies the OIDC token Pub/Sub push attaches (Authorization: Bearer …). */
export interface RtdnVerifier {
  readonly configured: boolean;
  verify(authorization: string | undefined): Promise<void>;
}

export class GooglePubSubVerifier implements RtdnVerifier {
  private readonly keys: JWTVerifyGetKey;

  constructor(
    private readonly audience: string | undefined,
    private readonly serviceAccountEmail: string | undefined,
    keys?: JWTVerifyGetKey,
  ) {
    this.keys = keys ?? createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));
  }

  get configured() {
    return Boolean(this.audience && this.serviceAccountEmail);
  }

  async verify(authorization: string | undefined): Promise<void> {
    const match = /^Bearer\s+(\S+)$/i.exec(authorization ?? '');
    if (!match?.[1] || !this.audience) throw new Error('missing push token');
    const { payload } = await jwtVerify(match[1], this.keys, {
      issuer: ['https://accounts.google.com', 'accounts.google.com'],
      audience: this.audience,
      algorithms: ['RS256'],
    });
    if (payload.email !== this.serviceAccountEmail || payload.email_verified !== true) {
      throw new Error('push token from an unexpected service account');
    }
  }
}
