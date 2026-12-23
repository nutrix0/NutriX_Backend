import { createHash } from 'node:crypto';
import { Types, type Model } from 'mongoose';
import type { Logger } from '../../core/logger.js';
import type { AuditLogDoc } from './admin.models.js';

export const GENESIS_HASH = '0'.repeat(64);

/** Keys whose values are never written to the audit log (PII, secrets). */
const REDACT_KEY =
  /(email|phone|password|secret|token|code|otp|totp|dob|name|address|ip$|iphash|hash$|cipher|signature|card|upi|vpa)/i;

/** Copies `value`, replacing anything that looks like PII or a secret with "[redacted]". */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[truncated]';
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Types.ObjectId) return value.toHexString();
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redact(v, depth + 1));
  if (typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        k,
        REDACT_KEY.test(k) ? '[redacted]' : redact(v, depth + 1),
      ]),
    );
  }
  if (typeof value === 'string') return value.slice(0, 500);
  return value;
}

/** Canonical JSON: object keys sorted, so the same entry always hashes the same. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

type Hashable = Omit<AuditLogDoc, '_id' | 'hash'>;

export function entryHash(entry: Hashable): string {
  const body = canonicalJson({
    seq: entry.seq,
    at: entry.at.toISOString(),
    actorId: entry.actorId ? entry.actorId.toHexString() : null,
    actorRole: entry.actorRole,
    action: entry.action,
    targetType: entry.targetType,
    targetId: entry.targetId,
    reason: entry.reason,
    requestId: entry.requestId,
    ipHash: entry.ipHash,
    changes: entry.changes,
    prevHash: entry.prevHash,
  });
  return createHash('sha256').update(body).digest('hex');
}

export interface AuditInput {
  actorId: string | null;
  actorRole: string;
  action: string;
  targetType: string;
  targetId?: string | null | undefined;
  reason?: string | null | undefined;
  requestId?: string | null | undefined;
  ipHash?: string | null | undefined;
  before?: unknown;
  after?: unknown;
}

export interface AuditQuery {
  actorId?: string | undefined;
  action?: string | undefined;
  targetType?: string | undefined;
  targetId?: string | undefined;
  from?: Date | undefined;
  to?: Date | undefined;
  cursor?: number | undefined;
  limit: number;
}

const isDuplicateKey = (err: unknown) => (err as { code?: number } | null)?.code === 11000;

export class AuditService {
  constructor(
    private readonly deps: { model: Model<AuditLogDoc>; logger: Logger; now?: () => Date },
  ) {}

  /**
   * Appends one entry to the hash chain. Concurrent writers race on the unique `seq`; the loser
   * re-reads the head and retries.
   */
  async record(input: AuditInput): Promise<AuditLogDoc> {
    const changes =
      input.before === undefined && input.after === undefined
        ? null
        : {
            ...(input.before !== undefined ? { before: redact(input.before) } : {}),
            ...(input.after !== undefined ? { after: redact(input.after) } : {}),
          };
    for (let attempt = 0; attempt < 20; attempt++) {
      const head = await this.deps.model
        .findOne({}, { seq: 1, hash: 1 })
        .sort({ seq: -1 })
        .lean<Pick<AuditLogDoc, 'seq' | 'hash'>>();
      const entry: Hashable = {
        seq: (head?.seq ?? 0) + 1,
        at: this.deps.now?.() ?? new Date(),
        actorId: input.actorId ? new Types.ObjectId(input.actorId) : null,
        actorRole: input.actorRole,
        action: input.action,
        targetType: input.targetType,
        targetId: input.targetId ?? null,
        reason: input.reason ?? null,
        requestId: input.requestId ?? null,
        ipHash: input.ipHash ?? null,
        changes: changes,
        prevHash: head?.hash ?? GENESIS_HASH,
      };
      // Round-trip through JSON so the stored form hashes the same when re-read.
      entry.changes = entry.changes
        ? (JSON.parse(JSON.stringify(entry.changes)) as AuditLogDoc['changes'])
        : null;
      try {
        const created = await this.deps.model.create({ ...entry, hash: entryHash(entry) });
        return created.toObject();
      } catch (err) {
        if (isDuplicateKey(err)) continue;
        throw err;
      }
    }
    this.deps.logger.error({ action: input.action }, 'audit log append kept colliding');
    throw new Error('audit log is busy; try again');
  }

  async list(q: AuditQuery) {
    const filter: Record<string, unknown> = {};
    if (q.actorId) filter.actorId = new Types.ObjectId(q.actorId);
    if (q.action) filter.action = q.action;
    if (q.targetType) filter.targetType = q.targetType;
    if (q.targetId) filter.targetId = q.targetId;
    if (q.from || q.to) {
      filter.at = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lt: q.to } : {}) };
    }
    if (q.cursor) filter.seq = { $lt: q.cursor };
    const docs = await this.deps.model
      .find(filter)
      .sort({ seq: -1 })
      .limit(q.limit + 1)
      .lean<AuditLogDoc[]>();
    const page = docs.slice(0, q.limit);
    return {
      items: page.map(auditView),
      nextCursor: docs.length > q.limit ? String(page[page.length - 1]?.seq ?? '') : null,
    };
  }

  /** Recomputes every hash in order; reports the first entry that doesn't match. */
  async verifyChain(): Promise<{
    ok: boolean;
    entries: number;
    brokenAtSeq: number | null;
    headHash: string;
  }> {
    let prev = GENESIS_HASH;
    let expectedSeq = 1;
    let entries = 0;
    const cursor = this.deps.model.find({}).sort({ seq: 1 }).lean<AuditLogDoc>().cursor();
    for await (const doc of cursor as AsyncIterable<AuditLogDoc>) {
      entries++;
      const { _id: _ignored, hash, ...rest } = doc;
      if (doc.seq !== expectedSeq || doc.prevHash !== prev || entryHash(rest) !== hash) {
        return { ok: false, entries, brokenAtSeq: doc.seq, headHash: prev };
      }
      prev = hash;
      expectedSeq++;
    }
    return { ok: true, entries, brokenAtSeq: null, headHash: prev };
  }
}

export function auditView(d: AuditLogDoc) {
  return {
    seq: d.seq,
    at: d.at.toISOString(),
    actorId: d.actorId ? d.actorId.toHexString() : null,
    actorRole: d.actorRole,
    action: d.action,
    targetType: d.targetType,
    targetId: d.targetId,
    reason: d.reason,
    requestId: d.requestId,
    changes: d.changes,
    hash: d.hash,
  };
}
