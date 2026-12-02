import { randomBytes } from 'node:crypto';
import { linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

const dataDir = dirname(process.env.DB_PATH);
const keyPath = join(dataDir, 'jwt-secret');

if (!process.env.JWT_SECRET) {
  const temporaryDir = mkdtempSync(join(dataDir, '.jwt-key-'));
  try {
    const temporaryKey = join(temporaryDir, 'secret');
    writeFileSync(temporaryKey, randomBytes(32).toString('hex'), { mode: 0o600 });
    // Publish the complete key without overwriting it if another startup won the race.
    linkSync(temporaryKey, keyPath);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  } finally {
    rmSync(temporaryDir, { recursive: true, force: true });
  }
  const key = readFileSync(keyPath, 'utf8').trim();
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error('The saved JWT signing key is invalid.');
  process.env.JWT_SECRET = key;
}

const { loadVoiceEnv } = await import('./dist/utils/loadVoiceEnv.js');
loadVoiceEnv(join(dataDir, 'voice.env'));

const { createApp } = await import('./dist/app.js');
const { closeDb, getDb } = await import('./dist/db/index.js');
const { initSocketGateway } = await import('./dist/gateway/socket.js');

// Initialize a fresh schema without the upstream development accounts.
getDb();
const app = createApp();
const webDir = fileURLToPath(new URL('../web/dist/', import.meta.url));
app.use(express.static(webDir, { index: false }));
app.get(['/', /^\/(?:channels|invite)(?:\/|$)/], (_req, res) => {
  res.sendFile(join(webDir, 'index.html'));
});

const server = createServer(app);
const gateway = initSocketGateway(server);
server.listen(Number(process.env.PORT), '0.0.0.0');

function stop() {
  gateway.close(() => {
    closeDb();
    process.exit(0);
  });
}

process.once('SIGINT', stop);
process.once('SIGTERM', stop);
