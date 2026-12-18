// Server settings, read once from the environment and checked at start so a
// bad value stops the process with a clear message instead of being ignored.

export interface RateLimitConfig {
  /** Requests per minute per client address on routes that check credentials. */
  authRpm: number;
  /** Requests per minute per client address on routes that read the whole ledger or write records. */
  costlyRpm: number;
  /** Requests per minute per client address on administrative changes. */
  writeRpm: number;
}

export interface AppConfig {
  port: number;
  /** Number of reverse proxies in front of the server whose X-Forwarded-For entries are believed. 0 means none. */
  trustProxyHops: number;
  logLevel: string;
  rateLimit: RateLimitConfig;
  shutdownTimeoutMs: number;
}

export class ConfigError extends Error {}

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'];

function integer(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  if (!/^\d+$/.test(raw.trim())) throw new ConfigError(`${name} must be a whole number between ${min} and ${max}, got "${raw}".`);
  const value = Number(raw);
  if (value < min || value > max) throw new ConfigError(`${name} must be a whole number between ${min} and ${max}, got "${raw}".`);
  return value;
}

export const DEFAULT_RATE_LIMITS: RateLimitConfig = { authRpm: 60, costlyRpm: 60, writeRpm: 60 };

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const underTest = env.NODE_ENV === 'test' || env.VITEST !== undefined;
  const logLevel = (env.LOG_LEVEL ?? (underTest ? 'silent' : 'info')).trim().toLowerCase();
  if (!LOG_LEVELS.includes(logLevel)) {
    throw new ConfigError(`LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')}, got "${env.LOG_LEVEL}".`);
  }

  // A hop count, never "true": trusting every X-Forwarded-For entry lets any
  // caller choose the address that rate limits and the audit log record.
  const trustProxyHops = integer(env, 'TRUST_PROXY', 0, 0, 10);

  return {
    port: integer(env, 'PORT', 4000, 1, 65535),
    trustProxyHops,
    logLevel,
    rateLimit: {
      authRpm: integer(env, 'RATE_LIMIT_AUTH_RPM', DEFAULT_RATE_LIMITS.authRpm, 1, 100000),
      costlyRpm: integer(env, 'RATE_LIMIT_COSTLY_RPM', DEFAULT_RATE_LIMITS.costlyRpm, 1, 100000),
      writeRpm: integer(env, 'RATE_LIMIT_WRITE_RPM', DEFAULT_RATE_LIMITS.writeRpm, 1, 100000),
    },
    shutdownTimeoutMs: integer(env, 'SHUTDOWN_TIMEOUT_MS', 10000, 100, 120000),
  };
}
