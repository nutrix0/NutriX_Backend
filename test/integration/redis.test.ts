import type { Redis } from 'ioredis';
import { AiBudget } from '../../src/ai/budget.js';
import { RedisAiCounterStore } from '../../src/ai/counters.js';
import { AI_GENERATE_JOB_NAME, BullMqAiJobQueue } from '../../src/ai/generation/job-queue.js';
import { AiQuotaService } from '../../src/ai/quota.js';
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
    const throttle = new RedisLoginThrottle(redis, prefix, undefined, 3, 120);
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

  it('AI quota and spend counters are atomic, shared and expire after their window', async () => {
    const store = new RedisAiCounterStore(redis);
    const now = new Date('2026-12-23T10:00:00Z');
    const quota = new AiQuotaService({ store, prefix, now: () => now });
    const results = await Promise.allSettled(
      Array.from({ length: 15 }, () => quota.consume('u1', 'coach_chat')),
    );
    // Free tier: exactly 10 of 15 concurrent chats are allowed.
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(10);
    const key = `${prefix}:ai:quota:u1:chat:2026-12-23`;
    expect(await redis.get(key)).toBe('10');
    expect(await redis.pexpiretime(key)).toBe(Date.parse('2026-12-25T00:00:00Z'));

    const budget = new AiBudget({ store, prefix, dailyBudgetUsd: 0.001, now: () => now });
    await budget.add(600);
    expect(await budget.exhausted()).toBe(false);
    await budget.add(400);
    expect(await budget.exhausted()).toBe(true);
  });

  it('queues AI generation jobs by id only, deduplicated by job id', async () => {
    const queue = createQueue(QueueName.ai, queueConn, queuePrefix(prefix));
    const aiQueue = new BullMqAiJobQueue(queue);
    await aiQueue.enqueue('6763f1c2a1b2c3d4e5f60718');
    await aiQueue.enqueue('6763f1c2a1b2c3d4e5f60718');
    const jobs = await queue.getJobs(['waiting']);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.name).toBe(AI_GENERATE_JOB_NAME);
    expect(jobs[0]?.data).toEqual({ jobId: '6763f1c2a1b2c3d4e5f60718' });
    await queue.obliterate({ force: true });
    await queue.close();
  });
});
