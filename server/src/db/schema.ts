import { DatabaseSync } from 'node:sqlite';
import { GENESIS_HASH } from '../utils/crypto.js';

// Schema changes are numbered steps. The number applied so far is kept in
// SQLite's own `PRAGMA user_version`; each step runs once, in order, inside
// a transaction together with the version bump, so a failed step leaves the
// database exactly as it was. Never edit a step that has shipped: add the next.

type Migration = (db: DatabaseSync) => void;

/** Version 1 is the schema as released in 1.0.0 and 1.1.0, which had no version number. Every statement is IF NOT EXISTS, so an older database that already has these tables passes through it unchanged. */
const baseline: Migration = (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS roles (
      name TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      description TEXT NOT NULL,
      permissions TEXT NOT NULL, -- JSON string array
      is_system INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      role TEXT NOT NULL REFERENCES roles(name) ON UPDATE CASCADE,
      status TEXT NOT NULL DEFAULT 'active',
      mfa_enabled INTEGER NOT NULL DEFAULT 0,
      last_login_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
    CREATE INDEX IF NOT EXISTS idx_users_role ON users(role);

    CREATE TABLE IF NOT EXISTS api_keys (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      key_prefix TEXT NOT NULL,
      key_hash TEXT UNIQUE NOT NULL,
      scopes TEXT NOT NULL, -- JSON string array
      created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      rate_limit_rpm INTEGER NOT NULL DEFAULT 60,
      last_used_at TEXT,
      expires_at TEXT,
      revoked_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_keys_hash ON api_keys(key_hash);
    CREATE INDEX IF NOT EXISTS idx_keys_created_by ON api_keys(created_by);

    CREATE TABLE IF NOT EXISTS audit_ledger (
      id TEXT PRIMARY KEY,
      actor_type TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      actor_name TEXT NOT NULL,
      action TEXT NOT NULL,
      resource TEXT NOT NULL,
      status TEXT NOT NULL,
      ip_address TEXT NOT NULL,
      user_agent TEXT NOT NULL,
      details TEXT NOT NULL, -- JSON string
      prev_hash TEXT NOT NULL,
      hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_audit_created_at ON audit_ledger(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_actor ON audit_ledger(actor_id);
    CREATE INDEX IF NOT EXISTS idx_audit_resource ON audit_ledger(resource);
  `);
};

interface LedgerRow {
  id: string;
  prev_hash: string;
  hash: string;
  created_at: string;
}

/**
 * Orders ledger rows as they were written. Each row names the hash of the one
 * before it, so following those links from the genesis hash recovers the true
 * order even where two rows share a millisecond. If the links do not cover
 * every row (the ledger was edited), the time order, then insertion order, is used.
 */
export function ledgerOrder(rows: LedgerRow[]): string[] {
  const byPrev = new Map<string, LedgerRow[]>();
  for (const row of rows) byPrev.set(row.prev_hash, [...(byPrev.get(row.prev_hash) ?? []), row]);

  const walked: string[] = [];
  const seen = new Set<string>();
  let cursor = GENESIS_HASH;
  for (;;) {
    const next = (byPrev.get(cursor) ?? []).filter((row) => !seen.has(row.id));
    if (next.length !== 1) break;
    walked.push(next[0].id);
    seen.add(next[0].id);
    cursor = next[0].hash;
  }
  if (walked.length === rows.length) return walked;

  return rows
    .slice()
    .sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0))
    .map((row) => row.id);
}

/**
 * Version 2 gives every ledger row a stored sequence number. Time cannot order
 * the chain: two events in the same millisecond have the same `created_at`,
 * and reading them back in a different order than they were written breaks
 * the hash links. Existing rows are numbered in their chain order.
 */
const auditSequence: Migration = (db) => {
  db.exec('ALTER TABLE audit_ledger ADD COLUMN seq INTEGER;');
  // rowid is read in the same query so rows with equal times keep insertion order when the links cannot be followed.
  const rows = db.prepare('SELECT id, prev_hash, hash, created_at FROM audit_ledger ORDER BY created_at ASC, rowid ASC;').all() as unknown as LedgerRow[];
  const update = db.prepare('UPDATE audit_ledger SET seq = ? WHERE id = ?;');
  ledgerOrder(rows).forEach((id, index) => { update.run(index + 1, id); });
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_audit_seq ON audit_ledger(seq);');
};

export const MIGRATIONS: readonly Migration[] = [baseline, auditSequence];
export const SCHEMA_VERSION = MIGRATIONS.length;

export function schemaVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version;').get() as { user_version: number };
  return row.user_version;
}

/** Brings the database up to the current schema. Safe to call on every start. */
export function migrateDatabase(db: DatabaseSync): number {
  const current = schemaVersion(db);
  if (current > SCHEMA_VERSION) {
    throw new Error(
      `This database is at schema version ${current}, but this build of AuthMesh only knows up to ${SCHEMA_VERSION}. Run a newer build, or restore a backup made before the upgrade.`
    );
  }
  for (let version = current + 1; version <= SCHEMA_VERSION; version += 1) {
    db.exec('BEGIN IMMEDIATE;');
    try {
      MIGRATIONS[version - 1](db);
      // PRAGMA does not take bound parameters. The number comes from the loop above, never from input.
      db.exec('PRAGMA user_version = ' + String(Math.trunc(version)) + ';');
      db.exec('COMMIT;');
    } catch (error) {
      db.exec('ROLLBACK;');
      throw error;
    }
  }
  return SCHEMA_VERSION;
}

/** Kept under its old name for callers that only want "make the schema current". */
export function initializeSchema(db: DatabaseSync): void {
  migrateDatabase(db);
}
