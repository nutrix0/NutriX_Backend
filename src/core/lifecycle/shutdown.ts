import type { Logger } from '../logger.js';

export interface ShutdownStep {
  name: string;
  run: () => Promise<void>;
}

/**
 * Runs cleanup steps in order on SIGTERM/SIGINT (or a fatal error), then exits.
 * A hard timeout guarantees the process ends even if a step hangs.
 */
export function registerShutdown(logger: Logger, steps: ShutdownStep[], timeoutMs: number) {
  let shuttingDown = false;

  const shutdown = async (reason: string, exitCode: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ reason }, 'shutting down');

    const timer = setTimeout(() => {
      logger.error({ timeoutMs }, 'shutdown timed out; forcing exit');
      process.exit(1);
    }, timeoutMs);
    timer.unref();

    for (const step of steps) {
      try {
        await step.run();
        logger.info({ step: step.name }, 'shutdown step complete');
      } catch (err) {
        logger.error({ err, step: step.name }, 'shutdown step failed');
        exitCode = 1;
      }
    }
    logger.flush();
    process.exit(exitCode);
  };

  process.once('SIGTERM', () => void shutdown('SIGTERM', 0));
  process.once('SIGINT', () => void shutdown('SIGINT', 0));
  process.on('unhandledRejection', (err) => {
    logger.fatal({ err }, 'unhandled promise rejection');
    void shutdown('unhandledRejection', 1);
  });
  process.on('uncaughtException', (err) => {
    logger.fatal({ err }, 'uncaught exception');
    void shutdown('uncaughtException', 1);
  });

  return shutdown;
}
