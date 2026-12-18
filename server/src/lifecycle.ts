import type { Server } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import type { Logger } from './logger.js';
import type { ReadinessState } from './app.js';

export interface LifecycleOptions {
  server: Pick<Server, 'close' | 'closeIdleConnections' | 'closeAllConnections'>;
  db: Pick<DatabaseSync, 'close'>;
  logger: Logger;
  readiness: ReadinessState;
  timeoutMs: number;
  /** Ends the process. Replaced in tests so the test process keeps running. */
  exit?: (code: number) => void;
}

/**
 * Builds the shutdown routine for SIGTERM and SIGINT: stop reporting ready,
 * stop accepting connections, drop idle keep-alive connections, close the
 * database once the server has drained, and give up after a timeout.
 * Calling it again while it runs does nothing.
 */
export function createShutdown(options: LifecycleOptions): (signal: string) => void {
  const { server, db, logger, readiness, timeoutMs } = options;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  let started = false;

  return (signal: string): void => {
    if (started) return;
    started = true;
    readiness.shuttingDown = true;
    logger.info({ event: 'shutdown.started', signal }, 'shutting down');

    const forced = setTimeout(() => {
      logger.error({ event: 'shutdown.forced', timeout_ms: timeoutMs }, 'shutdown timed out, closing remaining connections');
      server.closeAllConnections();
      exit(1);
    }, timeoutMs);
    forced.unref();

    server.close((error?: Error) => {
      clearTimeout(forced);
      let code = error ? 1 : 0;
      try {
        db.close();
      } catch (closeError) {
        logger.error({ event: 'shutdown.database_close_failed', err: closeError }, 'database did not close cleanly');
        code = 1;
      }
      logger.info({ event: 'shutdown.completed', exit_code: code }, 'shutdown complete');
      exit(code);
    });
    // Connections with no request in flight would hold the server open until their keep-alive ends.
    server.closeIdleConnections();
  };
}
