import { createHash, randomBytes } from 'node:crypto';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { CHATS_FILE, CHATS_FOLDER, type ChatDb, openChatDb } from './chatDb.js';
import {
  CHAT_STORE_LIMITS,
  type ChatIdentity,
  type ChatOp,
  type ChatOps,
  type ChatRefusal,
  type ListedChat,
  seenOf,
  type TurnWrite,
  type TurnWritten,
  type WorkerMessage,
  type WorkerRequest,
  type WorkerStart,
} from './chatStore.js';
import { JOURNAL_FORMAT, MAX_LINE_BYTES, encodeLine } from './journal.js';
import { StorageRefused } from './storage.js';

// The worker thread that owns the database of saved chats. It opens the
// database, answers one operation at a time, and on an orderly end copies
// the log into the database before it closes it.
//
// Each operation that changes something is one transaction, which checks
// what it requires inside itself: the epoch of the database, that the chat
// is not deleted, and that it is in the state the engine read. Records are
// checked by the engine before they are sent; here they are only encoded,
// chained to the last one, and stored as those exact bytes.

const port = parentPort;
if (port === null) {
  throw new Error('this file runs as a worker thread');
}
const { root, platform, maxDbBytes } = workerData as WorkerStart;
const post = (message: WorkerMessage): void => {
  port.postMessage(message);
};
// The folder was checked when the database was opened.
const file = join(root, CHATS_FOLDER, CHATS_FILE);

/** Not done: the reason is the answer. */
class Refused extends Error {
  constructor(readonly why: ChatRefusal) {
    super(why);
  }
}

/** Whether SQLite said the database was held by another connection. */
function isBusy(error: unknown): boolean {
  const code = (error as { errcode?: unknown } | null)?.errcode;
  return typeof code === 'number' && ((code & 0xff) === 5 || (code & 0xff) === 6);
}

function sizeOf(): number {
  let bytes = statSync(file).size;
  try {
    bytes += statSync(`${file}-wal`).size;
  } catch {
    // No log.
  }
  return bytes;
}

/** Runs some work in one transaction that writes, and undoes it all when it fails. */
function writing<T>(chats: ChatDb, work: () => T): T {
  chats.db.exec('begin immediate');
  try {
    const value = work();
    chats.db.exec('commit');
    return value;
  } catch (error) {
    try {
      chats.db.exec('rollback');
    } catch {
      // The first failure is the one that is told.
    }
    throw error;
  }
}

/** Runs some work that only reads, as of one moment. */
function reading<T>(chats: ChatDb, work: () => T): T {
  chats.db.exec('begin');
  try {
    return work();
  } finally {
    chats.db.exec('commit');
  }
}

function epochOf(chats: ChatDb): number {
  const row = chats.db.prepare("select value from meta where key = 'epoch'").get();
  return Number(row?.value);
}

interface ChatRow {
  readonly epoch: number;
  readonly revision: number;
  readonly count: number;
  readonly head: string;
  readonly deleted_at: number | null;
  readonly ended: string | null;
  readonly turn_token: string | null;
  readonly turn_number: number | null;
}

/** A chat of the active epoch that is not deleted, as it is now. */
function current(
  chats: ChatDb,
  chat: string,
): {
  identity: ChatIdentity;
  ended: string | null;
  token: string | null;
  turn: number | null;
} {
  const row = chats.db
    .prepare(
      'select epoch, revision, count, head, deleted_at, ended, turn_token, turn_number from chat where id = ?',
    )
    .get(chat) as ChatRow | undefined;
  if (row === undefined) {
    throw new Refused('missing');
  }
  if (row.deleted_at !== null || row.epoch !== epochOf(chats)) {
    throw new Refused('deleted');
  }
  return {
    identity: {
      chat,
      epoch: row.epoch,
      revision: row.revision,
      count: row.count,
      head: row.head,
    },
    ended: row.ended,
    token: row.turn_token,
    turn: row.turn_number,
  };
}

/**
 * The bytes the database uses: its pages less the free ones, and its log.
 * Free pages are counted out, so cleaning up makes room again.
 */
function usedOf(chats: ChatDb): number {
  const number = (sql: string): number =>
    Number(Object.values(chats.db.prepare(sql).get() ?? {})[0]);
  let bytes =
    (number('pragma page_count') - number('pragma freelist_count')) * number('pragma page_size');
  try {
    bytes += statSync(`${file}-wal`).size;
  } catch {
    // No log.
  }
  return bytes;
}

