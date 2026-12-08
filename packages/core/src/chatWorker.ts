import { statSync } from 'node:fs';
import { join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { CHATS_FILE, CHATS_FOLDER, type ChatDb, openChatDb } from './chatDb.js';
import type { ChatOp, WorkerMessage, WorkerRequest, WorkerStart } from './chatStore.js';
import { StorageRefused } from './storage.js';

// The worker thread that owns the database of saved chats. It opens the
// database, answers one operation at a time, and on an orderly end copies
// the log into the database before it closes it.

const port = parentPort;
if (port === null) {
  throw new Error('this file runs as a worker thread');
}
const { root, platform } = workerData as WorkerStart;
const post = (message: WorkerMessage): void => {
  port.postMessage(message);
};

/** Whether SQLite said the database was held by another connection. */
function isBusy(error: unknown): boolean {
  const code = (error as { errcode?: unknown } | null)?.errcode;
  return typeof code === 'number' && ((code & 0xff) === 5 || (code & 0xff) === 6);
}

function run(chats: ChatDb, op: ChatOp): unknown {
  switch (op) {
    case 'size': {
      // The folder was checked when the database was opened.
      const file = join(root, CHATS_FOLDER, CHATS_FILE);
      let bytes = statSync(file).size;
      try {
        bytes += statSync(`${file}-wal`).size;
      } catch {
        // No log.
      }
      return { bytes };
    }
    case 'checkpoint': {
      const row = chats.db.prepare('pragma wal_checkpoint(passive)').get() as
        { busy?: unknown } | undefined;
      return { done: row?.busy === 0 };
    }
  }
}

let chats: ChatDb;
try {
  chats = await openChatDb({ root, platform });
} catch (error) {
  post({ refused: error instanceof StorageRefused ? error.why : 'store-damaged' });
  port.close();
  process.exit(0);
}
post({ open: chats.databaseId });

port.on('message', (request: WorkerRequest) => {
  if ('close' in request) {
    try {
      chats.db.exec('pragma wal_checkpoint(truncate)');
    } catch {
      // What the log holds is still read from it next time.
    }
    chats.close();
    port.close();
    return;
  }
  try {
    post({ id: request.id, outcome: 'done', value: run(chats, request.op) });
  } catch (error) {
    post({ id: request.id, outcome: isBusy(error) ? 'busy' : 'failed' });
  }
});
