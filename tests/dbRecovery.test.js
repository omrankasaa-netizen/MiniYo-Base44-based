// A damaged database must be kept for recovery, never deleted.
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

test('a damaged database file is set aside and a new one starts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'miniyo-db-'));
  const file = path.join(dir, 'shop.db');
  fs.writeFileSync(file, 'orders that must not be lost '.repeat(200));
  process.env.MINIYO_DB_PATH = file;
  const { db, initSchema } = await import('../server/db.js');
  initSchema();
  const kept = fs.readdirSync(dir).find((f) => f.startsWith('shop.db.corrupt-'));
  assert.ok(kept);
  assert.match(fs.readFileSync(path.join(dir, kept), 'utf8'), /must not be lost/);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
