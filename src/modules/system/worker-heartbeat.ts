import os from 'node:os';
import type { Redis } from 'ioredis';

/** The worker refreshes its heartbeat every 30s; it is considered down after 90s of silence. */
export const HEARTBEAT_INTERVAL_MS = 30_000;
export const HEARTBEAT_TTL_SEC = 90;
export const HEARTBEAT_JOB_NAME = 'heartbeat';
export const HEARTBEAT_SCHEDULER_ID = 'system-heartbeat';

export function heartbeatKey(redisKeyPrefix: string): string {
  return `${redisKeyPrefix}:worker:heartbeat`;
}

export interface Heartbeat {
  at: string;
  hostname: string;
  pid: number;
}

export async function writeHeartbeat(redis: Redis, redisKeyPrefix: string, now = new Date()) {
  const beat: Heartbeat = { at: now.toISOString(), hostname: os.hostname(), pid: process.pid };
  await redis.set(heartbeatKey(redisKeyPrefix), JSON.stringify(beat), 'EX', HEARTBEAT_TTL_SEC);
  return beat;
}

/** Returns the last heartbeat, or null when no worker has reported within the TTL. */
export async function readHeartbeat(
  redis: Redis,
  redisKeyPrefix: string,
): Promise<Heartbeat | null> {
  const raw = await redis.get(heartbeatKey(redisKeyPrefix));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Heartbeat;
  } catch {
    return null;
  }
}
