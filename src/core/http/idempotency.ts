import { createHash } from 'node:crypto';
import type { RequestHandler } from 'express';
import { Schema, model, type Model } from 'mongoose';
import { AppError, ErrorCode } from './errors.js';

/**
 * `Idempotency-Key` support for POSTs that clients retry (offline sync, payments, AI jobs).
 * The first response for a (user, key) is stored for 24 hours and replayed for retries with
 * the same body; a different body with the same key is refused.
 */
const idempotencySchema = new Schema(
  {
    userId: { type: String, required: true },
    key: { type: String, required: true },
    route: { type: String, required: true },
    requestHash: { type: String, required: true },
    state: { type: String, enum: ['pending', 'done'], required: true },
    status: { type: Number },
    body: { type: Schema.Types.Mixed },
    createdAt: { type: Date, required: true },
  },
  { collection: 'idempotency_keys', minimize: false, versionKey: false },
);
// Mirrored by migration 20261224000000-workouts.
idempotencySchema.index({ userId: 1, key: 1 }, { unique: true, name: 'user_key_unique' });
idempotencySchema.index({ createdAt: 1 }, { expireAfterSeconds: 86_400, name: 'ttl_24h' });

export type IdempotencyModel = Model<{
  userId: string;
  key: string;
  route: string;
  requestHash: string;
  state: 'pending' | 'done';
  status?: number;
  body?: unknown;
  createdAt: Date;
}>;
export const IdempotencyRecord = model(
  'IdempotencyKey',
  idempotencySchema,
) as unknown as IdempotencyModel;

const KEY_FORMAT = /^[A-Za-z0-9_-]{8,100}$/;
/** A pending entry older than this is treated as abandoned (the request crashed). */
const PENDING_STALE_MS = 60_000;

export interface IdempotencyOptions {
  model?: IdempotencyModel;
  /** Who the key belongs to; requests without a user are not cached. */
  userOf: (req: Parameters<RequestHandler>[0]) => string | undefined;
  now?: () => Date;
}

export function idempotent(opts: IdempotencyOptions): RequestHandler {
  const records = opts.model ?? IdempotencyRecord;
  const now = () => opts.now?.() ?? new Date();

  return async (req, res, next) => {
    const key = req.get('Idempotency-Key');
    const userId = opts.userOf(req);
    if (!key || !KEY_FORMAT.test(key)) {
      throw new AppError(400, ErrorCode.IDEMPOTENCY_KEY_REQUIRED, {
        detail: 'Send an Idempotency-Key header (8–100 letters, digits, - or _).',
      });
    }
    if (!userId) {
      next();
      return;
    }
    const route = `${req.method} ${req.baseUrl}${req.path}`;
    const requestHash = createHash('sha256')
      .update(route)
      .update(JSON.stringify(req.body ?? null))
      .digest('hex');

    const existing = await records.findOne({ userId, key }).lean();
    if (existing) {
      if (existing.requestHash !== requestHash) {
        throw new AppError(422, ErrorCode.IDEMPOTENCY_KEY_REUSED, {
          detail: 'This Idempotency-Key was already used for a different request.',
        });
      }
      if (existing.state === 'done') {
        res.set('Idempotent-Replayed', 'true');
        res.status(existing.status ?? 200).json(existing.body);
        return;
      }
      if (now().getTime() - existing.createdAt.getTime() < PENDING_STALE_MS) {
        throw new AppError(409, ErrorCode.IDEMPOTENCY_IN_PROGRESS, {
          detail: 'The first request with this key is still running; retry shortly.',
          headers: { 'Retry-After': '2' },
        });
      }
      await records.deleteOne({ userId, key, state: 'pending' });
    }

    try {
      await records.create({ userId, key, route, requestHash, state: 'pending', createdAt: now() });
    } catch (err) {
      if ((err as { code?: number }).code === 11000) {
        throw new AppError(409, ErrorCode.IDEMPOTENCY_IN_PROGRESS, {
          detail: 'A request with this key is running; retry shortly.',
          headers: { 'Retry-After': '2' },
        });
      }
      throw err;
    }

    // Store successful responses; forget failures so the client can retry with the same key.
    const json = res.json.bind(res);
    res.json = (body: unknown) => {
      const status = res.statusCode;
      const save =
        status < 400
          ? records.updateOne({ userId, key }, { $set: { state: 'done', status, body } })
          : records.deleteOne({ userId, key });
      save.then(
        () => json(body),
        () => json(body),
      );
      return res;
    };
    // Errors (sent by the error handler) and dropped connections leave nothing behind.
    res.on('close', () => {
      if (!res.writableEnded || res.statusCode >= 400) {
        void records.deleteOne({ userId, key, state: 'pending' });
      }
    });
    next();
  };
}
