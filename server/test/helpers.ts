import { createApp, type AppContext, type AppOptions } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';

export interface TestApp extends AppContext {
  /** Every log line the app wrote, parsed. */
  logs: Array<Record<string, any>>;
  /** The raw text of the log, for checks that something never appears in it. */
  rawLog: () => string;
}

/** An app on its own in-memory database with a logger that records instead of printing. */
export function makeApp(options: { env?: NodeJS.ProcessEnv; seed?: boolean; level?: string } = {}): TestApp {
  const chunks: string[] = [];
  const logger = createLogger({ level: options.level ?? 'info' }, { write: (line: string) => { chunks.push(line); } });
  const config = loadConfig({ NODE_ENV: 'test', ...options.env });
  const context = createApp(':memory:', options.seed ?? true, { config, logger } as AppOptions);
  return {
    ...context,
    get logs() {
      return chunks.join('').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    },
    rawLog: () => chunks.join(''),
  } as TestApp;
}

export const OWNER = 'owner';

/** Looks up a seeded user's id by role. */
export async function userIdByRole(app: any, role: string): Promise<string> {
  const request = (await import('supertest')).default;
  const res = await request(app).get('/api/users');
  return res.body.data.find((u: any) => u.role === role).id;
}

/** Creates a key through the API and returns its one-time token. */
export async function createKey(app: any, scopes: string[], extra: Record<string, unknown> = {}): Promise<{ token: string; id: string }> {
  const request = (await import('supertest')).default;
  const res = await request(app).post('/api/keys').send({ name: 'Test key', scopes, ...extra });
  return { token: res.body.data.plaintext_token, id: res.body.data.id };
}
