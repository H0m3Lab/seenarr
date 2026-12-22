// The one admin login. Two places can hold it, checked in this order:
//   1. the database (`settings` row "login"): made by the first visitor on the set-up page;
//   2. the environment (LOGIN_USERNAME + PASSWORD_HASH_B64): installs from before 0.3.0, or people who prefer it.
// With neither, the web app shows the set-up page. `node server/dist/cli.js reset-login` removes the first one.
import { hash } from '@node-rs/argon2';
import { config } from './config.js';
import { db, getSetting } from './db.js';

export const MIN_PASSWORD = 12;
export interface Login { username: string; passwordHash: string }

export function currentLogin(): Login | null {
  const raw = getSetting('login', '');
  if (raw) return JSON.parse(raw) as Login;
  return config.passwordHash ? { username: config.username, passwordHash: config.passwordHash } : null;
}

// Saves the first login. False when one exists already, also when somebody else was a moment faster: the row is only
// ever added, never replaced. Proven: test/setup.test.ts "two visitors at once: only the first one wins".
export async function createLogin(username: string, password: string): Promise<boolean> {
  if (currentLogin()) return false;
  const value = JSON.stringify({ username, passwordHash: await hash(password) });
  return db.prepare("INSERT INTO settings (key, value) VALUES ('login', ?) ON CONFLICT(key) DO NOTHING").run(value).changes === 1;
}

// Command line only. Signs everyone out as well. Returns false when there was no login in the database.
export function resetLogin(): boolean {
  return db.transaction(() => {
    db.prepare('DELETE FROM sessions').run();
    return db.prepare("DELETE FROM settings WHERE key = 'login'").run().changes === 1;
  })();
}
