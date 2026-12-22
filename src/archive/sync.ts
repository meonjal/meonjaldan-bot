import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ArchiveDb, SlackChannel } from './db';
import { type ArchiveSlack, slackErrorCode } from './slack';

/**
 * 공개 채널 대화를 SQLite에 모은다 (매일 한 번 + 수동 `npm run archive`).
 *
 * 1. users.list로 사용자 이름 갱신
 * 2. conversations.list로 공개 채널 목록 갱신 (보관된 채널은 목록만 남기고 받지 않음)
 * 3. 봇이 없는 채널은 conversations.join (ARCHIVE_AUTO_JOIN)
 * 4. conversations.history: 처음이면 전체, 다음부터는 마지막으로 받은 글 이후 + 최근 N일을 다시 받는다.
 *    최근 N일을 다시 받는 이유: 오래된 글에 새 답글이 달리거나(reply_count·latest_reply 변화), 고치거나 지운 글을 반영하려고.
 * 5. 답글이 있는 스레드는 conversations.replies로 저장 (새 답글이 생긴 스레드 + 최근 N일 안의 스레드)
 *
 * 한 채널이 실패해도 다음 채널로 넘어가고, 실패한 채널은 다음 실행 때 같은 위치부터 다시 받는다.
 */

export interface SyncOptions {
  /** 봇이 없는 공개 채널에 들어가서 받는다 */
  autoJoin: boolean;
  /** 최근 며칠 안의 글·스레드를 매번 다시 확인할지 */
  threadDays: number;
  /** 이 채널(ID나 이름)만 받는다 */
  only?: string[];
  now?: () => Date;
  log?: (msg: string) => void;
}

export interface SyncSummary {
  channels: number;
  joined: number;
  skipped: number;
  /** 이번에 저장(새로 추가 + 갱신)한 메시지 수 */
  saved: number;
  /** 새로 생긴 메시지 수 */
  added: number;
  threads: number;
  deleted: number;
  users: number;
  failures: { target: string; error: string }[];
  seconds: number;
}

const errText = (err: unknown) => slackErrorCode(err) ?? (err as Error).message ?? String(err);

const tsNum = (ts: string) => Number(ts);
const maxTs = (a: string | undefined, b: string | undefined) => (!a ? b : !b ? a : tsNum(b) > tsNum(a) ? b : a);

/** 다시 받을 구간의 시작 (이 ts 초과). 처음이면 undefined = 전체 */
export function historyOldest(lastTs: string | undefined, nowSec: number, windowDays: number): string | undefined {
  if (!lastTs) return undefined;
  const windowStart = nowSec - windowDays * 86_400;
  return tsNum(lastTs) < windowStart ? lastTs : `${windowStart}.000000`;
}