/** Refuses new durable work when the database has reached its largest size. */
function roomLeft(chats: ChatDb): void {
  if (usedOf(chats) > maxDbBytes) {
    throw new Refused('full');
  }
}

function createChat(chats: ChatDb, args: ChatOps['createChat']['args']): ChatIdentity {
  roomLeft(chats);
  return writing(chats, () => {
    const epoch = epochOf(chats);
    const body = {
      format: JOURNAL_FORMAT,
      file: args.chat,
      chat: args.chat,
      database: chats.databaseId,
      at: args.at,
    };
    const { bytes, sum } = encodeLine({ seq: 0, t: 'header', body }, '');
    chats.db
      .prepare(
        'insert into chat (id, epoch, workspace, created_at, revision, count, head, turns, last_at) values (?, ?, ?, ?, 0, 1, ?, 0, ?)',
      )
      .run(args.chat, epoch, args.workspace, args.at, sum, args.at);
    chats.db.prepare('insert into record (chat, seq, line) values (?, 0, ?)').run(args.chat, bytes);
    return { chat: args.chat, epoch, revision: 0, count: 1, head: sum };
  });
}

/**
 * Writes the records of a turn in one transaction, with its receipt. A
 * repeat of the same operation is answered from the receipt and changes
 * nothing; the same name with other inputs is refused.
 */
function writeTurn(chats: ChatDb, args: TurnWrite): TurnWritten {
  const { kind, op, identity, token, seen, lines } = args;
  return receipted(chats, kind, op, identity.chat, { identity, token, seen, lines }, () => {
    // A turn may always be ended, and saving always said to have stopped:
    // what is open must be closable when the database is full.
    if (kind !== 'finish' && !lines.every(([t]) => t === 'stopped')) {
      roomLeft(chats);
    }
    const now = current(chats, identity.chat);
    const held =
      kind === 'reserve' || kind === 'between'
        ? now.token === null && token === null
        : kind === 'takeOver'
          ? now.token !== null && seen !== null && seenOf(now.token) === seen
          : token !== null && now.token === token;
    if (
      !held ||
      now.ended !== null ||
      now.identity.epoch !== identity.epoch ||
      now.identity.revision !== identity.revision ||
      now.identity.count !== identity.count ||
      now.identity.head !== identity.head
    ) {
      throw new Refused('conflict');
    }
    let count = identity.count;
    let head = identity.head;
    let at: number | null = null;
    let turn: number | null = null;
    for (const [t, body] of lines) {
      const { bytes, sum } = encodeLine({ seq: count, t, body }, head);
      if (bytes.length > MAX_LINE_BYTES) {
        throw new Refused('too-large');
      }
      chats.db
        .prepare('insert into record (chat, seq, line) values (?, ?, ?)')
        .run(identity.chat, count, bytes);
      count += 1;
      head = sum;
      if (typeof body.at === 'number' && Number.isSafeInteger(body.at)) {
        at = body.at;
      }
      if (t === 'turn-start' && typeof body.turn === 'number') {
        turn = body.turn;
      }
    }
    const next =
      kind === 'finish' || kind === 'between'
        ? null
        : kind === 'note'
          ? token
          : randomBytes(16).toString('hex');
    const ended = kind === 'finish' || kind === 'takeOver' ? 1 : 0;
    // Once saving stopped the chat takes no write: the reason is kept beside it.
    const why = lines.find(([t]) => t === 'stopped')?.[1].why;
    const stopped = lines.some(([t]) => t === 'stopped')
      ? typeof why === 'string'
        ? why
        : 'stopped'
      : null;
    // For the list: the beginning of the first thing the person wrote.
    const user = lines.find(([t]) => t === 'turn-start')?.[1].user;
    chats.db
      .prepare('update chat set first = coalesce(first, substr(?, 1, 200)) where id = ?')
      .run(typeof user === 'string' ? user : null, identity.chat);
    chats.db
      .prepare(
        `update chat set revision = revision + 1, count = ?, head = ?, turn_token = ?,
           turn_number = ?, turns = turns + ?, last_at = coalesce(?, last_at),
           ended = coalesce(?, ended) where id = ?`,
      )
      .run(
        count,
        head,
        next,
        next === null ? null : (turn ?? now.turn),
        ended,
        at,
        stopped,
        identity.chat,
      );
    const written: TurnWritten = {
      identity: { ...identity, revision: identity.revision + 1, count, head },
      token: next,
    };
    return written;
  });
}

