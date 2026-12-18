import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDatabase } from '../src/db/database.js';
import { migrateDatabase } from '../src/db/schema.js';

function pragma(db: ReturnType<typeof createDatabase>, name: string): unknown {
  const row = db.prepare(`PRAGMA ${name};`).get() as Record<string, unknown>;
  return Object.values(row)[0];
}

describe('SQLite connection settings', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'authmesh-db-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('sets WAL, synchronous NORMAL, a 5 second busy timeout and foreign keys on a file database', () => {
    const db = createDatabase(join(dir, 'a.db'));
    expect(pragma(db, 'journal_mode')).toBe('wal');
    expect(pragma(db, 'synchronous')).toBe(1);
    expect(pragma(db, 'busy_timeout')).toBe(5000);
    expect(pragma(db, 'foreign_keys')).toBe(1);
    db.close();
  });

  it('applies them again to every new connection', () => {
    const path = join(dir, 'b.db');
    createDatabase(path).close();
    const second = createDatabase(path);
    expect(pragma(second, 'synchronous')).toBe(1);
    expect(pragma(second, 'busy_timeout')).toBe(5000);
    expect(pragma(second, 'foreign_keys')).toBe(1);
    second.close();
  });

  it('refuses a key row that points at no user, and a user with an unknown role', () => {
    const db = createDatabase(':memory:');
    migrateDatabase(db);
    expect(() =>
      db.prepare(
        `INSERT INTO api_keys (id, name, key_prefix, key_hash, scopes, created_by, created_at)
         VALUES ('k1', 'orphan', 'am_live_x', 'h1', '[]', 'no-such-user', '2026-01-01T00:00:00Z');`
      ).run()
    ).toThrow(/FOREIGN KEY/);
    expect(() =>
      db.prepare(
        `INSERT INTO users (id, email, name, role, last_login_at, created_at)
         VALUES ('u1', 'a@b.test', 'A', 'no-such-role', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');`
      ).run()
    ).toThrow(/FOREIGN KEY/);
    db.close();
  });

  it('removes a user\'s keys with the user', () => {
    const db = createDatabase(':memory:');
    migrateDatabase(db);
    db.exec(`INSERT INTO roles (name, display_name, description, permissions) VALUES ('r', 'R', 'r', '[]');`);
    db.exec(`INSERT INTO users (id, email, name, role, last_login_at, created_at) VALUES ('u1', 'a@b.test', 'A', 'r', 'x', 'x');`);
    db.exec(`INSERT INTO api_keys (id, name, key_prefix, key_hash, scopes, created_by, created_at) VALUES ('k1', 'k', 'p', 'h', '[]', 'u1', 'x');`);
    db.exec(`DELETE FROM users WHERE id = 'u1';`);
    expect((db.prepare('SELECT COUNT(*) AS c FROM api_keys;').get() as { c: number }).c).toBe(0);
    db.close();
  });
});