export async function syncArchive(db: ArchiveDb, slack: ArchiveSlack, opts: SyncOptions): Promise<SyncSummary> {
  const log = opts.log ?? (() => {});
  const now = opts.now ?? (() => new Date());
  const started = Date.now();
  const before = db.count('messages');
  const sum: SyncSummary = {
    channels: 0,
    joined: 0,
    skipped: 0,
    saved: 0,
    added: 0,
    threads: 0,
    deleted: 0,
    users: 0,
    failures: [],
    seconds: 0,
  };

  // 워크스페이스 주소 (permalink용)
  let teamUrl = db.getMeta('team_url');
  try {
    const url = await slack.teamUrl();
    if (url && url !== teamUrl) {
      db.setMeta('team_url', url);
      teamUrl = url;
    }
  } catch (err) {
    log(`archive: 워크스페이스 주소 확인 실패 ${errText(err)}`);
  }

  // 사용자
  try {
    const users = await slack.users();
    db.tx(() => users.forEach((u) => db.upsertUser(u)));
    sum.users = users.length;
  } catch (err) {
    sum.failures.push({ target: 'users', error: errText(err) });
    log(`archive: 사용자 목록 실패 ${errText(err)}`);
  }

  // 채널 목록 (이게 실패하면 이번 실행은 실패)
  const channels = await slack.channels();
  db.tx(() => channels.forEach((c) => db.upsertChannel(c)));
  const only = opts.only?.map((s) => s.replace(/^#/, '').toLowerCase());
  const targets = channels.filter(
    (c) =>
      c.id &&
      !c.is_archived &&
      !c.is_private &&
      (!only || only.includes(c.id.toLowerCase()) || only.includes((c.name ?? '').toLowerCase())),
  );

  const nowSec = Math.floor(now().getTime() / 1000);
  const windowStart = nowSec - opts.threadDays * 86_400;

  for (const c of targets) {
    const label = `#${c.name ?? c.id}`;
    try {
      const r = await syncChannel(db, slack, c, { teamUrl, nowSec, windowStart, ...opts, log });
      if (r === 'skipped') {
        sum.skipped++;
        continue;
      }
      sum.channels++;
      if (r.joined) sum.joined++;
      sum.saved += r.saved;
      sum.threads += r.threads;
      sum.deleted += r.deleted;
      for (const f of r.failures) sum.failures.push({ target: `${label} ${f.target}`, error: f.error });
    } catch (err) {
      sum.failures.push({ target: label, error: errText(err) });
      log(`archive: ${label} 실패 ${errText(err)}`);
    }
  }

  sum.added = db.count('messages') - before;
  sum.seconds = Math.round((Date.now() - started) / 1000);
  return sum;
}

interface ChannelResult {
  joined: boolean;
  saved: number;
  threads: number;
  deleted: number;
  failures: { target: string; error: string }[];
}

async function syncChannel(
  db: ArchiveDb,
  slack: ArchiveSlack,
  c: SlackChannel,
  o: SyncOptions & { teamUrl?: string; nowSec: number; windowStart: number; log: (m: string) => void },
): Promise<ChannelResult | 'skipped'> {
  const id = c.id!;
  const res: ChannelResult = { joined: false, saved: 0, threads: 0, deleted: 0, failures: [] };

  if (!c.is_member) {
    if (!o.autoJoin) return 'skipped';
    await slack.join(id);
    db.setMember(id, true);
    res.joined = true;
    o.log(`archive: #${c.name ?? id} 채널에 들어감`);
  }

  // 1) 채널 글 (최신 → 과거 순으로 페이지가 온다)
  const last = db.lastTs(id);
  const oldest = historyOldest(last, o.nowSec, o.threadDays);
  const seen = new Set<string>();
  let newest: string | undefined;
  let cursor: string | undefined;
  do {
    const page = await slack.history(id, oldest, cursor);
    db.tx(() => {
      for (const m of page.messages) {
        if (!db.saveMessage(id, m, { teamUrl: o.teamUrl })) continue;
        res.saved++;
        seen.add(m.ts!);
        newest = maxTs(newest, m.ts);
      }
    });
    cursor = page.nextCursor;
  } while (cursor);
  // 다시 받은 구간을 끝까지 봤으니, 거기 있던 최상위 글 중 안 보인 것은 Slack에서 지운 글이다.
  res.deleted += db.tx(() => db.markMissingTopLevel(id, oldest, seen));

  // 2) 스레드 답글
  for (const threadTs of db.threadsToRefresh(id, o.windowStart)) {
    try {
      const r = await syncThread(db, slack, id, threadTs, o.teamUrl);
      res.saved += r.saved;
      res.deleted += r.deleted;
      res.threads++;
    } catch (err) {
      const code = errText(err);
      if (code === 'thread_not_found') {
        db.setRepliesSynced(id, threadTs, null);
        continue;
      }
      res.failures.push({ target: `thread ${threadTs}`, error: code });
      o.log(`archive: #${c.name ?? id} 스레드 ${threadTs} 실패 ${code}`);
    }
  }

  db.setSyncState(id, maxTs(last, newest));
  return res;
}

async function syncThread(
  db: ArchiveDb,
  slack: ArchiveSlack,
  channel: string,
  threadTs: string,
  teamUrl: string | undefined,
): Promise<{ saved: number; deleted: number }> {
  const seen = new Set<string>();
  let saved = 0;
  let latest: string | null = null;
  let cursor: string | undefined;
  do {
    const page = await slack.replies(channel, threadTs, cursor);
    db.tx(() => {
      for (const m of page.messages) {
        if (m.ts === threadTs && typeof m.latest_reply === 'string') latest = m.latest_reply;
        if (!db.saveMessage(channel, m, { teamUrl })) continue;
        seen.add(m.ts!);
        saved++;
      }
    });
    cursor = page.nextCursor;
  } while (cursor);
  const deleted = db.tx(() => db.markMissingReplies(channel, threadTs, seen));
  db.setRepliesSynced(channel, threadTs, latest);
  return { saved, deleted };
}

export function summaryLine(s: SyncSummary): string {
  const fail = s.failures.length ? `, 실패 ${s.failures.length}건` : '';
  return (
    `archive: 동기화 끝 (${s.seconds}초) 채널 ${s.channels}개(새로 들어감 ${s.joined}, 건너뜀 ${s.skipped}), ` +
    `메시지 저장 ${s.saved}건(새 글 ${s.added}), 스레드 ${s.threads}개, 삭제 반영 ${s.deleted}건, 사용자 ${s.users}명${fail}`
  );
}

// ------------------------------------------------------------------ 잠금 (봇과 수동 실행이 겹치지 않게)

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/**
 * DB 옆에 sync.lock 폴더를 만들어 한 번에 하나만 동기화한다. 잡았으면 푸는 함수를, 못 잡았으면 undefined를 준다.
 * 잡은 프로세스가 죽었으면(남은 pid가 없으면) 잠금을 넘겨받는다.
 */
export function acquireSyncLock(dbFile: string): (() => void) | undefined {
  const dir = path.join(path.dirname(dbFile), 'sync.lock');
  const pidFile = path.join(dir, 'pid');
  mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  const take = () => {
    mkdirSync(dir);
    writeFileSync(pidFile, String(process.pid));
    return () => rmSync(dir, { recursive: true, force: true });
  };
  try {
    return take();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
  let pid = 0;
  try {
    pid = Number(readFileSync(pidFile, 'utf8').trim());
  } catch {
    // 다른 프로세스가 폴더를 막 만들고 pid를 쓰기 전일 수 있다. 1분이 안 됐으면 잡혀 있는 것으로 본다.
    try {
      if (Date.now() - statSync(dir).mtimeMs < 60_000) return undefined;
    } catch {
      // 그새 풀렸다
    }
  }
  if (pid && alive(pid)) return undefined;
  rmSync(dir, { recursive: true, force: true });
  try {
    return take();
  } catch {
    return undefined;
  }
}
