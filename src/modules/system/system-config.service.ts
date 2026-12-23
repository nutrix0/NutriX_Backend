import { z } from 'zod';
import { errors } from '../../core/http/errors.js';
import type { LocalizedText } from '../../core/http/locale.js';
import type { Logger } from '../../core/logger.js';
import type { SystemConfigModel } from './system-config.model.js';

const SemVer = z.string().regex(/^\d+\.\d+\.\d+$/, 'must be MAJOR.MINOR.PATCH');

const Localized = z.object({
  en: z.string().min(1).max(500),
  hi: z.string().min(1).max(500).optional(),
});

/** Keys read by GET /v1/config/app, with the schema each stored value must satisfy. */
export const APP_CONFIG_KEYS = {
  androidMinVersion: { key: 'app.android.minVersion', schema: SemVer },
  androidLatestVersion: { key: 'app.android.latestVersion', schema: SemVer },
  maintenance: {
    key: 'app.maintenance',
    schema: z.object({ enabled: z.boolean(), message: Localized.nullable() }),
  },
  /** Staff-controlled feature flags (admin dashboard → Settings). */
  features: {
    key: 'features.flags',
    schema: z.record(z.string().regex(/^[a-z][a-z0-9_.]{1,59}$/), z.boolean()),
  },
} as const;

export interface AppConfig {
  android: { minVersion: string; latestVersion: string };
  maintenance: { enabled: boolean; message: LocalizedText | null };
  features: Record<string, boolean>;
}

/** Used when a key is missing or invalid. Migration 20261222000000 seeds the same values. */
export const APP_CONFIG_DEFAULTS: AppConfig = {
  android: { minVersion: '1.0.0', latestVersion: '1.0.0' },
  maintenance: { enabled: false, message: null },
  features: {},
};

export interface SystemConfigServiceOptions {
  cacheTtlMs?: number;
  now?: () => number;
}

export class SystemConfigService {
  private cache: { value: AppConfig; expiresAt: number } | null = null;
  private readonly cacheTtlMs: number;
  private readonly now: () => number;

  constructor(
    private readonly model: SystemConfigModel,
    private readonly logger: Logger,
    options: SystemConfigServiceOptions = {},
  ) {
    this.cacheTtlMs = options.cacheTtlMs ?? 30_000;
    this.now = options.now ?? Date.now;
  }

  /**
   * Public app configuration (force-update versions, maintenance banner).
   * Cached briefly; if the database is unreachable, serves the last good value or 503.
   */
  async getAppConfig(): Promise<AppConfig> {
    if (this.cache && this.cache.expiresAt > this.now()) return this.cache.value;

    let docs: { key: string; value: unknown }[];
    try {
      const keys = Object.values(APP_CONFIG_KEYS).map((k) => k.key);
      docs = await this.model.find({ key: { $in: keys } }, { key: 1, value: 1, _id: 0 }).lean();
    } catch (err) {
      this.logger.error({ err }, 'failed to read app config');
      if (this.cache) return this.cache.value;
      throw errors.unavailable('Configuration is temporarily unavailable.');
    }

    const stored = new Map(docs.map((d) => [d.key, d.value]));
    const read = <T>(entry: { key: string; schema: z.ZodType<T> }, fallback: T): T => {
      if (!stored.has(entry.key)) return fallback;
      const parsed = entry.schema.safeParse(stored.get(entry.key));
      if (parsed.success) return parsed.data;
      this.logger.warn({ key: entry.key }, 'invalid system_config value; using default');
      return fallback;
    };

    const value: AppConfig = {
      android: {
        minVersion: read(APP_CONFIG_KEYS.androidMinVersion, APP_CONFIG_DEFAULTS.android.minVersion),
        latestVersion: read(
          APP_CONFIG_KEYS.androidLatestVersion,
          APP_CONFIG_DEFAULTS.android.latestVersion,
        ),
      },
      maintenance: read(APP_CONFIG_KEYS.maintenance, APP_CONFIG_DEFAULTS.maintenance),
      features: read(APP_CONFIG_KEYS.features, APP_CONFIG_DEFAULTS.features),
    };
    this.cache = { value, expiresAt: this.now() + this.cacheTtlMs };
    return value;
  }
}
