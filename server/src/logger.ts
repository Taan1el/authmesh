import pino, { type DestinationStream, type Logger } from 'pino';

export type { Logger } from 'pino';

const REDACTED = '[redacted]';

// Where a secret could end up if a whole request, header set or record were
// ever logged. Nothing logs these today; the list keeps it that way.
const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'res.headers["set-cookie"]',
  'headers.authorization',
  'headers.cookie',
  'authorization',
  'cookie',
  'password',
  'token',
  'secret',
  'plaintext_token',
  'api_key',
  'key_hash',
  '*.authorization',
  '*.cookie',
  '*.password',
  '*.token',
  '*.secret',
  '*.plaintext_token',
  '*.api_key',
  '*.key_hash',
];

// API keys look like am_live_<hex>; sandbox and sample keys use other words
// after the prefix. A bearer value is whatever follows the word Bearer.
const KEY_PATTERN = /am_live_[A-Za-z0-9_.-]+/g;
const BEARER_PATTERN = /\b(Bearer)\s+[^\s"',;]+/gi;

/** Removes API keys and bearer values from text. */
export function scrubSecrets(text: string): string {
  return text.replace(KEY_PATTERN, `am_live_${REDACTED}`).replace(BEARER_PATTERN, `$1 ${REDACTED}`);
}

/** Scrubs every string in a value that is about to be logged. Depth and size are bounded. */
function scrubValue(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return scrubSecrets(value);
  // Errors go to the err serializer as they are; copying them would drop the message and stack.
  if (depth > 5 || value === null || typeof value !== 'object' || value instanceof Error) return value;
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => scrubValue(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = scrubValue(item, depth + 1);
  return out;
}

/**
 * Makes a value that came from a caller safe to put in a log line: control
 * characters, including CR and LF, become spaces, and long values are cut.
 */
export function cleanForLog(value: unknown, max = 200): string {
  const text = typeof value === 'string' ? value : String(value ?? '');
  const flat = text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ');
  return flat.length > max ? `${flat.slice(0, max)}...` : flat;
}

export interface LoggerOptions {
  level?: string;
}

export function createLogger(options: LoggerOptions = {}, destination?: DestinationStream): Logger {
  const config = {
    level: options.level ?? 'info',
    base: { service: 'authmesh' },
    timestamp: pino.stdTimeFunctions.isoTime,
    serializers: {
      err: (error: Error) => {
        const plain = pino.stdSerializers.err(error);
        return { ...plain, message: scrubSecrets(String(plain.message)), stack: plain.stack ? scrubSecrets(plain.stack) : plain.stack };
      },
    },
    redact: { paths: REDACT_PATHS, censor: REDACTED },
    formatters: {
      level: (label: string) => ({ level: label }),
      log: (object: Record<string, unknown>) => scrubValue(object) as Record<string, unknown>,
    },
    hooks: {
      logMethod(this: Logger, args: Parameters<Logger['info']>, method: (...rest: unknown[]) => void) {
        // The message is the first string argument; scrub it like the fields.
        const next = args.map((arg) => (typeof arg === 'string' ? scrubSecrets(arg) : arg));
        method.apply(this, next);
      },
    },
  };
  return destination ? pino(config, destination) : pino(config);
}
