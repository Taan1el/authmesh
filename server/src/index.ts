import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { createShutdown } from './lifecycle.js';

const config = loadConfig();
const logger = createLogger({ level: config.logLevel });

const { app, db, readiness } = createApp(undefined, true, { config, logger });

const server = app.listen(config.port, () => {
  logger.info(
    { event: 'startup', port: config.port, node: process.version, trust_proxy_hops: config.trustProxyHops, log_level: config.logLevel },
    'AuthMesh gateway listening'
  );
});

const shutdown = createShutdown({ server, db, logger, readiness, timeoutMs: config.shutdownTimeoutMs });
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('uncaughtException', (err) => {
  logger.fatal({ event: 'process.uncaught_exception', err }, 'uncaught exception');
  shutdown('uncaughtException');
});
process.on('unhandledRejection', (reason) => {
  logger.error({ event: 'process.unhandled_rejection', err: reason }, 'unhandled promise rejection');
});