function listPage(chats: ChatDb, args: ChatOps['listPage']['args']): ChatOps['listPage']['value'] {
  return reading(chats, () => {
    const { workspace, after, limit } = args;
    // Two queries, each a range on the index: an "or" in one would keep
    // SQLite from using the cursor, and a late page would read every row
    // before it.
    const columns =
      'select id, first, turns, created_at, last_at, epoch, revision, count, head, turn_token is not null as open from chat';
    const where = 'where epoch = ? and workspace = ? and deleted_at is null';
    const order = 'order by last_at desc, id limit ?';
    const rows = (
      after === null
        ? chats.db.prepare(`${columns} ${where} ${order}`).all(epochOf(chats), workspace, limit + 1)
        : chats.db
            .prepare(`${columns} ${where} and last_at <= ? and (last_at < ? or id > ?) ${order}`)
            .all(epochOf(chats), workspace, after.lastAt, after.lastAt, after.chat, limit + 1)
    ) as {
      id: string;
      epoch: number;
      revision: number;
      count: number;
      head: string;
      first: string | null;
      turns: number;
      created_at: number;
      last_at: number;
      open: number;
    }[];
    const entries: ListedChat[] = rows.slice(0, limit).map((row) => ({
      chat: row.id,
      identity: {
        chat: row.id,
        epoch: row.epoch,
        revision: row.revision,
        count: row.count,
        head: row.head,
      },
      first: row.first,
      turns: row.turns,
      createdAt: row.created_at,
      lastAt: row.last_at,
      open: row.open === 1,
    }));
    const last = entries.at(-1);
    return {
      entries,
      next:
        rows.length > limit && last !== undefined ? { lastAt: last.lastAt, chat: last.chat } : null,
    };
  });
}

/**
 * Runs a change in one transaction with its receipt. A repeat of the same
 * operation is answered from the receipt and changes nothing; the same
 * name with other inputs is refused.
 */
function receipted<T>(
  chats: ChatDb,
  kind: string,
  op: string,
  chat: string | null,
  inputs: unknown,
  work: () => T,
): T {
  return writing(chats, () => {
    const fingerprint = createHash('sha256').update(JSON.stringify({ kind, inputs })).digest('hex');
    const prior = chats.db
      .prepare('select fingerprint, outcome from receipt where op = ?')
      .get(op) as { fingerprint: string; outcome: string } | undefined;
    if (prior !== undefined) {
      if (prior.fingerprint !== fingerprint) {
        throw new Refused('invalid');
      }
      return JSON.parse(prior.outcome) as T;
    }
    const value = work();
    chats.db
      .prepare(
        'insert into receipt (op, kind, chat, fingerprint, outcome, at) values (?, ?, ?, ?, ?, ?)',
      )
      .run(op, kind, chat, fingerprint, JSON.stringify(value), Date.now());
    return value;
  });
}

function deleteChat(
  chats: ChatDb,
  args: ChatOps['deleteChat']['args'],
): ChatOps['deleteChat']['value'] {
  const { op, identity } = args;
  return receipted(chats, 'deleteChat', op, identity.chat, identity, () => {
    const now = current(chats, identity.chat);
    if (now.identity.epoch !== identity.epoch || now.identity.revision !== identity.revision) {
      throw new Refused('conflict');
    }
    // The row stays, so that an old name is answered as deleted.
    chats.db
      .prepare(
        `update chat set deleted_at = ?, turn_token = null, turn_number = null, first = null,
           revision = revision + 1 where id = ?`,
      )
      .run(Date.now(), identity.chat);
    return { deleted: identity.chat };
  });
}

