import { verify as verifySignature } from 'node:crypto';
import { Types, type Model } from 'mongoose';
import type { Logger } from '../../core/logger.js';
import type { AdCreditDoc } from './billing.models.js';
import type { EntitlementService } from './entitlement.service.js';

/**
 * Ads (AdMob on Android). Which screens may show an ad is decided here, on the server, so it
 * can change without an app release: never during a workout, onboarding, health questions, the
 * coach, privacy settings or a paywall. Premium users get no ads at all.
 */

/** Google's documented test ad units for Android (safe to use in development). */
export const ADMOB_TEST_UNITS = {
  appId: 'ca-app-pub-3940256099942544~3347511713',
  banner: 'ca-app-pub-3940256099942544/9214589741',
  native: 'ca-app-pub-3940256099942544/2247696110',
  rewarded: 'ca-app-pub-3940256099942544/5224354917',
} as const;

export const AD_PLACEMENTS = {
  today_banner: { format: 'banner', screen: 'today' },
  progress_native: { format: 'native', screen: 'progress' },
  diet_banner: { format: 'banner', screen: 'diet' },
  workout_history_banner: { format: 'banner', screen: 'workout_history' },
} as const;
export type AdPlacement = keyof typeof AD_PLACEMENTS;

/** Screens that never show ads, whatever the placement config says. */
export const AD_FREE_SCREENS = [
  'workout_session',
  'onboarding',
  'health',
  'coach',
  'privacy',
  'paywall',
  'billing',
  'settings',
] as const;

export interface AdsSettings {
  enabled: boolean;
  production: boolean;
  units: { banner: string; native: string; rewarded: string };
  rewardedEnabled: boolean;
}

export type AdsDisabledReason = 'premium' | 'disabled' | 'not_configured';

export interface AdsConfig {
  enabled: boolean;
  reason: AdsDisabledReason | null;
  provider: 'admob';
  /** True while Google's test ad units are in use (development). */
  testMode: boolean;
  /** DPDP: NutriX doesn't ask for consent to personalised ads, so only contextual ads. */
  nonPersonalizedOnly: true;
  placements: Record<
    AdPlacement,
    { enabled: boolean; format: 'banner' | 'native'; unitId: string | null }
  >;
  blockedScreens: readonly string[];
  frequency: {
    /** At most this many ads on one screen. */
    maxPerScreen: number;
    /** A banner/native ad refreshes no more often than this. */
    minRefreshSeconds: number;
    /** No full-screen interstitials, ever. */
    interstitials: false;
  };
  rewarded: { enabled: boolean; unitId: string | null };
}

const isTestUnit = (unit: string) => unit.startsWith('ca-app-pub-3940256099942544/');

/** Staff settings (system config `ads.settings`); they can only switch ads off, never on a blocked screen. */
export interface AdsRuntimeOverrides {
  enabled: boolean;
  placements: Record<AdPlacement, boolean>;
  maxPerScreen: number;
  minRefreshSeconds: number;
}

export class AdsService {
  constructor(
    private readonly deps: {
      settings: AdsSettings;
      entitlements: EntitlementService;
      overrides?: () => Promise<AdsRuntimeOverrides>;
    },
  ) {}

  /** Test units in production would serve no real ads: treat them as not configured. */
  private get usable(): boolean {
    const { units, production } = this.deps.settings;
    return !production || !isTestUnit(units.banner);
  }

  async configFor(userId: string | undefined): Promise<AdsConfig> {
    const { settings } = this.deps;
    const overrides = await this.deps.overrides?.();
    let reason: AdsDisabledReason | null = null;
    if (!settings.enabled || overrides?.enabled === false) reason = 'disabled';
    else if (!this.usable) reason = 'not_configured';
    else if (userId && (await this.deps.entitlements.entitlementFor(userId)).features.adFree) {
      reason = 'premium';
    }
    const enabled = reason === null;
    const placements = Object.fromEntries(
      Object.entries(AD_PLACEMENTS).map(([key, p]) => [
        key,
        {
          enabled: enabled && overrides?.placements[key as AdPlacement] !== false,
          format: p.format,
          unitId:
            enabled && overrides?.placements[key as AdPlacement] !== false
              ? p.format === 'native'
                ? settings.units.native
                : settings.units.banner
              : null,
        },
      ]),
    ) as AdsConfig['placements'];
    const rewarded = enabled && settings.rewardedEnabled;
    return {
      enabled,
      reason,
      provider: 'admob',
      testMode: isTestUnit(settings.units.banner),
      nonPersonalizedOnly: true,
      placements,
      blockedScreens: AD_FREE_SCREENS,
      frequency: {
        maxPerScreen: overrides?.maxPerScreen ?? 1,
        minRefreshSeconds: overrides?.minRefreshSeconds ?? 60,
        interstitials: false,
      },
      rewarded: { enabled: rewarded, unitId: rewarded ? settings.units.rewarded : null },
    };
  }
}

