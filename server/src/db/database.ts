import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import fs from 'node:fs';

/** Settings every connection needs. They are per connection in SQLite, so they are applied each time one opens. */
export function applyConnectionSettings(db: DatabaseSync): void {
  // WAL lets readers and the writer work at once; NORMAL syncs at checkpoints,
  // which is safe in WAL mode. The timeout makes a second writer wait for the
  // lock instead of failing at once. Foreign keys are off unless asked for.
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA foreign_keys = ON;');
}

export function createDatabase(dbPath?: string): DatabaseSync {
  let finalPath = dbPath;

  if (!finalPath) {
    const dataDir = path.resolve(process.cwd(), 'data');
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
    finalPath = path.join(dataDir, 'authmesh.db');
  }

  const db = new DatabaseSync(finalPath);
  applyConnectionSettings(db);

  return db;
}
