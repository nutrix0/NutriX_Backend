import { z } from 'zod';

const booleanString = z
  .enum(['true', 'false', '1', '0'])
  .transform((value) => value === 'true' || value === '1');

const commaList = z
  .string()
  .default('')
  .transform((value) =>
    value
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),
  );

const OPTIONAL_SECRET = z
  .string()
  .optional()
  .transform((v) => (v?.trim() ? v.trim() : undefined));

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  APP_NAME: z.string().min(1).default('NutriX'),
  APP_VERSION: z.string().min(1).default('dev'),

  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65_535).default(4000),
  /** Number of reverse-proxy hops in front of the API (Cloudflare + Caddy = 2). 0 = trust none. */
  TRUST_PROXY: z.coerce.number().int().min(0).max(10).default(0),
  BODY_LIMIT: z
    .string()
    .regex(/^\d+(b|kb|mb)$/i, 'must look like 100kb or 1mb')
    .default('100kb'),
  CORS_ORIGINS: commaList,
  OPENAPI_ENABLED: booleanString.optional(),
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),

  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  /** Human-readable logs for local development only (needs the pino-pretty dev dependency). */
  LOG_PRETTY: booleanString.default(false),

  MONGODB_URI: z
    .string({ error: 'MONGODB_URI is required' })
    .regex(/^mongodb(\+srv)?:\/\//, 'must start with mongodb:// or mongodb+srv://'),
  MONGODB_DB_NAME: z.string().min(1).default('NutriX'),
  MONGODB_MAX_POOL_SIZE: z.coerce.number().int().positive().default(20),

  REDIS_URL: z
    .string({ error: 'REDIS_URL is required' })
    .regex(/^rediss?:\/\//, 'must start with redis:// or rediss://'),
  /** Namespace for every key this service writes to Redis (rate limits, queues, heartbeats). */
  REDIS_KEY_PREFIX: z
    .string()
    .regex(/^[a-z0-9_-]+$/i, 'letters, digits, - and _ only')
    .default('nutrix'),
  /** API request-path Redis commands fail after this long (outage → degrade, not hang). */
  REDIS_COMMAND_TIMEOUT_MS: z.coerce.number().int().min(100).max(30_000).default(1_000),

  RATE_LIMIT_GLOBAL_PER_MIN: z.coerce.number().int().positive().default(300),
  /** Registrations allowed per client IP per hour. */
  AUTH_REGISTER_LIMIT_PER_HOUR: z.coerce.number().int().positive().default(10),

  /** Ed25519 private key, PKCS#8 PEM, base64-encoded. Generate with `npm run keys:generate`. */
  JWT_PRIVATE_KEY: z.string({ error: 'JWT_PRIVATE_KEY is required' }).min(40),
  JWT_KEY_ID: z
    .string()
    .regex(/^[A-Za-z0-9._-]{1,64}$/)
    .default('k1'),
  /** Retired public keys still accepted during rotation: JSON [{"kid":"k0","publicKey":"<base64 PEM>"}]. */
  JWT_PREVIOUS_PUBLIC_KEYS: z.string().default('[]'),
  JWT_ISSUER: z.string().min(1).default('nutrix-api'),
  JWT_AUDIENCE: z.string().min(1).default('nutrix-app'),
  ACCESS_TOKEN_TTL_SEC: z.coerce.number().int().min(60).max(3_600).default(900),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(30),
  REFRESH_TOKEN_ABSOLUTE_DAYS: z.coerce.number().int().min(1).max(365).default(90),

  /** 32-byte key, base64. Wraps per-user data keys and derives HMAC keys. Never reuse across environments. */
  DATA_ENCRYPTION_MASTER_KEY: z
    .string({ error: 'DATA_ENCRYPTION_MASTER_KEY is required' })
    .refine((v) => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes, base64-encoded'),
  DATA_ENCRYPTION_KEY_ID: z
    .string()
    .regex(/^[A-Za-z0-9._-]{1,64}$/)
    .default('local-v1'),

  /** argon2id cost. OWASP minimum: 19 MiB, 2 passes. */
  PASSWORD_HASH_MEMORY_KIB: z.coerce.number().int().min(1_024).default(19_456),
  PASSWORD_HASH_TIME_COST: z.coerce.number().int().min(1).default(2),

  /** Google Sign-In OAuth client IDs (Android, web). Empty disables POST /v1/auth/google. */
  GOOGLE_OAUTH_CLIENT_IDS: commaList,

  /** SMTP connection for transactional email, e.g. smtp://localhost:1025 (Mailpit) or smtps://user:pass@host:465. */
  SMTP_URL: z
    .string({ error: 'SMTP_URL is required' })
    .regex(/^smtps?:\/\//, 'must start with smtp:// or smtps://'),
  EMAIL_FROM: z.string().min(3).default('NutriX <no-reply@nutrix.local>'),
  /** Public website origin, for links in emails (privacy settings, account-deletion confirm). */
  WEB_BASE_URL: z
    .string()
    .regex(/^https?:\/\/[^\s/]+(\/[^\s]*)?$/, 'must be an http(s) URL')
    .default('http://localhost:3000')
    .transform((v) => v.replace(/\/+$/, '')),
  /**
   * Website on-demand revalidation (optional). After a CMS publish the API POSTs the affected
   * paths here, signed with WEB_REVALIDATE_SECRET (HMAC-SHA256). Unset = pages refresh on their
   * own revalidation schedule.
   */
  WEB_REVALIDATE_URL: z
    .string()
    .optional()
    .transform((v) => (v?.trim() ? v.trim() : undefined))
    .pipe(z.url().optional()),
  WEB_REVALIDATE_SECRET: OPTIONAL_SECRET,
  /** Admin dashboard origin, for staff invitation links. */
  ADMIN_BASE_URL: z
    .string()
    .regex(/^https?:\/\/[^\s/]+(\/[^\s]*)?$/, 'must be an http(s) URL')
    .default('http://localhost:3001')
    .transform((v) => v.replace(/\/+$/, '')),

  /**
   * Anthropic API key. Unset or empty = AI disabled: plan generation uses the deterministic
   * builders and chat reports "unavailable". Never log or commit it.
   */
  ANTHROPIC_API_KEY: z
    .string()
    .optional()
    .transform((v) => (v?.trim() ? v.trim() : undefined)),
  AI_MODEL_DEFAULT: z.string().min(1).default('claude-haiku-5-5'),
  /** One escalation attempt when the default model's plan fails validation. */
  AI_MODEL_ESCALATION: z.string().min(1).default('claude-sonnet-5-5'),
  /** Global spend circuit breaker, USD per UTC day. 0 stops all AI calls. */
  AI_DAILY_BUDGET_USD: z.coerce.number().min(0).max(10_000).default(5),
  AI_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(600_000).default(60_000),
  AI_MAX_RETRIES: z.coerce.number().int().min(0).max(5).default(2),
  /** Push notifications through the free Expo Push API. `false` keeps them in the inbox only. */
  PUSH_ENABLED: booleanString.default(true),
  /** Only needed when "enhanced push security" is on for the Expo project. Never commit it. */
  EXPO_ACCESS_TOKEN: z
    .string()
    .optional()
    .transform((v) => (v?.trim() ? v.trim() : undefined)),

  /**
   * Razorpay (web subscriptions). Unset = web checkout off (503). Test keys (rzp_test_…) outside
   * production; live keys are refused unless NODE_ENV=production. Never log or commit them.
   */
  RAZORPAY_KEY_ID: z
    .string()
    .optional()
    .transform((v) => (v?.trim() ? v.trim() : undefined))
    .refine((v) => v === undefined || /^rzp_(test|live)_[A-Za-z0-9]{6,40}$/.test(v), {
      error: 'must look like rzp_test_… or rzp_live_…',
    }),
  RAZORPAY_KEY_SECRET: OPTIONAL_SECRET,
  /** Secret entered in Razorpay Dashboard → Webhooks; signs each delivery. */
  RAZORPAY_WEBHOOK_SECRET: OPTIONAL_SECRET,
  /** Override of https://api.razorpay.com/v1, for isolated test stacks and fault injection only. */
  RAZORPAY_API_BASE_URL: z
    .string()
    .optional()
    .transform((v) => (v?.trim() ? v.trim() : undefined))
    .pipe(z.url().optional()),

  /** Google Play billing. No service account = Play purchase endpoints answer 503. */
  GOOGLE_PLAY_PACKAGE_NAME: z
    .string()
    .regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/, 'must be an Android package name')
    .default('in.nutrix.app'),
  /** Path to the service-account JSON key file with Play Console financial access. */
  GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: OPTIONAL_SECRET,
  /** Audience configured on the Pub/Sub push subscription for RTDN (usually its endpoint URL). */
  PLAY_RTDN_AUDIENCE: OPTIONAL_SECRET,
  /** Service account the Pub/Sub push subscription authenticates as. */
  PLAY_RTDN_SERVICE_ACCOUNT_EMAIL: OPTIONAL_SECRET,

  /** Ads (AdMob). Defaults are Google's test units; production needs real ones or ads stay off. */
  ADS_ENABLED: booleanString.default(true),
  ADMOB_ANDROID_BANNER_UNIT_ID: z
    .string()
    .min(10)
    .default('ca-app-pub-3940256099942544/9214589741'),
  ADMOB_ANDROID_NATIVE_UNIT_ID: z
    .string()
    .min(10)
    .default('ca-app-pub-3940256099942544/2247696110'),
  ADMOB_ANDROID_REWARDED_UNIT_ID: z
    .string()
    .min(10)
    .default('ca-app-pub-3940256099942544/5224354917'),
  /** Rewarded ads give credits; off until there is something to spend them on. */
  ADS_REWARDED_ENABLED: booleanString.default(false),
});

type ParsedEnv = z.infer<typeof EnvSchema>;

export type Env = Omit<ParsedEnv, 'OPENAPI_ENABLED'> & {
  /** Defaults to on outside production. */
  OPENAPI_ENABLED: boolean;
};

export class EnvValidationError extends Error {
  override readonly name = 'EnvValidationError';
}

const isLocalhost = (url: string) => /^https?:\/\/(localhost|127\.|0\.0\.0\.0|\[::1\])/i.test(url);

/**
 * Production must be configured on purpose: settings whose development defaults are unsafe or
 * wrong in production fail fast at startup instead of degrading silently.
 */
function productionProblems(env: ParsedEnv, source: NodeJS.ProcessEnv): string[] {
  const out: string[] = [];
  for (const origin of env.CORS_ORIGINS) {
    if (origin === '*' || !origin.startsWith('https://') || isLocalhost(origin)) {
      out.push(`  - CORS_ORIGINS: ${origin} is not an https origin (no localhost, no *)`);
    }
  }
  for (const key of ['WEB_BASE_URL', 'ADMIN_BASE_URL'] as const) {
    if (!env[key].startsWith('https://') || isLocalhost(env[key])) {
      out.push(`  - ${key}: must be the public https URL in production`);
    }
  }
  // Behind Cloudflare/a load balancer every client shares the proxy's IP unless this is right,
  // which breaks per-IP rate limits and audit IP hashes. Make the choice explicit.
  if (source.TRUST_PROXY === undefined || source.TRUST_PROXY.trim() === '') {
    out.push('  - TRUST_PROXY: set it explicitly (number of proxy hops; 0 if none)');
  }
  if (/\.local>?$/i.test(env.EMAIL_FROM.trim())) {
    out.push('  - EMAIL_FROM: use a real sending domain (SPF/DKIM) in production');
  }
  if (env.LOG_PRETTY) out.push('  - LOG_PRETTY: must be false in production (JSON logs)');
  if (env.RAZORPAY_KEY_ID && !env.RAZORPAY_WEBHOOK_SECRET) {
    out.push('  - RAZORPAY_WEBHOOK_SECRET: required in production when Razorpay is configured');
  }
  if (
    env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON &&
    (!env.PLAY_RTDN_AUDIENCE || !env.PLAY_RTDN_SERVICE_ACCOUNT_EMAIL)
  ) {
    out.push(
      '  - PLAY_RTDN_AUDIENCE, PLAY_RTDN_SERVICE_ACCOUNT_EMAIL: required with Google Play billing',
    );
  }
  if (env.DATA_ENCRYPTION_KEY_ID === 'local-v1') {
    out.push('  - DATA_ENCRYPTION_KEY_ID: give the production master key its own id');
  }
  return out;
}

/**
 * Parses and validates configuration. Throws with a readable report (paths and
 * messages only, never the received values, which may be secrets).
 */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    const lines = parsed.error.issues.map(
      (issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`,
    );
    throw new EnvValidationError(`Invalid environment configuration:\n${lines.join('\n')}`);
  }
  const env = parsed.data;
  const problems: string[] = [];
  if (Boolean(env.RAZORPAY_KEY_ID) !== Boolean(env.RAZORPAY_KEY_SECRET)) {
    problems.push('  - RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET: set both or neither');
  }
  if (env.RAZORPAY_KEY_ID?.startsWith('rzp_live_') && env.NODE_ENV !== 'production') {
    problems.push('  - RAZORPAY_KEY_ID: live keys are only allowed with NODE_ENV=production');
  }
  if (env.WEB_REVALIDATE_URL && !env.WEB_REVALIDATE_SECRET) {
    problems.push('  - WEB_REVALIDATE_SECRET: required when WEB_REVALIDATE_URL is set');
  }
  if (env.NODE_ENV === 'production') problems.push(...productionProblems(env, source));
  if (problems.length) {
    throw new EnvValidationError(`Invalid environment configuration:\n${problems.join('\n')}`);
  }
  return { ...env, OPENAPI_ENABLED: env.OPENAPI_ENABLED ?? env.NODE_ENV !== 'production' };
}
