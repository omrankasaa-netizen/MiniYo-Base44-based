// Runs the real server over HTTP against a temporary database.
// Import this before any server module: it points them at that database.
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const tmpDb = path.join(os.tmpdir(), `miniyo-http-${process.pid}-${Date.now()}.db`);
process.env.MINIYO_DB_PATH = tmpDb;
process.env.MINIYO_JWT_SECRET = 'test-only-secret';
delete process.env.RESEND_API_KEY;

export const db = await import('../../server/db.js');
db.initSchema();
export const auth = await import('../../server/auth.js');

let server;
let base;

export async function start() {
  const port = await new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port: p } = s.address();
      s.close(() => resolve(p));
    });
  });
  base = `http://127.0.0.1:${port}/api`;
  server = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT, env: { ...process.env, PORT: String(port) }, stdio: 'ignore',
  });
  for (let i = 0; i < 150; i += 1) {
    try { if ((await fetch(`${base}/health`)).ok) return; } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('server did not start');
}

export async function stop() {
  if (server && server.exitCode === null) {
    const exited = new Promise((r) => server.once('exit', r));
    server.kill();
    await exited;
  }
  db.db.close();
  fs.rmSync(tmpDb, { force: true });
}

export async function api(method, url, { token, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) };
}
