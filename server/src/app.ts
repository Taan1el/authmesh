import express, { Express, NextFunction, Request, Response } from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createDatabase } from './db/database.js';
import { migrateDatabase } from './db/schema.js';
import { seedDatabase } from './db/seed.js';
import { createApiRouter } from './routes/api.routes.js';
import { loadConfig, type AppConfig } from './config.js';
import { createLogger, type Logger } from './logger.js';
import { requestContext } from './middleware/request-context.js';
import { noStoreForApi, securityHeaders } from './middleware/security.js';
import { requireJsonBody } from './middleware/content-type.js';
import { sendProblem } from './utils/problem.js';

/** Largest legitimate request body: a key or role with up to 100 permissions is about 7 KB. */
export const JSON_BODY_LIMIT = '16kb';

export interface AppOptions {
  config?: AppConfig;
  logger?: Logger;
}

/** What the lifecycle code needs to know about the running app. */
export interface ReadinessState {
  shuttingDown: boolean;
}

export interface AppContext {
  app: Express;
  db: DatabaseSync;
  logger: Logger;
  config: AppConfig;
  readiness: ReadinessState;
}

export function createApp(dbPath?: string, shouldSeed = true, options: AppOptions = {}): AppContext {
  const config = options.config ?? loadConfig();
  const logger = options.logger ?? createLogger({ level: config.logLevel });
  const readiness: ReadinessState = { shuttingDown: false };

  const app = express();
  app.disable('x-powered-by');
  // A hop count from TRUST_PROXY, or off. Never `true`: that would let any
  // caller pick the address that rate limits and the audit ledger record.
  app.set('trust proxy', config.trustProxyHops > 0 ? config.trustProxyHops : false);

  // No CORS: the console is served by this same server, and the dev server
  // proxies /api, so no other origin needs to call it from a browser.
  app.use(requestContext(logger));
  app.use(...securityHeaders());
  app.use('/api', noStoreForApi);

  const db = createDatabase(dbPath);
  migrateDatabase(db);
  if (shouldSeed) {
    seedDatabase(db);
  }

  // Liveness is cheap and touches nothing. Readiness asks the database, and
  // turns to 503 as soon as shutdown starts so a load balancer stops sending traffic.
  app.get('/livez', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ status: 'alive' });
  });
  app.get('/readyz', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (readiness.shuttingDown) {
      res.status(503).json({ status: 'shutting_down' });
      return;
    }
    try {
      db.prepare('SELECT 1;').get();
      res.json({ status: 'ready' });
    } catch (err) {
      req.log.error({ event: 'readiness.failed', err }, 'database check failed');
      res.status(503).json({ status: 'unavailable' });
    }
  });

  app.use('/api', requireJsonBody);
  // Compressed request bodies are refused (415): no client sends one, and
  // reading them is what the body-parser advisory GHSA-27r3-jxmh-p828 is about.
  app.use(express.json({ limit: JSON_BODY_LIMIT, inflate: false }));

  // Mount API router
  app.use('/api', createApiRouter(db, config.rateLimit));

  // Unknown API paths answer in the same problem format as every other error.
  app.use('/api', (req, res) => {
    sendProblem(req, res, 404, { code: 'not-found', detail: 'There is no such API route. Check the method and path against the API reference.' });
  });

  // Serve static client bundle in production if built
  const clientDist = path.resolve(process.cwd(), '../client/dist');
  if (fs.existsSync(clientDist)) {
    app.use(express.static(clientDist));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api')) return next();
      res.sendFile(path.join(clientDist, 'index.html'));
    });
  }

  app.use((req, res) => {
    sendProblem(req, res, 404, { code: 'not-found', detail: 'There is nothing at this address.' });
  });

  // The one error handler. Errors are logged on the server only; the client
  // never sees raw error text, a stack trace, SQL or a file path.
  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);

    // Errors from the body parser carry a status and a type; everything else is a 500.
    const parsed = err as { status?: number; statusCode?: number; type?: string };
    const status = parsed.status ?? parsed.statusCode;
    if (parsed.type === 'entity.too.large') {
      req.log.warn({ event: 'request.rejected', status: 413 }, 'request body too large');
      return sendProblem(req, res, 413, {
        code: 'payload-too-large',
        detail: `The request body is larger than the ${JSON_BODY_LIMIT} this API accepts. Send less data.`,
      });
    }
    if (parsed.type === 'entity.parse.failed') {
      req.log.warn({ event: 'request.rejected', status: 400 }, 'request body is not valid JSON');
      return sendProblem(req, res, 400, {
        code: 'invalid-json',
        detail: 'The request body is not valid JSON. Check for a missing quote, comma or bracket.',
      });
    }
    if (parsed.type === 'charset.unsupported' || parsed.type === 'encoding.unsupported') {
      return sendProblem(req, res, 415, {
        code: 'unsupported-media-type',
        detail: 'Send the request body as UTF-8 JSON without compression.',
      });
    }
    if (typeof status === 'number' && status >= 400 && status < 500) {
      return sendProblem(req, res, status, { code: 'invalid-request', detail: 'The request could not be processed. Check it and try again.' });
    }

    req.log.error({ event: 'request.failed', err }, 'unhandled server error');
    sendProblem(req, res, 500, {
      code: 'internal-error',
      detail: 'The server could not complete the request. Try again, and quote the request id if it keeps happening.',
      error: 'Internal server error',
    });
  });

  return { app, db, logger, config, readiness };
}