// ---------------------------------------------------------------------------------------------
// Rewarded ads: server-side verification (SSV) callbacks from AdMob
// ---------------------------------------------------------------------------------------------

export interface AdMobKeySource {
  /** PEM public key for a key id, or undefined when Google doesn't list it. */
  key(keyId: string): Promise<string | undefined>;
}

/** Google's SSV verifier keys, cached for a day (refetched once for an unknown key id). */
export class GoogleAdMobKeys implements AdMobKeySource {
  private cache: { keys: Map<string, string>; fetchedAt: number } | null = null;

  constructor(
    private readonly url = 'https://www.gstatic.com/admob/reward/verifier-keys.json',
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async load(force: boolean) {
    if (!force && this.cache && Date.now() - this.cache.fetchedAt < 86_400_000) return this.cache;
    const res = await this.fetchImpl(this.url, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`AdMob verifier keys: HTTP ${res.status}`);
    const json = (await res.json()) as { keys: { keyId: number | string; pem: string }[] };
    this.cache = {
      keys: new Map(json.keys.map((k) => [String(k.keyId), k.pem])),
      fetchedAt: Date.now(),
    };
    return this.cache;
  }

  async key(keyId: string) {
    const found = (await this.load(false)).keys.get(keyId);
    return found ?? (await this.load(true)).keys.get(keyId);
  }
}

export interface SsvParams {
  adUnit: string;
  customData: string | null;
  rewardAmount: number;
  rewardItem: string;
  transactionId: string;
  userId: string | null;
  timestamp: number;
}

/**
 * Verifies an SSV callback query string. The signed content is everything before
 * "&signature=" (AdMob always puts signature and key_id last); the signature is an ECDSA
 * (SHA-256, DER) signature in URL-safe base64.
 */
export async function verifySsv(rawQuery: string, keys: AdMobKeySource): Promise<SsvParams> {
  const at = rawQuery.indexOf('&signature=');
  if (at < 0) throw new Error('no signature');
  const message = rawQuery.slice(0, at);
  const params = new URLSearchParams(rawQuery);
  const signature = params.get('signature');
  const keyId = params.get('key_id');
  if (!signature || !keyId) throw new Error('no signature');
  const pem = await keys.key(keyId);
  if (!pem) throw new Error('unknown key id');
  const ok = verifySignature(
    'sha256',
    Buffer.from(message, 'utf8'),
    { key: pem, dsaEncoding: 'der' },
    Buffer.from(signature, 'base64url'),
  );
  if (!ok) throw new Error('bad signature');
  return {
    adUnit: params.get('ad_unit') ?? '',
    customData: params.get('custom_data'),
    rewardAmount: Number(params.get('reward_amount') ?? 0),
    rewardItem: params.get('reward_item') ?? '',
    transactionId: params.get('transaction_id') ?? '',
    userId: params.get('user_id'),
    timestamp: Number(params.get('timestamp') ?? 0),
  };
}

export class AdRewardService {
  constructor(
    private readonly deps: {
      credits: Model<AdCreditDoc>;
      keys: AdMobKeySource;
      enabled: boolean;
      userExists: (userId: string) => Promise<boolean>;
      logger: Logger;
      now?: () => Date;
    },
  ) {}

  /** Returns what happened; throws only for a bad signature (answered with 400). */
  async handleCallback(rawQuery: string): Promise<'credited' | 'duplicate' | 'ignored'> {
    const p = await verifySsv(rawQuery, this.deps.keys);
    // Off until there is something to spend credits on (the AI coach is not switched on).
    if (!this.deps.enabled) return 'ignored';
    if (!p.transactionId || !p.userId || !Types.ObjectId.isValid(p.userId)) return 'ignored';
    if (!(await this.deps.userExists(p.userId))) return 'ignored';
    try {
      await this.deps.credits.create({
        userId: new Types.ObjectId(p.userId),
        transactionId: p.transactionId.slice(0, 128),
        rewardItem: p.rewardItem.slice(0, 64) || 'credit',
        amount: Math.max(0, Math.min(100, Math.round(p.rewardAmount))),
        adUnit: p.adUnit.slice(0, 64),
        createdAt: this.deps.now?.() ?? new Date(),
      });
      return 'credited';
    } catch (err) {
      if ((err as { code?: number }).code === 11000) return 'duplicate';
      throw err;
    }
  }

  async balance(userId: string): Promise<number> {
    const [row] = await this.deps.credits.aggregate<{ total: number }>([
      { $match: { userId: new Types.ObjectId(userId) } },
      { $group: { _id: null, total: { $sum: '$amount' } } },
    ]);
    return row?.total ?? 0;
  }
}
