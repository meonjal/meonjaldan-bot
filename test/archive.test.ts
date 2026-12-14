import { mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseArgs } from '../src/archive/cli';
import { ArchiveDb, ftsPhrase, permalinkFor, type SlackChannel, type SlackMessage, type SlackUserInfo } from '../src/archive/db';
import { type ArchiveSlack, type Page, withRateLimit } from '../src/archive/slack';
import { acquireSyncLock, historyOldest, summaryLine, syncArchive } from '../src/archive/sync';
import { defaultHome, loadConfig, parseFlag } from '../src/config';
import { applyMessageEvent, dueDaily } from '../src/features/archive';

const TEAM = 'https://meonjaldan.slack.com/';
// 2026-12-15 05:00 KST
const NOW = new Date('2026-12-14T20:00:00Z');
const NOW_SEC = Math.floor(NOW.getTime() / 1000);
const DAY = 86_400;
const tsAt = (sec: number, n = 100) => `${sec}.${String(n).padStart(6, '0')}`;

const memDb = () => new ArchiveDb(':memory:');

const rows = <T>(db: ArchiveDb, sql: string, ...p: (string | number)[]) => db.all<T>(sql, ...p).map((r) => ({ ...r }));

// ------------------------------------------------------------------ 가짜 Slack

interface FakeChannel extends SlackChannel {
  messages: SlackMessage[];
  /** 부모 ts → 답글 */
  threads?: Record<string, SlackMessage[]>;
  fail?: string;
}

function fakeSlack(channels: FakeChannel[], users: SlackUserInfo[] = []) {
  const calls: string[] = [];
  const err = (code: string) => Object.assign(new Error(code), { data: { error: code } });
  const pageOf = (msgs: SlackMessage[], cursor: string | undefined, size = 2): Page => {
    const start = cursor ? Number(cursor) : 0;
    const next = start + size < msgs.length ? String(start + size) : undefined;
    return { messages: msgs.slice(start, start + size), nextCursor: next };
  };
  const api: ArchiveSlack = {
    teamUrl: async () => TEAM,
    channels: async () => channels.map(({ messages: _m, threads: _t, fail: _f, ...c }) => c),
    join: async (id) => {
      calls.push(`join ${id}`);
      const c = channels.find((x) => x.id === id)!;
      c.is_member = true;
    },
    history: async (id, oldest, cursor) => {
      calls.push(`history ${id} ${oldest ?? '-'}`);
      const c = channels.find((x) => x.id === id)!;
      if (c.fail) throw err(c.fail);
      if (!c.is_member) throw err('not_in_channel');
      const msgs = c.messages
        .filter((m) => !oldest || Number(m.ts) > Number(oldest))
        .sort((a, b) => Number(b.ts) - Number(a.ts));
      return pageOf(msgs, cursor);
    },
    replies: async (id, threadTs, cursor) => {
      calls.push(`replies ${id} ${threadTs}`);
      const c = channels.find((x) => x.id === id)!;
      const parent = c.messages.find((m) => m.ts === threadTs);
      if (!parent) throw err('thread_not_found');
      return pageOf([parent, ...(c.threads?.[threadTs] ?? [])], cursor);
    },
    users: async () => users,
  };
  return { api, calls };
}

const msg = (ts: string, text: string, extra: Partial<SlackMessage> = {}): SlackMessage => ({
  type: 'message',
  ts,
  user: 'U1',
  text,
  ...extra,
});

// ------------------------------------------------------------------ DB

