import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { AuditRepository } from '../src/repositories/audit.repository.js';
import { initializeSchema, migrateDatabase, schemaVersion, SCHEMA_VERSION, ledgerOrder } from '../src/db/schema.js';
import { calculateAuditHash, GENESIS_HASH } from '../src/utils/crypto.js';

function event(n: number) {
  return {
    actor_type: 'user' as const,
    actor_id: `actor-${n}`,
    actor_name: `Actor ${n}`,
    action: `thing.done`,
    resource: 'users',
    status: 'granted' as const,
    details: { n },
  };
}

describe('audit ledger order', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-01T10:00:00.000Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps the chain valid when events are written in the same millisecond', () => {
    const db = new DatabaseSync(':memory:');
    initializeSchema(db);
    const repo = new AuditRepository(db);

    const first = repo.recordAuditEvent(event(1));
    const second = repo.recordAuditEvent(event(2));
    const third = repo.recordAuditEvent(event(3));

    expect(second.created_at).toBe(first.created_at);
    expect(third.created_at).toBe(first.created_at);
    expect(first.prev_hash).toBe(GENESIS_HASH);
    expect(second.prev_hash).toBe(first.hash);
    expect(third.prev_hash).toBe(second.hash);
    expect(repo.verifyAuditChain()).toEqual({ valid: true, totalBlocks: 3 });
    expect(repo.listAuditEvents().map((e) => e.id)).toEqual([third.id, second.id, first.id]);
    expect(repo.getLatestAuditHash()).toBe(third.hash);
  });

  it('keeps the chain valid when the clock steps backwards between events', () => {
    const db = new DatabaseSync(':memory:');
    initializeSchema(db);
    const repo = new AuditRepository(db);

    repo.recordAuditEvent(event(1));
    vi.setSystemTime(new Date('2026-03-01T09:59:59.000Z'));
    repo.recordAuditEvent(event(2));
    vi.setSystemTime(new Date('2026-03-01T10:00:01.000Z'));
    repo.recordAuditEvent(event(3));

    expect(repo.verifyAuditChain()).toEqual({ valid: true, totalBlocks: 3 });
  });

  it('still detects a changed entry', () => {
    const db = new DatabaseSync(':memory:');
    initializeSchema(db);
    const repo = new AuditRepository(db);
    repo.recordAuditEvent(event(1));
    const second = repo.recordAuditEvent(event(2));
    repo.recordAuditEvent(event(3));

    db.prepare("UPDATE audit_ledger SET details = '{\"n\":99}' WHERE id = ?;").run(second.id);
    expect(repo.verifyAuditChain()).toEqual({ valid: false, totalBlocks: 3, brokenBlockId: second.id });
  });

  it('numbers entries 1, 2, 3 and refuses a duplicate sequence number', () => {
    const db = new DatabaseSync(':memory:');
    initializeSchema(db);
    const repo = new AuditRepository(db);
    repo.recordAuditEvent(event(1));
    repo.recordAuditEvent(event(2));
    const seqs = (db.prepare('SELECT seq FROM audit_ledger ORDER BY seq;').all() as Array<{ seq: number }>).map((r) => r.seq);
    expect(seqs).toEqual([1, 2]);
    expect(() => db.prepare('UPDATE audit_ledger SET seq = 1 WHERE seq = 2;').run()).toThrow(/UNIQUE/);
  });

  it('rolls the write back when the insert fails, so the next event chains correctly', () => {
    const db = new DatabaseSync(':memory:');
    initializeSchema(db);
    const repo = new AuditRepository(db);
    const first = repo.recordAuditEvent(event(1));
    expect(() => repo.recordAuditEvent({ ...event(2), actor_id: undefined as unknown as string })).toThrow();
    const next = repo.recordAuditEvent(event(3));
    expect(next.prev_hash).toBe(first.hash);
    expect(repo.verifyAuditChain().valid).toBe(true);
  });
});

