import { z } from 'zod';
import { AI_QUOTAS, AI_TIERS, type QuotaRule } from '../../ai/quota.js';
import { MODEL_PRICES } from '../../ai/prices.js';
import { AI_FEATURES, type AiFeature } from '../../ai/types.js';
import { errors } from '../../core/http/errors.js';
import type { Logger } from '../../core/logger.js';
import { AD_PLACEMENTS, type AdPlacement } from '../billing/ads.js';
import { PLAN_IDS } from '../billing/billing.plans.js';
import type { Permission } from '../users/roles.js';
import type { ConfigHistoryDoc } from './admin.models.js';
import type { Model } from 'mongoose';

/**
 * Typed registry of runtime settings staff can change without a deploy. Each key has a Zod
 * schema, a default (code or env), a permission, and a versioned history with rollback.
 * Values live in `system_config` (one document per key); history in `system_config_history`.
 */

const SemVer = z.string().regex(/^\d+\.\d+\.\d+$/, 'must be MAJOR.MINOR.PATCH');
const Localized = z.object({
  en: z.string().min(1).max(500),
  hi: z.string().min(1).max(500).optional(),
});
const FlagName = z.string().regex(/^[a-z][a-z0-9_.]{1,59}$/, 'lowercase letters, digits, _ and .');

const QuotaRuleSchema = z
  .object({
    bucket: z.string().regex(/^[a-z_]{2,30}$/),
    period: z.enum(['day', 'week', 'month']),
    limit: z.number().int().min(0).max(10_000),
  })
  .strict();
const FeatureQuotas = z
  .object(
    Object.fromEntries(AI_FEATURES.map((f) => [f, z.array(QuotaRuleSchema).max(3)])) as Record<
      AiFeature,
      z.ZodArray<typeof QuotaRuleSchema>
    >,
  )
  .strict();
export const AiQuotasSchema = z
  .object(
    Object.fromEntries(AI_TIERS.map((t) => [t, FeatureQuotas])) as Record<
      (typeof AI_TIERS)[number],
      typeof FeatureQuotas
    >,
  )
  .strict();
export type AiQuotas = Record<(typeof AI_TIERS)[number], Record<AiFeature, readonly QuotaRule[]>>;

const MicroUsd = z.number().int().min(0).max(1_000_000_000);
const PriceSchema = z
  .object({
    input: MicroUsd,
    output: MicroUsd,
    cacheWrite: MicroUsd,
    cacheRead: MicroUsd,
    longContext: z
      .object({
        aboveInputTokens: z.number().int().min(1),
        input: MicroUsd,
        output: MicroUsd,
        cacheWrite: MicroUsd,
        cacheRead: MicroUsd,
      })
      .strict()
      .optional(),
  })
  .strict();
const ModelId = z.string().regex(/^claude-[a-z0-9-]{3,60}$/, 'a Claude model id');
export const AiPricesSchema = z.record(ModelId, PriceSchema);

export const AdsSettingsSchema = z
  .object({
    enabled: z.boolean(),
    placements: z
      .object(
        Object.fromEntries(Object.keys(AD_PLACEMENTS).map((p) => [p, z.boolean()])) as Record<
          AdPlacement,
          z.ZodBoolean
        >,
      )
      .strict(),
    maxPerScreen: z.number().int().min(0).max(3),
    minRefreshSeconds: z.number().int().min(30).max(3_600),
  })
  .strict();
export type AdsOverrides = z.infer<typeof AdsSettingsSchema>;

export const BillingDisplaySchema = z
  .object({ highlightPlanId: z.enum(PLAN_IDS).nullable() })
  .strict();

export interface ConfigDefinition<T = unknown> {
  key: string;
  group: 'app' | 'features' | 'ads' | 'billing' | 'ai';
  description: string;
  schema: z.ZodType<T>;
  defaultValue: T;
  permission: Permission;
}

export interface ConfigEnvDefaults {
  aiDailyBudgetUsd: number;
  aiModelDefault: string;
  aiModelEscalation: string;
}