describe('ArchiveDb', () => {
  it('메시지를 저장하고 같은 (채널, ts)는 갱신한다', () => {
    const db = memDb();
    db.saveMessage('C1', msg('1765000000.000100', '처음 글'), { teamUrl: TEAM });
    db.saveMessage('C1', msg('1765000000.000100', '고친 글', { edited: { ts: '1765000100.000000' } }), { teamUrl: TEAM });
    const r = rows<{ text: string; edited_ts: string; permalink: string }>(db, 'SELECT text, edited_ts, permalink FROM messages');
    expect(r).toEqual([
      {
        text: '고친 글',
        edited_ts: '1765000100.000000',
        permalink: 'https://meonjaldan.slack.com/archives/C1/p1765000000000100',
      },
    ]);
  });

  it('스레드 답글 permalink에는 thread_ts가 붙는다', () => {
    expect(permalinkFor(TEAM, 'C1', '2.000200', '1.000100')).toBe(
      'https://meonjaldan.slack.com/archives/C1/p2000200?thread_ts=1.000100&cid=C1',
    );
    expect(permalinkFor(undefined, 'C1', '1.0')).toBeUndefined();
  });

  it('FTS5 trigram으로 한국어를 찾고, 수정·삭제가 검색에 반영된다', () => {
    const db = memDb();
    db.saveMessage('C1', msg('1.000001', '이번 주 정기회의 회의록 올렸어요'));
    db.saveMessage('C1', msg('2.000001', '얍커톤 장소는 강남역 근처예요'));
    db.saveMessage('C2', msg('3.000001', 'Deploy 완료! 회의 끝나고 봐요'));

    expect(db.search('회의록').map((r) => r.ts)).toEqual(['1.000001']);
    // 2글자는 trigram MATCH가 안 되므로 LIKE로 찾는다
    expect(db.search('회의').map((r) => r.ts)).toEqual(['3.000001', '1.000001']);
    // trigram은 대소문자를 구분하지 않는다
    expect(db.search('deploy').map((r) => r.ts)).toEqual(['3.000001']);
    // 따옴표가 섞여도 문법 오류가 나지 않는다
    expect(db.search('"강남역')).toEqual([]);
    expect(ftsPhrase('a"b')).toBe('"a""b"');

    db.saveMessage('C1', msg('2.000001', '얍커톤 장소는 판교로 바뀌었어요'));
    expect(db.search('강남역')).toEqual([]);
    expect(db.search('판교로').map((r) => r.ts)).toEqual(['2.000001']);

    db.markDeleted('C1', '1.000001');
    expect(db.search('회의록')).toEqual([]);
    const [del] = rows<{ deleted: number; text: string; raw: string | null }>(
      db,
      "SELECT deleted, text, raw FROM messages WHERE ts = '1.000001'",
    );
    expect(del).toEqual({ deleted: 1, text: '', raw: null });
    // FTS 인덱스가 원본 표와 맞는지 SQLite가 직접 확인한다
    expect(() => db.db.exec("INSERT INTO messages_fts (messages_fts) VALUES ('integrity-check')")).not.toThrow();
  });

  it('messages_view에 채널 이름·작성자 이름·KST 시각이 붙는다', () => {
    const db = memDb();
    db.upsertChannel({ id: 'C1', name: 'general', is_member: true });
    db.upsertUser({ id: 'U1', name: 'kim', profile: { real_name: '김먼잘', display_name: '' } });
    db.saveMessage('C1', msg('1765000000.000100', '안녕하세요'));
    const [v] = rows<Record<string, unknown>>(db, 'SELECT channel_name, user_name, posted_at_kst, text FROM messages_view');
    expect(v).toEqual({ channel_name: 'general', user_name: '김먼잘', posted_at_kst: '2025-12-06 14:46:40', text: '안녕하세요' });
  });

  it('파일로 열면 권한 600·기본 저널 모드이고, 다시 열어도 스키마가 유지된다', () => {
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'archive-')), 'nested', 'slack.db');
    const a = new ArchiveDb(file);
    a.saveMessage('C1', msg('1.000001', '남아 있어야 하는 글'));
    expect(rows<{ journal_mode: string }>(a, 'PRAGMA journal_mode')[0].journal_mode).toBe('delete');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    a.close();
    const b = new ArchiveDb(file);
    expect(b.search('남아 있어').length).toBe(1);
    b.close();
  });
});

// ------------------------------------------------------------------ 동기화