function branchChat(chats: ChatDb, args: ChatOps['branchChat']['args']): ChatIdentity {
  const { op, source, chat, at, lines } = args;
  // The time is not part of what makes a repeat the same operation.
  return receipted(chats, 'branchChat', op, chat, { source, chat, lines }, () => {
    roomLeft(chats);
    const now = current(chats, source.chat);
    if (
      now.identity.epoch !== source.epoch ||
      now.identity.revision !== source.revision ||
      now.identity.head !== source.head ||
      lines.length + 1 > now.identity.count
    ) {
      throw new Refused('conflict');
    }
    const row = chats.db.prepare('select workspace from chat where id = ?').get(source.chat) as {
      workspace: string;
    };
    const header = {
      format: JOURNAL_FORMAT,
      file: chat,
      chat,
      database: chats.databaseId,
      at,
      branchOf: source.chat,
    };
    const first = encodeLine({ seq: 0, t: 'header', body: header }, '');
    const encoded = [first.bytes];
    let head = first.sum;
    let turns = 0;
    let user: string | null = null;
    for (const [index, [t, body]] of lines.entries()) {
      const next = encodeLine({ seq: index + 1, t, body }, head);
      encoded.push(next.bytes);
      head = next.sum;
      if (t === 'turn-end') {
        turns += 1;
      }
      if (t === 'turn-start' && user === null && typeof body.user === 'string') {
        user = body.user;
      }
    }
    const count = encoded.length;
    chats.db
      .prepare(
        `insert into chat (id, epoch, workspace, created_at, revision, count, head, turns,
           last_at, branch_of, branch_count, first)
         values (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, substr(?, 1, 200))`,
      )
      .run(
        chat,
        now.identity.epoch,
        row.workspace,
        at,
        count,
        head,
        turns,
        at,
        source.chat,
        count,
        user,
      );
    const insert = chats.db.prepare('insert into record (chat, seq, line) values (?, ?, ?)');
    for (const [seq, bytes] of encoded.entries()) {
      insert.run(chat, seq, bytes);
    }
    return { chat, epoch: now.identity.epoch, revision: 0, count, head };
  });
}

function removeAll(chats: ChatDb, op: string): ChatOps['removeAll']['value'] {
  return receipted(chats, 'removeAll', op, null, null, () => {
    // No chat row is touched: the cost does not grow with the database.
    const epoch = epochOf(chats) + 1;
    chats.db.prepare("update meta set value = ? where key = 'epoch'").run(epoch);
    return { epoch };
  });
}

function presence(chats: ChatDb, args: ChatOps['presence']['args']): ChatOps['presence']['value'] {
  return reading(chats, () => {
    try {
      return { held: current(chats, args.chat).token === args.token };
    } catch (error) {
      if (error instanceof Refused) {
        return { held: false };
      }
      throw error;
    }
  });
}

/**
 * One short step of cleanup. Nothing here is refused for a full database:
 * it is what makes room. A step removes at most a batch of rows, and at
 * most a budget of record bytes past the first record, so that it holds
 * the write lock only briefly.
 */
function tidy(chats: ChatDb, args: ChatOps['tidy']['args']): ChatOps['tidy']['value'] {
  const { now, batch } = args;
  // Deleted pages are overwritten, so the words of a deleted chat do not
  // stay in the file's free space.
  chats.db.exec('pragma secure_delete = on');
  return writing(chats, () => {
    const epoch = epochOf(chats);
    let left = batch;
    // Records of chats that were deleted, or are of an earlier epoch. The
    // join starts from the chats, which are few, and looks up their records.
    const doomed = chats.db
      .prepare(
        `select r.chat as chat, r.seq as seq, length(r.line) as bytes
           from chat c cross join record r on r.chat = c.id
          where c.deleted_at is not null or c.epoch < ? limit ?`,
      )
      .all(epoch, left) as { chat: string; seq: number; bytes: number }[];
    const drop = chats.db.prepare('delete from record where chat = ? and seq = ?');
    let bytes = 0;
    for (const row of doomed) {
      if (left < batch && bytes + row.bytes > CHAT_STORE_LIMITS.tidyBytes) {
        return { removed: batch - left, more: true };
      }
      drop.run(row.chat, row.seq);
      bytes += row.bytes;
      left -= 1;
    }
    // Rows of chats of an earlier epoch, once their records are gone. A
    // deleted chat of this epoch keeps its row, so its name reads as deleted.
    if (left > 0) {
      left -= Number(
        chats.db
          .prepare(
            `delete from chat where id in (
               select id from chat where epoch < ?
                 and not exists (select 1 from record where record.chat = chat.id) limit ?)`,
          )
          .run(epoch, left).changes,
      );
    }
    if (left > 0) {
      const cut = now - CHAT_STORE_LIMITS.receiptMs;
      left -= Number(
        chats.db
          .prepare('delete from receipt where op in (select op from receipt where at < ? limit ?)')
          .run(cut, left).changes,
      );
      // Remembered, so that an operation sent before it is answered unknown.
      chats.db
        .prepare(
          `insert into meta (key, value) values ('receipts_cut', ?)
             on conflict (key) do update set value = max(value, excluded.value)`,
        )
        .run(cut);
    }
    return { removed: batch - left, more: left === 0 };
  });
}