export function configRegistry(env: ConfigEnvDefaults) {
  const def = <T>(d: ConfigDefinition<T>) => d;
  return {
    androidMinVersion: def({
      key: 'app.android.minVersion',
      group: 'app',
      description: 'Android builds below this version must update before use.',
      schema: SemVer,
      defaultValue: '1.0.0',
      permission: 'config:write',
    }),
    androidLatestVersion: def({
      key: 'app.android.latestVersion',
      group: 'app',
      description: 'Android builds below this version may show an optional update prompt.',
      schema: SemVer,
      defaultValue: '1.0.0',
      permission: 'config:write',
    }),
    maintenance: def({
      key: 'app.maintenance',
      group: 'app',
      description: 'Maintenance banner shown in the apps. message is { en, hi? } or null.',
      schema: z.object({ enabled: z.boolean(), message: Localized.nullable() }).strict(),
      defaultValue: { enabled: false, message: null },
      permission: 'config:write',
    }),
    featureFlags: def({
      key: 'features.flags',
      group: 'features',
      description: 'Feature flags sent to the apps in GET /v1/config/app (name → on/off).',
      schema: z.record(FlagName, z.boolean()),
      defaultValue: {},
      permission: 'config:write',
    }),
    ads: def({
      key: 'ads.settings',
      group: 'ads',
      description:
        'Ads on/off, per placement, and frequency caps. Premium users and blocked screens never get ads, whatever this says.',
      schema: AdsSettingsSchema,
      defaultValue: {
        enabled: true,
        placements: Object.fromEntries(Object.keys(AD_PLACEMENTS).map((p) => [p, true])) as Record<
          AdPlacement,
          boolean
        >,
        maxPerScreen: 1,
        minRefreshSeconds: 60,
      },
      permission: 'config:write',
    }),
    billingDisplay: def({
      key: 'billing.display',
      group: 'billing',
      description: 'Which plan the pricing screens highlight (or none).',
      schema: BillingDisplaySchema,
      defaultValue: { highlightPlanId: 'premium_yearly' },
      permission: 'config:write',
    }),
    aiKillSwitch: def({
      key: 'ai.killSwitch',
      group: 'ai',
      description: 'Turns every AI feature off immediately (as if no API key were configured).',
      schema: z.boolean(),
      defaultValue: false,
      permission: 'config:write',
    }),
    aiDailyBudget: def({
      key: 'ai.dailyBudgetUsd',
      group: 'ai',
      description: 'Daily AI spend limit in USD (UTC day). Calls stop when it is reached.',
      schema: z.number().min(0).max(10_000),
      defaultValue: env.aiDailyBudgetUsd,
      permission: 'config:write',
    }),
    aiQuotas: def({
      key: 'ai.quotas',
      group: 'ai',
      description: 'Per-tier AI allowances (messages and plans per day/week/month).',
      schema: AiQuotasSchema,
      defaultValue: AI_QUOTAS,
      permission: 'config:write',
    }),
    aiPrices: def({
      key: 'ai.prices',
      group: 'ai',
      description:
        'Model prices in micro-USD per million tokens, used for metering and the budget. Unknown models use the most expensive rate.',
      schema: AiPricesSchema,
      defaultValue: MODEL_PRICES,
      permission: 'config:write',
    }),
    aiRouting: def({
      key: 'ai.routing',
      group: 'ai',
      description: 'Which model answers by default, and which one hard requests escalate to.',
      schema: z.object({ default: ModelId, escalation: ModelId }).strict(),
      defaultValue: { default: env.aiModelDefault, escalation: env.aiModelEscalation },
      permission: 'config:write',
    }),
  } as const;
}

export type ConfigRegistry = ReturnType<typeof configRegistry>;
export type ConfigName = keyof ConfigRegistry;
export type ConfigValue<N extends ConfigName> = ConfigRegistry[N]['defaultValue'];

/** The raw `system_config` collection (no Mongoose model: billing and others share it). */
export interface ConfigCollection {
  findOne(filter: object): Promise<Record<string, unknown> | null>;
  find(filter: object): { toArray(): Promise<Record<string, unknown>[]> };
  findOneAndUpdate(
    filter: object,
    update: object,
    options: object,
  ): Promise<Record<string, unknown> | null>;
}

interface CacheEntry {
  value: unknown;
  version: number;
  updatedAt: Date | null;
  updatedBy: string | null;
  loadedAt: number;
}

export class ConfigService {
  readonly registry: ConfigRegistry;
  private readonly byKey: Map<string, ConfigDefinition>;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly ttlMs: number;

  constructor(
    private readonly deps: {
      collection: () => ConfigCollection;
      history: Model<ConfigHistoryDoc>;
      env: ConfigEnvDefaults;
      logger: Logger;
      cacheTtlMs?: number;
      now?: () => Date;
    },
  ) {
    this.registry = configRegistry(deps.env);
    this.byKey = new Map(
      Object.values(this.registry).map((d) => [d.key, d as unknown as ConfigDefinition]),
    );
    this.ttlMs = deps.cacheTtlMs ?? 15_000;
  }

  private now() {
    return this.deps.now?.() ?? new Date();
  }

  definition(key: string): ConfigDefinition {
    const d = this.byKey.get(key);
    if (!d) throw errors.notFound('No such setting.');
    return d;
  }

  private async load(def: ConfigDefinition): Promise<CacheEntry> {
    let doc: Record<string, unknown> | null = null;
    try {
      doc = await this.deps.collection().findOne({ key: def.key });
    } catch (err) {
      this.deps.logger.error({ err, key: def.key }, 'could not read setting; using last value');
      const cached = this.cache.get(def.key);
      if (cached) return cached;
    }
    let value: unknown = def.defaultValue;
    if (doc && 'value' in doc) {
      const parsed = def.schema.safeParse(doc.value);
      if (parsed.success) value = parsed.data;
      else this.deps.logger.warn({ key: def.key }, 'invalid stored setting; using default');
    }
    const entry: CacheEntry = {
      value,
      version: typeof doc?.version === 'number' ? doc.version : 0,
      updatedAt: doc?.updatedAt instanceof Date ? doc.updatedAt : null,
      updatedBy: typeof doc?.updatedBy === 'string' ? doc.updatedBy : null,
      loadedAt: Date.now(),
    };
    this.cache.set(def.key, entry);
    return entry;
  }