describe('syncArchive', () => {
  const old = NOW_SEC - 100 * DAY;
  const recent = NOW_SEC - 2 * DAY;

  const setup = () => {
    const general: FakeChannel = {
      id: 'C1',
      name: 'general',
      is_member: true,
      messages: [
        msg(tsAt(old, 1), '오래된 공지', { reply_count: 1, latest_reply: tsAt(old, 2), thread_ts: tsAt(old, 1) }),
        msg(tsAt(old + 10), '그냥 글'),
        msg(tsAt(recent), '최근 회의록 공유', { reply_count: 2, latest_reply: tsAt(recent, 300), thread_ts: tsAt(recent) }),
      ],
      threads: {
        [tsAt(old, 1)]: [msg(tsAt(old, 2), '오래된 답글', { thread_ts: tsAt(old, 1) })],
        [tsAt(recent)]: [
          msg(tsAt(recent, 200), '답글 하나', { thread_ts: tsAt(recent) }),
          msg(tsAt(recent, 300), '답글 둘', { thread_ts: tsAt(recent) }),
        ],
      },
    };
    const random: FakeChannel = { id: 'C2', name: 'random', is_member: false, messages: [msg(tsAt(recent, 5), '랜덤 채널 글')] };
    const archived: FakeChannel = { id: 'C3', name: 'old', is_archived: true, messages: [msg(tsAt(old), '보관된 채널')] };
    const broken: FakeChannel = { id: 'C4', name: 'broken', is_member: true, fail: 'internal_error', messages: [] };
    return { general, random, archived, broken, channels: [broken, general, random, archived] };
  };

  it('처음에는 전체를 받고, 봇이 없는 채널은 들어가고, 한 채널 실패는 건너뛴다', async () => {
    const db = memDb();
    const s = setup();
    const { api, calls } = fakeSlack(s.channels, [{ id: 'U1', name: 'kim', profile: { display_name: '킴' } }]);
    const logs: string[] = [];
    const sum = await syncArchive(db, api, { autoJoin: true, threadDays: 30, now: () => NOW, log: (m) => logs.push(m) });

    expect(sum).toMatchObject({ channels: 2, joined: 1, added: 7, threads: 2, users: 1 });
    expect(sum.failures).toEqual([{ target: '#broken', error: 'internal_error' }]);
    expect(calls).toContain('join C2');
    expect(calls).toContain('history C1 -'); // 처음은 전체
    expect(calls.some((c) => c.includes('C3'))).toBe(false); // 보관된 채널은 받지 않음
    expect(db.lastTs('C1')).toBe(tsAt(recent));
    expect(db.lastTs('C4')).toBeUndefined(); // 실패한 채널은 다음에 처음부터
    expect(rows(db, "SELECT name, is_archived FROM channels WHERE id = 'C3'")).toEqual([{ name: 'old', is_archived: 1 }]);
    expect(db.search('답글 둘').length).toBe(1);
    expect(summaryLine(sum)).toContain('실패 1건');
  });

  it('ARCHIVE_AUTO_JOIN=false면 봇이 없는 채널은 건너뛴다', async () => {
    const db = memDb();
    const { api, calls } = fakeSlack(setup().channels);
    const sum = await syncArchive(db, api, { autoJoin: false, threadDays: 30, now: () => NOW });
    expect(sum.skipped).toBe(1);
    expect(calls.some((c) => c.startsWith('join'))).toBe(false);
  });

  it('다음부터는 최근 N일만 다시 받고, 오래된 스레드의 새 답글·삭제를 반영한다', async () => {
    const db = memDb();
    const s = setup();
    const { api, calls } = fakeSlack(s.channels);
    await syncArchive(db, api, { autoJoin: true, threadDays: 30, now: () => NOW });
    calls.length = 0;

    // 하루 뒤: 새 글 하나, 오래된 공지에 새 답글(부모의 latest_reply 변화), 최근 글 하나 삭제
    const later = new Date(NOW.getTime() + DAY * 1000);
    const newTs = tsAt(NOW_SEC + 3600);
    s.general.messages.push(msg(newTs, '새로 올라온 글'));
    s.general.messages[0] = { ...s.general.messages[0], reply_count: 2, latest_reply: tsAt(NOW_SEC + 60) };
    s.general.threads![tsAt(old, 1)].push(msg(tsAt(NOW_SEC + 60), '오래된 공지에 달린 새 답글', { thread_ts: tsAt(old, 1) }));
    s.general.threads![tsAt(recent)].splice(0, 1); // '답글 하나' 삭제
    // 오래된 공지는 history 구간 밖이라, 실제 Slack처럼 message_changed 이벤트로 부모가 갱신됐다고 본다
    applyMessageEvent(db, { channel: 'C1', channel_type: 'channel', subtype: 'message_changed', message: s.general.messages[0] });

    const sum = await syncArchive(db, api, { autoJoin: true, threadDays: 30, now: () => later });
    const windowStart = NOW_SEC + DAY - 30 * DAY;
    expect(calls).toContain(`history C1 ${windowStart}.000000`);
    expect(calls).toContain(`replies C1 ${tsAt(old, 1)}`); // 새 답글이 생긴 오래된 스레드
    expect(calls).toContain(`replies C1 ${tsAt(recent)}`); // 최근 N일 안의 스레드
    expect(sum.added).toBe(2);
    expect(sum.deleted).toBe(1);
    expect(db.search('새 답글').length).toBe(1);
    expect(db.search('답글 하나')).toEqual([]);
    expect(db.lastTs('C1')).toBe(newTs);
  });

  it('최근 N일 밖으로 오래 쉰 채널은 마지막 글 이후부터 받는다', () => {
    expect(historyOldest(undefined, NOW_SEC, 30)).toBeUndefined();
    expect(historyOldest('100.000001', NOW_SEC, 30)).toBe('100.000001');
    expect(historyOldest(tsAt(NOW_SEC - DAY), NOW_SEC, 30)).toBe(`${NOW_SEC - 30 * DAY}.000000`);
  });
});