function quickCheck(chats: ChatDb): ChatOps['quickCheck']['value'] {
  try {
    const rows = chats.db.prepare('pragma quick_check').all() as { quick_check?: unknown }[];
    return { ok: rows.length === 1 && rows[0]?.quick_check === 'ok' };
  } catch (error) {
    // A file damaged enough can make the check itself fail; any other
    // error, such as one of the disk, is answered as failed.
    const code = (error as { errcode?: unknown } | null)?.errcode;
    if (typeof code === 'number' && ((code & 0xff) === 11 || (code & 0xff) === 26)) {
      return { ok: false };
    }
    throw error;
  }
}

function outcomeOf(
  chats: ChatDb,
  args: ChatOps['outcomeOf']['args'],
): ChatOps['outcomeOf']['value'] {
  const row = chats.db.prepare('select outcome from receipt where op = ?').get(args.op) as
    { outcome: string } | undefined;
  if (row !== undefined) {
    return { found: true, value: JSON.parse(row.outcome) as unknown };
  }
  const cut = chats.db.prepare("select value from meta where key = 'receipts_cut'").get() as
    { value: number } | undefined;
  return cut !== undefined && args.sentAt <= cut.value
    ? { found: false, forgotten: true }
    : { found: false };
}

function readPage(chats: ChatDb, args: ChatOps['readPage']['args']): ChatOps['readPage']['value'] {
  return reading(chats, () => {
    const { identity, token } = current(chats, args.chat);
    // A reader is never given the token itself: with it, it could write the turn.
    const seen = token === null ? null : seenOf(token);
    const lines: Uint8Array[] = [];
    let bytes = 0;
    const rows = chats.db
      .prepare('select line from record where chat = ? and seq >= ? order by seq')
      .iterate(args.chat, args.from);
    for (const row of rows) {
      const line = row.line as Uint8Array;
      // At least one record, however large: a page never stands still.
      if (lines.length > 0 && bytes + line.length > CHAT_STORE_LIMITS.pageBytes) {
        break;
      }
      lines.push(line);
      bytes += line.length;
    }
    return { identity, seen, lines };
  });
}

function run(chats: ChatDb, op: ChatOp, args: unknown): unknown {
  switch (op) {
    case 'size':
      return { bytes: sizeOf() };
    case 'checkpoint': {
      const row = chats.db.prepare('pragma wal_checkpoint(passive)').get() as
        { busy?: unknown } | undefined;
      return { done: row?.busy === 0 };
    }
    case 'createChat':
      return createChat(chats, args as ChatOps['createChat']['args']);
    case 'writeTurn':
      return writeTurn(chats, args as TurnWrite);
    case 'listPage':
      return listPage(chats, args as ChatOps['listPage']['args']);
    case 'deleteChat':
      return deleteChat(chats, args as ChatOps['deleteChat']['args']);
    case 'branchChat':
      return branchChat(chats, args as ChatOps['branchChat']['args']);
    case 'removeAll':
      return removeAll(chats, (args as ChatOps['removeAll']['args']).op);
    case 'presence':
      return presence(chats, args as ChatOps['presence']['args']);
    case 'tidy':
      return tidy(chats, args as ChatOps['tidy']['args']);
    case 'quickCheck':
      return quickCheck(chats);
    case 'outcomeOf':
      return outcomeOf(chats, args as ChatOps['outcomeOf']['args']);
    case 'readPage':
      return readPage(chats, args as ChatOps['readPage']['args']);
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
// SQLite copies the log into the database once it has this many pages, so the log stays bounded.
chats.db.exec('pragma wal_autocheckpoint = 1000');
post({ open: chats.databaseId });

port.on('message', (request: WorkerRequest) => {
  if ('close' in request) {
    // A store opened only to tidy leaves the log to the store that saves:
    // a full checkpoint holds off its writers while it runs.
    if (request.checkpoint) {
      try {
        chats.db.exec('pragma wal_checkpoint(truncate)');
      } catch {
        // What the log holds is still read from it next time.
      }
    }
    chats.close();
    port.close();
    return;
  }
  try {
    post({ id: request.id, outcome: 'done', value: run(chats, request.op, request.args) });
  } catch (error) {
    post({
      id: request.id,
      outcome: error instanceof Refused ? error.why : isBusy(error) ? 'busy' : 'failed',
    });
  }
});
