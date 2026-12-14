import { chmodSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

/**
 * 먼잘단 Slack 대화 보관용 SQLite.
 *
 * Node 22에 들어 있는 node:sqlite를 쓴다. 따로 서버를 띄우지 않고 파일 하나(기본 ~/meonjaldan-bot/.archive/slack.db)에
 * 저장하므로, 다른 프로그램(slack-parser 등)은 sqlite3 CLI로 같은 파일을 읽기만 하면 된다.
 * 저널은 기본(DELETE) 모드다. WAL은 DB가 닫혀 -wal/-shm 파일이 없을 때 `sqlite3 -readonly`로 열 수 없어서 쓰지 않는다.
 * 쓰기 트랜잭션은 페이지(200건) 단위로 짧게 끝나므로, 읽는 쪽은 `.timeout 5000` 정도면 기다렸다 읽는다.
 *
 * 표
 *   channels      공개 채널 (id, name, is_archived, is_member, topic, purpose)
 *   users         사용자 (id, name, real_name, display_name, is_bot, deleted)
 *   messages      메시지 한 줄 = Slack 메시지 하나. (channel_id, ts)가 고유. 스레드 답글은 thread_ts가 부모 ts
 *   messages_fts  messages.text 전문 검색 (FTS5 trigram, 한국어 3글자 이상 MATCH / 그보다 짧으면 LIKE)
 *   sync_state    채널별 매일 동기화 위치 (last_ts)
 *   meta          팀 주소, 마지막 매일 동기화 날짜 등
 *   messages_view 채널 이름·작성자 이름·KST 시각·permalink를 붙인 읽기용 뷰
 */

export const SCHEMA_VERSION = 1;

const MIGRATIONS: Record<number, string> = {
  1: `
    CREATE TABLE meta (
      key   TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE TABLE channels (
      id          TEXT PRIMARY KEY,
      name        TEXT,
      is_archived INTEGER NOT NULL DEFAULT 0,
      is_member   INTEGER NOT NULL DEFAULT 0,
      topic       TEXT,
      purpose     TEXT,
      created     INTEGER,
      updated_at  INTEGER NOT NULL
    );

    CREATE TABLE users (
      id           TEXT PRIMARY KEY,
      name         TEXT,
      real_name    TEXT,
      display_name TEXT,
      is_bot       INTEGER NOT NULL DEFAULT 0,
      deleted      INTEGER NOT NULL DEFAULT 0,
      updated_at   INTEGER NOT NULL
    );

    -- id는 FTS 연결용 고정 번호(VACUUM 해도 바뀌지 않게 명시). 메시지 식별은 (channel_id, ts).
    CREATE TABLE messages (
      id             INTEGER PRIMARY KEY,
      channel_id     TEXT NOT NULL,
      ts             TEXT NOT NULL,
      thread_ts      TEXT,
      user_id        TEXT,
      bot_id         TEXT,
      username       TEXT,
      text           TEXT NOT NULL DEFAULT '',
      subtype        TEXT,
      reply_count    INTEGER NOT NULL DEFAULT 0,
      latest_reply   TEXT,
      replies_synced TEXT,
      edited_ts      TEXT,
      deleted        INTEGER NOT NULL DEFAULT 0,
      posted_at      INTEGER NOT NULL,
      permalink      TEXT,
      raw            TEXT,
      updated_at     INTEGER NOT NULL,
      UNIQUE (channel_id, ts)
    );
    CREATE INDEX messages_thread ON messages (channel_id, thread_ts) WHERE thread_ts IS NOT NULL;
    CREATE INDEX messages_posted ON messages (posted_at);
    CREATE INDEX messages_user ON messages (user_id);

    CREATE VIRTUAL TABLE messages_fts USING fts5 (
      text,
      content = 'messages',
      content_rowid = 'id',
      tokenize = 'trigram'
    );
    CREATE TRIGGER messages_fts_ai AFTER INSERT ON messages BEGIN
      INSERT INTO messages_fts (rowid, text) VALUES (new.id, new.text);
    END;
    CREATE TRIGGER messages_fts_ad AFTER DELETE ON messages BEGIN
      INSERT INTO messages_fts (messages_fts, rowid, text) VALUES ('delete', old.id, old.text);
    END;
    CREATE TRIGGER messages_fts_au AFTER UPDATE OF text ON messages BEGIN
      INSERT INTO messages_fts (messages_fts, rowid, text) VALUES ('delete', old.id, old.text);
      INSERT INTO messages_fts (rowid, text) VALUES (new.id, new.text);
    END;

    CREATE TABLE sync_state (
      channel_id     TEXT PRIMARY KEY,
      last_ts        TEXT,
      last_synced_at INTEGER
    );

    CREATE VIEW messages_view AS
    SELECT
      m.id,
      m.channel_id,
      c.name AS channel_name,
      m.ts,
      m.thread_ts,
      datetime(m.posted_at, 'unixepoch', '+9 hours') AS posted_at_kst,
      m.user_id,
      COALESCE(NULLIF(u.display_name, ''), NULLIF(u.real_name, ''), u.name, m.username) AS user_name,
      m.text,
      m.subtype,
      m.reply_count,
      m.edited_ts,
      m.deleted,
      m.permalink
    FROM messages m
    LEFT JOIN channels c ON c.id = m.channel_id
    LEFT JOIN users u ON u.id = m.user_id;
  `,
};

// ------------------------------------------------------------------ Slack 객체 (쓰는 필드만)

export interface SlackChannel {
  id?: string;
  name?: string;
  is_archived?: boolean;
  is_member?: boolean;
  is_private?: boolean;
  created?: number;
  topic?: { value?: string };
  purpose?: { value?: string };
}

export interface SlackUserInfo {
  id?: string;
  name?: string;
  real_name?: string;
  deleted?: boolean;
  is_bot?: boolean;
  profile?: { real_name?: string; display_name?: string };
}

export interface SlackMessage {
  ts?: string;
  thread_ts?: string;
  user?: string;
  bot_id?: string;
  username?: string;
  text?: string;
  subtype?: string;
  reply_count?: number;
  latest_reply?: string;
  edited?: { ts?: string };
  bot_profile?: { name?: string };
  [key: string]: unknown;
}

const TS = /^\d+\.\d+$/;

/** Slack 메시지 주소. 스레드 답글이면 스레드가 열린 주소를 만든다. */
export function permalinkFor(teamUrl: string | undefined, channel: string, ts: string, threadTs?: string): string | undefined {
  if (!teamUrl || !TS.test(ts)) return undefined;
  const base = `${teamUrl.replace(/\/+$/, '')}/archives/${channel}/p${ts.replace('.', '')}`;
  return threadTs && threadTs !== ts ? `${base}?thread_ts=${threadTs}&cid=${channel}` : base;
}

const nowSec = () => Math.floor(Date.now() / 1000);
const bool = (v: unknown) => (v ? 1 : 0);
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

// ------------------------------------------------------------------ DB

export interface SaveOptions {
  /** 워크스페이스 주소(https://xxx.slack.com/). 있으면 permalink를 만들어 저장한다 */
  teamUrl?: string;
}

export class ArchiveDb {
  readonly db: DatabaseSync;

  constructor(file: string) {
    const onDisk = file !== ':memory:';
    // 워크스페이스 대화가 들어 있으니 이 계정만 읽게 한다 (slack-parser도 같은 계정으로 돈다).
    if (onDisk) mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    if (onDisk) chmodSync(file, 0o600);
    this.db.exec('PRAGMA busy_timeout = 10000');
    if (onDisk) this.db.exec('PRAGMA journal_mode = DELETE');
    this.migrate();
  }

  private migrate(): void {
    const current = Number((this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
    for (let v = current + 1; v <= SCHEMA_VERSION; v++) {
      this.tx(() => {
        this.db.exec(MIGRATIONS[v]);
        this.db.exec(`PRAGMA user_version = ${v}`);
      });
    }
  }

  close(): void {
    if (this.db.isOpen) this.db.close();
  }

  /** fn을 한 트랜잭션으로 묶는다. 중첩되면 바깥 트랜잭션을 그대로 쓴다. */
  tx<T>(fn: () => T): T {
    if (this.db.isTransaction) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // ---------------------------------------------------------------- meta

  getMeta(key: string): string | undefined {
    const r = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string | null } | undefined;
    return r?.value ?? undefined;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  // ---------------------------------------------------------------- channels · users

  upsertChannel(c: SlackChannel): void {
    if (!c.id) return;
    this.db
      .prepare(
        `INSERT INTO channels (id, name, is_archived, is_member, topic, purpose, created, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           name = excluded.name, is_archived = excluded.is_archived, is_member = excluded.is_member,
           topic = excluded.topic, purpose = excluded.purpose, created = excluded.created, updated_at = excluded.updated_at`,
      )
      .run(
        c.id,
        str(c.name),
        bool(c.is_archived),
        bool(c.is_member),
        str(c.topic?.value),
        str(c.purpose?.value),
        typeof c.created === 'number' ? c.created : null,
        nowSec(),
      );
  }

  /** 실시간 이벤트로 처음 본 채널. 이름은 다음 매일 동기화 때 채운다. */
  ensureChannel(id: string): void {
    this.db.prepare('INSERT INTO channels (id, is_member, updated_at) VALUES (?, 1, ?) ON CONFLICT (id) DO NOTHING').run(id, nowSec());
  }

  setMember(id: string, member: boolean): void {
    this.db.prepare('UPDATE channels SET is_member = ? WHERE id = ?').run(bool(member), id);
  }

  upsertUser(u: SlackUserInfo): void {
    if (!u.id) return;
    this.db
      .prepare(
        `INSERT INTO users (id, name, real_name, display_name, is_bot, deleted, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           name = excluded.name, real_name = excluded.real_name, display_name = excluded.display_name,
           is_bot = excluded.is_bot, deleted = excluded.deleted, updated_at = excluded.updated_at`,
      )
      .run(
        u.id,
        str(u.name),
        str(u.profile?.real_name ?? u.real_name),
        str(u.profile?.display_name),
        bool(u.is_bot),
        bool(u.deleted),
        nowSec(),
      );
  }

  // ---------------------------------------------------------------- messages

  /**
   * 메시지를 저장(있으면 갱신)한다. replies_synced(스레드 답글을 어디까지 받았는지)는 건드리지 않는다.
   * 삭제 표시가 있던 메시지가 Slack에 다시 보이면 되살린다.
   */
  saveMessage(channel: string, m: SlackMessage, opts: SaveOptions = {}): boolean {
    const ts = m.ts;
    if (!ts || !TS.test(ts)) return false;
    const threadTs = str(m.thread_ts);
    this.db
      .prepare(
        `INSERT INTO messages (channel_id, ts, thread_ts, user_id, bot_id, username, text, subtype, reply_count,
                               latest_reply, edited_ts, deleted, posted_at, permalink, raw, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
         ON CONFLICT (channel_id, ts) DO UPDATE SET
           thread_ts = excluded.thread_ts, user_id = excluded.user_id, bot_id = excluded.bot_id,
           username = excluded.username, text = excluded.text, subtype = excluded.subtype,
           reply_count = excluded.reply_count, latest_reply = excluded.latest_reply, edited_ts = excluded.edited_ts,
           deleted = 0, permalink = COALESCE(excluded.permalink, messages.permalink), raw = excluded.raw,
           updated_at = excluded.updated_at`,
      )
      .run(
        channel,
        ts,
        threadTs,
        str(m.user),
        str(m.bot_id),
        str(m.username) ?? str(m.bot_profile?.name),
        typeof m.text === 'string' ? m.text : '',
        str(m.subtype),
        typeof m.reply_count === 'number' ? m.reply_count : 0,
        str(m.latest_reply),
        str(m.edited?.ts),
        Math.floor(Number(ts)),
        permalinkFor(opts.teamUrl, channel, ts, threadTs ?? undefined) ?? null,
        JSON.stringify(m),
        nowSec(),
      );
    return true;
  }

  /**
   * Slack에서 지운 메시지. 줄은 남기되(스레드 구조 유지) 본문과 원본 JSON은 지운다.
   * 실수로 올렸다 지운 내용(비밀번호 등)이 보관소에 남지 않게 하기 위해서다.
   */
  markDeleted(channel: string, ts: string): void {
    this.db
      .prepare(`UPDATE messages SET deleted = 1, text = '', raw = NULL, updated_at = ? WHERE channel_id = ? AND ts = ? AND deleted = 0`)
      .run(nowSec(), channel, ts);
  }

  /** 스레드 답글을 latest_reply까지 받았다고 기록한다 */
  setRepliesSynced(channel: string, threadTs: string, latestReply: string | null): void {
    this.db.prepare('UPDATE messages SET replies_synced = ? WHERE channel_id = ? AND ts = ?').run(latestReply ?? '', channel, threadTs);
  }

  /** 답글을 다시 받아야 하는 스레드 부모 (since 이후 글 중 새 답글이 생긴 것) */
  threadsToRefresh(channel: string, sinceSec: number): string[] {
    const rows = this.db
      .prepare(
        `SELECT ts FROM messages
         WHERE channel_id = ? AND deleted = 0 AND reply_count > 0 AND (thread_ts IS NULL OR thread_ts = ts)
           AND (replies_synced IS NULL OR latest_reply IS NULL OR replies_synced <> latest_reply OR posted_at >= ?)
         ORDER BY ts`,
      )
      .all(channel, sinceSec) as { ts: string }[];
    return rows.map((r) => r.ts);
  }

  /**
   * 다시 받아 온 구간(oldestTs 초과)에 있던 최상위 글 중 이번에 보이지 않은 글을 삭제로 표시한다.
   * 페이지를 끝까지 다 받았을 때만 부른다.
   */
  markMissingTopLevel(channel: string, oldestTs: string | undefined, seen: ReadonlySet<string>): number {
    const rows = this.db
      .prepare(
        `SELECT ts FROM messages
         WHERE channel_id = ? AND deleted = 0 AND (thread_ts IS NULL OR thread_ts = ts)
           AND (? IS NULL OR CAST(ts AS REAL) > CAST(? AS REAL))`,
      )
      .all(channel, oldestTs ?? null, oldestTs ?? null) as { ts: string }[];
    let n = 0;
    for (const r of rows) {
      if (!seen.has(r.ts)) {
        this.markDeleted(channel, r.ts);
        n++;
      }
    }
    return n;
  }

  /** 스레드를 다시 받았을 때, 저장돼 있던 답글 중 이번에 보이지 않은 것을 삭제로 표시한다 */
  markMissingReplies(channel: string, threadTs: string, seen: ReadonlySet<string>): number {
    const rows = this.db
      .prepare(`SELECT ts FROM messages WHERE channel_id = ? AND thread_ts = ? AND ts <> thread_ts AND deleted = 0`)
      .all(channel, threadTs) as { ts: string }[];
    let n = 0;
    for (const r of rows) {
      if (!seen.has(r.ts)) {
        this.markDeleted(channel, r.ts);
        n++;
      }
    }
    return n;
  }

  // ---------------------------------------------------------------- sync_state

  lastTs(channel: string): string | undefined {
    const r = this.db.prepare('SELECT last_ts FROM sync_state WHERE channel_id = ?').get(channel) as { last_ts: string | null } | undefined;
    return r?.last_ts ?? undefined;
  }

  setSyncState(channel: string, lastTs: string | undefined): void {
    this.db
      .prepare(
        `INSERT INTO sync_state (channel_id, last_ts, last_synced_at) VALUES (?, ?, ?)
         ON CONFLICT (channel_id) DO UPDATE SET last_ts = COALESCE(excluded.last_ts, sync_state.last_ts), last_synced_at = excluded.last_synced_at`,
      )
      .run(channel, lastTs ?? null, nowSec());
  }

  // ---------------------------------------------------------------- 조회 (테스트·요약용)

  count(table: 'messages' | 'channels' | 'users'): number {
    return Number((this.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
  }

  /**
   * 본문 검색. 3글자 이상이면 FTS5 MATCH(trigram), 더 짧으면 LIKE로 찾는다.
   * slack-parser는 sqlite3 CLI로 같은 쿼리를 직접 써도 된다(README 참고).
   */
  search(query: string, limit = 20): { channel_id: string; ts: string; text: string }[] {
    const q = query.trim();
    if (!q) return [];
    if ([...q].length >= 3) {
      return this.db
        .prepare(
          `SELECT m.channel_id, m.ts, m.text FROM messages_fts f JOIN messages m ON m.id = f.rowid
           WHERE messages_fts MATCH ? AND m.deleted = 0 ORDER BY m.posted_at DESC LIMIT ?`,
        )
        .all(ftsPhrase(q), limit) as { channel_id: string; ts: string; text: string }[];
    }
    return this.db
      .prepare(
        `SELECT channel_id, ts, text FROM messages WHERE text LIKE ? ESCAPE '\\' AND deleted = 0 ORDER BY posted_at DESC LIMIT ?`,
      )
      .all(`%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`, limit) as { channel_id: string; ts: string; text: string }[];
  }

  all<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }
}

/** 입력을 FTS5 구문 하나로 감싼다 (따옴표·연산자가 섞여도 문법 오류가 나지 않게) */
export function ftsPhrase(q: string): string {
  return `"${q.replace(/"/g, '""')}"`;
}

export function openArchive(file: string): ArchiveDb {
  return new ArchiveDb(file);
}
