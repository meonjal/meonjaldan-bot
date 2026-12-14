import type { App } from '@slack/bolt';
import { type ArchiveDb, openArchive, type SlackMessage } from '../archive/db';
import { type ArchiveSlack, archiveWebClient, slackArchiveApi } from '../archive/slack';
import { acquireSyncLock, summaryLine, syncArchive } from '../archive/sync';
import { kstHour, kstToday } from '../calendar/format';
import type { Config } from '../config';

/**
 * 먼잘단 공개 채널 대화를 SQLite(MEONJALDAN_HOME/.archive/slack.db)에 모은다.
 * slack-parser 같은 AI 봇이 Slack 내용을 근거로 답할 때 이 DB를 읽는다.
 *
 * - 매일 ARCHIVE_HOUR시(KST)에 전체 동기화 (정본). 그 시각에 봇이 꺼져 있었다면 그날 안에 켜졌을 때 한다.
 *   처음 실행 때는 가능한 전체 기록을 받는다. 자세한 순서는 src/archive/sync.ts.
 * - 실시간 보강: message.channels 이벤트로 새 글·수정·삭제를 바로 반영한다.
 * - 수동 실행: 맥 미니에서 `cd ~/meonjaldan-bot/current && npm run archive`
 * - 비공개 채널·DM은 권한(groups:history 등)이 없어서 받지 않는다.
 */

const CHECK_EVERY_MS = 60_000;
const RETRY_AFTER_FAIL_MS = 30 * 60_000;
const DAILY_KEY = 'daily_last_run';

/** 오늘 매일 동기화를 해야 하는지. 정한 시각이 지났고 오늘 아직 안 했으면 true */
export function dueDaily(now: Date, hour: number, lastRun: string | undefined): boolean {
  return kstHour(now) >= hour && lastRun !== kstToday(now);
}

/** message 이벤트에서 쓰는 필드만 */
export interface MessageEventLike extends SlackMessage {
  channel?: string;
  channel_type?: string;
  message?: SlackMessage;
  deleted_ts?: string;
  hidden?: boolean;
}

/** 이벤트에만 붙는 필드는 원본 JSON에서 뺀다 */
const EVENT_ONLY = ['channel', 'channel_type', 'event_ts', 'hidden'];

/**
 * 실시간 message 이벤트를 DB에 반영한다. 반영했으면 true.
 * 공개 채널(channel_type=channel)만 다루고 DM 등은 무시한다.
 */
export function applyMessageEvent(db: ArchiveDb, ev: MessageEventLike, teamUrl?: string): boolean {
  if (ev.channel_type !== 'channel' || !ev.channel) return false;
  const channel = ev.channel;
  db.ensureChannel(channel);
  if (ev.subtype === 'message_deleted') {
    if (!ev.deleted_ts) return false;
    db.markDeleted(channel, ev.deleted_ts);
    return true;
  }
  if (ev.subtype === 'message_changed' || ev.subtype === 'message_replied') {
    // 글 수정, 또는 스레드에 답글이 달려 부모 글의 reply_count가 바뀐 경우. message가 바뀐 뒤의 글이다.
    return ev.message ? db.saveMessage(channel, ev.message, { teamUrl }) : false;
  }
  const msg: SlackMessage = { ...ev };
  for (const k of EVENT_ONLY) delete msg[k];
  return db.saveMessage(channel, msg, { teamUrl });
}

export interface ArchiveDeps {
  db?: ArchiveDb;
  slack?: ArchiveSlack;
  now?: () => Date;
  /** false면 매일 동기화 타이머를 켜지 않는다 (테스트용) */
  schedule?: boolean;
}

export function registerArchive(app: App, config: Config, deps: ArchiveDeps = {}): void {
  const ac = config.archive;
  if (!ac) {
    app.logger.info('archive: ARCHIVE_ENABLED=false라 Slack 대화 보관을 끕니다');
    return;
  }
  const now = deps.now ?? (() => new Date());

  // DB는 처음 쓸 때 연다 (테스트나 설정 확인만 할 때 파일을 만들지 않게).
  let db = deps.db;
  const getDb = () => (db ??= openArchive(ac.dbPath));

  let teamUrl: string | undefined;
  const team = async () => {
    if (teamUrl) return teamUrl;
    teamUrl = getDb().getMeta('team_url');
    if (!teamUrl) {
      teamUrl = await app.client.auth
        .test()
        .then((r) => r.url)
        .catch(() => undefined);
      if (teamUrl) getDb().setMeta('team_url', teamUrl);
    }
    return teamUrl;
  };

  // 실시간 보강 (message.channels). 실패해도 매일 동기화가 다시 채운다.
  app.event('message', async ({ event }) => {
    const ev = event as unknown as MessageEventLike;
    if (ev.channel_type !== 'channel') return;
    try {
      applyMessageEvent(getDb(), ev, await team());
    } catch (err) {
      app.logger.warn(`archive: 실시간 저장 실패 ${(err as Error).message}`);
    }
  });

  if (deps.schedule === false) return;

  const slack =
    deps.slack ??
    slackArchiveApi(archiveWebClient(config.slackBotToken, app.logger), { log: (m) => app.logger.info(m) });
  let running = false;
  let retryAt = 0;

  const tick = async () => {
    if (running || Date.now() < retryAt) return;
    const at = now();
    running = true;
    try {
      if (!dueDaily(at, ac.hour, getDb().getMeta(DAILY_KEY))) return;
      const release = acquireSyncLock(ac.dbPath);
      if (!release) {
        app.logger.info('archive: 다른 동기화(npm run archive 등)가 진행 중이라 10분 뒤 다시 확인합니다');
        retryAt = Date.now() + 10 * 60_000;
        return;
      }
      try {
        app.logger.info('archive: 매일 동기화 시작');
        const summary = await syncArchive(getDb(), slack, {
          autoJoin: ac.autoJoin,
          threadDays: ac.threadDays,
          now,
          log: (m) => app.logger.info(m),
        });
        // 일부 채널이 실패해도 오늘 몫은 끝낸 것으로 본다. 실패한 채널은 내일 같은 위치부터 다시 받는다.
        getDb().setMeta(DAILY_KEY, kstToday(at));
        app.logger.info(summaryLine(summary));
        for (const f of summary.failures) app.logger.warn(`archive: 실패 ${f.target}: ${f.error}`);
      } finally {
        release();
      }
    } catch (err) {
      retryAt = Date.now() + RETRY_AFTER_FAIL_MS;
      app.logger.error(`archive: 매일 동기화 실패, 30분 뒤 다시 시도 ${(err as Error).message}`);
    } finally {
      running = false;
    }
  };

  setInterval(() => void tick(), CHECK_EVERY_MS).unref();
  setTimeout(() => void tick(), 10_000).unref();
  app.logger.info(`archive: Slack 대화 보관 켜짐 (매일 ${ac.hour}시 KST, ${ac.dbPath})`);
}
