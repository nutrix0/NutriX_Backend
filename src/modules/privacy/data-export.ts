import { Types, type Model } from 'mongoose';
import type { Locale } from '../../core/http/locale.js';
import type { HealthProfileService } from '../health/health-profile.service.js';
import type { ConsentService } from '../consents/consent.service.js';
import type { UserWithId } from '../users/user.view.js';

/**
 * The DPDP "right to access" export: everything NutriX holds about one user, as one JSON
 * document written section by section, so a large account never sits in memory at once.
 */

export const EXPORT_SCHEMA_VERSION = 1;

/** One array in the export, read with a cursor in `_id` order. */
export interface ExportSection {
  key: string;
  collection: string;
  model: Model<object>;
  /** Field holding the user id; ObjectId unless `stringId`. */
  userField?: string;
  stringId?: boolean;
  /** Shapes one stored document for the export (default: `clean`). */
  view?: (doc: Record<string, unknown>) => unknown;
}

/**
 * Collections deliberately left out of the export, and why. With the sections, this must cover
 * every collection that holds a user id (checked by test/integration/privacy.test.ts).
 */
export const EXPORT_EXCLUDED: Record<string, string> = {
  user_keys:
    'the wrapped encryption key; it protects your health answers and is not data about you',
  auth_codes: 'one-time codes, stored only as hashes and deleted within hours',
  idempotency_keys: 'technical retry records, kept for 24 hours',
  deletion_link_tokens: 'single-use deletion links, stored only as hashes',
  health_profiles: 'exported decrypted under "health" instead of in stored (encrypted) form',
  account_deletions: 'exported under "account.deletion" instead',
  billing_customers:
    'an opaque id we give Google Play so its notifications reach your account; not data about you',
  staff_security:
    'staff accounts only: the encrypted authenticator secret and hashed recovery codes, which are security credentials',
  admin_sessions: 'staff accounts only: technical sign-in records, deleted when the session ends',
};

/** Fields that are internal (hashes, ciphertext, bookkeeping) rather than the user's data. */
const DROP = new Set([
  '__v',
  'userId',
  'ipHash',
  'payloadHash',
  'currentTokenHash',
  'previousTokenHashes',
  'tokenHash',
  'codeHash',
  'wrappedKey',
]);

const isBson = (v: unknown) =>
  typeof v === 'object' && v !== null && '_bsontype' in (v as Record<string, unknown>);

/** Removes internal fields (recursively) and encrypted blobs (`…Enc`). */
export function clean(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(clean);
  if (value === null || typeof value !== 'object' || value instanceof Date || isBson(value)) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (DROP.has(k) || k.endsWith('Enc')) continue;
    out[k] = clean(v);
  }
  return out;
}

/** "ExponentPushToken[abcdefgh…wxyz]" → "ExponentPushToken[abcd…wxyz]". */
export function maskToken(token: string): string {
  const inner = /^(\w+\[)(.*)(\])$/.exec(token);
  const [prefix, body, suffix] = inner ? [inner[1], inner[2], inner[3]] : ['', token, ''];
  if (!body || body.length <= 8) return `${prefix}…${suffix}`;
  return `${prefix}${body.slice(0, 4)}…${body.slice(-4)}${suffix}`;
}

export interface ExportSubject {
  user: UserWithId;
  locale: Locale;
  deletion: { requestedAt: Date; scheduledFor: Date } | null;
  generatedAt: Date;
}

export interface DataExporterDeps {
  sections: readonly ExportSection[];
  health: HealthProfileService;
  consents: ConsentService;
}

export class DataExporter {
  constructor(private readonly deps: DataExporterDeps) {}

  get collections(): string[] {
    return this.deps.sections.map((s) => s.collection);
  }

  /** Writes the export as JSON text through `write` (which should honour backpressure). */
  async write(subject: ExportSubject, write: (chunk: string) => Promise<void>): Promise<void> {
    const { user } = subject;
    const userId = user._id.toHexString();
    const head = {
      schemaVersion: EXPORT_SCHEMA_VERSION,
      generatedAt: subject.generatedAt.toISOString(),
      about:
        'Everything NutriX stores about your account. Times are UTC (ISO 8601); ids are internal references between sections.',
      excluded: EXPORT_EXCLUDED,
      account: {
        id: userId,
        email: user.email,
        emailVerifiedAt: user.emailVerifiedAt ?? null,
        role: user.role,
        status: user.status,
        dob: user.dob.toISOString().slice(0, 10),
        locale: user.locale,
        timezone: user.timezone,
        units: user.units,
        signInMethods: user.authProviders.map((p) => ({
          provider: p.provider,
          linkedAt: p.linkedAt,
        })),
        passwordChangedAt: user.passwordChangedAt ?? null,
        lastLoginAt: user.lastLoginAt ?? null,
        createdAt: user.createdAt,
        deletion: subject.deletion,
      },
      health: (await this.deps.consents.isGranted(userId, 'health_data_processing'))
        ? await this.deps.health.get(userId, subject.locale)
        : null,
    };
    // Everything but the closing brace; the sections follow as further members.
    await write(JSON.stringify(head, null, 2).replace(/\n}$/, ''));

    for (const section of this.deps.sections) {
      await write(`,\n  ${JSON.stringify(section.key)}: [`);
      const field = section.userField ?? 'userId';
      const id = section.stringId ? userId : new Types.ObjectId(userId);
      const cursor = section.model
        .find({ [field]: id })
        .sort({ _id: 1 })
        .lean()
        .cursor({ batchSize: 200 });
      let first = true;
      for await (const doc of cursor) {
        const shaped = (section.view ?? clean)(doc);
        await write(`${first ? '\n' : ',\n'}    ${JSON.stringify(shaped)}`);
        first = false;
      }
      await write(first ? ']' : '\n  ]');
    }
    await write('\n}\n');
  }
}
