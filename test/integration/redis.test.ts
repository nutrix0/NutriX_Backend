import type { Redis } from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { redisRateLimitStore } from '../../src/core/middleware/rate-limit.js';
import { createQueue, createWorker, QueueName, queuePrefix } from '../../src/core/queue/queues.js';
import { closeRedis, createRedis, pingRedis } from '../../src/core/redis/redis.js';
import { RedisLoginThrottle } from '../../src/modules/auth/login-throttle.js';
import { RedisRevocationList } from '../../src/modules/auth/revocation.js';
import { EMAIL_JOB_NAME, QueueEmailOutbox } from '../../src/modules/email/email.outbox.js';
import {
  HEARTBEAT_JOB_NAME,
  heartbeatKey,
  readHeartbeat,
  writeHeartbeat,
} from '../../src/modules/system/worker-heartbeat.js';
import { buildTestApp, silentLogger } from '../helpers/fixtures.js';

const url = process.env.TEST_REDIS_URL;
// A unique namespace per run so parallel CI jobs and leftovers never collide.
const prefix = `nutrix-test-${process.pid}-${Date.now()}`;

describe.skipIf(!url)('redis integration (set TEST_REDIS_URL to run)', () => {
  let redis: Redis;
  let queueConn: Redis;

  beforeAll(() => {
    redis = createRedis(url!, silentLogger, { name: 'test' });
    queueConn = createRedis(url!, silentLogger, { name: 'test-queue', forQueue: true });
  });

  afterAll(async () => {
    const keys = await redis.keys(`${prefix}*`);
    if (keys.length) await redis.del(...keys);
    await closeRedis(redis);
    await closeRedis(queueConn);
  });

  it('pings', async () => {
    await expect(pingRedis(redis)).resolves.toBeUndefined();
  });

  it('shares rate-limit counters across app instances (replicas)', async () => {
    const env = { RATE_LIMIT_GLOBAL_PER_MIN: 2 };
    const replicaA = buildTestApp({
      env,
      rateLimitStore: (name) => redisRateLimitStore(redis, `${prefix}:rl:${name}:`),
    });
    const replicaB = buildTestApp({
      env,
      rateLimitStore: (name) => redisRateLimitStore(redis, `${prefix}:rl:${name}:`),
    });

    await request(replicaA).get('/v1/config/app').expect(200);
    await request(replicaB).get('/v1/config/app').expect(200);
    const limited = await request(replicaA).get('/v1/config/app').expect(429);
    expect(limited.body.code).toBe('RATE_LIMITED');
  });

  it('writes and reads the worker heartbeat with a TTL', async () => {
    expect(await readHeartbeat(redis, prefix)).toBeNull();
    const beat = await writeHeartbeat(redis, prefix, new Date('2026-12-22T10:00:00Z'));
    expect(await readHeartbeat(redis, prefix)).toEqual(beat);
    const ttl = await redis.ttl(heartbeatKey(prefix));
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(90);
  });

  it('processes a heartbeat job end to end through BullMQ', async () => {
    await redis.del(heartbeatKey(prefix));
    const bullPrefix = queuePrefix(prefix);
    const queue = createQueue(QueueName.system, queueConn, bullPrefix);
    const worker = createWorker(
      QueueName.system,
      async (job) => {
        if (job.name !== HEARTBEAT_JOB_NAME) throw new Error('unexpected job');
        return writeHeartbeat(queueConn, prefix);
      },
      queueConn,
      bullPrefix,
    );

    const completed = new Promise<void>((resolve, reject) => {
      worker.once('completed', () => {
        resolve();
      });
      worker.once('failed', (_job, err) => {
        reject(err);
      });
    });
    await queue.add(HEARTBEAT_JOB_NAME, {});
    await completed;

    expect(await readHeartbeat(redis, prefix)).not.toBeNull();
    await worker.close();
    await queue.obliterate({ force: true });
    await queue.close();
  });

  it('remembers revoked sessions until their access tokens would expire', async () => {
    const list = new RedisRevocationList(redis, prefix);
    await list.revoke(['s1', 's2'], 60);
    expect(await list.isRevoked('s1')).toBe(true);
    expect(await list.isRevoked('s3')).toBe(false);
    const ttl = await redis.ttl(`${prefix}:revoked-session:s2`);
    expect(ttl).toBeGreaterThan(50);
    expect(ttl).toBeLessThanOrEqual(60);
  });

  it('locks an account after the failure limit and unlocks on reset', async () => {
    const throttle = new RedisLoginThrottle(redis, prefix, 3, 120);
    for (let i = 0; i < 2; i++) await throttle.recordFailure('acct');
    expect(await throttle.lockedFor('acct')).toBe(0);
    await throttle.recordFailure('acct');
    const locked = await throttle.lockedFor('acct');
    expect(locked).toBeGreaterThan(100);
    await throttle.reset('acct');
    expect(await throttle.lockedFor('acct')).toBe(0);
  });

  it('queues emails without keeping delivered jobs', async () => {
    const queue = createQueue(QueueName.email, queueConn, queuePrefix(prefix));
    await new QueueEmailOutbox(queue).enqueue({
      template: 'verify_email',
      to: 'a@example.com',
      locale: 'en',
      data: { code: '123456', ttlMinutes: 15 },
    });
    const [job] = await queue.getJobs(['waiting']);
    expect(job?.name).toBe(EMAIL_JOB_NAME);
    expect(job?.opts.removeOnComplete).toBe(true);
    await queue.obliterate({ force: true });
    await queue.close();
  });
});