  private async entry(def: ConfigDefinition): Promise<CacheEntry> {
    const cached = this.cache.get(def.key);
    if (cached && Date.now() - cached.loadedAt < this.ttlMs) return cached;
    return this.load(def);
  }

  /** Current value (cached briefly), or the default when unset or invalid. */
  async get<N extends ConfigName>(name: N): Promise<ConfigValue<N>> {
    return (await this.entry(this.registry[name])).value as ConfigValue<N>;
  }

  /** Synchronous read of the cached value (default until loaded); refreshes in the background. */
  peek<N extends ConfigName>(name: N): ConfigValue<N> {
    const def = this.registry[name] as unknown as ConfigDefinition;
    const cached = this.cache.get(def.key);
    if (!cached || Date.now() - cached.loadedAt >= this.ttlMs) {
      void this.load(def).catch(() => undefined);
    }
    return (cached?.value ?? def.defaultValue) as ConfigValue<N>;
  }

  async list() {
    const items = [];
    for (const def of this.byKey.values()) {
      const e = await this.load(def);
      items.push(this.view(def, e));
    }
    return { items };
  }

  private view(def: ConfigDefinition, e: CacheEntry) {
    return {
      key: def.key,
      group: def.group,
      description: def.description,
      value: e.value,
      defaultValue: def.defaultValue,
      isDefault: e.version === 0,
      version: e.version,
      updatedAt: e.updatedAt?.toISOString() ?? null,
      updatedBy: e.updatedBy,
      schema: z.toJSONSchema(def.schema, { unrepresentable: 'any' }),
    };
  }

  async getOne(key: string) {
    const def = this.definition(key);
    return this.view(def, await this.load(def));
  }

  /**
   * Validates and stores a new value as the next version. With `expectedVersion`, refuses
   * (409) when someone else changed it meanwhile.
   */
  async set(
    key: string,
    value: unknown,
    actor: { id: string; reason: string | null },
    expectedVersion?: number,
  ) {
    const def = this.definition(key);
    const parsed = def.schema.safeParse(value);
    if (!parsed.success) {
      throw errors.validation(
        parsed.error.issues.map((i) => ({
          path: ['body', 'value', ...i.path.map(String)].join('.'),
          message: i.message,
        })),
      );
    }
    const before = await this.load(def);
    if (expectedVersion !== undefined && expectedVersion !== before.version) {
      throw errors.conflict(
        `This setting changed since you loaded it (now version ${before.version}). Reload and retry.`,
      );
    }
    const now = this.now();
    const version = before.version + 1;
    const updated = await this.deps
      .collection()
      .findOneAndUpdate(
        {
          key,
          $or: [
            { version: before.version },
            ...(before.version === 0 ? [{ version: { $exists: false } }] : []),
          ],
        },
        {
          $set: {
            value: parsed.data,
            version,
            description: def.description,
            updatedBy: actor.id,
            updatedAt: now,
          },
          $setOnInsert: { createdAt: now },
        },
        { upsert: true, returnDocument: 'after' },
      )
      .catch((err: unknown) => {
        if ((err as { code?: number }).code === 11000) {
          throw errors.conflict('This setting changed at the same moment. Reload and retry.');
        }
        throw err;
      });
    if (!updated)
      throw errors.conflict('This setting changed at the same moment. Reload and retry.');
    await this.deps.history.create({
      key,
      version,
      value: parsed.data,
      updatedBy: actor.id,
      reason: actor.reason,
      at: now,
    });
    this.cache.delete(key);
    return { before: before.value, after: parsed.data, item: await this.getOne(key) };
  }

  async history(key: string, limit = 50) {
    this.definition(key);
    const docs = await this.deps.history
      .find({ key })
      .sort({ version: -1 })
      .limit(limit)
      .lean<ConfigHistoryDoc[]>();
    return {
      items: docs.map((d) => ({
        version: d.version,
        value: d.value,
        updatedBy: d.updatedBy,
        reason: d.reason,
        at: d.at.toISOString(),
      })),
    };
  }

  /** Restores an earlier version's value (as a new version, so history is never rewritten). */
  async rollback(key: string, toVersion: number, actor: { id: string; reason: string | null }) {
    this.definition(key);
    const target = await this.deps.history
      .findOne({ key, version: toVersion })
      .lean<ConfigHistoryDoc>();
    if (!target) throw errors.notFound('No such version.');
    return this.set(key, target.value, {
      id: actor.id,
      reason: actor.reason ?? `rollback to version ${toVersion}`,
    });
  }
}