describe('withRateLimit', () => {
  it('429면 Retry-After만큼 기다렸다 다시 하고, 다른 오류는 바로 던진다', async () => {
    const waits: number[] = [];
    let n = 0;
    const r = await withRateLimit(
      'conversations.history',
      async () => {
        if (n++ < 2) throw Object.assign(new Error('rate'), { code: 'slack_webapi_rate_limited_error', retryAfter: 3 });
        return 'ok';
      },
      { sleep: async (ms) => void waits.push(ms) },
    );
    expect(r).toBe('ok');
    expect(waits).toEqual([3250, 3250]);
    await expect(withRateLimit('x', async () => Promise.reject(new Error('boom')), { sleep: async () => {} })).rejects.toThrow(
      'boom',
    );
    const limited = () => Promise.reject(Object.assign(new Error('rate'), { code: 'slack_webapi_rate_limited_error', retryAfter: 1 }));
    await expect(withRateLimit('x', limited, { maxRetries: 1, sleep: async () => {} })).rejects.toThrow('rate');
  });
});

// ------------------------------------------------------------------ 실시간·예약·잠금·설정

describe('applyMessageEvent (실시간 보강)', () => {
  it('새 글·수정·삭제를 반영하고 DM은 무시한다', () => {
    const db = memDb();
    const base = { channel: 'C9', channel_type: 'channel', event_ts: '5.000001' };
    expect(applyMessageEvent(db, { ...base, ...msg('5.000001', '실시간으로 들어온 글') }, TEAM)).toBe(true);
    const [saved] = rows<{ raw: string; permalink: string }>(db, 'SELECT raw, permalink FROM messages');
    expect(JSON.parse(saved.raw)).not.toHaveProperty('channel_type');
    expect(saved.permalink).toBe('https://meonjaldan.slack.com/archives/C9/p5000001');
    expect(rows(db, 'SELECT id, name FROM channels')).toEqual([{ id: 'C9', name: null }]);

    applyMessageEvent(db, { ...base, subtype: 'message_changed', message: msg('5.000001', '고쳐진 글', { edited: { ts: '6.0' } }) });
    expect(db.search('고쳐진 글').length).toBe(1);

    applyMessageEvent(db, { ...base, subtype: 'message_deleted', deleted_ts: '5.000001' });
    expect(db.search('고쳐진 글')).toEqual([]);

    expect(applyMessageEvent(db, { channel: 'D1', channel_type: 'im', ...msg('7.0', 'DM') })).toBe(false);
    expect(db.count('messages')).toBe(1);
  });
});