describe('schema versions', () => {
  const oldSchema = readFileSync(new URL('./fixtures/schema-v1.1.0.sql', import.meta.url), 'utf8');

  function insertOld(db: DatabaseSync, rows: Array<{ id: string; prev: string; createdAt: string; n: number }>): string[] {
    const hashes: string[] = [];
    for (const row of rows) {
      const details = JSON.stringify({ n: row.n });
      const hash = calculateAuditHash({ prev_hash: row.prev, actor_id: 'a', action: 'x', resource: 'users', status: 'granted', created_at: row.createdAt, details });
      db.prepare(
        `INSERT INTO audit_ledger (id, actor_type, actor_id, actor_name, action, resource, status, ip_address, user_agent, details, prev_hash, hash, created_at)
         VALUES (?, 'user', 'a', 'A', 'x', 'users', 'granted', '127.0.0.1', 'test', ?, ?, ?, ?);`
      ).run(row.id, details, row.prev, hash, row.createdAt);
      hashes.push(hash);
    }
    return hashes;
  }

  it('upgrades an unversioned 1.1.0 database and numbers the old ledger in chain order', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(oldSchema);
    expect(schemaVersion(db)).toBe(0);

    // Three entries; the clock stepped back for the second and two share a millisecond.
    const a = 'a-first';
    const b = 'b-second';
    const c = 'c-third';
    const [ha] = insertOld(db, [{ id: a, prev: GENESIS_HASH, createdAt: '2026-03-01T10:00:05.000Z', n: 1 }]);
    const [hb] = insertOld(db, [{ id: b, prev: ha, createdAt: '2026-03-01T10:00:04.000Z', n: 2 }]);
    insertOld(db, [{ id: c, prev: hb, createdAt: '2026-03-01T10:00:04.000Z', n: 3 }]);

    expect(migrateDatabase(db)).toBe(SCHEMA_VERSION);
    expect(schemaVersion(db)).toBe(SCHEMA_VERSION);

    const order = (db.prepare('SELECT id FROM audit_ledger ORDER BY seq;').all() as Array<{ id: string }>).map((r) => r.id);
    expect(order).toEqual([a, b, c]);
    expect(new AuditRepository(db).verifyAuditChain()).toEqual({ valid: true, totalBlocks: 3 });

    // New events continue the numbering and the chain.
    const next = new AuditRepository(db).recordAuditEvent(event(4));
    expect(next.prev_hash).toBe((db.prepare("SELECT hash FROM audit_ledger WHERE id = 'c-third';").get() as { hash: string }).hash);
    expect(new AuditRepository(db).verifyAuditChain()).toEqual({ valid: true, totalBlocks: 4 });
  });

  it('applies each step once: running it again changes nothing', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(oldSchema);
    migrateDatabase(db);
    const before = db.prepare('SELECT sql FROM sqlite_master ORDER BY name;').all();
    expect(migrateDatabase(db)).toBe(SCHEMA_VERSION);
    expect(db.prepare('SELECT sql FROM sqlite_master ORDER BY name;').all()).toEqual(before);
  });

  it('creates a new database at the current version', () => {
    const db = new DatabaseSync(':memory:');
    expect(schemaVersion(db)).toBe(0);
    migrateDatabase(db);
    expect(schemaVersion(db)).toBe(SCHEMA_VERSION);
  });

  it('leaves the database as it was when a step fails', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(oldSchema);
    // A table that already has the index's name makes the sequence step fail after it added the column.
    db.exec('CREATE TABLE idx_audit_seq (x INTEGER);');
    expect(() => migrateDatabase(db)).toThrow();
    expect(schemaVersion(db)).toBe(1);
    const columns = (db.prepare("PRAGMA table_info('audit_ledger');").all() as Array<{ name: string }>).map((c) => c.name);
    expect(columns).not.toContain('seq');
  });

  it('refuses a database from a newer build instead of guessing', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1};`);
    expect(() => migrateDatabase(db)).toThrow(/newer build/);
  });

  it('falls back to time order when the chain links cannot all be followed', () => {
    const rows = [
      { id: 'late', prev_hash: 'x1', hash: 'h1', created_at: '2026-03-01T10:00:02.000Z' },
      { id: 'early', prev_hash: 'x2', hash: 'h2', created_at: '2026-03-01T10:00:01.000Z' },
    ];
    expect(ledgerOrder(rows)).toEqual(['early', 'late']);
  });
});
