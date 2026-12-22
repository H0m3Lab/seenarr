// Opens the one SQLite database (DATA_DIR/tv-tracker.db), brings its tables up to date, and holds small shared helpers.
// Importing this file is enough to create and migrate the database, so tests must set DATA_DIR before importing anything.
import Database from 'better-sqlite3';
import { mkdirSync, readFileSync, readdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';

mkdirSync(config.dataDir, { recursive: true });
export const db = new Database(path.join(config.dataDir, 'tv-tracker.db'));
// WAL: reads keep working during a write. foreign_keys is off by default in SQLite; with it on, a show that still has
// episodes or history can't be deleted by mistake. Proven: test/phase1.test.ts "history tables cannot be emptied through a show delete".
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');
db.pragma('temp_store = MEMORY');

export const nowIso = () => new Date().toISOString();

/** One UTC format everywhere, because event ordering compares these as strings. */
export function toUtc(value?: string | null): string | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

// --- Migrations ---
// Runs each new file in server/migrations once, in name order. Each file and its "done" mark share one transaction, so a
// file that fails leaves nothing half applied; the error then stops the server from starting.
function migrate() {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  const dir = fileURLToPath(new URL('../migrations', import.meta.url));
  const done = new Set(db.prepare('SELECT name FROM schema_migrations').pluck().all() as string[]);
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    if (done.has(file)) continue;
    db.transaction(() => {
      db.exec(readFileSync(path.join(dir, file), 'utf8'));
      db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(file, nowIso());
    })();
  }
}

// Runs on import: other modules prepare statements as they load, so the tables must exist first.
migrate();

// --- Settings table ---
// Simple text values the app changes itself (sync intervals, Prime show links), unlike config.ts which is read-only.
export function getSetting(key: string, fallback: string): string {
  const v = db.prepare('SELECT value FROM settings WHERE key = ?').pluck().get(key) as string | undefined;
  return v ?? fallback;
}

export function setSetting(key: string, value: string) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}

// The copy made before an import. It gets its final name only when it is complete, so a stop halfway never leaves
// something that looks like a good copy.
export async function backupTo(file: string) {
  await db.backup(`${file}.tmp`);
  renameSync(`${file}.tmp`, file);
}
