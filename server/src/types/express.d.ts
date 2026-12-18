import type { Logger } from 'pino';

declare global {
  namespace Express {
    interface Request {
      /** Identifier of this request, also sent back as X-Request-Id. */
      id: string;
      /** Logger that stamps every line with the request id. */
      log: Logger;
    }
  }
}

export {};
