export interface ReadinessCheck {
  name: string;
  /** A failing required check makes `/readyz` return 503 (pull the instance from rotation). */
  required: boolean;
  /** Resolves (optionally with details) when healthy; throws when not. */
  check: () => Promise<Record<string, unknown> | undefined>;
}

export interface CheckResult {
  status: 'up' | 'down';
  required: boolean;
  latencyMs: number;
  details?: Record<string, unknown>;
  error?: string;
}

export interface ReadinessReport {
  ready: boolean;
  checks: Record<string, CheckResult>;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    clearTimeout(timer);
  });
}

/** Runs all checks concurrently, each bounded by `timeoutMs`. */
export async function runReadiness(
  checks: readonly ReadinessCheck[],
  timeoutMs = 2_000,
): Promise<ReadinessReport> {
  const entries = await Promise.all(
    checks.map(async (c): Promise<[string, CheckResult]> => {
      const started = performance.now();
      try {
        const details = await withTimeout(c.check(), timeoutMs);
        const result: CheckResult = {
          status: 'up',
          required: c.required,
          latencyMs: Math.round(performance.now() - started),
        };
        if (details) result.details = details;
        return [c.name, result];
      } catch (err) {
        return [
          c.name,
          {
            status: 'down',
            required: c.required,
            latencyMs: Math.round(performance.now() - started),
            // Only the message: connection errors can include hosts but never credentials.
            error: err instanceof Error ? err.message : 'check failed',
          },
        ];
      }
    }),
  );
  const results = Object.fromEntries(entries);
  const ready = entries.every(([, r]) => r.status === 'up' || !r.required);
  return { ready, checks: results };
}
