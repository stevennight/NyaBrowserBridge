import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_HUB_HOST,
  DEFAULT_HUB_IDLE_SHUTDOWN_MS,
  DEFAULT_HUB_PORT,
} from '@nya/shared';
import { NyaHubServer } from './hub-server.js';
import { getDefaultDataDir } from './store.js';

function acquireLock(dataDir: string): () => void {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const lockPath = path.join(dataDir, 'hub.lock');

  const tryCreate = (): number => {
    const fd = fs.openSync(lockPath, 'wx', 0o600);
    fs.writeFileSync(fd, `${process.pid}\n`);
    fs.closeSync(fd);
    return process.pid;
  };

  try {
    tryCreate();
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
    // Check whether existing PID is still alive.
    try {
      const existingPid = Number(fs.readFileSync(lockPath, 'utf8').trim());
      if (Number.isInteger(existingPid) && existingPid > 0) {
        process.kill(existingPid, 0);
        // Alive -> another daemon holds the lock.
        process.exit(0);
      }
    } catch {
      // Stale lockfile -> remove and retry once.
    }
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // ignore
    }
    try {
      tryCreate();
    } catch {
      process.exit(0);
    }
  }

  return () => {
    try {
      const content = Number(fs.readFileSync(lockPath, 'utf8').trim());
      if (content === process.pid) {
        fs.unlinkSync(lockPath);
      }
    } catch {
      // ignore
    }
  };
}

async function main(): Promise<void> {
  const dataDir = getDefaultDataDir();
  const host = process.env.NYA_BRIDGE_HOST || DEFAULT_HUB_HOST;
  const port = Number(process.env.NYA_BRIDGE_PORT || DEFAULT_HUB_PORT);
  const idleShutdownMs =
    process.env.NYA_BRIDGE_IDLE_MS !== undefined
      ? Number(process.env.NYA_BRIDGE_IDLE_MS)
      : DEFAULT_HUB_IDLE_SHUTDOWN_MS;

  const releaseLock = acquireLock(dataDir);

  const server = new NyaHubServer({
    host,
    port,
    dataDir,
    idleShutdownMs,
    onIdleShutdown: () => {
      releaseLock();
      process.exit(0);
    },
  });

  const shutdown = async () => {
    await server.close();
    releaseLock();
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());

  try {
    const addr = await server.start();
    const logPath = path.join(dataDir, 'hub.log');
    fs.appendFileSync(
      logPath,
      `[${new Date().toISOString()}] NyaBrowserBridge Hub started pid=${process.pid} on ${addr.host}:${addr.port}\n`
    );
  } catch (err: unknown) {
    releaseLock();
    if ((err as NodeJS.ErrnoException)?.code === 'EADDRINUSE') {
      // Another daemon beat us to binding the port.
      process.exit(0);
    }
    console.error('Failed to start NyaBrowserBridge Hub:', err);
    process.exit(1);
  }
}

void main();