describe('dueDaily', () => {
  it('정한 시각(KST)이 지났고 오늘 아직 안 했으면 한다', () => {
    // NOW = 12/15 05:00 KST
    expect(dueDaily(NOW, 4, undefined)).toBe(true);
    expect(dueDaily(NOW, 4, '2026-12-14')).toBe(true); // 어제 했으면 오늘 또
    expect(dueDaily(NOW, 4, '2026-12-15')).toBe(false);
    expect(dueDaily(NOW, 6, undefined)).toBe(false); // 아직 시각 전
  });
});

describe('acquireSyncLock', () => {
  it('한 번에 하나만 잡고, 죽은 프로세스의 잠금은 넘겨받는다', () => {
    // DB 폴더가 아직 없어도(처음 실행) 잠금을 잡을 수 있어야 한다
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'archive-lock-')), '.archive', 'slack.db');
    const release = acquireSyncLock(file);
    expect(release).toBeTypeOf('function');
    expect(acquireSyncLock(file)).toBeUndefined();
    release!();
    const again = acquireSyncLock(file);
    expect(again).toBeTypeOf('function');
    again!();

    const lock = path.join(path.dirname(file), 'sync.lock');
    mkdirSync(lock);
    writeFileSync(path.join(lock, 'pid'), '999999');
    const stolen = acquireSyncLock(file);
    expect(stolen).toBeTypeOf('function');
    stolen!();
  });
});

describe('설정', () => {
  const base = { SLACK_BOT_TOKEN: 'xoxb-1', SLACK_SIGNING_SECRET: 's', RELAY_API_KEYS: 'k'.repeat(32) };

  it('기본값: 켜짐, MEONJALDAN_HOME/.archive/slack.db, 4시, 자동 참여, 30일', () => {
    const c = loadConfig({ ...base, MEONJALDAN_HOME: '/srv/mj' });
    expect(c.archive).toEqual({ dbPath: '/srv/mj/.archive/slack.db', hour: 4, autoJoin: true, threadDays: 30 });
  });

  it('ARCHIVE_* 값을 바꿀 수 있고 false면 끈다', () => {
    const c = loadConfig({
      ...base,
      MEONJALDAN_HOME: '/srv/mj',
      ARCHIVE_DB_PATH: '/data/s.db',
      ARCHIVE_HOUR: '6',
      ARCHIVE_AUTO_JOIN: 'false',
      ARCHIVE_THREAD_DAYS: '7',
    });
    expect(c.archive).toEqual({ dbPath: '/data/s.db', hour: 6, autoJoin: false, threadDays: 7 });
    expect(loadConfig({ ...base, ARCHIVE_ENABLED: 'false' }).archive).toBeUndefined();
    expect(() => loadConfig({ ...base, ARCHIVE_AUTO_JOIN: 'nope' })).toThrow('ARCHIVE_AUTO_JOIN');
    expect(parseFlag(undefined, 'X', true)).toBe(true);
  });

  it('릴리스 폴더 안에서 실행하면 설치 폴더를 기준으로 한다', () => {
    expect(defaultHome('/Users/a/meonjaldan-bot/releases/abc123')).toBe('/Users/a/meonjaldan-bot');
    expect(defaultHome('/Users/a/dev/meonjaldan-bot')).toBe('/Users/a/dev/meonjaldan-bot');
  });

  it('npm run archive 인자', () => {
    expect(parseArgs(['--once'])).toEqual({ only: undefined, help: false });
    expect(parseArgs(['--channel', 'general,#reference', '--channel=C1'])).toEqual({
      only: ['general', '#reference', 'C1'],
      help: false,
    });
    expect(() => parseArgs(['--what'])).toThrow('알 수 없는 옵션');
  });
});
