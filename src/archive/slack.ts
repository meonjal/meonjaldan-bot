import { webApi } from '@slack/bolt';
import type { SlackChannel, SlackMessage, SlackUserInfo } from './db';

/**
 * 보관 작업이 쓰는 Slack API만 모은 것. 테스트에서는 가짜로 바꿔 끼운다.
 * 필요한 권한은 이미 manifest.json에 있는 channels:read, channels:history, channels:join, users:read뿐이다.
 */
export interface ArchiveSlack {
  /** 워크스페이스 주소 (https://xxx.slack.com/) */
  teamUrl(): Promise<string | undefined>;
  /** 공개 채널 전부 (보관된 채널 포함) */
  channels(): Promise<SlackChannel[]>;
  join(channel: string): Promise<void>;
  history(channel: string, oldest: string | undefined, cursor: string | undefined): Promise<Page>;
  replies(channel: string, threadTs: string, cursor: string | undefined): Promise<Page>;
  users(): Promise<SlackUserInfo[]>;
}

export interface Page {
  messages: SlackMessage[];
  nextCursor?: string;
}

/** Slack이 돌려준 오류 이름(not_in_channel 등)을 꺼낸다 */
export function slackErrorCode(err: unknown): string | undefined {
  return (err as { data?: { error?: string } }).data?.error;
}

export interface RetryOptions {
  /** 429를 몇 번까지 기다렸다 다시 할지 */
  maxRetries?: number;
  sleep?: (ms: number) => Promise<void>;
  log?: (msg: string) => void;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Slack rate limit(HTTP 429)을 만나면 Retry-After 초만큼 기다렸다 다시 한다.
 * WebClient를 rejectRateLimitedCalls로 만들어서, 429가 다른 기능(chat.postMessage 등)의 요청 큐를 멈추지 않게 한다.
 */
export async function withRateLimit<T>(name: string, fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const max = opts.maxRetries ?? 8;
  const sleep = opts.sleep ?? defaultSleep;
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const e = err as { code?: string; retryAfter?: number };
      if (e.code !== 'slack_webapi_rate_limited_error' || attempt >= max) throw err;
      const wait = Math.max(1, Number(e.retryAfter) || 1);
      opts.log?.(`archive: ${name} rate limit, ${wait}초 기다림 (${attempt + 1}/${max})`);
      await sleep(wait * 1000 + 250);
    }
  }
}

/** 보관 작업 전용 WebClient. 봇의 app.client와 요청 큐를 나눠 쓴다. */
export function archiveWebClient(token: string, logger?: webApi.Logger): webApi.WebClient {
  return new webApi.WebClient(token, {
    logger,
    rejectRateLimitedCalls: true,
    retryConfig: webApi.retryPolicies.fiveRetriesInFiveMinutes,
    timeout: 60_000,
  });
}

export function slackArchiveApi(client: webApi.WebClient, opts: RetryOptions = {}): ArchiveSlack {
  const call = <T>(name: string, fn: () => Promise<T>) => withRateLimit(name, fn, opts);
  return {
    async teamUrl() {
      const r = await call('auth.test', () => client.auth.test());
      return r.url;
    },
    async channels() {
      const out: SlackChannel[] = [];
      let cursor: string | undefined;
      do {
        const r = await call('conversations.list', () =>
          client.conversations.list({ types: 'public_channel', exclude_archived: false, limit: 1000, cursor }),
        );
        out.push(...((r.channels ?? []) as SlackChannel[]));
        cursor = r.response_metadata?.next_cursor || undefined;
      } while (cursor);
      return out;
    },
    async join(channel) {
      await call('conversations.join', () => client.conversations.join({ channel }));
    },
    async history(channel, oldest, cursor) {
      const r = await call('conversations.history', () =>
        client.conversations.history({ channel, oldest, cursor, limit: 200, inclusive: false }),
      );
      return { messages: (r.messages ?? []) as SlackMessage[], nextCursor: r.response_metadata?.next_cursor || undefined };
    },
    async replies(channel, threadTs, cursor) {
      const r = await call('conversations.replies', () =>
        client.conversations.replies({ channel, ts: threadTs, cursor, limit: 200 }),
      );
      return { messages: (r.messages ?? []) as SlackMessage[], nextCursor: r.response_metadata?.next_cursor || undefined };
    },
    async users() {
      const out: SlackUserInfo[] = [];
      let cursor: string | undefined;
      do {
        const r = await call('users.list', () => client.users.list({ limit: 200, cursor }));
        out.push(...((r.members ?? []) as SlackUserInfo[]));
        cursor = r.response_metadata?.next_cursor || undefined;
      } while (cursor);
      return out;
    },
  };
}
